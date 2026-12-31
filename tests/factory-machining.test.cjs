'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const c=vm.createContext({structuredClone,CAM_MATERIALS:require('../data/materials.json')});
for(const file of ['cad-features','factory-machining','factory-machining-panel'])
  vm.runInContext(fs.readFileSync(path.resolve(__dirname,'../ui/'+file+'.js'),'utf8'),c,{filename:file+'.js'});
const sample=()=>structuredClone(c.factoryMachiningDemo());
const plan=data=>{
  const original=structuredClone(data);
  const result=structuredClone(c.factoryMachiningPlan(data));
  assert.deepEqual(data,original);
  return result;
};
test('Two setups, stock allowance and geometric features give ordered trial operations without posting',()=>{
  const result=plan(sample());
  assert.deepEqual(result.features.map(f=>f.kind),['contour','pocket','island','slot','step','hole','hole']);
  assert.deepEqual(result.paths.filter(p=>p.feature==='A-F12').map(p=>p.stage),['rough','rest','finish']);
  assert.equal(result.verified,false);
  assert.equal(result.tools.length,4);
  assert.ok(result.paths.every(p=>p.moves.length>1&&p.moves[0].z===6.5&&p.moves.at(-1).z===6.5));
  assert.ok(result.paths.every(p=>p.moves.every(m=>[m.x,m.y,m.z].every(Number.isFinite))));
  assert.deepEqual(result.paths.slice(-2).map(p=>[p.side,p.stage]),[['B','face'],['B','profile']]);
  assert.ok(result.paths.find(p=>p.stage==='drill').moves[1].z< -21.5);
  assert.ok(!result.paths.some(p=>p.nc||p.verified));
});
test('All cut segments respect both the pocket wall and the rectangular island, including rest cuts',()=>{
  const p=plan(sample());
  for(const op of p.paths.filter(t=>t.feature==='A-F12')){
    const radius=p.tools.find(t=>t.id===op.tool).diameter/2;
    const clearance=radius+(op.stage==='finish'?0:.2);
    for(let i=1;i<op.moves.length;i++){
      const a=op.moves[i-1],b=op.moves[i];
      if(b.rapid)continue;
      for(let k=0;k<=20;k++){
        const x=a.x+(b.x-a.x)*k/20,y=a.y+(b.y-a.y)*k/20;
        assert.ok(Math.min(x-10,64-x,y-16,64-y)>=clearance-1e-7);
        assert.ok(Math.hypot(Math.max(32-x,0,x-44),Math.max(30-y,0,y-46))>=clearance-1e-7);
      }
    }
  }
  const rough=p.paths.find(r=>r.feature==='A-F12'&&r.stage==='rough');
  assert.equal(Math.min(...rough.moves.map(m=>m.z)),-4.85);
  assert.equal(Math.min(...p.paths.find(r=>r.feature==='A-F12'&&r.stage==='finish').moves.map(m=>m.z)),-5);
});
test('Plane topology, a partial circle and a rotated slot survive translation into the setup frame',()=>{
  const s=sample();s.demo=false;
  const a=[10,20,0],b=[130,20,0],d=[10,100,0],e=[130,100,0];
  Object.assign(s.cad,{bounds_mm:[[10,20,-20],[130,100,0]],faces:[
    {id:'F0',surface:'Part::GeomPlane',triangles_mm:[[a,b,e],[a,e,d]]},
    {id:'F1',surface:'Part::GeomPlane',triangles_mm:[[a,b,[130,21,-1]]]}
  ],edges:[{id:'E1',circle:{center_mm:[40,50,0],radius_mm:2},points_mm:[[42,50,0],[40,52,0]]}]});
  s.scan.setups[0].pockets[1].boundary=[[20,20],[50,50],[45,55],[15,25]];
  const r=plan(s);
  assert.equal(r.features.find(f=>f.kind==='contour').rectangle,true);
  assert.equal(r.features.find(f=>f.kind==='radius').radius,2);
  assert.ok(Math.abs(r.features.find(f=>f.kind==='chamfer').angle-45)<1e-6);
  assert.equal(r.features.find(f=>f.id==='A-F18').kind,'slot');
  assert.ok(r.issues.some(v=>v.includes('A-F1')));
  assert.ok(!r.paths.some(p=>p.feature==='A-F1'||p.feature==='A-E1'));
});
test('Crossing boundaries, external islands and uncertain hole intent cannot create a cutting operation',()=>{
  for(const edit of [
    f=>f.boundary=[[10,10],[50,40],[50,10],[10,40]],
    f=>f.islands=[[[1,1],[2,1],[2,2],[1,2]]],
    f=>f.islands=[[[10,16],[15,18],[12,25]]],
    f=>f.depth=21
  ]){
    const s=sample();edit(s.scan.setups[0].pockets[0]);s.groups[0].rule.kind='review';
    const r=plan(s);
    assert.ok(!r.paths.some(p=>p.feature==='A-F12'||p.stage==='drill'));
    assert.ok(r.issues.some(msg=>msg.includes('A-F12')));
  }
});
test('Tool selection honors inventory, slot collisions, cutting reach, tool life and spindle limits',()=>{
  const s=sample();
  s.source.tools[0].remaining_min=0;
  s.source.tools[1].flute_mm=2;
  s.source.machine.max_spindle_rpm=1400;
  s.source.machine.max_cutting_feed_mm_min=75;
  const p=plan(s);
  assert.ok(p.tools.every(t=>t.rpm<=1400&&t.feed<=75&&!['T1','T2'].includes(t.id)));
  assert.ok(p.tools.some(t=>t.id==='T4'));
  s.source.tools[2].slot=s.source.tools[3].slot;
  assert.equal(plan(s).paths.length,0);
  s.source.tools=[];
  assert.equal(plan(s).tools.length,0);
  const short=sample();short.source.tools.forEach(t=>t.remaining_min=.0001);
  assert.equal(plan(short).paths.length,0);
});
test('Material grade, cutting-level factors and exact per-tool presets change the effective trial',()=>{
  const s=sample(),a=plan(s).tools.find(t=>t.id==='T1');
  s.meta.material='AISI 304 退火';
  const steel=plan(s).tools.find(t=>t.id==='T1');
  assert.ok(steel.rpm<a.rpm&&steel.feed<a.feed);
  s.source.tools[0].presets=[{material_id:s.meta.material,speed_mode:'rpm',speed:1300,
    feed_mode:'tooth',feed:.05,down_mm:2,step_mm:3}];
  const preset=plan(s).tools.find(t=>t.id==='T1');
  assert.deepEqual([preset.preset,preset.rpm,preset.feed,preset.down,preset.step],[true,1300,195,2,3]);
  s.meta.material='';assert.equal(plan(s).paths.length,0);
});
test('The native trial accepts only a matching complete XYZ move list and never writes a program',async()=>{
  const p=plan(sample()),op=p.paths.find(r=>r.stage==='rough'),snapshot=structuredClone(op);
  const response={method:'poly_pocket',machine:'xyz',coordinates:'XYZ',
    moves:[{kind:'rapid',xyz:[1,2,5]},{kind:'entry',xyz:[1,2,-1]}]};
  const moves=await c.factoryMachiningTrial(op,async(cmd,body)=>{
    assert.equal(cmd,'plan');assert.deepEqual(body,op.job);body.parameters.dia=0;return response;
  });
  assert.deepEqual(structuredClone(moves),[{x:1,y:2,z:5,rapid:true},{x:1,y:2,z:-1,rapid:false}]);
  assert.deepEqual(op,snapshot);
  for(const invalid of [{moves:[]},{coordinates:'XZ'},{method:'face'}, {moves:[{kind:'cut',xyz:[1,2,NaN]}]}]){
    await assert.rejects(c.factoryMachiningTrial(op,async()=>({...response,...invalid})));
  }
  await assert.rejects(c.factoryMachiningTrial(p.paths.find(t=>t.stage==='rest'),async()=>response));
});
