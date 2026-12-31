'use strict';
const vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const test=require('node:test'),assert=require('node:assert/strict');
function load(extra={}){
  const c=vm.createContext({structuredClone,Blob,...extra});
  for(const name of ['factory-guard','factory-learning','factory-improve'])
    vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui',name+'.js'),'utf8'),c);
  return c;
}
const c=load();
const common={environment:'shop',lot:'LOT-01',machine:'MC-08',date:'2026-09-20',material:'6061-T6',drawing:'D,"012"',revision:'A'};
const read={...common,type:'measure',hardware:'a'.repeat(64),program:'b'.repeat(64),controller:'C',firmware:'1',
  station_post:'iso@5',fixture:'F4',point:'A-D1',gauge:'G5',low_mm:9.95,high_mm:10.05,piece:1,value_mm:10};
const part={...common,type:'part',machine_key:'a'.repeat(16),process:'b'.repeat(16),stock:'box',post:'iso',
  width:120,height:65,thickness:10,qty:60,features:'2/4',setups:'AB',good:58,minutes:120,cost:2900};
test('Mixed CSV and JSON round trips preserve quoted drawing IDs and idempotent imports',()=>{
  const csv=c.factoryImproveCSV([read,part]);
  const rows=c.factoryImproveRead('\ufeff'+csv,false,false);
  assert.deepEqual(structuredClone(rows),[read,part]);
  assert.equal(c.factoryImproveMerge(rows,c.factoryImproveRead(JSON.stringify(rows),true,false),false).length,2);
  assert.throws(()=>c.factoryImproveRead(csv,false,true));
  for(const invalid of [{machine:'=HYPERLINK()'},{date:'2025-02-29'},{piece:0},{high_mm:read.low_mm},
    {value_mm:null},{value_mm:Infinity},{value_mm:''},{gauge:'abc\n0'},{evil:1}]){
    assert.throws(()=>c.factoryImproveMerge([],[{...read,...invalid}],false));
  }
  for(const invalid of [{good:61},{minutes:0},{cost:NaN},{features:'2/0'},{width:0},{stock:'fake'},{setups:'ABC'}])
    assert.throws(()=>c.factoryImproveMerge([],[{...part,...invalid}],false));
  for(const broken of [csv.replace('type','t'),csv+',',csv.replace('"LOT-01"','"LOT-01'),csv.replace(',9.95,',',  ,')])
    assert.throws(()=>c.factoryImproveRead(broken,false,false));
});
test('Measurement template carries available context, never fabricates readings or copies go/no-go gauges',()=>{
  const csv=c.factoryImproveTemplate({meta:common},{lot:'LOT-03',plan:read.program,profile:{}},
    [{kind:'thread',id:'A-T1'},{kind:'depth',id:'A-Z1',source:'plan',min:5,max:6}]);
  assert.match(csv,/A-Z1/);assert.match(csv,/LOT-03/);assert.doesNotMatch(csv,/A-T1/);
  assert.throws(()=>c.factoryImproveRead(csv,false,false));
  assert.throws(()=>c.factoryImproveTemplate({meta:common},{lot:' =1+1'},[{id:'D1'}]));
});
test('Local ledger rejects partial conflicts, stale edits and corrupted storage. Demo is isolated',()=>{
  let data=null;
  const store={getItem:()=>data,setItem:(k,v)=>{assert.equal(k,'open-jcam.factory.improve.v1');data=v;}};
  const first=c.factoryImproveLedger({},store),other=c.factoryImproveLedger({},store);
  assert.equal(first.save([read]),1);
  assert.throws(()=>other.save([part]));
  const old=data,ledger=c.factoryImproveLedger({},store);
  assert.throws(()=>ledger.save([part,{...read,value_mm:11}]));
  assert.equal(data,old);
  const ctx={demo:true};
  assert.equal(c.factoryImproveLedger(ctx,store).save([{...part,environment:'demo'}]),1);
  assert.equal(c.factoryImproveLedger(ctx,store).rows.length,1);
  assert.equal(data,old);
  data='not JSON';
  assert.throws(()=>c.factoryImproveLedger({},store));
  assert.equal(data,'not JSON');
});
test('Overall performance uses sample deviation, keeps failures and isolates tool, firmware, gauge and tolerance scopes',()=>{
  const rows=Array.from({length:30},(_,i)=>({...read,piece:i+1,value_mm:i%2?10.01:9.99}));
  const scope={machine:read.machine,firmware:read.firmware};
  const [g]=c.factoryImproveCapability(rows,scope);
  assert.equal(g.current,true);assert.equal(g.failed,0);
  assert.ok(Math.abs(g.mean-10)<1e-10);
  assert.ok(Math.abs(g.sigma-Math.sqrt(.003/29))<1e-10);
  assert.ok(Math.abs(g.pp-g.ppk)<1e-9);
  assert.equal(c.factoryImproveCapability(rows.slice(1))[0].ppk,null);
  assert.equal(c.factoryImproveCapability(rows.map(r=>({...r,value_mm:10})))[0].ppk,null);
  const others=[{fixture:'F6'},{hardware:'c'.repeat(64)},{firmware:'3'},{gauge:'G6'},{low_mm:9.94},
    {revision:'Z'},{program:'d'.repeat(64)},{point:'Y'}].map(change=>({...read,...change}));
  const all=c.factoryImproveCapability([...rows,{...read,piece:31,value_mm:11},...others],scope);
  assert.equal(all.length,9);assert.equal(all[0].failed,1);
  assert.equal(all.filter(x=>!x.current).length,1);
});
test('Similarity enforces the learning scope before ranking. Imported costs stay advisory',()=>{
  const ctx=load(),s=ctx.factoryImproveSignature(part);
  ctx.factorySampleSignature=()=>s;
  assert.equal(ctx.factoryImproveSimilarity(s,s),100);
  for(const change of [{features:[4,4]},{dimensions:[145,65,10]},{machine:'d'.repeat(16)},{material:'steel'},{qty:121},{setups:'BA'}])
    assert.equal(ctx.factoryImproveSimilarity(s,{...s,...change}),null);
  const estimate={qty:60,good:58,minutes:120,total:2900,material:2000,machine:900,wear:0,fixture:0,extra:0,setup_min:20};
  const batch={id:'B1',drawing:'D',job:'J',demo:false,at:'2026-12-02',signature:s,actual:estimate,baseline:estimate,raw:estimate,
    eligibility:true,review:{approved:true,name:'K',at:'2026-12-03'}};
  const state={feedback:{data:{batches:[batch,{...batch,demo:true}]}}};
  const h=ctx.factoryImproveHistory(state,[part,{...part,lot:'B2',width:140},{...part,lot:'B3',qty:200}]);
  assert.equal(h.records.length,4);assert.equal(h.fit.count,1);
  assert.equal(h.records[0].origin,'reviewed');
  assert.equal(h.records[1].cost,50);assert.equal(h.records[1].minutes,2);
  assert.ok(h.records[2].score<100);assert.equal(h.records[3].score,null);
});
const base={cycle_s:46,cost:{total:501}};
const candidate={eligible:true,cycle_s:42,cost:{total:490}};
const route=()=>({key:'AB',setups:[{id:'A',groups:[]}],result:{verified:true,programs:[
  {verified:true,guard:{status:'clear',shank_assumed:false,closest:{clearance_mm:2}},scope:{not_checked:[]},ops:[{tool:'D1'}]}]}});
test('Replayed candidates are compared to the correct baseline. No trial changes the active plan',async()=>{
  const r=route(),a={routeKey:r.key},options={kind:'route',route:r,action:a};
  let status='review';
  const ctx=load({factoryStrategyInput:()=>({}),engineCall:async()=>({strategies:{rows:[candidate]}}),
    factoryProveCollision:async trial=>{
      assert.equal(trial.choice,0);assert.equal(trial.plans[0],r);return {status,reasons:[]};
    }});
  const state={plans:[route(),r],choice:0,report:{strategies:{rows:[base]}}},old=JSON.stringify(state);
  const row=await ctx.factoryImproveTrial(state,options);
  assert.equal(row.action,a);assert.equal(row.delta_s,-4);assert.equal(row.delta_cost,-11);
  assert.equal(JSON.stringify(state),old);
  status='unknown';const partial=await ctx.factoryImproveTrial(state,options);
  assert.equal(partial.action,undefined);
  status='blocked';const bad=await ctx.factoryImproveTrial(state,options);
  assert.equal(bad.action,undefined);
  status='review';r.result.programs[0].guard.status='near';
  assert.equal((await ctx.factoryImproveTrial(state,options)).status,'blocked');
  assert.equal(ctx.factoryImproveRank([bad,partial,row])[0],row);
  assert.equal(c.factoryImproveEconomics(candidate,base,true).delta_cost,null);
  assert.equal(c.factoryImproveEconomics(candidate,{cycle_s:null}).delta_s,null);
});
test('Spare screening requires measured geometry and full lot life. Unused spare stays unselectable',async()=>{
  const tool={id:'D1',slot:1,cutter_type:'drill',diameter_mm:6,flute_mm:12,stickout_mm:30,holder_diameter_mm:30,
    holder_length_mm:60,shank_diameter_mm:6,point_angle_deg:118,remaining_min:30};
  const spare={...tool,id:'D2',slot:2,holder_diameter_mm:25};
  const state={source:{tools:[tool,spare]},plans:[route()],choice:0,blank:{kind:'current'},meta:{material:'steel'}};
  const tools=[{id:'D1',usage:29}];
  const [opt]=c.factoryImproveTools(state,{tools});assert.equal(opt.spare,spare);
  for(const mod of [{remaining_min:28},{point_angle_deg:140},{slot:1},{shank_diameter_mm:null},{stickout_mm:29}])
    assert.equal(c.factoryImproveTools({...state,source:{tools:[tool,{...spare,...mod}]}},{tools}).length,0);
  const tap=(t,pitch)=>({...t,cutter_type:'tap',special:{pitch_mm:pitch},handedness:'right'});
  assert.equal(c.factoryImproveTools({...state,source:{tools:[tap(tool,1),tap(spare,1.25)]}},{tools}).length,0);
  assert.equal(c.factoryImproveTools({...state,source:{tools:[tap(tool,1),tap(spare,1)]}},{tools}).length,1);
  const ctx=load({factoryStockSource:s=>structuredClone(s.source),factoryRoutes:()=>({routes:[route()]}),
    factoryProgram:async source=>{
      assert.equal(source.tools.length,1);assert.equal(source.tools[0].id,'D2');return route().result;
    }});
  const result=await ctx.factoryImproveTrial(state,opt);
  assert.equal(result.status,'unknown');assert.equal(result.action,undefined);
  assert.match(result.reasons[0],/備刀/);assert.equal(state.source.tools.length,2);
});
test('Vise trials regenerate supports and retain the original setup. Theoretical parallels cannot be applied',async()=>{
  const state={source:{tools:[]},plans:[route()],choice:0,blank:{kind:'box',allowance:1.5,thickness:24},
    guard:{warning_mm:1},vise:{jawHeight:40},meta:{material:'steel'},selectedPair:'old',report:{strategies:{rows:[base]}}};
  const preset={id:'new'},action={vise:preset},option={kind:'vise',kit:{preset},action};
  const before=JSON.stringify(state);
  let stock=true;
  const ctx=load({factorySelectVise:(v,g,p)=>{assert.equal(p,preset);v.jawHeight=42;g.jaw_depth_mm=9;},
    factoryHolding:(b,s,v,selected)=>{assert.equal(selected,'');assert.equal(v.jawHeight,42);return {support:{stock,grip:3}};},
    factoryStockSource:s=>structuredClone(s.source),factoryRoutes:(s,g,b)=>{
      assert.equal(b.profile_gap_mm,1.5);assert.equal(b.support.stock,stock);return {routes:[route()]};
    },factoryProgram:async(s,cad,setups,guard)=>{
      assert.equal(guard.jaw_depth_mm,9);assert.equal(setups[0].id,'A');return route().result;
    },factoryStrategyInput:()=>({}),engineCall:async()=>({strategies:{rows:[candidate]}}),
    factoryProveCollision:async t=>{assert.equal(t.blank.grip,3);return {status:'review',reasons:[]};}});
  const row=await ctx.factoryImproveTrial(state,option);
  assert.equal(row.action,action);assert.equal(row.cost,null);assert.equal(row.delta_s,-4);
  stock=false;
  const incomplete=await ctx.factoryImproveTrial(state,option);
  assert.equal(incomplete.status,'unknown');assert.equal(incomplete.action,undefined);
  assert.equal(before,JSON.stringify(state));
});
