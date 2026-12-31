// One bounded queue per workbench, independent of observation and quotation history.
const factoryScheduleKey="open-jcam.factory.schedule.v1";
function factoryScheduleEmpty(){
  return {revision:0,jobs:[],settings:{start:480,end:1020,week:5,buffer:0,penalty:0},machines:[]};
}
const factoryBusinessSchema={
  suppliers:["kind","id","vendor","lead","pack","minimum","price","express","rushPrice"],
  tools:["id","life","used","reserve","since"],
  service:["id","interval","last","duration","until"],
  sales:["id","customer","received","externalCost","externalHours"],
  quality:["id","code","tool","operator","defects"]
};
function factoryBusinessEmpty(){
  return {asOf:0,suppliers:[],tools:[],service:[],sales:[],quality:[]};
}
function factoryScheduleCheck(data){
  const invalid=()=>{throw Error("排程資料格式無效。");};
  function fields(value,keys,optional=[]){
    const has=key=>Object.prototype.propertyIsEnumerable.call(value,key);
    if(!value||typeof value!=="object"||Array.isArray(value)||!keys.every(has)||
      Reflect.ownKeys(value).length!==keys.length+optional.filter(has).length)invalid();
  }
  function list(items,limit){
    if(!Array.isArray(items)||items.length>limit||Reflect.ownKeys(items).length!==items.length+1)invalid();
    return items;
  }
  const text=(s,max=180)=>typeof s==="string"&&s.trim()===s&&[...s].length<=max&&
    !/[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(s);
  function unique(id,ids){
    if(!text(id)||!id||ids.has(id))invalid();
    ids.add(id);
  }
  const integer=(v,min,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
  const amount=(v,max)=>Number.isFinite(v)&&v>=0&&v<=max;
  function resource(row,seen){
    const {kind,id}=row;
    if(!["tool","fixture","material","operator","heat","inspect"].includes(kind)||
      !text(id,128)||!id||/[\u202a-\u202e\u2066-\u2069]/u.test(id))invalid();
    const key=kind+":"+id;
    if(seen.has(key))invalid();
    seen.add(key);
  }
  // Unlisted resources are shortages, so keep their requirements intact.
  function needs(rows){
    const seen=new Set();
    for(const r of list(rows,64)){
      fields(r,["kind","id","qty","minutes"]);
      resource(r,seen);
      const timed=r.kind==="heat"||r.kind==="inspect";
      if(!integer(r.qty,r.kind==="material"?0:1,1e7)||
        !integer(r.minutes,timed?1:0,timed||r.kind==="operator"?525600:0))invalid();
    }
  }
  fields(data,["revision","settings","machines","jobs"],["resources","defaults","business"]);
  if(Object.hasOwn(data,"business")){
    const b=data.business;
    fields(b,["asOf",...Object.keys(factoryBusinessSchema)]);
    if(!integer(b.asOf,0))invalid();
    for(const [group,keys] of Object.entries(factoryBusinessSchema)){
      const used=new Set();
      for(const r of list(b[group],512)){
        fields(r,keys);
        const id=JSON.stringify([r.kind,r.id]);
        if(!r.id||used.has(id))invalid();
        used.add(id);
        for(const k of keys){
          const v=r[k];
          if(k==="kind"){if(!["tool","fixture","material"].includes(v))invalid();}
          else if(["id","vendor","customer","code","tool","operator"].includes(k)){if(!text(v))invalid();}
          else if(["until","since"].includes(k)){if(!integer(v,0))invalid();}
          else if(["minimum","pack","defects","reserve"].includes(k)){if(!integer(v,["pack","minimum"].includes(k)?1:0,1e7))invalid();}
          else if(["life","interval","duration"].includes(k)){if(!amount(v,1e9)||v<=0)invalid();}
          else if(["lead","express"].includes(k)){if(!amount(v,3650))invalid();}
          else if(!(["price","rushPrice","received","externalCost","externalHours"].includes(k)&&v===null)&&!amount(v,1e12))invalid();
        }
      }
    }
  }
  if(Object.hasOwn(data,"resources")){
    const seen=new Set();
    for(const r of list(data.resources,256)){
      fields(r,["kind","id","capacity","receipts"]);
      resource(r,seen);
      if(!integer(r.capacity,0,1e7))invalid();
      for(const entry of list(r.receipts,32)){
        fields(entry,["at","qty"]);
        if(!integer(entry.at,1)||!integer(entry.qty,1,1e7))invalid();
      }
    }
  }
  if(Object.hasOwn(data,"defaults"))needs(data.defaults);
  const s=data.settings;
  fields(s,["start","end","week","buffer","penalty"],["shifts"]);
  if(Object.hasOwn(s,"shifts")){
    let end=s.end;
    if(!list(s.shifts,2).length)invalid();
    for(const w of s.shifts){
      fields(w,["start","end"]);
      if(!integer(w.start,end,1439)||!integer(w.end,w.start+1,1440))throw Error("班別必須依時間排列且不可重疊。");
      end=w.end;
    }
  }
  if(!integer(data.revision,0)||!integer(s.start,0,1440)||!integer(s.end,0,1440)||s.start>=s.end||
    !integer(s.week,5,7)||!integer(s.buffer,0,43200)||!amount(s.penalty,1e9))invalid();

  const machines=new Set(),jobs=new Set();
  for(const m of list(data.machines,64)){
    fields(m,["id","rate"]);
    unique(m.id,machines);
    if(!amount(m.rate,1e9))invalid();
  }
  for(const j of list(data.jobs,256)){
    fields(j,["id","label","eligible","assigned","minutes","qty","setup","cost","revenue","due",
      "ready","penalty","source","job","rush"],["needs","hints"]);
    if(Object.hasOwn(j,"needs"))needs(j.needs);
    if(Object.hasOwn(j,"hints"))needs(j.hints);
    unique(j.id,jobs);
    // Some eligible IDs are discovered from the live fleet without a manual rate override.
    const allowed=new Set();
    for(const id of list(j.eligible,64))unique(id,allowed);
    if(!allowed.size||(j.assigned!==""&&!allowed.has(j.assigned))||!text(j.label)||
      !amount(j.minutes,525600)||!j.minutes||!integer(j.qty,1,1e7)||!amount(j.setup,j.minutes)||j.setup>=j.minutes||
      ![j.cost,j.revenue].every(v=>v===null||amount(v,1e12))||(j.due!==null&&!integer(j.due,1))||
      !integer(j.ready,0)||!amount(j.penalty,1e9)||!["manual","quote","dispatch"].includes(j.source)||
      typeof j.job!=="string"||(j.job!==""&&!/^[a-f0-9]{64}$/.test(j.job))||typeof j.rush!=="boolean")invalid();
  }
  if(new TextEncoder().encode(JSON.stringify(data)).length>4*1024*1024)throw Error("排程資料超過 4 MB。");
  return data;
}

async function factoryScheduleIO(update){
  const bridge=document.querySelector('meta[name="axiscam-step"]');
  // Snapshot before waiting for a lock, even if the editor keeps changing.
  const body=update===undefined?undefined:JSON.stringify(factoryScheduleCheck(update));
  const conflict=()=>{throw Error("排程已變更，請重新讀取。");};
  if(bridge){
    const res=await fetch("/factory-schedule",{method:body?"POST":"GET",cache:"no-store",redirect:"error",body,
      headers:{"X-AxisCAM-Key":bridge.content,"Content-Type":"application/json"}});
    if(res.status===409)conflict();
    if(!res.ok)throw Error("排程讀寫失敗，請檢查資料格式與容量。");
    return factoryScheduleCheck(await res.json());
  }
  const local=()=>{
    const raw=localStorage.getItem(factoryScheduleKey);
    const data=raw==null?factoryScheduleEmpty():factoryScheduleCheck(JSON.parse(raw));
    if(!body)return data;
    const next=JSON.parse(body);
    if(data.revision!==next.revision)conflict();
    next.revision++;
    factoryScheduleCheck(next);
    localStorage.setItem(factoryScheduleKey,JSON.stringify(next));
    return next;
  };
  return body&&globalThis.navigator?.locks?navigator.locks.request(factoryScheduleKey,local):local();
}
