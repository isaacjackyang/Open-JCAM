'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const test=require('node:test'),assert=require('node:assert/strict');
const c=vm.createContext({});
for(const file of ['factory-schedule-engine','factory-capacity'])
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui/'+file+'.js'),'utf8'),c,{filename:file+'.js'});
const at=(day,hour,minute=0)=>new Date(2027,0,day,hour,minute).getTime();
const minute=60000,shift={start:480,end:1020,week:5,buffer:0};
const supply=(kind,id,capacity=1,receipts=[])=>({kind,id,capacity,receipts});
const need=(kind,id,qty=1,minutes=0)=>({kind,id,qty,minutes});
const tool=need('tool','T1'),fixture=need('fixture','F1'),staff=need('operator','day');
const bar=need('material','bar',0),heat=need('heat','H',1,90),inspect=need('inspect','Q',1,30);
function plant(resources,{now=at(4,8),settings={}}={}){
  const calendar={...shift,...settings},slot=c.factoryScheduleCalendar(now,calendar);
  const engine=c.factoryCapacity({now,settings:calendar,resources,slot});
  const trial=(id,needs,{ready=now,minutes=60,qty=1,wip=false,machine='A'}={})=>
    structuredClone(engine.place({job:{id,qty,needs},machine,ready,minutes,wip}));
  const reserve=(...input)=>{
    const row=trial(...input);engine.commit(row);return row;
  };
  return {trial,reserve,commit:engine.commit};
}

test('No requirements uses the original shift calendar and delivery buffer',()=>{
  const {trial}=plant([],{now:at(8,16,30),settings:{buffer:20}});
  const expected={start:at(8,16,30),end:at(11,8,30),delivery:at(11,8,50),waits:[],stages:[],bookings:[]};
  assert.deepEqual(trial('x',undefined),expected);
  assert.deepEqual(trial('y',[]),expected);
});
test('Trials are isolated, allow earlier gaps and preserve half-open handovers on different machines',()=>{
  const resources=[supply('tool','T1')],before=structuredClone(resources);
  const {trial,reserve,commit}=plant(resources);
  const promise=reserve('later',[tool],{ready:at(4,12),minutes:120});
  assert.deepEqual(promise.bookings,[{kind:'tool',id:'T1',qty:1,job:'later',machine:'A',start:at(4,12),end:at(4,14)}]);
  promise.bookings[0].end=0;
  const earlier=trial('first',[tool],{minutes:240,machine:'B'});
  assert.equal(earlier.end,at(4,12));
  assert.deepEqual(trial('first',[tool],{minutes:240,machine:'B'}),earlier);
  const overlaps=trial('overlap',[tool],{ready:at(4,11),minutes:61});
  assert.equal(overlaps.start,at(4,14));
  assert.deepEqual(overlaps.waits,[{kind:'tool',id:'T1',minutes:180,missing:0,until:at(4,14),blocker:'later'}]);
  commit(earlier);
  assert.equal(trial('after',[tool]).start,at(4,14));
  assert.deepEqual(resources,before);
});
test('Quantity-specific shortages consider simultaneous checkout, releases and incoming supply',()=>{
  const {trial,reserve}=plant([supply('tool','T1',2),supply('fixture','T1',0,[
    {at:at(4,10),qty:1},{at:at(4,9),qty:1},{at:at(4,7),qty:1}
  ])]);
  reserve('long',[tool],{minutes:120});
  reserve('short',[tool],{machine:'B'});
  const one=trial('single',[tool]);
  assert.equal(one.start,at(4,9));assert.equal(one.waits[0].blocker,'short');
  const two=trial('pair',[{...tool,qty:2}]);
  assert.equal(two.start,at(4,10));assert.equal(two.waits[0].blocker,'long');
  assert.equal(trial('other',[need('fixture','T1')]).start,at(4,8));
  const receipt=trial('incoming',[need('fixture','T1',3)]);
  assert.deepEqual(receipt.waits,[{kind:'fixture',id:'T1',minutes:120,missing:0,until:at(4,10),blocker:''}]);
});
test('Each conflicting resource is explained, including a conflict exposed by the first delay',()=>{
  const {trial,reserve}=plant([supply('tool','T1'),supply('fixture','F1'),supply('operator','day')]);
  reserve('tool-holder',[tool]);
  reserve('fixture-holder',[fixture],{minutes:120});
  reserve('operator-holder',[staff],{ready:at(4,10)});
  const r=trial('new',[tool,fixture,staff]);
  assert.equal(r.start,at(4,11));
  assert.deepEqual(r.waits.map(w=>[w.kind,w.until,w.blocker]),[
    ['tool',at(4,9),'tool-holder'],['fixture',at(4,10),'fixture-holder'],['operator',at(4,11),'operator-holder']
  ]);
  assert.equal(r.bookings.length,3);assert.ok(r.bookings.every(b=>b.start===r.start&&b.end===r.end));
});
test('Operator reservations cover the first work minutes across a weekend and cap at the machining duration',()=>{
  const {trial,reserve}=plant([supply('operator','day'),supply('fixture','F1')],{now:at(8,16,30)});
  const first=reserve('first',[{...staff,minutes:45},fixture],{minutes:120});
  assert.equal(first.end,at(11,9,30));assert.equal(first.bookings[0].end,at(11,8,15));
  assert.equal(first.bookings[1].end,first.end);
  const other=trial('other',[{...staff,minutes:90}]);
  assert.equal(other.start,at(11,8,15));assert.equal(other.bookings[0].end,other.end);
  assert.equal(other.waits[0].minutes,(at(11,8,15)-at(8,16,30))/minute);
});
test('Permanent stock reservations cover every future issue even when a receipt fills the first deficit',()=>{
  const {trial,reserve}=plant([supply('material','bar',10,[
    {at:at(4,14),qty:10},{at:at(4,9),qty:6}
  ])]);
  reserve('reserved-2',[bar],{qty:5,ready:at(4,16)});
  reserve('reserved-1',[bar],{qty:8,ready:at(4,12)});
  // At 09:00 there are 16 bars, but consuming 12 would break the noon promise.
  const batch=trial('batch',[bar],{qty:12});
  assert.equal(batch.start,at(4,14));assert.equal(batch.waits[0].minutes,360);
  assert.equal(batch.bookings[0].qty,12);assert.equal(batch.bookings[0].end,null);
  const fits=reserve('fits',[{...bar,qty:8}],{qty:200});
  assert.equal(fits.start,at(4,8));
  assert.equal(trial('more',[bar],{qty:5}).start,at(4,14));
  const insufficient=trial('missing',[bar],{qty:7});
  assert.equal(insufficient.reason,'resource');assert.equal(insufficient.waits[0].missing,2);
  assert.deepEqual(insufficient.bookings,[]);
});
test('A same-instant receipt may cover a later promise. Without a receipt it is unavailable to earlier jobs',()=>{
  for(const replenished of [false,true]){
    const {trial,reserve}=plant([supply('material','bar',4,replenished?[{at:at(4,12),qty:4}]:[])]);
    reserve('reserved',[bar],{qty:4,ready:at(4,12)});
    const r=trial('try',[bar],{qty:4});
    if(replenished){assert.equal(r.start,at(4,8));assert.deepEqual(r.waits,[]);}
    else assert.deepEqual(r.waits,[{kind:'material',id:'bar',minutes:0,missing:4,until:null,blocker:'reserved'}]);
  }
});
test('All missing requirements are reported. A failed late stage never spends stock or occupies equipment',()=>{
  const {trial,reserve}=plant([supply('material','bar',5),supply('tool','T1'),supply('heat','H')]);
  const absent=trial('missing',[fixture,staff,bar,inspect,need('heat','unknown',2,30)],{qty:9});
  assert.equal(absent.reason,'resource');assert.deepEqual(absent.bookings,[]);
  assert.deepEqual(absent.waits.map(w=>[w.kind,w.missing,w.until]),[
    ['fixture',1,null],['operator',1,null],['material',4,null],['inspect',1,null],['heat',2,null]
  ]);
  const bad=reserve('bad',[bar,tool,heat,inspect],{qty:5});
  assert.equal(bad.reason,'resource');assert.deepEqual(bad.bookings,[]);
  const next=trial('next',[bar,tool,heat],{qty:5});
  assert.equal(next.start,at(4,8));assert.equal(next.delivery,at(4,10,30));assert.deepEqual(next.waits,[]);
});
test('Heat runs continuously and inspection follows shifts. Multiple stages retain order and buffer applies once',()=>{
  const resources=[supply('heat','H'),supply('heat','H2'),supply('inspect','Q'),supply('inspect','Q2')];
  const {trial}=plant(resources,{now:at(8,16),settings:{buffer:45}});
  const r=trial('staged',[need('inspect','Q2',1,60),need('heat','H2',1,60),inspect,{...heat,minutes:3600}]);
  assert.equal(r.end,at(8,17));
  assert.deepEqual(r.stages,[
    {kind:'heat',id:'H2',start:at(8,17),end:at(8,18)},
    {kind:'heat',id:'H',start:at(8,18),end:at(11,6)},
    {kind:'inspect',id:'Q2',start:at(11,8),end:at(11,9)},
    {kind:'inspect',id:'Q',start:at(11,9),end:at(11,9,30)}
  ]);
  assert.equal(r.delivery,at(11,10,15));
});
test('Busy downstream services delay delivery independently of CNC occupancy',()=>{
  const {reserve,trial}=plant([supply('heat','H'),supply('inspect','Q')],{settings:{buffer:15}});
  reserve('prior',[heat,{...inspect,minutes:180}]);
  const r=trial('later',[inspect,heat],{machine:'B'});
  assert.equal(r.end,at(4,9));assert.equal(r.delivery,at(4,14,15));
  assert.deepEqual(r.waits.map(w=>[w.kind,w.minutes,w.blocker]),[['heat',90,'prior'],['inspect',90,'prior']]);
});
test('Work in progress keeps its machine and shared resources despite shortages and never reissues material',()=>{
  const {trial,reserve}=plant([supply('tool','T1'),supply('operator','day',0,[{at:at(4,9),qty:1}])]);
  reserve('running-A',[tool],{wip:true});
  const b=reserve('running-B',[bar,tool,staff,fixture],{wip:true,machine:'B',minutes:120});
  assert.equal(b.start,at(4,8));assert.equal(b.delivery,at(4,10));
  assert.deepEqual(b.waits.map(w=>[w.kind,w.missing]).sort(),[['fixture',1],['operator',1],['tool',1]]);
  assert.ok(b.bookings.every(r=>r.kind!=='material'&&r.start===at(4,8)));
  assert.equal(trial('tool-user',[tool]).start,at(4,10));
  assert.equal(trial('operator-user',[staff]).start,at(4,10));
});
test('An in-process job holds machining from now and reserves feasible stages even without a delivery date',()=>{
  const {trial,reserve}=plant([supply('tool','T1'),supply('heat','H')],{now:at(4,7)});
  const r=reserve('running',[bar,tool,heat,inspect],{wip:true});
  assert.equal(r.reason,'resource');assert.equal(r.delivery,null);assert.equal(r.end,at(4,9));
  assert.equal(r.bookings[0].start,at(4,7));
  assert.deepEqual(r.bookings.map(b=>b.kind),['tool','heat']);assert.equal(r.stages.length,1);
  assert.equal(r.waits[0].kind,'inspect');assert.equal(r.waits[0].missing,1);
  const next=trial('next',[tool,heat]);
  assert.equal(next.start,at(4,9));assert.equal(next.stages[0].start,at(4,10,30));
});
test('Heat plus the final delivery buffer must fit the same ten-year planning horizon',()=>{
  const {trial}=plant([supply('heat','H')],{settings:{start:0,end:1440,week:7,buffer:1}});
  const r=trial('far',[{...heat,minutes:30}],{ready:+new Date(2037,0,4,7),minutes:30});
  assert.deepEqual(r,{reason:'capacity',waits:[],bookings:[]});
});
test('A separate minute-by-minute ledger agrees with gap filling and stock consumption for 160 mixed orders',()=>{
  const now=at(4,8),time=t=>now+t*minute;
  const resources=[supply('tool','T1',2,[{at:time(180),qty:2}]),
    supply('operator','day',1,[{at:time(80),qty:1}]),
    supply('material','bar',45,[{at:time(230),qty:60},{at:time(500),qty:110}])];
  const {trial,commit}=plant(resources,{now,settings:{start:0,end:1440,week:7}});
  const free=resources.map(r=>Array.from({length:2400},(_,t)=>
    r.capacity+r.receipts.filter(e=>e.at<=time(t)).reduce((sum,e)=>sum+e.qty,0)));
  let seed=7;
  function random(n){
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    return (seed>>>8)%n;
  }
  let scheduled=0;
  for(let i=0;i<160;i++){
    const ready=random(600),minutes=1+random(20),staffTime=1+random(minutes);
    const qty=1+random(3),tools=1+random(3);
    const r=trial('job-'+i,[{...tool,qty:tools},{...staff,minutes:staffTime},bar],
      {ready:time(ready),minutes,qty});
    const counts=[tools,1,qty],ends=start=>[start+minutes,start+staffTime,free[2].length];
    let expected=null;
    for(let t=ready;t+minutes<=free[0].length;t++){
      const end=ends(t);
      if(free.every((row,k)=>{
        for(let p=t;p<end[k];p++)if(row[p]<counts[k])return false;
        return true;
      })){expected=t;break;}
    }
    if(expected==null){
      assert.equal(r.reason,'resource');assert.deepEqual(r.bookings,[]);
    }else{
      assert.equal(r.start,time(expected),'job '+i);
      assert.equal(r.end,time(expected+minutes));
      const end=ends(expected);
      for(const [k,row] of free.entries())
        for(let p=expected;p<end[k];p++)row[p]-=counts[k];
      scheduled++;
    }
    commit(r);
  }
  assert.ok(scheduled>80&&scheduled<160);
});
