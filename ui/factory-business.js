// Read-only snapshot protocol. The local ledger advances once for the entire
// validated update. Neither a URL nor the host session key is accepted here.
function factoryBusinessImport(source,payload){
  const {now}=source;
  const bad=()=>{throw Error("營運資料格式或來源時間無效。");};
  function object(o,allowed){
    if(!o||Array.isArray(o)||typeof o!=="object"||Object.keys(o).some(k=>!allowed.includes(k)))bad();
  }
  object(payload,["version","asOf","warehouse","inbound","staff","orders",...Object.keys(factoryBusinessSchema)]);
  if(payload.version!==1||!Number.isSafeInteger(payload.asOf)||payload.asOf<=0||payload.asOf>now+60000||
     Object.keys(payload).length<=2)bad();
  const model=factoryResourceModel(source),copy=structuredClone(model.ledger);
  const b=copy.business??=factoryBusinessEmpty();
  if(b.asOf>=payload.asOf)throw Error("此批資料已同步或比現場版本舊。");
  b.asOf=payload.asOf;
  for(const key of Object.keys(factoryBusinessSchema))if(Object.hasOwn(payload,key))b[key]=structuredClone(payload[key]);
  const seen=new Set();
  for(const group of ["warehouse","staff","inbound","orders"]){
    if(!Object.hasOwn(payload,group))continue;
    if(!Array.isArray(payload[group])||payload[group].length>512)bad();
    for(const item of payload[group]){
      if(!item||typeof item.id!=="string"||!item.id)bad();
      const key=JSON.stringify([group,item.kind,item.id]);
      if(seen.has(key))bad();
      seen.add(key);
      if(group==="orders"){
        object(item,["id","qty","minutes","setup","due","ready","cost","revenue","eligible","penalty","needs","label"]);
        const j=copy.jobs.find(x=>x.id===item.id);
        const dispatch=model.registered.get(item.id);
        if(model.inProgress.has(item.id)||model.completed.has(item.id)||model.conflicts.has(item.id))bad();
        if(j||dispatch){
          const old=j??model.queue.find(x=>x.id===item.id);
          if(!old||["qty","minutes","setup","cost","eligible","needs"].some(k=>Object.hasOwn(item,k)&&
             JSON.stringify(item[k])!==JSON.stringify(old[k])))throw Error("既有工單的製程資料不同，請先核對。");
          const next={...old,...structuredClone(item)};
          if(j)Object.assign(j,next);else copy.jobs.push(next);
        }else{
          copy.jobs.push({qty:1,setup:0,ready:0,cost:null,revenue:null,due:null,label:"",penalty:copy.settings.penalty,
            ...structuredClone(item),assigned:"",rush:false,job:"",source:"manual"});
        }
        continue;
      }
      const kind=item.kind;
      if(group==="inbound")object(item,["kind","id","receipts"]);
      else{
        object(item,["kind","id","capacity"]);
        if((group==="staff")!==(kind==="operator"))bad();
      }
      const stocks=copy.resources??=[];
      let r=stocks.find(x=>x.kind===kind&&x.id===item.id);
      if(!r){r={kind,id:item.id,capacity:0,receipts:[]};stocks.push(r);}
      if(group==="inbound"){
        if(!Array.isArray(item.receipts)||item.receipts.some(x=>!x||x.at<=payload.asOf))bad();
        r.receipts=structuredClone(item.receipts);
      }else{
        // Physical counts at the snapshot already include earlier receipts.
        r.capacity=item.capacity;r.receipts=r.receipts.filter(a=>a.at>payload.asOf);
      }
    }
  }
  return factoryScheduleCheck(copy);
}
function factoryBusinessReport(source){
  const {data,history,now,fleet}=source,config=data.business??factoryBusinessEmpty();
  const model=factoryResourceModel(source),settings=data.settings;
  const input={jobs:model.jobs,machines:model.machines,resources:model.resources,settings,now};
  const plan=factoryScheduleRun(input).base;
  const rowMap=new Map(plan.map(r=>[r.id,r]));
  const sales=new Map(config.sales.map(s=>[s.id,s]));
  const quality=new Map(config.quality.map(r=>[r.id,r]));
  const tools=new Map(config.tools.map(t=>[t.id,{...t,observed:0,planned:0,first:null,jobs:[],unknown:0}]));
  const detail=[],groups=new Map();
  const money=n=>Number.isFinite(n)&&n>=0;
  const toolFor=t=>{
    if(!tools.has(t.id))tools.set(t.id,{id:t.id,life:t.life_min??null,used:null,since:0,reserve:0,observed:0,planned:0,first:null,jobs:[],unknown:0});
    return tools.get(t.id);
  };
  const matched=new Set();
  for(const batch of history.batches){
    const a=batch.actual;
    if(!a||batch.demo||!Number.isInteger(a.qty)||a.qty<1)continue;
    const sale=sales.get(batch.id),q=quality.get(batch.id);
    const at=Date.parse(a.finished_at??batch.at);
    const revenue=sale?.received??(money(batch.baseline?.price)&&money(a.good)?batch.baseline.price*a.good:null);
    const profit=money(revenue)&&money(a.total)?revenue-a.total:null;
    const customer=sale?.customer||"";
    const reject=Number.isInteger(a.qty)&&Number.isInteger(a.good)&&a.qty>=a.good?a.qty-a.good:null;
    const item={id:batch.id,customer,at,qty:a.qty,good:a.good,reject,revenue,profit,total:a.total,
      estimated:sale?.received==null||Object.values(a.sources??{}).includes("estimated"),
      drawing:batch.drawing||"",work:a.tracking?.workOrder||"",machine:a.tracking?.device||batch.machine||"",
      code:q?.code||"",tool:q?.tool||a.tools?.map(x=>x.id).join(", ")||"",operator:q?.operator||"",defects:q?.defects};
    detail.push(item);matched.add(batch.id);
    if(!groups.has(customer))groups.set(customer,{customer,batches:0,priced:0,estimated:0,revenue:0,profit:0,bad:0,qty:0});
    const g=groups.get(customer);g.batches++;
    if(reject!=null){g.bad+=reject;g.qty+=a.qty;}
    if(profit!=null){g.revenue+=revenue;g.profit+=profit;g.priced++;if(item.estimated)g.estimated++;}
    for(const t of a.tools??[]){
      const x=toolFor(t);
      if(x.since&&at>x.since&&money(t.minutes))x.observed+=t.minutes;
    }
  }
  for(const j of model.jobs){
    const q=model.sources.get(j.id)?.baseline;
    const seen=new Set();
    for(const t of q?.tools??[]){
      const x=toolFor(t);seen.add(t.id);
      if(money(t.minutes))x.planned+=t.minutes*j.qty;else x.unknown++;
      x.jobs.push(j.id);
      const at=rowMap.get(j.id)?.start;
      if(at)x.first=Math.min(x.first??Infinity,at);
    }
    for(const n of j.needs??model.demand(j))if(n.kind==="tool"&&!seen.has(n.id)){
      const x=toolFor(n);x.unknown++;x.jobs.push(j.id);
    }
  }
  for(const x of tools.values()){
    x.left=money(x.used)&&x.life>0?Math.max(0,x.life-x.used-x.observed):null;
    x.spares=x.left==null?null:Math.ceil(Math.max(0,x.planned-x.left)/x.life)+x.reserve;
    x.expired=x.left===0;
  }
  for(const q of config.quality)if(!matched.has(q.id))detail.push({...q,reject:null,at:0,unmatched:true});
  const services=model.machines.map(m=>{
    const rule=config.service.find(s=>s.id===m.id),live=m.live;
    const meter=money(live?.active_ms)?live.active_ms/3600000:null;
    const balance=rule&&meter!=null&&meter>=rule.last?rule.interval-meter+rule.last:null;
    const events=(fleet?.alerts??[]).filter(a=>a.machine===m.id&&!a.resolved);
    const jobs=plan.filter(r=>r.machine===m.id&&!r.reason).sort((a,b)=>a.start-b.start);
    let remaining=balance,hit=null;
    if(balance!=null)for(const r of jobs){
      remaining-=r.minutes*m.efficiency/60;
      if(remaining<=0){hit=r;break;}
    }
    let gap=now;
    if(rule)for(const r of jobs){
      if(gap+rule.duration*60000<=r.start)break;
      gap=Math.max(gap,r.end);
    }
    return {id:m.id,meter,balance,hit:hit?.id,alarm:!!live?.alarm||events.length>0,
      stops:live?.stops,events:events.length,until:rule?.until,gap:rule?gap:null,duration:rule?.duration};
  });
  const requested=new Map();
  // Recover demand dates even for lots currently blocked by missing stock.
  const nominal=factoryScheduleRun({...input,resources:undefined}).base;
  const earliest=new Map(nominal.map(r=>[r.id,r.start]));
  const demand=(n,j,qty,at)=>{
    const key=JSON.stringify([n.kind,n.id]);
    if(!requested.has(key))requested.set(key,{kind:n.kind,id:n.id,claims:[]});
    requested.get(key).claims.push({id:j.id,qty,at,penalty:j.penalty??0,due:j.due,delivery:rowMap.get(j.id)?.delivery});
  };
  for(const j of model.jobs){
    if(model.inProgress.has(j.id))continue;
    const r=rowMap.get(j.id);
    const at=earliest.get(j.id)??Math.max(j.ready||0,now);
    for(const n of j.needs??model.demand(j)){
      if(n.kind==="material")demand(n,j,n.qty||j.qty,at);
      if(["fixture","tool"].includes(n.kind)){
        demand(n,j,n.qty,r?.start??at);
      }
    }
  }
  for(const x of tools.values())if(x.spares){
    const j={id:x.jobs[0]||x.id};
    demand({id:x.id,kind:"tool"},j,x.spares+1,x.first??now);
  }
  const purchases=[];
  // Bound full solver reruns for large ERP imports. A missing economic
  // comparison stays unknown. Quantities are computed for every item.
  let trials=0;
  for(const group of requested.values()){
    const {id,kind}=group;
    const stock=model.resources?.find(r=>r.id===id&&r.kind===kind);
    const receipts=(stock?.receipts??[]).slice().sort((a,b)=>a.at-b.at);
    const supplier=config.suppliers.find(s=>s.id===id&&s.kind===kind);
    let available=stock?.capacity??0,used=0,short=0,first=null,i=0;
    for(const claim of group.claims.sort((a,b)=>a.at-b.at)){
      while(i<receipts.length&&receipts[i].at<=claim.at)available+=receipts[i++].qty;
      used=kind==="material"?used+claim.qty:Math.max(used,claim.qty);
      if(used>available+short){
        first??=claim.at;short=used-available;
      }
    }
    if(!short)continue;
    const future=receipts.slice(i).reduce((n,r)=>n+r.qty,0);
    const net=Math.max(0,used-available-future);
    // If a later committed receipt covers demand, expedite the difference
    // instead of silently recommending a duplicate purchase.
    const count=supplier&&net?Math.ceil(Math.max(net,supplier.minimum)/supplier.pack)*supplier.pack:net;
    const last=first-(supplier?.lead??0)*86400000;
    const scenarios=[];
    if(supplier&&count){
      for(const [days,price,fast] of [[supplier.lead,supplier.price,false],[supplier.express,supplier.rushPrice,true]]){
        if(price==null)continue;
        const arrival=now+Math.round(days*86400000);
        const resources=structuredClone(model.resources??[]);
        let r=resources.find(x=>x.id===id&&x.kind===kind);
        if(!r){r={kind,id,capacity:0,receipts:[]};resources.push(r);}
        r.receipts.push({qty:count,at:arrival});
        const trial=++trials<=24?factoryScheduleRun({...input,resources}).base:null;
        const known=!model.issues.length&&trial?.every(r=>!r.reason&&r.late!=null);
        const cost=price*count,fee=known?trial.reduce((v,r)=>v+r.fee,0):null;
        scenarios.push({fast,arrival,cost,fee,total:known?cost+fee:null});
      }
    }
    scenarios.sort((a,b)=>(a.total??Infinity)-(b.total??Infinity));
    purchases.push({id,kind,used,short,first,net,count,expedite:Math.max(0,short-count),last:supplier?last:null,
      orders:[...new Set(group.claims.map(c=>c.id))],
      vendor:supplier?.vendor,scenarios,unlisted:!stock});
  }
  return {model,plan,now,input,config,purchases:purchases.sort((a,b)=>(a.last??a.first)-(b.last??b.first)),
    services,tools:[...tools.values()],detail:detail.sort((a,b)=>b.at-a.at),customers:[...groups.values()].sort((a,b)=>b.profit-a.profit)};
}

function factoryBusinessDemo(){
  const src=factoryResourceDemo(),{now,data}=src;
  const hour=3600000;
  const last=data.jobs.at(-1);
  Object.assign(last,{assigned:"",eligible:["VMC-01","VMC-02","VMC-03"],minutes:315,due:now+10*hour});
  data.resources.find(r=>r.id==="S45C").receipts=[{at:now+6*hour,qty:12}];
  for(const r of data.resources)if(["M8","5X"].includes(r.id))r.capacity=1;
  const done=(id,good,total,tool,minutes)=>({id,at:new Date(now-2*hour).toISOString(),
    drawing:"MC-120",baseline:{price:310},actual:{qty:40,good,total,tools:[{id:tool,minutes}],
      tracking:{device:"VMC-01",workOrder:id},finished_at:new Date(now-hour).toISOString()}});
  src.history.batches=[done("B-718",38,8700,"D10",45),done("B-722",40,7400,"M8",15)];
  data.business={asOf:0,
    suppliers:[{kind:"material",id:"S45C",vendor:"Steel-01",lead:2,pack:4,minimum:8,price:46,express:.1,rushPrice:62},
      {kind:"tool",id:"D10",vendor:"Cut-02",lead:4,pack:2,minimum:2,price:320,express:1,rushPrice:390}],
    tools:[{id:"D10",life:120,used:80,reserve:1,since:now-24*hour},{id:"M8",life:180,used:60,reserve:0,since:now-24*hour}],
    service:[{id:"VMC-01",interval:10,last:0,duration:45,until:0}],
    sales:[{id:"B-718",customer:"A-01",received:11780,externalCost:null,externalHours:null},
      {id:"B-722",customer:"B-02",received:12000,externalCost:null,externalHours:null},
      {id:last.id,customer:"A-01",received:null,externalCost:8200,externalHours:9}],
    quality:[{id:"B-718",code:"QC-02",tool:"D10",operator:"OP-03",defects:2}]};
  return src;
}
