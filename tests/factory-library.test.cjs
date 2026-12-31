'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const test=require('node:test'),assert=require('node:assert/strict');
const Ajv=require('ajv/dist/2020');
const schema=require('../schemas/part.schema.json').properties;
const ajv=new Ajv({strict:false});
const toolsValid=ajv.compile(schema.tools);
function context(){
  const storage=new Map();
  const c=vm.createContext({structuredClone,TextEncoder,navigator:{},document:{querySelector:()=>null},
    CAM_MATERIALS:require('../data/materials.json'),CAM_VALIDATE_MACHINE:ajv.compile(schema.machine),
    posts:require('../schemas/setup.schema.json')['x-posts'],projectPost:p=>p.project_post,
    localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)},
    checkToolLibrary:tools=>assert.ok(toolsValid(tools)),uiText:s=>s});
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui/factory-library.js'),'utf8'),c);
  return c;
}
function current(){
  const source=structuredClone(require('../examples/sloped-plate.part.json'));
  source.project_post='linuxcnc';source.tool_library_name='Main';
  return {source,blank:{allowance:1.5},meta:{material:'6061-T6'},order:{rate:1200},
    vise:{jawHeight:40,jawWidth:125,opening:150,pairs:'100×5×37',assumed:false}};
}
test('Offline storage checks revisions, picks the default for fresh imports and never mutates the open part',async()=>{
  const c=context(),first=current();
  await c.factoryLibraryInit(first,first.source);
  first.order.flip_s=42;first.order.load_s=11;first.order.price=500;first.order.qty=800;
  const data=c.factoryEquipmentDraft(first);
  assert.deepEqual(Object.keys(data.handling),['flip_s','load_s']);
  data.machine.timing={tool_change_s:7,spindle_start_s:2};
  data.name='Mill A';data.allowance=2;data.guard.warning_mm=1.8;
  const request={profiles:[data],revision:0,defaultId:data.id};
  const result=await c.factoryLibraryIO(request);assert.equal(result.revision,1);
  await assert.rejects(c.factoryLibraryIO(request),/已變更/);
  const next=current(),original=next.source,copy=structuredClone(original);
  await c.factoryLibraryInit(next,next.source);
  assert.equal(next.library.active,'Mill A');
  assert.equal(next.blank.allowance,2);assert.equal(next.guard.warning_mm,1.8);
  assert.equal(next.order.flip_s,42);assert.equal(next.order.load_s,11);
  assert.equal(next.order.price,undefined);assert.equal(next.order.qty,undefined);
  assert.equal(next.source.machine.timing.tool_change_s,7);
  assert.equal(next.source.tool_library_name,'Main');
  assert.equal(next.source.operations.length,0);
  assert.equal(next.source.setups.length,1);
  assert.ok(next.source.setups[0].factory_stock_frame);
  assert.equal(next.source.setups[0].origin_mm,undefined);
  next.source.tools[0].slot=20;
  assert.deepEqual(original,copy);
  assert.equal((await c.factoryLibraryIO()).profiles[0].tools[0].slot,1);
  c.factoryApplyEquipment(next,null);assert.equal(next.source,original);assert.equal(next.blank.allowance,1.5);
  for(const override of [{linked:true},{demo:true}]){
    const part={...current(),...override};
    await c.factoryLibraryInit(part,part.source);
    assert.equal(part.library.active,'');assert.equal(part.blank.allowance,1.5);
  }
});
test('Reject imported geometry, zero-length travel, stale approvals, incomplete tool sets and invalid clamp envelopes',async()=>{
  const c=context(),s=current();
  await c.factoryLibraryInit(s,s.source);
  const p=c.factoryEquipmentDraft(s);p.name='Mill A';
  assert.doesNotThrow(()=>c.factoryCheckEquipment(p));
  for(const edit of [{cad:{}},{setups:[]},{release:true},{approval:'old'},{material:'missing'},
    {allowance:-1},{post:'invalid'},{rate:-200},{tools:[]},{mode:'virtual'},
    {machine:{...p.machine,magazine_capacity:1}},{machine:{...p.machine,limits:[[0,0],...p.machine.limits.slice(1)]}},
    {vise:{...p.vise,pairs:'100x12,90x5x37'}},{guard:{...p.guard,warning_mm:0}}])
    assert.throws(()=>c.factoryCheckEquipment({...p,...edit}));
  const clamp={id:'K1',side:'A',min_mm:[0,0,-4],max_mm:[10,20,2]};
  assert.equal(c.factoryGuardIssue({...s.guard,clamps:[clamp]}),null);
  for(const clamps of [[clamp,clamp],[{...clamp,id:'stock'}],[{...clamp,min_mm:[10,0,-4]}],
    [{...clamp,max_mm:[10,null,2]}],[{...clamp,side:'X'}],[{...clamp,max_mm:[10,10001,2]}]])
    assert.ok(c.factoryGuardIssue({...s.guard,clamps}));
  assert.throws(()=>c.factoryCheckCollection({profiles:[p,p],revision:0,defaultId:p.id}));
  assert.throws(()=>c.factoryCheckCollection({profiles:[p],revision:0,defaultId:'missing'}));
});
test('A fresh part inherits only reusable pricing from its default equipment',async()=>{
  const c=context(),s=current();
  await c.factoryLibraryInit(s,s.source);
  const defaults={target_pct:30,step:1,fixture_cost:0,fixture_batches:1,fixture_per_setup:0,tools:[]};
  assert.deepEqual(structuredClone(s.order.quote),defaults);
  const pricing={kg_rate:185,density:2.7,tool_price:550,life_min:90,target_pct:27.5,step:0.25};
  Object.assign(s.order.quote,pricing,{fixture_cost:6000,fixture_batches:8,fixture_per_setup:75,tools:[{slot:1,price:800}]});
  Object.assign(s.order,{material:60,wear:10,price:900,qty:100});
  const p=c.factoryEquipmentDraft(s);p.name='Shop';
  assert.deepEqual(p.pricing,pricing);
  await c.factoryLibraryIO({profiles:[p],defaultId:p.id,revision:0});
  const next=current();
  await c.factoryLibraryInit(next,next.source);
  assert.deepEqual(structuredClone(next.order.quote),{...defaults,...pricing});
  for(const k of ['material','wear','price','qty'])assert.equal(next.order[k],undefined);
  next.blank.kind='box';next.order.material=60;
  c.factoryApplyEquipment(next,{...p,allowance:2});
  assert.equal(next.order.material,undefined);
  c.factoryApplyEquipment(next,null);
  assert.deepEqual(structuredClone(next.order.quote),defaults);
});
test('Legacy equipment loads, and pricing fields must be known, finite and in range',async()=>{
  const c=context(),s=current();
  await c.factoryLibraryInit(s,s.source);
  const p=c.factoryEquipmentDraft(s);p.name='Mill A';
  delete p.pricing;
  assert.doesNotThrow(()=>c.factoryCheckEquipment(p));
  for(const pricing of [{},{kg_rate:0,density:1e-6,tool_price:0,life_min:1e-6,target_pct:0,step:.01},
    {kg_rate:1e9,density:100,tool_price:1e9,life_min:1e6,target_pct:99.99,step:10000}])
    assert.doesNotThrow(()=>c.factoryCheckEquipment({...p,pricing}));
  for(const pricing of [null,[],false,{kg_rate:-1},{kg_rate:1e9+1},{density:0},{density:101},{tool_price:'5'},
    {tool_price:Infinity},{life_min:NaN},{life_min:0},{life_min:1e6+1},{target_pct:-1},{target_pct:100},
    {step:.001},{step:1.009},{step:10001},{tools:[]},{fixture_cost:1},{price:5}])
    assert.throws(()=>c.factoryCheckEquipment({...p,pricing}));
});
test('Changing equipment preserves job fixtures and discards incompatible material and wear overrides',async()=>{
  const c=context(),s=current();
  s.order.quote={...c.factoryQuoteDefaults(),target_pct:40,kg_rate:185};
  await c.factoryLibraryInit(s,s.source);
  const p=c.factoryEquipmentDraft(s);p.name='Mill A';
  delete p.pricing;
  const fixture={fixture_cost:3000,fixture_batches:10,fixture_per_setup:100};
  Object.assign(s.order.quote,fixture,{kg_rate:200,density:2.7,tools:[{slot:1,price:500}]});
  Object.assign(s.order,{material:75,wear:35});
  c.factoryApplyEquipment(s,p);
  assert.equal(s.order.quote.kg_rate,200);assert.equal(s.order.quote.density,2.7);
  assert.equal(s.order.material,75);assert.equal(s.order.wear,35);
  assert.equal(s.order.quote.tools[0].price,500);
  p.tools[0].slot=20;
  c.factoryApplyEquipment(s,p);
  assert.equal(s.order.material,75);assert.equal(s.order.wear,undefined);
  assert.equal(s.order.quote.tools.length,0);
  s.order.wear=35;s.order.quote.tools=[{slot:20,price:800}];
  p.material='7075-T651';p.pricing={kg_rate:300,step:5};
  c.factoryApplyEquipment(s,p);
  assert.equal(s.order.material,undefined);assert.equal(s.order.wear,undefined);
  assert.deepEqual(structuredClone(s.order.quote),{...c.factoryQuoteDefaults(),...fixture,kg_rate:300,step:5,tools:[]});
  c.factoryApplyEquipment(s,null);
  assert.deepEqual(structuredClone(s.order.quote),{...c.factoryQuoteDefaults(),...fixture,target_pct:40,kg_rate:185,tools:[]});
  c.factoryApplyEquipment(s,{...p,material:''});
  assert.equal(s.order.quote.kg_rate,undefined);
  assert.equal(s.order.quote.density,undefined);
});
test('An unreadable local library is not replaced by an empty one',async()=>{
  const c=context(),s=current();
  c.localStorage.getItem=()=>'{bad data';
  await c.factoryLibraryInit(s,s.source);
  assert.ok(s.library.error);assert.equal(s.library.active,'');
  await assert.rejects(c.factoryLibraryIO({profiles:[],revision:0,defaultId:null}));
});
