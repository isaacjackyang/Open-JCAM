'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const test=require('node:test');
const vm=require('node:vm');
const source=fs.readFileSync(path.resolve(__dirname,'../ui/factory-schedule-io.js'),'utf8');
const key='open-jcam.factory.schedule.v1';
function workbench(overrides={}){
  const c=vm.createContext({TextEncoder,document:{querySelector:()=>null},navigator:{},...overrides});
  vm.runInContext(source,c,{filename:'factory-schedule-io.js'});
  return c;
}
function queue(){
  return {revision:0,settings:{start:480,end:1020,week:5,buffer:0,penalty:0},
    machines:[{id:'M1',rate:500.5}],jobs:[{id:'WO1',label:'法蘭',eligible:['M1','M2'],assigned:'M2',
      minutes:120.5,qty:8,setup:10,cost:null,revenue:8500,due:null,ready:0,penalty:0,
      source:'quote',job:'af'.repeat(32),rush:false}]};
}

function withResources(){
  const d=queue();
  d.resources=[
    {kind:'fixture',id:'A',capacity:0,receipts:[{at:Date.UTC(2027,0,2),qty:1}]},
    {kind:'tool',id:'A',capacity:1e7,receipts:[]}
  ];
  d.defaults=[
    {kind:'tool',id:'A',qty:1,minutes:0},
    {kind:'fixture',id:'A',qty:1,minutes:0},
    {kind:'material',id:'鋁料',qty:0,minutes:0},
    {kind:'operator',id:'夜班',qty:1,minutes:0},
    {kind:'heat',id:'H',qty:1,minutes:525600},
    {kind:'inspect',id:'Q',qty:1e7,minutes:1}
  ];
  d.jobs[0].needs=structuredClone(d.defaults);
  d.jobs[0].hints=[{kind:'tool',id:'T5',qty:1,minutes:0}];
  return d;
}

test('offline resource ledger preserves omissions, explicit overrides, quote hints and missing references',async()=>{
  let raw=null;
  const opts={localStorage:{getItem:()=>raw,setItem:(_,v)=>{raw=v;}}};
  const c=workbench(opts);
  const old=await c.factoryScheduleIO(queue());
  assert.deepEqual(JSON.parse(raw),{...queue(),revision:1});
  const extended=withResources();
  extended.revision=1;
  const committed=await c.factoryScheduleIO(extended);
  assert.deepEqual(structuredClone(committed),{...extended,revision:2});
  await assert.rejects(c.factoryScheduleIO(old),/排程已變更/);
  const fresh=workbench(opts);
  const loaded=await fresh.factoryScheduleIO();
  assert.deepEqual(structuredClone(loaded),{...extended,revision:2});
  loaded.jobs[0].needs=[];
  await fresh.factoryScheduleIO(loaded);
  assert.deepEqual(JSON.parse(raw).jobs[0].needs,[]);
  assert.deepEqual(JSON.parse(raw).jobs[0].hints,extended.jobs[0].hints);
  const inherited=await c.factoryScheduleIO();
  delete inherited.jobs[0].needs;
  await c.factoryScheduleIO(inherited);
  assert.equal(Object.hasOwn(JSON.parse(raw).jobs[0],'needs'),false);
  assert.deepEqual(JSON.parse(raw).defaults,extended.defaults);
  const before=raw;
  const corrupt=JSON.parse(raw);
  corrupt.resources[0].receipts[0].nc='forbidden';
  await assert.rejects(c.factoryScheduleIO(corrupt),/格式/);
  assert.equal(raw,before);
});

test('resource schema rejects extra keys, missing fields, duplicate kind and ID pairs, and unsafe values',()=>{
  const check=workbench().factoryScheduleCheck;
  const lists=[d=>d.resources,d=>d.defaults,d=>d.jobs[0].needs,d=>d.jobs[0].hints];
  for(const select of lists){
    const d=withResources(),rows=select(d);
    rows.push({...rows[0]});
    assert.throws(()=>check(d),/格式/);
    for(const id of ['',' A','T1 ','T\n1','X\u202eY','料'.repeat(129),1,null]){
      const bad=withResources();
      select(bad)[0].id=id;
      assert.throws(()=>check(bad),/格式/);
    }
  }
  for(const select of [...lists,d=>d.resources[0].receipts]){
    for(const field of Object.keys(select(withResources())[0])){
      const d=withResources();
      delete select(d)[0][field];
      assert.throws(()=>check(d),/格式/,field);
    }
    const d=withResources();
    select(d)[0].program='blocked';
    assert.throws(()=>check(d),/格式/);
  }
  for(const [select,fields] of [
    [d=>d,{resources:[null,undefined,{}],defaults:[0,false,null]}],
    [d=>d.jobs[0],{needs:[undefined,null,{}],hints:[undefined,null,'']}],
    [d=>d.resources[0],{kind:['machine','Tool'],capacity:[-1,1.2,1e7+1],receipts:[null,1]}],
    [d=>d.resources[0].receipts[0],{at:[0,-1,1.2,2**53,'2027-01-01'],qty:[-1,0,.1,1e7+1]}],
    [d=>d.defaults[0],{kind:['nc'],minutes:[1],qty:[0,1e7+1]}],
    [d=>d.defaults[1],{minutes:[1],qty:[0]}],
    [d=>d.jobs[0].needs[2],{minutes:[1],qty:[-1,1.1]}],
    [d=>d.jobs[0].needs[3],{minutes:[-1,.1,525601],qty:[0]}],
    [d=>d.jobs[0].needs[4],{minutes:[0,525601],qty:[0]}],
    [d=>d.jobs[0].needs[5],{minutes:[0,1.1],qty:[0]}],
    [d=>d.jobs[0].hints[0],{minutes:[1],qty:[0]}]
  ])for(const [name,values] of Object.entries(fields))for(const value of values){
    const d=withResources();select(d)[name]=value;assert.throws(()=>check(d),/格式/,name);
  }
});

test('resource limits cover Unicode IDs, inventory, receipts, defaults and job needs or hints',()=>{
  const check=workbench().factoryScheduleCheck;
  const d=withResources();
  d.resources[0].id='🚀'.repeat(128);
  d.defaults[3].minutes=525600;
  d.defaults[2].qty=1e7;
  d.resources[0].receipts[0]={at:Number.MAX_SAFE_INTEGER,qty:1e7};
  assert.equal(check(d),d);
  for(const [select,max] of [
    [d=>d.resources,256],[d=>d.resources[0].receipts,32],
    [d=>d.defaults,64],[d=>d.jobs[0].needs,64],[d=>d.jobs[0].hints,64]
  ]){
    const copy=withResources(),rows=select(copy),sample=rows[0];
    const append=()=>rows.push(sample.id?{...sample,id:'part'+rows.length}:{...sample});
    while(rows.length<max)append();
    assert.equal(check(copy),copy);
    append();assert.throws(()=>check(copy),/格式/);
  }
});

test('offline edits use a single write lock, preserve the submitted snapshot and reject stale revisions',async()=>{
  const storage=new Map(),locks=[];
  let chain=Promise.resolve(),held=false;
  const tabs={
    localStorage:{
      getItem:k=>storage.get(k)??null,
      setItem(k,v){assert.ok(held);storage.set(k,v);}
    },
    navigator:{locks:{request(k,fn){
      locks.push(k);
      const call=chain.then(()=>{held=true;try{return fn();}finally{held=false;}});
      chain=call.catch(()=>{});
      return call;
    }}}
  };
  const a=workbench(tabs),b=workbench(tabs);
  const defaults={revision:0,jobs:[],settings:{start:480,end:1020,week:5,buffer:0,penalty:0},machines:[]};
  assert.deepEqual(structuredClone(await a.factoryScheduleIO()),defaults);
  a.factoryScheduleEmpty().jobs.push({});
  assert.deepEqual(structuredClone(a.factoryScheduleEmpty()),defaults);
  const data=queue(),one=a.factoryScheduleIO(data);
  data.jobs[0].assigned='M1';
  const two=b.factoryScheduleIO(data);
  const saved=await one;
  await assert.rejects(two,/排程已變更/);
  assert.deepEqual(locks,[key,key]);
  assert.equal(saved.revision,1);
  assert.equal(saved.jobs[0].assigned,'M2');
  assert.equal(data.revision,0);
  assert.deepEqual(JSON.parse(storage.get(key)),{...queue(),revision:1});
  const fresh=await b.factoryScheduleIO();
  fresh.jobs[0].assigned='';
  fresh.jobs[0].rush=true;
  const next=await b.factoryScheduleIO(fresh);
  assert.equal(next.revision,2);
  assert.deepEqual(structuredClone(await a.factoryScheduleIO()),structuredClone(next));
  assert.equal(storage.size,1);
});

test('closed schema validates all required fields on every level and does not accept NC or approval payloads',()=>{
  const check=workbench().factoryScheduleCheck;
  const row=queue();
  assert.equal(check(row),row);
  for(const select of [v=>v,v=>v.settings,v=>v.jobs[0],v=>v.machines[0]]){
    for(const name of Object.keys(select(row))){
      const v=queue();
      delete select(v)[name];
      assert.throws(()=>check(v),/格式/,name);
    }
    for(const name of ['nc','url','token','approval','program','demo','CAD','checks']){
      const v=queue();
      select(v)[name]='blocked';
      assert.throws(()=>check(v),/格式/,name);
    }
  }
  const invalid=[
    [v=>v,{revision:[-1,1.5,2**53,null],machines:[null,{}],jobs:[null,{}]}],
    [v=>v.settings,{start:[-1,1020,1.5],end:[480,1441,null],week:[4,8,6.5],buffer:[-1,0.1,43201],penalty:[-1,1e9+1]}],
    [v=>v.machines[0],{id:['',' M1','M1 ','🚀'.repeat(181)],rate:[null,NaN,-1,1e9+1]}],
    [v=>v.jobs[0],{
      id:['',' a','x\ny',null],label:[' a','a ','工'.repeat(181),'\ud800',null],
      eligible:[[],['M2','M2'],['','M2'],[null],['M2',' A']],assigned:['M3',null,false],
      minutes:[0,-1,525601,Infinity,'60'],qty:[0,1.2,1e7+1],setup:[-1,120.5,121],
      cost:[-1,NaN,1e12+1],revenue:[false,1e12+1],ready:[null,-1,2**53],due:[0,-1,1.1,2**53],
      penalty:[-1,1e9+1],source:['demo',''],job:['a','F'.repeat(64),'g'.repeat(64),null],rush:[0,'false']
    }]
  ];
  for(const [select,fields] of invalid)for(const [name,values] of Object.entries(fields))for(const value of values){
    const v=queue();
    select(v)[name]=value;
    assert.throws(()=>check(v),/格式/,name);
  }
  for(const change of [
    v=>v.jobs.push(v.jobs[0]),v=>v.machines.push(v.machines[0]),
    v=>v.jobs[0].eligible.nc='blocked',v=>v.jobs.length=3
  ]){
    const v=queue();change(v);assert.throws(()=>check(v),/格式/);
  }
});

test('fleet IDs need no override, repeated job hashes are allowed and queue limits include UTF-8 bytes',()=>{
  const check=workbench().factoryScheduleCheck;
  const v=queue();
  v.settings={start:0,end:1440,week:7,buffer:43200,penalty:1e9};
  v.machines=Array.from({length:64},(_,i)=>({id:'M'+i,rate:i?1e9:0}));
  const eligible=Array.from({length:64},(_,i)=>'fleet'+i);
  v.jobs=Array.from({length:256},(_,i)=>({...v.jobs[0],id:'WO'+i,eligible,assigned:i?'':'fleet63',
    source:['dispatch','manual','quote'][i%3],cost:1e12,revenue:null,penalty:1e9,qty:1e7,
    due:1,ready:1,setup:0,minutes:525600,label:i?'':'🚀'.repeat(180)}));
  v.jobs[0].job='';
  assert.equal(check(v),v);
  assert.throws(()=>check({...v,jobs:[...v.jobs,{...v.jobs[0],id:'extra'}]}),/格式/);
  assert.throws(()=>check({...v,machines:[...v.machines,{id:'extra',rate:0}]}),/格式/);
  eligible.push('extra');
  assert.throws(()=>check(v),/格式/);
  const large=Array.from({length:64},(_,i)=>'機'.repeat(100)+i);
  for(const job of v.jobs){job.assigned='';job.eligible=large;}
  assert.throws(()=>check(v),/4 MB/);
});

test('offline fallback checks stored data before writes and does not overwrite corrupted data',async()=>{
  let raw=null;
  const c=workbench({localStorage:{getItem:()=>raw,setItem:(_,value)=>{raw=value;}}});
  await c.factoryScheduleIO(queue());
  assert.equal(JSON.parse(raw).revision,1);
  await assert.rejects(c.factoryScheduleIO(queue()),/排程已變更/);
  const bad=JSON.stringify({...queue(),nc:'blocked'});
  raw=bad;
  await assert.rejects(c.factoryScheduleIO(),/格式/);
  await assert.rejects(c.factoryScheduleIO(queue()),/格式/);
  assert.equal(raw,bad);
  raw=JSON.stringify({...queue(),revision:Number.MAX_SAFE_INTEGER});
  await assert.rejects(c.factoryScheduleIO(JSON.parse(raw)),/格式/);
  assert.equal(JSON.parse(raw).revision,Number.MAX_SAFE_INTEGER);
});

test('native GET and POST use the fixed authenticated route and validate both directions',async()=>{
  const calls=[];
  let status=200,record=queue();
  const c=workbench({document:{querySelector:()=>({content:'key'})},fetch:async(path,req)=>{
    assert.equal(path,'/factory-schedule');
    assert.equal(req.headers['X-AxisCAM-Key'],'key');
    assert.equal(req.cache,'no-store');
    assert.equal(req.redirect,'error');
    calls.push(req);
    return {status,ok:status===200,json:async()=>record};
  }});
  await c.factoryScheduleIO();
  assert.equal(calls[0].method,'GET');
  record={...withResources(),revision:1};
  const saved=await c.factoryScheduleIO(withResources());
  assert.equal(calls[1].method,'POST');
  assert.deepEqual(JSON.parse(calls[1].body),withResources());
  assert.deepEqual(saved,record);
  await assert.rejects(c.factoryScheduleIO({...queue(),nc:'blocked'}),/格式/);
  assert.equal(calls.length,2);
  status=409;
  await assert.rejects(c.factoryScheduleIO(queue()),/排程已變更/);
  status=422;
  await assert.rejects(c.factoryScheduleIO(queue()),/讀寫失敗/);
  status=200;record={...queue(),program:'blocked'};
  await assert.rejects(c.factoryScheduleIO(),/格式/);
});
