// Finite reservations for one scheduling pass. Only commit changes demand.
// Occupancy is half-open [start, end). Material leaves stock permanently.
function factoryCapacity({now,settings,resources=[],slot}){
  const lines=new Map(),minute=60000,buffer=Math.round((settings?.buffer??0)*minute);
  const date=new Date(now),limit=date.setFullYear(date.getFullYear()+10);
  const key=n=>n.kind+":"+n.id;
  const line=capacity=>({capacity,total:capacity,events:[],cache:new Map(),consumer:""});
  function change(resource,at,qty,job=""){
    const points=resource.events;
    let lo=0,hi=points.length;
    while(lo<hi){
      const mid=(lo+hi)>>>1;
      if(points[mid].at<at)lo=mid+1;else hi=mid;
    }
    if(points[lo]?.at!==at)points.splice(lo,0,{at,delta:0,claim:"",release:""});
    const event=points[lo];
    event.delta+=qty;
    if(job)event[qty<0?"claim":"release"]=job;
    resource.cache.clear();
  }
  for(const r of resources){
    const resource=line(r.capacity);
    for(const receipt of r.receipts??[]){
      if(receipt.at<=now)resource.capacity+=receipt.qty;
      else change(resource,receipt.at,receipt.qty);
      resource.total+=receipt.qty;
    }
    lines.set(key(r),resource);
  }
  function commit(result){
    for(const b of result.bookings){
      const k=key(b);
      if(!lines.has(k))lines.set(k,line(0)); // An unlisted tool can already be in use.
      const resource=lines.get(k);
      change(resource,b.start,-b.qty,b.job);
      if(b.end==null){resource.total-=b.qty;resource.consumer=b.job;}
      else change(resource,b.end,b.qty,b.job);
    }
  }
  // Cache contiguous periods below each requested quantity. Combining all
  // changes at the same instant avoids phantom gaps at tool handover.
  function gaps(resource,qty){
    if(resource.cache.has(qty))return resource.cache.get(qty);
    const periods=[];
    let free=resource.capacity,open=null;
    function update(at,claim,release){
      if(free<qty){
        if(!open){
          open={start:at,end:Infinity,blocker:""};
          periods.push(open);
        }
        if(claim)open.blocker=claim;
      }else if(open){
        open.end=at;
        if(release)open.blocker=release;
        open=null;
      }
    }
    update(now);
    for(const e of resource.events){
      free+=e.delta;
      update(e.at,e.claim,e.release);
    }
    resource.cache.set(qty,periods);
    return periods;
  }
  function conflict(n,start,end){
    const periods=gaps(n.resource,n.qty);
    if(end==null){
      // Stock must still cover every previously promised future issue. A
      // receipt can close one shortage before a later reservation opens another.
      const last=periods.at(-1);
      return last?.end>start?last:null;
    }
    let lo=0,hi=periods.length;
    while(lo<hi){
      const mid=(lo+hi)>>>1;
      if(periods[mid].end<=start)lo=mid+1;else hi=mid;
    }
    return periods[lo]?.start<end?periods[lo]:null;
  }
  function place({job,machine,ready,minutes,wip=false}){
    const waits=new Map(),bookings=[],stages=[];
    const shared=[],heat=[],inspect=[];
    const note=(n,minutes,missing,until,blocker)=>{
      waits.set(key(n),{kind:n.kind,id:n.id,minutes,missing,until,blocker});
    };
    for(const need of job.needs??[]){
      if(wip&&need.kind==="material")continue;
      const group=need.kind==="heat"?heat:need.kind==="inspect"?inspect:shared;
      const qty=need.kind==="material"&&need.qty===0?job.qty:need.qty;
      const resource=lines.get(key(need))??line(0);
      const n={...need,qty,resource};
      group.push(n);
      // Report every missing supply even if an earlier stage also fails.
      if(qty>resource.total)note(n,0,qty-resource.total,null,resource.consumer);
    }
    function reserve(group,earliest,duration,continuous,active){
      let cursor=earliest,origin;
      while(true){
        const period=continuous?{start:cursor,end:cursor+Math.round(duration*minute)}:slot(cursor,duration);
        if(!period||period.end+buffer>limit)return {reason:"capacity"};
        const {start,end}=period;
        origin??=start;
        let next=start,short=false;
        const pending=[];
        for(const n of group){
          const {kind,id,qty}=n,from=active?now:start;
          let to=kind==="material"?null:end;
          if(kind==="operator"&&n.minutes>0&&n.minutes<duration)to=slot(start,n.minutes).end;
          const gap=conflict(n,from,to);
          if(gap&&active){
            // The operation has physically started. Record the shortfall
            // and hold its full demand, including any current overbooking.
            let free=n.resource.capacity;
            for(const e of n.resource.events){
              if(e.at>gap.start)break;
              free+=e.delta;
            }
            note(n,0,Math.min(qty,qty-free),Number.isFinite(gap.end)?gap.end:null,gap.blocker);
          }else if(gap){
            if(gap.end===Infinity){short=true;continue;}
            const until=continuous?gap.end:slot(gap.end,duration)?.start??gap.end;
            note(n,(until-origin)/minute,0,until,gap.blocker);
            next=Math.max(next,until);
          }
          pending.push({kind,id,qty,start:from,end:to,job:job.id,machine});
        }
        if(short)return {reason:"resource"};
        if(next>start){cursor=next;continue;}
        bookings.push(...pending);
        return {start,end};
      }
    }
    const cut=reserve(shared,Math.max(now,ready),minutes,false,wip);
    function reject(reason){
      const failed={reason,waits:[...waits.values()],bookings:[]};
      if(wip&&!cut.reason)return {...failed,...cut,delivery:null,bookings,stages};
      return failed;
    }
    if(cut.reason)return reject(cut.reason);
    let finish=cut.end;
    for(const n of [...heat,...inspect]){
      const part=reserve([n],finish,n.minutes,n.kind==="heat",false);
      if(part.reason)return reject(part.reason);
      stages.push({kind:n.kind,id:n.id,...part});
      finish=part.end;
    }
    return {...cut,delivery:finish+buffer,stages,waits:[...waits.values()],bookings};
  }
  return {place,commit};
}
