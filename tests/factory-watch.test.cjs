'use strict';
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),test=require('node:test'),assert=require('node:assert/strict');
function desk(){
  const records=new Map(),c=vm.createContext({structuredClone,TextEncoder,crypto:require('node:crypto').webcrypto,
    localStorage:{getItem:k=>records.get(k),setItem:(k,v)=>records.set(k,v)},factoryRapidProfile:r=>{if(r.mode!=='unknown')throw Error();},
    factoryProveInspection:()=>({step:{side:'A',kind:'fixture',id:'A-FIX'}})});
  for(const name of ['factory-prove','factory-watch'])
    vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui/'+name+'.js'),'utf8'),c);
  const packet=structuredClone(require('../examples/factory-watch.json'));
  const {programs,captured_at,...profile}=packet.actual;
  const plan='a'.repeat(64),hardware='c'.repeat(64),result={verified:true,programs:[{...programs[0],ops:[{id:'OP-01',tool:'T1'}]}]};
  const s={plans:[{result}],choice:0,order:{qty:10},blank:{kind:'box',width:100,height:64,thickness:12,allowance:1.5,
    support:{length:100,width:5,height:37}},report:{snapshot_sha256:plan}};
  Object.assign(profile,{hardware,equipment:'TEST'});
  const ctx={demo:false,hardware,profile,base:profile,plan,lot:'',data:{},watch:{events:[]},store:{logs:[]},check:{matched:true,binding:'e'.repeat(64)}};
  const config=c.factoryWatchTemplate(s,ctx);
  Object.assign(config.policy,{revision:'approved-1',expires_at:Date.now()+100000});
  Object.assign(config.policy.sides[0],{mark_mm:[11,23,0],tolerance_mm:.1,max_angle_deg:.1,max_gap_mm:.1});
  Object.assign(config.policy.tools[0],{h:1,d:0,max_load_pct:45,max_delta_mm:.15});
  return {c,ctx,s,config,packet,records};
}
test('limits template fills only plan geometry; approval thresholds never derive from telemetry',()=>{
  const {c,ctx,s,config}=desk();
  const template=c.factoryWatchTemplate(s,ctx);
  assert.equal(template.policy.sides[0].stock_mm.join(','),'103,67,15');
  assert.equal(template.policy.tools[0].max_load_pct,null);
  assert.throws(()=>c.factoryWatchPolicy(template,s,ctx));
  assert.equal(c.factoryWatchPolicy(config,s,ctx).policy.sides[0].supports_mm[1][2],37);
  for(const alter of [x=>x.policy.fixture='other',x=>x.policy.revision='',x=>x.policy.expires_at=2,
      x=>x.policy.tools[0].max_load_pct=-1,x=>x.policy.sides[0].mark_mm.pop(),x=>x.policy.sides[0].id='B',
      x=>x.policy.tools[0].h=2.3,x=>x.rapid.mode='bad',x=>x.authorize=true]){
    const q=structuredClone(config);alter(q);assert.throws(()=>c.factoryWatchPolicy(q,s,ctx));
  }
  assert.throws(()=>c.factoryWatchScenario(s,ctx,'clear'));
});
test('V2 requires matched batch and independent observation. P7 and rejected reads cannot retain a V2 claim',()=>{
  const {c,ctx,s,packet}=desk();
  assert.equal(c.factoryProveReadSnapshot(packet,s,ctx),packet.actual);
  assert.equal(ctx.watch.pending,packet.observation);
  assert.throws(()=>c.factoryProveReadSnapshot({...packet,lot:'changed'},s,ctx));
  assert.equal(ctx.watch.pending,null);
  c.factoryProveReadSnapshot(packet,s,ctx);
  const old={...packet,version:1};delete old.observation;
  c.factoryProveReadSnapshot(old,s,ctx);assert.equal(ctx.watch.pending,null);
  for(const q of [{...packet,allowed:true},{...packet,observation:null},{...old,version:2}])
    assert.throws(()=>c.factoryProveReadSnapshot(q,s,ctx));
});
test('completion uses measured finished dimensions and must cover the final face',()=>{
  const {c,ctx,s,packet,config}=desk();
  const policy=config.policy;
  assert.equal(c.factoryWatchPhasePolicy(policy,'complete').sides[0].stock_mm.join(','),'100,64,12');
  assert.equal(c.factoryWatchPhasePolicy(policy,'ready').sides[0].stock_mm.join(','),'103,67,15');
  ctx.expected={programs:[{id:'A'},{id:'B'}]};
  ctx.actual=ctx.watch.sample=packet.actual;
  const r=ctx.watch.report={status:'review',allowed:false,virtual_only:true,binding:ctx.check.binding,
    cursor:{at:Date.now()},expires_at:Date.now()+30000,side:'A',mode:'complete'};
  assert.equal(c.factoryWatchFinished(ctx),false);
  r.side='B';r.mode='ready';assert.equal(c.factoryWatchFinished(ctx),false);
  r.mode='complete';assert.equal(c.factoryWatchFinished(ctx),true);
});
test('a simultaneous NC mismatch never masks a broken tool',async()=>{
  const {c,ctx,s,packet,config}=desk();
  ctx.watch.config=config;ctx.check.matched=false;
  ctx.actual=c.factoryProveReadSnapshot(packet,s,ctx);
  c.desktopCall=async()=>({status:'blocked',issues:[{code:'base'},{code:'breakage'}],
    cursor:{at:Date.now(),sequence:1},allowed:false,virtual_only:true,binding:ctx.check.binding});
  await c.factoryWatchCompare(s,ctx);assert.equal(ctx.watch.hold,true,ctx.watch.error);
});
test('loss of sequence and a broken tool latch across fresh observations; old captures do not replace the last cursor',()=>{
  const {c}=desk();
  const r=(n,code)=>({issues:code?[{code}]:[],cursor:{sequence:n}});
  const previous=c.factoryWatchNext(null,r(90));
  assert.equal(previous.hold,false);
  const stale=c.factoryWatchNext(previous,r(82,'continuity'));
  assert.equal(stale.cursor.sequence,90);
  assert.equal(stale.hold,true);
  assert.equal(c.factoryWatchNext(stale,r(93)).hold,true);
  assert.equal(c.factoryWatchNext(previous,r(92,'breakage')).hold,true);
  assert.equal(c.factoryWatchNext(previous,r(81,'freshness')).cursor.sequence,90);
});
test('V2 comparison binds active sample, revisions, job and time; does not cache NC',async()=>{
  const {c,ctx,s,packet,config,records}=desk(),now=Date.now();
  ctx.watch.config=config;ctx.actual=c.factoryProveReadSnapshot(packet,s,ctx);
  let count=0;
  c.desktopCall=async(cmd,input)=>{
    assert.equal(cmd,'factory-watch');assert.equal(input.proof.lot,packet.lot);
    assert.equal(input.side,'A');assert.equal(input.policy.plan,ctx.plan);
    assert.equal(input.previous?.sequence,count?count:undefined);
    return {status:'review',issues:[],cursor:{at:now,sequence:++count,session:'train',resets:0},allowed:false,
      binding:ctx.check.binding,expires_at:now+15000,virtual_only:true};
  };
  await c.factoryWatchCompare(s,ctx);
  assert.equal(c.factoryWatchFresh(ctx),true,ctx.watch.error);
  assert.equal([...records.values()].some(v=>v.includes('NO MACHINING')),false);
  ctx.actual=structuredClone(ctx.actual);assert.equal(c.factoryWatchFresh(ctx),false);
  await c.factoryWatchCompare(s,ctx);
  assert.equal(count,2);assert.equal(ctx.watch.events.length,2);
  ctx.watch.report.expires_at=now-1;
  assert.equal(c.factoryWatchFresh(ctx),false);
  assert.ok(c.factoryWatchIssues(ctx).length>0);
});
