// A machine may be idle while the first queued lot waits for stock. Fit
// later work into that hole only when it can finish before the reservation.
// Rush and active lots retain the hard lower bound in factoryScheduleRun.
function factoryResourceSlots(input){
  const capacity=factoryCapacity(input),lanes=new Map();
  function place(trial){
    const lane=lanes.get(trial.machine);
    if(!lane||trial.wip)return capacity.place(trial);
    let ready=Math.max(trial.ready,lane.free);
    for(let i=0;;){
      const r=capacity.place({...trial,ready});
      if(!r||r.reason)return r;
      while(i<lane.rows.length&&lane.rows[i].end<=r.start)i++;
      const next=lane.rows[i];
      if(!next)return r;
      if(r.end<=next.start)return {...r,fillsGap:next.id};
      ready=next.end;i++;
    }
  }
  function commit(job,row){
    capacity.commit(row);
    let lane=lanes.get(row.machine);
    if(!lane){lane={free:input.now,rows:[]};lanes.set(row.machine,lane);}
    if(job.rush)lane.free=row.end;
    else{
      const next=lane.rows.findIndex(r=>r.start>=row.end);
      lane.rows.splice(next<0?lane.rows.length:next,0,{id:row.id,start:row.start,end:row.end});
      // Compact the occupied prefix, including overnight gaps.
      while(lane.rows.length&&lane.rows[0].start<=input.slot(lane.free,1)?.start)
        lane.free=lane.rows.shift().end;
    }
  }
  return {place,commit};
}

// A queue on machine A can delay a batch on B through a single vise, a
// shared operator or the inspection bench. Replay the whole shop per trial.
function factoryResourceCompare({now,settings,machines,resources,jobs,candidate,base,index,rank,valid,failed}){
  const ids=[...new Set(candidate.eligible??[])],results=new Map();
  const locked=jobs.map((j,i)=>base[i].reason?j:{...j,assigned:base[i].machine});
  const options=rank(ids.map(id=>{
    const reject=(reason,waits=[],displaced)=>({...failed(candidate,id,reason),waits,displaced,
      delta:null,loss:null,newLate:null,affected:null});
    if(!valid)return reject("invalid");
    const work=locked.slice();
    work.splice(index,0,{...candidate,eligible:[id],assigned:id});
    const plan=factoryScheduleRun({now,settings,machines,resources,jobs:work}).base;
    const rows=new Map(plan.map(r=>[r.id,r])),row=rows.get(candidate.id);
    if(!row||row.reason)return reject(row?.reason||"unavailable",row?.waits);
    const impact=[];
    let newLate=0,loss=0;
    for(const before of base){
      if(before.reason)continue;
      const after=rows.get(before.id);
      // The new lot must never silently consume the last material required
      // to fulfil an existing, previously feasible order.
      if(!after||after.reason)return reject("displaced",after?.waits,before.id);
      if(after.delivery<=before.delivery)continue;
      const extra=after.fee-before.fee;
      impact.push({id:before.id,before,after,loss:extra,delay:(after.delivery-before.delivery)/60000});
      if(before.late===0&&after.late>0)newLate++;
      loss+=extra;
    }
    results.set(id,{plan,impact});
    return {...row,delta:row.profit==null?null:row.profit-loss,affected:impact.length,newLate,loss};
  }));
  const win=results.get(options[0]?.machine);
  if(win)return {base,options,...win};
  const plan=base.slice();
  plan.splice(index,0,options.find(r=>r.reason==="displaced"||r.reason==="resource")||
    options[0]||failed(candidate,null,"unavailable"));
  return {base,plan,options,impact:[]};
}

// Shared resources make independent per-machine permutations unsafe. Rank
// complete replays and never splice rows taken from different feasible plans.
function factoryResourceAlternative({now,settings,machines,jobs,base,resources}){
  if(base.some(r=>r.reason))return null;
  const original=new Map(base.map(r=>[r.id,r])),byId=new Map(jobs.map(j=>[j.id,j]));
  const locked=base.map(r=>({...byId.get(r.id),assigned:r.machine}));
  const priority=locked.filter(j=>j.rush),regular=locked.filter(j=>!j.rush);
  const due=(a,b)=>(a.due??Infinity)-(b.due??Infinity);
  const short=(a,b)=>original.get(a.id).minutes-original.get(b.id).minutes;
  const rules=[(a,b)=>due(a,b)||short(a,b),(a,b)=>(a.ready||0)-(b.ready||0)||due(a,b),
    (a,b)=>short(a,b)||due(a,b),(a,b)=>(b.penalty??settings.penalty)-(a.penalty??settings.penalty)||due(a,b)];
  const lateBefore=base.filter(r=>r.late>0).length;
  let best=null;
  const tried=new Set([JSON.stringify(base.map(r=>r.id))]);
  for(const rule of rules){
    const queue=priority.concat(regular.slice().sort(rule)),key=JSON.stringify(queue.map(j=>j.id));
    if(tried.has(key))continue;
    tried.add(key);
    const plan=factoryScheduleRun({now,settings,machines,jobs:queue,resources}).base;
    const costs=new Map(),changes=[];
    let minutesSaved=0,lateAfter=0,feeSaved=0,invalid=false;
    for(const after of plan){
      const before=original.get(after.id);
      if(after.reason||before.machine!==after.machine||before.late===0&&after.late>0){invalid=true;break;}
      const delta=before.fee-after.fee;
      costs.set(after.machine,(costs.get(after.machine)||0)+delta);
      minutesSaved+=(before.late||0)-(after.late||0);feeSaved+=delta;
      if(after.late>0)lateAfter++;
      if(before.start!==after.start||before.end!==after.end||before.delivery!==after.delivery)
        changes.push({id:after.id,before,after});
    }
    if(invalid||!changes.length||[...costs.values()].some(v=>v<0))continue;
    if(((best?.lateAfter??lateBefore)-lateAfter||feeSaved-(best?.feeSaved??0)||
        minutesSaved-(best?.minutesSaved??0))>1e-7)
      best={plan,changes,lateBefore,lateAfter,minutesSaved,feeSaved};
  }
  return best;
}
