// The shop feed uses either a browser-readable URL or a fixed route on
// the native host. Never attach the workbench session key to a remote URL.
const factoryMonitorKey="open-jcam.factory.monitor.v1";
function factoryMonitorEmpty(){return {revision:0,plans:[],stations:[]};}
function factoryMonitorCheck(data){
  const invalid=()=>{throw Error("機台監看紀錄格式無效。");};
  if(!data||Object.keys(data).length!==3||!Number.isSafeInteger(data.revision)||data.revision<0)invalid();
  function guard(x,depth=0){
    if(depth>32||typeof x==="number"&&!Number.isFinite(x))invalid();
    if(!x||typeof x!=="object")return;
    for(const [k,v] of Object.entries(x)){
      const key=k.toLowerCase().replace(/[-_ ]/g,"");
      if(/url|token|password|secret|cookie|authorization|program|gcode|cad|checks|release|approval|exchangebase64|^nc|^proto|^constructor/.test(key))invalid();
      guard(v,depth+1);
    }
  }
  guard(data);
  for(const [kind,max] of [["plans",256],["stations",128]]){
    const list=data[kind],ids=new Set();
    if(!Array.isArray(list)||list.length>max)invalid();
    for(const r of list){
      if(!r||!r.id||typeof r.id!=="string"||ids.has(r.id)||r.demo!==false||
        !Number.isFinite(Date.parse(r.at)))invalid();
      ids.add(r.id);
      if(kind==="plans"){
        if(!Array.isArray(r.routes)||r.base?.id!==r.id||r.base.demo!==false||!r.base.baseline||
          !r.base.raw||!r.base.signature||!r.machine||!r.workOrder)invalid();
        factoryMonitorTemplate(r);
      }else if(!r.stats||!Array.isArray(r.segments)||r.segments.length>8192||!Array.isArray(r.batches)||
        r.batches.length>1024||!r.device||!r.last||r.segments.some(s=>!s||s.to<s.from))invalid();
    }
  }
  if(new TextEncoder().encode(JSON.stringify(data)).length>4*1024*1024)throw Error("機台監看紀錄超過 4 MB，請先匯出。");
  return data;
}
async function factoryMonitorIO(update){
  const bridge=document.querySelector('meta[name="axiscam-step"]');
  const body=update?JSON.stringify(factoryMonitorCheck(update)):undefined;
  if(bridge){
    const res=await fetch("/factory-monitor",{method:body?"POST":"GET",cache:"no-store",body,
      headers:{"X-AxisCAM-Key":bridge.content,"Content-Type":"application/json"}});
    if(res.status===409)throw Error("機台監看紀錄已變更，請重新讀取。");
    if(!res.ok)throw Error("機台監看紀錄讀寫失敗，請檢查資料格式與容量。");
    return factoryMonitorCheck(await res.json());
  }
  const local=()=>{
    const stored=localStorage.getItem(factoryMonitorKey);
    const data=stored?factoryMonitorCheck(JSON.parse(stored)):factoryMonitorEmpty();
    if(!update)return data;
    if(data.revision!==update.revision)throw Error("機台監看紀錄已變更，請重新讀取。");
    const next=factoryMonitorCheck({...update,revision:data.revision+1});
    localStorage.setItem(factoryMonitorKey,JSON.stringify(next));
    return next;
  };
  return body&&navigator.locks?navigator.locks.request(factoryMonitorKey,local):local();
}
async function factoryMonitorRead(role,settings,signal){
  if(role!=="mes"&&role!=="cnc")throw Error("無效的資料來源。");
  if(settings.relay){
    const bridge=document.querySelector('meta[name="axiscam-step"]');
    if(!bridge)throw Error("請先啟動原生工作台。");
    const res=await fetch("/factory-feed/"+role,{cache:"no-store",redirect:"error",signal,
      headers:{"X-AxisCAM-Key":bridge.content}});
    if(!res.ok)throw Error(res.status===422?"請檢查原生工作台的固定網址設定。":"無法透過本機轉接讀取現場資料。");
    return (await res.json()).text;
  }
  let url;
  try{url=new URL(settings[role]);}catch{}
  if(!url||!["http:","https:"].includes(url.protocol)||url.username||url.password||url.hash)
    throw Error("請輸入不含帳密的工廠 HTTP 或 HTTPS 網址。");
  const res=await fetch(url.href,{signal,cache:"no-store",credentials:"omit",referrerPolicy:"no-referrer",redirect:"error",
    headers:{Accept:role==="cnc"?"application/xml, text/xml":"application/json"}});
  if(res.status!==200||!res.body)throw Error("現場資料服務無法讀取。");
  const reader=res.body.getReader(),decoder=new TextDecoder("utf-8",{fatal:true});
  let size=0,text="";
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      if((size+=value.byteLength)>factoryObservationLimit)throw Error("單一實績檔案上限為 2 MB。");
      text+=decoder.decode(value,{stream:true});
    }
    return text+decoder.decode();
  }finally{await reader.cancel().catch(()=>{});}
}
// One immutable observation per interval. A missing MES response can never
// reuse the previous dispatch. The machine timeline still remains useful.
async function factoryMonitorPoll(settings,signal){
  const result=await Promise.allSettled(["cnc","mes"].map(role=>factoryMonitorRead(role,settings,signal)));
  if(result[0].status!=="fulfilled")throw result[0].reason;
  const frame=factoryCncFrame(result[0].value,settings);
  const mes=result[1];
  return {frame,mes:mes.status==="fulfilled"?mes.value:null,issue:mes.reason?.message};
}
