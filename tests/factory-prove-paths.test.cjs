'use strict';
const vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const test=require('node:test'),assert=require('node:assert/strict');
const c=vm.createContext({structuredClone,CAM_MATERIALS:require('../data/materials.json')});
for(const name of ['factory-machining','factory-machining-panel','factory-prove-paths'])
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui',name+'.js'),'utf8'),c);
const plan=s=>structuredClone(c.factoryProvePaths(s));
const stepped=()=>{
  const s=c.factoryMachiningDemo();
  Object.assign(s.scan.setups[0].holes[0],{kind:'counterbore',step:-4,bore:10});
  return s;
};
test('Deep holes and closed pocket + island walls use actual available tools without changing the source',()=>{
  const s=c.factoryMachiningDemo(),before=JSON.stringify(s),r=plan(s);
  assert.equal(r.jobs.length,5);
  const pecks=r.jobs.filter(j=>j.method==='peck');
  assert.deepEqual(pecks.map(j=>j.feature),['H1','H2']);
  assert.ok(pecks.every(p=>p.tool==='T4'&&p.side==='A'&&p.job.parameters.depth>21.5));
  assert.ok(pecks.every(p=>p.job.parameters.peck>0&&p.job.parameters.peck<=3));
  const walls=r.jobs.filter(j=>j.method==='poly_profile');
  assert.deepEqual(walls.map(j=>j.job.parameters.offset),['inside','outside','inside']);
  assert.ok(!walls.some(j=>j.feature==='A-F23'));
  assert.ok(r.jobs.every(j=>!j.verified&&!j.nc&&j.job.parameters.safe===6.5&&j.job.spindle_rpm<=6000));
  assert.equal(JSON.stringify(s),before);
});
test('A stepped hole adds a paired pilot and helical seat, with negative local step converted to positive depth',()=>{
  const s=stepped();
  const [pilot,seat]=plan(s).jobs.filter(j=>j.feature==='H1');
  assert.equal(pilot.stage,'pilot');assert.equal(seat.method,'helix_bore');
  assert.equal(seat.dependsOn,pilot.id);assert.equal(seat.tool,'T2');
  const p=seat.job.parameters;
  assert.equal(p.depth,4);assert.equal(p.hole_dia,10);assert.equal(p.pilot,6);assert.equal(p.chord,.01);
  assert.ok(p.dia<p.hole_dia&&p.hole_dia<=2*p.dia);
  s.source.tools=s.source.tools.filter(t=>t.id!=='T2');
  assert.equal(plan(s).jobs.filter(j=>j.feature==='H1').length,0);
});
test('A counterbore tool must have a matching measured recipe and a usable independent slot',()=>{
  const s=stepped(),dedicated={...s.source.tools[3],id:'C10',slot:5,cutter_type:'counterbore',diameter_mm:10};
  s.source.tools.push(dedicated);
  const seat=()=>plan(s).jobs.find(j=>j.stage==='shoulder');
  assert.equal(seat().method,'helix_bore');
  dedicated.presets=[{speed_mode:'rpm',speed:1200,feed_mode:'minute',feed:120,material_id:'6061-T6'}];
  assert.equal(seat().method,'counterbore');assert.equal(seat().tool,'C10');
  dedicated.presets[0].speed=8000;assert.equal(seat().method,'helix_bore');
  dedicated.presets[0].speed=900;dedicated.slot=1;assert.equal(seat().method,'helix_bore');
});
test('No implicit tapping, manual overrides, blind-hole extension, incomplete step or unsupported machine',()=>{
  for(const kind of ['omit','tap','manual']){
    const s=stepped();s.groups[0].rule.kind=kind;
    assert.ok(!plan(s).jobs.some(j=>j.feature==='H1'||j.feature==='H2'));
  }
  for(const patch of [{step:1},{step:-21},{bore:4},{through:false},{x:-1},{depth:NaN,top:2}]){
    const s=stepped();Object.assign(s.scan.setups[0].holes[0],patch);
    assert.ok(!plan(s).jobs.some(j=>j.feature==='H1'));
  }
  const s=stepped();s.source.machine.model='xyzac';assert.equal(plan(s).jobs.length,0);
  assert.equal(plan({}).jobs.length,0);
});
test('An island too close to the wall does not create a supplemental pass',()=>{
  const s=c.factoryMachiningDemo(),p=s.scan.setups[0].pockets[0];
  p.islands[0]=[[11,30],[20,30],[20,46],[11,46]];
  assert.ok(!plan(s).jobs.some(j=>j.feature==='A-F12'));
});
test('Trial consumes only native plan geometry and rejects wrong depth, position, missing return or exhausted life',async()=>{
  const s=c.factoryMachiningDemo(),row=plan(s).jobs.find(j=>j.method==='peck'),p=row.job.parameters;
  const [x,y]=p.holes[0],before=JSON.stringify(row);
  const point=(kind,z)=>({kind,xyz:[x,y,z]});
  const output=()=>{
    const moves=[point('rapid',p.safe)];
    for(let i=1;i<=Math.ceil(p.depth/p.peck);i++){
      const z=-Math.min(p.depth,i*p.peck);
      if(i>1)moves.push(point('rapid',-(i-1)*p.peck+.5));
      moves.push(point('entry',z),point('retract',p.safe));
    }
    return {coordinates:'XYZ',machine:'xyz',method:'peck',moves};
  };
  const run=async change=>c.factoryProvePathTrial(row,async(name,job)=>{
    assert.equal(name,'plan');assert.equal(job.method,'peck');job.parameters.depth=3;
    const result=output();change(result);return result;
  });
  const trial=await run(()=>{});
  assert.equal(trial.verified,false);assert.ok(trial.minutes>0);assert.equal(JSON.stringify(row),before);
  for(const change of [r=>r.moves[1].xyz[0]++,r=>r.moves[1].xyz[2]--,r=>r.moves.pop(),
    r=>r.moves[2].xyz[2]--,r=>r.moves[3].xyz[2]=-p.peck,r=>r.moves[1].xyz[0]=NaN,
    r=>r.machine='xyzac',r=>r.method='drill'])await assert.rejects(run(change));
  row.remaining=.00001;await assert.rejects(run(()=>{}));
});

function sequence(){
  const p={diameter:4,side:'A',feature:'H1',tool:'D4',remaining:5,stage:'pilot',method:'drill',id:'p',
    job:{method:'drill',entry_feed_mm_min:30,feed_mm_min:60,parameters:{dia:4,holes:[[5,8]],depth:20,safe:4}}};
  const shoulder={...p,id:'s',stage:'shoulder',method:'counterbore',tool:'C8',remaining:null,dependsOn:'p',
    job:{...p.job,method:'counterbore',parameters:{pilot:4,hole_dia:8,holes:[[5,8]],depth:5,safe:4}}};
  const last={...p,id:'q',feature:'H2',stage:'deep',job:{...p.job,parameters:{...p.job.parameters,holes:[[9,9]]}}};
  return structuredClone([p,shoulder,last]);
}
async function sampleTrial(name,job){
  assert.equal(name,'plan');
  const {safe,depth,holes:[[x,y]]}=job.parameters;
  return {coordinates:'XYZ',machine:'xyz',method:job.method,
    moves:['rapid','entry','retract'].map((kind,i)=>({kind,xyz:[x,y,i===1?-depth:safe]}))};
}
test('Batch awaits each trial, counts a prerequisite once and keeps usage separate from the source',async()=>{
  const jobs=sequence(),snapshot=JSON.stringify(jobs),called=[],done=[];
  let active=0;
  const r=await c.factoryProvePathsRun(jobs,{call:async(...args)=>{
    assert.equal(++active,1);called.push(args[1].method);
    const out=await sampleTrial(...args);active--;return out;
  },progress:(row,trial,n)=>{done.push([row.id,n]);assert.equal(trial.moves.length,3);}});
  assert.deepEqual(called,['drill','counterbore','drill']);assert.deepEqual(done,[['p',1],['s',2],['q',3]]);
  assert.equal(r.status,'completed');assert.equal(r.verified,false);assert.equal(r.completed,3);
  assert.equal(r.totalLength,57);assert.ok(Math.abs(r.totalMinutes-1.9)<1e-8);
  assert.equal(r.tools[0].minutes,1.6);assert.equal(r.tools[0].left,3.4);assert.equal(r.tools[1].left,null);
  assert.equal(JSON.stringify(jobs),snapshot);assert.ok(!JSON.stringify(r).includes('"moves"'));
});
test('Failed pilot blocks only its own shoulder, with no misleading total or second native request',async()=>{
  const called=[],r=await c.factoryProvePathsRun(sequence(),{call:async(name,job)=>{
    called.push(job.method);
    if(called.length===1)throw Error('pilot error');
    return sampleTrial(name,job);
  }});
  assert.deepEqual(called,['drill','drill']);
  assert.deepEqual(Array.from(r.rows,x=>x.status),['failed','blocked','ok']);
  assert.equal(r.rows[0].reason,'pilot error');assert.equal(r.totalMinutes,null);
  assert.equal(r.totalLength,null);assert.equal(r.subtotal,.8);assert.equal(r.status,'partial');
});
test('Missing, mismatched, out-of-order and duplicated pilot references cannot be treated as completed',async()=>{
  for(const change of [j=>j[1].dependsOn=null,j=>j[1].dependsOn='q',j=>j[1].side='B',
    j=>j[1].job.parameters.pilot=3,j=>j[1].job.parameters.holes[0][0]++,j=>j[2].id='p']){
    const jobs=sequence();change(jobs);
    const report=await c.factoryProvePathsRun(jobs,{call:sampleTrial});
    assert.equal(report.rows[1].status,'blocked');assert.equal(report.totalMinutes,null);
  }
});
test('Individually viable jobs cannot overrun one shared tool, and cancellation discards an in-flight result',async()=>{
  const jobs=sequence();jobs[0].remaining=jobs[2].remaining=1.2;
  const over=await c.factoryProvePathsRun(jobs,{call:sampleTrial});
  assert.equal(over.rows[2].status,'failed');assert.equal(over.tools[0].short,true);
  assert.equal(over.tools[0].left,1.2-.8);assert.equal(over.totalMinutes,null);
  let running=true,calls=0;
  const stopped=await c.factoryProvePathsRun(jobs,{call:async(...args)=>{
    if(++calls===2)running=false;
    return sampleTrial(...args);
  },active:()=>running});
  assert.equal(calls,2);assert.equal(stopped.status,'cancelled');assert.equal(stopped.completed,1);
  assert.equal(stopped.totalMinutes,null);assert.equal(stopped.rows.length,1);
});
