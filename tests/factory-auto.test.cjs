'use strict';
const path=require('node:path'),fs=require('node:fs'),vm=require('node:vm');
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const source=fs.readFileSync(path.join(__dirname,'../ui/factory-auto.js'),'utf8');
const hash=x=>crypto.createHash('sha256').update(x).digest('hex');
function engine(overrides={}){
  const env=vm.createContext({uiText:s=>s,structuredClone,factoryDrawingSessions:new WeakMap(),
    TextEncoder,crypto:crypto.webcrypto,...overrides});
  vm.runInContext(source,env,{filename:'factory-auto.js'});return env;
}
test("relief trial preserves depth, feed, pitch, tool and setup and respects the cutter preset",()=>{
  const make=method=>({id:method,setup:"A",tool:"T4",job:{method,feed_mm_min:200,parameters:{safe:4,depth:8,down:2,step:4,pitch:1}}});
  const p={material_id:"AL",tools:[{id:"T4",presets:[{material_id:"AL",down_mm:1,step_mm:3}]}],
    operations:["face","rect_profile","drill","tap"].map(make)};
  const changes=engine().factoryAutoRelief(p);
  assert.equal(changes.length,6);
  assert.deepEqual(p.operations[3],make("tap"));
  assert.equal(p.operations[0].job.parameters.down,1);
  assert.equal(p.operations[0].job.parameters.step,3);
  assert.equal(p.operations[2].job.parameters.safe,6);
  for(const o of p.operations){
    assert.equal(o.job.parameters.depth,8);assert.equal(o.job.feed_mm_min,200);
    assert.equal(o.setup,"A");assert.equal(o.tool,"T4");
  }
});
function state(){
  return {cad:{sha256:hash('model')},source:{machine:{model:'xyz'},tools:[{id:'T1',diameter_mm:5}],setups:[],project_post:'linuxcnc'},
    library:{id:'VMC',active:'A1'},scan:{setups:[{id:'A',holes:[],pockets:[]}],unresolved:[],warnings:[]},
    guard:{warning_mm:1},vise:{jawWidth:120},blank:{kind:'round',diameter:90},
    order:{qty:12},groups:[],plans:[],docs:[],notes:[],edgeIntents:[],stockWarnings:[],
    cache:new Map(),meta:{drawing:'X',revision:'A',material:'AL',datum:'fixed jaw'}};
}
function program(id,prev){
  const nc='(ONLY A TEST '+id+')\r\n';
  return {id,nc,nc_sha256:hash(nc),revision:hash('rev'+id),depends_on:prev?.revision,
    stock:{before_sha256:prev?.stock.after_sha256??hash('stock'),after_sha256:hash('after'+id)},
    verified:true,guard:{status:'clear',shank_assumed:false},scope:{not_checked:[]},machine_near:false,
    ops:[{id:'op'+id,tool:'T1',method:'drill'}],estimated_cycle_s:8};
}
function result(count=2){
  const a=program('A'),programs=count===1?[a]:[a,program('B',a)];
  return {revision:programs.at(-1).revision,verified:true,virtual_only:true,allowed:false,programs,blockers:[]};
}
test('the queue pairs companions by complete normalized base name, never by file order or a shared prefix',()=>{
  const c=engine(),input=['PART.DXF','Part.step','part.PDF','part-A.stp','part-a.txt','u\u0308.cad.json','Ü.dxf',
    'lost.pdf','Double.step','DOUBLE.stp','double.txt','part.nc'].map(name=>({name}));
  const {entries,warnings}=c.factoryAutoFiles(input);
  assert.equal(entries.length,3);assert.equal(warnings.length,3);
  assert.equal(entries[0].file,input[1]);assert.equal(entries[0].docs.length,2);
  assert.equal(entries[1].docs[0].name,'part-a.txt');assert.equal(entries[2].docs[0],input[6]);
  assert.ok(warnings.some(s=>s.includes('double')));assert.ok(!entries.some(e=>/double/i.test(e.name)));
});
test('editing queue inputs preserves the originating order and discards old program, report and release state',()=>{
  const c=engine(),s=state();s.plans=[{result:result()}];s.report={allowed:true};
  s.groups=[{rule:{kind:'review'}}];s.actual={captured_at:7};s.floor={index:5};
  c.factoryDrawingSessions.set(s,{cad:s.cad,manual:'note',show:()=>{}});
  const copy=c.factoryAutoCopy(s);
  copy.groups[0].rule.kind='tap';copy.guard.warning_mm=9;copy.meta.revision='B';
  assert.equal(s.groups[0].rule.kind,'review');assert.equal(s.guard.warning_mm,1);assert.equal(s.meta.revision,'A');
  assert.equal(copy.plans.length,0);assert.equal(copy.report,undefined);assert.equal(copy.actual,undefined);
  assert.equal(copy.floor,undefined);assert.equal(c.factoryDrawingSessions.get(copy).show,null);
});
test('method reuse sees every queued drawing, including extraction errors and conflicting companions',()=>{
  const c=engine({factoryProveDrawing:s=>{
    const doc=c.factoryDrawingSessions.get(s)?.doc;
    return {notes:[],rows:doc?[{status:doc.status}]:[]};
  }}),s=state();
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui/factory-reuse.js'),'utf8'),c);
  s.docs=[{doc:{status:'candidate'}},{doc:{status:'mismatch'}},{error:'lost layer'}];
  const report=c.factoryReuseDrawing(s);
  assert.equal(report.rows.map(r=>r.status).join(','),'candidate,mismatch');
  assert.ok(report.notes.includes('lost layer'));assert.equal(c.factoryDrawingSessions.has(s),false);
  assert.ok(c.factoryReuseProblems(s,report).some(s=>s.includes('圖面')));
});
test('cached job geometry is cloned; changed inputs recompute, final composition and readback are never memoized',async()=>{
  const c=engine(),s=state(),calls=[],stats={computed:0,reused:0};
  const native=async(cmd,data)=>{calls.push(cmd);return {moves:[data.x]};};
  const use=()=>c.factoryAutoCache(s,native,stats);
  const first=await use()('plan',{x:1});first.moves[0]=99;
  assert.equal((await use()('plan',{x:1})).moves[0],1);
  await use()('plan',{x:2});await use()('prepare-adaptive',{x:1});await use()('prepare-adaptive',{x:1});
  for(const update of [()=>s.guard.warning_mm++,()=>s.source.tools[0].diameter_mm++,
    ()=>s.blank.diameter++,()=>s.meta.material='steel',()=>s.cad.sha256=hash('changed')]){
    update();await use()('plan',{x:1});
  }
  assert.equal(stats.reused,2);assert.equal(stats.computed,8);
  for(const cmd of ['factory-compose','replay-nc','factory-order','verify']){
    await use()(cmd,{x:1});await use()(cmd,{x:1});assert.equal(calls.filter(v=>v===cmd).length,2);
  }
});
test('failed and oversized geometry results do not become cache hits',async()=>{
  const c=engine(),s=state(),stats={computed:0,reused:0};let calls=0;
  const memo=c.factoryAutoCache(s,async()=>{if(++calls===1)throw Error('no path');return {line:'0'.repeat(510000)};},stats);
  await assert.rejects(memo('plan',{x:1}),/no path/);
  await memo('plan',{x:1});await memo('plan',{x:1});assert.equal(calls,3);assert.equal(stats.reused,0);
});
test('late geometry computed with an old datum cannot replace a new fixture result',async()=>{
  const c=engine(),s=state(),stats={computed:0,reused:0};let finish;
  const old=c.factoryAutoCache(s,()=>new Promise(resolve=>{finish=resolve;}),stats)('plan',{depth:8});
  s.meta.datum='opposite jaw';
  const next=c.factoryAutoCache(s,async()=>({which:'fresh'}),stats);
  assert.equal((await next('plan',{depth:8})).which,'fresh');
  finish({which:'stale'});await old;
  assert.equal((await next('plan',{depth:8})).which,'fresh');
  s.vise.jawWidth=75;
  const changed=c.factoryAutoCache(s,async()=>({which:'changed'}),stats);
  assert.equal((await changed('plan',{depth:8})).which,'changed');
});
function draft(){
  return {project:{tools:[{id:'T1'}],setups:[{id:'A',wcs:54},{id:'B',wcs:55}],
    operations:['A','B'].map(setup=>({id:'op'+setup,setup,tool:'T1',job:{method:'drill'}}))},inferred_setups:[]};
}
const job=(id,side,dependsOn=[])=>({id,side,dependsOn,stage:'wall',feature:'F1',tool:'T1',method:'profile',job:{method:'profile'}});
test('supplementary operations follow their setup and prior jobs, retaining the original job order',()=>{
  const c=engine(),d=draft(),extra={setups:[{id:'C',wcs:56}],jobs:[job('rough','A'),job('finish','A',['rough']),job('side','C')]};
  const joined=c.factoryAutoJoin(d,extra,{warning_mm:2});
  assert.equal(joined.project.operations.map(o=>o.id).join(','),'opA,rough,finish,opB,side');
  assert.equal(joined.extensions[1].dependsOn[0],'rough');
  assert.equal(joined.inferred_setups.join(','),'C');assert.equal(joined.guard.warning_mm,2);
});
test('rejects dependencies across setups, forward references, missing tools, duplicate IDs and conflicting WCS',()=>{
  const c=engine();
  for(const jobs of [[job('a','A'),job('b','B',['a'])],[job('a','A',['b']),job('b','A')],
    [job('opA','A')],[job('a','C')],[{...job('a','A'),tool:'T8'}],[{...job('a','A'),method:'wrong'}]])
    assert.throws(()=>c.factoryAutoJoin(draft(),{setups:[],jobs},{}));
  for(const setup of [{id:'A',wcs:58},{id:'C',wcs:54}])
    assert.throws(()=>c.factoryAutoJoin(draft(),{setups:[setup],jobs:[]},{}));
});
test('whole-part envelope preserves exact NC text and refuses permission, missing verification or a broken dependency',()=>{
  const c=engine(),project=draft().project,r=result(),before=JSON.stringify(r);
  assert.equal(c.factoryAutoCheck(r,project).programs[1].nc,r.programs[1].nc);
  assert.equal(JSON.stringify(r),before);
  for(const change of [x=>x.allowed=true,x=>x.virtual_only=false,x=>x.programs[0].verified=false,
    x=>x.programs[1].guard.status='collision',x=>x.programs.reverse(),x=>x.programs[1].depends_on='stale',
    x=>x.programs[1].nc_sha256='',x=>x.revision='stale']){
    const copy=structuredClone(r);change(copy);assert.throws(()=>c.factoryAutoCheck(copy,project));
  }
});
function candidate(status,seconds,total){
  const r=result();
  return {route:{result:r},programs:r.programs,quality:{status,collision:{status:'review'},checked:2,total:2,issues:[]},
    blocked:status==='blocked',eligible:true,issues:[],seconds,cost:{total},changes:1};
}
test('unverified, blocked and unknown alternatives cannot outrank a reviewed route, regardless of cost or time',()=>{
  const c=engine(),unsafe=candidate('blocked',1,1),unknown=candidate('unknown',3,3),good=candidate('review',600,2000);
  const missing=candidate('review',0,0);missing.route.result.verified=false;
  const near=candidate('review',2,2);near.programs[1].guard.status='near';
  const bad=[missing,unsafe,near,unknown],choice=c.factoryAutoCompare(bad);
  assert.equal(choice.recommended,false);assert.equal(choice.index,3);
  const final=c.factoryAutoCompare([...bad,good]);assert.equal(final.index,4);assert.equal(final.recommended,true);
});
test('ranking uses a common cost basis, falls back to seconds when costs are incomplete, then compares tool changes',()=>{
  const c=engine(),fast=candidate('review',10,900),cheap=candidate('review',25,80);
  assert.equal(c.factoryAutoCompare([fast,cheap]).index,1);
  cheap.cost=null;
  const a=c.factoryAutoCompare([fast,cheap]);assert.equal(a.index,0);assert.equal(a.basis,'seconds');
  cheap.seconds=10;fast.changes=4;
  assert.equal(c.factoryAutoCompare([fast,cheap]).index,1);
  cheap.eligible=false;fast.issues.push('manual');
  assert.equal(c.factoryAutoCompare([fast,cheap]).recommended,false);
});
test('inconsistent review summaries cannot override blocked, empty or machine-near program evidence',()=>{
  const c=engine();
  for(const change of [p=>p.blocked=true,p=>p.quality.collision.status='blocked',p=>p.programs.length=0,p=>p.programs[0].machine_near=true]){
    const plan=candidate('review',1,1);change(plan);
    assert.equal(c.factoryAutoCompare([plan]).recommended,false);
  }
});
