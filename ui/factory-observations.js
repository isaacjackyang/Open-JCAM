// Read cumulative measurements, never machine commands. A file, a complete
// event log and the latest response to a poll produce the same snapshot.
// Comparing the batch ID with the open draft and ledger belongs to the caller.
const factoryObservationLimit=2*1024*1024;
function factoryObservationInvalid(){
  throw Error(uiText("實績格式錯誤，請檢查批號、欄位、重複資料與數值。"));
}
function factoryObservationJob(job,received){
  if(typeof job!=="string"||!/^[0-9a-f]{64}$/.test(job)||received!==job)
    throw Error(uiText("實績與本次工單不符，請核對完整工單識別碼。"));
}
function factoryObservationId(id){
  if(typeof id!=="string"||!id||id!==id.trim()||id.length>128||/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(id))
    factoryObservationInvalid();
  return id;
}
function factoryObservationExample(job,id){
  factoryObservationJob(job,job);
  return JSON.stringify({job,id:factoryObservationId(id),finished:false,actual:{
    minutes:null,qty:null,good:null,material:null,machine:null,wear:null,tools:[],fixture:null,extra:null
  }},null,2)+"\n";
}
function factoryObservationJSON(raw){
  // JSON.parse keeps only the last value for a duplicate key. Count members
  // after parsing, then compare to the number present in the original text.
  let members=0,record;
  try{
    record=JSON.parse(raw,(_,value)=>{
      if(value&&typeof value==="object"&&!Array.isArray(value))members+=Object.keys(value).length;
      return value;
    });
  }catch{factoryObservationInvalid();}
  for(const token of raw.matchAll(/"(?:[^"\\]|\\.)*"\s*:?/g))if(token[0].endsWith(":"))members--;
  if(members!==0)factoryObservationInvalid();
  return record;
}
function factoryObservationCSV(raw,job){
  const invalid=()=>{throw Error(uiText("實績 CSV 的欄位、時間、時區或事件順序無效。"));};
  function timestamp(s){
    const m=/^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/.exec(s);
    if(!m||m[2]==="-00:00")invalid();
    const t=Date.parse(s);
    // Reject calendar rollover (e.g. February 30) and unknown local offsets.
    if(!Number.isFinite(t)||new Date(m[1]+"T00:00:00Z").toISOString().slice(0,10)!==m[1])invalid();
    return t;
  }
  function fields(line){
    // IDs may contain commas and doubled quotes. IDs may not span lines.
    const result=[],cell=/(?:"((?:[^"]|"")*)"|([^",]*)),/y;
    const row=line+",";
    while(cell.lastIndex<row.length){
      const match=cell.exec(row);
      if(!match||result.length===6)invalid();
      result.push(match[1]===undefined?match[2]:match[1].replaceAll('""','"'));
    }
    if(result.length!==6)invalid();
    return result;
  }
  const lines=raw.split(/\r\n?|\n/);
  if(lines.length<2||fields(lines[0]).join(",")!=="job,id,time,event,value,tool")invalid();
  const actual={};
  let id,previous=-Infinity,started,elapsed=0,finished=false;
  for(let i=1;i<lines.length;i++){
    const [key,batch,time,event,value,tool]=fields(lines[i]);
    factoryObservationJob(job,key);
    const now=timestamp(time);
    if(finished||now<previous)invalid();
    previous=now;
    if(i===1){
      if(event!=="start"||value||tool)invalid();
      id=factoryObservationId(batch);started=now;
      continue;
    }
    if(batch!==id)invalid();
    if(["pause","resume","end"].includes(event)){
      if(value||tool)invalid();
      if(event==="resume"){
        if(started!=null)invalid();
        started=now;
      }else{
        if(started!=null){
          if(now<=started)invalid();
          elapsed+=now-started;started=null;
        }else if(event==="pause")invalid();
        if(event==="end"){actual.minutes=elapsed/60000;finished=true;}
      }
      continue;
    }
    if(!/^\d+(?:\.\d+)?$/.test(value))invalid();
    if(event==="tool"){
      (actual.tools??=[]).push({id:tool,minutes:Number(value)});
    }else{
      if(tool||!["qty","good","material","machine","wear","fixture","extra"].includes(event)||Object.hasOwn(actual,event))
        invalid();
      actual[event]=Number(value);
    }
  }
  return {job,id,finished,actual};
}
function factoryObservation(text,job){
  const invalid=factoryObservationInvalid;
  if(typeof text!=="string")invalid();
  if(text.length>factoryObservationLimit||new TextEncoder().encode(text).byteLength>factoryObservationLimit)
    throw Error(uiText("單一實績檔案上限為 2 MB。"));
  const raw=text.trim(),record=raw.startsWith("{")?factoryObservationJSON(raw):factoryObservationCSV(raw,job);
  const keys=(o,allowed)=>{
    if(!o||typeof o!=="object"||Array.isArray(o)||Object.keys(o).some(k=>!allowed.includes(k)))invalid();
  };
  keys(record,["id","job","finished","actual"]);
  factoryObservationJob(job,record.job);
  const id=factoryObservationId(record.id),{actual:a,finished}=record;
  if(typeof finished!=="boolean")invalid();
  const totals=["minutes","qty","good","wear","material","fixture","extra","machine"];
  keys(a,[...totals,"tools"]);
  const actual={};
  const amount=n=>Number.isFinite(n)&&n>=0&&n<=1e12;
  for(const k of totals){
    const n=a[k];
    if(n==null)continue;
    if(!amount(n)||(["qty","good"].includes(k)&&(!Number.isInteger(n)||n>1e7))||
       (n===0&&["qty","minutes"].includes(k)))invalid();
    actual[k]=n;
  }
  if(actual.qty!=null&&actual.good>actual.qty)invalid();
  if(a.tools!=null){
    if(!Array.isArray(a.tools)||a.tools.length>2048)invalid();
    const seen=new Set();
    let minutesTotal=0;
    for(const t of a.tools){
      keys(t,["id","minutes","cut_minutes"]);
      const tool=factoryObservationId(t.id),minutes=t.minutes??t.cut_minutes;
      if(seen.has(tool)||!amount(minutes)||(Object.hasOwn(t,"minutes")&&Object.hasOwn(t,"cut_minutes")))invalid();
      seen.add(tool);minutesTotal+=minutes;
      (actual.tools??=[]).push({id:tool,minutes});
    }
    if(actual.minutes!=null&&minutesTotal>actual.minutes*(1+1e-12))invalid();
  }
  if(finished&&!Object.keys(actual).length)invalid();
  return {id,job,finished,actual};
}
async function factoryObservationFetch(url,job,signal){
  factoryObservationJob(job,job);
  let target;
  try{target=new URL(url);}catch{}
  if(!target||!["http:","https:"].includes(target.protocol)||target.username||target.password)
    throw Error(uiText("請輸入不含帳密的 HTTP 或 HTTPS 實績網址。"));
  // Never append the work order, session key or local credentials to a URL.
  const res=await fetch(target.href,{method:"GET",credentials:"omit",cache:"no-store",redirect:"error",
    referrerPolicy:"no-referrer",signal,headers:{Accept:"application/json"}});
  if(!res.ok||!res.body){
    await res.body?.cancel().catch(()=>{});
    throw Error(uiText("無法讀取工廠實績。"));
  }
  const reader=res.body.getReader(),decoder=new TextDecoder("utf-8",{fatal:true});
  let size=0,raw="";
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      size+=value.byteLength;
      if(size>factoryObservationLimit)throw Error(uiText("單一實績檔案上限為 2 MB。"));
      raw+=decoder.decode(value,{stream:true});
    }
    raw+=decoder.decode();
  }finally{await reader.cancel().catch(()=>{});}
  if(!raw.trimStart().startsWith("{"))factoryObservationInvalid();
  return factoryObservation(raw,job);
}
