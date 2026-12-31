// Keep production observations separate from project data and equipment.
// Demo observations stay in the UI. Never silently fall back to a session copy.
const factoryHistoryKey="open-jcam.factory.history.v1";
function factoryCheckHistory(data){
  const invalid=()=>{throw Error("實績庫資料格式無效。");};
  const object=v=>v!==null&&typeof v==="object"&&!Array.isArray(v);
  const id=v=>typeof v==="string"&&v.length>0&&v.trim()===v&&[...v].length<=180;
  const timestamp=v=>typeof v==="string"&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/.test(v)
    &&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===(v.length===20?v.slice(0,-1)+".000Z":v);
  // Mirrors machine_library::history_fields, including imported raw telemetry.
  function inspect(v,depth){
    if(depth>32||typeof v==="number"&&!Number.isFinite(v))invalid();
    if(!v||typeof v!=="object")return;
    for(const [k,val] of Object.entries(v)){
      const field=k.toLowerCase(),key=field.replace(/[-_ ]/g,"");
      if(field.split(/[-_ ]/).includes("nc")||key.startsWith("nc")||
          /gcode|program|cad|exchangebase64|checks|release|approval/.test(key)||
          /^(prototype|proto|constructor)$/.test(key))invalid();
      inspect(val,depth+1);
    }
  }
  if(!object(data)||Object.keys(data).length!==4||!Number.isSafeInteger(data.revision)
      ||data.revision<0||data.revision>=Number.MAX_SAFE_INTEGER)invalid();
  inspect(data,0);
  for(const [kind,max] of [["batches",2000],["drafts",64],["decisions",1000]]){
    const rows=data[kind],ids=new Set();
    if(!Array.isArray(rows)||rows.length>max)invalid();
    for(const row of rows){
      if(!object(row)||!id(row.id)||ids.has(row.id)||row.demo!==false||!timestamp(row.at)
          ||typeof row.job!=="string"||!/^[a-f0-9]{64}$/.test(row.job))invalid();
      ids.add(row.id);
      for(const [k,v] of Object.entries(row)){
        if(["id","at","demo","job"].includes(k))continue;
        if(["signature","baseline","actual","review","timer","raw"].includes(k)&&object(v))continue;
        if(["source","drawing","revision","material","machine"].includes(k)&&typeof v==="string")continue;
        if(k==="eligibility"&&typeof v==="boolean")continue;
        if(kind==="decisions"){
          if(k==="enabled"&&typeof v==="boolean")continue;
          if(k==="factors"&&object(v))continue;
          if(k==="samples"&&Array.isArray(v)&&v.length<=2000&&v.every(id))continue;
        }
        invalid();
      }
    }
  }
  return data;
}
function factoryHistoryJSON(data){
  const body=JSON.stringify(factoryCheckHistory(data));
  if(new TextEncoder().encode(body).length>4*1024*1024)throw Error("實績庫超過 4 MB，請先匯出備份。");
  return body;
}
async function factoryHistoryIO(update){
  const bridge=document.querySelector('meta[name="axiscam-step"]');
  const body=update===undefined?undefined:factoryHistoryJSON(update);
  if(bridge){
    let res,data;
    try{
      res=await fetch("/factory-history",{method:body?"POST":"GET",cache:"no-store",body,
        headers:{"X-AxisCAM-Key":bridge.content,"Content-Type":"application/json"}});
      data=await res.json();
    }catch{throw Error("實績庫讀寫失敗。");}
    if(!res.ok)throw Error(data?.error||"實績庫讀寫失敗。");
    return factoryCheckHistory(data);
  }
  const unavailable=()=>{throw Error("無法讀寫實績庫，請檢查本機儲存空間。");};
  function access(){
    let stored,current;
    try{stored=localStorage.getItem(factoryHistoryKey);}catch{unavailable();}
    try{current=stored===null?{revision:0,batches:[],drafts:[],decisions:[]}:JSON.parse(stored);}
    catch{throw Error("實績庫資料格式無效。");}
    factoryCheckHistory(current);
    if(!body)return current;
    // Compare the immutable snapshot captured before waiting for another tab.
    const result=JSON.parse(body);
    if(current.revision!==result.revision)throw Error("實績庫已變更，請重新載入。");
    result.revision++;
    const value=factoryHistoryJSON(result);
    try{localStorage.setItem(factoryHistoryKey,value);}catch{unavailable();}
    return result;
  }
  return body&&navigator.locks?navigator.locks.request(factoryHistoryKey,access):access();
}
