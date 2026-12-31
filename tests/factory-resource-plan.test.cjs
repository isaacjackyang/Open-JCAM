'use strict';
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const test=require('node:test'),assert=require('node:assert/strict');
const c=vm.createContext({TextEncoder,structuredClone});
for(const f of ['schedule-io','schedule-engine','schedule-model','resource-model','resource-plan','capacity'])
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui/factory-'+f+'.js'),'utf8'),c,{filename:f+'.js'});
const at=(h,m=0)=>new Date(2026,5,1,h,m).getTime();
const need=(kind,id,minutes=0,qty=1)=>({kind,id,minutes,qty});
const pool=(kind,id,capacity=1,receipts=[])=>({kind,id,capacity,receipts});
const job=(id,m,needs=[],more={})=>({id,assigned:m,eligible:[m],qty:10,setup:0,minutes:60,
  due:null,ready:0,cost:200,revenue:2000,penalty:400,rush:false,job:'',label:'',source:'manual',needs,...more});
const input=(jobs,resources,candidate)=>({now:at(8),settings:c.factoryScheduleEmpty().settings,
  machines:['A','B','C'].map(id=>({id,rate:600,efficiency:1})),jobs,resources,candidate});
function run(data){
  const before=JSON.stringify(data),result=structuredClone(c.factoryScheduleRun(data));
  assert.equal(JSON.stringify(data),before);return result;
}
function demo(s){
  c.factoryScheduleCheck(s.data);
  const model=c.factoryResourceModel(s);
  return run({now:s.now,settings:s.data.settings,...model}).base;
}
const vise=need('fixture','V'),inspect=need('inspect','Q',60),steel=need('material','S',0,0);
test('resource demo fills the machining gap and shows independent delivery constraints without consuming blocked stock',()=>{
  const s=c.factoryResourceDemo(),[a,b,d,e,f]=demo(s);
  assert.deepEqual([a.end,a.delivery,b.start,b.end,b.delivery,b.late],[at(9,30),at(12,25),at(10),at(11),at(13,25),25]);
  assert.deepEqual(b.stages.map(x=>[x.kind,x.start,x.end]),[['heat',at(11,30),at(12,30)],['inspect',at(12,30),at(13,10)]]);
  assert.deepEqual([d.fillsGap,d.start,d.end],['WO-402',at(8,30),at(9,15)]);
  assert.equal(e.waits.find(w=>w.kind==='inspect').minutes,70);
  assert.equal(f.reason,'resource');assert.equal(f.delivery,null);assert.equal(f.cost,null);
  assert.deepEqual(f.waits.map(w=>w.missing),[12,1,1]);
  s.data.jobs[2].minutes=120;
  const longer=demo(s);
  assert.equal(longer[2].start,at(11));assert.equal(longer[2].fillsGap,undefined);
  s.data.resources[0].receipts[0].at=at(13);
  assert.equal(demo(s)[1].delivery,at(15,55));
});
test('tool and blank hints follow the part specification and are combined with common defaults only once',()=>{
  const batch={material:'6061',signature:{stock:'box',dimensions:[50,80,30]},baseline:{tools:[{id:'T2'},{id:'T2'}]}};
  const hints=structuredClone(c.factoryResourceHints(batch));
  assert.equal(hints.length,2);assert.equal(hints[0].id,'6061 · box 50×80×30');
  batch.signature.dimensions[1]=90;
  assert.notEqual(c.factoryResourceHints(batch)[0].id,hints[0].id);
  const defaults=[steel,need('tool','T2'),vise];
  assert.deepEqual(structuredClone(c.factoryResourceDemand({hints},defaults)),[...hints,vise]);
  assert.deepEqual(c.factoryResourceDemand({hints,needs:[]},defaults),[]);
  assert.deepEqual(c.factoryResourceDemand({needs:[inspect]},defaults),[inspect]);
});
test('one inspection bottleneck propagates a rush fee across different CNC machines',()=>{
  const a=job('old','A',[inspect],{due:at(10)}),b=job('new','B',[inspect],{rush:true});
  const args=input([a],[pool('inspect','Q')],b),r=run(args);
  assert.deepEqual([r.base[0].end,r.base[0].delivery],[at(9),at(10)]);
  assert.deepEqual([r.impact[0].before.machine,r.impact[0].after.machine,r.impact[0].after.delivery],['A','A',at(11)]);
  assert.deepEqual([r.options[0].delta,r.options[0].loss,r.options[0].newLate],[800,400,1]);
  assert.equal(r.plan[1].end,at(9));assert.equal(r.plan[1].waits[0].blocker,'new');
  b.rush=false;
  assert.equal(run(args).impact.length,0);
});
test('rush cannot silently take the final ten blanks from a previously feasible lot',()=>{
  const a=job('old','A',[steel]),b=job('rush','B',[steel],{rush:true}),r=run(input([a],[pool('material','S',10)],b));
  assert.equal(r.options[0].reason,'displaced');assert.equal(r.options[0].displaced,'old');
  assert.equal(r.plan[1].delivery,r.base[0].delivery);assert.equal(r.options[0].delta,null);
  b.rush=false;
  assert.equal(run(input([a],[pool('material','S',10)],b)).options[0].reason,'resource');
});
test('operator availability can fill an ordinary gap but not precede a confirmed rush job',()=>{
  const n=need('operator','crew',30);
  const supplies=[pool('operator','crew'),pool('material','S',0,[{at:at(11),qty:10}])];
  const jobs=[job('a','A',[steel]),job('b','B',[n]),job('c','A',[n])];
  const first=run(input(jobs,supplies)).base;
  assert.equal(first[2].start,at(8,30));assert.equal(first[2].fillsGap,'a');
  jobs[0].rush=true;
  assert.equal(run(input(jobs,supplies)).base[2].start,at(12));
});
test('a failed post stage keeps active reservations but never fabricates delivery',()=>{
  const args=input([job('active','A',[vise,inspect],{rush:true}),job('next','B',[vise]),job('later','A')],[pool('fixture','V')]);
  args.machines[0].wip='active';
  const [a,b,d]=run(args).base;
  assert.equal(a.reason,'resource');assert.equal(a.delivery,null);
  assert.deepEqual([a.end,b.start,d.start],[at(9),at(9),at(9)]);
});
test('global resequencing is feasible when replayed from scratch across a shared fixture',()=>{
  const jobs=[job('slow','A',[vise],{due:at(15),minutes:120}),job('urgent','B',[vise],{due:at(9)})];
  const args=input(jobs,[pool('fixture','V')]),base=run(args).base;
  const a=structuredClone(c.factoryScheduleAlternative({...args,base}));
  assert.deepEqual([a.lateBefore,a.lateAfter,a.feeSaved],[1,0,400]);
  assert.equal(a.plan[0].id,'urgent');assert.equal(a.plan[1].start,a.plan[0].end);
  assert.deepEqual(run({...args,jobs:jobs.slice().reverse()}).base,a.plan);
  jobs[0].rush=true;
  assert.equal(c.factoryScheduleAlternative({...args,base:run(args).base}),null);
});
test('unavailable stations cannot win a resource comparison and trial plans do not share reservations',()=>{
  const jobs=[job('cut','A',[vise])],b=job('order','B',[vise],{assigned:'',eligible:['A','B','C']});
  const args=input(jobs,[pool('fixture','V')],b);
  args.machines[1].blocked='alarm';args.machines[2].rate=300;
  const r=run(args);
  assert.equal(r.options[0].machine,'C');
  assert.equal(r.options[0].start,at(9));assert.equal(r.options[1].start,at(9));
  assert.equal(r.options[2].reason,'unavailable');
});
test('confirmed completed material is removed atomically with the job, never twice',()=>{
  const s=c.factoryResourceDemo(),j=job('LOT','VMC-01',[steel],{source:'quote',job:'a'.repeat(64)});
  s.data.jobs=[j];s.data.resources=[pool('material','S',6,[{at:at(7),qty:9},{at:at(9),qty:20}])];
  s.history.batches=[{id:'LOT',job:j.job}];
  const m=c.factoryResourceModel(s);assert.equal(m.retired,1);assert.equal(m.ledger.jobs.length,0);
  const stock=pool('material','S',0,[{at:at(7),qty:5},{at:at(9),qty:20}]);
  assert.deepEqual(structuredClone(m.ledger.resources[0]),stock);
  assert.equal(s.data.resources[0].capacity,6);
  s.data=c.factoryScheduleCheck(m.ledger);
  assert.deepEqual(structuredClone(c.factoryResourceModel(s).ledger.resources[0]),stock);
});
test('paused lots hold tooling, operators and material even when a safe finish is unknown',()=>{
  const s=c.factoryResourceDemo(),j=job('LOT','VMC-01',[steel,vise],{source:'quote',job:'a'.repeat(64)});
  s.data.jobs=[j,job('other','VMC-02',[vise])];s.data.resources=[pool('material','S',10),pool('fixture','V')];
  Object.assign(s.fleet.machines[0],{batch:j.id,batch_job:j.job,batch_active_ms:120000,execution:'FEED_HOLD'});
  const m=c.factoryResourceModel(s);
  assert.equal(m.inProgress.has(j.id),true);assert.equal(m.jobs.length,1);
  assert.deepEqual(structuredClone(m.resources.map(r=>r.capacity)),[0,0]);
  assert.equal(demo(s)[0].reason,'resource');
  assert.equal(s.data.resources[1].capacity,1);
});
