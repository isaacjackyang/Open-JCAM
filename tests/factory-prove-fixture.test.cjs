'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const test=require('node:test'),assert=require('node:assert/strict');
const c=vm.createContext({structuredClone,CAM_VISES:require('../data/factory-vises.json')});
for(const part of ['holding','engineering','machining','prove-fixture'])
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui/factory-'+part+'.js'),'utf8'),c,{filename:part+'.js'});
function demo(){
  const s=c.factoryMachiningDemo();
  s.scan.setups.forEach(setup=>{setup.pockets=[];setup.holes=[];});
  s.order.qty=30;
  return s;
}
function checkSolid(jaw,expected){
  const mesh=c.factoryProveJawTriangles(jaw),edges=new Map();
  let volume=0;
  for(const tri of mesh){
    const [a,b,z]=tri;
    assert.ok(tri.flat().every(Number.isFinite));
    volume+=(a[0]*(b[1]*z[2]-b[2]*z[1])+a[1]*(b[2]*z[0]-b[0]*z[2])+a[2]*(b[0]*z[1]-b[1]*z[0]))/6;
    for(let i=0;i<3;i++){
      const start=tri[i].join(','),end=tri[(i+1)%3].join(',');
      assert.notEqual(start,end);
      const reverse=end+'|'+start,key=start+'|'+end;
      assert.ok(!edges.has(key));
      if(edges.has(reverse))edges.delete(reverse);
      else edges.set(key,true);
    }
  }
  assert.equal(edges.size,0);
  assert.ok(volume>0);
  if(expected!=null)assert.ok(Math.abs(volume-expected)<1e-7);
  const stl=c.factoryProveJawSTL(jaw);
  assert.match(stl,/^solid Open_JCAM_review_only_mm\n/);
  assert.doesNotMatch(stl,/NaN|Infinity/);
  assert.equal(stl.match(/facet normal/g).length,mesh.length);
  return volume;
}
test('reference jaw is closed, oriented, dimensionally consistent and does not modify the job',()=>{
  const s=demo(),before=structuredClone(s);
  const r=c.factoryProveFixture(s),j=r.jaw;
  assert.deepEqual(structuredClone(s),before);
  assert.equal(r.verified,false);assert.equal(r.virtual_only,true);
  assert.deepEqual([...r.stock],[123,83,23]);
  assert.equal(r.rails.length,2);
  assert.equal(r.candidates.length,6);
  for(const side of r.rails)assert.equal(side.area,j.width*j.grip);
  checkSolid(j,j.width*(j.height*j.depth-j.land*j.grip));
  assert.equal(r.cost.from,30);assert.equal(r.cost.delta,0);
});
test('round seat follows the measured OD and rejects missing or impossible outlines',()=>{
  const s=demo();Object.assign(s.blank,{kind:'round',diameter:148});
  const r=c.factoryProveFixture(s);
  assert.equal(r.jaw.radius,74);assert.equal(r.rails.length,0);assert.equal(r.candidates.length,0);
  assert.ok(checkSolid(r.jaw)<r.jaw.width*r.jaw.depth*r.jaw.height);
  assert.equal(c.factoryProveFixture(s,{width:120}).jaw,null);
  s.blank.diameter=50;assert.equal(c.factoryProveFixture(s).jaw,null);
  for(const kind of ['casting','forging','precut','other']){
    s.blank.kind=kind;const value=c.factoryProveFixture(s);
    assert.equal(value.jaw,null);assert.equal(value.stock,null);
  }
});
test('openings on both faces and tool radii remove projected support before comparison',()=>{
  const s=demo(),back=s.scan.setups[1];
  back.pockets.push({depth:5,boundary:[[15,78],[35,78],[35,80],[15,80]]});
  back.holes.push({x:60,y:1,dia:6,bore:12,through:true});
  const r=c.factoryProveFixture(s);
  assert.equal(r.margin,7);
  assert.equal(r.web,15);
  assert.equal(r.rails[0].length,86);
  assert.equal(r.rails[1].length,94);
  assert.ok(r.candidates.length<6);
  assert.match(r.issues.join(' '),/變形/);
  for(const invalid of [{grip:0},{depth:3},{land:15},{height:3},{width:126},{width:null},{land:NaN}])
    assert.equal(c.factoryProveFixture(s,invalid).jaw,null);
});
test('incremental cost uses whole parts, handles crossover in either direction and keeps unknown values missing',()=>{
  const f=c.factoryProveFixtureCost;
  const cfg={qty:10,rate:600,reuseCost:0,jigCost:201,reuseMin:3,jigMin:1};
  assert.equal(f(cfg).from,11);assert.equal(f(cfg).delta,-1);
  assert.equal(f({...cfg,qty:11}).delta,19);
  assert.equal(f({...cfg,rate:0}).from,null);
  assert.equal(f({...cfg,reuseMin:1,jigMin:3,jigCost:0,reuseCost:201}).until,10);
  for(const patch of [{jigCost:null},{reuseMin:-1},{rate:NaN},{qty:1.5}])
    assert.equal(f({...cfg,...patch}),null);
  const live=demo();delete live.demo;
  assert.equal(c.factoryProveFixture(live).cost,null);
});
