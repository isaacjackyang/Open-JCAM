'use strict';
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const test=require('node:test'),assert=require('node:assert/strict');
const c=vm.createContext({TextEncoder,structuredClone});
for(const f of ['schedule-io','schedule-engine','schedule-model','resource-model','resource-plan','capacity','business','alternatives'])
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui/factory-'+f+'.js'),'utf8'),c,{filename:f+'.js'});
const from=()=>{const s=c.factoryBusinessDemo();s.data=c.factoryScheduleEmpty();return s;};
const erp=()=>structuredClone(require('../examples/factory-erp.json'));
const at=(h,m=0)=>+new Date(2026,5,1,h,m);
test('ERP updates are atomic, versioned, duplicate-safe and keep process decisions local',()=>{
  const src=from(),file=erp();
  src.data=c.factoryBusinessImport(src,file);
  assert.equal(src.data.jobs[0].assigned,'');
  assert.equal(src.data.business.asOf,file.asOf);
  assert.equal(src.data.resources.find(x=>x.id==='CNC').capacity,2);
  const before=JSON.stringify(src);
  for(const packet of [file,{...file,asOf:src.now+61000},{...file,asOf:src.now,url:'http://localhost'},
      {...file,asOf:src.now,warehouse:file.warehouse.concat(file.warehouse)},
      {...file,asOf:src.now,orders:[{id:'PO-120',minutes:3}]},
      {...file,asOf:src.now,staff:[{kind:'material',id:'CNC',capacity:1}]},
      {...file,asOf:src.now,suppliers:[{...file.suppliers[0],pack:0}]},
      {...file,asOf:src.now,inbound:[{...file.inbound[0],receipts:[{at:1,qty:10}]}]}]){
    assert.throws(()=>c.factoryBusinessImport(src,packet));
    assert.equal(JSON.stringify(src),before);
  }
  const updated=c.factoryBusinessImport(src,{version:1,asOf:src.now,warehouse:file.warehouse,orders:[{id:'PO-120',due:src.now}]});
  assert.equal(updated.jobs[0].minutes,180);
  assert.equal(updated.jobs[0].due,src.now);
  assert.equal(updated.resources.find(x=>x.id==='S45C').receipts.length,0);
  assert.deepEqual(updated.business.tools,file.tools);
});
test('shift breaks, overnight boundaries and maintenance holds affect all solvers',()=>{
  const s=c.factoryBusinessDemo();
  const settings={...s.data.settings,end:720,shifts:[{start:780,end:1020},{start:1080,end:1260}]};
  c.factoryScheduleCheck({...s.data,settings});
  const slot=c.factoryScheduleCalendar(s.now,settings);
  assert.equal(slot(at(11,30),60).end,at(13,30));
  assert.equal(slot(at(16,30),60).end,at(18,30));
  assert.equal(slot(at(20,30),60).end,at(32,30));
  assert.throws(()=>c.factoryScheduleCheck({...s.data,settings:{...settings,shifts:[{start:690,end:900}]}}));
  const r=c.factoryBusinessReport(s);
  assert.equal(r.services[0].hit,'WO-401');
  assert.equal(r.services[0].balance,1);
  assert.equal(r.services[0].gap,at(9,30));
  s.data.business.service[0].until=at(10);
  assert.equal(c.factoryBusinessReport(s).plan[0].start,at(10));
});
test('actual tool minutes, quality and revenue are counted once and include only matched non-demo completions',()=>{
  const s=c.factoryBusinessDemo(),before=JSON.stringify(s);
  const r=c.factoryBusinessReport(s);
  assert.equal(JSON.stringify(s),before);
  const t=r.tools[0],customer=r.customers.find(g=>g.customer==='A-01');
  assert.deepEqual([t.observed,t.left,t.expired,t.unknown],[45,0,true,3]);
  assert.deepEqual([customer.qty,customer.bad,customer.profit],[40,2,3080]);
  const b=s.history.batches[0];
  s.history.batches.push({...b,id:'TEST',demo:true});
  s.data.business.tools[0].since=s.now;
  s.data.business.sales[0].received=null;b.baseline.price=null;
  const next=c.factoryBusinessReport(s);
  assert.equal(next.detail.length,2);
  assert.equal(next.tools[0].observed,0);
  assert.equal(next.detail.find(row=>row.id==='B-718').profit,null);
  assert.equal(next.customers.find(g=>g.customer==='A-01').priced,0);
});
test('lead times and costs compare against all other orders, without double-ordering inbound material',()=>{
  const s=c.factoryBusinessDemo(),r=c.factoryBusinessReport(s);
  const p=r.purchases.find(x=>x.id==='S45C');
  assert.deepEqual([p.used,p.short,p.net,p.count,p.expedite],[20,12,0,0,12]);
  const tool=r.purchases.find(p=>p.id==='D10');
  assert.equal(tool.count,2);assert.equal(tool.scenarios[0].cost,640);
  s.data.resources.find(x=>x.id==='S45C').receipts=[];
  const supply=s.data.business.suppliers[0];
  supply.pack=5;supply.minimum=11;supply.express=0;
  const q=c.factoryBusinessReport(s).purchases.find(x=>x.id==='S45C');
  assert.equal(q.count,15);assert.equal(q.scenarios.length,2);
  assert.equal(q.scenarios[0].fast,true);
  assert.ok(q.scenarios[0].total<q.scenarios[1].total);
  s.data.jobs[0].due=null;
  assert.equal(c.factoryBusinessReport(s).purchases.find(x=>x.id==='S45C').scenarios[0].total,null);
});
test('completed batches cannot be reissued by a snapshot',()=>{
  const s=c.factoryBusinessDemo();
  assert.throws(()=>c.factoryBusinessImport(s,{version:1,asOf:s.now,orders:[{id:'B-718',due:s.now}]}));
});
