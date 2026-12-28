'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const test=require('node:test'),assert=require('node:assert/strict');
const c=vm.createContext({structuredClone,
  modelToSetup:(s,q)=>s.model_axes.map(a=>a.reduce((sum,v,i)=>sum+v*(q[i]-s.model_origin_mm[i]),0)),
  setupToModel:(s,q)=>s.model_origin_mm.map((v,i)=>v+s.model_axes.reduce((sum,a,k)=>sum+a[i]*q[k],0))
});
for(const file of ['stock-replay','factory-program','factory-blank'])
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui',file+'.js'),'utf8'),c);
const front={id:'A',model_origin_mm:[10,20,7],model_axes:[[1,0,0],[0,1,0],[0,0,1]]};
const back={id:'B',model_origin_mm:[10,84,-5],model_axes:[[1,0,0],[0,-1,0],[0,0,-1]],wcs:55,origin_mm:[3,4,5]};
const cad={bounds_mm:[[10,20,-5],[110,84,7]],sha256:'plate'};
const src={kind:'part',cad,setups:[back],operations:[{setup:'B',job:{post:'linuxcnc'}}]};
const box={kind:'box',width:100,height:64,thickness:12,grip:3,allowance:1.5};
const prepare=(spec,p=src,target=cad)=>structuredClone(c.factoryPrepareBlank(p,target,spec));
test('Six-sided allowance works even if the active setup is B. Do not infer a measured offset.',()=>{
  const before=JSON.stringify({src,box,cad});
  const {source,shape,bounds_mm,volume_mm3}=prepare(box);
  assert.deepEqual(bounds_mm,[[8.5,18.5,-6.5],[111.5,85.5,8.5]]);
  assert.deepEqual(source.inspection_stock,{min_mm:[-1.5,-1.5,-13.5],max_mm:[101.5,65.5,1.5],pitch_mm:.5});
  assert.deepEqual(shape,[206,134,30]);
  assert.deepEqual(prepare({...box,pitch:1}).shape,[103,67,15]);
  assert.equal(volume_mm3,103*67*15);
  const inferred=[],frames=c.factoryFrames(source,[front,back],inferred);
  assert.deepEqual(inferred,['A']);
  assert.deepEqual(frames[1].origin_mm,[3,4,5]);
  const project={setups:frames};
  assert.equal(c.factoryProgramBlank(source,project),false);
  assert.deepEqual(structuredClone(project.inspection_stock),source.inspection_stock);
  assert.equal(JSON.stringify({src,box,cad}),before);
});
test('Reject stale part sizes, invalid grip heights, nonpositive allowance and excess grid budgets',()=>{
  for(const change of [{width:99},{grip:0},{grip:9},{allowance:6},{allowance:0},{allowance:NaN},{pitch:.001}])
    assert.throws(()=>prepare({...box,...change}));
  assert.equal(prepare({kind:'current'}).volume_mm3,76800);
  const old={...src,inspection_stock:{min_mm:[0,0,-12],max_mm:[100,64,0]}};
  assert.deepEqual(prepare({kind:'current'},old).bounds_mm,cad.bounds_mm);
  assert.throws(()=>prepare({kind:'current'},{...src,inspection_stock:{min_mm:[0,0,0],max_mm:[100,64,12]}}));
});
test('Real STEP plate stock keeps through openings and a single material frame after flipping',()=>{
  const data=require('../docs/demos/factory/two-side.cad.json');
  const before=JSON.stringify(data);
  const blank=prepare({kind:'casting',data,pitch:1,offset:[10,20,-5]});
  const stock=blank.source.milling_stock;
  assert.deepEqual(blank.bounds_mm,cad.bounds_mm);
  assert.deepEqual(stock.shape,[100,64,12]);
  assert.equal(stock.cad_sha256,cad.sha256);
  assert.ok(blank.volume_mm3<76800 && blank.volume_mm3>72000);
  assert.ok(blank.warnings.length);
  const occupied=new Uint8Array(76800);
  for(let i=0;i<stock.occupied.length;i+=2)occupied.fill(1,stock.occupied[i],stock.occupied[i+1]);
  const voxel=(x,y,z)=>occupied[x+y*100+z*6400];
  assert.equal(voxel(12,12,5),0);
  assert.equal(voxel(30,19,2),0);
  assert.equal(voxel(30,19,8),1);
  assert.equal(voxel(1,1,5),1);
  assert.equal(JSON.stringify(data),before);
  assert.deepEqual(prepare({kind:'other',data:stock}).source.milling_stock,stock);
  assert.deepEqual(prepare({kind:'other',data:blank.source}).source.milling_stock,stock);
  assert.throws(()=>prepare({kind:'other',data:{...stock,occupied:[1,0]}}));
  assert.throws(()=>prepare({kind:'other',data:{...stock,cad_sha256:'stale'}}));
  assert.throws(()=>prepare({kind:'other',data:stock,offset:[0,1,0]}));
});
test('Reject open meshes, unresolved imports, incomplete triangles and blanks smaller than the part',()=>{
  const data=require('../docs/demos/factory/two-side.cad.json');
  const broken=structuredClone(data);
  delete broken.mesh;
  broken.faces[0].triangles_mm.pop();
  assert.throws(()=>prepare({kind:'casting',data:broken}),/網格/);
  assert.throws(()=>prepare({kind:'casting'}));
  assert.throws(()=>prepare({kind:'other',data:{kind:'part',setups:[]}}));
  assert.throws(()=>prepare({kind:'other',data:{...data,mesh:{exact_faces:false}}}));
  const other={kind:'part',setups:[front],operations:[],inspection_stock:{min_mm:[0,0,-12],max_mm:[98,64,0]}};
  assert.throws(()=>prepare({kind:'other',data:other}),/外框/);
  other.inspection_stock.max_mm[0]=100;
  assert.equal(prepare({kind:'other',data:other}).volume_mm3,76800);
});

test('Closed STL tetrahedron stock excludes air inside the bounding box',()=>{
  const [a,b,c,d]=[[0,0,0],[20,0,0],[0,20,0],[0,0,20]];
  const data={faces:[{surface:'STL',triangles_mm:[[a,c,b],[a,b,d],[a,d,c],[b,c,d]]}]};
  const target={sha256:'corner',bounds_mm:[[1,1,1],[4,4,4]]};
  const result=prepare({kind:'other',data,pitch:.5},{cad:target},target);
  assert.ok(result.volume_mm3>=8000/6&&result.volume_mm3<2000);
  const invalid=structuredClone(data);
  invalid.faces[0].triangles_mm[0].reverse();
  assert.throws(()=>prepare({kind:'other',data:invalid},{cad:target},target),/網格/);
});
