// Job-scoped operator rehearsal. No writes to plans, measurements, checks,
// machine commands or the factory-floor release contract.
function factoryProofGauge(point){
  if(point.kind==="thread")return "螺紋通止規";
  if(point.kind==="depth")return "深度測微器";
  if(point.kind==="hole")return point.nominal<6?"針規組與影像量測儀":"內徑量表與校正環規";
  if(point.kind==="manual")return "依圖面選用校驗合格量具";
  return point.max-point.min>=.2?"游標卡尺":point.nominal>100?"三次元量床":"外徑測微器";
}

// The expiry callback may not have run yet (background tab, file picker,
// synchronous parsing). Recheck the native comparison clock at commit too.
function factoryProofFresh(state,ctx){
  const check=ctx.check,at=ctx.actual?.captured_at,now=Date.now();
  return ctx.ready===true&&ctx.plan===state.report?.snapshot_sha256&&
    check?.matched===true&&/^[a-f0-9]{64}$/.test(check.binding??"")&&
    ["baseline","trial","first","approval","review"].includes(check.status)&&
    Number.isSafeInteger(at)&&at>0&&at<=now&&check.expires_at===at+300000&&now<check.expires_at;
}

function factoryProofPlan(state,ctx){
  const route=state.plans?.[state.choice],result=route?.result,report=state.report;
  const steps=[],points=[],reasons=[],notes=[],sources=[],seen=new Set();
  const setupList=Array.isArray(route?.setups)?route.setups:[];
  const meta=state.meta??{},demo=ctx.demo===true&&state.demo==="floor";
  const validJob=typeof ctx.job==="string"&&/^[a-f0-9]{64}$/.test(ctx.job);
  const active=validJob&&factoryProofFresh(state,ctx)&&(!state.demo||demo)&&!!meta.revision?.trim()&&
    /^[a-f0-9]{64}$/.test(report?.snapshot_sha256??"")&&result?.verified===true&&
    setupList.length>0&&setupList.length===result.programs?.length&&
    factoryGuardRoute(route)==="clear"&&report.floor?.training_only===false&&
    !report.floor?.rows?.some(r=>r.safety?.length)&&
    setupList.every((s,i)=>{
      const p=result.programs[i];
      return p?.id===s.id&&/^[AB]$/.test(s.id)&&p.verified===true&&
        /^[a-f0-9]{64}$/.test(p.nc_sha256)&&Array.isArray(p.ops)&&p.ops.length&&
        p.ops.every(o=>result.project?.tools?.some(t=>t.id===o.tool));
    });
  if(!active)reasons.push("工單、版次、程式或防撞條件未就緒，只能預覽。");
  const sides=setupList.length?setupList:(state.scan?.setups??[]);
  const last=sides.at(-1)?.id??"A";
  const bounds=state.cad?.bounds_mm;
  for(const [i,id] of ["X","Y","Z"].entries()){
    const nominal=bounds?.[1]?.[i]-bounds?.[0]?.[i];
    if(Number.isFinite(nominal)&&nominal>0)points.push({id,kind:"extent",side:last,nominal});
  }
  for(const setup of sides){
    const side=setup.id;
    const groups=setup.groups??(setup.holes??[]).map(h=>({holes:[h]}));
    let num=0;
    for(const g of groups){
      for(const h of g.holes??[]){
        if(seen.has(h.id))continue;
        seen.add(h.id);
        if(points.length>=512){notes.push("測點超出預覽上限，請分批覆核。");break;}
        const common={side,hole:h.id,x:h.x,y:h.y,top:h.top,group:g.no};
        const serial=++num;
        if(g.rule?.kind==="tap"){
          const thread="M"+g.rule.nominal+" × "+g.rule.pitch;
          points.push({...common,id:side+"-T"+serial,kind:"thread",thread,nominal:1,min:1,max:1,source:"gauge"});
        }else{
          points.push({...common,id:side+"-D"+serial,kind:"hole",nominal:h.dia});
        }
        if(!h.through&&h.top>h.bottom)
          points.push({...common,id:side+"-Z"+serial,kind:"depth",nominal:h.top-h.bottom});
        if(h.kind&&h.kind!=="hole")notes.push("階梯孔與沉孔須另核剖面。");
      }
    }
    for(const m of state.measurements??[]){
      if(m.side!==side)continue;
      if(m.manual){
        if(!m.location?.trim()||!Number.isFinite(m.nominal)){
          notes.push("測點公稱值不完整。");continue;
        }
        points.push({kind:"manual",side,location:m.location,nominal:m.nominal,id:side+"-M"+(++num)});
      }
      const p=m.manual?points.at(-1):points.find(p=>p.side===side&&p.hole===m.hole&&p.kind==="hole");
      if(!p||p.nominal!==m.nominal||(m.manual&&p.location!==m.location))continue;
      if(Number.isFinite(m.min)&&Number.isFinite(m.max)&&m.min<=m.nominal&&m.max>=m.nominal&&m.max>m.min)
        Object.assign(p,{min:m.min,max:m.max,source:demo?"demo":"plan"});
    }
  }
  if(state.scan?.unresolved?.length)notes.push("仍有未辨識特徵。");
  if(typeof factoryDrawingSessions!=="undefined"){
    const session=factoryDrawingSessions.get(state);
    if(session&&session.cad===state.cad){
      if(session.reading||session.error||session.manual!==session.applied)notes.push("圖面尚未讀完或輸入文字未比對。");
      const docs=[];
      if(session.doc)docs.push(session.doc);
      if(session.applied)docs.push(factoryDrawingText(session.applied));
      for(const doc of docs){
        // Never borrow teaching tolerances from the drawing demo.
        if(doc.format==="DEMO"){notes.push("範例圖面不得作為檢驗依據。");continue;}
        const parsed=factoryDrawingParse(doc,session.unit);
        const comparison=factoryDrawingCompare(parsed,state);
        if(doc.empty.length||!comparison.rows.length||doc.omitted)notes.push("圖面有未能判讀的內容。");
        for(const r of comparison.rows){
          const e=r.entry;
          sources.push([e.line.page,e.line.text,r.status,e.unit]);
          if(r.status!=="candidate"){
            notes.push(e.kind==="roughness"?"粗糙度請另用表面粗糙度儀核對。":
              e.kind==="thread"?"牙規與有效深度請另用螺紋通止規及深度規核對。":"圖面有差異或待核對標註。");
            continue;
          }
          if(!(e.max>e.min&&e.scale))continue;
          const matches=points.filter(p=>p.id===e.kind.toUpperCase()||
            (p.kind==="hole"&&r.ids?.includes(p.hole)));
          if(!matches.length){notes.push("圖面標註無法定位至檢驗點。");continue;}
          for(const p of matches){
            const min=+(e.min*e.scale).toFixed(9),max=+(e.max*e.scale).toFixed(9);
            if(p.source&&p.source!=="demo"&&(Math.abs(p.min-min)>1e-8||Math.abs(p.max-max)>1e-8)){
              notes.push("圖面與既有檢驗範圍衝突。");continue;
            }
            Object.assign(p,{min,max,source:"drawing",nominal:e.value*e.scale,callout:e.line.text});
          }
        }
      }
    }
  }
  for(const p of points){
    if(demo&&!p.source)Object.assign(p,{min:+(p.nominal-.02).toFixed(6),max:+(p.nominal+.02).toFixed(6),source:"demo"});
    if(!Number.isFinite(p.nominal)||p.nominal<=0)notes.push("測點公稱值不完整。");
  }
  if(!points.length)notes.push("沒有可供檢查的測點。");
  const add=(kind,id,side,extra={})=>steps.push({kind,id,side,...extra});
  add("job","JOB",sides[0]?.id);
  for(const [i,s] of setupList.entries()){
    const p=result?.programs?.[i];
    if(!p||p.id!==s.id)continue;
    const side=s.id;
    if(i)add("flip",side+"-FLIP",side,{from:setupList[i-1].id});
    add("fixture",side+"-FIX",side);
    add("zero",side+"-WCS",side,{wcs:p.wcs});
    for(const [n,item] of factoryFloorTools(result,p).entries()){
      if(item.tool)add("tool",side+"-T"+(n+1),side,{tool:item.tool.id,slot:item.tool.slot});
    }
    add("program",side+"-NC",side,{program:p.name,nc:p.nc_sha256});
    add("measure",side+"-QC",side);
  }
  const scope=JSON.stringify([ctx.job,ctx.check?.binding,ctx.lot,state.order?.qty,demo,meta.drawing,meta.revision,meta.material,report?.snapshot_sha256,steps,points,sources]);
  return {scope,steps,points,active,demo,reasons,notes:[...new Set(notes)]};
}

// Validate the complete file or draft before accepting a single reading.
// A result cannot replace a reading, change a limit or acknowledge a scan.
function factoryProofValidate(list,job,points,previous=[]){
  if(!Array.isArray(list)||list.length+previous.length>8192)throw Error("每份草稿最多 8192 筆量測。");
  const seen=new Set(previous.map(r=>r.id+"|"+r.piece)),map=new Map(points.map(p=>[p.id,p]));
  for(const r of list){
    if(!r||typeof r!=="object"||Object.keys(r).sort().join(",")!=="id,job,piece,value"||r.job!==job)
      throw Error("工單或欄位不符，整批未匯入。");
    const point=map.get(r.id),key=r.id+"|"+r.piece;
    if(!point||!Number.isSafeInteger(r.piece)||r.piece<1||r.piece>1e7||
       !Number.isFinite(r.value)||r.value<0||r.value>1e7||(point.kind==="thread"&&![0,1].includes(r.value)))
      throw Error("請核對測點、件號及實測值。螺紋量規只接受 1 或 0。");
    if(seen.has(key))throw Error("件號與測點重複，未覆寫既有量測。");
    seen.add(key);
  }
  return list;
}
function factoryProofRead(text,format,job,points,previous=[]){
  if(typeof text!=="string"||text.length>2097152)throw Error("量測檔上限 2 MB。");
  const raw=text.replace(/^\uFEFF/,"").trim();
  let records;
  if(format==="json"){
    try{records=JSON.parse(raw);}catch{throw Error("量測 JSON 格式無效。");}
  }else{
    const lines=raw.split(/\r?\n/);
    if(format!=="csv"||lines.shift()!=="job,id,piece,value"||lines.length>8192)
      throw Error("CSV 欄名須為 job,id,piece,value。");
    records=lines.map(line=>{
      const cells=line.split(",").map(s=>s.trim());
      if(cells.length!==4||!/^\d+$/.test(cells[2])||!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(cells[3]))
        throw Error("CSV 每列須包含工單、測點、整數件號與數值。");
      return {job:cells[0],id:cells[1],piece:+cells[2],value:+cells[3]};
    });
  }
  if(!Array.isArray(records)||!records.length)throw Error("請提供非空白的量測陣列。");
  return factoryProofValidate(records,job,points,previous);
}

function factoryProveInspection(state,ctx){
  let plan;
  try{plan=factoryProofPlan(state,ctx);}catch{
    plan={scope:null,steps:[],points:[],active:false,notes:[],reasons:["無法完整建立檢驗計畫。"]};
  }
  const {steps,active,notes}=plan,reasons=[...plan.reasons,...notes];
  const fresh={job:ctx.job,scope:plan.scope,scans:[],limits:[],samples:[],paused:false};
  let draft=ctx.data?.floor??fresh,stale=false;
  try{
    if(!plan.scope||draft.scope!==plan.scope||draft.job!==ctx.job||typeof draft.paused!=="boolean"||
      !Array.isArray(draft.scans)||draft.scans.length>steps.length||!Array.isArray(draft.limits)||
      draft.scans.some((s,i)=>s.id!==steps[i].id||!Number.isSafeInteger(s.at)||s.at<=0))throw Error();
    const limits=new Set();
    for(const l of draft.limits){
      const p=plan.points.find(p=>p.id===l.id);
      if(!p||p.source||limits.has(l.id)||!Number.isFinite(l.min)||!Number.isFinite(l.max)||
        l.min<0||l.min>p.nominal||l.max<p.nominal||l.min>=l.max||l.max>1e7)throw Error();
      limits.add(l.id);
    }
    factoryProofValidate(draft.samples,ctx.job,plan.points);
    if(draft.samples.some(v=>v.piece>state.order?.qty))throw Error();
  }catch{
    stale=true;draft=fresh;
    reasons.push("草稿內容或檢驗計畫已變更，請另存舊紀錄後重新開始。");
  }
  const rows=plan.points.map(point=>{
    const limits=draft.limits.find(l=>l.id===point.id);
    const p=limits?{...point,min:limits.min,max:limits.max,source:"manual"}:point;
    const series=draft.samples.filter(r=>r.id===p.id).sort((a,b)=>a.piece-b.piece);
    const first=series.find(r=>r.piece===1)?.value,last=series.at(-1)?.value;
    const fail=p.source?series.filter(r=>r.value<p.min||r.value>p.max).map(r=>r.piece):[];
    const status=fail.length?"fail":p.source&&first!=null?"pass":"unknown";
    const deviation=v=>v==null||p.kind==="thread"?null:+(v-p.nominal).toFixed(9);
    return {...p,gauge:factoryProofGauge(p),status,first,last,delta:deviation(last),firstDelta:deviation(first),fail,series};
  });
  const failed=rows.some(r=>r.status==="fail");
  if(failed)reasons.push("有超差紀錄，停止演練並通知負責人。");
  if(rows.some(r=>!r.source))reasons.push("缺少圖面上下限。");
  if(rows.some(r=>r.first==null))reasons.push("首件尚有測點未記錄。");
  if(draft.paused)reasons.push("演練已暫停。");
  const index=draft.scans.length,step=steps[index];
  if(step)reasons.push("尚有步驟未掃碼。");
  const blocked=!active||stale||failed||draft.paused;
  const pending=step?.kind==="measure"&&(notes.length>0||rows.some(r=>r.side===step.side&&r.status!=="pass"));
  const token=step&&active&&!stale?"JC7|"+ctx.job+"|"+step.id:"";
  return {status:failed?"fail":reasons.length?"unknown":"pass",reasons,steps,rows,index,step,token,
    active,draft,stale,blocked,pending,demo:plan.demo,notes};
}

function factoryProofReport(state,ctx){
  const r=factoryProveInspection(state,ctx);
  return {kind:"first_piece_draft",version:1,job:ctx.job,lot:ctx.lot,quantity:state.order?.qty,drawing:state.meta?.drawing,revision:state.meta?.revision,
    snapshot:state.report?.snapshot_sha256,created:new Date().toISOString(),demo:r.demo===true,
    status:r.status,reasons:r.reasons,unit:"mm",thread_unit:"1=go/no-go accepted, 0=rejected",
    steps:r.steps.map((s,i)=>({...s,scanned_at:r.draft.scans[i]?.at??null})),
    checks:r.rows.map(({series,...point})=>point),samples:r.draft.samples};
}

// A successful poll may preserve the page, yet a read started under the
// preceding snapshot must never commit against its replacement.
function factoryProofTicket(ctx,r){
  return {job:ctx.job,binding:ctx.check?.binding,scope:r.draft.scope,data:ctx.data,
    floor:ctx.data.floor,revision:ctx.store?.revision};
}
function factoryProofWritable(state,ctx,r,ticket){
  if(!r.active||ctx.canEdit?.()!==true||!factoryProofFresh(state,ctx)||
    ticket&&Object.entries(factoryProofTicket(ctx,r)).some(([k,v])=>v!==ticket[k])||
    ticket?.check&&(ticket.check!==ctx.check||ticket.actual!==ctx.actual||
      ticket.at!==ctx.actual?.captured_at||ticket.expires!==ctx.check?.expires_at))
    throw Error("工單或草稿已變更，請重新核對。");
}
async function factoryProofImport(state,ctx,file,display,connected){
  const r=factoryProveInspection(state,ctx);
  factoryProofWritable(state,ctx,r,display);
  if(!connected()||r.stale||r.draft.paused)throw Error("核對已停止。");
  if(file.size>2097152)throw Error("量測檔上限 2 MB。");
  const ticket={...display,check:ctx.check,actual:ctx.actual,at:ctx.actual.captured_at,expires:ctx.check.expires_at};
  const content=await file.text();
  if(!connected())throw Error("核對已停止。");
  const samples=factoryProofRead(content,file.name.split(".").at(-1).toLowerCase(),ticket.job,r.rows,r.draft.samples);
  factoryProofEdit(state,ctx,{type:"import",samples},ticket);
}

// Recompute the chain before every action, including delayed file reads.
function factoryProofEdit(state,ctx,action,ticket){
  const r=factoryProveInspection(state,ctx);
  factoryProofWritable(state,ctx,r,ticket);
  const next={...r.draft};
  if(action.type==="reset"){
    delete ctx.data.floor;ctx.changed();return;
  }
  if(r.stale||r.draft.paused&&action.type!=="pause")throw Error("工單或草稿已變更，請重新核對。");
  if(action.type==="scan"){
    if(!ctx.demo&&ctx.watch&&ctx.permit!==r.step?.id)throw Error("核對已停止。");
    if(r.blocked||!r.step)throw Error("核對已停止。");
    if(!action.value||action.value.trim()!==r.token)throw Error("工單或步驟不符，進度未變更。");
    if(r.pending)throw Error("請先完成本面首件量測與圖面覆核。");
    next.scans=[...next.scans,{id:r.step.id,at:Date.now()}];
  }else if(action.type==="pause"){
    next.paused=!next.paused;
  }else if(action.type==="limit"){
    const p=r.rows.find(p=>p.id===action.id),{min,max}=action;
    if(!p||p.source||p.series.length||!Number.isFinite(min)||!Number.isFinite(max)||
       min<0||min>p.nominal||max<p.nominal||min>=max||max>1e7||p.kind==="thread")
      throw Error("請先依核准圖面設定含公稱值的上下限。已有讀值時禁止改限。");
    next.limits=[...next.limits,{id:p.id,min,max}];
  }else if(action.type==="import"||action.type==="demo"){
    let samples=action.samples;
    if(action.type==="demo"){
      if(!r.demo||next.samples.length)throw Error("示範讀值只適用空白範例。");
      samples=r.rows.flatMap(p=>[1,2,3].map(piece=>({job:ctx.job,id:p.id,piece,
        value:p.kind==="thread"?1:+(p.nominal+(p.max-p.nominal)*.2*(piece-1)).toFixed(6)})));
    }
    if(!samples?.length)throw Error("請提供非空白的量測陣列。");
    factoryProofValidate(samples,ctx.job,r.rows,next.samples);
    if(samples.some(s=>s.piece>state.order?.qty))throw Error("件號不可超過工單數量。");
    if(samples.some(s=>!r.rows.find(p=>p.id===s.id)?.source))
      throw Error("匯入前須先確認測點上下限。");
    next.samples=[...next.samples,...samples.map(s=>({...s}))];
  }else throw Error("核對已停止。");
  factoryProofWritable(state,ctx,r,ticket);
  ctx.data.floor=next;
  ctx.changed();
}

function factoryProveFloorPanel(host,state,ctx){
  const route=state.plans?.[state.choice],result=route?.result,shortJob=ctx.job?.slice(0,12)??"—";
  const root=el("section",undefined,"ppf");
  host.append(root);
  const add=(parent,tag,title,cls,hook)=>{
    const item=el(tag,title,cls);parent.append(item);
    if(hook)item.dataset.proofFloor=hook;
    return item;
  };
  const raw=(parent,tag,title,cls,hook)=>uiVerbatim(add(parent,tag,title,cls,hook));
  const button=(parent,label,hook,fn)=>{
    const b=add(parent,"button",label,undefined,hook);
    b.type="button";b.onclick=fn;return b;
  };
  const fmt=n=>Number.isFinite(n)?String(+n.toFixed(6)):"—";
  const kind={job:"工單核對",fixture:"裝夾",flip:"翻面",zero:"原點",tool:"核對刀具",program:"核對程式",measure:"首件量測",done:"演練完成"};
  const labels={pass:"紀錄範圍內",unknown:"待核對",fail:"超差，暫停"};
  const sources={plan:"既有檢驗計畫",drawing:"圖面",manual:"手動設定",demo:"範例公差",gauge:"量規判讀"};
  const badge=(parent,status,hook)=>{
    const b=add(parent,"b",labels[status],"ppf-badge",hook);b.dataset.status=status;return b;
  };
  const layout=add(root,"div",undefined,"ppf-layout");
  const left=add(layout,"section",undefined,"ppf-visual");
  const current=add(left,"div",undefined,"ppf-current");
  const scene=add(left,"div",undefined,"fac-view ppf-scene","scene");
  const mode=add(left,"div",undefined,"ppf-bar");
  const right=add(layout,"section",undefined,"ppf-task");
  const tools=add(root,"div",undefined,"ppf-bar");
  const message=add(root,"output",undefined,"ppf-error","error");message.setAttribute("role","alert");
  const details=add(root,"section",undefined,"ppf-details");
  let selected=null,view=null,display;
  const cleanup=new MutationObserver(()=>{
    if(!root.isConnected){cleanup.disconnect();view?.dispose();view=null;}
  });
  cleanup.observe(document.body,{childList:true,subtree:true});
  const act=action=>{
    try{
      if(!root.isConnected)return;
      if(action.type==="scan"&&ctx.scan)return ctx.scan(action,display);
      factoryProofEdit(state,ctx,action,display);
      if(action.type!=="limit")selected=null;
      if(root.isConnected)render();
    }catch(e){message.textContent=uiText(e.message);}
  };
  button(mode,"等角","iso",()=>view?.reset(false));
  button(mode,"俯視","top",()=>view?.reset(true));
  add(mode,"small","虛擬演練，禁止上機。圖示不代表已完成實機核對。");
  function draw(step,point){
    const side=point?.side??step?.side??state.scan?.setups?.[0]?.id;
    const setup=state.scan?.setups?.find(s=>s.id===side),p=result?.programs?.find(p=>p.id===side);
    const groups=route?.setups?.find(s=>s.id===side)?.groups??[];
    const tool=result?.project?.tools?.find(t=>t.id===step?.tool);
    const guide={kind:point?"measure":step?.kind==="job"?"fixture":step?.kind,
      tool,points:point?[point]:groups.flatMap(g=>g.holes),focus:0,from:step?.from,origin:[0,0,0]};
    try{
      if(!state.cad||!setup)throw Error();
      view??=CAM_VIEW.factoryView(scene,()=>{});
      view.update(state.cad,setup,groups,-1,true,null,state.blank,[],{guide,bodies:p?.guard?.bodies??[],
        stock:p?.guard?.stock,guard:state.guard,showStock:guide.kind==="fixture",showFixtures:true,showTool:true});
    }catch{
      view?.dispose();view=null;scene.textContent=uiText("3D 預覽不可用，請核對原始模型。");
    }
  }
  function instructions(step){
    const {meta,blank}=state,side=step.side,s=blank?.support;
    if(step.kind==="job"){
      raw(right,"strong",[meta?.drawing,meta?.revision,meta?.material].filter(Boolean).join(" · "));
      add(right,"p","比對工單、版次與材料，再掃描工單條碼。");
    }else if(step.kind==="fixture"){
      if(s)raw(right,"strong",[s.length,s.width,s.height].map(fmt).join(" × ")+" mm");
      add(right,"p",s?uiText("核對兩支等高墊塊、鉗口與孔位避空。預計夾高 {n} mm。",{n:fmt(s.grip)}):
        "依核准裝夾圖確認定位、支撐與刀具避空。");
      if(meta?.datum)raw(right,"p",meta.datum);
    }else if(step.kind==="flip"){
      add(right,"p","跟著箭頭核對翻面方向，確認已加工基準面、止擋與定位面。");
    }else if(step.kind==="zero"){
      const origin=state.scan?.setups?.find(s=>s.id===side)?.model_origin_mm;
      raw(right,"strong","G"+step.wcs+" · XYZ ("+(origin??[]).map(fmt).join(", ")+") mm");
      add(right,"p","核對座標系與實測原點。模型座標不可直接當機台偏置。");
    }else if(step.kind==="tool"){
      const t=result.project.tools.find(t=>t.id===step.tool);
      raw(right,"strong",step.tool+" · Ø"+fmt(t.diameter_mm)+" mm");
      add(right,"p",uiText("核對刀位 {slot}、刀號、刀長補正、刀柄及伸出量 {length} mm。",{slot:step.slot,length:fmt(t.stickout_mm)}));
    }else if(step.kind==="program"){
      raw(right,"strong",step.program);
      raw(right,"code",step.nc);
      add(right,"p","比對程式與核准版本的識別碼。掃碼不驗證機台內檔案。");
    }else if(step.kind==="measure")add(right,"p","逐點記錄件號 1 的實測值，核對本面後再掃碼。");
  }
  function editPoint(point,r){
    const box=add(right,"div",undefined,"ppf-entry");
    raw(box,"b",point.id+" · "+(point.thread??point.location??fmt(point.nominal)+" mm"));
    if(point.hole)raw(box,"span","XY ("+fmt(point.x)+", "+fmt(point.y)+") mm");
    add(box,"span",point.gauge);
    function number(key,label,value){
      const l=add(box,"label",label),n=add(l,"input",undefined,undefined,key);
      n.type="number";n.step=key==="piece"?"1":"any";n.min=key==="piece"?"1":"0";n.value=value??"";return n;
    }
    if(!point.source){
      const min=number("min","下限 mm"),max=number("max","上限 mm");
      button(box,"確認圖面範圍","limit",()=>act({type:"limit",id:point.id,min:min.valueAsNumber,max:max.valueAsNumber}));
    }else{
      if(point.kind==="depth")add(box,"span","核對孔底與鑽尖深度定義。");
      if(point.kind==="thread")add(box,"span","依核准規範確認通端及止端，符合填 1，不符填 0。");
      else raw(box,"span",fmt(point.min)+" – "+fmt(point.max)+" mm");
      const piece=number("piece","件號",point.first==null?1:point.series.at(-1).piece+1);
      const value=number("value",point.kind==="thread"?"量規結果":"實測 mm");
      const save=()=>act({type:"import",samples:[{job:ctx.job,id:point.id,piece:piece.valueAsNumber,value:value.valueAsNumber}]});
      button(box,"記錄讀值","record",save);
      value.onkeydown=e=>{if(e.key==="Enter")save();};
    }
    if(point.series.length){
      const entries=add(box,"details");add(entries,"summary","依件號查看歷次量測");
      raw(entries,"small",point.series.map(s=>"#"+s.piece+"  "+fmt(s.value)).join("   ·   "));
    }
    if(selected)button(box,"回到目前步驟","back",()=>{selected=null;render();});
  }
  function controls(r){
    tools.replaceChildren();
    const file=add(tools,"input",undefined,undefined,"file");file.type="file";file.accept=".csv,.json";file.hidden=true;
    const ticket=display;
    file.onchange=async()=>{
      const f=file.files[0];file.value="";
      if(!f)return;
      try{
        await factoryProofImport(state,ctx,f,ticket,()=>file.isConnected&&root.isConnected);
        if(root.isConnected){selected=null;render();}
      }catch(e){message.textContent=uiText(e.message);}
    };
    const prefix="Open-JCAM-"+shortJob;
    button(tools,"匯入 CSV／JSON","import",()=>file.click()).disabled=r.stale||!r.active||r.draft.paused;
    button(tools,"下載量測範本","template",()=>downloadText(prefix+"-inspection.csv",
      ["job,id,piece,value",...r.rows.map(p=>[ctx.job,p.id,1,""].join(","))].join("\r\n"),"text/csv")).disabled=!r.active;
    button(tools,"輸出量測 CSV","csv",()=>downloadText(prefix+"-readings.csv",
      ["job,id,piece,value",...r.draft.samples.map(s=>[s.job,s.id,s.piece,s.value].join(","))].join("\r\n"),
      "text/csv")).disabled=r.stale||!r.draft.samples.length;
    button(tools,"下載掃碼清單","labels",()=>downloadText(prefix+"-codes.csv",
      ["step,code",...r.steps.map(s=>s.id+",JC7|"+ctx.job+"|"+s.id)].join("\r\n"),"text/csv")).disabled=!r.active||r.stale;
    button(tools,"首件報告草稿","report",()=>downloadText(prefix+"-first-piece.json",
      JSON.stringify(factoryProofReport(state,ctx),null,2),"application/json")).disabled=r.stale;
    if(r.demo)button(tools,"填入三件範例讀值","demo",()=>act({type:"demo"})).disabled=!!r.draft.samples.length||r.stale||!r.active||r.draft.paused;
    if(ctx.data.floor){
      if(r.stale)button(tools,"另存舊草稿","save-old",()=>downloadText("inspection-old.json",JSON.stringify(ctx.data.floor,null,2),"application/json"));
      button(tools,"重新開始","reset",()=>{
        if(confirm(uiText("這會清除本次掃碼與量測草稿，請先另存報告。確定重新開始？")))act({type:"reset"});
      }).disabled=!r.active;
    }
  }
  function table(r){
    details.replaceChildren();
    const head=add(details,"div",undefined,"ppf-bar");
    add(head,"h3","檢驗計畫與偏差");
    add(head,"small","點選測點查看位置與讀值。量具僅供選型，須核對校正、精度與量程。");
    const wrap=add(details,"div",undefined,"ppf-scroll");
    const t=add(wrap,"table"),tr=add(add(t,"thead"),"tr");
    for(const label of ["測點","公稱／規格","範圍 mm","建議量具","首件","最新偏差 mm","趨勢","判讀"])add(tr,"th",label);
    const body=add(t,"tbody");
    for(const p of r.rows){
      const row=add(body,"tr");row.dataset.proofPoint=p.id;row.dataset.status=p.status;
      const cell=add(row,"td");
      const pick=button(cell,p.id,"point",()=>{selected=p.id;render();right.scrollIntoView({block:"nearest"});});
      pick.setAttribute("aria-pressed",String(selected===p.id));
      if(p.kind==="depth")add(cell,"small","孔深");
      if(p.location)raw(cell,"small",p.location);
      raw(row,"td",p.thread??fmt(p.nominal));
      const limit=add(row,"td");
      if(p.source){
        if(p.kind!=="thread")raw(limit,"span",fmt(p.min)+" – "+fmt(p.max));
        add(limit,"small",sources[p.source]);
      }else add(limit,"span","待指定");
      add(row,"td",p.gauge);
      raw(row,"td",fmt(p.first));raw(row,"td",fmt(p.delta));
      const trend=add(row,"td"),values=p.series.slice(-8).map(s=>s.value);
      const range=Math.max(...values)-Math.min(...values);
      raw(trend,"span",values.map(v=>range?"▁▂▃▄▅▆▇█"[Math.round(7*(v-Math.min(...values))/range)]:"▄").join("")||"—");
      raw(trend,"small",p.series.length?"#"+p.series.at(-1).piece+" · "+fmt(p.last):"");
      badge(add(row,"td"),p.status);
    }
  }
  function render(){
    message.textContent="";current.replaceChildren();right.replaceChildren();
    const r=factoryProveInspection(state,ctx),step=r.step;
    display=factoryProofTicket(ctx,r);
    const point=r.rows.find(p=>p.id===selected)??(step?.kind==="measure"?
      r.rows.find(p=>p.side===step.side&&p.status!=="pass"):null);
    badge(current,r.status,"status");
    raw(current,"b",[state.meta?.drawing,state.meta?.revision,ctx.lot,shortJob].filter(Boolean).join(" · "));
    raw(current,"span",r.index+" / "+r.steps.length);
    if(r.demo)add(right,"small","教學範例，公差與量測均不得用於實際驗收。");
    const label=add(right,"h2",step?kind[step.kind]:r.status==="pass"?kind.done:labels[r.status],undefined,"step");
    if(step?.side&&step.kind!=="job")raw(label,"span"," · "+step.side);
    if(step&&r.active&&!r.stale)instructions(step);
    if(r.reasons.length)add(right,"p",r.reasons.map(s=>uiText(s)).join(" "),"ppf-reasons");
    if(point&&!r.stale&&r.active&&!r.draft.paused)editPoint(point,r);
    if(r.token){
      const scanBar=add(right,"div",undefined,"ppf-scan");
      const input=add(scanBar,"input",undefined,undefined,"scan");input.placeholder=uiText("掃描工單或步驟條碼");
      input.setAttribute("aria-label",input.placeholder);input.autocomplete="off";
      const submit=()=>{act({type:"scan",value:input.value});input.select();};
      const next=button(scanBar,"核對並繼續","next",submit);
      input.disabled=next.disabled=!!(r.blocked||r.pending||selected);
      input.onkeydown=e=>{if(e.key==="Enter"&&!e.isComposing)submit();};
      raw(right,"code",r.token,undefined,"token");
      if(!input.disabled)input.focus({preventScroll:true});
      button(right,r.draft.paused?"返回演練":"異常暫停","pause",()=>act({type:"pause"}));
    }
    const progress=add(right,"details");
    add(progress,"summary","步驟紀錄與條碼內容");
    for(const [i,s] of r.steps.entries()){
      const line=add(progress,"div");
      raw(line,"span",(i<r.index?"✓ ":i===r.index?"▶ ":"○ ")+s.id+"  ");
      add(line,"span",kind[s.kind]);
      if(r.active)raw(line,"code","JC7|"+ctx.job+"|"+s.id);
    }
    draw(r.active?step:null,point);
    controls(r);table(r);
  }
  render();
}
