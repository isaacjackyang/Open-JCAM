// The guide consumes the verified route, never the previous order's NC,
// acknowledgments, readings or release status. Point coordinates are local
// to each setup. They are not physical machine positions.
const factoryFloorLabels={flip:"翻面",fixture:"裝夾",zero:"原點",tool:"刀具",program:"程式",measure:"量測",done:"交接"};
const factoryFloorMethods={face:"面銑",rect_profile:"外形銑削",spot:"點鑽",drill:"鑽孔",tap:"攻牙",peck:"啄鑽"};
function factoryFloorDemo(state){
  // Use the same fixture generator, program replay and guard as a user part.
  state.blank.kind="box";state.guard.clamps=[];
  state.vise={jawHeight:40,jawWidth:125,opening:150,pairs:"100×5×37",assumed:false};
  state.meta.datum=uiText("範例沿 X 置中，靠固定鉗口。翻面後以 A 面承靠。");
  for(const g of state.groups)if(g.side==="A")g.rule.entry="A";
  state.measurements=[];
}
function factoryFloorTools(result,p){
  return [...new Set(p.ops.map(o=>o.tool))].map(id=>({
    tool:result.project.tools.find(t=>t.id===id),
    ops:p.ops.filter(o=>o.tool===id)
  }));
}
function factoryFloorPoint(setup,g,n=0){
  const h=g.holes[n];
  return {id:setup.id+" · "+g.no+" · "+(n+1),side:setup.id,group:g.no,hole:h.id,
    x:h.x,y:h.y,top:h.top,dia:h.dia,nominal:h.dia,actual:null};
}
function factoryFloorPrepare(state){
  if(state.floor)return;
  const plan=state.plans[state.choice],old=state.measurements;
  const source=JSON.stringify([state.cad.sha256,state.meta.drawing,state.meta.revision,state.meta.material]);
  const same=!state.measurementSource||source===state.measurementSource;
  state.measurementSource=source;
  function inherit(row,saved){
    if(same&&saved&&Number.isFinite(saved.min)&&Number.isFinite(saved.max)&&saved.min<=row.nominal&&row.nominal<=saved.max){
      row.min=saved.min;row.max=saved.max;
    }else if(state.demo){
      row.min=+(row.nominal-.02).toFixed(4);row.max=+(row.nominal+.02).toFixed(4);
    }
    return row;
  }
  const rows=[];
  for(const setup of plan.setups){
    for(const g of setup.groups){
      // A nominal thread diameter is not an acceptance test for a thread.
      if(g.rule.kind==="tap")continue;
      const row=factoryFloorPoint(setup,g);
      const saved=old.find(m=>m.id===row.id&&m.side===row.side&&m.hole===row.hole&&m.nominal===row.nominal);
      rows.push(inherit(row,saved));
      for(let i=1;i<g.holes.length;i++){
        const extra=factoryFloorPoint(setup,g,i);
        const prior=old.find(m=>m.id===extra.id&&m.hole===extra.hole&&m.side===setup.id&&m.nominal===extra.nominal);
        if(prior)rows.push(inherit(extra,prior));
      }
    }
    for(const m of old.filter(m=>m.manual===true&&m.side===setup.id)){
      const item={id:setup.id+" · M"+(1+rows.filter(r=>r.side===setup.id).length),side:setup.id,manual:true,actual:null};
      if(typeof m.location==="string")item.location=m.location;
      if(same)for(const key of ["nominal","min","max"])if(Number.isFinite(m[key]))item[key]=m[key];
      rows.push(item);
    }
    if(!rows.some(m=>m.side===setup.id)){
      // A facing-only setup or a tap-only face needs an explicit drawing
      // dimension. Never guess a tolerance or confuse a pilot with a thread.
      rows.push({id:setup.id+" · M1",side:setup.id,manual:true,actual:null});
    }
  }
  state.measurements=rows;
  state.floor={index:0,kind:"fixture",point:0,toolIndex:0};
  state.entries={};state.checks={};
}
function factoryFloorContext(state){
  const f=state.floor,plan=state.plans[state.choice],result=plan?.result;
  const p=result?.programs[f?.index],setup=plan?.setups[f?.index];
  if(!p||!setup)return null;
  const rows=state.measurements.filter(m=>m.side===p.id),tools=factoryFloorTools(result,p);
  const report=state.report?.floor;
  return {f,plan,result,p,setup,rows,tools,report,
    blocked:!report||report.index!==f.index||report.training_only!==false||
      !state.meta.revision?.trim()||factoryGuardRoute(plan)!=="clear"};
}
function factoryFloorScene(state){
  const ctx=factoryFloorContext(state);
  if(!ctx||ctx.blocked)return null;
  const {f,plan,p,setup,rows,tools}=ctx;
  const kind=f.kind==="done"?"measure":f.kind;
  const current=tools[f.toolIndex];
  const groups=kind==="tool"?setup.groups.filter(g=>current?.ops.some(o=>o.group===g.no)):setup.groups;
  const points=kind==="measure"?rows.filter(m=>!m.manual):["tool","program"].includes(kind)?groups.flatMap(g=>g.holes):[];
  const legend={flip:"橘色箭頭為繞 X 軸翻面方向。動畫只表示工件朝向。",
    fixture:"綠色為墊塊，藍色為鉗口，紫色為壓板。僅顯示已建模的治具。",
    zero:"三軸交點為本面工件座標原點。標記不代表已實測。",
    tool:"刀具為分解示意，位置不代表進刀點或安全高度。",
    program:"本面孔群依程式順序列於右側。此圖不模擬實機運動。",
    measure:points.length?"紫色標記為本次量測位置，座標依目前裝夾面顯示。":"請依圖面指定本面量測位置。"};
  return {kind,tool:kind==="tool"?current?.tool:null,points,focus:kind==="measure"?f.point:0,
    origin:[0,0,0],from:plan.setups[f.index-1]?.id??null,legend:legend[kind]};
}
function factoryFloorSidebar(host,state,{add,row,fmt}){
  const ctx=factoryFloorContext(state);
  if(!ctx)return;
  for(const [i,p] of ctx.result.programs.entries()){
    const item=row(host,"fac-setup-line");
    if(ctx.f.index===i)item.classList.add("current");
    add(item,"b",p.name+" · "+uiText(p.id==="A"?"A 正面":"B 背面"));
    add(item,"span","G"+p.wcs+" · "+fmt(p.seconds)+" s");
    add(item,"small",ctx.report?.rows[i]?.safety?.length?"暫停演練，請覆核":
      ctx.report?.rows[i]?.complete?"已核對":i===ctx.f.index?"目前裝夾":"待核對");
  }
}
function factoryFloorToken(digest,meta,p){
  return ["JC1",digest.slice(0,12),p.id,encodeURIComponent(meta.revision),p.nc_sha256.slice(0,12)].join("|");
}
function factoryFloorPanel(panel,state,helpers){
  const {add,line,row,button,fileButton,field,card,metrics,fmt,assess,sides,refreshFloor,show,reasons}=helpers;
  const {f,plan,result,p,setup,rows,tools,report,blocked}=factoryFloorContext(state);
  const {meta,measurements}=state,entry=state.entries[p.id]??={tool_ids:[]};
  const digest=state.report?.snapshot_sha256,code=p.nc_sha256.slice(0,12);
  const face=uiText(sides[p.id]),wcs="G"+p.wcs;
  const title=card(panel);
  title.classList.add("fac-guide-header");
  title.dataset.floor=blocked?"blocked":f.kind;
  const top=row(title);
  add(top,"strong",p.name+" · "+face+" · "+wcs);
  uiVerbatim(add(top,"span",meta.drawing+" · "+uiText("版次")+" "+(meta.revision||"—")+" · "+(meta.material||"—")));
  add(top,"b","虛擬演練，禁止上機");
  if(!blocked&&f.kind!=="done"){
    button(top,"異常暫停",async()=>{
      entry.paused=true;
      await assess();
      stop("已暫停演練，請通知負責人。");
    },"fac-pause").dataset.floorAction="pause";
  }
  const stages=[...(f.index?["flip"]:[]),"fixture","zero","tool","program","measure"];
  const strip=add(title,"ol",undefined,"fac-guide-steps");
  for(const [i,k] of stages.entries()){
    const li=add(strip,"li");
    li.dataset.kind=k;
    const past=f.kind==="done"||i<stages.indexOf(f.kind);
    add(li,"b",past?"✓":String(i+1));
    add(li,"span",factoryFloorLabels[k]);
    if(!blocked)li.className=k===f.kind?"current":past?"past":"";
  }
  function stop(message,details={}){
    f.stop=message;
    (state.events??=[]).push({at:new Date().toISOString(),step:p.name,kind:f.kind,reason:message,
      snapshot:digest,entries:structuredClone(entry),measurements:structuredClone(rows),...details});
    refreshFloor();
  }
  const submit=(to,label,fn,key="next")=>{
    const b=button(to,label,fn,"primary");
    b.dataset.floorAction=key;
    return b;
  };
  function go(kind){
    f.kind=kind;delete f.stop;
    refreshFloor();
  }
  function reset(i){
    for(const s of plan.setups.slice(i)){
      delete state.entries[s.id];delete state.checks[s.id];
      for(const m of measurements)if(m.side===s.id)m.actual=null;
    }
    state.floor={index:i,kind:i?"flip":"fixture",point:0,toolIndex:0};
  }
  const action=card(panel);
  action.classList.add("fac-guide-action");
  const heading=(n,txt)=>{
    const h=row(action,"fac-guide-heading");
    add(h,"span",n);add(h,"h3",txt);
  };
  const fail=add(action,"div");
  if(f.stop&&!blocked){
    fail.dataset.floorStop=f.kind;fail.setAttribute("role","alert");fail.className="fac-halt";
    add(fail,"strong","停止並通知負責人 · "+(meta.contact||uiText("異常聯絡人待填")));
    line(fail,f.stop);
  }
  const next=()=>row(action,"fac-guide-buttons");
  function sideButtons(to,value){
    for(const id of ["A","B"]){
      const b=button(to,sides[id],()=>{
        entry.side=id;
        if(id!==p.id)return stop("朝向不符，請核對正反面與定位邊。");
        if(f.kind==="flip"){entry.flip=true;go("fixture");}
        else{delete f.stop;refreshFloor();}
      },value===id?"selected":"");
      b.dataset.face=id;
    }
  }
  if(blocked){
    action.classList.add("fac-stop-card");
    heading("!","停止演練，先排除風險");
    if(entry.paused){
      line(action,"已暫停演練，請通知負責人。","fac-alert");
      line(action,"此按鈕只暫停畫面引導，無法停止實體機台。");
      uiVerbatim(line(action,meta.contact||uiText("異常聯絡人待填")));
      button(next(),"排除後從本面重驗",async()=>{reset(f.index);await assess();refreshFloor();}).dataset.floorAction="resume";
    }
    const why={sequence:"裝夾順序不符",program:"程式、座標或回讀結果不符",stock:"前序剩料或版本不符",
      guard:"裝夾或間隙未通過",near:"近接待覆核",collision:"干涉或保留間隙不足",shank:"刀桿直徑待核對",
      scope:"機件檢查缺項",tool:"刀具資料不符",intent:"加工要求不完整",paused:"已暫停演練，請通知負責人。"};
    if(!meta.revision?.trim())line(action,"圖號或版次待確認","fac-alert");
    if(!report)line(action,"請先完成分面程式回讀。","fac-alert");
    for(const [i,rec] of (report?.rows??[]).entries()){
      if(!rec.safety.length||rec.safety.every(k=>k==="paused"))continue;
      const op=result.programs[i];
      line(action,op.name+" · "+rec.safety.map(key=>uiText(why[key]??"檢查不完整")).join(" · "),"fac-alert");
      factoryGuardCard(action,op.guard,result.project.tools,{...helpers,scope:op.scope});
    }
    submit(next(),"返回方案檢查",()=>show(1),"review");
  }else if(f.kind==="flip"){
    heading("↻","翻面後，哪一面朝上？");
    line(action,"依現場停機與防止意外啟動程序確認後，才可由受訓人員接觸工件。","fac-alert");
    line(action,"繞 X 軸翻轉 180°。左右位置不變，前後對調。對照已完成的通孔與基準邊，再核對朝上面。");
    if(state.blank.kind==="box")line(action,"繞 X 翻面，以已修面與加工邊承靠，核對原點後再修餘料。");
    line(action,uiText("前序剩料 {id} · 已與本面毛坯比對",{id:p.stock.before_sha256.slice(0,12)}));
    const bar=next();
    sideButtons(bar);
    button(bar,"重播翻面",refreshFloor).dataset.floorAction="replay";
  }else if(f.kind==="fixture"){
    heading(f.index?"02":"01","核對圖版、朝向與夾持");
    const b=state.blank,s=b.support;
    if(b.kind==="box"&&s){
      const stock=[b.width,b.height,b.thickness].map(n=>fmt(n+2*b.allowance)).join(" × ");
      metrics(action,[[f.index?"前序剩料":"毛坯 mm",f.index?p.stock.before_sha256.slice(0,10):stock],
        ["兩支等高墊塊 mm",[s.length,s.width,s.height].map(fmt).join(" × ")],["建議夾持 mm",fmt(s.grip)]]);
      line(action,"兩支墊塊沿 X 置中，分靠兩側鉗口。核對承靠面、通孔避空與夾持高度。");
      line(action,f.index?"A 面朝下，以已修好的面和側邊承靠。檢查毛邊與夾屑。":"先保留下方夾持區，確認修面、外形及孔加工的避空。");
      if(s.assumed||!s.stock)line(action,"理論尺寸，未核對庫存","fac-alert");
    }else{
      const clamps=p.guard.bodies.map(b=>factoryGuardName(b.id)).join(" · ");
      uiVerbatim(line(action,clamps));
      line(action,"請依已覆核的治具圖確認承靠面、壓板和夾持範圍。");
    }
    uiVerbatim(line(action,meta.datum||uiText("靠邊與夾持方式待核對"),meta.datum?"":"fac-alert"));
    const bar=row(action,"fac-guide-choice");
    add(bar,"b","現場朝向");sideButtons(bar,entry.side);
    const grid=add(action,"div",undefined,"fac-fields");
    const rev=field(grid,"現場圖版",entry,"rev","text",()=>{delete entry.ticket;delete entry.code;});
    rev.autocomplete="off";
    const token=field(grid,"貼上作業單核對碼，可代填版次及程式",entry,"scan","text");
    token.maxLength=3200;token.autocomplete="off";token.placeholder="JC1|…";
    const fixture=async()=>{
      if(entry.scan?.trim()){
        if(entry.scan.trim()!==factoryFloorToken(digest,meta,p)){
          delete entry.ticket;delete entry.code;
          return stop("核對碼與工單、裝夾面、圖版或程式不符。");
        }
        entry.ticket=digest.slice(0,12);entry.code=code;entry.rev=meta.revision;
        delete entry.scan;
      }
      if(entry.side!==p.id)return stop("朝向不符，請核對正反面與定位邊。");
      if(!entry.rev||entry.rev!==meta.revision)return stop("圖版不符，請核對最新圖面。");
      entry.fixture=true;await assess();
      go("zero");
    };
    submit(next(),"夾持與靠邊已核對",fixture);
  }else if(f.kind==="zero"){
    heading("XYZ","核對工件原點與座標系");
    metrics(action,[["座標系",wcs],["裝夾原點 mm",p.origin_mm.map(fmt).join(", ")],["模型基準 mm",setup.model_origin_mm.map(fmt).join(", ")]]);
    line(action,"對照三軸交點與基準邊，核對本面實測原點和工件偏置。翻面後必須重新找正。");
    if(result.inferred_setups.includes(p.id))line(action,"本面原點為推定值，禁止直接套用。","fac-alert");
    line(action,"已核對原點後，選擇現場顯示的座標系。");
    const bar=next();
    for(const n of [54,55,56,57,58,59]){
      button(bar,"G"+n,async()=>{
        entry.wcs=n;entry.zero=n===p.wcs;
        if(!entry.zero)return stop("座標系不符，停止並重新核對原點。");
        await assess();go("tool");
      }).dataset.wcs=n;
    }
  }else if(f.kind==="tool"){
    const {tool:t,ops}=tools[f.toolIndex];
    const toolName=ops.map(o=>uiText(factoryFloorMethods[o.method]??o.method)).join(" / ");
    heading("T"+t.slot,toolName+" · Ø"+fmt(t.diameter_mm)+" mm");
    const lineup=row(action,"fac-tool-line");
    for(const [i,{tool}] of tools.entries()){
      const tag=add(lineup,"span",(i<f.toolIndex?"✓ ":"")+"T"+tool.slot);
      if(i===f.toolIndex)tag.classList.add("current");
    }
    metrics(action,[["伸出量 mm",fmt(t.stickout_mm)],["刃長 mm",fmt(t.flute_mm)],["刀柄 Ø × 長 mm",fmt(t.holder_diameter_mm)+" × "+fmt(t.holder_length_mm)]]);
    uiVerbatim(line(action,uiText("刀具識別碼")+"  "+t.id+" · "+[...new Set(ops.map(o=>uiText(o.group)))].join(" / ")));
    if(result.virtual_tools.includes(t.id))line(action,"虛擬刀具，尚未核對實刀。","fac-alert");
    line(action,"核對刀具標記、刀徑、伸出量、刀柄及刀補。選擇對應刀位或掃描刀具識別碼。");
    const select=async id=>{
      if(id!==t.id)return stop("刀具不符，請核對刀位、刀具識別碼與刀補。",{observed:id});
      entry.tool_ids.push(id);
      if(f.toolIndex+1<tools.length){f.toolIndex++;go("tool");return;}
      entry.tools=true;
      await assess();
      if(!state.report.floor.rows[f.index].checks.tools){
        f.toolIndex=0;entry.tool_ids=[];entry.tools=false;
        return stop("刀具資料不符");
      }
      go("program");
    };
    const bar=next();
    for(const {tool} of tools){
      const b=button(bar,"T"+tool.slot,()=>select(tool.id));
      b.dataset.slot=tool.slot;
    }
    const scan=row(action,"fac-guide-scan");
    const value={};
    const input=field(scan,"刀具識別碼",value,"observed","text");
    const scanButton=button(scan,"核對刀具",()=>select(value.observed?.trim()??""));
    input.onkeydown=e=>{if(e.key==="Enter"){e.preventDefault();scanButton.click();}};
  }else if(f.kind==="program"){
    heading(p.name,"核對本面程式");
    const name=p.name+"-"+p.nc_sha256.slice(0,10)+".virtual.nc.txt";
    uiVerbatim(add(action,"code",name,"fac-guide-file"));
    line(action,uiText("作業單 {id} · 程式 {nc}",{id:digest.slice(0,12),nc:code})+" · "+wcs);
    line(action,"僅比對本面虛擬程式，不會送出 NC 或啟動機台。");
    const ops=add(action,"div",undefined,"fac-floor-ops");
    for(const [i,o] of p.ops.entries()){
      const r=row(ops);
      add(r,"small",String(i+1).padStart(2,"0"));
      add(r,"b","T"+o.slot);add(r,"span",uiText(factoryFloorMethods[o.method]??o.method));
      add(r,"small",uiText(o.group)+" · Ø"+fmt(o.diameter));
    }
    if(entry.ticket)line(action,"作業單核對碼已比對，請再核對程式名稱與座標系。","fac-ok");
    else{
      const codeInput=field(action,"程式識別碼前 12 碼",entry,"code","text");
      codeInput.maxLength=12;codeInput.autocomplete="off";
    }
    const verify=async()=>{
      if(entry.code!==code)return stop("程式不符，請核對裝夾面、版次與檔案內容。");
      await assess();
      const rec=state.report.floor.rows[f.index];
      if(state.report.floor.training_only||rec.issues.some(k=>k!=="inspection"))
        return stop("本面尚有未核對項目，請重新核對本面。");
      go("measure");
    };
    const bar=next();
    submit(bar,"程式與座標系已核對",verify);
    fileButton(bar,"選擇程式檔比對全文",".txt,.nc,.tap,.ngc",async file=>{
      // Compare the complete text, never execute or import a submitted program.
      entry.code="";delete entry.ticket;
      if(file.size>32*1024*1024)return stop("程式不符，請核對裝夾面、版次與檔案內容。");
      const text=await file.text();
      if(text!==p.nc&&text!=="(VIRTUAL PREVIEW ONLY - DO NOT RUN)\n"+p.nc)
        return stop("程式不符，請核對裝夾面、版次與檔案內容。");
      entry.code=code;
      await verify();
    }).dataset.floorAction="file";
  }else if(f.kind==="measure"){
    const m=rows[f.point],g=setup.groups.find(g=>g.no===m.group);
    heading("mm","首件量測");
    if(state.demo)line(action,"範例公差僅供演練。實際工單請依核准圖面與檢驗計畫。");
    line(action,"每組直孔先標一個代表孔。請按圖面補足檢驗點，未指定公差不判合格。");
    const tabs=row(action,"fac-point-tabs");
    for(const [i,q] of rows.entries()){
      const b=button(tabs,(q.actual!=null?"● ":"")+(q.group?q.group+" · "+q.id.split(" · ").at(-1):q.id),
        ()=>{f.point=i;refreshFloor();},i===f.point?"selected":"");
      b.dataset.measurePoint=i;
    }
    if(g){
      metrics(action,[["孔群",g.no+" · Ø"+fmt(m.dia)],["X / Y mm",fmt(m.x)+" / "+fmt(m.y)],["孔口 Z mm",fmt(m.top)]]);
      if(!g.holes[0].through)line(action,"盲孔只演練孔徑檢查，孔底及全徑深度另行核對。","fac-alert");
      const remaining=g.holes.map((h,i)=>factoryFloorPoint(setup,g,i)).filter(x=>!rows.some(q=>q.id===x.id));
      if(remaining.length)button(action,uiText("加入同組其餘 {n} 孔",{n:remaining.length}),()=>{
        for(const point of remaining)measurements.push({...point,min:m.min,max:m.max});
        refreshFloor();
      }).dataset.floorAction="expand";
    }else{
      field(action,"孔群與量測位置",m,"location","text").readOnly=m.actual!=null;
    }
    const values=add(action,"div",undefined,"fac-fields");
    const feedback=line(action,"","fac-guide-feedback");
    feedback.setAttribute("aria-live","polite");
    const update=()=>{
      const known=[m.nominal,m.min,m.max,m.actual].every(Number.isFinite);
      for(const input of values.querySelectorAll("input"))
        if(input.dataset.field!=="actual")input.readOnly=m.actual!=null||(!m.manual&&input.dataset.field==="nominal");
      const location=action.querySelector('[data-field=location]');
      if(location)location.readOnly=m.actual!=null;
      const pass=known&&m.min<=m.actual&&m.actual<=m.max&&m.min<=m.nominal&&m.nominal<=m.max;
      feedback.textContent=known?uiText("偏差 {d} · {status}",{d:fmt(m.actual-m.nominal),status:uiText(pass?"範圍內":"超差")}):uiText("待量測");
      feedback.className=known?pass?"fac-ok":"fac-alert":"";
    };
    for(const [k,label] of [["nominal","公稱"],["min","下限"],["max","上限"],["actual","實測"]]){
      const input=field(values,label,m,k,"number",update);
      if(k==="nominal"&&!m.manual)input.readOnly=true;
      if((k==="min"||k==="max")&&m.actual!=null)input.readOnly=true;
      if(k==="actual")input.classList.add("fac-reading");
    }
    update();
    const taps=setup.groups.filter(g=>g.rule.kind==="tap");
    if(taps.length){
      const label=add(action,"label",undefined,"fac-check");
      const confirm=add(label,"input");confirm.type="checkbox";confirm.dataset.field="threads";confirm.checked=!!entry.threads;
      confirm.onchange=()=>{entry.threads=confirm.checked;};
      add(label,"span",taps.map(g=>g.no+" M"+fmt(g.rule.nominal)+" × "+fmt(g.rule.pitch)).join(" / ")+" · "+uiText("已按圖面核對螺紋規格與量規結果"));
    }
    const validate=q=>[q.nominal,q.min,q.max,q.actual].every(Number.isFinite)&&
      q.min<=q.nominal&&q.nominal<=q.max&&q.actual>=q.min&&q.actual<=q.max&&(!q.manual||q.location?.trim());
    const check=async()=>{
      const index=rows.findIndex(q=>!validate(q));
      if(index!==-1){
        const q=rows[index];f.point=index;
        const failed=[q.actual,q.min,q.max].every(Number.isFinite)&&(q.actual<q.min||q.actual>q.max);
        return stop(failed?"首件超差，停止並通知負責人。":"請核對量測位置、公稱值、上下限與實測值。");
      }
      if(taps.length&&!entry.threads)return stop("螺紋規格與量規結果待核對。");
      await assess();
      if(!state.report.floor.can_advance)return stop("本面尚有未核對項目，請重新核對本面。");
      state.checks[p.id]={...state.report.floor.rows[f.index].checks};
      if(plan.setups[f.index+1]){
        f.index++;f.point=0;f.toolIndex=0;f.kind="flip";delete f.stop;
        await assess();refreshFloor();
      }else{
        await assess();go("done");
      }
    };
    const bar=next();
    button(bar,"清除讀值後重核公差",()=>{
      m.actual=null;delete entry.threads;go("measure");
    });
    if(f.point+1<rows.length){
      submit(bar,"下一個量測點",()=>{
        if(!validate(m))return check();
        f.point++;go("measure");
      },"nextPoint");
    }else submit(bar,plan.setups[f.index+1]?"核對本面並查看翻面":"核對並完成演練",check,"finish");
    button(bar,"新增量測位置",()=>{
      measurements.push({id:p.id+" · M"+(rows.length+1),side:p.id,manual:true,actual:null});
      f.point=rows.length;refreshFloor();
    });
  }else if(f.kind==="done"&&report.can_advance){
    heading("✓","演練完成，尚未取得量產授權。");
    for(const rec of report.rows){
      const summary=measurements.filter(q=>q.side===rec.id).map(q=>(q.location||q.id)+" · "+fmt(q.actual)+" mm");
      uiVerbatim(line(action,uiText(sides[rec.id])+"  /  "+summary.join(" · "),"fac-ok"));
    }
    line(action,"實機須由受訓且獲授權人員依廠內程序確認。");
  }
  const footer=card(panel);
  const controls=row(footer);
  button(controls,"下載可列印作業單",async()=>{
    await assess();
    downloadText("Open-JCAM-"+state.report.snapshot_sha256.slice(0,12)+".virtual.html",
      factorySheet(state.cad,plan,meta,measurements,state.report.snapshot_sha256,state.checks,state.report.floor),"text/html");
  }).dataset.floorAction="sheet";
  if(!blocked){
    const restart=async i=>{reset(i);await assess();refreshFloor();};
    button(controls,"重新核對本面",()=>restart(f.index)).dataset.floorAction="reset";
    if(f.index)button(controls,"從前一面重驗",()=>restart(f.index-1)).dataset.floorAction="back";
    const details=add(footer,"details");
    add(details,"summary",uiText("檢查間隙")+" · "+factoryGuardGap(p.guard.closest)+" · "+factoryGuardLabel(p.guard.status));
    factoryGuardCard(details,p.guard,result.project.tools,{...helpers,scope:p.scope});
  }
  line(footer,"此流程不感測實體裝夾與刀具。遇到不符、異音或不確定時停止並通知負責人。");
  reasons(panel);
}
