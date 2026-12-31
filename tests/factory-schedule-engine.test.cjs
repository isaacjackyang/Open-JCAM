'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const test=require('node:test'),assert=require('node:assert/strict');
const c=vm.createContext({});
vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui/factory-schedule-engine.js'),'utf8'),c);

const at=(day,hour,minute=0)=>new Date(2027,0,day,hour,minute).getTime();
const machine=(id,fields={})=>({id,name:id,rate:60,efficiency:1,available:0,blocked:'',...fields});
const job=(id,fields={})=>({id,label:id,eligible:['A'],minutes:60,qty:10,setup:0,
  cost:100,revenue:1000,due:null,ready:0,rush:false,...fields});
const always={start:0,end:1440,week:7};
function run(fields){
  const input={now:at(4,8),settings:{},machines:[machine('A')],jobs:[],...fields};
  const before=structuredClone(input);
  const result=structuredClone(c.factoryScheduleRun(input));
  assert.deepEqual(input,before);
  return result;
}

test('Exact shift boundaries, weekends and delivery wait do not reserve idle machine time',()=>{
  const friday=at(8,16,30);
  const {base,plan,options,impact}=run({now:friday,settings:{buffer:60},
    jobs:[job('a',{minutes:30}),job('b',{ready:at(9,7)}),job('c')]});
  assert.deepEqual(base,plan);assert.deepEqual(options,[]);assert.deepEqual(impact,[]);
  assert.deepEqual(base.map(r=>[r.start,r.end,r.delivery]),[
    [friday,at(8,17),at(8,18)],[at(11,8),at(11,9),at(11,10)],[at(11,9),at(11,10),at(11,11)]
  ]);
  const saturday=run({now:friday,settings:{week:6},jobs:[job('a',{minutes:90})]});
  assert.equal(saturday.base[0].end,at(9,9));
  const midnight=run({now:at(9,23,50),settings:{...always,week:6},jobs:[job('a',{minutes:20})]});
  assert.equal(midnight.base[0].end,at(11,0,10));
});
test('Local shifts use elapsed working time through both daylight-saving changes',t=>{
  const old=process.env.TZ;
  try{
    process.env.TZ='America/New_York';
    const spring=new Date(2027,2,14),fall=new Date(2027,10,7);
    if(spring.getTimezoneOffset()===fall.getTimezoneOffset())return t.skip('No time zone database');
    const schedule=(date,minutes)=>run({now:+date,settings:{start:0,end:240,week:7},
      jobs:[job('a',{minutes})]}).base[0].end;
    assert.equal(schedule(spring,240),+new Date(2027,2,15,1));
    assert.equal(schedule(fall,300),+new Date(2027,10,7,4));
  }finally{
    if(old===undefined)delete process.env.TZ;else process.env.TZ=old;
  }
});
test('Setup, observed overall occupancy, quantity and non-machine costs are each counted once',()=>{
  const machines=[machine('A',{rate:120,efficiency:.5})];
  const candidate=job('lot',{minutes:100,setup:20,qty:500,factors:{A:{time:1.5,cost:1.2,count:7}}});
  const option=()=>run({machines,candidate}).options[0];
  const row=option();
  assert.equal(row.minutes,280);
  assert.equal(row.end,at(4,12,40));
  assert.equal(row.cost,680);assert.equal(row.profit,320);
  assert.equal(row.delta,320);assert.equal(row.fee,0);assert.equal(row.late,null);
  candidate.factors.A.inclusive=true;
  assert.equal(option().minutes,200);
  candidate.factors.A.time=2.5;
  assert.equal(option().minutes,220);
});
test('Unplaceable in-process work never leaves space for a short rush or an ordinary order',()=>{
  const machines=[machine('A',{wip:'running',efficiency:.01}),machine('B')];
  const jobs=[job('running',{rush:true,minutes:525600}),job('ordinary',{minutes:1})];
  const candidate=job('rush',{rush:true,minutes:1,eligible:['A','B']});
  const {base,options}=run({jobs,machines,candidate});
  assert.equal(base[0].reason,'capacity');
  assert.equal(base[1].reason,'unavailable');
  assert.equal(options[0].machine,'B');
  assert.equal(options[1].reason,'unavailable');
  assert.equal(run({jobs:[],machines,candidate}).options[1].reason,'unavailable');
});
test('A confirmed rush assignment stays first despite a later release, cheaper machine and earlier deadlines',()=>{
  const machines=[machine('A',{available:at(4,8,45)}),machine('B',{rate:10})];
  const jobs=[job('ordinary'),job('active',{rush:true,ready:at(4,9),assigned:'A',eligible:['B','A']}),
    job('urgent',{rush:true,due:at(4,8,20)})];
  const {base,plan}=run({machines,jobs,candidate:job('insert',{rush:true,due:at(4,8)})});
  assert.deepEqual(base.map(r=>r.id),['active','urgent','ordinary']);
  assert.deepEqual(plan.map(r=>[r.id,r.machine,r.start]),[
    ['active','A',at(4,9)],['urgent','A',at(4,10)],['insert','A',at(4,11)],['ordinary','A',at(4,12)]
  ]);
  assert.deepEqual(plan.slice(0,2),base.slice(0,2));
  const tail=run({machines,jobs,candidate:job('tail',{due:at(4,9)})});
  assert.deepEqual(tail.plan.slice(0,3),tail.base);
  assert.equal(tail.plan[3].start,at(4,12));assert.deepEqual(tail.impact,[]);
});
test('Insertion computes incremental penalties, stops at slack and never moves an order to another machine',()=>{
  const jobs=[job('a',{eligible:['A','B'],assigned:'A',due:at(4,9),penalty:400,cost:null}),
    job('b',{minutes:30,due:at(4,8),revenue:null}),job('c',{ready:at(4,11)}),job('parallel',{eligible:['B']})];
  const result=run({machines:[machine('A'),machine('B')],jobs,settings:{penalty:20},candidate:job('rush',{rush:true})});
  const {options:[o],base,plan,impact}=result;
  assert.deepEqual([o.affected,o.newLate,o.loss,o.delta],[2,1,400,440]);
  assert.deepEqual(impact.map(r=>[r.id,r.delay,r.loss]),[['a',60,400],['b',60,0]]);
  assert.deepEqual(impact[0].before,base[0]);assert.deepEqual(impact[0].after,plan[1]);
  assert.equal(impact[0].after.machine,'A');
  assert.equal(impact[1].after.fee,20);
  assert.deepEqual(plan.slice(3),base.slice(2));
});
test('Elapsed lateness includes off-shift time and only charges additional days for an already late order',()=>{
  const {impact,options}=run({now:at(8,16),settings:{penalty:100},jobs:[job('a',{due:at(8,16)})],
    candidate:job('new',{rush:true,penalty:0,due:at(8,8),revenue:200})});
  assert.equal(impact[0].delay,64*60);
  assert.equal(impact[0].before.fee,100);assert.equal(impact[0].after.fee,300);
  assert.equal(options[0].newLate,0);assert.equal(options[0].loss,200);
  assert.equal(options[0].fee,0);assert.equal(options[0].delta,-160);
  const exact=run({settings:{...always,penalty:50},jobs:[
    job('first',{due:at(3,9)}),job('second',{due:at(3,10)-1})]});
  assert.deepEqual(exact.base.map(r=>r.fee),[50,100]);
});
test('On-time delivery and existing commitments precede profit, then compare net cost and finish',()=>{
  const machines=[machine('A',{rate:5}),machine('B',{rate:80})];
  const candidate=job('new',{rush:true,eligible:['A','B'],due:at(4,10)});
  const jobs=[job('a',{due:at(4,9)})];
  const best=()=>run({machines,candidate,jobs}).options[0];
  assert.equal(best().machine,'B');
  jobs[0].due=at(4,8); // Both scenarios miss this deadline, no extra fee.
  assert.equal(best().machine,'A');
  machines[0].available=at(4,10);
  assert.equal(best().machine,'B');
  machines[0].available=at(4,9);machines[0].rate=80;
  assert.equal(best().machine,'B');
});
test('Equal delivery feasibility compares the factory-wide penalty difference',()=>{
  const machines=[machine('A',{rate:10}),machine('B',{rate:90})];
  const candidate=job('new',{rush:true,eligible:['A','B']});
  const jobs=[job('overdue',{due:at(3,9),penalty:500})];
  const {options,impact,base,plan}=run({machines,candidate,jobs});
  assert.deepEqual(options.map(o=>[o.machine,o.newLate,o.profit,o.loss,o.delta]),[
    ['B',0,810,0,810],['A',0,890,500,390]
  ]);
  assert.deepEqual(impact,[]);
  assert.deepEqual(plan[1],base[0]);
});
test('Missing costs, hourly rates and selling prices remain unknown; genuine zero is valid',()=>{
  for(const [rate,cost,revenue,expected] of [[null,50,500,null],[10,null,500,null],[10,50,null,60],[0,0,0,0]]){
    const {options:[o]}=run({machines:[machine('A',{rate})],candidate:job('x',{cost,revenue})});
    assert.equal(o.reason,'');assert.equal(o.cost,expected);
    assert.equal(o.profit,expected===0?0:null);assert.equal(o.delta,o.profit);
  }
  const {options}=run({machines:[machine('A',{rate:null,available:at(4,12)}),machine('B')],
    candidate:job('x',{eligible:['A','B']})});
  assert.equal(options[0].machine,'B');
});
test('Every eligible machine is reported and existing assignments cannot silently bypass a block',()=>{
  const machines=[machine('A',{blocked:'offline'}),machine('B'),machine('C',{efficiency:0})];
  const jobs=[job('a',{eligible:['A','B'],assigned:'A'}),job('b',{eligible:['B'],assigned:'A'})];
  const {base,plan,options}=run({machines,jobs,candidate:job('x',{eligible:['A','C','missing','A']})});
  assert.equal(base[0].reason,'unavailable');assert.equal(base[0].machine,null);
  assert.equal(base[1].machine,'B');
  assert.deepEqual(options.map(r=>[r.machine,r.reason]),[['A','unavailable'],['C','capacity'],['missing','unavailable']]);
  assert.ok(options.every(r=>r.start===null&&r.delta===null&&r.loss===null));
  assert.equal(plan[2].machine,null);assert.equal(plan[2].late,null);
});
test('Invalid inputs and a rush trial that would evict an existing order fail closed',()=>{
  for(const fields of [{qty:0},{minutes:Infinity},{minutes:525601},{setup:60},{due:NaN},{cost:-1},
    {factors:{A:{time:0}}},{revenue:1e13}]){
    const {plan}=run({candidate:job('x',fields)});
    assert.equal(plan[0].reason,'invalid');
    assert.equal(plan[0].start,null);
  }
  assert.equal(run({settings:{start:500,end:500},jobs:[job('a')]}).base[0].reason,'invalid');
  const lastHour=+new Date(2037,0,4,7);
  const result=run({machines:[machine('A',{available:lastHour})],settings:always,jobs:[job('a')],
    candidate:job('rush',{rush:true,minutes:1})});
  assert.equal(result.base[0].end,+new Date(2037,0,4,8));
  assert.equal(result.options[0].reason,'capacity');assert.deepEqual(result.plan[1],result.base[0]);
});
test('Full fleet remains deterministic and non-overlapping with 256 batches and 32 alternatives',()=>{
  const machines=Array.from({length:32},(_,i)=>machine('M'+i));
  const eligible=machines.map(m=>m.id);
  const jobs=Array.from({length:256},(_,i)=>job('job-'+i,{eligible,minutes:600+i,setup:7,rush:i<32}));
  const input={machines,jobs,candidate:job('new',{eligible,rush:true})};
  const result=run(input);
  assert.deepEqual(result,run(input));
  assert.equal(result.options.length,32);assert.equal(result.plan.length,257);
  const previous=new Map();
  for(const r of result.plan){
    assert.equal(r.reason,'');assert.ok(r.end>r.start);
    assert.ok(r.start>=(previous.get(r.machine)??at(4,8)));
    previous.set(r.machine,r.end);
  }
  assert.equal(previous.size,32);
});

function alternative(jobs,fields={}){
  const data={now:at(4,8),settings:{penalty:500},machines:[machine('A')],jobs,...fields};
  const input={...data,base:run(data).base},snapshot=structuredClone(input);
  const proposal=structuredClone(c.factoryScheduleAlternative(input));
  assert.deepEqual(input,snapshot);
  if(proposal){
    // A confirmed order with these machine assignments must reproduce the preview.
    const original=new Map(input.base.map(r=>[r.id,r]));
    const sequence=proposal.plan.map(r=>{
      assert.equal(r.machine,original.get(r.id).machine);
      if(original.get(r.id).late===0)assert.equal(r.late,0);
      return {...jobs.find(j=>j.id===r.id),assigned:r.machine};
    });
    assert.deepEqual(run({...data,jobs:sequence}).base,proposal.plan);
    assert.ok(proposal.feeSaved>=0);
  }
  return proposal;
}
test('Due-date comparison preserves the rush prefix, assigned machines and original rows in its change list',()=>{
  const jobs=[job('long',{minutes:120,due:at(4,14),assigned:'A',eligible:['B','A']}),
    job('wip',{rush:true,minutes:30,assigned:'A'}),job('parallel',{eligible:['B']}),
    job('rush',{rush:true,minutes:30}),job('short',{due:at(4,10),cost:null})];
  const p=alternative(jobs,{machines:[machine('A'),machine('B',{rate:5})]});
  assert.deepEqual(p.plan.map(r=>r.id),['wip','rush','short','parallel','long']);
  assert.deepEqual([p.lateBefore,p.lateAfter,p.feeSaved,p.minutesSaved],[1,0,500,120]);
  assert.deepEqual(p.changes.map(x=>[x.id,x.before.delivery,x.after.delivery]),[
    ['short',at(4,12),at(4,10)],['long',at(4,11),at(4,12)]
  ]);
  assert.equal(p.changes[0].after.profit,null);
});
test('Separate queues can combine material-ready and earliest-due rules without changing machines',()=>{
  const p=alternative([
    job('A1',{ready:at(4,11),due:at(4,12)}),
    job('B1',{eligible:['B'],minutes:120,due:at(4,14)}),
    job('A2',{due:at(4,12,30)}),
    job('B2',{eligible:['B'],ready:at(4,8,30),due:at(4,9,30)})
  ],{machines:[machine('A'),machine('B')]});
  assert.deepEqual(p.plan.map(r=>r.id),['A2','B2','A1','B1']);
  assert.deepEqual([p.lateBefore,p.lateAfter,p.feeSaved,p.minutesSaved],[2,0,1000,120]);
});
test('The first automatic machine choice remains pinned even without a saved assignment',()=>{
  const jobs=[job('flexible',{eligible:['A','B'],minutes:120,due:at(4,14)}),job('urgent',{due:at(4,9)})];
  const p=alternative(jobs,{machines:[machine('A'),machine('B')]});
  assert.deepEqual(p.plan.map(r=>[r.id,r.machine]),[['urgent','A'],['flexible','A']]);
});
test('No suggestion for an incomplete queue, a new missed deadline, a higher penalty or an unchanged outcome',()=>{
  const late=job('late',{due:at(4,9)});
  assert.equal(alternative([]),null);
  assert.equal(alternative([job('first'),job('second')]),null);
  assert.equal(alternative([job('fixed',{rush:true}),late]),null);
  assert.equal(alternative([job('a'),late,job('blocked',{eligible:['missing']})]),null);
  assert.equal(alternative([job('protected',{minutes:120,due:at(4,10),penalty:0}),late]),null);
  assert.equal(alternative([
    job('expensive',{due:at(3,9),penalty:1000}),job('short',{minutes:30,due:at(4,8,30),penalty:100})
  ]),null);
});
test('Fewer late batches take precedence, then lower penalties, then shorter total lateness',()=>{
  const count=alternative([
    job('long',{minutes:180,due:at(3,10),penalty:100}),
    job('expensive',{minutes:90,due:at(3,9,30),penalty:900}),
    job('recoverable',{minutes:60,due:at(4,9),penalty:20})
  ]);
  assert.deepEqual([count.lateBefore,count.lateAfter,count.feeSaved],[3,2,20]);
  assert.equal(count.plan[0].id,'recoverable');
  const fees=alternative([
    job('short',{minutes:30,due:at(4,7),penalty:10}),job('long',{minutes:120,due:at(3,10),penalty:500})
  ]);
  assert.deepEqual([fees.lateBefore,fees.lateAfter,fees.feeSaved,fees.minutesSaved],[2,2,500,-90]);
  const delay=alternative([job('long',{minutes:120,due:at(4,8)}),job('short',{minutes:30,due:at(4,8,10)})]);
  assert.deepEqual([delay.lateBefore,delay.lateAfter,delay.feeSaved,delay.minutesSaved],[2,2,0,90]);
});
test('Large queues can improve without migrating any of the 256 scheduled batches',()=>{
  const machines=Array.from({length:32},(_,i)=>machine('C'+i));
  const jobs=Array.from({length:256},(_,i)=>job('batch-'+i,{eligible:[machines[i%32].id],
    due:at(4,16-Math.floor(i/32))}));
  const p=alternative(jobs,{machines});
  assert.deepEqual([p.lateBefore,p.lateAfter,p.feeSaved],[128,0,64000]);
  assert.equal(p.changes.length,256);
});
