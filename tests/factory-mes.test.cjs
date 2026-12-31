'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const test=require('node:test'),assert=require('node:assert/strict');
const c=vm.createContext({uiText:s=>s,TextEncoder});
for(const file of ['factory-observations','factory-mes'])
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui/'+file+'.js'),'utf8'),c,{filename:file+'.js'});
const job='a1'.repeat(32),first={program:'O0100',sha256:'d1'.repeat(32)},second={program:'O0200',sha256:'d2'.repeat(32)};
const batch={machine:'VMC-1',id:'LOT-11',workOrder:'WO-01',job,programs:[first,second]};
const frame={machine:'VMC-1',uuid:'uuid-1',program:'O0200',job:'WO-01'};
const parse=data=>structuredClone(c.factoryMesOrders(JSON.stringify(data)));
const match=(rows,s)=>structuredClone(c.factoryMesMatch(parse({orders:rows}),{...frame,...s}));
test('One dispatch or a list preserves the exact job, batch, program and tool identities',()=>{
  const active={...batch,reason:'待料',finished:false,actual:{qty:11,good:10,minutes:43.5,
    wear:0,tools:[{id:'T7',cut_minutes:12}],fixture:0}};
  const list=parse({orders:[active]});
  assert.deepEqual(list,parse(active));
  assert.deepEqual(list[0],{...active,actual:{...active.actual,tools:[{id:'T7',minutes:12}]}});
  assert.deepEqual(match([active]),{...list[0],matched:second});
  assert.deepEqual(match([active],{program:'O0100',job:null}).matched,first);
  assert.deepEqual(match([{...active,machine:frame.uuid}]).matched,second);
  assert.deepEqual(parse({orders:[]}),[]);
  assert.deepEqual(parse({...batch,workOrder:undefined})[0],
    {...batch,finished:false,workOrder:batch.id,reason:null,actual:{}});
});
test('The MES template contains only dispatch identities and blank measurements',()=>{
  const file=c.factoryMesExample({...batch,programs:[{...first,nc:'not for dispatch'}],
    actual:{qty:1000},finished:true,token:'secret'});
  assert.deepEqual(parse(JSON.parse(file)),[{...batch,programs:[first],reason:null,finished:false,actual:{}}]);
  assert.ok(!file.includes('secret')&&!file.includes('not for dispatch'));
  assert.throws(()=>c.factoryMesExample({...batch,programs:[]}));
});
test('Identical program aliases can be disambiguated by CNC work order only when unique',()=>{
  const another={...batch,id:'LOT-12',workOrder:'WO-02',job:'b2'.repeat(32)};
  assert.equal(match([batch,another]).id,batch.id);
  assert.equal(match([batch,another],{job:'WO-02'}).id,another.id);
  assert.throws(()=>match([batch,another],{job:null}),/多筆/);
  assert.throws(()=>match([batch,{...another,workOrder:batch.workOrder}]),/多筆/);
  assert.throws(()=>match([batch,{...another,machine:frame.uuid}],{job:undefined}),/多筆/);
  assert.equal(match([batch,{...another,machine:'VMC-2'}],{job:undefined}).id,batch.id);
  assert.throws(()=>match([batch],{job:batch.id}),/工單/);
  assert.throws(()=>match([batch],{job:'WO-1'}),/工單/);
  assert.throws(()=>match([batch],{job:batch.job}),/工單/);
});
test('No fuzzy, stale, missing or synthetic machine and program matches',()=>{
  for(const machine of ['VMC-10','vmc-1','VMC',null])assert.throws(()=>match([batch],{machine}),/機台/);
  for(const program of [null,'','UNAVAILABLE','O200','o0200','O0200.nc','D:/O0200','O0200 '])
    assert.throws(()=>match([batch],{program}),/程式/);
  assert.throws(()=>match([]),/機台/);
});
test('Reject duplicate keys, duplicate batches, repeated aliases, truncated IDs and oversized responses',()=>{
  const encode=JSON.stringify(batch);
  assert.throws(()=>c.factoryMesOrders(encode.replace('"id"','"id":"x","\\u0069d"')));
  assert.throws(()=>parse({orders:[batch,{...batch,machine:'VMC-2'}]}),/批號/);
  assert.throws(()=>parse({...batch,programs:[first,{...first,sha256:second.sha256}]}),/重複/);
  for(const bad of [false,[],null,'missing',{}, {orders:null},{orders:'none'},{orders:[batch],job},
    {orders:Array.from({length:513},(_,i)=>({...batch,id:String(i)}))}])assert.throws(()=>parse(bad));
  for(const patch of [{id:0},{id:'bad\nid'},{machine:'VMC-1 '},{machine:'UNAVAILABLE'},{machine:null},
    {workOrder:''},{workOrder:2},{reason:[]},{job:job.slice(0,12)},{job:job.toUpperCase()},{job:[job]},
    {programs:[]},{programs:null},{programs:{}},{programs:Array(65).fill(first)},{programs:[{}]},
    {programs:[{...first,sha256:'a'}]},{programs:[{...first,program:'UNAVAILABLE'}]},
    {programs:[{...first,program:'X'.repeat(129)}]},{programs:[{...first,nc:'O0100'}]},
    {release:true},{review:{approved:true}},{cad:{}}])assert.throws(()=>parse({...batch,...patch}));
  assert.throws(()=>c.factoryMesOrders('測'.repeat(720000)),/2 MB/);
});
test('P3-6 cumulative measurement validation is preserved at the MES boundary',()=>{
  for(const patch of [{finished:'true'},{finished:true},{actual:null},{actual:[]},{actual:{minutes:-1}},
    {actual:{qty:1,good:2}},{actual:{qty:0}},{actual:{good:1.5}},{actual:{minutes:1,tools:[{id:'T3',minutes:2}]}},
    {actual:{wear:-1}},{actual:{good:1,checks:{}}}])assert.throws(()=>parse({...batch,...patch}));
  assert.throws(()=>c.factoryMesOrders(JSON.stringify({...batch,actual:{qty:2}}).replace('"qty":2','"qty":1e400')));
  const result=match([{...batch,finished:true,actual:{minutes:34,qty:30,good:0}}]);
  assert.equal(result.finished,true);
  assert.equal(result.actual.good,0);
});
