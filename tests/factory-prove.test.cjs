'use strict';
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),test=require('node:test'),assert=require('node:assert/strict');
const c=vm.createContext({structuredClone,TextEncoder,crypto:require('node:crypto').webcrypto,uiText:s=>s,projectPost:()=> 'linuxcnc'});
for(const file of ['factory-core','factory-machining','factory-drawing-model','factory-prove','factory-prove-cam'])
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui/'+file+'.js'),'utf8'),c,{filename:file+'.js'});
const equipment=()=>{
  const s=structuredClone(c.factoryMachiningDemo());
  s.demo=false;s.meta.datum='FIX';s.source.machine_profile_name='VMC';
  s.groups=c.factoryGroups(s.scan);
  const project=s.source;
  const t=project.tools[0];t.remaining_min=10;
  s.order.qty=12;
  s.report={snapshot_sha256:'7'.repeat(64)};
  const programs=[{id:'A',wcs:54,origin_mm:[1,2,3],nc:'(REFERENCE ONLY)',verified:true,
    ops:[{id:'O1',tool:t.id,method:'drill',group:'H1',cut_minutes:1}],stock:{after_sha256:'a'},revision:'r'}];
  s.plans=[{result:{verified:true,project,programs}}];
  return s;
};
const profile=s=>{
  const base=c.factoryProveProfile(s,'4'.repeat(64)),p=structuredClone(base);
  Object.assign(p,{controller:'CTRL',firmware:'V1',post:'linuxcnc@R1',fixture:'Vise-1',fixture_origin_mm:[1,2,3]});
  p.tools.forEach(t=>{t.offset_mm=0;t.length_mm=75;});return {base,p};
};
test('station profiles pin all physical tools and machine geometry without filling missing measurements',async()=>{
  const s=equipment(),{base,p}=profile(s);
  assert.equal(base.tools[0].length_mm,null);assert.equal(base.tools[0].offset_mm,null);
  c.factoryProveCheckProfile(p,base);
  const h=await c.factoryProveHash(c.factoryProveEquipment(s));
  s.guard.warning_mm+=1;
  assert.notEqual(h,await c.factoryProveHash(c.factoryProveEquipment(s)));
  for(const v of [{post:'abc@R3'},{machine:''},{token:'forbidden'},{tools:[...p.tools,p.tools[0]]},
    {hardware:'5'.repeat(64)},{fixture_origin_mm:[1,null,2]}])assert.throws(()=>c.factoryProveCheckProfile({...p,...v},base));
  const expected=c.factoryProveExpected(s,p);
  assert.equal(expected.tools.length,1);
  assert.throws(()=>c.factoryProveFixtureDemo(s,expected,true));
  const ctx={profile:p,base,plan:s.report.snapshot_sha256,lot:'B-101'};
  assert.equal(c.factoryProveInput(s,ctx).qty,12);
  s.report.snapshot_sha256='2'.repeat(64);
  assert.throws(()=>c.factoryProveInput(s,ctx));
});
test('tool imports are atomic and detect missing wear, wrong diameters, duplicates, quantity and life risks',()=>{
  const s=equipment(),{p}=profile(s),csv=['id,slot,diameter_mm,length_mm,offset_mm',...p.tools.map(t=>
    [t.id,t.slot,t.diameter_mm,85,-.02].join(','))].join('\n');
  const loaded=c.factoryProveImportTools(csv,p);
  assert.equal(loaded[0].offset_mm,-.02);
  for(const x of [csv.replace('85',''),csv.replace('85','Infinity'),csv.replace(',1,',',2,'),csv+'\n'+csv.split('\n')[1]])
    assert.throws(()=>c.factoryProveImportTools(x,p));
  const exp=c.factoryProveExpected(s,p),r=c.factoryProveToolReport(s,exp,{tools:loaded});
  assert.equal(r[0].usage,12);assert.equal(r[0].remaining,10);
  assert.ok(r[0].issues.includes('整批壽命不足'));assert.ok(r[0].issues.includes('刀表不一致'));
  assert.equal(p.tools[0].offset_mm,0);
});
test('snapshot envelope can identify the batch but cannot replace a previously scanned order',()=>{
  const s=equipment(),file=structuredClone(require('../examples/factory-station.json')),ctx={lot:''};
  s.order.qty=file.qty;
  assert.equal(c.factoryProveReadSnapshot(file,s,ctx).machine,file.actual.machine);
  assert.equal(ctx.lot,file.lot);
  assert.throws(()=>c.factoryProveReadSnapshot({...file,lot:'DIFFERENT'},s,ctx));
  assert.throws(()=>c.factoryProveReadSnapshot({...file,qty:3},s,ctx));
  assert.throws(()=>c.factoryProveReadSnapshot(file.actual,s,{lot:''}));
  assert.throws(()=>c.factoryProveReadSnapshot(file.actual,s,ctx));
  assert.throws(()=>c.factoryProveReadSnapshot({...file,actual:{...file.actual,allowed:true}},s,ctx));
  assert.throws(()=>c.factoryProveReadSnapshot({...file,actual:{...file.actual,programs:[{...file.actual.programs[0],verified:true}]}},s,ctx));
});
test('batch hole intent needs exact count, explicit through annotation and unambiguous geometry',()=>{
  const s=equipment();
  const draw=text=>{
    const doc={lines:text.split('\n').map(t=>({text:t}))};
    return c.factoryDrawingCompare(c.factoryDrawingParse(doc,'mm'),s).rows;
  };
  const suggest=text=>c.factoryProveIntent(s,{rows:draw(text),notes:[]});
  const r=suggest('2X Ø6 THRU');
  assert.equal(r.proposals.length,1);
  assert.equal(r.rules.get('H1').kind,'drill');
  assert.equal(s.groups[0].rule.kind,'review');
  for(const note of ['Ø6 THRU','2X Ø6','2X Ø6 ±0.05 THRU','1X Ø6 THRU','2X Ø6 THRU\nM6','2X Ø6 THRU\nX = 126'])
    assert.equal(suggest(note).proposals.length,0,note);
  s.groups[0].rule.kind='tap';
  assert.equal(suggest('2X Ø6 THRU').proposals.length,0);
});
test('sequence detects a reversed tap, missing predecessor and broken stock continuity',()=>{
  const s=equipment(),g=s.groups[0];
  g.rule={kind:'tap',nominal:6,pitch:1,pilot:5,threadDepth:8,hand:'right',entry:'A'};
  const [first]=s.plans[0].result.programs;
  first.ops.unshift({...first.ops[0],id:'O0',method:'tap'});
  s.plans[0].result.programs.push({...first,id:'B',ops:[{id:'O3',method:'face',tool:'T1'}],depends_on:'r',stock:{before_sha256:'bad'}});
  let cam=c.factoryProveCam(s);
  assert.ok(cam.issues.some(x=>x.includes('漏排')));assert.ok(cam.issues.some(x=>x.includes('銜接')));
  first.ops.reverse();s.plans[0].result.programs[1].stock.before_sha256='a';
  cam=c.factoryProveCam(s);assert.equal(cam.rows.filter(r=>r.stage==='flip').length,1);
  assert.ok(!cam.issues.some(x=>x.includes('漏排')||x.includes('銜接')));
});
