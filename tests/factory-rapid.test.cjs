'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const context=()=>{
  const c=vm.createContext({
    modelToSetup:(s,p)=>s.model_axes.map(a=>a.reduce((n,x,i)=>n+x*(p[i]-s.model_origin_mm[i]),0)),
    setupToModel:(s,p)=>s.model_origin_mm.map((x,i)=>s.model_axes.reduce((n,a,k)=>n+a[i]*p[k],x))
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui/factory-twin.js'),'utf8'),c);
  return c;
};
const c=context();
const profile=(mode='independent')=>({mode,axis_velocity:{X:60,Y:600,Z:300},axis_acceleration:{X:10,Y:100,Z:50}});
const move=(x,y,z,nc_line=22)=>({x,y,z,rapid:true,nc_line});
const clamp={id:'C1',min_mm:[.9,9.9,5.1],max_mm:[1.1,10.1,5.2]};
const tool={id:'T7',diameter_mm:.4,flute_mm:2,stickout_mm:8,shank_diameter_mm:.6,holder_diameter_mm:4,holder_length_mm:14};
const machine={model:'xyz',limits:[[-50,50],[-50,50],[-50,50]],
  bodies:[{frame:'table',id:'table',min_mm:[-10,-10,-14],max_mm:[30,30,-11]}],
  spindle_head:{sections:[{shape:'round',length_mm:30,size_mm:[14,14]}]}};
const fixture=(rapid,extra={})=>({bounds:{width:20,height:20,thickness:10},origins:{A:[0,0,0]},warning:.05,
  paths:[{id:'OP4',tool:'T7',side:'A',moves:[move(0,0,5,21),move(10,10,5)]}],rapid,tools:[tool],
  machine,fixtures:{A:[clamp]},...extra});
const near=(x,y,eps=1e-8)=>assert.ok(Math.abs(x-y)<eps,x+' ≠ '+y);
test('Missing and invalid velocity profiles cannot silently select linear interpolation',()=>{
  assert.equal(c.factoryRapidProfile().mode,'unknown');
  for(const p of [{},{mode:'coordinated'},{...profile(),axis_velocity:{X:1,Y:2}},{...profile(),mode:'unknown'},
      {...profile(),axis_acceleration:{X:1,Y:0,Z:1}},{...profile(),axis_velocity:{X:1,Y:Infinity,Z:1}},
      {...profile(),approved:true}])assert.throws(()=>c.factoryTwinRun(fixture(p)),/invalid rapid profile/);
});
test('Independent axes catch a dogleg at C1 missed by a coordinated line and retain the original NC line',()=>{
  const linear=c.factoryTwinRun(fixture(profile('coordinated')));
  assert.equal(linear.first,null);assert.equal(linear.rapid.segments,1);
  near(linear.rapid.seconds,10.1);
  const independent=c.factoryTwinRun(fixture(profile()));
  near(independent.rapid.seconds,10.1);
  assert.ok(independent.rapid.segments>6);assert.equal(independent.rapid.multi_axis,1);
  assert.equal(independent.first.body,'C1');assert.equal(independent.first.component,'cutter');
  const step=independent.steps[independent.first.index];
  assert.equal(step.line,22);assert.equal(step.id,'OP4');
  assert.equal(independent.nearest.clearance_mm,0);assert.equal(independent.nearest.line,22);
  assert.deepEqual([...independent.steps.at(-1).to],[10,10,5]);
  near(independent.removed,0);
});
test('Independent profiles handle short triangular moves, a negative axis and acceleration bounds',()=>{
  const trajectory=c.factoryRapidMotion([1,0,3],[.98,.05,3],profile());
  near(trajectory.seconds,2*Math.sqrt(.02/10));
  assert.ok(trajectory.pieces.every(part=>part.error<=.01000001&&part.to[2]===3&&part.to[0]>=.98));
  assert.deepEqual([...trajectory.pieces.at(-1).to],[.98,.05,3]);
  const single=c.factoryRapidMotion([1,0,0],[1,0,-3],profile());
  near(single.seconds,.7);assert.equal(single.pieces.length,1);
});
test('Unspecified simultaneous G0 covers the whole reachable box, even between the endpoints',()=>{
  const r=c.factoryTwinRun(fixture());
  assert.equal(r.first.body,'C1');assert.equal(r.first.envelope,true);assert.equal(r.rapid.unknown,1);
  assert.equal(r.rapid.seconds,null);assert.ok(r.gaps.includes('rapidEnvelope'));
  const head={frame:'spindle',id:'nose',min_mm:[-.05,3.95,5],max_mm:[.05,4.05,5.5]};
  const wall={...clamp,id:'fixture2',min_mm:[.9,13.9,10.1],max_mm:[1.1,14.1,10.2]};
  const check=c.factoryTwinRun(fixture(undefined,{machine:{...machine,bodies:[...machine.bodies,head]},fixtures:{A:[wall]}}));
  assert.equal(check.first.component,'nose');assert.equal(check.first.body,'fixture2');
});
test('Nearest conservative gap identifies the line and component without inventing a collision',()=>{
  const close={id:'C2',min_mm:[4,1,2],max_mm:[5,2,3]};
  const r=c.factoryTwinRun(fixture(undefined,{fixtures:{A:[close]},
    paths:[{id:'OP4',tool:'T7',side:'A',moves:[move(0,0,2,20),move(8,0,2,32)]}]}));
  assert.equal(r.first,null);assert.equal(r.rapid.unknown,0);
  assert.equal(r.nearest.component,'cutter');assert.equal(r.nearest.body,'C2');
  near(r.nearest.clearance_mm,.8,.00011);assert.equal(r.nearest.line,32);
});
const frame={model_axes:[[1,0,0],[0,1,0],[0,0,1]],model_origin_mm:[0,0,0]};
function voxels(setup=frame){
  const initial={...frame,shape:[1,1,1],bounds_mm:[[0,0,-1],[1,1,0]],occupied:[0,1]};
  return c.factoryTwinVoxels({initial,events:[[1,[0,1]]],remaining:{...initial,occupied:[]}},setup,
    [{kind:'begin'},{kind:'cut'}]);
}
test('A cutter clipping only an occupied corner is conservatively held before and after a flip',()=>{
  const band={id:'cutter',low:0,high:.5,radius:.2};
  for(const setup of [frame,{model_axes:[[1,0,0],[0,-1,0],[0,0,-1]],model_origin_mm:[0,1,-1]}]){
    const model=voxels(setup);
    const hit=(x,y)=>model.contact([x,y,-.8],[x,y,2],band,0,tool);
    const edge=hit(-.1,-.1);assert.ok(edge.near&&edge.partial);
    assert.equal(hit(-.15,-.15),null);
    assert.equal(model.contact([.5,.5,0],[.5,.5,3],band,0,tool),null);
    assert.ok(model.contact([-1,-.1,-.3],[2,-.1,-.3],band,0,tool).partial);
    model.advance(1);assert.equal(hit(-.1,-.1),null);model.complete();
  }
});
test('Unknown motion covers voxel contacts away from the nominal line, without consuming removal events',()=>{
  const model=voxels(),band={id:'cutter',low:0,high:.4,radius:.2};
  const line=[[-2,-2,-.5],[.5,10,-.5],band,0,tool];
  assert.equal(model.contact(...line),null);
  assert.ok(model.contact(...line,true)?.partial);
  assert.ok(model.contact(...line,true)?.partial);
  model.advance(1);assert.equal(model.contact(...line,true),null);model.complete();
});
test('P7 diagnostic blocks a potential envelope contact and keeps a clear but unverified rapid unresolved',async()=>{
  const core=context(),state={cad:{},choice:0,plans:[{result:{verified:true,project:{},programs:[{guard:{status:'clear'}}]}}]};
  // Hold the existing verified NC path fixed while changing only the controller and fixture.
  const input=fixture(undefined,{stats:{},voxels:{}});
  core.factoryTwinInput=async()=>input;
  const risk=await core.factoryProveCollision(state);
  assert.equal(risk.status,'blocked');assert.equal(risk.rapid.unknown,1);assert.equal(risk.first.envelope,true);
  assert.equal(risk.first.tip,null);assert.equal(risk.first.line,22);assert.equal(risk.nearest.body,'C1');
  input.fixtures.A=[{id:'C3',min_mm:[21,21,5],max_mm:[22,22,6]}];
  assert.equal((await core.factoryProveCollision(state)).status,'unknown');
  state.rapid=input.rapid=profile();
  assert.equal((await core.factoryProveCollision(state)).status,'review');
  core.factoryTwinInput=async()=>{state.rapid=profile('coordinated');return input;};
  assert.equal((await core.factoryProveCollision(state)).status,'blocked');
});
