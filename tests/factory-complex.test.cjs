'use strict';
const vm=require('node:vm'),fs=require('node:fs'),path=require('node:path'),child=require('node:child_process');
const test=require('node:test'),assert=require('node:assert/strict');
const ctx=vm.createContext({structuredClone,uiText:s=>s,CAM_METHODS:require('../data/methods.json'),CAM_MATERIALS:require('../data/materials.json')});
for(const name of ['cad-features','auto-machining','factory-machining','factory-prove-paths','factory-complex'])
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui',name+'.js'),'utf8'),ctx);
const preset={material_id:'6061-T6',speed_mode:'rpm',feed_mode:'minute',speed:3200,feed:260,entry_feed_mm_min:70,step_mm:.6};
function fixture(){
  const s=ctx.factoryMachiningDemo();
  s.source.tools.push({...s.source.tools[2],id:'V',slot:5,role:'v',v_angle_deg:90,tip_radius_mm:0,presets:[preset]});
  Object.assign(s.scan.setups[0].holes[0],{kind:'counterbore',bore:10,step:-4});
  return s;
}
const edges=[{feature:'A-F12',method:'chamfer',width:.3,angle:90},{feature:'A-outline',method:'deburr',width:.2,angle:90}];
function fallback(cmd,job){
  if(cmd==='prepare-adaptive')throw Error('not supported');
  assert.equal(cmd,'plan');
  const {method,parameters:p}=job;
  const z=-(p.depth-p.floor),x=(p.boundary?.[0]?.[0]??0)+p.dia/2+.3,y=(p.boundary?.[0]?.[1]??0)+p.dia/2+.3;
  return {method,machine:'xyz',coordinates:'XYZ',moves:[
    {kind:'rapid',xyz:[x,y,p.safe]},{kind:'entry',xyz:[x,y,z]},
    {kind:'cut',xyz:[x,y+8,z]},{kind:'retract',xyz:[x,y+8,p.safe]}]};
}
function ordered(plan){
  const seen=new Map();
  for(const j of plan.jobs){
    assert.ok(/^P9-\d{3}$/.test(j.id));assert.equal(j.job.method,j.method);
    assert.equal(j.verified,false);assert.ok(!seen.has(j.id));
    for(const parent of j.dependsOn)assert.equal(seen.get(parent),j.side);
    seen.set(j.id,j.side);
  }
}
test('Whole-part extensions preserve source, link rough/rest/floor/walls/island, avoid duplicate base drills',async()=>{
  const s=fixture(),before=JSON.stringify(s);
  const route={setups:[{id:'A',groups:s.groups}],result:{project:{operations:[
    {setup:'A',job:{method:'peck',parameters:{holes:[[106,67]]}}}]}}};
  const plan=await ctx.factoryComplexPlan(s,route,{call:fallback,edges});
  assert.equal(JSON.stringify(s),before);ordered(plan);
  const stages=id=>Array.from(plan.jobs.filter(j=>j.feature===id),j=>j.stage);
  assert.deepEqual(stages('A-F12'),['rough','rest','floor','wall','island','chamfer']);
  assert.deepEqual(stages('A-outline'),['deburr']);assert.deepEqual(stages('H1'),['pilot','shoulder']);
  assert.deepEqual(stages('H2'),[]);
  assert.ok(plan.notes.some(x=>x.includes('not supported')));
  assert.ok(plan.issues.some(x=>x.includes('A-F23')));
  const rest=plan.jobs.find(j=>j.feature==='A-F12'&&j.stage==='rest');
  assert.equal(rest.stockSource,rest.dependsOn[0]);
  const p=rest.job.parameters;
  assert.ok(p.stock_grid.flat().some(v=>v<0));assert.ok(p.stock_grid.flat().some(v=>v===0));
  const index=(n,k)=>Math.floor((n-p.grid_origin_mm[k])/p.cell);
  assert.equal(p.top[index(36,1)][index(38,0)],0);
  for(const [j,r] of p.stock_grid.entries())for(const [i,v] of r.entries())assert.ok(v<=0&&v>=p.top[j][i]);
});
test('Invalid or implicit edge requirements do not generate chamfers or substitute cutters',async()=>{
  const s=fixture();
  const candidate=await ctx.factoryComplexPlan(s,{}, {call:fallback,edges:[{...edges[0],width:0},{...edges[1],angle:60}]});
  assert.ok(!candidate.jobs.some(j=>['chamfer','deburr'].includes(j.stage)));
  const bad=await ctx.factoryComplexPlan(s,{}, {call:()=>({moves:[]})});
  assert.ok(!bad.jobs.some(j=>['rest','floor','wall','island'].includes(j.stage)));
  assert.ok(!bad.jobs.some(j=>['chamfer','deburr'].includes(j.stage)));
  assert.ok(bad.issues.length);
  s.source.machine.model='xyz_ac';
  assert.equal((await ctx.factoryComplexPlan(s,{}, {call:fallback})).jobs.length,0);
});
test('Blind hole finish requires full reach and a cutter covering the center. Omitted holes stay omitted',async()=>{
  const s=fixture();
  Object.assign(s.scan.setups[0].holes[0],{kind:'hole',through:false,bottom:-6});
  const run=()=>ctx.factoryComplexPlan(s,{}, {call:fallback});
  const p=await run();
  assert.equal(p.jobs.find(j=>j.feature==='H1').method,'helix_bore');
  s.groups[0].rule.kind='omit';assert.ok(!(await run()).jobs.some(j=>j.feature==='H1'));
  s.groups[0].rule.kind='drill';s.source.tools[2].flute_mm=3;
  assert.ok(!(await run()).jobs.some(j=>j.feature==='H1'));
});
test('All four inferred setups are right handed at the actual stock face; oblique axes stay unresolved',()=>{
  const s=fixture(),frames=ctx.factoryComplexFrames(s.cad);
  assert.deepEqual(Array.from(frames,x=>x.id),['XP','XN','YP','YN']);
  for(const frame of frames){
    const [x,y,z]=frame.model_axes;
    assert.deepEqual([x[1]*y[2]-x[2]*y[1],x[2]*y[0]-x[0]*y[2],x[0]*y[1]-x[1]*y[0]].map(Math.round).map(v=>v||0),Array.from(z));
    const [a,b]=s.cad.bounds_mm;
    for(let mask=0;mask<8;mask++){
      const [u,v,w]=ctx.featureFrame(frame).point(a.map((n,i)=>mask&(1<<i)?b[i]:n));
      assert.ok(u>=0&&v>=0&&w<=0);
    }
  }
  s.cad.edges.push({circle:{axis:[.6,0,.8]}});const issues=[];
  assert.equal(ctx.factoryComplexIndex(s,m=>issues.push(m)).length,0);assert.ok(issues.length);
});
const exe=process.env.OPEN_JCAM_TEST_CLI;
function native(cmd,input){
  const file=typeof input==='string';
  const body=child.execFileSync(exe,file?[cmd,input]:[cmd],{input:file?undefined:JSON.stringify(input),
    encoding:'utf8',windowsHide:true,maxBuffer:64*1024*1024,timeout:120000});
  return JSON.parse(body);
}
test('Native planner accepts every island, rest, counterbore, edge and adaptive method job',{skip:!exe},async()=>{
  const p=await ctx.factoryComplexPlan(fixture(),{}, {call:native,edges});
  ordered(p);
  for(const method of ['adaptive_pocket','poly_pocket','rest_flat','poly_profile','peck','helix_bore','chamfer','deburr'])
    assert.ok(p.jobs.some(j=>j.method===method),method);
  for(const j of p.jobs)assert.ok(native('plan',j.job).moves.length>=3,j.id);
});
test('Native STEP surface projection and real rotated STEP hole recognition',{skip:!exe},async()=>{
  const s=fixture();s.demo=false;
  s.source.tools.push({...s.source.tools[2],id:'B',slot:6,role:'ball',presets:[preset]});
  s.cad=native('import-step',path.join(__dirname,'../examples/sloped-plate.step'));s.scan=native('factory-scan',s.cad);s.groups=[];
  const p=await ctx.factoryComplexPlan(s,{}, {call:native});ordered(p);
  assert.ok(p.jobs.some(j=>j.method==='mesh_rough'));assert.ok(p.jobs.some(j=>j.method==='mesh_steep_shallow'));
  for(const j of p.jobs)assert.ok(native('plan',j.job).moves.length>=3);
  const cad=native('import-step',path.join(__dirname,'../docs/demos/factory/two-side.step'));
  const rotate=([x,y,z])=>[z,x,y];
  cad.bounds_mm=cad.bounds_mm.map(rotate);
  for(const e of cad.edges){
    e.points_mm=e.points_mm.map(rotate);
    if(e.circle){e.circle.axis=rotate(e.circle.axis);e.circle.center_mm=rotate(e.circle.center_mm);}
  }
  for(const f of cad.faces)f.triangles_mm=f.triangles_mm.map(t=>t.map(rotate));
  const indexed=ctx.factoryComplexIndex({cad},()=>{});
  assert.equal(indexed.length,1);assert.equal(indexed[0].frame.id,'XP');assert.equal(indexed[0].holes.length,6);
});
test('P9 pocket STEP has one island, one Y reclamp and four unique pilot positions',{skip:!exe},async()=>{
  const s=fixture();s.demo=false;
  s.cad=native('import-step',path.join(__dirname,'../docs/demos/factory/pocket.step'));
  s.scan=native('factory-scan',s.cad);
  const front=s.scan.setups[0];
  assert.equal(front.holes.length,4);assert.equal(front.pockets.length,1);
  assert.equal(front.pockets[0].islands.length,1);assert.equal(front.pockets[0].closed,true);
  s.groups=[{side:'A',holes:front.holes,rule:{kind:'drill',entry:'A'}}];
  const tool=s.source.tools.find(t=>t.id==='T4');
  Object.assign(tool,{flute_mm:52,stickout_mm:58});
  const p=await ctx.factoryComplexPlan(s,{}, {call:native});ordered(p);
  assert.equal(p.setups.length,1);assert.equal(p.setups[0].id,'YP');
  assert.equal(p.jobs.filter(j=>j.side==='YP').length,1);
  assert.equal(p.jobs.filter(j=>j.stage==='drill'&&j.side==='A').length,4);
  assert.ok(p.jobs.some(j=>j.stage==='island'));assert.ok(p.jobs.some(j=>j.stage==='rest'));
  for(const j of p.jobs)assert.ok(native('plan',j.job).moves.length>=3);
});
