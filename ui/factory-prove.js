// The planned side and the observed side are deliberately separate. Only
// the isolated tutorial can synthesize a controller observation.
function factoryProveSource(state){
  return state.plans?.[state.choice]?.result?.verified?state.plans[state.choice].result:null;
}
function factoryProveEquipment(state){
  const p=state.source;
  return {equipment:state.library?.id||p.machine_profile_name||p.machine?.model||"",
    machine:p.machine,post:projectPost(p),tools:p.tools,guard:state.guard,vise:state.vise};
}
async function factoryProveHash(value){
  const data=new TextEncoder().encode(JSON.stringify(value));
  const digest=await crypto.subtle.digest("SHA-256",data);
  return [...new Uint8Array(digest)].map(n=>n.toString(16).padStart(2,"0")).join("");
}
function factoryProveProfile(state,hardware){
  const {equipment,post,tools}=factoryProveEquipment(state);
  const p={equipment,hardware,machine:state.source.machine_profile_name||"",controller:"",firmware:"",
    post:post+"@",fixture:"",fixture_origin_mm:[null,null,null],
    tools:tools.map(t=>({id:t.id,slot:t.slot,diameter_mm:t.diameter_mm,length_mm:t.gauge_length_mm??null,offset_mm:null}))};
  if(state.demo){
    Object.assign(p,{machine:"DEMO-VMC-01",controller:"DEMO",firmware:"TEST-1",fixture:"DEMO-V150@1",fixture_origin_mm:[0,0,0],post:post+"@demo"});
    p.tools=(factoryProveSource(state)?.project.tools??tools).map(t=>({id:t.id,slot:t.slot,diameter_mm:t.diameter_mm,
      length_mm:t.gauge_length_mm??(t.stickout_mm||0)+(t.holder_length_mm||0),offset_mm:0}));
  }
  return p;
}
function factoryProveKeys(row,fields){
  return !!row&&typeof row==="object"&&!Array.isArray(row)&&Object.keys(row).length===fields.length&&fields.every(k=>Object.hasOwn(row,k));
}
function factoryProveId(s){
  return typeof s==="string"&&!!s&&s===s.trim()&&s.length<=160&&!/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(s);
}
function factoryProveCheckProfile(p,base){
  const bad=()=>{throw Error("請核對實機代號、版本、治具原點與實測刀表。");};
  const fields=["equipment","hardware","machine","controller","firmware","post","fixture"];
  const num=n=>Number.isFinite(n)&&Math.abs(n)<=100000;
  if(!factoryProveKeys(p,[...fields,"fixture_origin_mm","tools"])||!fields.every(k=>factoryProveId(p[k]))||
      !/^[a-f0-9]{64}$/.test(p.hardware)||!p.post.includes("@")||p.post.endsWith("@")||
      !Array.isArray(p.fixture_origin_mm)||p.fixture_origin_mm.length!==3||!p.fixture_origin_mm.every(num)||
      !Array.isArray(p.tools)||!p.tools.length||p.tools.length>512)bad();
  const ids=new Set(),slots=new Set();
  for(const t of p.tools){
    if(!factoryProveKeys(t,["id","slot","diameter_mm","length_mm","offset_mm"])||
       !factoryProveId(t.id)||!Number.isInteger(t.slot)||t.slot<1||t.slot>9999||ids.has(t.id)||slots.has(t.slot)||
       !num(t.length_mm)||!num(t.diameter_mm)||t.length_mm<=0||t.diameter_mm<=0||!num(t.offset_mm))bad();
    ids.add(t.id);slots.add(t.slot);
  }
  if(base&&(p.hardware!==base.hardware||p.equipment!==base.equipment||!p.post.startsWith(base.post)||
    p.tools.length!==base.tools.length||base.tools.some(t=>!p.tools.some(r=>r.slot===t.slot&&t.id===r.id&&t.diameter_mm===r.diameter_mm))))
    throw Error("實機檔案與設備、後處理或刀庫版本不同，請重新建檔。");
  return p;
}
function factoryProveImportTools(text,profile){
  const rows=text.replace(/^\ufeff/,"").trim().split(/\r?\n/);
  if(rows.shift()?.trim()!=="id,slot,diameter_mm,length_mm,offset_mm"||rows.length!==profile.tools.length)
    throw Error("請使用刀表範本並保留所有刀位。");
  const tools=rows.map(line=>{
    const cells=line.split(",").map(x=>x.trim());
    if(cells.length!==5||cells.slice(1).some(x=>!/^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(x)))throw Error("刀表數值無效。");
    const [id,slot,diameter_mm,length_mm,offset_mm]=cells;
    return {id,slot:+slot,diameter_mm:+diameter_mm,length_mm:+length_mm,offset_mm:+offset_mm};
  });
  if(new Set(tools.map(t=>t.id)).size!==tools.length||profile.tools.some(t=>!tools.some(x=>
      x.id===t.id&&x.slot===t.slot&&x.diameter_mm===t.diameter_mm&&x.length_mm>0&&x.length_mm<=100000&&Math.abs(x.offset_mm)<=100000)))
    throw Error("請核對刀號、刀位與實測刀徑。");
  return tools;
}
function factoryProveExpected(state,profile){
  const route=factoryProveSource(state);
  const ids=new Set(route?.programs.flatMap(p=>p.ops.map(o=>o.tool)));
  const {machine,controller,firmware,fixture,post,fixture_origin_mm}=profile;
  return {machine,controller,firmware,fixture,post,fixture_origin_mm,tools:profile.tools.filter(t=>ids.has(t.id)),
    programs:route?.programs??[]};
}
function factoryProveFixtureDemo(state,expected,wrong){
  if(!state.demo)throw Error("現場工單須讀取獨立機台資料。");
  const actual=structuredClone(expected);
  actual.programs=actual.programs.map(({id,nc,wcs,origin_mm})=>({id,nc,wcs,origin_mm}));
  if(wrong&&actual.tools[0])actual.tools[0].offset_mm+=1;
  actual.captured_at=Date.now();
  return actual;
}
function factoryProveToolReport(state,expected,actual){
  const r=factoryProveSource(state);
  const used=new Set(r?.programs.flatMap(p=>p.ops.map(o=>o.tool))??[]);
  return [...used].map(id=>{
    const t=r.project.tools.find(o=>o.id===id),a=expected.tools.find(o=>o.id===id);
    const rows=actual?.tools?.filter?.(x=>x?.id===id||x?.slot===a?.slot)??[];
    const b=rows.length===1?rows[0]:null;
    const minutes=r.programs.flatMap(p=>p.ops).filter(o=>o.tool===id).map(o=>o.cut_minutes);
    const usage=minutes.every(v=>Number.isFinite(v)&&v>=0)?minutes.reduce((a,b)=>a+b,0)*state.order.qty:null;
    const remaining=t?.remaining_min;
    const issues=[];
    if(!a||r.virtual_tools?.includes(id))issues.push("缺實刀");
    if(!b)issues.push("刀位未核實");
    else if(!a||["slot","id","length_mm","diameter_mm","offset_mm"].some(k=>a[k]!==b[k]))issues.push("刀表不一致");
    if(!t?.shank_diameter_mm||!t.holder_length_mm||!t.holder_diameter_mm||!t.stickout_mm)issues.push("刀組幾何不完整");
    if(usage==null||!Number.isFinite(remaining))issues.push("缺刀耗資料");
    else if(remaining<usage)issues.push("整批壽命不足");
    return {id,planned:a,loaded:b,usage,remaining,issues};
  });
}
function factoryProveInput(state,ctx){
  const job=state.report?.snapshot_sha256;
  if(!job||!factoryProveSource(state)||ctx.plan!==job||!factoryProveId(ctx.lot)||!Number.isInteger(state.order.qty)||state.order.qty<1)
    throw Error("請確認工單批號、數量及已回讀的分面程式。");
  const expected=factoryProveExpected(state,factoryProveCheckProfile(ctx.profile,ctx.base));
  return {version:1,plan_sha256:ctx.evidencePlan||job,lot:ctx.lot,qty:state.order.qty,expected,actual:ctx.actual,history:[]};
}
function factoryProveCapture(data){
  const keys=["machine","controller","firmware","fixture","fixture_origin_mm","post","captured_at","tools","programs"];
  if(!factoryProveKeys(data,keys)||!Number.isSafeInteger(data.captured_at)||
     !Array.isArray(data.tools)||data.tools.length>512||
     data.tools.some(t=>!factoryProveKeys(t,["id","slot","diameter_mm","length_mm","offset_mm"]))||
     !Array.isArray(data.programs)||data.programs.length>32||data.programs.some(p=>!factoryProveKeys(p,["id","nc","wcs","origin_mm"])))
    throw Error("機台回傳格式不符，請確認讀取的是現場快照。");
  return data;
}
// A work-order envelope is useful on a shared station. Refuse a different
// lot once it has been scanned. Never infer a batch size from a tool count.
function factoryProveReadSnapshot(data,state,ctx){
  if(ctx.watch)ctx.watch.pending=null;
  const live=data?.version===2;
  if(factoryProveKeys(data,["version","lot","qty","actual",...(live?["observation"]:[])])){
    if(![1,2].includes(data.version)||!factoryProveId(data.lot)||data.qty!==state.order.qty||ctx.lot&&ctx.lot!==data.lot||
       live&&(!ctx.watch||!data.observation||typeof data.observation!=="object"||Array.isArray(data.observation)))
      throw Error("快照工單或批量不同，請核對派工。");
    const actual=factoryProveCapture(data.actual);
    if(live)ctx.watch.pending=data.observation;
    if(!ctx.lot)ctx.lot=data.lot;
    return actual;
  }
  throw Error("快照工單或批量不同，請核對派工。");
}
async function factoryProveIO(next){
  const token=document.querySelector('meta[name="axiscam-step"]')?.content;
  if(!token)throw Error("實機建檔與紀錄請使用桌面工作台。");
  const res=await fetch("/factory-proof",{method:next?"POST":"GET",cache:"no-store",redirect:"error",
    headers:{"X-AxisCAM-Key":token,"Content-Type":"application/json"},body:next?JSON.stringify(next):undefined});
  if(res.status===409){
    const e=Error("實機檔案已變更，請重新讀取。");e.proofConflict=true;throw e;
  }
  if(!res.ok)throw Error("實機資料讀寫失敗。");
  const store=await res.json();
  for(const p of store.profiles)factoryProveCheckProfile(p);
  return store;
}
async function factoryProveFeed(){
  const token=document.querySelector('meta[name="axiscam-step"]')?.content;
  if(!token)throw Error("實機建檔與紀錄請使用桌面工作台。");
  const res=await fetch("/factory-feed/station",{cache:"no-store",redirect:"error",headers:{"X-AxisCAM-Key":token},
    signal:AbortSignal.timeout(15000)});
  if(!res.ok)throw Error("未設定或無法讀取機台快照，請檢查轉接來源。");
  return JSON.parse((await res.json()).text);
}
