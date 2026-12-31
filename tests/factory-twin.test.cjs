'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const c=vm.createContext({CAM_MATERIALS:require('../data/materials.json'),TextEncoder,crypto:require('node:crypto').webcrypto});
for(const file of ['factory-machining','factory-twin','factory-twin-view'])
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui',file+'.js'),'utf8'),c);
const near=(x,y)=>assert.ok(Math.abs(x-y)<1e-6,x+" vs "+y);
const tool={id:'D2',diameter:2,flute:5,stickout:10,shank_diameter_mm:2,holder_diameter_mm:8,holder_length_mm:10};
const frame={bounds:{width:30,height:30,thickness:10,allowance:0},warning:0,tools:[tool]};
const move=(x,y,z,rapid=true)=>({x,y,z,rapid});
const route=(moves,side='A',id=tool.id)=>({id:'OP10',tool:id,side,moves});
const run=(moves,spec={})=>c.factoryTwinRun({...frame,paths:[route(moves)],...spec});
const box=(min_mm,max_mm,id='clamp')=>({id,min_mm,max_mm});
test('Continuous cylinder sweep catches a thin obstacle with axial and radial overlap',()=>{
  const obstacle=box([13,9,3],[13.001,11,4]);
  const r=run([move(0,10,2),move(30,10,2)],{fixtures:{A:[obstacle]}});
  assert.equal(r.first.index,1);near(r.first.at,.4);
  assert.equal(r.first.component,'cutter');assert.equal(r.first.body,'clamp');
  assert.equal(r.virtualOnly,true);near(r.removed,0);
  const band={radius:1,low:0,high:1};
  assert.equal(c.factoryTwinSweep([12.1,8.1,3],[12.1,8.1,3],band,obstacle),null);
  assert.equal(c.factoryTwinSweep([0,10,10],[30,10,2],band,obstacle),null);
  near(c.factoryTwinSweep([0,10,4],[30,10,4],band,obstacle),.4);
  assert.equal(run([move(0,7.5,2),move(30,7.5,2)],{warning:.6,fixtures:{A:[obstacle]}}).first.kind,'near');
});
test('Holder, shank, spindle and table, including custom head sections',()=>{
  const moves=[move(0,15,3),move(30,15,3)];
  const head={sections:[{shape:'round',size_mm:[12,12],length_mm:16}]};
  for(const [component,y,z] of [['holder',18,15],['shank',15,11],['spindle',20,24]]){
    const r=run(moves,{machine:{spindle_head:head},fixtures:{A:[box([14,y,z],[15,y+.5,z+.25])]}});
    assert.equal(r.first.component,component);
  }
  const bed={...box([-10,0,-18],[30,30,-12],'table'),frame:'table'};
  const r=run([move(-14,12,-13),move(20,12,-13,false)],{machine:{bodies:[bed]}});
  assert.equal(r.first.body,'table');
  const deep=run([move(12,10,2),move(12,10,-7,false)]);
  assert.equal(deep.first.component,'shank');
});
test('Side B uses A-side stock and scrubbing backward restores surfaces',()=>{
  const plunge=(y,z)=>[move(10,y,2),move(10,y,z,false),move(10,y,2)];
  const a=run(plunge(4,-4));
  const r=run([],{paths:[route(plunge(4,-4)),route(plunge(26,-8),'B')]});
  assert.equal(r.steps[3].pause,true);near(r.removed,a.removed*2.5);
  near(r.initial,r.remaining+r.removed);
  const before=c.factoryTwinStockAt(r,0),first=c.factoryTwinStockAt(r,2),end=c.factoryTwinStockAt(r,5);
  const cell=first.top.indexOf(-4);
  assert.ok(cell>=0);near(before.top[cell],0);near(first.base[cell],-10);near(end.base[cell],-4);
  assert.equal(c.factoryTwinStockAt(r,1).base[cell],-10);
});
test('Rapid or diagonal retract hazards remove no stock and travel checks use machine origin',()=>{
  const r=run([move(15,15,3),move(15,15,-3)]);
  assert.equal(r.first.kind,'rapidStock');near(r.first.at,.5);near(r.removed,0);
  const diagonal=run([move(-9,0,-1),move(-6,1,3)]);
  assert.equal(diagonal.first.kind,'retract');
  const outside=run([move(1,1,2),move(11,1,2)],{origins:{A:[5,0,0]},
    machine:{limits:[[0,10],[0,10],[-20,20]]}});
  assert.equal(outside.first.kind,'travel');near(outside.first.at,.4);
});
test('Tool changes check park and transfer arm path without cutting on inferred links',()=>{
  const data={tools:[tool,{...tool,id:'T2'}],paths:[route([move(5,5,4)]),route([move(20,5,4)],'A','T2')]};
  const bad=run([],{...data,machine:{park:[0,0,20]}});
  assert.equal(bad.first.kind,'change');assert.equal(bad.first.body,'park');
  const arm={min_mm:[0,0,0],max_mm:[1,1,1],path_mm:[[-5,5,-1],[35,5,-1],[-5,5,-1]]};
  const swept=run([],{...data,machine:{park:[5,5,4],tool_changer:arm}});
  assert.equal(swept.first.component,'arm');assert.equal(swept.first.body,'stock');
  assert.ok(swept.gaps.includes('link'));near(swept.removed,0);
});
test('Moving machine bodies collide with a fixture between endpoints',()=>{
  const head={...box([0,2,4],[1,3,6],'head'),frame:'spindle'};
  const fixture=box([10,12,7],[10.1,12.1,7.1],'vise');
  const r=run([move(0,10,2),move(30,10,2)],{fixtures:{A:[fixture]},machine:{bodies:[head]}});
  assert.equal(r.first.component,'head');assert.equal(r.first.body,'vise');
});
test('Missing or invalid inputs cannot yield a clean report',()=>{
  const path=[move(1,1,2),move(2,2,3)];
  assert.throws(()=>run(path,{tools:[]}));
  assert.throws(()=>run(path,{machine:{model:'ac'}}));
  assert.throws(()=>run([move(NaN,0,1)]));
  assert.throws(()=>run(path,{fixtures:{A:[box([0,0,1],[1,1,0])]}}));
  assert.throws(()=>run([move(1,1,1),{x:0,y:0,z:0}]));
  const r=run(path);
  for(const key of ['origin','limits','machine','fixture','grid','spindle','table'])assert.ok(r.gaps.includes(key));
});
test('P3 readback uses NC digest, setup origin and line number, and rejects a changed file',async()=>{
  const program={id:'A',origin_mm:[2,3,4],verified:true,lines:2,nc:'verified fixture',
    nc_sha256:require('node:crypto').createHash('sha256').update('verified fixture').digest('hex')};
  const result={verified:true,project:{setups:[{id:'A'}],operations:[{setup:'A'}],tools:[tool]},programs:[program]};
  const trace=['begin','cut'].map((kind,i)=>({op:'OP10',kind,tool:tool.id,q:[12,13,5-i,0,0],nc_line:i+1}));
  c.engineCall=async(command,{nc})=>{
    assert.equal(command,'replay-nc');assert.equal(nc,'verified fixture');
    return {readback:{lines:2,verification:'part_machine_word_readback'},milling_replay:{remaining:{}},plan:{trace}};
  };
  const input=await c.factoryTwinReadback(result);
  const step=run([],input).steps[1];
  assert.equal(step.motion,'cut');assert.deepEqual([...step.to],[10,10,0]);assert.equal(step.line,2);
  program.nc+=' ';
  await assert.rejects(c.factoryTwinReadback(result),/changed/);
  assert.throws(()=>c.factoryTwinTrace([{...trace[0],q:[0,0,0,1,0]}],program),/unsupported/);
});
test('Training fixture stops before C1 with both setups visible',async()=>{
  const source=c.factoryMachiningDemo(),snapshot=JSON.stringify(source);
  const r=c.factoryTwinRun(await c.factoryTwinInput(source,'demo'));
  assert.equal(r.first.body,'C1');assert.equal(r.first.kind,'collision');
  assert.equal(r.first.index,2);assert.equal(r.first.component,'cutter');
  near(r.first.tip[0],58.02086962845);near(r.first.tip[1],-2.5);
  assert.equal(r.machine.layout,'c_frame_table_xy');
  assert.ok(r.bodies.A.some(b=>b.frame==='spindle'));
  assert.ok(r.steps.some(s=>s.pause&&s.side==='B'));
  assert.ok(r.steps.some(s=>s.motion==='change'));
  assert.equal(JSON.stringify(source),snapshot);
  for(const idx of [0,r.first.index,r.steps.length-1]){
    let volume=0;
    c.factoryTwinRows(r,r.steps[idx],(x,y,z,X,Y,Z)=>volume+=(X-x)*(Y-y)*(Z-z));
    near(volume,r.initial-(r.steps[idx].hit?r.steps[idx].before:r.steps[idx].removed));
  }
});
