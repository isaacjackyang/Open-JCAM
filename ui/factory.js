// Staged planning never edits the active workpiece. Every saved order is
// evidence for a comparison, never a release token or an executable NC import.
async function factoryPlanner(part,initialStock){
  if(!applyPendingStock())return;
  const ticket=partTicket, revision=cadRevision;
  const dialog=el("dialog",undefined,"factory-dialog");
  const add=(to,tag,text,cls)=>{const n=el(tag,text,cls);to.append(n);return n;};
  const line=(to,text,cls)=>add(to,"p",text,cls);
  const row=(to,cls="")=>add(to,"div",undefined,"fac-row "+cls);
  const card=(to,title)=>{
    const n=add(to,"section",undefined,"fac-card");
    if(title)add(n,"h3",title);
    return n;
  };
  const fmt=x=>Number.isFinite(x)?(+x.toFixed(3)).toLocaleString("en-US",{maximumFractionDigits:3}):"—";
  const sides={A:"A 正面",B:"B 背面"};
  const names={review:"待確認",drill:"點鑽與鑽孔",tap:"底孔與攻牙",manual:"人工編程",omit:"本工單不加工"};
  const stages=["孔群與圖面","方案與程式","批量估價","現場演練","重複接單","實績回饋"];
  let state,stage=0,face="A",focus=0,highlight=null,view;
  let sight=null, sceneTicket=0, showFixtures=true, showTool=true;
  const head=row(dialog,"fac-head");
  add(head,"strong","整件加工規劃");
  const title=uiVerbatim(add(head,"span"));
  const nav=add(dialog,"nav"),body=add(dialog,"div",undefined,"fac-body");
  const left=add(body,"aside"),panel=add(body,"div",undefined,"fac-panel");
  const footer=row(dialog,"fac-footer"),status=add(footer,"output");
  status.setAttribute("role","status");
  const current=()=>dialog.open&&ticket===partTicket&&revision===cadRevision&&part===partDraft;
  const tell=(message="",bad=false)=>{status.classList.toggle("bad",bad);status.textContent=message;};
  async function run(fn){
    if(body.inert)return;
    if(!current())return tell("工件版本已變更，請關閉後重新規劃。",true);
    body.inert=nav.inert=head.inert=true;
    tell("計算中");
    try{
      const message=await fn();
      if(current())tell(message||"僅供虛擬演練，禁止上機。");
      else tell("工件版本已變更，請關閉後重新規劃。",true);
    } catch(e){tell(e.message,true);}
    finally{body.inert=nav.inert=head.inert=false;}
  }
  function button(to,text,fn,cls=""){
    const b=add(to,"button",text,cls);b.type="button";b.onclick=()=>run(fn);return b;
  }
  function fileButton(to,label,accept,fn){
    const file=add(to,"input");file.type="file";file.accept=accept;file.hidden=true;
    file.onchange=()=>{const f=file.files[0];file.value="";if(f)run(()=>fn(f));};
    return button(to,label,()=>file.click());
  }
  function field(to,label,obj,key,type="number",onEdit){
    const wrap=add(to,"label");add(wrap,"span",label);
    const choices=typeof type==="object",input=add(wrap,choices?"select":"input");
    if(choices)for(const [value,name] of Object.entries(type))add(input,"option",name).value=value;
    else{input.type=type;if(type==="number")input.step="any";else input.maxLength=200;}
    input.dataset.field=key;
    input.value=obj[key]??"";
    input.oninput=()=>{
      obj[key]=type==="number"?(input.value===""?null:input.valueAsNumber):input.value;
      onEdit?.();
    };
    return input;
  }
  function fields(to,obj,spec,change){
    const grid=add(to,"div",undefined,"fac-fields");
    for(const [key,label,type] of spec)field(grid,label,obj,key,type,change);
    return grid;
  }
  const metrics=(to,items)=>{
    const grid=add(to,"div",undefined,"fac-metrics");
    for(const [label,value] of items){
      const unit=add(grid,"div");add(unit,"span",label);add(unit,"strong",value);
    }
  };
  const plan=()=>state.plans[state.choice];
  const identity=()=>state.meta.drawing+" · "+state.meta.revision;
  function invalidate(){
    sight=null;
    if(state.report?.snapshot_sha256&&plan()?.result)state.obsolete=state.report.snapshot_sha256;
    state.checks={};state.entries={};state.report=null;state.floor=null;
    for(const m of state.measurements)m.actual=null;
  }
  function revise(){
    state.quoteScopeConfirmed=false;
    invalidate();state.plans=[];state.choice=0;state.rejected=[];state.stockWarnings=[];
    state.issues=[...state.scan.warnings];
    const issue=factoryGuardIssue(state.guard,state.blank.kind==="box"?state.vise:null);
    if(issue)state.issues.push(issue);
    if(state.library?.pending)state.issues.push("請先儲存或取消設備修改。");
    if(state.blank.kind==="box"){
      state.holding=factoryHolding(state.blank,state.scan,state.vise,state.selectedPair,state.guard);
      const {support,issue}=state.holding;
      state.blank.support=support??null;state.blank.grip=support?.grip??null;
      // Keep the original near-contact lesson. On new workpieces increase
      // clearance only if both profiles still leave the required grip.
      const b=state.blank, gap=Math.max(1,(state.guard.warning_mm??1)+.5);
      b.profile_gap_mm=((!state.demo||state.demo==="floor")&&support&&b.thickness+b.allowance>2*b.grip+2*gap+.2)?gap:1;
      state.holdingIssue=issue;
      state.issues.push(issue??"夾持力、變形及現場治具尺寸待驗證。");
    }else if(state.blank.kind==="round"){
      state.issues.push("圓料僅供孔加工預覽，請核對支撐、防轉及徑向餘量。");
    }else if(state.blank.kind!=="current"){
      state.issues.push(state.blank.data?"鑄件及其他素材的餘量與支撐需人工確認。":"請載入已對位的素材模型。");
    }
    for(const g of state.groups){
      const issue=factoryIssue(g);
      if(issue)state.issues.push(g.no+" · "+issue);
      else if(!g.holes[0].through && g.rule.kind!=="omit")
        state.issues.push(g.no+" · "+uiText("僅預覽鑽尖深度，全徑深度與平底尚未完成。"));
    }
    for(const s of state.scan.setups)for(const p of s.pockets)
      state.issues.push(s.id+" · "+p.face+" · "+uiText("口袋或台階需人工編程"));
    if(!state.meta.material)state.issues.push("材料待確認，暫用 6061-T6 試算。");
    if(!state.meta.datum)state.issues.push("靠邊與夾持方式待核對");
    if(!state.meta.drawing.trim()||!state.meta.revision.trim())state.issues.push("圖號或版次待確認");
    if(state.source.tools.length===0)state.issues.push(state.source.tool_library_name?"已選刀庫沒有可用刀具。":"無實刀表，僅使用虛擬刀具試算。");
    if(view)summary();
  }
  async function assess(){
    const report=await nativeCall("factory-order",factoryAssessment(state));
    if(current())state.report=report;
  }
  function summary(){
    const total=state.groups.reduce((n,g)=>n+g.holes.length,0);
    const count=state.groups.filter(factoryIssue).length;
    totals.replaceChildren();
    metrics(totals,[["物理孔",total],["共用通孔",state.scan.shared],["待處理孔群",count]]);
    const n=state.report?.release.blockers.length??state.issues.length;
    line(totals,uiText("量產鎖定 · {n} 項待核對",{n}),"fac-alert");
    if(state.obsolete)line(totals,uiText("舊作業單 {id} 已失效，須從受影響裝夾重驗。",{id:state.obsolete.slice(0,12)}),"fac-alert");
  }
  const modelBar=row(left),viewport=add(left,"div",undefined,"fac-view");
  const sceneNote=add(left,"div",undefined,"fac-scene-note"),geometry=add(left,"div",undefined,"fac-info");
  const totals=add(left,"div"),groupList=add(left,"div",undefined,"fac-list");
  function locate(target){
    if(!target?.event?.tip_mm)return;
    sight=target;face=target.event.side;highlight=null;showFixtures=true;showTool=true;
    model();view.focusEvent?.();
    left.scrollTop=0;
    if(matchMedia("(max-width:820px)").matches)body.scrollTop=0;
  }
  const helpers={add,row,card,metrics,line,field,fields,button,fileButton,revise,show,run,locate,fmt};
  function drawScene(s,groups,done){
    const version=++sceneTicket, side=s.id;
    const guide=stage===3&&!sight?factoryFloorScene(state):null;
    const selected=stage===1||stage===3?(sight??factoryGuardFocus(plan(),side)):null;
    const event=guide?null:selected?.event;
    const tool=selected?.tools?.find(t=>t.id===event?.tool);
    const options={tool,event,showTool,showFixtures,guard:state.guard,guide,
      showStock:!guide||guide.kind==="fixture",stock:selected?.guard?.stock};
    sceneNote.replaceChildren();
    sceneNote.removeAttribute("data-guard");
    const render=(bodies,reset=true)=>{
      if(!current()||version!==sceneTicket)return;
      const vise=showFixtures&&!event&&!guide&&state.blank.kind==="box"?
        visePreview(state.blank.support?.viseId,bodies):null;
      view.update(state.cad,s,groups,focus,reset,highlight,state.blank,done,{...options,bodies,vise});
    };
    if(selected){
      render(selected.guard.bodies??[]);
      if(guide)line(sceneNote,guide.legend,"fac-guide-caption");
      if(event){
        const box=add(sceneNote,"div",undefined,"fac-guard");
        box.dataset.guard=event.severity;
        add(box,"strong",factoryGuardPair(event)+" · "+factoryGuardGap(event));
        line(box,factoryGuardDetail(event));
        if(event.tip_mm)button(modelBar,"放大檢查",()=>view.focusEvent?.());
      }
      return;
    }
    // No guard result yet. Only the geometry command supplies preview bodies.
    const blank=state.blank.kind==="box"?factoryStockRecord(state):null;
    const request={side,guard:state.guard,blank};
    const key=JSON.stringify(request);
    if(state.geometry?.has(key))return render(state.geometry.get(key));
    render([]);
    if(!state.guard||factoryGuardIssue(state.guard,blank?state.vise:null)){line(sceneNote,"治具資料不完整，暫停顯示。","fac-alert");return;}
    engineCall("factory-fixture",request).then(preview=>{
      if(!current()||version!==sceneTicket)return;
      const cache=state.geometry??=new Map();
      if(cache.size>=8)cache.clear();
      cache.set(key,preview.bodies);
      render(preview.bodies);
    }).catch(e=>{
      if(current()&&version===sceneTicket)line(sceneNote,e.message,"fac-alert");
    });
  }
  function model(){
    if(!state)return;
    const s=state.scan.setups.find(s=>s.id===face);
    modelBar.replaceChildren();
    for(const id of ["A","B"])button(modelBar,sides[id],()=>{face=id;highlight=null;sight=null;model();},face===id?"selected":"")
      .disabled=stage===3&&!!plan()?.result&&id!==face;
    button(modelBar,"俯視",()=>view.reset(true));
    button(modelBar,"等角",()=>view.reset(false));
    if(stage===3&&sight)button(modelBar,"返回引導",()=>{sight=null;model();});
    if(stage!==3)button(modelBar,showFixtures?"隱藏治具":"顯示治具",()=>{showFixtures=!showFixtures;model();}).dataset.layer="fixtures";
    if(stage===1&&(sight?.event||factoryGuardFocus(plan(),face)?.event))
      button(modelBar,showTool?"隱藏刀具":"顯示刀具",()=>{showTool=!showTool;model();}).dataset.layer="tool";
    const ds=state.cad.bounds_mm[1].map((x,i)=>fmt(x-state.cad.bounds_mm[0][i]));
    geometry.textContent=ds.join(" × ")+" mm · "+uiText("單一實體")+" · "+(face==="A"?"+Z":"−Z")+" · "+s.model_origin_mm.map(fmt).join(", ");
    const assigned=stage===1||stage===3?plan()?.setups.find(t=>t.id===face):null;
    const groups=assigned?.groups??state.groups.filter(g=>g.side===face || g.holes[0].reverse)
      .map(g=>g.side===face?g:{...g,holes:g.holes.map(h=>h.reverse)});
    const done=assigned?plan().setups.slice(0,plan().setups.indexOf(assigned))
      .flatMap(step=>step.groups.flatMap(group=>group.holes.filter(h=>h.reverse).map(h=>h.reverse))):[];
    drawScene(s,groups,done);
    if(done.length)geometry.textContent+=" · "+uiText("虛線為前序通孔");
    summary();
    groupList.replaceChildren();
    if(stage===3&&state.floor){
      factoryFloorSidebar(groupList,state,helpers);
      return;
    }
    for(const g of state.groups){
      const h=g.holes[0];
      const b=button(groupList,"",()=>pick(g.idx),g.idx===focus?"picked":"");
      b.dataset.group=g.no;
      add(b,"b",g.no);
      add(b,"span",g.holes.length+" × Ø"+fmt(h.dia)+" · "+(h.through?uiText("通孔"):uiText("深度")+" "+fmt(-h.bottom))+" · "+(h.reverse?"A/B":g.side));
      add(b,"small",names[g.rule.kind],factoryIssue(g)?"bad":"");
    }
  }
  function pick(index){
    if(body.inert && !state)return;
    const g=state.groups[index];
    focus=index;highlight=null;face=g.side;show(0);
    panel.querySelector("[data-edit]")?.scrollIntoView({block:"nearest",container:"nearest"});
  }
  async function prepare(cad,demo=false,stock=null){
    if(!CAM_VALIDATE_CAD(cad))throw Error("請選擇完整的 STEP 或 .cad.json 檔。");
    const scan=await nativeCall("factory-scan",cad);
    if(!current())return;
    const linked=!demo&&sameCadModel(part.cad,cad);
    if(linked && hasPendingToolpaths(part))throw Error("工件有待更新的刀路或 CAD 參照，請先完成更新。");
    const source=linked?structuredClone(part):newMillPart(cad.source);
    if(!linked){
      source.setups=[];source.cad=cad;
      if(demo){
        source.machine={...structuredClone(CAM_PART.machine),bodies:[],collision_pairs:[],macros:[]};
        source.project_post="linuxcnc";source.tools=[];
        delete source.tool_library_name;
      }
    }
    let notes=[];
    if(cad.exchange_base64){
      try{notes=shopPmiNotes(atob(cad.exchange_base64));}
      catch{scan.warnings.push("STEP 註記無法解析，請核對圖面。");}
    }
    const [width,height,thickness]=cad.bounds_mm[1].map((n,i)=>+(n-cad.bounds_mm[0][i]).toFixed(6));
    const blank={kind:stock??(linked&&(source.milling_stock||source.inspection_stock?.min_mm)?"current":"box"),width,height,thickness,allowance:1.5,offset:[0,0,0]};
    if(blank.kind==="round")blank.diameter=Math.ceil(Math.hypot(width,height)+2*blank.allowance);
    const meta={drawing:demo?"JC-008":cad.source.replace(/\.[^.]+$/,""),revision:demo?"A":"",material:linked?source.material_id??"":demo?"6061-T6":"",contact:"",datum:""};
    const state={cad,source,linked,demo,scan,notes,groups:factoryGroups(scan),meta,blank,measurements:[],plans:[],reviewer:{name:""},
      order:demo?{qty:100,good_qty:100,rate:1200,setup_min:20,load_s:15,flip_s:40,measure_s:5,material:68,wear:8,extra:1000,price:170,timing:{}}:{qty:1,good_qty:1,extra:0,timing:{}}};
    state.order.quote=factoryQuoteDefaults();
    if(demo==="quote"||demo==="feedback")Object.assign(state.order,{good_qty:demo==="feedback"?100:98,material:null,wear:null,price:null,extra:500,
      quote:{...factoryQuoteDefaults(),kg_rate:180,tool_price:600,life_min:120,fixture_cost:3000,fixture_batches:10,fixture_per_setup:100}});
    await factoryLibraryInit(state,part);
    return state;
  }
  async function load(cad,demo=false){
    const next=await prepare(cad,demo,initialStock);
    if(!current()||!next)return;
    initialStock=null;
    state?.feedback?.cleanup?.();
    state=next;
    state.feedback=await factoryFeedbackInit(state);
    if(["profit","quote","floor","feedback"].includes(demo))factoryProfitDemo(state);
    if(!current())return;
    title.textContent=cad.source;
    focus=0;face=state.groups[0]?.side??"A";highlight=null;
    view??=CAM_VIEW.factoryView(viewport,i=>{if(!body.inert&&stage!==3)pick(i);});
    if(state.profitDemo){
      sampleDrawing();
      if(demo==="floor")factoryFloorDemo(state);
      revise();state.quoteScopeConfirmed=true;show(0);
      await calculate();
      if(demo==="quote"&&current())show(2);
      if(demo==="feedback"&&current()){factoryFeedbackDemo(state);show(5);}
      if(demo==="floor"&&current())await enterFloor();
      return;
    }
    revise();show(0);
  }
  function blankCard(refreshGuard){
    const {blank:b,vise:v,guard}=state;
    const c=card(panel,"素材與裝夾建議");
    c.dataset.factory="blank";
    const options=row(c);
    for(const [kind,name] of Object.entries({box:"方形素材",round:"圓料",casting:"鑄件素材",forging:"鍛件",precut:"預加工料",other:"其他素材",current:"沿用現有毛坯或成品尺寸"})){
      const btn=button(options,name,()=>{
        if(b.kind===kind)return;
        b.kind=kind;delete b.data;delete b.name;delete b.volume;delete state.order.material;
        if(kind==="round")b.diameter=Math.ceil(Math.hypot(b.width,b.height)+2*b.allowance);
        revise();show(0);
      },kind===b.kind?"selected":"");
      btn.dataset.blank=kind;
    }
    if(b.kind==="current"){
      line(c,state.source.milling_stock||state.source.inspection_stock?.min_mm?"採用工件內的毛坯，只規劃孔加工。":"假設已修至成品外框，只規劃孔加工。");
      return;
    }
    if(b.kind==="round"){
      const out=add(c,"div");
      const preview=()=>{
        out.replaceChildren();
        try{
          const stock=factoryPrepareBlank(state.source,state.cad,b);
          b.volume=stock.volume_mm3;
          metrics(out,[["圓料 mm","Ø "+fmt(b.diameter)+" × "+fmt(b.thickness+2*b.allowance)],["體積 mm³",fmt(b.volume)]]);
          line(out,stock.warnings[0]);
        }catch(e){delete b.volume;line(out,e.message,"bad");}
      };
      fields(c,b,[["diameter","直徑 mm"],["allowance","單面餘量 mm"]],()=>{delete state.order.material;revise();preview();});
      preview();return;
    }
    if(b.kind!=="box"){
      const pick=fileButton(c,"載入素材模型",".step,.stp,.stl,.cad.json,.stock.json,.part.json",async file=>{
        const data=await readWorkbenchCad(file);
        const ready=factoryPrepareBlank(state.source,state.cad,{...b,data,name:file.name});
        b.data=data;b.name=file.name;b.volume=ready.volume_mm3;
        delete state.order.material;
        revise();show(0);
      });
      pick.dataset.factory="blank-model";
      line(c,"素材須與零件使用相同模型座標。只預覽孔加工，外形、餘量與支撐需人工確認。");
      if(b.data)uiVerbatim(line(c,b.name+" · "+fmt(b.volume)+" mm³"));
      return;
    }
    const bar=row(c),summary=add(c,"div");
    const refresh=()=>{
      const s=b.support;
      const preset=factoryVisePreset(v,guard);
      select.value=preset?.id??"";
      step.hidden=!preset;
      summary.replaceChildren();
      const size=[b.width,b.height,b.thickness].map(n=>fmt(n+2*b.allowance)).join(" × ");
      metrics(summary,[["毛坯 mm",b.allowance>0?size:"—"],["建議夾持 mm",fmt(s?.grip)],
        ["兩支等高墊塊 mm",s?[s.length,s.width,s.height].join(" × "):"—"]]);
      if(preset)line(summary,uiText("{model} 型錄模型 · STP 開口 {gap} mm。內夾上限 {inner} mm，外夾 {outer} mm 未納入。防撞採簡化外框。",
        {model:preset.model,gap:preset.opening_mm,inner:preset.mm.O,outer:preset.mm.P}));
      const {inventory,suggest}=state.holding;
      if(!s)line(summary,state.holdingIssue,"fac-alert");
      if(suggest)line(summary,uiText("建議另備兩支 {size} mm，未列入庫存，暫停排程。",{size:suggest.join(" × ")}),"fac-alert");
      if(inventory){
        const {choices,rejected}=inventory;
        if(choices.length>1||state.selectedPair){
          const bar=row(summary),select=add(bar,"select");
          select.dataset.factory="parallel";
          select.setAttribute("aria-label",uiText("可用墊塊"));
          add(select,"option",uiText("自動選擇 · {n} 組可用",{n:choices.length})).value="";
          for(const pair of choices)add(select,"option",pair.join(" × ")+" mm").value=pair.join("x");
          select.value=state.selectedPair||"";
          select.onchange=()=>{state.selectedPair=select.value;revise();refresh();model();};
        }
        if(rejected.length){
          const details=add(summary,"details");
          details.open=!s;
          add(details,"summary",uiText("已排除 {n} 組墊塊",{n:rejected.length}));
          for(const {pair,issue} of rejected)line(details,(pair.every(Number.isFinite)?pair.join(" × ")+" mm · ":"")+uiText(issue));
        }
      }
      if(!s)return;
      line(summary,uiText("鉗口高 {jaw} − 夾持 {grip} ＝ 墊高 {rail} mm。墊塊長 × 寬 × 高，沿 X 置中並靠齊兩側，避開通孔。",{jaw:fmt(v.jawHeight),grip:fmt(b.grip),rail:fmt(s.height)}));
      line(summary,"A 面先修面與外形，再做特徵。繞 X 翻面，以修好的面及側邊承靠，再精修 B 面。");
      line(summary,uiText("外形預留 {gap} mm 鉗口間隙，兩面切深重疊 0.2 mm。",{gap:fmt(b.profile_gap_mm)}));
      line(summary,(v.assumed?uiText("假設虎鉗"):uiText("虎鉗"))+" "+[v.jawWidth,v.jawHeight,v.opening].join(" / ")+" mm · "+
        (s.stock?uiText("已比對墊塊庫"):uiText("理論尺寸，未核對庫存"))+" · "+uiText("夾持力、墊塊與實際治具干涉尚未驗證。"),"fac-alert");
    };
    const edit=()=>{state.selectedPair="";revise();refresh();model();};
    field(bar,"每面餘量 mm",b,"allowance","number",()=>{delete state.order.material;edit();});
    const label=add(bar,"label");
    add(label,"span","虎鉗型號");
    const select=add(label,"select");
    select.dataset.factory="vise";
    add(select,"option","自行輸入").value="";
    for(const p of CAM_VISES)add(select,"option",p.brand+" "+p.model).value=p.id;
    const step=button(bar,"下載虎鉗 STP",()=>downloadViseStep(factoryVisePreset(v,guard)));
    step.dataset.factory="vise-step";
    step.style.alignSelf="flex-end";
    refresh();
    const d=add(c,"details");
    add(d,"summary","調整虎鉗與可用墊塊");
    const dimensions=fields(d,v,[["jawWidth","鉗口寬 mm"],["jawHeight","鉗口高 mm"],["opening","最大開口 mm"],["pairs","現有墊塊，例如 100×5×37, 80×4×38","text"]],()=>{v.assumed=false;edit();});
    // Keep shop inventory, clamps and warning distance across model changes.
    let custom;
    select.onchange=()=>{
      const preset=CAM_VISES.find(p=>p.id===select.value);
      if(preset){
        if(!factoryVisePreset(v,guard))custom={...v,...guard};
        factorySelectVise(v,guard,preset);
      }else{
        const {jawWidth,jawHeight,opening,assumed}=custom??factoryViseDefaults();
        const {jaw_type,jaw_depth_mm,base_thickness_mm}=custom??factoryGuardDefaults();
        Object.assign(v,{jawWidth,jawHeight,opening,assumed});
        Object.assign(guard,{jaw_type,jaw_depth_mm,base_thickness_mm});
        d.open=true;
      }
      for(const el of dimensions.querySelectorAll("[data-field]"))el.value=v[el.dataset.field]??"";
      refreshGuard();
      edit();
    };
    field(d,"指定夾持 mm，留空自動",b,"manualGrip","number",edit);
    button(d,"記住這組虎鉗與墊塊",()=>{
      if(!b.support)throw Error(state.holdingIssue);
      localStorage.setItem(factoryViseKey,JSON.stringify({...v,viseId:factoryVisePreset(v,guard)?.id}));
      v.assumed=false;edit();return "已儲存在本機。";
    });
    return refresh;
  }
  function sampleDrawing(target=state){
    for(const item of target.groups){
      const h=item.holes[0];
      item.rule=h.dia===6?{kind:"tap",entry:"either",nominal:6,hand:"right",pitch:1,pilot:5,threadDepth:12}:{kind:"drill",entry:h.reverse?"either":item.side};
    }
    target.measurements=[{id:"H1 Ø8",nominal:8,min:7.98,max:8.02,actual:null}];
  }
  function paths(){
    const g=state.groups[focus], {meta,source}=state;
    const refreshGuard=factoryLibraryPanel(panel,state,{...helpers,refresh:()=>{revise();refreshBlank?.();model();}});
    const refreshBlank=blankCard(refreshGuard);
    const quick=row(panel);
    const info=card(panel,"圖面與加工條件");
    const specs=[["drawing","圖號","text"],["revision","版次","text"],["material","材料",{"":"待確認",...Object.fromEntries(Object.keys(CAM_MATERIALS.grades).map(k=>[k,k]))}],
      ["datum","靠邊與夾持說明","text"],["contact","異常聯絡人","text"]];
    let grade=meta.material;
    fields(info,meta,specs,()=>{
      if(meta.material!==grade){
        grade=meta.material;
        const {order}=state;
        delete order.quote.kg_rate;delete order.quote.density;
        delete order.material;delete order.wear;order.quote.tools=[];
      }
      revise();
    });
    line(info,[state.library?.active||(state.linked?uiText("沿用工件機台及刀庫"):uiText("獨立試算")),source.machine.model.toUpperCase(),projectPost(source),source.tool_library_name??uiText("專案內刀庫")].join(" · "));
    function confirmHoles(){
      const drawing=factoryProveDrawing(state),intent=factoryProveIntent(state,drawing);
      const supplied=drawing.notes.length||drawing.rows.length;
      const pending=state.groups.filter(g=>g.rule.kind==="review"&&g.holes[0].kind==="hole");
      if(!state.demo&&supplied&&pending.some(g=>!intent.proposals.includes(g.no)))
        throw Error("圖面尚有歧義，請逐組指定工法。");
      for(const item of pending)item.rule.kind="drill";
    }
    button(quick,"未指定直孔設為鑽孔",()=>{
      confirmHoles();
      revise();show(0);
    });
    if(state.demo)button(quick,"套用範例圖面 M6 × 1",()=>{
      sampleDrawing();
      revise();show(0);
    },"primary");
    if(state.groups.some(item=>item.rule.kind==="review"&&item.holes[0].kind==="hole")){
      const trial=button(quick,"確認未指定直孔為鑽孔並試排",()=>{
        if(state.library?.pending)throw Error("請先儲存或取消設備修改。");
        confirmHoles();
        revise();show(0);return calculate();
      },"primary");
      trial.dataset.factory="quick";
      quick.prepend(trial);
    }
    button(quick,"比較裝夾並產生程式",calculate,"primary").dataset.factory="plan";
    if(state.demo)line(info,"範例假設 Ø6 通孔為右旋貫穿牙。STEP 本身不指定牙規。");
    if(g){
      const h=g.holes[0], rule=g.rule;
      const edit=card(panel,g.no+" · "+g.holes.length+" × Ø"+fmt(h.dia)+" mm");
      edit.dataset.edit=g.no;
      const isSimple=h.kind==="hole"&&Math.abs(h.top)<1e-5;
      const choices=isSimple?names:{review:names.review,manual:names.manual,omit:names.omit};
      const grid=add(edit,"div",undefined,"fac-fields");
      field(grid,"圖面要求",rule,"kind",choices,()=>{
        g.rule={kind:rule.kind,entry:rule.entry};revise();show(0);
      });
      field(grid,"允許進刀面",rule,"entry",h.reverse?{either:"雙向皆可",...sides}:{[g.side]:sides[g.side]},revise);
      if(rule.kind==="tap")fields(edit,rule,[["nominal","公稱徑 mm"],["pilot","底孔徑 mm"],["pitch","螺距 mm"],
        ["hand","旋向",{"":"待確認",right:"右旋",left:"左旋"}],["threadDepth","有效牙深 mm"]],revise);
      if(rule.kind==="omit")fields(edit,rule,[["reason","排除理由","text"],["reviewer","覆核者","text"]],revise);
      if(h.kind==="counterbore")line(edit,"沉座孔需另排沉座與小徑加工。","fac-alert");
      if(!h.through)line(edit,"僅預覽鑽尖深度，全徑深度與平底尚未完成。","fac-alert");
      if(h.web)line(edit,uiText("正反面為獨立盲孔，中間隔層 {web} mm。",{web:fmt(h.web)}),"fac-alert");
      const cut=row(edit,"fac-section");
      add(cut,"span",uiText("孔口 Z {z}",{z:h.top}));
      add(cut,"b","↓ "+fmt(h.top-h.bottom)+" mm");
      add(cut,"span",h.through?"貫穿":uiText("孔底 Z {z}",{z:h.bottom}));
      if(h.web){
        add(cut,"strong",fmt(h.web)+" mm");
        const cross=add(edit,"div",undefined,"fac-web");
        for(const [mm,text] of [[-h.bottom,sides[g.side]],[h.web,"隔層"],[state.blank.thickness+h.bottom-h.web,sides[g.side==="A"?"B":"A"]]]){
          const slice=add(cross,"span",uiText(text)+" "+fmt(mm)+" mm");
          slice.style.flexGrow=String(Math.max(0,mm));
        }
      }
      for(const hole of g.holes){
        const entry=row(edit,"fac-position");
        const coord=q=>"X"+fmt(q.x)+" Y"+fmt(q.y);
        add(entry,"span",g.side+" "+coord(hole)+(hole.reverse?" ↔ B "+coord(hole.reverse):""));
        add(entry,"small",hole.edges.join(" / "));
        if(g.holes.length>1)button(entry,"單獨拆出",()=>{
          g.holes.splice(g.holes.indexOf(hole),1);
          const idx=state.groups.length;
          state.groups.push({side:g.side,no:"H"+(idx+1),holes:[hole],idx,rule:{kind:"review",entry:g.rule.entry}});
          revise();pick(idx);
        });
      }
    }else line(panel,"沒有可自動排程的直孔，請核對下列區域。","fac-alert");
    if(state.notes.length){
      const notes=card(panel,"未綁定的 STEP 註記，請逐孔核對");
      for(const n of state.notes)uiVerbatim(line(notes,n.id+" · "+n.value));
    }
    for(const item of state.scan.unresolved)button(panel,item.reason,()=>{highlight=item;model();},"fac-alert");
    for(const s of state.scan.setups)for(const pocket of s.pockets){
      button(panel,[s.id,pocket.face,uiText("口袋或台階需人工編程"),pocket.size.map(fmt).join(" × "),fmt(pocket.depth)+" mm"].join(" · "),
        ()=>{face=s.id;highlight={faces:[pocket.face]};model();});
    }
    button(panel,"比較裝夾並產生程式",calculate,"primary wide");
  }
  async function calculate(){
    if(state.library?.pending)throw Error("請先儲存或取消設備修改。");
    const issue=factoryGuardIssue(state.guard,state.blank.kind==="box"?state.vise:null);
    if(issue)throw Error(issue);
    const {routes,rejected}=factoryRoutes(state.scan,state.groups,state.blank);
    const source=factoryStockSource(state);
    source.material_id=state.meta.material||"6061-T6";
    if(plan()?.result)invalidate();
    state.plans=routes;state.rejected=rejected;state.choice=0;
    if(!routes.length){show(1);return "請先核對直孔或攻牙要求。";}
    for(const route of routes){
      try{
        route.result=await factoryProgram(source,state.cad,route.setups,state.guard,true,
          {grouped:route.grouped,sample:state.profitDemo&&!state.library?.manual});
        if(route.result.canGroup)routes.push({key:route.key+"-spot",setups:route.setups,grouped:true});
      } catch(e){route.error=e.message;route.diagnostic=e.diagnostic;}
      if(!current())return;
    }
    const clear=routes.findIndex(p=>p.result&&factoryGuardRoute(p)==="clear"&&!p.result.strategy?.issues.length);
    state.choice=clear>=0?clear:Math.max(0,routes.findIndex(p=>p.result));
    let rank;
    try{rank=await engineCall("factory-order",{order:state.order,...factoryStrategyInput(state)});}
    catch(e){
      // An invalid price must never hide the freshly computed guard report.
      if(current()){
        state.report=null;face=plan().diagnostic?.guard?.closest?.side??plan().setups[0].id;
        show(1);
      }
      throw e;
    }
    if(!current())return;
    const best=rank.strategies?.best;
    if(Number.isInteger(best)&&!(rank.strategies.basis==="margin"&&rank.strategies.rows[best].cost.margin<=0))state.choice=best;
    face=plan().diagnostic?.guard?.closest?.side??plan().result?.programs.find(p=>p.guard?.status==="near")?.id??plan().setups[0].id;
    highlight=null;sight=null;showFixtures=showTool=true;
    try{await assess();}finally{show(1);}
    if(!plan().result&&plan().diagnostic?.guard?.closest?.tip_mm)view.focusEvent?.();
  }
  function reasons(to){
    const issues=state.report?.release.blockers??state.issues;
    const d=add(to,"details",undefined,"fac-card");
    add(d,"summary",uiText("禁止量產 · {n} 項待核對",{n:issues.length}));
    for(const issue of issues)line(d,issue);
  }
  async function chooseStrategy(i){
    if(!state.plans[i]?.result||i===state.choice)return;
    invalidate();state.choice=i;face=plan().setups[0].id;await assess();show(1);
  }
  function programs(){
    const controls=row(panel);
    button(controls,"比較裝夾並產生程式",calculate,"primary").dataset.factory="plan";
    button(controls,"核對孔群",()=>show(0));
    if(state.plans.some(p=>p.result))button(controls,"調整批量與費率",async()=>{try{await assess();}finally{show(2);}});
    if(!plan())line(panel,"先指定加工要求，再比較進刀面。可先儲存部分計畫。");
    const compare=state.report?.strategies;
    factoryStrategySummary(panel,compare,state.choice,helpers,chooseStrategy,state.demo);
    for(const text of state.rejected)line(panel,text,"fac-alert");
    for(const [i,p] of state.plans.entries()){
      const r=p.result, active=i===state.choice;
      const c=card(panel,uiText("方案 {n}",{n:i+1})+" · "+p.setups.map(s=>s.id+" ["+(s.groups.map(g=>g.no).join(", ")||uiText("面銑與外形"))+"]").join(" → "));
      c.dataset.route=i;
      if(p.grouped)line(c,"同面相同點鑽刀集中加工");
      if(p.error){
        line(c,p.error,"fac-alert");
        if(p.diagnostic)factoryGuardCard(c,p.diagnostic.guard,p.diagnostic.tools,helpers);
        continue;
      }
      const bar=row(c);
      const verdict=factoryGuardRoute(p);
      add(bar,"span",factoryGuardLabel(verdict),"fac-badge").dataset.guard=verdict;
      add(bar,"strong",uiText("{n} 次裝夾",{n:p.setups.length})+" · "+uiText("已知程式時間 {s} 秒",{s:fmt(factoryMotion(p).motion_s)}));
      button(bar,active?"目前方案":"選用此方案",()=>chooseStrategy(i),
        active?"selected":"").disabled=active;
      if(compare?.best===i&&!(compare.rows[i].cost.margin!=null&&compare.rows[i].cost.margin<=0))c.dataset.best="true";
      factoryStrategyRow(c,compare?.rows[i],helpers);
    }
    const result=plan()?.result;
    if(result){
      const check=factoryGuardRoute(plan());
      line(panel,check==="clear"?"各支 NC 已回讀，逐面剩料與整件重播一致。檢查缺項見下方。":
        "已完成回讀。近接或檢查缺項仍須覆核，已限制虛擬程式下載。",check==="clear"?"fac-ok":"fac-alert");
      for(const [i,p] of result.programs.entries()){
        const c=card(panel,[p.name,sides[p.id],"G"+p.wcs,fmt(p.seconds)+" s"].join(" · "));
        c.dataset.program=p.name;
        const actions=row(c);
        button(actions,"定位裝夾",()=>{face=p.id;sight=null;model();});
        const download=button(actions,"下載虛擬程式文字",()=>{
          if(plan()?.result!==result||factoryGuardRoute(plan())!=="clear")throw Error("請先排除近接與防撞檢查缺項。");
          downloadText(p.name+"-"+p.nc_sha256.slice(0,10)+".virtual.nc.txt","(VIRTUAL PREVIEW ONLY - DO NOT RUN)\n"+p.nc,"text/plain");
        });
        download.disabled=check!=="clear";
        factoryGuardCard(c,p.guard,result.project.tools,{...helpers,scope:p.scope});
        line(c,uiText("原點 {xyz} · 回讀 {lines} 行 · 去料 {vol} mm³",{xyz:p.origin_mm.map(fmt).join(", "),lines:p.lines,vol:fmt(p.stock.removed_mm3)}));
        line(c,uiText("剩料 {before} → {after}",{before:p.stock.before_sha256.slice(0,12),after:p.stock.after_sha256.slice(0,12)}));
        if(i)line(c,"沿用前序剩料，已完成通孔不再鑽。");
        for(const op of p.ops){
          const r=row(c,"fac-position");
          add(r,"b",op.group);add(r,"span",({face:"面銑",rect_profile:"外形銑削",spot:"點鑽",drill:"鑽孔",tap:"攻牙",peck:"啄鑽"})[op.method]??op.method);
          add(r,"span","T"+op.slot+" · Ø"+fmt(op.diameter));
          if(result.virtual_tools.includes(op.tool))add(r,"small","虛擬刀具");
        }
        const details=add(c,"details");
        add(details,"summary","NC 與碰撞檢查範圍");
        add(details,"pre","SHA-256 "+p.nc_sha256+"\n"+p.nc+"\n"+JSON.stringify(p.scope,null,2));
      }
      const bar=row(panel);
      button(bar,"試算整批成本",async()=>{await assess();show(2);},"primary");
      button(bar,"進入現場演練",enterFloor);
    }
    reasons(panel);
  }
  function costing(){
    const banner=add(panel,"div",undefined,"fac-quote");
    banner.setAttribute("aria-live","polite");
    const c=card(panel,state.demo?"範例假設，可替換為工廠數值":"本批工廠數值");
    const output=add(panel,"div");
    let timer,revision=0;
    const changed=()=>{
      state.report=null;output.replaceChildren();
      banner.style.minHeight=banner.offsetHeight+"px";
      banner.replaceChildren();
      const rev=++revision;
      clearTimeout(timer);
      timer=setTimeout(async()=>{
        if(!output.isConnected||!current())return;
        try{
          if([...c.querySelectorAll("input")].some(n=>n.validity.badInput))throw Error("請核對數字格式。");
          // Price only the compact summaries. Never repost a part on a keystroke.
          const report=await engineCall("factory-order",{order:state.order,...factoryStrategyInput(state)});
          if(rev===revision&&output.isConnected&&current())draw(report);
        }catch(e){if(rev===revision&&output.isConnected){
          banner.style.minHeight="";line(banner,e.message,"fac-alert");
        }}
      },230);
    };
    factoryQuoteFields(c,state,helpers,changed);
    if(state.feedback?.data.decisions.length){
      for(const [key,label] of [["uncalibrated","本單沿用原始估算"],["manual_yield","固定本單投料件數"]]){
        const wrap=add(c,"label",undefined,"fac-check"),box=add(wrap,"input");
        box.type="checkbox";box.checked=!!state.order[key];box.dataset.field=key;
        box.onchange=()=>{state.order[key]=box.checked;changed();};
        add(wrap,"span",label);
      }
    }
    const missing=new Set(state.plans.flatMap(p=>Object.keys(p.result?.strategy?.timing?.missing??{})));
    const gaps=[...missing].filter(k=>Object.hasOwn(timingLabels,k));
    if(gaps.length){
      line(c,"以下每次秒數只補機台尚未計時的動作。已設定者不重複計費。");
      fields(c,state.order.timing??={},gaps.map(k=>[k,uiText(timingLabels[k])+" s"]),changed);
    }
    button(c,"更新試算",async()=>{await assess();show(2);},"primary");
    button(c,"記錄本批實績",async()=>{await assess();show(5);});
    button(c,"帶入生產排程",async()=>{
      await assess();
      if(current())await factoryScheduleDialog(factoryScheduleQuote(state));
    }).dataset.factory="schedule-quote";
    function draw(report){
      output.replaceChildren();
      banner.style.minHeight="";
      factoryQuotePanel(banner,report,state,helpers,async unit=>{
        state.order.price=unit;await assess();show(2);
      });
      const cost=report?.cost;
      if(!cost)return;
      factoryStrategySummary(output,report.strategies,state.choice,helpers,chooseStrategy,state.demo);
      const p=card(output,"本批試算");
      p.dataset.cost="report";
      metrics(p,[["已知占機 min",fmt(cost.known_s/60)],["已知成本",fmt(cost.known_cost)],["總占機 min",fmt(cost.total_s==null?null:cost.total_s/60)],
        ["整批成本",factoryMoney(cost.total)],["合格件單價",factoryMoney(cost.unit)],["預估批次毛利",factoryMoney(cost.margin)]]);
      if(cost.missing.length)line(p,uiText("缺項 · {items}",{items:cost.missing.join("、")}),"fac-alert");
      if(!factoryStrategyInput(state).complete_intent)line(p,"僅估算已排工序，未完成的特徵與人工工序須另計。","fac-alert");
      line(p,"各案依實際刀具工時與裝夾次數計費，投料損耗由合格件分攤。");
      line(p,uiText("實測與預估相差 {t} 秒，依實測試算成本 {c}。",{t:fmt(cost.actual_delta_s),c:fmt(cost.actual_cost)}));
      for(const [i,r] of (report.strategies?.rows??[]).entries()){
        if(!r.cost)continue;
        const cardRow=card(output,uiText("方案 {n}",{n:i+1})+(state.choice===i?" · "+uiText("目前方案"):""));
        factoryStrategyRow(cardRow,r,helpers);
      }
    }
    draw(state.report);
  }
  async function enterFloor(){
    if(plan()?.result){
      factoryFloorPrepare(state);
      await assess();
    }
    show(3);
  }
  function floor(){
    if(!plan()?.result){
      line(panel,"請先完成分面程式回讀。","fac-alert");
      const diagnostic=plan()?.diagnostic;
      if(diagnostic?.guard)factoryGuardCard(panel,diagnostic.guard,diagnostic.tools,helpers);
      button(panel,"方案與程式",()=>show(1));
      return;
    }
    factoryFloorPanel(panel,state,{...helpers,assess,reasons,model,sides,
      refreshFloor:()=>{show(3);panel.scrollTop=left.scrollTop=body.scrollTop=0;}});
  }
  function feedback(){
    factoryFeedbackPanel(panel,state,{...helpers,assess,tell,current});
  }
  async function save(reviewed=false){
    await assess();
    if(!current())return;
    const {meta,order,measurements,checks,events,report}=state;
    const {data:stockModel,...blank}=state.blank;
    const snapshot=factorySnapshot(state,plan());
    if(reviewed&&(!state.reviewer.name?.trim()||!plan()?.result||!meta.drawing.trim()||!meta.revision.trim()||!meta.material||state.groups.some(factoryIssue)))
      throw Error("請填圖號、版次、材料與覆核者，完成孔群要求和程式回讀。");
    const now=new Date().toISOString();
    const review=reviewed?{reviewer:state.reviewer.name,at:now,scope:"intent-only"}:null;
    const data={kind:"factory_order",version:1,at:now,meta,blank,snapshot,review,order,measurements,checks,events,report,
      ...(state.floor?{floor:{index:state.floor.index,kind:state.floor.kind,entries:state.entries}}:{}),
      diagnostic:plan()?.diagnostic?.guard,
      batches:state.feedback?.data.batches.filter(b=>b.job===report.snapshot_sha256),
      strategy:{selected:state.choice,routes:state.plans.map(r=>({key:r.key,revision:r.result?.revision}))},
      programs:plan()?.result?.programs,virtual_only:true};
    downloadText("Open-JCAM-"+report.snapshot_sha256.slice(0,12)+".factory.json",JSON.stringify(data,null,2),"application/json");
  }
  async function compare(file){
    const data=JSON.parse(await file.text());
    if(data.kind!=="factory_order"||data.version!==1||!Array.isArray(data.snapshot?.holes)||
       !Array.isArray(data.snapshot?.setups)||typeof data.report?.snapshot_sha256!=="string")
      throw Error("請選擇 .factory.json 工單。");
    const report=await nativeCall("factory-order",{...factoryAssessment(state),previous:data.snapshot});
    if(report.reuse.previous_sha256!==data.report.snapshot_sha256)throw Error("舊工單內容與識別碼不符。");
    state.previous=data;state.report=report;show(4);
  }
  function resume(){
    const {snapshot:s,order,measurements}=state.previous;
    // Only the current scan may supply geometry. Discard NC, verification,
    // approvals, real-world observations and setup checks from the file.
    const same=state.cad.sha256===s.cad&&JSON.stringify(state.cad.exchange_placement)===JSON.stringify(s.placement);
    if(!same)throw Error("草稿與目前零件不同，請先選擇同一零件。");
    const rules=new Map();
    for(const h of s.holes){
      const r=h.rule;
      if(!r||!Object.hasOwn(names,r.kind))continue;
      const {kind,entry,nominal,pilot,pitch,threadDepth,hand}=r;
      rules.set(h.id,{kind,entry,nominal,pilot,pitch,threadDepth,hand,reason:typeof r.reason==="string"?r.reason:""});
    }
    for(const key of ["drawing","revision","datum"])if(typeof s[key]==="string")state.meta[key]=s[key];
    state.meta.material=Object.hasOwn(CAM_MATERIALS.grades,s.material)?s.material:"";
    state.groups=factoryGroups(state.scan,rules);
    if(s.stock?.kind==="round"){
      const proposed={...state.blank,kind:"round",diameter:s.stock.diameter,allowance:s.stock.allowance,pitch:s.stock.pitch};
      delete proposed.data;delete proposed.name;
      proposed.volume=factoryPrepareBlank(state.source,state.cad,proposed).volume_mm3;
      state.blank=proposed;
    }
    if(s.stock?.kind==="box"&&Number.isFinite(s.stock.allowance)){
      state.blank.kind="box";state.blank.allowance=s.stock.allowance;state.blank.manualGrip=null;
      state.selectedPair="";
    }
    state.order={timing:{},...factoryHandlingValues(state.order),rate:state.order.rate,
      quote:factoryResumeQuote(order?.quote,!!state.meta.material)};
    const sameStock=s.stock?.kind==="box"||JSON.stringify(s.stock)===JSON.stringify(factoryStockRecord(state));
    for(const key of ["qty","good_qty","setup_min","rate","load_s","flip_s","measure_s","material","wear","extra","price"])
      if(Number.isFinite(order?.[key])||order?.[key]===null){
        if(["material","wear"].includes(key)&&(!state.meta.material||!sameStock))continue;
        state.order[key]=order[key];
      }
    state.measurements=(Array.isArray(measurements)?measurements:[]).filter(q=>typeof q?.id==="string")
      .map(({id,side,group,hole,nominal,min,max,manual,location})=>({id,side,group,hole,nominal,min,max,manual,location,actual:null}));
    state.measurementSource=JSON.stringify([s.cad,s.drawing,s.revision,s.material]);
    focus=0;face=state.groups[0]?.side??"A";revise();show(0);
    return "已載入工法與試算欄位，請重新核對素材、裝夾及量測。";
  }
  function repeat(){
    const c=card(panel,"保存本版與實績");
    fields(c,state.reviewer,[["name","工法覆核者","text"]]);
    button(c,"儲存已覆核工法",()=>save(true),"primary");
    line(c,"覆核僅適用於工法。工單檔保留實績與驗證資料，重新接單須再辨識及回讀。");
    const old=card(panel,"匯入比對");
    fileButton(old,"比對舊工單",".factory.json,.json",compare).dataset.factory="compare";
    const previous=state.previous, reuse=state.report?.reuse;
    if(!previous||!reuse?.compared)return;
    uiVerbatim(line(old,[previous.snapshot.drawing,previous.snapshot.revision,previous.review?.reviewer??uiText("草稿"),previous.at].join(" · ")));
    const actual=Array.isArray(previous.batches)?previous.batches.at(-1)?.actual:null;
    line(old,uiText("上批實測 {t} min · 上批合格件成本 {c}",{t:fmt(actual?.minutes??previous.order?.actual_min),c:fmt(actual?.unit)}));
    if(!previous.review&&previous.snapshot.cad===state.cad.sha256)button(old,"恢復同一零件的草稿",resume);
    if(reuse.invalidated)line(old,"舊作業單失效，禁止沿用原放行。","fac-alert");
    for(const [label,items] of [["須重驗裝夾",reuse.reverify],["已變更",reuse.changed],["未變更",reuse.unchanged]]){
      add(old,"h4",label);line(old,items.join(" · ")||"—");
    }
    for(const item of reuse.details)line(old,item.id+" · "+item.reason);
    if(previous.review?.scope==="intent-only"&&previous.review?.reviewer&&reuse.candidates.length)
      button(old,"帶入相容工法草稿",()=>{
        state.groups=factoryRecoveredRules(state,reuse);focus=0;revise();show(0);
      },"primary");
    else line(old,"尚無相容且已覆核的工法。");
  }
  function show(next){
    state?.feedback?.cleanup?.();
    sight=null;
    const scroll=stage===next?panel.scrollTop:0;
    if(next!==stage)left.scrollTop=0;
    stage=next;panel.replaceChildren();nav.replaceChildren();
    dialog.classList.toggle("fac-floor-open",stage===3);
    dialog.classList.toggle("fac-feedback-open",stage===5);
    if(stage===3){
      face=plan()?.setups[state.floor?.index??0]?.id??face;
      showTool=showFixtures=true;highlight=null;
    }
    stages.forEach((label,i)=>{
      const b=button(nav,"0"+(i+1)+"  "+uiText(label),async()=>{
        if(i===3)return enterFloor();
        if(i>=2||(i===1&&plan()&&!state.report)){
          try{await assess();}
            catch(e){if(i===1||i===2)show(i);throw e;}
        }
        show(i);
      },next===i?"selected":"");
      b.dataset.stage=i;
    });
    model();
    [paths,programs,costing,floor,repeat,feedback][stage]();
    panel.scrollTop=scroll;
  }
  const uploaded=async file=>load(await readWorkbenchCad(file));
  async function auto(sample=false){
    let source=state;
    if(sample){
      source=await prepare(FACTORY_DEMO,"floor");
      if(!current())return;
      factoryProfitDemo(source);sampleDrawing(source);factoryFloorDemo(source);
    }
    return factoryAutoDialog(source,{prepare,current});
  }
  button(head,"整件自動編程",()=>auto(),"primary").dataset.factory="auto";
  button(head,"整件編程範例",()=>auto(true)).dataset.factory="auto-demo";
  fileButton(head,"選擇零件 STEP",".step,.stp,.cad.json",uploaded);
  button(head,"雙面板範例",()=>load(FACTORY_DEMO,true));
  button(head,"獲利比較範例",()=>load(FACTORY_DEMO,"profit")).dataset.factory="profit";
  button(head,"報價範例",()=>load(FACTORY_DEMO,"quote")).dataset.factory="quote";
  button(head,"3D 現場範例",()=>load(FACTORY_DEMO,"floor")).dataset.factory="floor";
  button(head,"實績範例",()=>load(FACTORY_DEMO,"feedback")).dataset.factory="feedback";
  button(head,"加工工程",()=>{
    if(!state)throw Error("請先載入零件。");
    return factoryEngineeringDialog(state,preset=>{
      if(!current())throw Error("工件版本已變更，請關閉後重新規劃。");
      factorySelectVise(state.vise,state.guard,preset);
      state.selectedPair="";revise();show(0);
    });
  },"primary").dataset.factory="engineering";
  button(head,"工程範例",()=>factoryEngineeringDialog(factoryMachiningDemo())).dataset.factory="engineering-demo";
  async function proof(sample=false){
    if(sample)await load(FACTORY_DEMO,"floor");
    if(!current()||!state)throw Error("請先載入零件。");
    if(plan()?.result&&!state.report?.floor){
      factoryFloorPrepare(state);
      await assess();
    }
    if(!current())return;
    const action=await factoryProveDialog(state);
    if(!current()||!action)return;
    if(action.vise){
      factorySelectVise(state.vise,state.guard,action.vise);
      state.selectedPair="";
    }
    if(action.rules)state.groups=factoryGroups(state.scan,action.rules);
    revise();show(0);
    if(!state.groups.some(factoryIssue)&&!state.library?.pending)await calculate();
    if(action.routeKey&&current()){
      const i=state.plans.findIndex(p=>p.key===action.routeKey);
      if(i<0||!state.plans[i].result?.verified||factoryGuardRoute(state.plans[i])!=="clear")
        throw Error("替代方案重算後未通過，請重新檢查。");
      await chooseStrategy(i);
    }
  }
  button(head,"上機核對",()=>proof(),"primary").dataset.factory="prove";
  button(head,"上機核對範例",()=>proof(true)).dataset.factory="prove-demo";
  button(head,"儲存工單草稿",()=>{if(state)return save();});
  const close=add(head,"button","關閉");close.onclick=()=>dialog.close();
  dialog.onclose=()=>{state?.feedback?.cleanup?.();view?.dispose();dialog.remove();};
  document.body.append(dialog);dialog.showModal();
  const cad=cadModel??part.cad;
  line(panel,"選擇零件 STEP 或載入雙面板範例，再確認素材與孔群。");
  button(panel,"載入雙面板範例",()=>load(FACTORY_DEMO,true),"primary");
  if(cad?.kind==="step_topology"&&cad.components?.length)await run(()=>load(cad));
}
