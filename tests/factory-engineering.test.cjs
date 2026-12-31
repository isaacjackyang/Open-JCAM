'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const test=require('node:test'),assert=require('node:assert/strict');
const CAM_VISES=require('../data/factory-vises.json');
const c=vm.createContext({structuredClone,CAM_VISES,projectPost:p=>p.project_post,uiText:s=>s});
for(const file of ['factory-blank','factory-holding','factory-core','factory-engineering','factory-learning','factory-program'])
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui',file+'.js'),'utf8'),c,{filename:file+'.js'});
const json=x=>JSON.parse(JSON.stringify(x));
function sample(kind='box'){
  const front={id:'A',model_origin_mm:[10,20,7],model_axes:[[1,0,0],[0,1,0],[0,0,1]],holes:[],pockets:[]};
  const back={id:'B',model_origin_mm:[10,84,-5],model_axes:[[1,0,0],[0,-1,0],[0,0,-1]],holes:[],pockets:[]};
  const cad={bounds_mm:[[10,20,-5],[110,84,7]],sha256:'plate'};
  return {cad,scan:{setups:[front,back],unresolved:[]},groups:[],order:{qty:10},
    source:{cad,kind:'part',machine:{model:'xyz',bodies:[]},project_post:'linuxcnc',tools:[],operations:[]},
    meta:{drawing:'plate',revision:'A',material:'6061-T6'},
    guard:{warning_mm:1,clamps:[]},vise:{assumed:false,jawHeight:40,jawWidth:125,opening:150,pairs:''},
    blank:{kind,width:100,height:64,thickness:12,allowance:1.5,diameter:123,pitch:1,offset:[0,0,0]}};
}
function propose(s){
  const before=structuredClone(s);
  const p=structuredClone(c.factorySetupOptions(s));
  assert.deepEqual(structuredClone(s),before);
  return p;
}
test('Fixture comparison keeps model datums, ranks available parallels, and checks both actual jaw openings',()=>{
  const s=sample();
  Object.assign(s.vise,{pairs:'100x4x37,100x5x37',opening:80});
  s.selectedPair='100x4x37';
  const {point,datum,options,toes}=propose(s);
  assert.deepEqual(point,[10,20,7]);
  assert.deepEqual(datum.map(x=>[x.id,x.origin,x.axes[2]]),[['A',[10,20,7],[0,0,1]],['B',[10,84,-5],[0,0,-1]]]);
  assert.equal(toes.length,6);
  assert.equal(options.length,2*(CAM_VISES.length+1));
  assert.equal(options.filter(o=>o.applied).length,1);
  const a=options[0],b=options.find(o=>!o.preset&&o.rotated);
  assert.ok(a.applied&&!a.issue&&a.support.stock);
  assert.deepEqual([a.span,a.support.width,a.support.grip],[67,4,3]);
  assert.equal(b.span,103);
  assert.match(b.issue,/開口/);
  for(const row of options.filter(o=>o.preset))assert.equal(row.opening,row.preset.mm.O);
  s.blank.height=NaN;
  assert.throws(()=>propose(s),/毛坯/);
});
test('Back-side pocket and counterbore project into front coordinates and exclude clamping toes and jaw edges',()=>{
  const s=sample(),back=s.scan.setups[1];
  back.holes.push({x:20,y:5,dia:4,bore:10,through:false});
  back.pockets.push({boundary:[[45,58],[55,58],[55,64],[45,64]]});
  const {options,keepOut,toes}=propose(s);
  assert.deepEqual(keepOut,[[[45,55],[0,6]],[[15,25],[54,64]]]);
  assert.deepEqual(toes.filter(t=>!t.edge).map(t=>t.boxes[0][0]+t.boxes[0][2]/2),[80]);
  assert.ok(options[0].rotated&&!options[0].issue);
  assert.ok(options.filter(o=>!o.rotated).every(o=>o.issue));
  s.scan.setups[0].holes.push({x:3,y:32,dia:6,through:true});
  assert.ok(propose(s).options.every(o=>o.issue));
});
test('Round stock conservatively encloses the CAD diagonal, with axis-centered voxels and exact pricing volume',()=>{
  const s=sample('round'),before=structuredClone(s);
  const r=structuredClone(c.factoryPrepareBlank(s.source,s.cad,s.blank));
  assert.deepEqual(s,before);
  assert.deepEqual(r.bounds_mm,[[-1.5,-9.5,-6.5],[121.5,113.5,8.5]]);
  assert.deepEqual(r.shape,[123,123,15]);
  assert.ok(Math.abs(r.volume_mm3-Math.PI*61.5**2*15)<1e-6);
  const stock=r.source.milling_stock,occupied=new Uint8Array(123*123*15);
  for(let i=0;i<stock.occupied.length;i+=2)occupied.fill(1,stock.occupied[i],stock.occupied[i+1]);
  for(const z of [0,7,14]){
    const voxel=(x,y)=>occupied[x+y*123+z*123*123];
    assert.equal(voxel(0,0),0);
    for(const xy of [[61,61],[0,61],[61,122],[11,29],[111,93]])assert.equal(voxel(...xy),1);
  }
  assert.ok(r.warnings.length);
  for(const bad of [{diameter:121},{diameter:NaN},{allowance:0},{offset:[1,0,0]},{pitch:.001}])
    assert.throws(()=>c.factoryPrepareBlank(s.source,s.cad,{...s.blank,...bad}));
});
test('Forging and precut stock require aligned geometry, never inherit foreign tools, and retain the stock frame on flip',()=>{
  const data={kind:'part',setups:[sample().scan.setups[0]],operations:[{setup:'A',job:{post:'foreign'}}],
    tools:[{id:'foreign'}],inspection_stock:{min_mm:[-1,-1,-13],max_mm:[101,65,1],pitch_mm:1}};
  for(const kind of ['forging','precut']){
    const s=sample(kind);
    assert.throws(()=>c.factoryStockSource(s),/素材/);
    s.blank.data=structuredClone(data);
    const part=structuredClone(c.factoryStockSource(s));
    assert.deepEqual(part.milling_stock.shape,[102,66,14]);
    assert.deepEqual(part.milling_stock.model_origin_mm,[10,20,7]);
    assert.deepEqual(part.tools,[]);
    assert.deepEqual(part.operations,[]);
    assert.equal(part.project_post,'linuxcnc');
    assert.ok(s.stockWarnings.length);
    const flipped={...structuredClone(part),setups:[...s.scan.setups].reverse()};
    assert.equal(c.factoryProgramBlank(part,flipped),false);
    assert.deepEqual(flipped.milling_stock,part.milling_stock);
    s.blank.offset=[2,0,0];
    assert.throws(()=>c.factoryStockSource(s),/外框/);
    s.blank.offset=[0,0,0];
    s.blank.data={...part.milling_stock,cad_sha256:'stale'};
    assert.throws(()=>c.factoryStockSource(s),/版本/);
  }
});
test('Stock records survive JSON snapshots, keep non-box plans off the vise route and separate learning signatures',()=>{
  const signatures=[];
  for(const kind of ['round','forging','precut']){
    const s=sample(kind);
    if(kind!=='round')s.blank.data=c.factoryStockSource(sample('round')).milling_stock;
    const hole={id:'H',kind:'hole',dia:6,x:34,y:22,top:0,bottom:-12,through:true};
    s.scan.setups[0].holes=[hole];
    s.groups=c.factoryGroups(s.scan,new Map([['H',{kind:'drill',entry:'A'}]]));
    const {stock,fixture}=json(c.factorySnapshot(s));
    assert.deepEqual(fixture,[]);
    if(kind==='round')assert.deepEqual(stock,{kind,diameter:123,allowance:1.5,pitch:1});
    else assert.deepEqual(stock,{kind,model:json(s.blank.data),offset:[0,0,0],pitch:1});
    assert.equal(propose(s).options.length,0);
    const routes=c.factoryRoutes(s.scan,s.groups,s.blank).routes;
    assert.equal(routes.length,1);
    assert.equal(routes[0].setups.length,1);
    assert.equal(routes[0].setups[0].blank,undefined);
    const result={verified:true,programs:[{id:'A',verified:true,
      ops:[{method:'drill',tool:'T1',cutter:'drill',diameter:6}]}]};
    const signature=()=>json(c.factorySampleSignature(s,{...routes[0],result}));
    const sig=signature();
    assert.equal(sig.stock,kind);
    assert.ok(c.factorySamplesMatch(sig,json(sig)));
    signatures.push(sig);
    if(kind==='round'){
      s.blank.diameter=130;
      assert.notDeepEqual(json(c.factorySnapshot(s)).stock,stock);
      assert.equal(c.factorySamplesMatch(sig,signature()),false);
    }
  }
  for(const x of signatures)for(const y of signatures)assert.equal(c.factorySamplesMatch(x,y),x===y);
});
