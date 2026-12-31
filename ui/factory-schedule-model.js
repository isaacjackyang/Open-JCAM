// Economic planning only. Snapshot the small batch inputs, never NC or release state.
function factoryScheduleBatch(b,machine,id,label,penalty){
  const q=b.baseline;
  if(!q||!Number.isFinite(q.minutes)||!(q.minutes>0)||!(q.setup_min>=0&&q.setup_min<q.minutes)||
      !Number.isInteger(q.qty)||q.qty<1||!machine)return null;
  const parts=[q.material,q.wear,q.fixture,q.extra];
  const price=q.price??q.offer;
  return {id,label,job:b.job,source:"dispatch",eligible:[machine],assigned:machine,
    qty:q.qty,minutes:q.minutes,setup:q.setup_min,cost:parts.every(v=>Number.isFinite(v)&&v>=0)?
      parts.reduce((a,v)=>a+v,0):null,
    revenue:Number.isFinite(price)&&price>=0&&q.good>0?price*q.good:null,
    due:null,ready:0,penalty,rush:false};
}
function factoryScheduleQuote(state){
  const b=factoryNewBatch(state,factoryFeedbackId(),"import");
  const profile=state.library?.collection?.profiles?.find(p=>p.id===state.library.id);
  const name=profile?.name||state.source.machine_profile_name||(state.demo?"VMC-01":"");
  if(!state.report?.cost?.quote?.eligible||!state.report?.strategies?.rows?.[state.choice]?.eligible||
     !factoryStrategyInput(state).complete_intent)throw Error("請先核對報價範圍，完成工序與方案驗證。");
  return {batch:b,name,aliases:[...new Set([name,profile?.machine_name,state.source.machine_profile_name].filter(Boolean))],
    demo:!!state.demo};
}
// A press of the registration button still requires operator review. Only
// offer a batch ID when this exact quote is unambiguous and still pending.
function factoryScheduleDispatchHint(src,state){
  const job=state.report?.snapshot_sha256;
  const qty=state.report?.cost?.calibration?.qty??state.order?.qty;
  if(state.demo||!job||!qty)return null;
  const model=factorySchedulePrepare(src);
  const matches=model.queue.filter(j=>j.source==="quote"&&j.job===job&&j.qty===qty&&
    !model.conflicts.has(j.id)&&!model.registered.has(j.id)&&!model.inProgress.has(j.id));
  if(matches.length!==1)return null;
  const j=matches[0],m=model.find(j.assigned);
  if(!m||j.id.length>128||m.blocked==="unlinked")return null;
  return {id:j.id,machine:m.live?.device||m.live?.uuid||m.id};
}
function factoryScheduleEvidence(batch,m,history){
  if(!batch||!factorySampleValid(batch.signature))return null;
  // The occupancy in a completed batch already includes its interruptions.
  // Do not compound that observation with the same machine's downtime.
  const rows=history.batches.filter(b=>{
    const device=b.actual?.tracking?.device;
    return device?m.aliases.includes(device):m.aliases.includes(b.machine)||m.profileKey===batch.signature.machine;
  });
  const fit=factoryLearning(batch.signature,rows,false);
  if(!fit.factors.time||fit.count<3)return null;
  const sampleIds=new Set(fit.samples),ratios=[];
  for(const b of rows){
    if(!sampleIds.has(b.id))continue;
    const keys=["material","fixture","extra","wear"];
    if(!keys.every(k=>["entered","tools","import"].includes(b.actual.sources?.[k])))continue;
    const subtotal=q=>keys.reduce((n,k)=>n+q[k],0)/q.qty;
    const ratio=subtotal(b.actual)/subtotal(b.raw);
    if(Number.isFinite(ratio)&&ratio>=.5&&ratio<=2)ratios.push(ratio);
  }
  ratios.sort((a,b)=>a-b);
  const i=ratios.length>>1,measured=ratios.length>=3;
  return {time:batch.baseline.adjustment?1:fit.factors.time,
    cost:!measured||batch.baseline.adjustment?1:(ratios.length%2?ratios[i]:(ratios[i-1]+ratios[i])/2),
    count:fit.count,measured,inclusive:true};
}
function factorySchedulePrepare({data,history,monitor,equipment,fleet,now,quote}){
  const machines=[],issues=[],sources=new Map(),inProgress=new Set(),closed=new Set();
  const byId=new Map(),observed=fleet?.machines??[],settings=data.settings;
  const issue=(id,why)=>issues.push({id,why});
  const add=(id,rate=null,name=id,extra={})=>{
    if(!byId.has(id)){
      const m={id,name,rate,available:now,efficiency:1,blocked:"",aliases:[id],origin:"manual",...extra};
      machines.push(m);byId.set(id,m);
    }
    return byId.get(id);
  };
  function find(key){
    if(!key)return null;
    const matches=machines.filter(m=>m.aliases.includes(key));
    return matches.length===1?matches[0]:null;
  }
  for(const row of observed){
    const known=row.active_ms+row.stop_ms,total=known+row.gap_ms;
    const coverage=total>0?known/total:0,utilization=known>0?row.active_ms/known:null;
    const busyAlarm=(fleet.alerts??[]).some(a=>a.machine===row.id&&!a.resolved&&
      ["fault","offline","signal","stopped"].includes(a.kind));
    const blocked=!fleet.running||!row.at||now-row.at>90000||row.at-now>10000?"stale":
      row.alarm||busyAlarm?"alarm":row.status==="offline"?"offline":row.status==="syncing"?"syncing":
      row.status==="running"?"busy":row.status!=="stopped"||!["READY","PROGRAM_COMPLETED"].includes(row.execution)?"hold":
      total>=1800000&&coverage<.8?"gap":"";
    const m=add(row.id,null,row.name||row.id,{origin:"fleet",blocked,live:row,
      aliases:[...new Set([row.id,row.device,row.uuid].filter(Boolean))],coverage,utilization});
    if(known>=1800000&&coverage>=.8&&utilization>0)m.efficiency=utilization;
    else m.unmeasured=true;
    if(total>=1800000&&coverage<.8&&!["stale","alarm","offline","syncing"].includes(m.blocked))m.blocked="gap";
  }
  for(const p of equipment.profiles){
    const bound=[...new Set([find(p.name),find(p.machine_name),find(p.id)].filter(Boolean))];
    if(bound.length>1){issue(p.name,"ambiguous"); continue;}
    if(!bound.length&&(observed.length||fleet?.configured))continue;
    const m=bound[0]??add(p.name,p.rate??null,p.name,{origin:"profile"});
    if(m.profile&&m.profile!==p.id){m.rate=null;m.blocked="ambiguous";continue;}
    m.profile=p.id;
    m.profileKey=factorySampleKey([p.id,p.machine_name,p.machine]);
    m.rate=p.rate??null;
  }
  for(const p of data.machines){
    const m=byId.get(p.id)??find(p.id)??add(p.id);
    m.rate=p.rate;
    if((fleet?.configured||observed.length)&&!m.live)m.blocked="unlinked";
  }
  const completed=new Map(history.batches.map(b=>[b.id,b]));
  const registered=new Map(monitor.plans.map(p=>[p.id,p]));
  const pending=new Map(),conflicts=new Set();
  for(const p of monitor.plans){
    // A matching part can be made for several orders. Use the same order
    // evidence as P3-7 before dropping a registered dispatch from the ledger.
    const past=completed.get(p.id);
    if(past&&past.job===p.base.job&&past.actual?.tracking?.workOrder===p.workOrder){
      closed.add(p.id);continue;
    }
    let m=find(p.machine);
    if(!m&&!observed.length&&!fleet?.configured)m=add(p.machine,null,p.machine,{origin:"dispatch"});
    if(!m){issue(p.id,"unlinked");continue;}
    if(m.rate==null&&Number.isFinite(p.base.baseline?.rate))m.rate=p.base.baseline.rate;
    const j=factoryScheduleBatch(p.base,m.id,p.id,p.workOrder,settings.penalty);
    if(!j){issue(p.id,"missing");m.blocked="missing";continue;}
    try{factoryScheduleCheck({...data,jobs:[j]});}
    catch{issue(p.id,"missing");m.blocked="missing";continue;}
    if(past){issue(p.id,"conflict");m.blocked="conflict";continue;}
    sources.set(j.id,p.base);pending.set(j.id,j);
  }
  for(const j of data.jobs){
    const past=completed.get(j.id),p=registered.get(j.id);
    if(past){
      if(j.job&&past.job===j.job&&(!p||closed.has(j.id)))closed.add(j.id);
      else{
        // The saved row itself may be a different part from the completed dispatch.
        closed.delete(j.id);conflicts.add(j.id);
        if(!issues.some(o=>o.id===j.id&&o.why==="conflict"))issue(j.id,"conflict");
      }
      continue;
    }
    const expected=p&&find(p.machine)?.id;
    if((p&&(!j.job||j.job!==p.base.job||j.qty!==p.base.baseline?.qty||!expected||!j.eligible.includes(expected)||
        (j.assigned&&j.assigned!==expected)))||(!p&&j.source==="dispatch"&&!closed.has(j.id))){
      conflicts.add(j.id);
      issue(j.id,"conflict");sources.delete(j.id);
      for(const m of machines)if(m.aliases.includes(p?.machine)||j.eligible.includes(m.id))m.blocked="conflict";
    }
  }
  const queue=data.jobs.filter(j=>!closed.has(j.id)).map(j=>{
    const p=pending.get(j.id);
    // The original dispatch estimate replaces the frozen quote equivalent.
    // Reapplying the same history to that equivalent would inflate it twice.
    return p&&j.source==="quote"&&!conflicts.has(j.id)?
      {...p,due:j.due,ready:j.ready,rush:j.rush,revenue:j.revenue,penalty:j.penalty,
        ...(j.needs?{needs:j.needs}:{})}:j;
  });
  const ids=new Set(queue.map(j=>j.id));
  for(const j of pending.values())if(!ids.has(j.id))queue.push(j);
  const cache=new Map();
  function enrich(j){
    const b=sources.get(j.id)??(quote&&j.source==="quote"&&j.job===quote.batch.job&&!ids.has(j.id)?quote.batch:null);
    if(!b)return j;
    const factors=Object.create(null);
    for(const id of j.eligible){
      const m=byId.get(id);
      if(!m)continue;
      const key=JSON.stringify([j.id,id]);
      if(!cache.has(key))cache.set(key,factoryScheduleEvidence(b,m,history));
      const factor=cache.get(key);
      if(factor)factors[id]=factor;
    }
    return {...j,factors};
  }
  const work=[];
  for(const m of machines){
    const live=m.live;
    if(!live||live.status!=="running"&&!(live.batch_active_ms>0))continue;
    const j=queue.find(j=>j.id===live.batch);
    if(!j)continue;
    // Protect a running batch even when the current schedule is out of date.
    inProgress.add(j.id);
    if(conflicts.has(j.id)){m.blocked="conflict";continue;}
    if(live.status!=="running"){
      m.blocked=m.blocked||"hold";issue(j.id,m.blocked);continue;
    }
    // MES matching identifies a CNC stream, but not its local dispatch.
    const p=registered.get(j.id);
    const valid=live.mes==="matched"&&j.job&&live.batch_job===j.job&&j.eligible.includes(m.id)&&
      (!p||(live.work_order===p.workOrder&&live.code&&live.batch_digest&&
        p.routes?.some(r=>r.code===live.code&&r.digest===live.batch_digest)))&&
      (!pending.has(j.id)||pending.get(j.id).assigned===m.id)&&(!j.assigned||j.assigned===m.id)&&
      observed.filter(x=>(x.status==="running"||x.batch_active_ms>0)&&x.batch===j.id).length===1;
    if(!valid||m.blocked!=="busy"){
      if(!valid)m.blocked="conflict";
      issue(j.id,m.blocked);continue;
    }
    const elapsed=(live.batch_active_ms??0)/60000;
    const wip=enrich({...j,minutes:j.minutes-elapsed,setup:Math.max(0,j.setup-elapsed),
      ready:0,assigned:m.id,eligible:[m.id],rush:true});
    const fit=wip.factors?.[m.id];
    if(fit?.time>1){
      // Apply the reviewed factor to the full batch before subtracting ACTIVE
      // time. Keep the engine's independent nominal/efficiency floor.
      const remaining=j.setup+(j.minutes-j.setup)*fit.time-elapsed;
      if(wip.minutes<=0)wip.minutes=remaining*m.efficiency;
      if(wip.minutes>0)wip.factors[m.id]={...fit,time:(remaining-wip.setup)/(wip.minutes-wip.setup)};
    }
    if(wip.minutes<=0){issue(j.id,"overrun");m.blocked="overrun";continue;}
    m.blocked="";m.wip=j.id;
    work.push(wip);
  }
  const jobs=[...work,...queue.filter(j=>!inProgress.has(j.id)&&!conflicts.has(j.id)).map(j=>{
    const dispatch=pending.get(j.id);
    return enrich(dispatch?{...j,eligible:dispatch.eligible,assigned:dispatch.assigned}:j);
  })];
  return {machines,issues,inProgress,closed,queue,jobs,enrich,find,sources,completed,registered,conflicts};
}
function factoryScheduleDemo(){
  const local=(hour,min=0)=>new Date(2026,5,1,hour,min).getTime();
  const now=local(8),data=factoryScheduleEmpty();
  Object.assign(data.settings,{buffer:30,penalty:800});
  const rates=[1080,900,1260];
  const machines=rates.map((rate,i)=>{
    const id="VMC-0"+(i+1);
    data.machines.push({id,rate});
    return {id,name:id,device:id,at:now,status:i===2?"offline":"stopped",execution:"READY",
      active_ms:[540,480,450][i]*60000,stop_ms:[60,120,150][i]*60000,gap_ms:0};
  });
  const batch=(id,machine,minutes,due,penalty,rush=false)=>({id,label:"",job:"",source:"manual",
    qty:60,setup:10,eligible:[machine],assigned:machine,minutes,cost:3200,revenue:9200,
    due,ready:0,penalty,rush});
  data.jobs=[batch("WO-318","VMC-01",72,local(10),1200,true),
    batch("WO-320","VMC-02",144,local(14),900),batch("WO-321","VMC-01",153,local(12,40),1800),
    batch("WO-323","VMC-02",144,local(16),800),batch("WO-325","VMC-01",189,local(16,50),1200)];
  const candidate={...batch("WO-328","VMC-01",96,local(11,40),1500,true),
    assigned:"",eligible:machines.map(m=>m.id),qty:48,cost:4800,revenue:10800};
  return {now,data,candidate,fleet:{running:true,machines,alerts:[]},
    history:{batches:[]},monitor:{plans:[]},equipment:{profiles:[]}};
}
