'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const test=require('node:test');
const vm=require('node:vm');

const c=vm.createContext({TextEncoder});
for(const file of ['factory-learning','factory-schedule-io','factory-schedule-engine','factory-schedule-model']){
  vm.runInContext(fs.readFileSync(path.resolve(__dirname,'../ui/'+file+'.js'),'utf8'),c,{filename:file+'.js'});
}
const now=new Date(2026,5,1,8).getTime(),minute=60000;
const hash='a'.repeat(64),other='b'.repeat(64);
const profile={id:'mill',name:'立式一號',machine_name:'VMC-01',machine:{model:'XYZ'},rate:600};
const signature={v:1,material:'6061-T6',post:'fanuc',stock:'box',dimensions:[100,50,10],features:[4],
  setups:'AB',qty:10,machine:c.factorySampleKey([profile.id,profile.machine_name,profile.machine]),process:'c'.repeat(16)};
function live(changes={}){
  return {id:'M1',device:'VMC-01',uuid:'uuid-1',at:now,status:'stopped',execution:'READY',
    active_ms:60*minute,stop_ms:0,gap_ms:0,...changes};
}
function shop(){
  const data=structuredClone(c.factoryScheduleEmpty());
  data.settings.penalty=500;
  const baseline={qty:10,good:9,setup_min:10,minutes:110,price:250,offer:200,rate:360,
    material:200,wear:40,fixture:30,extra:30,machine:660,total:960};
  const base={id:'LOT1',job:hash,demo:false,signature,baseline,raw:{...baseline}};
  const plan={id:base.id,base,machine:'VMC-01',workOrder:'WO-1001',
    routes:[{code:'O1001',digest:'1'.repeat(64)},{code:'O1002',digest:'2'.repeat(64)}]};
  return {now,data,monitor:{plans:[plan]},history:{batches:[]},equipment:{profiles:[{...profile}]},
    fleet:{configured:true,running:true,machines:[live()],alerts:[]}};
}
function completed(id){
  const {base}=shop().monitor.plans[0];
  const at='2026-05-28T08:00:00Z';
  return {...base,id,at,eligibility:true,review:{approved:true,name:'Lin',at},
    actual:{qty:10,good:9,minutes:135,wear:50,wear_source:'tools',material:250,fixture:37.5,extra:37.5,
      machine:810,total:1185,tracking:{device:'VMC-01',workOrder:'WO-1001'},
      sources:{material:'entered',wear:'tools',fixture:'import',extra:'entered'}}};
}
function prepare(input){
  c.factoryScheduleCheck(input.data);
  return c.factorySchedulePrepare(input);
}
function run(input,state,candidate=null){
  return c.factoryScheduleRun({now:input.now,settings:input.data.settings,
    machines:state.machines,jobs:state.jobs,candidate});
}
function saved(input){
  const j=structuredClone(prepare(input).queue[0]);
  input.data.jobs.push(j);
  return j;
}

test('P3-7 dispatch supplies quantities, non-machine costs and sellable revenue. Completed IDs leave the queue',()=>{
  const input=shop(),before=structuredClone(input);
  const state=prepare(input);
  assert.deepEqual(input,before);
  assert.deepEqual(structuredClone(state.queue),[{id:'LOT1',job:hash,label:'WO-1001',source:'dispatch',
    eligible:['M1'],assigned:'M1',minutes:110,qty:10,setup:10,cost:300,revenue:2250,
    due:null,ready:0,penalty:500,rush:false}]);
  assert.equal(state.issues.length,0);
  assert.equal(state.sources.get('LOT1').job,hash);
  assert.doesNotMatch(JSON.stringify(state.queue),/O1001|routes|program|baseline/);
  const row=run(input,state).base[0];
  assert.equal(row.machine,'M1');
  assert.equal(row.cost,1400);
  assert.equal(row.profit,850);
  const j=saved(input);
  j.due=now+240*minute;
  const edited=prepare(input);
  assert.equal(edited.queue.length,1);
  assert.equal(edited.jobs[0].due,j.due);
  input.history.batches.push(completed('LOT1'));
  const done=prepare(input);
  assert.equal(done.closed.has('LOT1'),true);
  assert.equal(done.queue.length,0);
  assert.equal(done.jobs.length,0);
  assert.equal(done.sources.has('LOT1'),false);
});

test('a completion for the same batch and part must belong to the registered work order',()=>{
  for(const tracking of [{workOrder:'WO-OTHER'},undefined]){
    const input=shop(),row=saved(input),past=completed(row.id);
    past.actual.tracking=tracking;
    input.history.batches=[past];
    const state=prepare(input);
    assert.equal(state.closed.has(row.id),false);
    assert.equal(state.conflicts.has(row.id),true);
    assert.equal(state.queue[0].id,row.id);
    assert.equal(state.jobs.length,0);
    assert.equal(state.find('M1').blocked,'conflict');
    assert.equal(state.issues.filter(i=>i.id===row.id&&i.why==='conflict').length,1);
  }
  const input=shop(),row=saved(input);
  row.job=other;
  input.history.batches=[completed(row.id)];
  const state=prepare(input);
  assert.equal(state.closed.has(row.id),false);
  assert.equal(state.queue[0].job,other,'retain an unrelated saved row for review');
  assert.equal(state.conflicts.has(row.id),true);
});

test('same dispatch ID cannot reuse another part, a completed ID or a superseded machine assignment',()=>{
  for(const change of [
    (d,j)=>{j.job=other;},
    (d,j)=>{j.job='';},
    (d,j)=>{j.source='quote';d.monitor.plans=[];d.history.batches=[{...completed('LOT1'),job:other}];},
    d=>{
      d.fleet.machines.push(live({id:'M2',device:'VMC-02',uuid:'uuid-2'}));
      d.monitor.plans[0].machine='VMC-02';
    }
  ]){
    const input=shop(),j=saved(input);
    change(input,j);
    const state=prepare(input);
    assert.ok(state.issues.some(i=>i.id===j.id&&i.why==='conflict'));
    assert.ok(state.queue.some(q=>q.id===j.id),'keep the problematic order visible');
    assert.ok(!state.jobs.some(q=>q.id===j.id),'never reserve capacity for a conflicting order');
    assert.equal(run(input,state).base.length,0);
  }
  const input=shop();
  input.history.batches=[{...completed('LOT1'),job:other}];
  const mismatch=prepare(input);
  assert.ok(mismatch.issues.some(i=>i.id==='LOT1'&&i.why==='conflict'));
  assert.equal(mismatch.closed.has('LOT1'),false);
  assert.equal(mismatch.jobs.length,0);
});

test('a withdrawn P3-7 dispatch remains visible for review without consuming capacity',()=>{
  const input=shop();
  saved(input);
  input.monitor.plans=[];
  const state=prepare(input);
  assert.equal(state.queue[0].id,'LOT1');
  assert.equal(state.jobs.length,0);
  assert.ok(state.issues.some(i=>i.id==='LOT1'&&i.why==='conflict'));
  assert.equal(run(input,state).base.length,0);
});

test('a broader allow-list in an older queue cannot move a confirmed dispatch to a cheaper CNC',()=>{
  const d=shop(),j=saved(d);
  d.fleet.machines.push(live({id:'M2',device:'VMC-02',uuid:'uuid-2'}));
  d.data.machines.push({id:'M2',rate:1});
  j.assigned='';j.eligible.push('M2');
  const state=prepare(d);
  assert.equal(state.issues.length,0);
  assert.equal(run(d,state).base[0].machine,'M1');
});

test('equipment rates, manual overrides and frozen batch fallback each apply exactly once',()=>{
  const d=shop();
  const equipment=prepare(d);
  assert.equal(equipment.find('uuid-1').id,'M1');
  assert.equal(equipment.find('VMC-01').rate,600);
  assert.equal(equipment.find('M1').profileKey,signature.machine);
  d.data.machines.push({id:'VMC-01',rate:720});
  const manual=prepare(d);
  assert.equal(manual.machines.length,1);
  assert.equal(run(d,manual).base[0].cost,1620);
  d.data.machines=[];d.equipment.profiles=[];
  assert.equal(run(d,prepare(d)).base[0].cost,960);
  delete d.monitor.plans[0].base.baseline.rate;
  const unpriced=run(d,prepare(d)).base[0];
  assert.equal(unpriced.profit,null);
  assert.equal(unpriced.cost,null);
  d.fleet.machines=[];
  d.data.machines=[{id:'VMC-01',rate:100}];
  assert.equal(prepare(d).find('VMC-01').blocked,'unlinked');
  d.fleet=null;
  assert.equal(prepare(d).find('VMC-01').blocked,'');
});

test('only fresh idle CNCs with adequate coverage are available. Acknowledging an active alert does not clear it',()=>{
  for(const [reason,patch,alert] of [
    ['alarm',{alarm:'SPINDLE'}],['alarm',{},'fault'],['alarm',{},'offline'],['alarm',{},'signal'],['alarm',{},'stopped'],
    ['offline',{status:'offline'}],['syncing',{status:'syncing'}],['busy',{status:'running'}],
    ['hold',{execution:'FEED_HOLD'}],['hold',{status:'unknown'}],['stale',{at:now-90001}],
    ['stale',{at:now+10001}],['gap',{gap_ms:20*minute}]
  ]){
    const d=shop();
    d.fleet.machines[0]=live(patch);
    if(alert)d.fleet.alerts.push({machine:'M1',kind:alert,ack:true,resolved:null});
    const state=prepare(d);
    assert.equal(state.find('M1').blocked,reason);
    assert.equal(run(d,state).base[0].reason,'unavailable');
  }
  const d=shop();
  d.fleet.alerts.push({machine:'M1',kind:'fault',resolved:now},{machine:'M2',kind:'fault',resolved:null});
  d.fleet.machines[0]=live({execution:'PROGRAM_COMPLETED',gap_ms:15*minute});
  const healthy=prepare(d);
  assert.equal(healthy.find('M1').coverage,.8);
  assert.equal(run(d,healthy).base[0].reason,'');
  d.fleet.running=false;
  assert.equal(prepare(d).find('M1').blocked,'stale');
});

test('a uniquely identified running batch pins its remaining duration ahead of a rush insertion',()=>{
  const d=shop();
  const running=live({status:'running',execution:'ACTIVE',mes:'matched',batch:'LOT1',work_order:'WO-1001',code:'O1002',
    batch_job:hash,batch_digest:'2'.repeat(64),batch_active_ms:35*minute});
  d.fleet.machines=[running];
  const state=prepare(d);
  assert.equal(state.inProgress.has('LOT1'),true);
  assert.equal(state.find('M1').wip,'LOT1');
  assert.equal(state.queue[0].minutes,110);
  assert.equal(state.jobs.length,1);
  const work=state.jobs[0];
  assert.equal(work.assigned,'M1');
  assert.equal(work.minutes,75);
  assert.equal(work.setup,0);
  const rush={...state.queue[0],id:'LOT2',rush:true};
  const plan=run(d,state,rush).plan;
  assert.equal(plan[0].id,'LOT1');
  assert.equal(plan[1].start,now+75*minute);
  for(const [why,patch] of [['conflict',{batch_job:other}],['conflict',{mes:'ambiguous'}],
    ['conflict',{batch_digest:'1'.repeat(64)}],['conflict',{batch_digest:null}],
    ['conflict',{work_order:'WO-OTHER'}],['conflict',{code:'O9999'}],['conflict',{code:null}],
    ['hold',{status:'stopped',execution:'READY'}],['hold',{status:'stopped',execution:'FEED_HOLD'}],
    ['alarm',{alarm:'AL1'}],['overrun',{batch_active_ms:110*minute}]]){
    d.fleet.machines=[{...running,...patch}];
    const blocked=prepare(d);
    assert.equal(blocked.inProgress.has('LOT1'),true);
    assert.equal(blocked.jobs.length,0);
    assert.ok(blocked.issues.some(i=>i.id==='LOT1'&&i.why===why));
    assert.equal(blocked.find('M1').blocked,why);
  }
  d.fleet.machines=[running,{...running,id:'M2',device:'VMC-02',uuid:'uuid-2'}];
  const duplicate=prepare(d);
  assert.equal(duplicate.jobs.length,0);
  assert.ok(duplicate.machines.every(m=>m.blocked==='conflict'));
});

test('WIP deducts active time from the calibrated batch and retains the utilization floor',()=>{
  const d=shop();
  d.history.batches=['B1','B2','B3'].map(completed);
  // 10 minutes of setup + 100 × 1.25 gives a reviewed 135-minute batch.
  for(const [elapsed,efficiency,expected] of [[5,1,130],[55,1,80],[55,.5,110],[110,1,25],[120,.5,15]]){
    d.fleet.machines=[live({status:'running',execution:'ACTIVE',mes:'matched',batch:'LOT1',
      batch_job:hash,work_order:'WO-1001',code:'O1001',batch_digest:'1'.repeat(64),batch_active_ms:elapsed*minute,
      active_ms:180*minute,stop_ms:efficiency===1?0:180*minute})];
    const state=prepare(d);
    assert.equal(state.queue[0].minutes,110);
    assert.equal(state.find('M1').wip,'LOT1');
    assert.equal(state.issues.length,0);
    const rush={...state.queue[0],id:'LOT2',rush:true};
    const plan=run(d,state,rush).plan;
    assert.ok(Math.abs(plan[0].minutes-expected)<1e-8);
    assert.equal(plan[1].start,now+expected*minute);
  }
  d.fleet.machines[0].batch_active_ms=135*minute;
  const overrun=prepare(d);
  assert.equal(overrun.find('M1').blocked,'overrun');
  assert.equal(overrun.jobs.length,0);
  d.history.batches[2].review.approved=false;
  d.fleet.machines[0].batch_active_ms=110*minute;
  assert.equal(prepare(d).find('M1').blocked,'overrun');
});

test('the exact pending quote supplies the dispatch ID once, preserving terms and avoiding duplicate learning',()=>{
  const d=shop(),j=saved(d),state={report:{snapshot_sha256:hash},order:{qty:10}};
  const plan=d.monitor.plans.pop();
  Object.assign(j,{source:'quote',cost:375,minutes:135,revenue:2400,due:now+3*3600000,rush:true});
  const hint=()=>structuredClone(c.factoryScheduleDispatchHint(d,state));
  assert.deepEqual(hint(),{id:'LOT1',machine:'VMC-01'});
  d.data.jobs.push({...j,id:'LOT2'});assert.equal(hint(),null);
  d.data.jobs.pop();state.order.qty=12;assert.equal(hint(),null);state.order.qty=10;
  d.monitor.plans.push(plan);assert.equal(hint(),null);
  d.history.batches=['B1','B2','B3'].map(completed);
  const model=prepare(d);
  assert.equal(model.queue.length,1);
  assert.equal(model.queue[0].source,'dispatch');
  assert.equal(model.queue[0].due,j.due);
  assert.equal(model.queue[0].revenue,2400);
  assert.equal(model.queue[0].rush,true);
  const row=run(d,model).base[0];
  assert.equal(row.minutes,135);assert.equal(row.cost,1725);
  j.qty=11;assert.ok(prepare(d).conflicts.has(j.id));
});

test('three reviewed batches adjust variable time and measured cost without charging downtime twice',()=>{
  const d=shop();
  d.fleet.machines[0]=live({active_ms:54*minute,stop_ms:6*minute});
  d.history.batches=['B1','B2','B3'].map(completed);
  const state=prepare(d);
  assert.equal(state.find('M1').efficiency,.9);
  assert.deepEqual(structuredClone(state.jobs[0].factors.M1),
    {count:3,time:1.25,cost:1.25,measured:true,inclusive:true});
  const planned=run(d,state).base[0];
  assert.equal(planned.minutes,135);
  assert.equal(planned.cost,1725);
  assert.equal(planned.profit,525);
  d.history.batches[2].actual.sources.fixture='estimated';
  const partial=prepare(d).jobs[0].factors.M1;
  assert.equal(partial.measured,false);
  assert.equal(partial.cost,1);
  assert.equal(partial.time,1.25);
  d.monitor.plans[0].base.baseline.adjustment={time:1.25};
  const adjusted=prepare(d).jobs[0].factors.M1;
  assert.equal(adjusted.time,1);
  assert.equal(adjusted.cost,1);
});

test('insufficient, repeated, unreviewed, demo and other-device observations cannot supply a third sample',()=>{
  for(const change of [
    rows=>rows.pop(),rows=>rows[2].id='B2',rows=>rows[2].review.approved=false,
    rows=>rows[2].review.name='',rows=>rows[2].eligibility=false,rows=>rows[2].demo=true,
    rows=>rows[2].actual.tracking.device='VMC-02',
    rows=>rows[2].signature={...signature,material:'7075'}
  ]){
    const d=shop();
    d.history.batches=['B1','B2','B3'].map(completed);
    change(d.history.batches);
    const state=prepare(d);
    assert.equal(state.jobs[0].factors?.M1,undefined);
    const row=run(d,state).base[0];
    assert.equal(row.minutes,110);
    assert.equal(row.cost,1400);
  }
});

test('demo is isolated, prices insertion impact and never recommends its offline CNC',()=>{
  const d=c.factoryScheduleDemo(),before=JSON.stringify(d);
  const state=prepare(d);
  const result=run(d,state,d.candidate);
  assert.equal(result.base.length,5);
  assert.equal(result.plan.length,6);
  assert.equal(result.options[0].machine,'VMC-02');
  assert.equal(result.options[0].delta,3400);
  assert.equal(result.options[0].loss,800);
  assert.equal(result.options.find(r=>r.machine==='VMC-03').reason,'unavailable');
  assert.deepEqual(Array.from(result.impact,i=>i.id),['WO-320','WO-323']);
  assert.equal(JSON.stringify(d),before);
  assert.equal(c.factoryScheduleDemo().data.revision,0);
  assert.equal(c.factoryScheduleEmpty().jobs.length,0);
});
