'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),crypto=require('node:crypto');
const test=require('node:test'),assert=require('node:assert/strict');
const epoch=Date.parse('2026-01-02T10:00:00Z');
const job='a1'.repeat(32),digest='b2'.repeat(32),other='c3'.repeat(32);
const registration={id:'B-01',workOrder:'W-001',machine:'M-1',codes:['O0100','O0200']};
const dispatch={id:'B-01',workOrder:'W-001',machine:'M-1',job,programs:[
  {program:'O0100',sha256:digest},{program:'O0200',sha256:other}]};
const finished={finished:true,actual:{minutes:42,qty:10,good:9,wear:30}};
function state(){
  const result={verified:true,programs:['A','B'].map((id,i)=>({
    id,name:'OP'+(i+1),verified:true,nc:'private toolpath',nc_sha256:dispatch.programs[i].sha256,
    ops:[{method:'drill',cutter:'drill',tool:'T1',diameter:6,slot:1,group:'H1'}]}))};
  const setups=['A','B'].map(id=>({id,groups:[{no:'H1',side:id,rule:{kind:'drill',entry:id},
    holes:[{kind:'hole',dia:6,through:true}]}]}));
  return {meta:{material:'6061',drawing:'Plate',revision:'B'},choice:0,plans:[{result,setups}],
    blank:{kind:'box',width:100,height:50,thickness:10,allowance:1.5},
    order:{qty:10,good_qty:10,setup_min:5,rate:60,price:24},
    source:{machine:{model:'xyz'},project_post:'fanuc'},
    report:{snapshot_sha256:job,strategies:{rows:[{eligible:true}]},cost:{total_s:1800,total:130,unit:13,
      quote:{eligible:true,machine_batch:30,material_batch:50,wear_batch:20,fixture_batch:20,extra_batch:10,
        tools:[{id:'T1',minutes:1,tool_price:100,life_min:50}]}}}};
}
function frame(seconds,patch={}){
  return {machine:'M-1',uuid:'dev1',path:'path1',instance:'epoch1',seq:100+seconds,
    at:new Date(epoch+seconds*1000).toISOString(),execution:'ACTIVE',available:true,mode:'AUTOMATIC',
    program:'O0100',job:'W-001',tool:'T1',qty:150,good:140,reason:null,alarm:null,...patch};
}
function fixture(){
  const c=vm.createContext({crypto,structuredClone,TextEncoder,TextDecoder,URL,uiText:s=>s});
  for(const file of ['history','observations','feedback','learning','mes','monitor','monitor-io']){
    vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui/factory-'+file+'.js'),'utf8'),c,
      {filename:'factory-'+file+'.js'});
  }
  const ledger={revision:0,batches:[],drafts:[],decisions:[]};
  c.factoryHistoryIO=async update=>{
    if(update){
      assert.equal(update.revision,ledger.revision);
      c.factoryCheckHistory(update);
      Object.assign(ledger,structuredClone(update),{revision:ledger.revision+1});
    }
    return structuredClone(ledger);
  };
  const station=c.factoryMonitorStation(frame(0)),plan=c.factoryMonitorPlan(state(),registration);
  function pair(patch={},sample=frame(0),plans=[plan]){
    const orders=c.factoryMesOrders(JSON.stringify({...dispatch,...patch}));
    return c.factoryMonitorPair(plans,orders,sample);
  }
  function observe(seconds,patch={},link=pair({},frame(seconds,patch)),options={}){
    return c.factoryMonitorObserve(station,frame(seconds,patch),link,{now:epoch+seconds*1000,...options});
  }
  return {c,station,plan,ledger,pair,observe};
}
test('One live dispatch can prefill exact aliases by digest, but a stale, changed or finished job cannot',()=>{
  const {c,station,observe}=fixture(),s=state();
  observe(0);station.batches[0].routes.reverse();
  assert.deepEqual(structuredClone(c.factoryMonitorPrefill(station,s,epoch+30000)),registration);
  assert.equal(c.factoryMonitorPrefill(station,s,epoch+30001),null);
  s.report.snapshot_sha256=other;
  assert.equal(c.factoryMonitorPrefill(station,s,epoch),null);
  station.batches[0].finished=true;
  assert.equal(c.factoryMonitorPrefill(station,state(),epoch),null);
  station.batches[0].finished=false;station.batches[0].routes[0].digest=digest;
  assert.equal(c.factoryMonitorPrefill(station,state(),epoch),null);
});
test('A registered plan keeps the original economics and exports only dispatch identities',()=>{
  const {c}=fixture(),s=state();
  const plan=c.factoryMonitorPlan(s,registration);
  s.order.rate=900;
  s.report.cost.total=12345;
  s.plans[0].result.programs[0].nc_sha256=other;
  assert.equal(plan.base.baseline.rate,60);
  assert.equal(plan.base.baseline.total,130);
  const text=c.factoryMonitorTemplate(plan);
  assert.doesNotMatch(text,/private toolpath|baseline|rate|price|release/);
  const [order]=c.factoryMesOrders(text);
  assert.deepEqual(structuredClone(order.programs),dispatch.programs);
  assert.equal(order.job,job);
  assert.equal(order.finished,false);
  const invalid=state();invalid.plans[0].result.verified=false;
  assert.throws(()=>c.factoryMonitorPlan(invalid,registration));
  const unverified=state();unverified.plans[0].result.programs[1].verified=false;
  assert.throws(()=>c.factoryMonitorPlan(unverified,registration));
  for(const codes of [['O0100'],['O0100','O0200','O0300'],['O0100','O0100'],['','O0200']])
    assert.throws(()=>c.factoryMonitorPlan(state(),{...registration,codes}));
});
test('Dispatch pairing checks all setup digests, device, job and work order, including an inactive setup',()=>{
  const {pair,plan}=fixture();
  assert.equal(pair().plan.id,plan.id);
  assert.equal(pair({},frame(0,{program:'O0200'})).order.matched.sha256,other);
  assert.equal(pair({},frame(0),[]).plan,undefined);
  for(const patch of [{machine:'M-2'},{machine:'dev1'},{workOrder:'W-002'},{job:other},
    {programs:[dispatch.programs[0]]},{programs:[dispatch.programs[0],{program:'O0200',sha256:digest}]}])
    assert.throws(()=>pair(patch,frame(0,{job:null})));
  for(const patch of [{available:false},{execution:'UNAVAILABLE'},{program:'O100'},{job:'W-002'}])
    assert.throws(()=>pair({},frame(0,patch)));
});
test('Intervals count prior states once, merge equal spans, retain stop causes and isolate tool changes',()=>{
  const {c,station,observe,pair}=fixture();
  assert.deepEqual(structuredClone(c.factoryMonitorRate(station.stats)),{rate:null,coverage:null});
  observe(0);observe(5);
  const stop={execution:'FEED_HOLD',reason:'controller',alarm:'AL-01',tool:'T2',qty:152,good:141};
  observe(10,stop,pair({reason:'MES'}));
  observe(15,{...stop,alarm:null},pair({reason:'MES'}));
  observe(20,{...stop,alarm:null});
  observe(25,{...stop,alarm:null,reason:null});
  observe(30,{...stop,execution:'ACTIVE',alarm:null});
  const s=station.stats;
  assert.equal(s.active,10000);assert.equal(s.stop,20000);assert.equal(s.gap,0);
  assert.equal(s.qty,2);assert.equal(s.good,1);assert.equal(s.changes,1);
  assert.equal(station.segments[0].to-station.segments[0].from,10000);
  assert.equal(station.segments[0].nextTool,'T2');assert.equal(station.segments[0].qty,2);
  assert.deepEqual(Array.from(station.segments.slice(1),r=>r.cause),['AL-01','MES','controller',null]);
  assert.deepEqual(station.batches[0].stats,s);
  assert.ok(Math.abs(c.factoryMonitorRate(s).rate-100/3)<1e-8);
  assert.equal(c.factoryMonitorRate(s).coverage,100);
});
test('Gaps, unavailable signals, connection breaks and controller restarts cannot imply production',()=>{
  const {station,c,observe}=fixture();
  observe(0);observe(5,{execution:'READY'});
  observe(10,{execution:'READY'});
  observe(30,{tool:'T2',qty:220});
  observe(35,{tool:'T3',qty:240},undefined,{broken:true});
  observe(40,{tool:'T4',qty:260,instance:'epoch2',seq:1});
  observe(45,{available:false},null);
  observe(50,{execution:'UNAVAILABLE'},null);
  observe(55);
  assert.deepEqual(structuredClone(c.factoryMonitorRate(station.stats)),{rate:50,coverage:100*10/55});
  assert.equal(station.stats.gap,45000);
  assert.equal(station.stats.changes,0);assert.equal(station.stats.qty,0);
  assert.equal(station.segments.at(-1).state,'gap');
  assert.equal(station.segments.at(-1).batch,null);
});
test('Reject stale, future, changed-device, changed-path and regressing samples without modifying totals',()=>{
  const {observe,station}=fixture();
  observe(0);observe(5);
  const snapshot=structuredClone(station);
  assert.equal(observe(5),false);
  for(const patch of [{seq:50},{machine:'different'},{uuid:'dev2'},{path:'other'},{at:'invalid'}])
    assert.throws(()=>observe(10,patch,null));
  assert.throws(()=>observe(4));
  assert.throws(()=>observe(10,{},null,{now:epoch+41000}));
  assert.throws(()=>observe(20,{},null,{now:epoch}));
  assert.deepEqual(structuredClone(station),snapshot);
});
test('Counter resets establish a new base. Repeated snapshots, missing counters and missing tools do not add events',()=>{
  const {observe,station}=fixture();
  observe(0);observe(5,{seq:100});
  observe(10,{qty:0,good:0,tool:null});
  observe(15,{qty:3,good:2,tool:'T2'});
  observe(20,{qty:null,good:null,tool:'T2'});
  observe(25,{qty:40,good:30,tool:'T2'});
  assert.equal(station.stats.resets,1);
  assert.equal(station.stats.qty,3);assert.equal(station.stats.good,2);
  assert.equal(station.stats.changes,0);
  assert.equal(station.stats.active,25000);
});
test('Batch boundaries leave ambiguous spans unassigned and freeze the observed job and routes',()=>{
  const {station,observe,pair}=fixture();
  observe(0);observe(5,{qty:151});
  const next=pair({id:'B-02',job:other},frame(10),[]);
  observe(10,{qty:155},next);observe(15,{qty:157},next);
  assert.equal(station.stats.qty,7);assert.equal(station.stats.active,15000);
  const [a,b]=station.batches;
  assert.equal(a.stats.active,5000);assert.equal(b.stats.active,5000);
  assert.equal(a.stats.qty,1);assert.equal(b.stats.qty,2);
  assert.equal(station.segments[1].batch,null);
  const before=structuredClone(station);
  for(const patch of [{job:digest},{programs:[dispatch.programs[0]]}]){
    const changed=pair({id:'B-02',job:other,...patch},frame(20),[]);
    assert.throws(()=>observe(20,{},changed));
  }
  assert.deepEqual(structuredClone(station),before);
});
test('Posting requires a registered, verified, finished batch with MES occupancy and confirmed counts',async()=>{
  for(const patch of [{finished:false,actual:finished.actual},
    {finished:true,actual:{qty:10,good:8}},{finished:true,actual:{minutes:42,qty:10}},
    {finished:true,actual:{minutes:42,good:9}}]){
    const {c,station,ledger,observe,pair}=fixture();
    const pending=pair(patch);observe(0,{},pending);observe(10,{qty:160,good:149},pending);
    assert.equal(await c.factoryMonitorPost(pending,station),false);
    assert.equal(ledger.revision,0);
  }
  for(const mode of ['unregistered','unobserved','demo','demo-plan']){
    const {c,station,ledger,observe,pair,plan}=fixture();
    const ready=pair(finished,frame(0),mode==='unregistered'?[]:[plan]);
    if(mode!=='unobserved')observe(0,{},ready);
    if(mode==='demo')station.demo=true;
    if(mode==='demo-plan')plan.demo=true;
    assert.equal(await c.factoryMonitorPost(ready,station),false);
    assert.equal(ledger.revision,0);
  }
});
test('An MES close posts once to history using frozen rates, independent of shorter CNC active time',async()=>{
  const {c,station,observe,pair,ledger}=fixture();
  observe(0);
  observe(5,{tool:'T2',execution:'FEED_HOLD'});
  const ready=pair(finished);
  observe(10,{tool:'T2',qty:151,good:141},ready);
  assert.equal(await c.factoryMonitorPost(ready,station),true);
  const [record]=ledger.batches;
  assert.equal(record.id,'B-01');assert.equal(record.job,job);
  assert.equal(record.actual.qty,10);assert.equal(record.actual.good,9);
  assert.equal(record.actual.minutes,42);assert.equal(record.actual.machine,42);
  assert.equal(record.actual.total,152);assert.equal(record.actual.wear_source,'import');
  assert.equal(record.actual.tracking.active_ms,5000);
  assert.equal(record.actual.tracking.stopped_ms,5000);
  assert.equal(record.actual.tracking.changes,1);
  assert.equal(record.review,undefined);
  assert.equal(await c.factoryMonitorPost(ready,station),true);
  assert.equal(ledger.batches.length,1);assert.equal(ledger.revision,1);
});
test('Existing manual drafts and closed records are never replaced by an MES report',async()=>{
  for(const kind of ['same job','same id','manual batch','other job','other work order']){
    const {c,station,ledger,pair,observe}=fixture(),ready=pair(finished);
    observe(0,{},ready);
    if(kind==='same job')ledger.drafts.push({job,id:'manual'});
    else if(kind==='same id')ledger.drafts.push({id:dispatch.id,job:other});
    else ledger.batches.push({id:dispatch.id,job:kind==='other job'?other:job,actual:{qty:200,
      tracking:kind==='manual batch'?undefined:{workOrder:kind==='other work order'?'other':dispatch.workOrder}}});
    const before=structuredClone(ledger);
    await assert.rejects(c.factoryMonitorPost(ready,station));
    assert.deepEqual(ledger,before);
  }
});
test('A changed alias, digest, machine, work order, demo flag or last observation invalidates posting',async()=>{
  for(const change of [
    p=>p.order.id='B-99',p=>p.order.workOrder='W-002',p=>p.order.machine='M-2',
    p=>p.plan.base.id='B-99',p=>p.plan.base.job=other,p=>p.plan.base.demo=true,
    p=>p.order.matched.sha256=other,p=>p.order.matched.program='O0200',p=>p.plan.routes[0].digest=other,
    (_,s)=>s.batches[0].workOrder='W-002',(_,s)=>s.last.batch=null,(_,s)=>s.last.code='O0200',
    (_,s)=>s.last.digest=other
  ]){
    const {c,station,ledger,pair,observe}=fixture(),ready=pair(finished);
    observe(0,{},ready);
    change(ready,station);
    assert.equal(await c.factoryMonitorPost(ready,station),false,String(change));
    assert.equal(ledger.revision,0);
  }
});
test('Offline monitoring survives reload and rejects stale saves, duplicate IDs, demo rows and protected fields',async()=>{
  const {c,station,observe,plan}=fixture();
  let raw;
  c.document={querySelector:()=>null};
  c.navigator={};
  c.localStorage={getItem:()=>raw,setItem:(_,text)=>{raw=text;}};
  observe(0);observe(5);
  const empty=await c.factoryMonitorIO();
  const data={...empty,stations:[station],plans:[plan]};
  const stored=await c.factoryMonitorIO(data);
  assert.equal(stored.revision,1);
  assert.equal(stored.stations[0].stats.active,5000);
  assert.doesNotMatch(raw,/private toolpath|nc_sha256/);
  await assert.rejects(c.factoryMonitorIO(data));
  for(const change of [
    d=>d.stations.push(station),d=>d.plans.push(plan),d=>d.stations[0].demo=true,d=>d.plans[0].base.demo=true,
    d=>d.stations[0].segments[0].to=0,d=>d.plans[0].routes[0].digest='invalid',
    ...['url','token','password','authorization','program','NC','gcode','CAD','release','checks'].map(key=>
      d=>{d.stations[0].last[key]='forbidden';})
  ]){
    const changed=structuredClone(stored);change(changed);
    await assert.rejects(c.factoryMonitorIO(changed));
  }
  assert.deepEqual(structuredClone(await c.factoryMonitorIO()),JSON.parse(JSON.stringify(stored)));
});
test('Only native relay reads get the workbench key. A missed MES poll never borrows the previous dispatch',async()=>{
  const {c}=fixture();
  c.document={querySelector:()=>({content:'local-only'})};
  const settings={cnc:'https://cnc.invalid/current',mes:'https://mes.invalid/active'};
  const reads=[];
  let missing=false;
  c.fetch=async (url,init)=>{
    reads.push({url,init});
    if(url.startsWith('/factory-feed/'))return Response.json({text:'via relay'});
    if(url===settings.cnc)return new Response('<frame/>');
    return missing?new Response('',{status:503}):Response.json(dispatch);
  };
  c.factoryCncFrame=xml=>{assert.equal(xml,'<frame/>');return frame(0);};
  const first=await c.factoryMonitorPoll(settings);
  assert.equal(JSON.parse(first.mes).id,dispatch.id);
  missing=true;
  const second=await c.factoryMonitorPoll(settings);
  assert.equal(second.mes,null);assert.ok(second.issue);assert.equal(second.frame.machine,'M-1');
  for(const {init} of reads){
    assert.equal(init.cache,'no-store');assert.equal(init.redirect,'error');
    assert.equal(init.credentials,'omit');assert.equal(init.referrerPolicy,'no-referrer');
    assert.ok(!JSON.stringify(init).includes('local-only'));
  }
  assert.equal(await c.factoryMonitorRead('cnc',{...settings,relay:true}),'via relay');
  assert.equal(reads.at(-1).url,'/factory-feed/cnc');
  assert.equal(reads.at(-1).init.headers['X-AxisCAM-Key'],'local-only');
  for(const cnc of ['file:///report','https://u:p@cnc.invalid','https://cnc.invalid/#fragment'])
    await assert.rejects(c.factoryMonitorRead('cnc',{cnc}));
  await assert.rejects(c.factoryMonitorRead('anything',{relay:true}));
  assert.equal(reads.length,5);
  for(const body of [Buffer.from([0xff]),Buffer.alloc(2*1024*1024+1)]){
    c.fetch=async()=>new Response(body);
    await assert.rejects(c.factoryMonitorRead('cnc',settings));
  }
});
