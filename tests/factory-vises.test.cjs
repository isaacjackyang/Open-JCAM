'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const CAM_VISES=require('../data/factory-vises.json');
const context=()=>{
  const storage=new Map();
  const c=vm.createContext({CAM_VISES,localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)}});
  for(const file of ['factory-holding','factory-library'])
    vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui/'+file+'.js'),'utf8'),c);
  return c;
};
for(const [id,jawWidth,jawHeight,opening,base] of [
  ['alq-160g-hv',159.5,53,330,115],['alq-200g-hv',199.5,58,367.5,120]
])test(id+' uses the catalog inner opening and invalidates model identity on manual edits',()=>{
  const c=context(),preset=CAM_VISES.find(p=>p.id===id);
  const guard={...c.factoryGuardDefaults(),warning_mm:2.5,jaw_type:'soft',clamps:[{id:'C1'}]};
  const vise=c.factoryVise(guard);
  assert.equal(vise.assumed,true);
  vise.pairs='100×5×'+(jawHeight-3);
  c.factorySelectVise(vise,guard,preset);
  assert.deepEqual(structuredClone(vise),{jawWidth,jawHeight,opening,pairs:'100×5×'+(jawHeight-3),assumed:false});
  assert.deepEqual(guard,{jaw_type:'hard',jaw_depth_mm:18,base_thickness_mm:base,warning_mm:2.5,clamps:[{id:'C1'}]});
  const blank={width:100,height:opening-3,thickness:12,allowance:1.5};
  const hold=()=>c.factoryHolding(blank,{setups:[]},vise,'',guard);
  assert.equal(hold().support.viseId,id);
  assert.equal(hold().support.grip,3);
  const fixture={...guard,clamps:[{id:'vise-cover',side:'A',min_mm:[1,2,3],max_mm:[4,5,6]}]};
  assert.ok(c.factoryGuardIssue(fixture,vise));
  assert.equal(c.factoryGuardIssue(fixture),null);
  blank.height+=.001;
  assert.match(hold().issue,/開口不足/);
  blank.height=64;
  for(const [obj,key,value] of [[vise,'jawHeight',jawHeight+1],[vise,'jawWidth',150],[vise,'opening',preset.mm.P],
    [guard,'jaw_type','soft'],[guard,'jaw_depth_mm',20],[guard,'base_thickness_mm',15]]){
    const old=obj[key];obj[key]=value;
    assert.equal(hold().support.viseId,undefined);
    obj[key]=old;
  }
});
test('Remembered vise data restores matching guard dimensions without leaking catalog keys into equipment v1',()=>{
  const c=context(),guard=c.factoryGuardDefaults(),preset=CAM_VISES.find(p=>p.id==='alq-160g-hv');
  const key='open-jcam.factory.vise.v1';
  const saved={jawWidth:159.5,jawHeight:53,opening:330,pairs:'100×5×50',assumed:false};
  c.localStorage.setItem(key,JSON.stringify(saved));
  assert.deepEqual(structuredClone(c.factoryVise(guard)),saved);
  assert.equal(guard.base_thickness_mm,15);
  c.localStorage.setItem(key,JSON.stringify({...saved,viseId:preset.id}));
  const restored=c.factoryVise(guard);
  assert.deepEqual(structuredClone(restored),saved);
  assert.equal(c.factoryVisePreset(restored,guard),preset);
  const stale=c.factoryGuardDefaults();
  c.localStorage.setItem(key,JSON.stringify({...saved,viseId:preset.id,opening:100}));
  assert.equal(c.factoryVise(stale).opening,100);
  assert.equal(stale.base_thickness_mm,15);
});
test('Catalog travel translates the jaw while keeping the bed fixed and the covers inside the guard',()=>{
  const assets=Object.fromEntries(CAM_VISES.map(v=>[v.id,require('../data/vises/'+v.file.replace('.stp','.mesh.json'))]));
  const c=vm.createContext({CAM_VISES,CAM_VISE_ASSETS:assets,uiText:s=>s});
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui/vise-catalog.js'),'utf8'),c);
  for(const p of CAM_VISES){
    const {B,C,D,E,H,I,J,L,M,O}=p.mm;
    const extents=groups=>[0,1,2].map(axis=>{
      const numbers=groups.flatMap(g=>g.points.map(q=>q[axis]));
      return [Math.min(...numbers),Math.max(...numbers)];
    });
    for(const gap of [0,67,p.opening_mm,O]){
      const groups=c.viseGroups(p,gap);
      assert.deepEqual(Array.from(groups,g=>g.name),["本體固定端","固定端鉗口","活動端","活動端鉗口"]);
      assert.deepEqual(extents(groups),[[-B/2,B/2],[-I,D-I],[0,E]]);
      assert.deepEqual(extents([groups[0]]),[[-B/2,B/2],[-I,D-I],[0,E]]);
      assert.deepEqual(extents([groups[1]]),[[-C/2,C/2],[-J,0],[H,E]]);
      assert.deepEqual(extents([groups[3]]),[[-C/2,C/2],[gap,gap+J],[H,E]]);
      assert.equal(extents([groups[2]])[1][0],gap+J);
      const cover=[{points:groups[2].points.filter(q=>q[1]>gap+J+L)}];
      const [,y,z]=extents(cover);
      assert.ok(y[0]>gap+J+L);
      assert.ok(y[1]<=D-I&&z[1]<=H+M*.7);
    }
    for(const gap of [-1,NaN,Infinity,O+.01])assert.throws(()=>c.viseGroups(p,gap),/開口範圍/);
  }
});
