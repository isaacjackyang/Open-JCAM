'use strict';
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),test=require('node:test'),assert=require('node:assert/strict');
const c=vm.createContext({structuredClone,uiText:s=>s,factoryDrawingSessions:new WeakMap(),factoryProveSource:()=>null});
for(const file of ['factory-core','factory-machining','factory-drawing-read','factory-drawing-model','factory-recognition','factory-prove-cam'])
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui/'+file+'.js'),'utf8'),c,{filename:file+'.js'});
function state(){
  const s=structuredClone(c.factoryMachiningDemo());
  s.groups=c.factoryGroups(s.scan);s.demo=false;s.vise.assumed=false;s.meta.datum='FIX';
  return s;
}
function session(s,text){
  const session={unit:'mm',manual:'',applied:'',doc:c.factoryDrawingText(text),cad:s.cad};
  c.factoryDrawingSessions.set(s,session);return session;
}
function sample(){
  const cad={kind:'step_topology',bounds_mm:[[0,0,0],[50,50,20]],edges:[],faces:[]};
  function segment(id,p,q,r,R=r,first=id+'-1',last=id+'-2',extra=[]){
    const v=q.map((x,i)=>x-p[i]),u=v.map(x=>x/Math.hypot(...v));
    for(const [id,center_mm,radius_mm] of [[first,p,r],[last,q,R]])
      if(radius_mm&&!cad.edges.some(e=>e.id===id))cad.edges.push({id,circle:{center_mm,radius_mm,axis:u}});
    const sides=[first,...R?[last]:[],...extra];
    const point=(a,b)=>[a[0],a[1]+b,a[2]];
    cad.faces.push({id,edges:sides,surface:r===R?'Part::GeomCylinder':'Part::GeomCone',
      triangles_mm:[[point(p,r),point(p,-r),point(q,R)],[point(q,R),point(p,-r),point(q,-R)]]});
  }
  return {cad,segment};
}
test('a real STEP topology gives eight different wall stacks and six principal planes',()=>{
  const cad=require('../docs/demos/factory/two-side.cad.json');
  const holes=cad.faces.filter(f=>f.surface==='Part::GeomCylinder').map(f=>({
    id:'H'+f.id,edges:f.edges,through:f.bounds_mm[1][2]-f.bounds_mm[0][2]===12}));
  const {features,planes,issues}=c.factoryRecognitionProfiles({cad,scan:{setups:[{id:'A',holes}]}});
  assert.equal(features.length,8);assert.equal(planes.length,6);assert.equal(issues.length,0);
  assert.equal(features.filter(f=>f.total===12).length,6);
  assert.equal(features.filter(f=>f.total===5).length,2);
  assert.ok(features.every(f=>f.confirmed&&f.angle===0));
});
test('conical tip, cylindrical depth and distance to exterior envelope are distinct',()=>{
  const {cad,segment}=sample();
  segment('barrel',[15,20,20],[15,20,10],3);
  segment('point',[15,20,10],[15,20,8.5],3,0,'barrel-2');
  const f=c.factoryRecognitionProfiles({cad}).features[0];
  assert.equal(f.kind,'point');assert.equal(f.total,11.5);assert.equal(f.tip,1.5);
  assert.equal(f.segments[0].length,10);assert.equal(f.opposite,8.5);assert.equal(f.confirmed,false);
});
test('a planar shoulder joins stacks, opposed blind walls without a shared edge do not join',()=>{
  const {cad,segment}=sample();
  segment('outer',[15,20,20],[15,20,17],4);
  segment('inner',[15,20,17],[15,20,10],2);
  segment('back',[15,20,0],[15,20,7],2);
  cad.faces.push({id:'shoulder',surface:'Part::GeomPlane',edges:['outer-2','inner-1'],
    triangles_mm:[[[15,24,17],[15,22,17],[19,20,17]]]});
  const {features}=c.factoryRecognitionProfiles({cad});
  assert.equal(features.length,2);assert.equal(features[0].kind,'stepped');
  assert.equal(features[0].total,10);assert.equal(features[1].total,7);
});
test('nonparallel walls sharing a trimming edge report each other, angled wall remains distinct',()=>{
  const {cad,segment}=sample();
  cad.edges.push({id:'trim'});
  segment('vertical',[15,20,20],[15,20,4],3,3,'a','b',['trim']);
  segment('horizontal',[0,20,8],[15,20,8],2,2,'c','d',['trim']);
  segment('slope',[30,20,18],[36,20,12],1);
  const {features}=c.factoryRecognitionProfiles({cad});
  assert.equal(features[0].kind,'crossing');assert.equal(features[0].crossings[0],'horizontal');
  assert.equal(features[1].orientation,'side');assert.equal(features[2].kind,'angled');
  assert.equal(features[2].angle,45);assert.ok(features.every(f=>!f.confirmed));
});
test('inconsistent cylinder evidence and missing geometry remain unresolved',()=>{
  const {cad,segment}=sample();
  segment('bad',[15,20,20],[15,20,10],3);
  cad.edges[0].circle.radius_mm=3.3;
  assert.equal(c.factoryRecognitionProfiles({cad}).features.length,0);
  assert.ok(c.factoryRecognitionProfiles({cad}).issues.length);
  assert.ok(c.factoryRecognitionProfiles({}).issues.length);
});
test('pending manual annotations, omitted DXF entities, stale CAD and unit conflicts inhibit proposals',()=>{
  for(const k of ['manual','omitted','stale','unit','reading']){
    const s=state(),d=session(s,'2X Ø6 THRU');
    assert.equal(c.factoryProveIntent(s).proposals.length,1);
    if(k==='manual')d.manual='M6';
    if(k==='omitted')d.doc.omitted=1;
    if(k==='stale')d.cad={};
    if(k==='unit')d.doc.unit='inch';
    if(k==='reading')d.reading=true;
    assert.equal(c.factoryProveIntent(s).proposals.length,0,k);
    assert.ok(c.factoryProveDrawing(s).notes.length);
  }
});
test('an oversized manual line, unparsed machining notes or conflicting page unit never produce a batch suggestion',()=>{
  for(const extra of ['TAP','H7','寸法 inch','']){
    const s=state(),d=session(s,'2X Ø6 THRU\n'+extra);
    if(!extra)d.manual=d.applied='x'.repeat(2050);
    assert.equal(c.factoryProveIntent(s).proposals.length,0);
  }
});
test('explicit local coordinates distinguish same-size hole uses; no inferred tap rule',()=>{
  const s=state();
  const h=s.scan.setups[0].holes[0];h.reverse={...h,y:67};
  session(s,'A X106 Y13 Ø6 H7\nA X106 Y67 M6x1\nB X106 Y67 Ø6 THRU\nA X106 Y7 Ø6\nA X106 Y13 Ø9');
  const plan=c.factoryProveCam(s),loc=plan.recognition.locations;
  assert.equal(loc.length,5);assert.equal(loc[0].purpose,'precision');assert.equal(loc[1].purpose,'thread');
  assert.equal(loc[1].id,'H2');assert.equal(loc[2].id,'H1');
  assert.equal(loc[3].status,'absent');assert.equal(loc[4].status,'mismatch');
  assert.equal(plan.proposals.length,0);assert.ok([...plan.rules.values()].every(rule=>rule.kind==='review'));
});
test('pattern detection requires all pitch positions, rejects duplicates and missing circle members',()=>{
  const pattern=pts=>c.factoryRecognitionPattern({holes:pts.map(([x,y],id)=>({id,x,y}))});
  assert.equal(pattern([[1,1],[1,3],[2,1],[2,3]]).kind,'grid');
  assert.equal(pattern([[1,1],[1,3],[1,5]]).dy,2);
  assert.equal(pattern([[2,0],[0,2],[-2,0],[0,-2]]).diameter,4);
  assert.equal(pattern([[2,0],[0,2],[-2,0]]),null);
  assert.equal(pattern([[1,1],[1,1]]),null);
});
test('datum ranking accounts for rail cutouts, stock allowance, opening and verified vise',()=>{
  const s=state(),planes=['X','Y','Z'].flatMap(axis=>['+','-'].map(sign=>({id:axis+sign,axis,sign,area:20})));
  const r=c.factoryRecognitionDatum(s,planes);
  assert.equal(r.candidates[0].axis,'Y');assert.equal(r.candidates[0].open,83);
  assert.ok(r.candidates[0].valid);assert.ok(r.candidates[1].excluded.includes('F23'));
  s.vise.assumed=true;assert.ok(!c.factoryRecognitionDatum(s,planes).candidates.some(q=>q.valid));
});
test('needle-short flute, blind point and full diameter checks cannot mutate planned tools',()=>{
  const s=state(),t=s.source.tools[3];t.flute_mm=19;
  const before=structuredClone(t),a=c.factoryRecognitionAccess(s)[0];
  assert.ok(a.need>22);assert.ok(a.issues.includes('刃長不足'));
  const h=s.groups[0].holes[0];h.through=false;h.web=1;
  const b=c.factoryRecognitionAccess(s)[0];assert.equal(b.need,20);
  assert.ok(b.full<19);assert.ok(b.issues.some(v=>v.includes('對面孔')));
  assert.deepEqual(t,before);
});
