'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const test=require('node:test'),assert=require('node:assert/strict');
const c=vm.createContext({structuredClone,TextEncoder,uiText:s=>s});
for(const file of ['factory-learning','factory-observations','factory-feedback']){
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui/'+file+'.js'),'utf8'),c,{filename:file+'.js'});
}
const job='ab'.repeat(32),at='2026-12-28T12:00:00.000Z';
const review=()=>({approved:true,name:'Lin',at});
function state(){
  const tool={id:'T1',minutes:1,tool_price:100,life_min:50};
  const cost=(minutes,material,wear,total)=>({total_s:minutes*60,total,unit:total/10,quote:{
    eligible:true,machine_batch:minutes,material_batch:material,wear_batch:wear,fixture_batch:20,extra_batch:10,
    tools:[{...tool}],offer:{unit:Math.ceil(total/7)}
  }});
  const adjusted=cost(28,60,18,136);
  adjusted.calibration={qty:12,time:1.5,wear:1.5,yield:0.9,samples:3,reviewer:'Chen',raw:cost(20,50,10,110)};
  const op={method:'drill',tool:'T1',slot:1,cutter:'drill',diameter:6,group:'H1'};
  const route={setups:[{id:'A',groups:[{no:'H1',side:'A',rule:{kind:'drill',entry:'A'},
    holes:[{kind:'hole',dia:6,through:true}]}]}],result:{verified:true,
    project:{tools:[{id:'T1',cutter_type:'drill',diameter_mm:6}]},programs:[{id:'A',verified:true,ops:[op]}]}};
  return {
    meta:{material:'6061',drawing:'Plate',revision:'B'},order:{qty:10,good_qty:10,setup_min:10,rate:60,price:24},
    source:{machine:{model:'xyz'},project_post:'fanuc'},blank:{kind:'box',width:100,height:50,thickness:10,allowance:1.5},
    choice:0,plans:[route],report:{snapshot_sha256:job,cost:adjusted,strategies:{rows:[{eligible:true}]}},
    demo:false,feedback:{data:{revision:0,batches:[],drafts:[],decisions:[]}}
  };
}
function batch(s,id='B1'){
  return structuredClone(c.factoryNewBatch(s,id,'import'));
}
test('Starting a batch captures both quotes, rate, tool economics and drawing revision',()=>{
  const s=state(),b=c.factoryNewBatch(s,'B1','import'),cost=s.report.cost;
  assert.equal(b.eligibility,true);
  assert.equal(b.baseline.total,136);
  assert.equal(b.baseline.qty,12);
  assert.equal(b.baseline.adjustment.time,1.5);
  assert.equal(b.raw.total,110);
  assert.equal(b.raw.qty,10);
  assert.equal(b.raw.adjustment,undefined);
  const original=structuredClone(b);
  s.order.rate=1200;
  s.order.qty=30;
  s.meta.revision='C';
  cost.total=999;
  cost.quote.tools[0].life_min=2;
  cost.calibration.raw.quote.tools[0].tool_price=1;
  s.blank.width=110;
  assert.deepEqual(structuredClone(b),original);
  s.report.strategies.rows[0].eligible=false;
  assert.equal(batch(s).eligibility,false);
  s.plans[0].result.verified=false;
  assert.throws(()=>batch(s));
});
test('Observed cutting time uses the frozen tool rates. Direct zero costs override estimates and tool data',()=>{
  const base=batch(state()).baseline;
  const read=patch=>c.factoryObservation(JSON.stringify({job,id:'B1',finished:true,actual:{
    qty:10,good:9,minutes:22,tools:[{id:'T1',cut_minutes:7}],...patch
  }}),job).actual;
  const actual=structuredClone(c.factoryBatchActual(base,read(),'import'));
  assert.deepEqual(actual.sources,{wear:'tools',machine:'rate',material:'estimated',fixture:'estimated',extra:'estimated'});
  assert.equal(actual.machine,22);
  assert.equal(actual.material,50);
  assert.equal(actual.wear,14);
  assert.equal(actual.total,116);
  assert.equal(actual.unit,116/9);
  const free=c.factoryBatchActual(base,read({machine:0,material:0,wear:0,fixture:0,extra:0}),'import');
  assert.equal(free.total,0);
  assert.equal(free.unit,0);
  assert.equal(free.wear_source,'import');
  assert.ok(Object.values(free.sources).every(v=>v==='import'));
  const manual=c.factoryBatchActual(base,read({wear:0}),'manual');
  assert.equal(manual.wear,0);
  assert.equal(manual.wear_source,'entered');
  assert.equal(manual.total,102);
  const unknown=c.factoryBatchActual(base,read({tools:[{id:'T2',cut_minutes:7}]}),'import');
  assert.equal(unknown.wear,15);
  assert.equal(unknown.wear_source,'estimated');
  const missing=c.factoryBatchActual({...base,rate:null},read(),'import');
  assert.equal(missing.sources.machine,'missing');
  assert.equal(missing.total,null);
  assert.equal(missing.unit,null);
  for(const patch of [{minutes:0},{good:11},{qty:0},{material:-1},{tools:[{id:'T1',minutes:23}]}]){
    assert.throws(()=>c.factoryBatchActual(base,{...read(),...patch},'import'));
  }
});
test('All-scrap batches retain their loss without a per-good cost or calibration vote',()=>{
  const s=state(),b=batch(s),data=s.feedback.data;
  b.review=review();
  b.actual={qty:10,good:0,minutes:22,wear:14};
  c.factoryBatchStore(data,b,true);
  assert.equal(data.batches.length,1);
  assert.equal(b.actual.total,116);
  assert.equal(b.actual.unit,null);
  assert.equal(c.factoryLearning(b.signature,data.batches).count,0);
});
test('Pausing excludes idle time and resuming after a reload preserves prior minutes',()=>{
  const b=batch(state());
  b.actual.minutes=3;
  c.factoryBatchTimer(b,true,0);
  assert.equal(c.factoryBatchElapsed(b.timer,60000),240000);
  c.factoryBatchTimer(b,false,120000);
  assert.equal(b.actual.minutes,5);
  assert.equal(c.factoryBatchElapsed(b.timer,600000),300000);
  const resumed=JSON.parse(JSON.stringify(b));
  c.factoryBatchTimer(resumed,true,600000);
  assert.equal(c.factoryBatchElapsed(resumed.timer,500000),300000);
  c.factoryBatchTimer(resumed,false,690000);
  assert.equal(resumed.actual.minutes,6.5);
  assert.equal(resumed.timer.since,null);
});
test('One draft per job and batch ID. Reject cross-job reports and duplicate completions',()=>{
  const s=state(),data=s.feedback.data,b=batch(s),otherJob='cd'.repeat(32);
  c.factoryBatchStore(data,b,false);
  c.factoryBatchStore(data,{...b,actual:{minutes:3}},false);
  assert.equal(data.drafts.length,1);
  assert.equal(data.drafts[0].actual.minutes,3);
  for(const mismatch of [{id:'B2'},{job:otherJob}]){
    assert.throws(()=>c.factoryBatchStore(data,{...b,...mismatch},false));
  }
  c.factoryBatchStore(data,{...b,id:'B2',job:otherJob},false);
  const finished={...b,actual:{qty:10,good:9,minutes:22,wear:14}};
  c.factoryBatchStore(data,finished,true);
  assert.equal(data.drafts.length,1);
  assert.equal(data.drafts[0].id,'B2');
  assert.equal(data.batches.length,1);
  assert.throws(()=>c.factoryBatchStore(data,finished,true));
  assert.throws(()=>c.factoryBatchStore(data,{...b,job:'de'.repeat(32)},false));
  assert.equal(data.batches.length,1);
});
test('Failed completion keeps the draft and revision. Demo edits use no persistent store',async()=>{
  const s=state();
  s.demo=true;
  s.feedback=await c.factoryFeedbackInit(s);
  await c.factoryFeedbackWrite(s,data=>c.factoryBatchStore(data,batch(s),false));
  assert.equal(s.feedback.data.revision,1);
  const before=structuredClone(s.feedback.data);
  await assert.rejects(c.factoryFeedbackWrite(s,data=>c.factoryBatchStore(data,data.drafts[0],true)));
  assert.deepEqual(structuredClone(s.feedback.data),before);
});
function reviewed(){
  const s=state(),data=s.feedback.data;
  for(const id of ['B1','B2','B3','B4']){
    const b=batch(s,id);
    b.review=review();
    b.actual={qty:10,good:9,minutes:id==='B4'?24:22,wear:14};
    c.factoryBatchStore(data,b,true);
  }
  data.decisions.push({id:'C1',at,job,demo:false,enabled:true,review:review(),samples:['B1','B2','B3'],
    signature:structuredClone(data.batches[0].signature),factors:{time:0.5,wear:0.5,yield:1}});
  return s;
}
test('The initial pricing survives repricing and reports errors only for independently costed new batches',()=>{
  const s=state(),data=s.feedback.data;
  c.factoryBatchStore(data,batch(s),false);
  s.order.rate=480;
  const next=batch(s);
  next.actual={qty:10,good:10,minutes:26,wear:12,fixture:20,material:50,extra:10,entered:['extra']};
  c.factoryBatchStore(data,next,true);
  const closed=data.batches[0];
  assert.equal(closed.actual.machine,26);
  assert.equal(closed.actual.sources.extra,'entered');
  assert.equal(closed.actual.sources.fixture,'import');
  assert.equal(closed.actual.total,118);
  const deviation=c.factoryBatchDeviation(closed);
  assert.ok(Math.abs(deviation.raw-.8)<1e-6);
  assert.ok(Math.abs(deviation.adjusted-1.8)<1e-6);
  closed.actual.sources.fixture='estimated';
  assert.equal(c.factoryBatchDeviation(closed),null);
});
test('Decision replay learns only from approved sample IDs against the original quote',()=>{
  const s=reviewed(),snapshot=JSON.parse(JSON.stringify(s));
  const fit=structuredClone(c.factoryCalibration(snapshot,snapshot.plans[0]));
  assert.deepEqual(fit,{approved:true,reviewer:'Lin',samples:['B1','B2','B3'],time:1.2,wear:1.4,yield:0.9});
  assert.deepEqual(snapshot,JSON.parse(JSON.stringify(s)));
  for(const invalidate of [
    (d,b)=>b.review.approved=false,(d,b)=>b.eligibility=false,(d,b)=>b.actual.total++,
    d=>d.samples[0]='missing',d=>d.samples[0]='B2',d=>d.review.name=' ',d=>d.demo=true,
    (d,b,s)=>s.demo=true,(d,b,s)=>s.order.uncalibrated=true,(d,b,s)=>s.meta.material='7075',
    (d,b,s)=>s.feedback.data.decisions.push({...d,id:'C2',enabled:false}),
    // Both widths match the decision at 100 mm, but not one another.
    (d,b,s)=>{b.signature.dimensions[0]=85;s.blank.width=120;}
  ]){
    const s=reviewed(),data=s.feedback.data;
    invalidate(data.decisions[0],data.batches[0],s);
    assert.equal(c.factoryCalibration(s,s.plans[0]),null,String(invalidate));
  }
});
