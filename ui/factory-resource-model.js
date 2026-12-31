// Suggested requirements describe what is needed, never what is available.
// Include stock dimensions to keep blanks of the same alloy separate.
function factoryResourceHints(batch){
  const rows=[],seen=new Set();
  function include(kind,id,qty){
    if(typeof id!=="string"||!id.trim())return;
    id=id.trim();
    const key=kind+":"+id;
    if(!seen.has(key)){
      rows.push({kind,id,qty,minutes:0});
      seen.add(key);
    }
  }
  const sig=batch?.signature,material=batch?.material?.trim()||sig?.material?.trim();
  if(material){
    const spec=sig?.dimensions?.length===3?[sig.stock,sig.dimensions.join("×")].filter(Boolean).join(" "):"";
    include("material",material+(spec?" · "+spec:""),0);
  }
  for(const t of batch?.baseline?.tools??[])include("tool",t.id,1);
  return rows;
}
function factoryResourceDemand(j,defaults,batch){
  if(j.needs)return j.needs;
  const exact=j.hints??factoryResourceHints(batch);
  const seen=new Set(exact.map(n=>n.kind+":"+n.id));
  const material=exact.some(n=>n.kind==="material");
  return exact.concat((defaults??[]).filter(n=>!(n.kind==="material"&&material)&&!seen.has(n.kind+":"+n.id)));
}
function factoryResourceModel(src){
  const model=factorySchedulePrepare(src),{data,now}=src;
  for(const item of data.business?.service??[]){
    const m=model.find(item.id);
    if(m&&!m.wip&&item.until>now)m.available=Math.max(m.available,item.until);
  }
  model.ledger=data;
  model.demand=j=>factoryResourceDemand(j,data.defaults,model.sources.get(j.id)??model.registered.get(j.id)?.base);
  if(!Array.isArray(data.resources))return model;
  model.queue=model.queue.map(j=>{
    if(j.source!=="dispatch"||j.hints||j.needs)return j;
    const hints=factoryResourceHints(model.sources.get(j.id));
    return hints.length&&hints.length<=64?{...j,hints}:j;
  });
  const enrich=model.enrich;
  model.enrich=j=>({...enrich(j),needs:model.demand(j)});
  model.jobs=model.jobs.map(j=>({...j,needs:model.demand(j)}));
  const resources=structuredClone(data.resources);
  // Retire only persisted, matched completions. The reduced planning balance
  // and removal of those rows are saved under the SAME ledger revision.
  function reserve(pool,j,kinds,permanent=false){
    for(const n of model.demand(j)){
      if(!kinds.includes(n.kind))continue;
      const r=pool.find(x=>x.kind===n.kind&&x.id===n.id);
      if(!r)continue;
      let qty=n.qty||j.qty;
      const take=Math.min(qty,r.capacity);
      qty-=take;r.capacity-=take;
      for(const receipt of r.receipts.slice().sort((a,b)=>a.at-b.at)){
        if(!qty||permanent&&receipt.at>now)break;
        const used=Math.min(qty,receipt.qty);
        receipt.qty-=used;qty-=used;
      }
      r.receipts=r.receipts.filter(x=>x.qty>0);
    }
  }
  const retired=data.jobs.filter(j=>model.closed.has(j.id));
  for(const j of retired)reserve(resources,j,["material"],true);
  if(retired.length){
    model.retired=retired.length;
    model.ledger={...data,jobs:data.jobs.filter(j=>!model.closed.has(j.id)),resources};
  }
  model.resources=structuredClone(resources);
  // Active batches have already been issued their blanks. Their machining
  // resources are handled by the solver. Hold resources for interrupted lots
  // when the stream gives us no safe estimate of their release.
  for(const j of model.queue)if(model.inProgress.has(j.id)){
    const active=model.jobs.some(x=>x.id===j.id);
    reserve(model.resources,j,active?["material"]:["material","tool","fixture","operator"]);
  }
  return model;
}
function factoryResourceDemo(){
  const src=factoryScheduleDemo(),data=src.data;
  delete src.candidate;
  const at=(h,m=0)=>new Date(2026,5,1,h,m).getTime();
  data.settings.buffer=15;
  src.fleet.machines.forEach(m=>{m.status="stopped";m.stop_ms=0;});
  const pool=(kind,id,capacity=1,receipts=[])=>({kind,id,capacity,receipts});
  const need=(kind,id,minutes=0,qty=1)=>({kind,id,minutes,qty});
  const material=need("material","6061-T6",0,0),tool=need("tool","D10"),vise=need("fixture","V-150");
  const staff=need("operator","CNC",30),inspect=need("inspect","CMM",40);
  data.resources=[pool("material","6061-T6",20,[{at:at(10),qty:20}]),pool("tool","D10"),
    pool("fixture","V-150"),pool("operator","CNC"),pool("heat","HT-1"),pool("inspect","CMM"),
    pool("material","S45C",8),pool("tool","M8",0),pool("operator","5X",0)];
  data.defaults=[staff,inspect];
  const job=(id,m,minutes,due,needs,qty=20)=>({...data.jobs[0],id,minutes,due,rush:false,qty,
    eligible:["VMC-0"+m],assigned:"VMC-0"+m,needs});
  data.jobs=[
    job("WO-401",1,90,at(13),[material,tool,vise,staff,need("heat","HT-1",120),inspect]),
    job("WO-402",2,60,at(13),[material,tool,vise,staff,need("heat","HT-1",60),inspect]),
    job("WO-403",2,45,at(11),[staff,need("inspect","CMM",25)]),
    job("WO-404",3,60,at(12),[tool,vise,staff,need("inspect","CMM",50)]),
    job("WO-405",3,75,at(15),[need("material","S45C",0,0),need("tool","M8"),need("operator","5X"),inspect])
  ];
  return src;
}
