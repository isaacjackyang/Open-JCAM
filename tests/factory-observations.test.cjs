'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const test=require('node:test'),assert=require('node:assert/strict');
const source=fs.readFileSync(path.join(__dirname,'../ui/factory-observations.js'),'utf8');
const job='8f'.repeat(32),id='SHOP-06-187';
function context(fetch){
  const c=vm.createContext({uiText:s=>s,TextEncoder,TextDecoder,URL,fetch});
  vm.runInContext(source,c);
  return c;
}
const c=context();
const snapshot=(actual,custom={})=>JSON.stringify({id,job,finished:true,actual,...custom});
const parse=text=>structuredClone(c.factoryObservation(text,job));
const csv=(...log)=>'job,id,time,event,value,tool\r\n'+log.map(event=>job+','+id+','+event).join('\r\n');
test('Documented MES and event examples produce identical batch measurements',()=>{
  const doc=fs.readFileSync(path.join(__dirname,'../docs/factory-observations.zh-TW.md'),'utf8');
  const [mes,events]=[...doc.matchAll(/```(?:json|csv)\r?\n([\s\S]+?)\r?\n```/g)].map(m=>parse(m[1]));
  assert.deepEqual(mes,events);
  assert.equal(mes.actual.minutes,60);
  assert.equal(mes.actual.good,9);
  assert.equal(['material','machine','wear','fixture','extra'].reduce((s,k)=>s+mes.actual[k],0)/mes.actual.good,270);
});
test('The blank MES template binds to the current job and batch, with no fictitious measurements',()=>{
  const template=c.factoryObservationExample(job,id);
  assert.deepEqual(parse(template),{id,job,finished:false,actual:{}});
  assert.throws(()=>parse(snapshot({})));
  assert.throws(()=>c.factoryObservationExample('short',id));
  assert.throws(()=>c.factoryObservationExample(job,'  '));
  assert.throws(()=>c.factoryObservation(template,job.slice(0,12)));
  const actual={minutes:231.5,qty:100,good:98,material:3730,fixture:425,wear:201.5,machine:4580,extra:0};
  const expected={id,job,finished:true,actual:{...actual,tools:[{id:'T1',minutes:30.5},{id:'T3',minutes:73}]}};
  const body=snapshot({...actual,tools:[{id:'T1',cut_minutes:30.5},{id:'T3',minutes:73}]});
  assert.deepEqual(parse('\uFEFF'+body),expected);
  assert.deepEqual(parse(body),expected);
  assert.deepEqual(parse(snapshot({qty:3,good:0,wear:0,machine:null})).actual,{qty:3,good:0,wear:0});
  assert.deepEqual(parse(snapshot({tools:[{id:'銑刀 "OD":1',minutes:0}]})).actual.tools,[{id:'銑刀 "OD":1',minutes:0}]);
});
test('Wrong identity, duplicate keys, empty completions, forged approvals and conflicting values are rejected',()=>{
  const actual={qty:4,good:3,minutes:2};
  for(const bad of [{id:' '},{id:'A\nB'},{id:'\ud800'},{id:'X'.repeat(129)},{id:12},{job:job.toUpperCase()},{job:'0'.repeat(64)},
    {finished:'false'},{finished:undefined},{release:true},{actual:null},{actual:[]}])
    assert.throws(()=>parse(snapshot(actual,bad)));
  for(const bad of [{qty:0},{good:-1},{qty:10000001},{qty:9.1},{good:5},{minutes:0},{minutes:'1'},
    {wear:-1},{material:''},{extra:false},{machine:1e16},{nc:'(do not accept)'},{tools:{}},
    {tools:[{id:'T1',minutes:1},{id:'T1',minutes:1}]},{tools:[{id:'T1',minutes:3}]},
    {tools:[{id:'T2',minutes:1,cut_minutes:1}]},{tools:[{id:'T2',minutes:null}]}])
    assert.throws(()=>parse(snapshot({...actual,...bad})));
  for(const bad of [snapshot(actual).replace('"qty":4','"qty":1,"\\u0071ty":4'),
    snapshot(actual).replace('"finished":','"finished":false,"finished":'),
    snapshot({tools:[{id:'T1',minutes:1}]}).replace('"minutes":','"minutes":0,"minutes":'),
    snapshot(actual).replace('"minutes":2','"minutes":1e600'),'{"broken":','\uFEFF[]'])
    assert.throws(()=>parse(bad));
  assert.throws(()=>parse('測'.repeat(720000)),/2 MB/);
});
test('CSV measures active intervals across a timezone change, and uses each total exactly once',()=>{
  const body=csv('2026-12-28T23:55:00+08:00,start,,',
    '2026-12-29T00:05:00+08:00,pause,,','2026-12-28T16:10:00Z,resume,,',
    '2026-12-28T16:13:30Z,qty,20,','2026-12-28T16:13:30Z,good,19,',
    '2026-12-28T16:13:30Z,material,255.4,','2026-12-28T16:13:30Z,extra,0,',
    '2026-12-28T16:13:30Z,tool,1.25,"T1, ""spot"""','2026-12-28T16:13:30Z,end,,');
  assert.deepEqual(parse('\uFEFF'+body+'\r\n'),{id,job,finished:true,actual:{
    minutes:13.5,qty:20,good:19,material:255.4,extra:0,tools:[{id:'T1, "spot"',minutes:1.25}]
  }});
  const partial=parse(csv('2026-01-01T12:00:00Z,start,,','2026-01-01T12:01:00Z,qty,2,'));
  assert.equal(partial.finished,false);
  assert.deepEqual(partial.actual,{qty:2});
  const endedPaused=parse(csv('2026-01-01T12:00:00Z,start,,','2026-01-01T12:02:00Z,pause,,','2026-01-01T12:03:00Z,end,,'));
  assert.equal(endedPaused.actual.minutes,2);
});
test('CSV rejects mixed batches, invalid timestamps, ambiguous sequences and repeated cumulative observations',()=>{
  const start='2026-01-01T00:00:00Z,start,,',t='2026-01-01T00:01:00Z,',end='2026-01-01T00:02:00Z,end,,';
  for(const bad of [csv(start,end).replace(job,'f'.repeat(64)),csv(start,end).replace(id,'another'),
    csv(start,end).replace('event','type'),csv(start,end).replace('00Z','00'),
    csv(start,end).replace('00Z','00-00:00'),csv(start,end).replace('00Z','00+15:30'),
    csv(start,end).replace('2026-01-01','2026-02-30'),csv(start,end).replace('T00:','T24:'),
    csv(start,'2025-12-31T23:59:00Z,pause,,',end),csv(t+'qty,1,',end),
    csv(start,start,end),csv(start,t+'resume,,',end),csv(start,t+'pause,,',t+'pause,,',end),
    csv(start,t+'minutes,5,',end),csv(start,t+'qty,2,',t+'qty,5,',end),
    csv(start,t+'tool,1,T1',t+'tool,1,T1',end),csv(start,t+'good,,',end),
    csv(start,t+'qty,1,T1',end),csv(start,t+'tool,0,',end),csv(start,t+'tool,1,"open',end),
    csv(start,t+'unknown,5,',end),csv(start,end,end),csv(start,end,t+'good,1,')])
    assert.throws(()=>parse(bad),bad);
});
test('Polling sends a credential-free GET, honors cancellation and decodes split UTF-8 without leaking job data',async()=>{
  const bytes=new TextEncoder().encode(snapshot({qty:5,good:4},{id:'工單-3'}));
  const signal=new AbortController().signal;
  const api=context(async(url,options)=>{
    assert.equal(url,'https://mes.example/last.json');
    assert.equal(options.method,'GET');
    assert.equal(options.credentials,'omit');
    assert.equal(options.referrerPolicy,'no-referrer');
    assert.equal(options.redirect,'error');
    assert.equal(options.cache,'no-store');
    assert.equal(options.body,undefined);
    assert.equal(options.signal,signal);
    assert.deepEqual(Object.keys(options.headers),['Accept']);
    return new Response(new ReadableStream({start(ctrl){
      for(const byte of bytes)ctrl.enqueue(Uint8Array.of(byte));
      ctrl.close();
    }}));
  });
  const result=await api.factoryObservationFetch('https://mes.example/last.json',job,signal);
  assert.equal(result.id,'工單-3');
  assert.equal(result.actual.good,4);
});
test('Polling rejects unsafe URL forms, invalid responses, wrong jobs and oversized streams',async()=>{
  const calls=[];
  const api=context(async url=>{calls.push(url);});
  for(const bad of ['','relative','file:///tmp/a','data:,','https://user:secret@mes.example/'])
    await assert.rejects(api.factoryObservationFetch(bad,job));
  assert.deepEqual(calls,[]);
  let cancelled=false;
  const errorBody=new ReadableStream({cancel(){cancelled=true;}});
  const down=context(async()=>new Response(errorBody,{status:500}));
  await assert.rejects(down.factoryObservationFetch('https://mes.example/status',job));
  assert.equal(cancelled,true);
  for(const response of [new Response('down',{status:503}),new Response(null,{status:204}),
    new Response(snapshot({qty:1},{job:'e'.repeat(64)})),new Response(new Uint8Array([0xff])),
    new Response('x'.repeat(2*1024*1024+1))]){
    await assert.rejects(context(async()=>response).factoryObservationFetch('http://mes.example/status',job));
  }
});
