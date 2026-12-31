'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const test=require('node:test'),assert=require('node:assert/strict');
const c=vm.createContext({});
vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui/factory-learning.js'),'utf8'),c);

function signature(change){
  const state={
    meta:{material:'6061-T6',drawing:'secret-part'},library:{id:'shop-1'},
    source:{machine_profile_name:'Mill 1',project_post:'linuxcnc',
      machine:{model:'xyz',limits:[1,2,3],bodies:[{id:'secret-chuck'}]}},
    blank:{kind:'box',width:100,height:50,thickness:10,allowance:1.5},order:{qty:100},
    cad:{sha256:'secret-cad'}
  };
  const group={no:'H1',side:'A',rule:{kind:'tap',entry:'A',nominal:6,pilot:5,pitch:1,threadDepth:8,hand:'right'},
    holes:Array.from({length:4},(_,i)=>({kind:'hole',dia:6,through:true,x:i*15,y:24}))};
  const route={
    setups:[{id:'A',groups:[group]},{id:'B',groups:[]}],
    result:{verified:true,project:{tools:[
      {id:'T1',cutter_type:'drill',diameter_mm:5,remaining_min:8,flute_mm:20},
      {id:'T2',cutter_type:'tap',diameter_mm:6},{id:'T3',cutter_type:'end_mill',diameter_mm:12}
    ]},programs:[
      {verified:true,id:'A',nc:'secret-nc',ops:[
        {method:'drill',group:'H1',tool:'T1',slot:1,cutter:'drill',diameter:5},
        {method:'tap',group:'H1',tool:'T2',slot:2,cutter:'tap',diameter:6}]},
      {verified:true,id:'B',ops:[{method:'face',tool:'T3',slot:3,group:'面銑',cutter:'end_mill',diameter:12}]}
    ]}
  };
  change?.(state,route,group);
  const before=structuredClone({state,route});
  const key=structuredClone(c.factorySampleSignature(state,route));
  assert.deepEqual({state,route},before);
  return key;
}
const sample=signature(),match=c.factorySamplesMatch;
test('Only compact process and equipment discriminators survive a JSON round trip',()=>{
  const serialized=JSON.stringify(sample);
  assert.doesNotMatch(serialized,/secret|bodies|machine_profile_name|programs/);
  assert.equal(match(sample,JSON.parse(serialized)),true);
  assert.deepEqual(signature((s,r,g)=>{
    s.source.machine={limits:[1,2,3],bodies:[{id:'secret-chuck'}],model:'xyz'};
    r.result.project.tools[0].remaining_min=2;
    s.meta.drawing='other';s.order.rate=1500;g.holes[0].x=10;
    r.result.programs[0].nc='other';
  }),sample);
  const anonymous=signature(s=>{s.library={};delete s.source.machine_profile_name;});
  assert.equal(match(anonymous,signature(s=>{
    s.library={};delete s.source.machine_profile_name;s.source.machine.limits[0]=9;
  })),false);
});
test('Similarity is symmetric. Each envelope dimension, quantity and count has a separate limit',()=>{
  const close=signature((s,r,g)=>{
    s.blank.width=120;s.blank.height=60;s.blank.thickness=12;s.order.qty=50;g.holes.push(g.holes[0]);
  });
  assert.equal(match(sample,close),true);
  assert.equal(match(close,sample),true);
  for(const change of [
    s=>s.blank.height=60.01,s=>s.blank.width=83,s=>s.blank.thickness=8,
    s=>s.order.qty=201,s=>s.order.qty=49,(s,r,g)=>g.holes.pop(),
    s=>s.blank.kind='casting',s=>s.blank.allowance=2,s=>s.meta.material='6061-T4',
    s=>s.source.machine_profile_name='Mill 2',s=>s.library.id='shop-2',s=>s.source.project_post='fanuc',
    s=>s.source.machine.bodies[0].id='replacement',
    (s,r)=>{r.setups.reverse();r.result.programs.reverse();},
    (s,r)=>{r.setups.pop();r.result.programs.pop();},
    (s,r)=>r.result.programs[0].ops.reverse(),(s,r)=>r.result.programs[0].ops[0].method='peck',
    (s,r)=>r.result.programs[0].ops[0].group='H2',(s,r)=>r.result.programs[0].ops[0].diameter=4.9,
    (s,r)=>r.result.project.tools[0].cutter_type='step_drill',(s,r)=>r.result.project.tools[0].flute_mm=30,
    (s,r,g)=>g.rule.hand='left',(s,r,g)=>g.rule.pitch=.8,(s,r,g)=>g.rule.kind='drill',
    (s,r,g)=>g.holes[0].through=false
  ]){
    const other=signature(change);
    assert.equal(match(sample,other),false,String(change));
    assert.equal(match(other,sample),false,String(change));
  }
});
test('No learning key for an incomplete or unverified route',()=>{
  for(const change of [
    s=>s.meta.material=' ',s=>delete s.source.machine,s=>s.blank.height=0,s=>s.order.qty=Infinity,
    (s,r)=>r.result.verified=false,(s,r)=>r.result.programs[0].verified=false,
    (s,r)=>r.result.project.tools.pop(),(s,r)=>r.result.project.tools=[null],
    (s,r)=>r.result.programs[0].ops=[],(s,r)=>r.result.programs.pop()
  ])assert.equal(signature(change),null);
  assert.equal(match(null,null),false);
  assert.equal(match({},{}),false);
  assert.equal(match(sample,{...sample,features:[NaN]}),false);
});

function batch(id,change){
  const at='2026-12-28T00:00:00Z';
  const row={
    id,job:'a'.repeat(64),at,demo:false,eligibility:true,review:{approved:true,name:'Lin',at},
    signature:structuredClone(sample),
    raw:{qty:100,good:100,minutes:110,setup_min:10,wear:100,material:500,machine:110,fixture:20,extra:10,total:740},
    baseline:{qty:120,good:100,minutes:160,setup_min:10,wear:180,material:600,machine:160,fixture:20,extra:10,total:970},
    actual:{qty:110,good:99,minutes:142,wear:154,wear_source:'tools',material:550,machine:142,fixture:20,extra:10,total:876}
  };
  change?.(row);
  return row;
}
const learn=(rows,demo=false)=>structuredClone(c.factoryLearning(sample,rows,demo));
const close=(a,b)=>assert.ok(Math.abs(a-b)<1e-9,a+' ≠ '+b);
test('Each approved batch has one vote. Fit raw variable minutes and observed wear, compare to frozen quote.',()=>{
  const rows=[batch('1'),batch('2',r=>r.actual.wear_source='import'),batch('3',r=>{
    r.actual.wear_source='entered';r.factors={time:.5,wear:.6,yield:1};r.actual.minutes=141;
  })];
  const tooFew=learn([rows[0],rows[1],rows[1]]);
  assert.deepEqual(tooFew.factors,{});
  assert.deepEqual(tooFew.reasons,{duplicate:1});
  const before=structuredClone(rows),result=learn(rows);
  assert.deepEqual(rows,before);
  assert.deepEqual(result.samples,['1','2','3']);
  assert.deepEqual(result.factors,{time:1.2,wear:1.4,yield:.9});
  assert.deepEqual(result.support,{time:3,wear:3,yield:3});
  close(result.errors.time,100*((142/110)/(160/120)-1));
  close(result.errors.wear,100*(1.4/1.5-1));
  close(result.errors.yield,100*(.9-100/120));
  close(result.errors.cost,100*((876/99)/(970/100)-1));
});
test('Estimated wear never trains the next quote, even in a mixed cohort',()=>{
  const rows=[batch('1'),batch('2'),batch('3',r=>r.actual.wear_source='estimated')];
  assert.deepEqual(learn(rows).factors,{time:1.2,yield:.9});
  assert.equal(learn(rows).support.wear,2);
  for(const row of rows)delete row.actual.wear_source;
  assert.equal(learn(rows).errors.wear,undefined);
  assert.equal(learn(rows).support.wear,0);
  for(const row of rows){row.raw.total-=row.raw.wear;row.raw.wear=0;row.actual.wear_source='entered';}
  assert.equal(learn(rows).support.wear,0);
});
test('Reject mismatched production evidence separately from demos, outliers and dissimilar jobs',()=>{
  const demos=['d1','d2','d3'].map(id=>batch(id,r=>r.demo=true));
  const rows=[...demos,batch('different',r=>r.signature.material='304'),batch('ok'),batch('ok'),
    batch('pending',r=>r.review.name=' '),batch('unchecked',r=>r.review.approved=false),
    batch('unverified',r=>r.eligibility=false),batch('missing',r=>delete r.actual.minutes),
    batch('bad amount',r=>r.actual.material=-1),batch('bad total',r=>r.actual.total++),
    batch('bad count',r=>r.actual.good=111),batch('infinite',r=>r.baseline.minutes=Infinity),
    batch('bad time',r=>r.actual.minutes=9),batch('bad yield',r=>r.actual.good=50),batch('long',r=>r.actual.minutes=300)];
  const result=learn(rows);
  assert.deepEqual(result.samples,['ok']);
  assert.equal(result.excluded,12);
  assert.deepEqual(result.reasons,{duplicate:1,unapproved:2,ineligible:1,incomplete:5,outlier:3});
  for(const key of Object.keys(result.reasons))assert.ok(c.factoryLearningReason(key));
  assert.deepEqual(learn(rows,true).samples,['d1','d2','d3']);
  assert.deepEqual(learn(null).samples,[]);
});
test('Robust spread rejects an unusual batch within absolute bounds before counting support',()=>{
  const rows=[batch('1'),batch('2'),batch('3',r=>r.actual.minutes=205)];
  assert.deepEqual(learn(rows).factors,{});
  const result=learn([...rows,batch('4')]);
  assert.equal(result.count,3);
  assert.deepEqual(result.samples,['1','2','4']);
  assert.deepEqual(result.reasons,{outlier:1});
  assert.deepEqual(result.factors,{time:1.2,wear:1.4,yield:.9});
});
test('Approval offers only stable batches, so replaying their IDs preserves the same factors',()=>{
  const rows=[.9,.9,1.3,1.9,.9,1.3].map((time,i)=>batch('B'+i,r=>{
    r.actual.minutes=r.raw.setup_min+time*r.actual.qty;
  }));
  // Removing 1.9 narrows the spread enough to reject 1.3 on the next pass.
  const sparse=learn(rows.slice(0,4));
  assert.equal(sparse.count,2);
  assert.deepEqual(sparse.factors,{});
  const fit=learn(rows);
  assert.deepEqual(fit.samples,['B0','B1','B4']);
  assert.deepEqual(fit.reasons,{outlier:3});
  assert.deepEqual(fit.factors,{time:.9,wear:1.4,yield:.9});
  const replay=learn(rows.filter(b=>fit.samples.includes(b.id)));
  assert.equal(replay.excluded,0);
  assert.deepEqual(replay.samples,fit.samples);
  assert.deepEqual(replay.factors,fit.factors);
});
