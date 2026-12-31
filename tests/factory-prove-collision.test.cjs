'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),crypto=require('node:crypto');
const c=vm.createContext({TextEncoder,crypto:crypto.webcrypto,structuredClone,
  modelToSetup:(s,p)=>s.model_axes.map(a=>a.reduce((n,x,i)=>n+x*(p[i]-s.model_origin_mm[i]),0)),
  setupToModel:(s,p)=>s.model_origin_mm.map((x,i)=>s.model_axes.reduce((n,a,k)=>n+a[i]*p[k],x))});
vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui/factory-twin.js'),'utf8'),c);
const fixture=()=>{
  const frame={model_axes:[[1,0,0],[0,1,0],[0,0,1]],model_origin_mm:[0,0,0]};
  const setup={...frame,id:'A',origin_mm:[0,0,0]};
  const machine={model:'xyz',limits:[[-20,20],[-20,20],[-20,40]],park:[.5,.5,5,0,0],
    spindle_head:{sections:[{shape:'round',size_mm:[4,4],length_mm:8}]},
    bodies:[{id:'table',frame:'table',min_mm:[-20,-20,-15],max_mm:[20,20,-6]}]};
  const tool={id:'T1',role:'flat',diameter_mm:.95,flute_mm:2,shank_diameter_mm:.95,stickout_mm:6,
    holder_diameter_mm:4,holder_length_mm:6};
  const guard={warning_mm:.1};
  const nc='G17 G90\nG1 X0.5 Y0.5 Z-1 F60\nG1 Z5 F100\n';
  const program={id:'A',origin_mm:[0,0,0],verified:true,revision:'r1',lines:3,nc,
    nc_sha256:crypto.createHash('sha256').update(nc).digest('hex'),ops:[{id:'OP10',method:'drill'}],
    guard:{status:'clear',bodies:[{id:'C1',min_mm:[2,0,-5],max_mm:[3,1,0]}]}};
  const trace=['begin','cut','retract'].map((kind,i)=>({kind,op:'OP10',tool:'T1',nc_line:i+1,q:[.5,.5,i===1?-1:5,0,0]}));
  const initial={...frame,shape:[1,1,4],bounds_mm:[[0,0,-4],[1,1,0]],occupied:[0,4]};
  const remaining={...initial,occupied:[0,3]},events=[[1,[3,4]]];
  const replay={plan:{trace},readback:{lines:3,verification:'part_machine_word_readback'},milling_replay:{initial,remaining,events}};
  const project={setups:[setup],operations:[{setup:'A'}],tools:[tool],machine};
  const result={project,programs:[program],verified:true,revision:'r1',stock:remaining,trace_samples:3,guard};
  const state={cad:{bounds_mm:[[0,0,-4],[1,1,0]]},source:{machine},plans:[{result}],choice:0,guard};
  const calls=[];
  c.engineCall=async(command,input)=>{
    calls.push(command);
    if(command==='factory-program'){
      assert.equal(input.programs[0].revision,'r1');
      return result;
    }
    assert.equal(command,'replay-nc');assert.equal(input.nc,nc);
    return replay;
  };
  return {state,result,trace,setup,program,replay,calls};
};
test('Verified NC is submitted again and replayed with the exact event stream; summary contains no NC, mesh or voxels',async()=>{
  const {state,calls}=fixture();
  const r=await c.factoryProveCollision(state);
  assert.equal(r.status,'review');assert.equal(r.virtualOnly,true);assert.equal(r.cycles,1);
  assert.equal(r.segments,3);assert.equal(r.stock_cells,4);assert.equal(r.first,null);
  assert.deepEqual(calls,['factory-program','replay-nc']);
  for(const key of ['steps','nc','occupied','program','voxels','machine'])assert.ok(!(key in r));
});
test('A fixture collision points back to the segment, line, operation and tool',async()=>{
  const {state,program}=fixture();
  program.guard.bodies[0].min_mm=[.65,0,-3];
  const r=await c.factoryProveCollision(state);
  assert.equal(r.status,'blocked');assert.equal(r.first.segment,2);assert.equal(r.first.line,2);
  assert.equal(r.first.component,'cutter');assert.equal(r.first.body,'C1');assert.equal(r.first.op,'OP10');
});
test('No NC, stale digests, multi-axis programs and incomplete voxel events fail closed',async()=>{
  assert.equal((await c.factoryProveCollision({})).status,'unknown');
  for(const change of [f=>f.program.nc+=' ',f=>f.trace[1].q[3]=.01,f=>f.state.source.machine.model='xyzac',
    f=>f.trace[1].kind='unresolved',f=>f.trace[1].q[2]=NaN,f=>f.trace[1].nc_line=0]){
    const f=fixture();change(f);assert.equal((await c.factoryProveCollision(f.state)).status,'blocked');
  }
  const missing=fixture();missing.replay.milling_replay.events=[];
  assert.equal((await c.factoryProveCollision(missing.state)).status,'unknown');
  const bad=fixture();bad.replay.milling_replay.events=[[2,[3,4]]];
  assert.equal((await c.factoryProveCollision(bad.state)).status,'unknown');
});
test('Stock queries follow the setup frame, distinguish a non-box void, and remove only documented cells',()=>{
  const {replay,setup,trace}=fixture(),stock=replay.milling_replay;
  stock.initial.occupied=[0,1,3,4];stock.remaining.occupied=[0,1];
  const v=c.factoryTwinVoxels(stock,setup,trace),band={id:'cutter',radius:.3,low:0,high:.15};
  const hit=z=>v.contact([0,.5,z],[1,.5,z],band,0,{});
  assert.equal(hit(-2.5),null);assert.ok(hit(-.5));v.advance(1);assert.equal(hit(-.5),null);v.complete();
  const b={...setup,model_origin_mm:[0,1,-4],model_axes:[[1,0,0],[0,-1,0],[0,0,-1]]};
  const flip=c.factoryTwinVoxels(stock,b,trace);
  flip.advance(1);assert.equal(flip.contact([0,.5,-3.5],[1,.5,-3.5],band,0,{}),null);
  assert.ok(flip.contact([0,.5,-.5],[1,.5,-.5],band,0,{}));flip.complete();
});
test('Helical and circular subdivisions respect sagitta, retain original line and reject inconsistent endpoints',()=>{
  for(const z of [0,-2]){
    const trace=[{kind:'begin',q:[10,0,0],op:'op',tool:'T',nc_line:0},
      {kind:'cut',q:[0,10,z],op:'op',tool:'T',nc_line:2}];
    const p={id:'A',origin_mm:[0,0,0],nc:'G17 G90\nG03 X0 Y10 I-10 J0 Z'+z+' F90'};
    const stats={},moves=c.factoryTwinTrace(trace,p,stats)[0].moves;
    assert.ok(moves.length>10);assert.equal(stats.arcs,1);assert.equal(stats.helices??0,Number(z!==0));
    for(let i=1;i<moves.length;i++){
      const a=moves[i-1],b=moves[i];
      assert.equal(b.nc_line,2);assert.ok(b.error_mm<=.01);
      assert.ok(10-Math.hypot((a.x+b.x)/2,(a.y+b.y)/2)<=b.error_mm);
    }
    assert.equal(moves.at(-1).z,z);
    trace[1].q[0]=.3;
    assert.throws(()=>c.factoryTwinTrace(trace,p),/invalid arc/);
  }
  for(const nc of ['G18 G2 I1 K1 F2','G2 X1 Y1 R1 F2','G91 G3 X1 I2 F8','G84 X2 Y3 Z-4'])
    assert.throws(()=>c.factoryTwinNC(nc));
});
test('Peck cycle accepts only a completely expanded readback including each retract and final return',()=>{
  const block=c.factoryTwinNC('G98 G83 X2 Y3 R1 Z-4 Q2 F100').byLine.get(1);
  const rows=[1,-1,1,-3,1,-4,6].map((z,i)=>({kind:i%2?'cut':'rapid',q:[2,3,z]}));
  const check=()=>c.factoryTwinCycle({x:2,y:3,z:6},block,rows,[0,0,0]);
  assert.doesNotThrow(check);rows.splice(2,1);assert.throws(check,/unsupported cycle/);
});
test('Synchronized tap reversal must return to its entry with reversed rotation and the same pitch',()=>{
  const trace=['begin','entry','cut','sync_reverse','retract'].map((kind,i)=>({
    op:'op',tool:'T1',kind,nc_line:[0,1,2,2,3][i],q:[3,4,[5,0,-6,0,5][i],0,0]}));
  trace[2].spindle_sync={lead_mm:1,direction:1};trace[3].spindle_sync={lead_mm:1,direction:-1};
  const p={id:'A',origin_mm:[0,0,0],nc:'G1 Z0 F100\nG33.1 Z-6 K1\nG1 Z5 F100'};
  assert.equal(c.factoryTwinTrace(trace,p)[0].moves[3].rapid,true);
  trace[3].spindle_sync.direction=1;assert.throws(()=>c.factoryTwinTrace(trace,p),/unsupported cycle/);
});
