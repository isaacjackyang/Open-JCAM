// Index local shifts once for every machine and insertion trial. Dates advance
// by local calendar day, so a DST transition does not move the next opening.
function factoryScheduleCalendar(now,{start,end,week,buffer,shifts=[]}){
  const day=new Date(now),horizon=new Date(now);
  const limit=horizon.setFullYear(horizon.getFullYear()+10);
  const wait=Math.round(buffer*60000);
  const opens=[],closes=[],work=[];
  const windows=[{start,end},...shifts];
  let index=0;
  let total=0;
  day.setHours(12,0,0,0);
  // Grow only as far as the latest trial. Most edits touch a few shifts.
  function nextShift(){
    while(day.getTime()<limit+86400000){
      const weekday=(day.getDay()+6)%7;
      if(weekday>=week){day.setDate(day.getDate()+7-weekday);continue;}
      const w=windows[index++];
      const a=Math.max(now,new Date(day).setHours(0,w.start,0,0),closes.at(-1)??now);
      const b=Math.min(limit,new Date(day).setHours(0,w.end,0,0));
      if(index===windows.length){index=0;day.setDate(day.getDate()+1);}
      if(b<=a)continue;
      opens.push(a);closes.push(b);total+=b-a;work.push(total);
      return true;
    }
    return false;
  }
  function lowerBound(list,value){
    let lo=0,hi=list.length;
    while(lo<hi){
      const mid=(lo+hi)>>>1;
      if(list[mid]<value)lo=mid+1;else hi=mid;
    }
    return lo;
  }
  return (ready,minutes)=>{
    // A job may finish exactly at closing. The next one starts next shift.
    if(ready>=limit||!Number.isFinite(minutes))return null;
    while(!closes.length||closes.at(-1)<=ready)if(!nextShift())return null;
    const first=lowerBound(closes,ready+1);
    const start=Math.max(ready,opens[first]);
    const target=work[first]-(closes[first]-start)+Math.max(1,Math.round(minutes*60000));
    while(target>total)if(!nextShift())return null;
    const last=lowerBound(work,target),end=closes[last]-(work[last]-target);
    const delivery=end+wait;
    return delivery<=limit?{start,end,delivery}:null;
  };
}

// This is a capacity estimate only. The caller supplies the approved machine
// allow-list and availability. An insertion never migrates a queued order.
function factoryScheduleRun({now,settings,machines=[],jobs=[],candidate=null,resources}){
  const cfg={start:480,end:1020,week:5,buffer:0,penalty:0,...settings};
  const time=t=>Number.isSafeInteger(t)&&Math.abs(t)<=8640000000000000;
  const amount=n=>Number.isFinite(n)&&n>=0;
  const money=n=>n==null||amount(n)&&n<=1e12;
  const key=s=>typeof s==="string"&&s.trim()!=="";
  const valid=time(now)&&Number.isInteger(cfg.start)&&Number.isInteger(cfg.end)&&
    cfg.start>=0&&cfg.start<cfg.end&&cfg.end<=1440&&Number.isInteger(cfg.week)&&
    cfg.week>=5&&cfg.week<=7&&amount(cfg.buffer)&&amount(cfg.penalty);
  const slot=valid?factoryScheduleCalendar(now,cfg):null;
  const limits=slot&&Array.isArray(resources)?factoryResourceSlots({now,settings:cfg,resources,slot}):null;
  const equipment=new Map(),existing=new Set(),duplicates=new Set();
  for(const m of machines)if(key(m?.id))equipment.set(m.id,equipment.has(m.id)?null:m);
  // Reserving the active lot must succeed before we offer the machine to
  // anyone else, even when the remaining work exceeds the planning horizon.
  const reserved=new Map(machines.filter(m=>m?.wip).map(m=>[m.id,m.wip]));
  for(const j of jobs){
    if(existing.has(j?.id))duplicates.add(j?.id);
    existing.add(j?.id);
  }
  function validJob(j){
    return slot&&key(j?.id)&&!duplicates.has(j.id)&&Array.isArray(j.eligible)&&
      Number.isInteger(j.qty)&&j.qty>0&&Number.isFinite(j.minutes)&&j.minutes>0&&j.minutes<=525600&&
      amount(j.setup??0)&&(j.setup??0)<j.minutes&&time(j.ready??0)&&(j.due==null||time(j.due))&&
      money(j.cost)&&money(j.revenue)&&amount(j.penalty??cfg.penalty);
  }
  const failed=(j,machine,reason)=>({id:j?.id??null,machine,start:null,end:null,delivery:null,
    late:null,fee:null,cost:null,profit:null,minutes:null,reason});
  function place(j,id,free){
    const m=equipment.get(id);
    if(!m||m.blocked||reserved.has(id)&&(reserved.get(id)!==j.id||j===candidate))
      return failed(j,id,"unavailable");
    if(!amount(m.efficiency)||m.efficiency>1||!time(m.available??0)||m.rate!=null&&!amount(m.rate))
      return failed(j,id,"invalid");
    if(!m.efficiency)return failed(j,id,"capacity");
    const f=j.factors&&Object.hasOwn(j.factors,id)?j.factors[id]:null;
    const speed=f?.time??1,scale=f?.cost??1,setup=j.setup??0;
    if(!Number.isFinite(speed)||speed<=0||!amount(scale))return failed(j,id,"invalid");
    const adjusted=setup+(j.minutes-setup)*speed;
    // Some approved observations are elapsed occupancy, already including
    // interruptions. Do not charge the same downtime a second time.
    const minutes=f?.inclusive?Math.max(adjusted,j.minutes/m.efficiency):adjusted/m.efficiency;
    const ready=Math.max(now,m.available||now,j.ready||now,free??now);
    const period=limits?limits.place({job:j,machine:id,ready,minutes,wip:m.wip===j.id}):slot(ready,minutes);
    if(period?.reason)return {...failed(j,id,period.reason),...period};
    if(!period)return failed(j,id,"capacity");
    const late=j.due==null?null:Math.max(0,(period.delivery-j.due)/60000);
    const fee=late==null?0:Math.ceil(late/1440)*(j.penalty??cfg.penalty);
    const cost=m.rate==null||j.cost==null?null:j.cost*scale+minutes*m.rate/60;
    const profit=cost==null||j.revenue==null?null:j.revenue-cost-fee;
    if(!Number.isFinite(fee)||!moneyResult(cost)||!moneyResult(profit))return failed(j,id,"invalid");
    return {id:j.id,machine:id,...period,late,fee,cost,profit,minutes,reason:""};
  }
  function moneyResult(value){return value==null||Number.isFinite(value);}
  function choices(j,free,locked){
    const ids=Array.isArray(j?.eligible)?[...new Set(j.eligible.filter(key))]:[];
    const allowed=locked&&ids.includes(j.assigned)?[j.assigned]:ids;
    const ok=validJob(j)&&(locked||!existing.has(j.id));
    return allowed.map(id=>ok?place(j,id,free.get(id)):failed(j,id,"invalid"));
  }
  function rank(rows){
    // Use one comparable objective over all feasible machines. Incomplete
    // estimates must never win by implicitly charging a zero hourly rate.
    const priced=rows.every(r=>r.reason||r.cost!=null);
    const expense=r=>r.cost+r.fee+(r.loss??0);
    return rows.sort((a,b)=>{
      if(a.reason||b.reason)return Number(!!a.reason)-Number(!!b.reason);
      return Number(a.late>0)-Number(b.late>0)||
        (a.newLate??0)-(b.newLate??0)||
        (priced?expense(a)-expense(b):(a.loss??0)-(b.loss??0))||
        a.delivery-b.delivery||(a.affected??0)-(b.affected??0);
    });
  }
  function unplaced(j,rows){
    const invalid=!validJob(j)||rows.some(r=>r.reason==="invalid");
    return failed(j,null,invalid?"invalid":rows.some(r=>r.reason==="capacity")?"capacity":"unavailable");
  }
  // Stable partitions preserve confirmed FIFO order within each priority.
  const active=j=>reserved.get(j?.assigned)===j?.id&&!!j?.id;
  const rush=limits?[...jobs.filter(active),...jobs.filter(j=>!active(j)&&j?.rush)]:jobs.filter(j=>j?.rush);
  const ordered=rush.concat(jobs.filter(j=>!j?.rush&&(!limits||!active(j))));
  const index=candidate?.rush?rush.length:ordered.length;
  const base=[],free=new Map(),anchor=new Map();
  for(const [i,j] of ordered.entries()){
    const rows=rank(choices(j,free,true)),best=rows[0];
    if(limits&&best?.reason){
      const problem=rows.find(r=>r.reason==="resource")||best;
      if(problem.end&&active(j)){
        limits.commit(j,problem);
        free.set(problem.machine,problem.end);reserved.delete(problem.machine);
      }
      base.push(problem);continue;
    }
    if(!best||best.reason){base.push(unplaced(j,rows));continue;}
    if(limits){
      limits.commit(j,best);
      if(j.rush||active(j))free.set(best.machine,best.end);
      base.push(best);reserved.delete(best.machine);continue;
    }
    base.push(best);free.set(best.machine,best.end);reserved.delete(best.machine);
    if(i<index)anchor.set(best.machine,best.end);
  }
  if(!candidate)return {base,plan:base,options:[],impact:[]};
  if(limits)return factoryResourceCompare({now,settings:cfg,machines,resources,jobs:ordered,candidate,
    base,index,rank,valid:validJob(candidate)&&!existing.has(candidate.id),failed});

  const changes=new Map();
  function trial(row){
    const machine=row.machine;
    const reject=reason=>({...failed(candidate,machine,reason),delta:null,affected:null,newLate:null,loss:null});
    if(row.reason)return reject(row.reason);
    const impact=[];
    let tail=row.end,newLate=0,loss=0;
    for(let i=index;i<base.length;i++){
      const before=base[i];
      if(before.machine!==machine)continue;
      if(before.start>=tail)break; // Waiting for material absorbs the remaining delay.
      const after=place(ordered[i],machine,tail);
      if(after.reason)return reject(after.reason);
      const extra=after.fee-before.fee;
      if(before.late===0&&after.late>0)newLate++;
      impact.push({id:before.id,before,after,delay:(after.delivery-before.delivery)/60000,loss:extra});
      tail=after.end;loss+=extra;
    }
    changes.set(machine,impact);
    // Existing machine costs and revenues cancel, even when their absolute
    // values are unknown. Only extra penalties reduce the incremental profit.
    return {...row,delta:row.profit==null?null:row.profit-loss,affected:impact.length,newLate,loss};
  }
  const rows=choices(candidate,anchor,false),options=rank(rows.map(trial)),best=options[0];
  const impact=changes.get(best?.machine)??[];
  const moved=new Map(impact.map(change=>[change.id,change.after]));
  const plan=base.map(row=>moved.get(row.id)??row);
  const chosen=best&&!best.reason?rows.find(row=>row.machine===best.machine):unplaced(candidate,options);
  plan.splice(index,0,chosen);
  return {base,plan,options,impact};
}

// Compare a small set of dispatch rules on each fixed machine queue. Cross-
// machine slots remain in place, as do all in-process and confirmed rush jobs.
function factoryScheduleAlternative({now,settings,machines,jobs,base,resources}){
  if(!base?.length||base.length!==jobs.length||!base.some(r=>r.late>0))return null;
  if(Array.isArray(resources))return factoryResourceAlternative({now,settings,machines,jobs,base,resources});
  const byId=new Map(jobs.map(j=>[j.id,j])),before=new Map();
  const fleet=new Map(machines.map(m=>[m.id,m])),queues=new Map(),locked=[];
  for(const [i,r] of base.entries()){
    const job=byId.get(r.id),m=fleet.get(r.machine);
    if(r.reason||!m||m.blocked||!job?.eligible.includes(m.id)||before.has(r.id)||
        job.eligible.includes(job.assigned)&&job.assigned!==m.id)return null;
    before.set(r.id,r);
    locked.push({...job,assigned:m.id});
    if(!queues.has(m.id))queues.set(m.id,{free:Math.max(now,m.available||now),indices:[]});
    const queue=queues.get(m.id);
    if(job.rush)queue.free=r.end;
    else queue.indices.push(i);
  }
  const pending=[...queues.values()].filter(q=>q.indices.length>1&&q.indices.some(i=>base[i].late>0));
  if(!pending.length)return null;
  const due=(a,b)=>(a.due??Infinity)-(b.due??Infinity);
  const shorter=(a,b)=>before.get(a.id).minutes-before.get(b.id).minutes;
  const deadline=(a,b)=>due(a,b)||shorter(a,b);
  const daily=j=>j.due==null?0:j.penalty??settings?.penalty??0;
  const rules=[deadline,
    (a,b,free)=>Math.max(free,a.ready||now)-Math.max(free,b.ready||now)||deadline(a,b),
    (a,b)=>Number(a.due==null)-Number(b.due==null)||shorter(a,b)||due(a,b),
    (a,b)=>daily(b)-daily(a)||deadline(a,b)];
  function score(indices,trial){
    let late=0,fee=0,ms=0;
    for(const i of indices){
      const next=trial[i],old=before.get(next.id);
      if(next.reason||next.machine!==old.machine||old.late===0&&next.late>0)return null;
      late+=Number(old.late>0)-Number(next.late>0);
      fee+=old.fee-next.fee;
      ms+=Math.round((old.late??0)*60000)-Math.round((next.late??0)*60000);
    }
    return fee<0?null:{late,fee,ms};
  }
  const plan=base.slice(),tried=[locked];
  for(const rule of rules){
    const jobs=locked.slice();
    for(const {indices,free} of pending){
      const sorted=indices.map(i=>locked[i]).sort((a,b)=>rule(a,b,free));
      indices.forEach((position,i)=>{jobs[position]=sorted[i];});
    }
    if(tried.some(seq=>jobs.every((j,i)=>j===seq[i])))continue;
    tried.push(jobs);
    const trial=factoryScheduleRun({now,settings,machines,jobs}).base;
    // Disjoint queues can adopt different rules without changing each
    // other's start times. Compare each trial against the original promise.
    for(const q of pending){
      const s=score(q.indices,trial),best=q.best??{late:0,fee:0,ms:0};
      if(!s||(s.late-best.late||s.fee-best.fee||s.ms-best.ms)<=0)continue;
      q.best=s;
      for(const i of q.indices)plan[i]=trial[i];
    }
  }
  const changes=[];
  for(const after of plan){
    const old=before.get(after.id);
    if(old.start!==after.start||old.end!==after.end)changes.push({id:after.id,before:old,after});
  }
  if(!changes.length)return null;
  const lateBefore=base.filter(r=>r.late>0).length;
  const saved=key=>pending.reduce((sum,q)=>sum+(q.best?.[key]??0),0);
  return {plan,lateBefore,lateAfter:lateBefore-saved("late"),feeSaved:saved("fee"),
    minutesSaved:saved("ms")/60000,changes};
}
