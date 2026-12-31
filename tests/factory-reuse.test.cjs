'use strict';
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),test=require('node:test'),assert=require('node:assert/strict');
const db=new Map();
const c=vm.createContext({structuredClone,TextEncoder,crypto:require('node:crypto').webcrypto,uiText:s=>s,
  localStorage:{getItem:k=>db.get(k)??null,setItem:(k,v)=>db.set(k,v)},factoryDrawingSessions:new WeakMap(),
  projectPost:p=>p.project_post});
for(const file of ['factory-core','factory-machining','factory-drawing-read','factory-drawing-model','factory-prove-cam','factory-reuse'])
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui/'+file+'.js'),'utf8'),c,{filename:file+'.js'});
function setup(kind='drill'){
  const s=structuredClone(c.factoryMachiningDemo());
  s.demo=false;s.vise.assumed=false;s.meta.datum='left';s.cad.sha256='a'.repeat(64);
  s.scan.setups[0].pockets=[];s.groups=c.factoryGroups(s.scan);
  s.groups[0].rule=kind==='tap'?{kind,entry:'A',nominal:6,pilot:5,pitch:1,threadDepth:10,hand:'right'}:{kind,entry:'A'};
  s.plans=[{result:{verified:true,programs:[{verified:true,nc:'DO NOT COPY'}]}}];s.choice=0;
  s.measurements=[{actual:2,min:1,max:3}];s.checks=['approved'];s.source.tools[0].offset_mm=42;
  return s;
}
function drawing(s){
  c.factoryDrawingSessions.set(s,{unit:'mm',manual:'',applied:'',doc:c.factoryDrawingText('2X Ø6 THRU'),cad:s.cad});
}
async function save(s,family=false){
  const d=c.factoryReuseRead(s),recipe=c.factoryReuseLearn(s,'QA',family);
  return c.factoryReuseWrite(s,d,[...d.recipes,recipe]);
}
test.beforeEach(()=>db.clear());
test('same-version preview recovers a reviewed tap only by explicit commit, never measurements, NC or old approvals',async()=>{
  const data=await save(setup('tap')),s=setup('review'),before=JSON.stringify(s);
  assert.doesNotMatch(JSON.stringify(data),/DO NOT COPY|approved|measurements|offset_mm|remaining_min|verified/);
  const m=c.factoryReuseMatch(s);assert.equal(m.best.match,'exact');
  assert.equal(m.best.proposals.length,2);assert.equal(c.factoryReuseRules(s,m.best).get('H1').pitch,1);
  assert.equal(JSON.stringify(s),before);
  drawing(s);assert.equal(c.factoryReuseMatch(s).best,null);
});
test('cross-drawing templates require an explicit simple hole callout and unique entry, never infer a thread',async()=>{
  await save(setup(),true);const s=setup('review');s.meta.drawing='new';s.cad.sha256='b'.repeat(64);
  assert.equal(c.factoryReuseMatch(s).best,null);
  drawing(s);
  const best=c.factoryReuseMatch(s).best;assert.equal(best.match,'similar');assert.equal(best.proposals.length,2);
  assert.equal(c.factoryReuseRules(s,best).get('H1').kind,'drill');
  db.clear();await save(setup('tap'),true);assert.equal(c.factoryReuseMatch(s).best,null);
});
test('a changed A-side hole marks both setups for downstream verification, moved and removed holes are explicit',async()=>{
  await save(setup(),true);const s=setup('review');s.meta.revision='B';s.cad.sha256='b'.repeat(64);
  s.groups[0].holes[0].dia=7;s.groups[0].holes[1].id='moved';
  const m=c.factoryReuseMatch(s);assert.equal(m.best,null);const r=m.candidates[0];
  assert.equal(r.match,'revision');assert.deepEqual([...r.affected],['A','B']);
  assert.deepEqual(r.changes.map(v=>v.status).join(','),'geometry,new,removed');
});
test('manual methods, changed setup, stock and unprocessed drawing text prevent automatic selection',async()=>{
  await save(setup(),true);
  for(const edit of [s=>s.meta.material='steel',s=>s.blank.allowance=3,s=>s.vise.jawWidth+=10,
    s=>s.meta.datum='other',s=>s.groups[0].rule.kind='manual',s=>s.scan.unresolved.push('x'),
    s=>{drawing(s);c.factoryDrawingSessions.get(s).manual='M6';}]){
    const s=setup('review');edit(s);assert.equal(c.factoryReuseMatch(s).best,null);
  }
});
test('conflicting methods are never selected by majority, repeated training of one drawing counts once',async()=>{
  await save(setup(),true);await save(setup(),true);
  const s=setup('review');
  assert.equal(c.factoryReuseMatch(s).habits[0].count,1);
  await save(setup('tap'),true);
  assert.equal(c.factoryReuseMatch(s).best,null);
});
test('file imports reject extra fields, duplicate identities and altered same-id recipes; demo stays isolated',async()=>{
  const data=await save(setup(),true),s=setup(),demo=setup();demo.demo='floor';
  for(const edit of [r=>r.nc='M30',r=>r.holes[0].rule.approval=true,r=>r.context.box[1]=-1,r=>r.holes.push(r.holes[0])]){
    const bad=structuredClone(data);edit(bad.recipes[0]);assert.throws(()=>c.factoryReuseValidate(bad,false));
  }
  const changed=structuredClone(data);changed.recipes[0].by='other';
  assert.throws(()=>c.factoryReuseMerge(data,changed));
  await save(demo);assert.equal(c.factoryReuseRead(s).recipes.length,1);
  assert.throws(()=>c.factoryReuseMerge(c.factoryReuseRead(demo),data));
  const copy={...data,recipes:[]};
  assert.equal(c.factoryReuseMerge(copy,data)[0].origin,'import');
});
test('stale revisions, changed inputs, tampering and missing readback block a commit',async()=>{
  const s=setup('review'),old=c.factoryReuseRead(s);
  await save(setup());
  await assert.rejects(c.factoryReuseWrite(s,old,[]));
  let best=c.factoryReuseMatch(s).best;
  best.proposals[0].rule.kind='manual';assert.throws(()=>c.factoryReuseRules(s,best));
  best=c.factoryReuseMatch(s).best;
  await save(setup());assert.throws(()=>c.factoryReuseRules(s,best));
  const bad=setup();bad.plans[0].result.verified=false;
  assert.throws(()=>c.factoryReuseLearn(bad,'QA'));
  assert.throws(()=>c.factoryReuseLearn(s,'QA'));
});
