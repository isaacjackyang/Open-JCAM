// Independent shop limits and observations. The only synthetic observation
// path lives in the isolated teaching dialog. No commands are sent to a CNC.
function factoryWatchTemplate(state,ctx){
  const {machine,controller,firmware,fixture,post}=ctx.profile;
  const planned=factoryProveExpected(state,ctx.profile),b=state.blank,s=b.support;
  const support=s?[s.length,s.width,s.height]:[null,null,null];
  const dims=b.kind==="box"?[b.width,b.height,b.thickness].map(n=>+(n+2*b.allowance).toFixed(6)):[null,null,null];
  return {version:2,hardware:ctx.hardware,rapid:{mode:"unknown"},policy:{machine,controller,firmware,fixture,post,
    plan:ctx.plan,revision:"",expires_at:null,
    tools:planned.tools.map(({id})=>({id,h:null,d:null,max_load_pct:null,max_delta_mm:null})),
    sides:planned.programs.map((p,i)=>({id:p.id,stock_mm:i?[null,null,null]:dims,supports_mm:[support.slice(),support.slice()],
      finished_mm:i===planned.programs.length-1?[b.width,b.height,b.thickness]:[null,null,null],
      mark_mm:[null,null,null],tolerance_mm:null,max_angle_deg:null,max_gap_mm:null}))}};
}
function factoryWatchPolicy(data,state,ctx){
  const shape=factoryWatchTemplate(state,ctx),p=data?.policy;
  const bad=()=>{throw Error("核准條件不完整，或與本機、治具、工單和刀表不符。");};
  const pos=v=>Number.isFinite(v)&&v>0&&v<=1e6;
  const xyz=(v,positive=true)=>Array.isArray(v)&&v.length===3&&v.every(n=>positive?pos(n):Number.isFinite(n)&&Math.abs(n)<1e6);
  const valid=(rows,expect,fn)=>Array.isArray(rows)&&rows.length>0&&rows.length===expect.length&&
    expect.every(e=>rows.some(t=>factoryProveKeys(t,Object.keys(e))&&t.id===e.id&&fn(t)));
  if(!factoryProveKeys(data,["version","hardware","rapid","policy"])||data.version!==2||data.hardware!==ctx.hardware||
    !factoryProveKeys(p,Object.keys(shape.policy))||!factoryProveId(p.revision)||!Number.isSafeInteger(p.expires_at)||p.expires_at<=Date.now()||
    !["machine","controller","firmware","fixture","post","plan"].every(k=>p[k]&&p[k]===shape.policy[k])||
    !valid(p.tools,shape.policy.tools,t=>[t.h,t.d].every(x=>Number.isInteger(x)&&x>=0&&x<=9999)&&pos(t.max_delta_mm)&&pos(t.max_load_pct))||
    !valid(p.sides,shape.policy.sides,s=>xyz(s.stock_mm)&&xyz(s.finished_mm)&&xyz(s.mark_mm,false)&&Array.isArray(s.supports_mm)&&s.supports_mm.length===2&&
      s.supports_mm.every(a=>xyz(a))&&pos(s.max_angle_deg)&&s.max_angle_deg<90&&pos(s.tolerance_mm)&&pos(s.max_gap_mm)))bad();
  if(!data.rapid||!["unknown","coordinated","independent"].includes(data.rapid.mode))bad();
  try{factoryRapidProfile(data.rapid);}catch{bad();}
  return structuredClone(data);
}
function factoryWatchPhasePolicy(policy,mode){
  return {...policy,sides:policy.sides.map(({finished_mm,...s})=>({...s,
    stock_mm:mode==="complete"?finished_mm:s.stock_mm}))};
}
function factoryWatchScenario(state,ctx,kind){
  if(!state.demo||!ctx.demo)throw Error("現場工單須讀取獨立機台資料。");
  const cfg=factoryWatchTemplate(state,ctx),policy=cfg.policy,now=Date.now();
  const proof=factoryProveInput(state,ctx);
  proof.actual=factoryProveFixtureDemo(state,proof.expected,false);
  const p=proof.expected.programs[0],op=p.ops[0],tool=proof.expected.tools.find(t=>t.id===op.tool);
  policy.revision="TRAIN-1";policy.plan=proof.plan_sha256;policy.expires_at=now+3600000;
  for(const t of policy.tools)Object.assign(t,{h:proof.expected.tools.find(q=>q.id===t.id).slot,d:0,max_delta_mm:.05,max_load_pct:60});
  for(const [i,s] of policy.sides.entries())Object.assign(s,{mark_mm:[11,23,0],tolerance_mm:.02,max_angle_deg:.1,max_gap_mm:.03,
    stock_mm:i?[state.blank.width,state.blank.height,state.blank.thickness+state.blank.allowance]:s.stock_mm});
  const s=policy.sides[0];
  const observation={session:"TRAIN",sequence:7,resets:0,mode:"ready",alarm:false,interrupted:false,
    side:p.id,program:p.name,nc_sha256:p.nc_sha256,op:op.id,tool:op.tool,slot:op.slot,h:op.slot,d:0,wcs:p.wcs,
    origin_mm:p.origin_mm,transform_active:false,measured_length_mm:tool.length_mm,broken:false,peak_load_pct:38,
    stock_sha256:p.stock.before_sha256,last_completed:"",
    probe:{captured_at:now,calibrated_until:policy.expires_at,side:p.id,fixture:policy.fixture,
      stock_mm:s.stock_mm.slice(),supports_mm:structuredClone(s.supports_mm),mark_mm:s.mark_mm.slice(),angle_deg:.02,gap_mm:.01,seated:true}};
  if(kind==="wrong"){
    observation.program=proof.expected.programs[1]?.name??"OTHER";observation.h+=1;
  }else if(kind==="fixture"){
    observation.probe.mark_mm[0]+=10;observation.probe.supports_mm[1][2]+=2;observation.probe.seated=false;
  }else if(kind==="break"){
    observation.broken=true;observation.measured_length_mm-=2;observation.peak_load_pct=87;
  }else if(kind==="restart"){
    observation.interrupted=true;observation.resets=1;observation.last_completed=op.id;observation.stock_sha256="";
  }else if(kind!=="clear")throw Error("未知的演練情境。");
  return {version:2,proof,side:p.id,phase:"prepare",policy:factoryWatchPhasePolicy(policy,"ready"),observation,
    previous:{session:"TRAIN",sequence:6,resets:0,at:now-500}};
}
function factoryWatchStep(state,ctx){
  const r=factoryProveInspection(state,ctx),step=r.step??r.steps.at(-1);
  return {side:step?.side??ctx.expected.programs[0]?.id,phase:step?.kind==="measure"?"inspect":"prepare",step:step?.id};
}
function factoryWatchFresh(ctx){
  const w=ctx.watch,r=w?.report;
  return !!r&&r.status==="review"&&r.allowed===false&&r.virtual_only===true&&r.binding===ctx.check?.binding&&
    w.sample===ctx.actual&&r.cursor.at<=Date.now()&&r.expires_at>Date.now()&&!w.hold;
}
function factoryWatchFinished(ctx){
  return ctx.demo?!ctx.watch.practiceBlocked:factoryWatchFresh(ctx)&&ctx.watch.report.mode==="complete"&&
    ctx.watch.report.side===ctx.expected.programs.at(-1)?.id;
}
function factoryWatchIssues(ctx){
  if(ctx.demo)return [];
  const w=ctx.watch;
  if(!w?.config)return ["請先匯入指定工單的核准條件。"];
  if(w.error)return [w.error];
  if(!w.report||w.sample!==ctx.actual)return ["缺少相符的 V2 現場狀態與量測。"];
  const issues=w.report.issues.map(e=>e.message);
  if(w.hold)issues.push("中斷或資料順序異常，須獨立覆核並更新核准版次。");
  if(w.report.status==="observing")issues.push("機台運行中，只顯示觀測資料。");
  if(w.report.expires_at<=Date.now())issues.push("現場狀態已逾時，請重新讀取。");
  if(!issues.length&&!factoryWatchFresh(ctx))issues.push("現場狀態與此工單不符。");
  return [...new Set(issues)];
}
// A new revision is required to start a new observation sequence after
// an interruption. This local cache is an aid, never an audit authority.
function factoryWatchNext(old,report){
  const codes=report.issues.map(e=>e.code);
  const hold=!!old?.hold||codes.some(c=>["continuity","interruption","breakage","load"].includes(c));
  const cursor=codes.includes("continuity")||codes.includes("freshness")?old?.cursor:report.cursor;
  return {cursor:cursor??null,hold};
}
async function factoryWatchCompare(state,ctx,phase){
  const w=ctx.watch;
  if(ctx.demo||!ctx.actual||w.sample===ctx.actual)return;
  w.report=null;w.sample=ctx.actual;w.error="";w.hold=false;
  if(!w.config||!w.pending||!ctx.check)return;
  try{
    const {policy}=factoryWatchPolicy(w.config,state,ctx);
    const key="open-jcam/watch/"+await factoryProveHash([ctx.hardware,ctx.profile.machine,ctx.lot,ctx.plan,policy.revision]);
    const previous=JSON.parse(localStorage.getItem(key)||"null");
    const target=factoryWatchStep(state,ctx);
    // A saved first article can only be restored on a fresh, completed
    // last face. Resolve its expected side from the original job history.
    if(!ctx.data.floor&&ctx.store.logs.some(e=>e.binding===ctx.check.binding&&e.kind==="first"&&e.passed)){
      target.side=ctx.expected.programs.at(-1)?.id;target.phase="inspect";
    }
    const proof={...factoryProveInput(state,ctx),history:ctx.store.logs.filter(e=>e.binding===ctx.check.binding)};
    const limit=factoryWatchPhasePolicy(policy,w.pending.mode);
    const input={version:2,side:target.side,phase:phase??"observe",proof,observation:w.pending,
      policy:{...limit,plan:proof.plan_sha256},previous:previous?.cursor??null};
    const report=await desktopCall("factory-watch",input);
    if(report.binding!==ctx.check.binding||report.allowed!==false||!report.virtual_only||w.sample!==ctx.actual)
      throw Error("現場狀態與此工單不符。");
    const latest=JSON.parse(localStorage.getItem(key)||"null");
    if(JSON.stringify(latest)!==JSON.stringify(previous))throw Error("實機檔案已變更，請重新讀取。");
    const next=factoryWatchNext(previous,report);
    localStorage.setItem(key,JSON.stringify(next));
    w.observation=w.pending;w.policy=limit;w.report=report;w.hold=next.hold;
    w.observedStep=target.step;
    w.events.unshift({at:report.cursor.at,sequence:report.cursor.sequence,mode:report.mode,side:report.side,
      op:report.op,issues:report.issues.map(i=>i.code),status:report.status,hold:next.hold});
    w.events.length=Math.min(60,w.events.length);
  }catch(e){w.report=null;w.error=e.message;}
}
function factoryWatchKey(ctx){
  return "open-jcam/watch-profile/"+ctx.hardware+"/"+ctx.plan+"/"+ctx.profile.machine;
}
async function factoryWatchInitialize(state,ctx,data){
  const w=ctx.watch;
  let config=null;
  if(!ctx.demo){
    if(data)config=factoryWatchPolicy(data,state,ctx);
    else try{
      const saved=localStorage.getItem(factoryWatchKey(ctx));
      if(saved)config=factoryWatchPolicy(JSON.parse(saved),state,ctx);
    }catch{config=null;}
  }
  if(data&&config)localStorage.setItem(factoryWatchKey(ctx),JSON.stringify(config));
  w.config=config;w.pending=null;w.sample=null;w.report=null;w.error="";w.events=[];w.hold=false;w.observation=null;w.policy=null;
  ctx.evidencePlan=await factoryProveHash(["P8",ctx.plan,ctx.hardware,ctx.camKey,config]);
  try{ctx.collision=await factoryProveCollision({...state,rapid:config?.rapid});}
  catch(e){ctx.collision={status:"unknown",reasons:[e.message]};}
}
