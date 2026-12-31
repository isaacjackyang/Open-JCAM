'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const c=vm.createContext({structuredClone});
for(const file of ['factory-schedule-engine','factory-capacity','factory-resource-plan','factory-alternatives'])
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui',file+'.js'),'utf8'),c);
const at=(hour,min=0,day=1)=>new Date(2026,5,day,hour,min).getTime();
const job={id:'WO',minutes:120,setup:20,qty:5,eligible:['A','B'],assigned:'',ready:0,
  cost:100,revenue:500,penalty:80,due:at(19),source:'manual',rush:false};
const settings={start:480,end:1020,week:5,penalty:0,buffer:0};
const machines=[{id:'A',rate:60,efficiency:1},{id:'B',rate:120,efficiency:1},{id:'C',rate:1,efficiency:1}];
const sale={id:'WO',externalCost:210,externalHours:1.5};
function report(changes={},options={}){
  const input={now:at(16),settings,machines,jobs:[job],...changes};
  return {input,plan:c.factoryScheduleRun(input).base,model:{},config:{sales:[sale]},...options};
}
const compare=(r,price=30)=>c.factoryBusinessCompare(r,'WO',price);
const find=(a,k)=>a.find(r=>r.kind===k);
test('All five alternatives include setup and correct plant profit, without mutating the schedule',()=>{
  const r=report(),snapshot=JSON.stringify(r),rows=compare(r);
  assert.equal(rows.length,5);
  assert.equal(rows[0].kind,'external');
  const base=find(rows,'base');
  assert.equal(base.machine,'A');assert.equal(base.delivery,at(9,0,2));
  assert.equal(base.cost,220);assert.equal(base.fee,80);assert.equal(base.profit,200);
  const overtime=find(rows,'overtime');
  assert.equal(overtime.delivery,at(18));assert.equal(overtime.extraMinutes,60);
  assert.equal(overtime.cost,250);assert.equal(overtime.profit,250);
  const split=find(rows,'split');
  assert.equal(split.machine,'A + B');assert.equal(split.cost,100+80+2*60);
  assert.equal(split.delivery,at(8,20,2));assert.equal(split.fee,80);
  assert.equal(find(rows,'route').machine,'B');
  const external=find(rows,'external');
  assert.equal(external.cost,210);assert.equal(external.profit,290);assert.equal(external.delivery,at(17,30));
  assert.equal(JSON.stringify(r),snapshot);
  assert.equal(c.factoryBusinessCompare(r,'unknown').length,0);
});
test('No alternative for a protected order and no movement of a protected neighbor',()=>{
  for(const props of [{assigned:'A'},{locked:true},{source:'dispatch'},{rush:true}]){
    const result=compare(report({jobs:[{...job,...props}]}));
    assert.equal(result.length,1);assert.equal(result[0].kind,'base');
  }
  for(const key of ['inProgress','registered','conflicts']){
    const result=compare(report({},{model:{[key]:new Set(['WO'])}}));
    assert.equal(result.length,1);
  }
  const locked={...job,id:'fixed',assigned:'A'};
  assert.equal(compare(report({jobs:[job,locked]})).length,1);
});
test('OT charges only the final added shift, excluding weekends, breaks and buffer',()=>{
  const calendar={...settings,end:720,shifts:[{start:840,end:1020}],buffer:15};
  const rows=compare(report({settings:calendar,now:at(11,0,5),jobs:[{...job,minutes:450,eligible:['A']}]}));
  const ot=find(rows,'overtime');
  assert.equal(ot.delivery,at(9,45,8));assert.equal(ot.extraMinutes,120);
  assert.equal(ot.cost,610);assert.equal(calendar.shifts[0].end,1020);
  const ext=find(rows,'external');
  assert.equal(ext.delivery,at(12,45,5));
  assert.equal(find(compare(report({settings:{...settings,end:1440}})),'overtime'),undefined);
});
test('Missing due or amounts remain unknown, never free, and blocked machines are not alternatives',()=>{
  const rows=compare(report({jobs:[{...job,due:null}]},{config:{sales:[{...sale,externalCost:null}]}}));
  assert.ok(rows.every(r=>r.fee===null&&r.profit===null&&r.late===null));
  assert.equal(find(rows,'external').cost,null);
  const missing=compare(report({jobs:[{...job,cost:null}]},{config:{sales:[{...sale,externalHours:null}]}}));
  assert.equal(find(missing,'external'),undefined);assert.ok(missing.every(r=>r.profit===null&&r.cost===null));
  const blocked=compare(report({machines:[machines[0],{...machines[1],blocked:'alarm'}]}));
  assert.equal(find(blocked,'split'),undefined);assert.equal(find(blocked,'route'),undefined);
});
test('Splitting preserves total material, uses distinct workholding and a single commercial penalty',()=>{
  const stock={kind:'material',id:'AL',capacity:7,receipts:[]};
  const vise={kind:'fixture',id:'V',capacity:1,receipts:[]};
  const needs=[{kind:'material',id:'AL',qty:7,minutes:0},{kind:'fixture',id:'V',qty:1,minutes:0}];
  const input={resources:[stock,vise],jobs:[{...job,needs}]};
  const shared=find(compare(report(input)),'split');
  assert.equal(shared.blocked,0);assert.equal(shared.delivery,at(9,20,2));assert.equal(shared.fee,80);
  const parallel=find(compare(report({...input,resources:[stock,{...vise,capacity:2}]})),'split');
  assert.equal(parallel.delivery,at(8,20,2));assert.equal(parallel.cost,shared.cost);
  const shortage=compare(report({...input,resources:[{...stock,capacity:6},vise]}));
  assert.equal(shortage[0].kind,'external');assert.equal(find(shortage,'base').blocked,1);
  assert.equal(find(shortage,'base').profit,null);assert.equal(find(shortage,'base').delivery,null);
});
test('Plant totals account for another order, and an alternate machine cannot hide a newly late order',()=>{
  const other={...job,id:'SECOND',minutes:50,eligible:['B'],cost:10,revenue:210,due:at(17)};
  const rows=compare(report({jobs:[job,other]}));
  const ext=find(rows,'external'),route=find(rows,'route');
  assert.equal(ext.cost,210+10+100);assert.equal(ext.profit,500+210-ext.cost);
  assert.equal(route.delayed,1);assert.equal(route.fee,160);
  assert.equal(rows[0].delayed,0);
});
test('The business demo can compare each option against the resource-constrained plant plan',()=>{
  for(const file of ['factory-schedule-io','factory-schedule-model','factory-resource-model','factory-business'])
    vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui',file+'.js'),'utf8'),c);
  const source=c.factoryBusinessDemo(),r=c.factoryBusinessReport(source);
  const list=c.factoryBusinessCompare(r,source.data.jobs.at(-1).id,300);
  assert.deepEqual([...new Set(list.map(r=>r.kind))].sort(),['base','external','overtime','route','split']);
  assert.equal(find(list,'base').cost,r.plan.reduce((sum,x)=>sum+x.cost,0));
  assert.ok(list.every(x=>!x.blocked&&Number.isFinite(x.profit)));
});
