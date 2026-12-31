// Read-only observation ledger. Each /current frame describes the start of
// an interval. It never grants permission to run the reported program.
function factoryMonitorStats(){
  return {active:0,stop:0,gap:0,changes:0,qty:null,good:null,resets:0};
}
function factoryMonitorStation(frame,demo=false){
  return {id:factoryFeedbackId(),at:frame.at,device:frame.machine,uuid:frame.uuid,path:frame.path,
    demo,stats:factoryMonitorStats(),segments:[],batches:[],last:null};
}
function factoryMonitorRate(stats){
  const valid=stats.active+stats.stop;
  return {rate:valid?100*stats.active/valid:null,coverage:valid+stats.gap?100*valid/(valid+stats.gap):null};
}
function factoryMonitorPair(plans,orders,frame){
  if(frame.available===false||frame.execution==="UNAVAILABLE")throw Error("CNC 狀態不可用，暫停歸批。");
  const order=factoryMesMatch(orders,frame);
  const plan=plans.find(p=>p.id===order.id);
  if(plan){
    const fit=plan.routes.length===order.programs.length&&order.programs.every(entry=>
      plan.routes.some(r=>r.code===entry.program&&r.digest===entry.sha256));
    if(!fit||plan.machine!==order.machine||plan.workOrder!==order.workOrder||plan.base.job!==order.job)
      throw Error("工單、派工版本或程式識別碼不符，請核對後再歸批。");
  }
  return {order,plan};
}
function factoryMonitorState(frame){
  if(frame.available===false)return "gap";
  if(frame.execution==="ACTIVE")return "active";
  return ["STOPPED","READY","INTERRUPTED","FEED_HOLD","PROGRAM_STOPPED","PROGRAM_COMPLETED",
    "OPTIONAL_STOP","WAIT","STOPPING","PROGRAM_OPTIONAL_STOP"].includes(frame.execution)?"stop":"gap";
}
function factoryMonitorSample(frame,pair){
  const state=factoryMonitorState(frame),order=pair?.order;
  const cause=state==="stop"?(frame.alarm||order?.reason||frame.reason||null):null;
  return {at:Date.parse(frame.at),instance:frame.instance,seq:frame.seq,state,execution:frame.execution,
    cause,alarm:frame.alarm,mode:frame.mode,code:frame.program,tool:frame.tool,qty:frame.qty,good:frame.good,
    batch:order?.id??null,workOrder:order?.workOrder??null,job:order?.job??null,digest:order?.matched.sha256??null};
}
function factoryMonitorInterval(station,previous,next,broken){
  const gap=broken||next.at-previous.at>15000||previous.instance!==next.instance||
    previous.state==="gap"||next.state==="gap";
  const state=gap?"gap":previous.state,elapsed=next.at-previous.at;
  const same=previous.batch&&previous.batch===next.batch&&previous.job===next.job;
  const batch=same?station.batches.find(b=>b.id===previous.batch):null;
  const last=station.segments.at(-1);
  const row={state,batch:gap||!same?null:previous.batch,workOrder:gap||!same?null:previous.workOrder,
    code:gap?null:previous.code,tool:gap?null:previous.tool,cause:gap?null:previous.cause,
    execution:gap?null:previous.execution};
  const merge=last&&last.to===previous.at&&Object.keys(row).every(k=>row[k]===last[k]);
  if(merge)last.to=next.at;
  else station.segments.push({...row,from:previous.at,to:next.at});
  const segment=station.segments.at(-1);
  function add(stats){
    stats[state]+=elapsed;
    if(gap)return;
    if(previous.tool&&next.tool&&previous.tool!==next.tool)stats.changes++;
    let reset=false;
    for(const key of ["qty","good"]){
      if(!Number.isSafeInteger(previous[key])||!Number.isSafeInteger(next[key]))continue;
      const delta=next[key]-previous[key];
      if(delta<0){reset=true;continue;}
      stats[key]=(stats[key]??0)+delta;
    }
    if(reset)stats.resets++;
  }
  add(station.stats);
  if(batch)add(batch.stats);
  if(!gap&&previous.tool&&next.tool&&previous.tool!==next.tool)segment.nextTool=next.tool;
  if(!gap&&previous.qty!=null&&next.qty!=null&&next.qty>previous.qty)
    segment.qty=(segment.qty??0)+next.qty-previous.qty;
}
// Values for historical replay must never be checked against live wall time.
function factoryMonitorObserve(station,frame,pair,{now=Date.now(),broken=false}={}){
  if(station.device!==frame.machine||station.uuid!==frame.uuid||station.path!==frame.path)
    throw Error("機台或通道已變更，請另開監看紀錄。");
  const sample=factoryMonitorSample(frame,pair),prev=station.last;
  if(!Number.isFinite(sample.at)||sample.at>now+10000||now-sample.at>30000)
    throw Error("CNC 時戳過舊或超前，請核對機台與電腦時鐘。");
  if(prev){
    if(sample.at<prev.at||(sample.instance===prev.instance&&sample.seq<prev.seq))
      throw Error("CNC 時間或序號倒退，已暫停累計。");
    if(sample.at===prev.at)return false;
  }
  let batch;
  if(pair){
    const {order}=pair;
    batch=station.batches.find(b=>b.id===order.id);
    if(batch&&(batch.job!==order.job||batch.workOrder!==order.workOrder||
        order.programs.length!==batch.routes.length||
        !order.programs.every(p=>batch.routes.some(r=>r.code===p.program&&r.digest===p.sha256))))
      throw Error("同批工單或程式版本發生變更，已暫停歸批。");
    if(!batch){
      batch={id:order.id,job:order.job,machine:order.machine,workOrder:order.workOrder,stats:factoryMonitorStats(),
        routes:order.programs.map(p=>({code:p.program,digest:p.sha256}))};
      station.batches.push(batch);
    }
    batch.finished=order.finished;
    batch.qty=order.actual.qty??null;batch.good=order.actual.good??null;
    batch.minutes=order.actual.minutes??null;batch.bound=!!pair.plan;
  }
  if(prev)factoryMonitorInterval(station,prev,sample,broken);
  station.last=sample;
  return true;
}
// Offer a dispatch only from the current, fresh observation and when all
// local setups have exactly one MES alias. Never trim or guess an O number.
function factoryMonitorPrefill(station,state,now=Date.now()){
  const last=station?.last;
  if(!last||station.demo||state.demo||!last.batch||last.state==="gap"||
      now-last.at>30000||last.at>now+10000||last.job!==state.report.snapshot_sha256)return null;
  const b=station.batches.find(r=>r.id===last.batch);
  const programs=state.plans[state.choice].result.programs;
  if(!b||b.finished||!b.machine||b.job!==last.job||b.workOrder!==last.workOrder||
      b.routes?.length!==programs.length||![station.device,station.uuid].includes(b.machine))return null;
  const codes=programs.map(p=>b.routes.filter(r=>r.digest===p.nc_sha256));
  if(codes.some(r=>r.length!==1)||new Set(codes.map(r=>r[0].code)).size!==programs.length)return null;
  return {machine:b.machine,id:b.id,workOrder:b.workOrder,codes:codes.map(r=>r[0].code)};
}
function factoryMonitorPlan(state,{machine,id,workOrder,codes}){
  const base=factoryNewBatch(state,id,"import");
  const programs=state.plans[state.choice].result.programs;
  if(!Array.isArray(programs)||!programs.length||programs.length!==codes.length||
      programs.some(p=>p.verified!==true))throw Error("請先完成方案與程式回讀。");
  const routes=programs.map((p,i)=>({code:codes[i],digest:p.nc_sha256,side:p.id,name:p.name}));
  const plan={id,at:base.at,demo:!!state.demo,base,workOrder:workOrder||id,machine,routes};
  factoryMonitorTemplate(plan);
  return plan;
}
function factoryMonitorTemplate(plan){
  const {id,machine,workOrder,base,routes}=plan;
  return factoryMesExample({id,machine,workOrder,job:base.job,programs:routes.map(r=>({program:r.code,sha256:r.digest}))});
}
// CNC ACTIVE time excludes setup and isn't batch occupancy. Never fabricate
// a finish, duration, cut time, quantity or good count from machine counters.
async function factoryMonitorPost(pair,station){
  const {order,plan}=pair;
  if(!plan||plan.demo!==false||plan.base?.demo!==false||station.demo!==false||!order.finished||
    plan.id!==order.id||plan.base.id!==order.id||plan.machine!==order.machine||
    plan.workOrder!==order.workOrder||plan.base.job!==order.job||station.last?.batch!==order.id||
    station.last?.digest!==order.matched.sha256||station.last.code!==order.matched.program||
    !plan.routes.some(r=>r.code===station.last.code&&r.digest===station.last.digest))return false;
  const {minutes,qty,good}=order.actual;
  if(!(minutes>0&&qty>0&&good!=null))return false;
  const b=station.batches.find(b=>b.id===order.id);
  if(!b?.bound||!b.finished||b.job!==plan.base.job||b.workOrder!==order.workOrder||
      b.qty!==qty||b.minutes!==minutes||b.good!==good)return false;
  const data=await factoryHistoryIO(),existing=data.batches.find(x=>x.id===order.id);
  if(existing){
    if(existing.job!==order.job||existing.actual?.tracking?.workOrder!==order.workOrder)
      throw Error("已結案的批號不能重複報工。");
    return true;
  }
  if(data.drafts.some(x=>x.id===order.id||x.job===order.job))
    throw Error("已有報工草稿，保留現場輸入，請先核對。");
  factoryBatchStore(data,{...plan.base,actual:order.actual},true);
  data.batches.at(-1).actual.tracking={device:station.device,workOrder:order.workOrder,station:station.id,
    active_ms:b.stats.active,stopped_ms:b.stats.stop,gap_ms:b.stats.gap,changes:b.stats.changes};
  await factoryHistoryIO(data);
  return true;
}
