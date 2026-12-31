'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const q=vm.createContext({structuredClone});
vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui/factory-quality.js'),'utf8'),q);
function fixture(){
  const face=z=>({triangles_mm:[[[0,0,z],[2,0,z],[2,2,z]],[[0,0,z],[2,2,z],[0,2,z]]]});
  const cad={sha256:'a'.repeat(64),exchange_base64:'CAD',bounds_mm:[[0,0,0],[2,2,2]],faces:[face(0),face(2)]};
  const stock={model_origin_mm:[0,0,0],model_axes:[[1,0,0],[0,1,0],[0,0,1]],
    bounds_mm:[[0,0,0],[3,2,2]],shape:[3,2,2],occupied:[0,2,3,5,6,8,9,11]};
  const tool={id:'T',diameter_mm:2,flute_mm:3,stickout_mm:4,flutes:2,
    presets:[{material_id:'al',speed_mode:'rpm',speed:2000,feed_mode:'minute',feed:200}]};
  const project={cad,material_id:'al',setups:[{id:'A'}],machine:{max_spindle_rpm:3000,max_cutting_feed_mm_min:500},tools:[tool],
    operations:[{id:'O',setup:'A',tool:'T',job:{method:'drill',parameters:{depth:2,holes:[[1,1]]},spindle_rpm:2000,feed_mm_min:200}}]};
  const programs=[{id:'A',verified:true,revision:'R',nc:'fixture',nc_sha256:'b'.repeat(64),stock:{before_sha256:'s',after_sha256:'t',remaining_mm3:8},
    ops:[{id:'O',group:'G',method:'drill',tool:'T'}]}];
  const hole={id:'H1',kind:'hole',through:true,dia:2,x:1,y:1,top:0,bottom:-2};
  const state={cad,blank:{kind:'current'},scan:{setups:[{id:'A',holes:[hole]}]},groups:[{no:'G',holes:[hole],rule:{kind:'drill'}}]};
  const plan={project,programs,jobs:[],route:{result:{verified:true,revision:'R',stock,project,programs}}};
  const solid={step:12,last_step:12,bounds_source:'explicit',target_status:'solid',missing_mm3:0,gouge_mm3:0,residual_mm3:0,
    positioning_contact_steps:[],missing_triangles:[],residual_triangles:[]};
  const options={call:async(cmd,input)=>{assert.equal(cmd,'stock-probe');assert.equal(input.stock,stock);return {cells:8,volume_mm3:8};},
    exact:async(cmd,input)=>{assert.equal(cmd,'exact-stock');assert.equal(input.project,project);return solid;},
    collision:async()=>({virtualOnly:true,status:'review',programs:1,segments:20,issues:0})};
  return {state,plan,stock,cad,options,solid,tool,hole};
}
test('CAD target projection follows the stock frame and marks excess and missing material independently',()=>{
  const {cad,stock}=fixture();
  const equal=q.factoryQualityGrid(cad,stock);
  assert.equal(equal.excess+equal.missing+equal.unverified,0);assert.equal(equal.target,8);
  stock.occupied=[1,5,6,8,9,11];
  const delta=q.factoryQualityGrid(cad,stock);
  assert.equal(delta.excess,1);assert.equal(delta.missing,1);assert.deepEqual([...delta.first_mm],[.5,.5,.5]);
  stock.model_axes=[[1,0,0],[0,-1,0],[0,0,-1]];stock.model_origin_mm=[0,2,2];
  const flip=q.factoryQualityGrid(cad,stock);assert.equal(flip.excess,1);assert.equal(flip.missing,1);
  stock.model_axes[1]=[0,1,0];assert.throws(()=>q.factoryQualityGrid(cad,stock));
});
test('Ambiguous or over-budget geometry cannot claim full comparison',()=>{
  const {cad,stock}=fixture();
  stock.occupied=[1,4,3,6];assert.throws(()=>q.factoryQualityGrid(cad,stock));
  stock.occupied=[0,3];stock.shape=[200000,10,100];assert.throws(()=>q.factoryQualityGrid(cad,stock));
  stock.shape=[3,2,2];cad.faces.pop();assert.throws(()=>q.factoryQualityGrid(cad,stock));
});
test('A fully matched synthetic review is virtual; report excludes geometry, NC text and grants',async()=>{
  const {state,plan,options}=fixture();
  const report=await q.factoryQuality(state,plan,options);
  assert.equal(report.status,'review');assert.equal(report.allowed,false);assert.equal(report.checked,1);
  assert.equal(report.loads[0].chip,.05);assert.equal(report.loads[0].ratio,1);
  assert.doesNotMatch(JSON.stringify(report),/triangles|exchange_base64|fixture|pixels/);
});
test('Missing tap, walls and islands stay visible even when residual grid agrees',async()=>{
  const {state,plan,options}=fixture();
  state.groups[0].rule.kind='tap';state.scan.setups[0].pockets=[{face:'F1',islands:[[]]}];
  const report=await q.factoryQuality(state,plan,options);
  assert.equal(report.status,'unknown');assert.ok(report.coverage[0].missing.includes('tap'));
  assert.ok(report.coverage[1].missing.includes('island'));
});
test('A shared group label cannot stand in for an omitted opening',async()=>{
  const {state,plan,options,hole}=fixture();
  const second={...hole,id:'H2',x:1.2};
  state.groups[0].holes.push(second);state.scan.setups[0].holes.push(second);
  const report=await q.factoryQuality(state,plan,options);
  assert.equal(report.checked,1);assert.equal(report.total,2);
  assert.ok(report.coverage.find(row=>row.id==='H2').missing.includes('drill'));
});
test('Stale jobs, incorrect order and final volume mismatch block the result',async()=>{
  for(const change of [
    ({plan})=>plan.jobs.push({id:'O',feature:'H1',tool:'T',method:'drill',side:'A',stage:'pilot',job:plan.project.operations[0].job,dependsOn:'MISSING'}),
    ({plan})=>plan.programs[0].stock.remaining_mm3=5,
    ({plan})=>plan.programs[0].ops[0].tool='T2',
    ({options,plan,solid})=>options.exact=async()=>{plan.programs[0].nc+=' edit';return solid;}
  ]){
    const x=fixture();change(x);assert.equal((await q.factoryQuality(x.state,x.plan,x.options)).status,'blocked');
  }
});
test('An exact gouge, a positioning touch or NC collision prevents a benign grid from masking it',async()=>{
  for(const change of [x=>x.solid.gouge_mm3=.01,x=>x.solid.positioning_contact_steps=[2],
      x=>x.options.collision=async()=>({status:'blocked',first:{line:5}})]){
    const x=fixture();change(x);assert.equal((await q.factoryQuality(x.state,x.plan,x.options)).status,'blocked');
  }
});
test('A partial solid calculation or absent CAD service is unresolved',async()=>{
  const x=fixture();x.solid.step=0;
  assert.equal((await q.factoryQuality(x.state,x.plan,x.options)).status,'unknown');
  x.options.exact=false;
  assert.equal((await q.factoryQuality(x.state,x.plan,x.options)).status,'unknown');
});
test('Thin web, deep pocket, overhang, missing recipe and hard feed caps remain separate checks',async()=>{
  const x=fixture();
  x.hole.dia=.2;x.state.scan.setups[0].holes.push({...x.hole,id:'H2',x:1.4});
  x.state.scan.setups[0].pockets=[{face:'F1',depth:1.9,closed:true,boundary:[[.4,.4],[1,.4],[1,1],[.4,1]]}];
  x.tool.presets=[];x.tool.stickout_mm=10;x.plan.project.operations[0].job.feed_mm_min=600;
  const report=await q.factoryQuality(x.state,x.plan,x.options);
  assert.equal(report.status,'blocked');assert.equal(report.loads[0].ratio,null);assert.equal(report.loads[0].reach,5);
  assert.ok(report.walls.some(w=>w.kind==='孔間薄壁'));assert.ok(report.walls.some(w=>w.kind==='深腔'));
});
