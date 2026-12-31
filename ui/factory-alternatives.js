// Every alternative is a fresh whole-plant reservation pass. Never edit the
// report, its jobs or its ledger, and never migrate another order to make a
// proposal look feasible.
function factoryBusinessCompare(report,jobId,extraCostHr=0){
  const {input,model={},config={},plan}=report;
  const {machines,jobs,settings,now}=input;
  const order=jobs.find(j=>j.id===jobId);
  const before=new Map(plan.map(r=>[r.id,r])),original=before.get(jobId);
  if(!order||!original)return [];
  const results=[],minute=60000;
  const fixed=j=>j.locked||j.rush||j.assigned||j.source==="dispatch"||
    model.registered?.has(j.id)||model.inProgress?.has(j.id)||model.conflicts?.has(j.id)||
    machines.some(m=>m.wip===j.id);
  const locked=new Set(jobs.filter(fixed).map(j=>j.id));
  const frozen=jobs.map(j=>{
    const r=before.get(j.id);
    return r&&!r.reason?{...j,assigned:r.machine}:j;
  });
  const last=settings.shifts?.at(-1)?.end??settings.end;
  const extended=Math.min(1440,last+120);
  const finite=x=>Number.isFinite(x)?x:null;
  // Only occupied minutes in the additional window are billable. Advancing
  // by local dates avoids charging nights, lunch breaks and weekends.
  function extra(start,end){
    const d=new Date(start);
    d.setHours(12,0,0,0);
    let ms=0;
    while(true){
      const a=new Date(d).setHours(0,last,0,0);
      if(a>=end)break;
      if((d.getDay()+6)%7<settings.week){
        const b=new Date(d).setHours(0,extended,0,0);
        ms+=Math.max(0,Math.min(end,b)-Math.max(start,a));
      }
      d.setDate(d.getDate()+1);
    }
    return ms/minute;
  }
  function assess(kind,machine,rows,parts){
    const target=parts.every(p=>p&&!p.reason&&Number.isFinite(p.delivery));
    const delivery=target?Math.max(...parts.map(p=>p.delivery)):null;
    const late=delivery==null||order.due==null?null:Math.max(0,(delivery-order.due)/minute);
    // A split is one commercial order, with one delivery and one penalty.
    let fee=late==null?null:Math.ceil(late/1440)*(order.penalty??settings.penalty??0);
    let blocked=target?0:1,delayed=0,newLate=0,cost=0,revenue=0,extraMinutes=0;
    const map=new Map(rows.map(r=>[r.id,r]));
    for(const j of jobs){
      if(revenue!=null)revenue=j.revenue==null?null:revenue+j.revenue;
      if(j.id===jobId)continue;
      const a=before.get(j.id),b=map.get(j.id);
      if(!a||!b)return;
      if(locked.has(j.id)&&(a.machine!==b.machine||a.start!==b.start||a.end!==b.end||
        a.delivery!==b.delivery||a.reason!==b.reason))return;
      if(a.machine&&!a.reason&&!b.reason&&a.machine!==b.machine)return;
      if(b.reason||b.delivery==null)blocked++;
      if(!a.reason&&!b.reason){
        if(b.delivery>a.delivery)delayed++;
        if(a.late===0&&b.late>0)newLate++;
      }
      if(fee!=null)fee=b.fee==null||b.late==null?null:fee+b.fee;
    }
    for(const row of rows){
      if(cost!=null)cost=row.cost==null?null:cost+row.cost;
      if(kind==="overtime"&&!row.reason){
        extraMinutes+=extra(row.start,row.end);
        for(const s of row.stages??[])if(s.kind==="inspect")extraMinutes+=extra(s.start,s.end);
      }
    }
    if(kind==="overtime"&&cost!=null&&extraMinutes>0)
      cost=Number.isFinite(extraCostHr)&&extraCostHr>=0?cost+extraMinutes*extraCostHr/60:null;
    if(blocked)cost=fee=null;
    cost=finite(cost);fee=finite(fee);
    const profit=revenue==null||cost==null||fee==null?null:finite(revenue-cost-fee);
    const value={kind,machine:machine??"",delivery,late,fee,cost,profit,delayed,blocked,extraMinutes};
    results.push({value,newLate});
  }
  assess("base",original.machine,plan,[original]);
  if(!locked.has(jobId)){
    const run=(work,calendar=settings)=>factoryScheduleRun({...input,jobs:work,settings:calendar,candidate:null}).base;
    const replace=parts=>frozen.flatMap(j=>j.id===jobId?parts:[j]);
    const eligible=[...new Set(order.eligible)].filter(id=>machines.some(m=>m.id===id&&!m.blocked));
    const primary=original.machine;
    if(extended>last){
      const shifts=settings.shifts;
      const calendar=shifts?.length?
        {...settings,shifts:[...shifts.slice(0,-1),{...shifts.at(-1),end:extended}]}:
        {...settings,end:extended};
      const rows=run(frozen,calendar),row=rows.find(r=>r.id===jobId);
      assess("overtime",row?.machine,rows,[row]);
    }
    const sale=config.sales?.find(s=>s.id===jobId);
    if(Number.isFinite(sale?.externalHours)&&sale.externalHours>=0){
      const delivery=Math.max(now,order.ready||0)+Math.round((sale.externalHours*60+(settings.buffer??0))*minute);
      if(Number.isSafeInteger(delivery)&&delivery<=new Date(now).setFullYear(new Date(now).getFullYear()+10)){
        const vendor={id:jobId,delivery,cost:sale.externalCost??null};
        assess("external","",[...run(replace([])),vendor],[vendor]);
      }
    }
    // Keep the original machine for one half. A separate setup, fixture,
    // operator and downstream reservation is required for each sublot.
    let suffix=jobId+"#2";
    while(before.has(suffix))suffix+="#";
    function sublot(id,machine,qty,first){
      const ratio=qty/order.qty,setup=order.setup??0;
      const needs=order.needs?.map(n=>{
        if(n.kind!=="material"||!n.qty)return n;
        const left=Math.max(1,Math.min(n.qty-1,Math.round(n.qty*Math.ceil(order.qty/2)/order.qty)));
        return {...n,qty:first?left:n.qty-left};
      });
      return {...order,id,qty,needs,assigned:machine,eligible:[machine],
        minutes:setup+(order.minutes-setup)*ratio,
        cost:order.cost==null?null:order.cost*ratio,revenue:order.revenue==null?null:order.revenue*ratio};
    }
    for(const id of eligible){
      if(id===primary)continue;
      const rows=run(replace([{...order,assigned:id,eligible:[id]}]));
      assess("route",id,rows,[rows.find(r=>r.id===jobId)]);
      if(order.qty<2||!eligible.includes(primary)||order.needs?.some(n=>n.kind==="material"&&n.qty===1))continue;
      const parts=[sublot(jobId,primary,Math.ceil(order.qty/2),true),sublot(suffix,id,Math.floor(order.qty/2),false)];
      const split=run(replace(parts));
      assess("split",primary+" + "+id,split,parts.map(p=>split.find(r=>r.id===p.id)));
    }
  }
  // No unknown cost or undated order becomes a fictitious zero-cost winner.
  return results.sort((a,b)=>{
    const x=a.value,y=b.value;
    return x.blocked-y.blocked||a.newLate-b.newLate||
      Number(x.delivery==null)-Number(y.delivery==null)||
      Number(x.late>0)-Number(y.late>0)||Number(x.profit==null)-Number(y.profit==null)||
      Number(x.cost==null)-Number(y.cost==null)||
      (x.profit!=null&&y.profit!=null?y.profit-x.profit:0)||x.delayed-y.delayed||
      (x.delivery??Infinity)-(y.delivery??Infinity);
  }).map(r=>r.value);
}
