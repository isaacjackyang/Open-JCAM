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
  const stages=["孔群與圖面","方案與程式","批量估價","現場演練","重複接單"];
  let state,stage=0,face="A",focus=0,highlight=null,view,step=0;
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
    if(state.report?.snapshot_sha256&&plan()?.result)state.obsolete=state.report.snapshot_sha256;
    state.checks={};state.entries={};state.report=null;state.checked=false;step=0;
    for(const m of state.measurements)m.actual=null;
  }
  function revise(){
    invalidate();state.plans=[];state.choice=0;state.rejected=[];state.stockWarnings=[];
    state.issues=[...state.scan.warnings];
    if(state.blank.kind==="box"){
      const {support,issue}=factoryHolding(state.blank,state.scan,state.vise);
      state.blank.support=support??null;state.blank.grip=support?.grip??null;
      state.holdingIssue=issue;
      state.issues.push(issue??"夾持力、墊塊與實際治具干涉尚未驗證。");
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
    if(state.source.tools.length===0)state.issues.push("無實刀表，僅使用虛擬刀具試算。");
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
  const geometry=add(left,"div",undefined,"fac-info"),totals=add(left,"div"),groupList=add(left,"div",undefined,"fac-list");
  function model(){
    if(!state)return;
    const s=state.scan.setups.find(s=>s.id===face);
    modelBar.replaceChildren();
    for(const id of ["A","B"])button(modelBar,sides[id],()=>{face=id;highlight=null;model();},face===id?"selected":"")
      .disabled=stage===3&&!!plan()?.result&&id!==face;
    button(modelBar,"俯視",()=>view.reset(true));
    button(modelBar,"等角",()=>view.reset(false));
    const ds=state.cad.bounds_mm[1].map((x,i)=>fmt(x-state.cad.bounds_mm[0][i]));
    geometry.textContent=ds.join(" × ")+" mm · "+uiText("單一實體")+" · "+(face==="A"?"+Z":"−Z")+" · "+s.model_origin_mm.map(fmt).join(", ");
    const assigned=stage===1||stage===3?plan()?.setups.find(t=>t.id===face):null;
    const groups=assigned?.groups??state.groups.filter(g=>g.side===face || g.holes[0].reverse)
      .map(g=>g.side===face?g:{...g,holes:g.holes.map(h=>h.reverse)});
    const done=assigned?plan().setups.slice(0,plan().setups.indexOf(assigned))
      .flatMap(step=>step.groups.flatMap(group=>group.holes.filter(h=>h.reverse).map(h=>h.reverse))):[];
    view.update(state.cad,s,groups,focus,true,highlight,state.blank,done);
    if(done.length)geometry.textContent+=" · "+uiText("虛線為前序通孔");
    summary();
    groupList.replaceChildren();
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
  async function load(cad,demo=false){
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
    const blank={kind:initialStock??(linked&&(source.milling_stock||source.inspection_stock?.min_mm)?"current":"box"),width,height,thickness,allowance:1.5,offset:[0,0,0]};
    initialStock=null;
    const meta={drawing:demo?"JC-008":cad.source.replace(/\.[^.]+$/,""),revision:demo?"A":"",material:linked?source.material_id??"":demo?"6061-T6":"",contact:"",datum:""};
    state={cad,source,linked,demo,scan,notes,groups:factoryGroups(scan),meta,blank,vise:factoryVise(),measurements:[],plans:[],reviewer:{name:""},
      order:demo?{qty:100,good_qty:100,rate:1200,setup_min:20,other_s:15,flip_s:40,measure_s:5,material:68,wear:8,extra:1000,price:170}:{}};
    title.textContent=cad.source;
    focus=0;face=state.groups[0]?.side??"A";highlight=null;
    view??=CAM_VIEW.factoryView(viewport,i=>{if(!body.inert)pick(i);});
    revise();show(0);
  }
  function blankCard(){
    const {blank:b,vise:v}=state;
    const c=card(panel,"素材與裝夾建議");
    c.dataset.factory="blank";
    const options=row(c);
    for(const [kind,name] of Object.entries({box:"方形素材",casting:"鑄件素材",other:"其他素材",current:"沿用現有毛坯或成品尺寸"})){
      const btn=button(options,name,()=>{
        if(b.kind===kind)return;
        b.kind=kind;delete b.data;delete b.name;revise();show(0);
      },kind===b.kind?"selected":"");
      btn.dataset.blank=kind;
    }
    if(b.kind==="current"){
      line(c,state.source.milling_stock||state.source.inspection_stock?.min_mm?"採用工件內的毛坯，只規劃孔加工。":"假設已修至成品外框，只規劃孔加工。");
      return;
    }
    if(b.kind!=="box"){
      const pick=fileButton(c,"載入素材模型",".step,.stp,.stl,.cad.json,.stock.json,.part.json",async file=>{
        const data=await readWorkbenchCad(file);
        const ready=factoryPrepareBlank(state.source,state.cad,{...b,data,name:file.name});
        b.data=data;b.name=file.name;b.volume=ready.volume_mm3;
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
      summary.replaceChildren();
      const size=[b.width,b.height,b.thickness].map(n=>fmt(n+2*b.allowance)).join(" × ");
      metrics(summary,[["毛坯 mm",b.allowance>0?size:"—"],["建議夾持 mm",fmt(s?.grip)],
        ["兩支等高墊塊 mm",s?[s.length,s.width,s.height].join(" × "):"—"]]);
      if(!s)return line(summary,state.holdingIssue,"fac-alert");
      line(summary,uiText("鉗口高 {jaw} − 夾持 {grip} ＝ 墊高 {rail} mm。墊塊長 × 寬 × 高，沿 X 置中並靠齊兩側，避開通孔。",{jaw:fmt(v.jawHeight),grip:fmt(b.grip),rail:fmt(s.height)}));
      line(summary,"A 面先修面與外形，再做特徵。繞 X 翻面，以修好的面及側邊承靠，再精修 B 面。");
      line(summary,(v.assumed?uiText("假設虎鉗"):uiText("虎鉗"))+" "+[v.jawWidth,v.jawHeight,v.opening].join(" / ")+" mm · "+
        (s.stock?uiText("已比對墊塊庫"):uiText("理論尺寸，未核對庫存"))+" · "+uiText("夾持力、墊塊與實際治具干涉尚未驗證。"),"fac-alert");
    };
    const edit=()=>{revise();refresh();model();};
    field(bar,"每面餘量 mm",b,"allowance","number",edit);
    refresh();
    const d=add(c,"details");
    add(d,"summary","調整虎鉗與可用墊塊");
    fields(d,v,[["jawWidth","鉗口寬 mm"],["jawHeight","鉗口高 mm"],["opening","最大開口 mm"],["pairs","現有墊塊，例如 100×5×37, 80×4×38","text"]],()=>{v.assumed=false;edit();});
    field(d,"指定夾持 mm，留空自動",b,"manualGrip","number",edit);
    button(d,"記住這組虎鉗與墊塊",()=>{
      if(!b.support)throw Error(state.holdingIssue);
      localStorage.setItem("open-jcam.factory.vise.v1",JSON.stringify(v));
      v.assumed=false;edit();return "已儲存在本機。";
    });
  }
  function paths(){
    const g=state.groups[focus], {meta,source}=state;
    blankCard();
    const quick=row(panel);
    const info=card(panel,"圖面與加工條件");
    const specs=[["drawing","圖號","text"],["revision","版次","text"],["material","材料",{"":"待確認",...Object.fromEntries(Object.keys(CAM_MATERIALS.grades).map(k=>[k,k]))}],
      ["datum","靠邊與夾持說明","text"],["contact","異常聯絡人","text"]];
    fields(info,meta,specs,revise);
    line(info,[state.linked?uiText("沿用工件機台及刀庫"):uiText("獨立試算"),source.machine.model.toUpperCase(),projectPost(source),source.tool_library_name??uiText("專案內刀庫")].join(" · "));
    button(quick,"未指定直孔設為鑽孔",()=>{
      for(const item of state.groups)if(item.rule.kind==="review"&&item.holes[0].kind==="hole")item.rule.kind="drill";
      revise();show(0);
    });
    if(state.demo)button(quick,"套用範例圖面 M6 × 1",()=>{
      for(const item of state.groups){
        const h=item.holes[0];
        item.rule=h.dia===6?{kind:"tap",entry:"either",nominal:6,hand:"right",pitch:1,pilot:5,threadDepth:12}:{kind:"drill",entry:h.reverse?"either":item.side};
      }
      state.measurements=[{id:"H1 Ø8",nominal:8,min:7.98,max:8.02,actual:null}];
      revise();show(0);
    },"primary");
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
    const {routes,rejected}=factoryRoutes(state.scan,state.groups,state.blank);
    const source=factoryStockSource(state);
    source.material_id=state.meta.material||"6061-T6";
    if(plan()?.result)invalidate();
    state.plans=routes;state.rejected=rejected;state.choice=0;
    if(!routes.length){show(1);return "請先核對直孔或攻牙要求。";}
    for(const route of routes){
      try{
        route.result=await factoryProgram(source,state.cad,route.setups);
      } catch(e){route.error=e.message;}
      if(!current())return;
    }
    state.choice=Math.max(0,routes.findIndex(p=>p.result));
    face=plan().setups[0].id;highlight=null;
    try{await assess();}finally{show(1);}
  }
  function reasons(to){
    const issues=state.report?.release.blockers??state.issues;
    const d=add(to,"details",undefined,"fac-card");
    add(d,"summary",uiText("禁止量產 · {n} 項待核對",{n:issues.length}));
    for(const issue of issues)line(d,issue);
  }
  function programs(){
    const controls=row(panel);
    button(controls,"比較裝夾並產生程式",calculate,"primary").dataset.factory="plan";
    button(controls,"核對孔群",()=>show(0));
    if(!plan())line(panel,"先指定加工要求，再比較進刀面。可先儲存部分計畫。");
    for(const text of state.rejected)line(panel,text,"fac-alert");
    for(const [i,p] of state.plans.entries()){
      const r=p.result, active=i===state.choice;
      const c=card(panel,uiText("方案 {n}",{n:i+1})+" · "+p.setups.map(s=>s.id+" ["+(s.groups.map(g=>g.no).join(", ")||uiText("面銑與外形"))+"]").join(" → "));
      c.dataset.route=i;
      if(p.error){line(c,p.error,"fac-alert");continue;}
      const bar=row(c);
      add(bar,"strong",fmt(factoryMotion(p).motion_s)+" s · "+uiText("{n} 次裝夾",{n:p.setups.length}));
      button(bar,active?"目前方案":"選用此方案",async()=>{
        if(!active){invalidate();state.choice=i;face=p.setups[0].id;await assess();show(1);}
      },active?"selected":"").disabled=active;
      line(c,uiText("已知時間，尚有 {n} 個未計時項目。",{n:r.programs.reduce((n,q)=>n+q.untimed_count,0)}));
    }
    const result=plan()?.result;
    if(result){
      line(panel,"各支 NC 已回讀，逐面剩料與整件重播一致。檢查缺項見下方。","fac-ok");
      for(const [i,p] of result.programs.entries()){
        const c=card(panel,[p.name,sides[p.id],"G"+p.wcs,fmt(p.seconds)+" s"].join(" · "));
        c.dataset.program=p.name;
        const actions=row(c);
        button(actions,"定位裝夾",()=>{face=p.id;model();});
        button(actions,"下載虛擬程式文字",()=>downloadText(p.name+"-"+p.nc_sha256.slice(0,10)+".virtual.nc.txt","(VIRTUAL PREVIEW ONLY - DO NOT RUN)\n"+p.nc,"text/plain"));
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
      button(bar,"試算整批成本",()=>show(2),"primary");
      button(bar,"進入現場演練",()=>show(3));
    }
    reasons(panel);
  }
  function costing(){
    const c=card(panel,state.demo?"範例假設，可替換為工廠數值":"本批工廠數值");
    const motion=factoryMotion(plan());
    line(c,uiText("本案程式估算 {t} 秒／件，翻面 {n} 次。只填尚未計入的占機時間。",{t:fmt(motion.motion_s),n:fmt(motion.flips)}));
    const output=add(panel,"div");
    const changed=()=>{state.report=null;output.replaceChildren();line(output,"數值已變更，請更新試算。");};
    fields(c,state.order,[["qty","投料件數"],["good_qty","合格交貨件數"],["rate","機台費率／小時"],
      ["setup_min","整批架機 min"],["other_s","每件換刀裝卸 s"],["flip_s","每次翻面找正 s"],
      ["measure_s","每件量測占機 s"],["material","每件材料費"],["wear","每件刀耗"],
      ["extra","整批其他成本"],["price","未稅單價"],["actual_min","本批實測 min"]],changed);
    button(c,"更新試算",async()=>{await assess();show(2);},"primary");
    const cost=state.report?.cost;
    if(!cost)return;
    const p=card(output,"本批試算");
    p.dataset.cost="report";
    metrics(p,[["已知占機 min",fmt(cost.known_s/60)],["已知成本",fmt(cost.known_cost)],["總占機 min",fmt(cost.total_s==null?null:cost.total_s/60)],
      ["整批成本",fmt(cost.total)],["合格件單價",fmt(cost.unit)],["報價差額",fmt(cost.margin)]]);
    if(cost.missing.length)line(p,uiText("缺項 · {items}",{items:cost.missing.join("、")}),"fac-alert");
    if(state.issues.length)line(p,"僅估算已排工序，未完成的特徵與人工工序須另計。","fac-alert");
    if(state.plans.length>1){
      line(p,uiText("改選另一方案可省 {t} 秒，產能價值 {c}。負值代表增加。",{t:fmt(cost.saved_s),c:fmt(cost.saved_cost)}));
      line(p,"比較使用相同批量與其他費用假設，尚未核對實機條件。");
    }
    line(p,uiText("實測與預估相差 {t} 秒，依實測試算成本 {c}。",{t:fmt(cost.actual_delta_s),c:fmt(cost.actual_cost)}));
  }
  function floor(){
    const p=plan()?.result?.programs[step];
    if(!p)return line(panel,"請先完成分面程式回讀。","fac-alert");
    const {meta,measurements}=state;
    const c=card(panel,[p.name,sides[p.id],"G"+p.wcs,identity()].join(" · "));
    uiVerbatim(line(c,[meta.datum||uiText("靠邊與夾持方式待核對"),meta.contact].join(" · ")));
    line(c,uiText("作業單 {id} · 程式 {nc}",{id:state.report?.snapshot_sha256?.slice(0,12),nc:p.nc_sha256.slice(0,12)}));
    line(c,uiText("裝夾原點 {xyz} mm",{xyz:p.origin_mm.map(fmt).join(", ")}));
    if(state.blank.kind==="box")line(c,p.id==="A"?
      uiText("方料底部預留夾持 {grip} mm，先修面與外形，再做正面特徵。",{grip:fmt(state.blank.grip)}):
      "繞 X 翻面，以已修面與加工邊承靠，核對原點後再修餘料。");
    if(step)line(c,"沿用前序剩料，已完成通孔不再鑽。");
    line(c,p.ops.map(o=>"T"+o.slot+" "+o.method+" "+o.group).join(" · "));
    const input=state.entries[p.id]??={};
    const checks=state.checks[p.id]??={};
    const pending=()=>{
      state.checked=false;state.checks[p.id]={};state.report=null;actions.replaceChildren();
      for(const n of panel.querySelectorAll("[data-inspection]"))n.remove();
    };
    fields(c,input,[["side","現場朝向",{"":"待確認",...sides}],["rev","現場圖版","text"],["code","程式識別碼前 12 碼","text"]],pending);
    for(const [key,label] of [["tools","實刀及刀補已核對"],["fixture","靠邊與夾持已核對"],["zero","原點與找正已核對"]]){
      const wrap=add(c,"label",undefined,"fac-check"),box=add(wrap,"input");
      box.type="checkbox";box.checked=!!input[key];box.dataset.field=key;
      box.onchange=()=>{input[key]=box.checked;pending();};
      add(wrap,"span",label);
    }
    const m=card(panel,"首件量測 · mm");
    measurements.forEach((q,i)=>{
      fields(m,q,[["id","孔群與量測位置","text"],["nominal","公稱"],["min","下限"],["max","上限"],["actual","實測"]],pending);
      const entry=state.report?.inspection.rows[i];
      if(entry)line(m,uiText("偏差 {d} · {status}",{d:fmt(entry.deviation),status:uiText(({pass:"範圍內",fail:"超差",missing:"待量測"})[entry.status])}),entry.status==="fail"?"fac-alert":"").dataset.inspection=i;
      button(m,"刪除量測列",()=>{measurements.splice(i,1);pending();show(3);});
    });
    button(m,"新增量測位置",()=>{measurements.push({id:"M"+(measurements.length+1)});pending();show(3);});
    const controls=row(panel);
    button(controls,"核對本步",async()=>{
      Object.assign(checks,{revision:!!meta.revision.trim()&&input.rev===meta.revision && input.code===p.nc_sha256.slice(0,12),
        orientation:input.side===p.id,tools:!!input.tools,fixture:!!input.fixture,zero:!!input.zero});
      state.checks[p.id]=checks;state.checked=true;
      await assess();
      const fail=!checks.orientation||!checks.revision||state.report.inspection.status==="fail";
      if(fail)(state.events??=[]).push({at:new Date().toISOString(),step:p.name,entries:{...input},measurements:structuredClone(measurements),
        inspection:state.report.inspection.status,snapshot:state.report.snapshot_sha256});
      show(3);
    },"primary");
    button(controls,"下載可列印作業單",async()=>{
      await assess();
      downloadText("Open-JCAM-"+state.report.snapshot_sha256.slice(0,12)+".virtual.html",
        factorySheet(state.cad,plan(),meta,measurements,state.report.snapshot_sha256,state.checks),"text/html");
    });
    const actions=add(panel,"div");
    if(state.checked&&state.report){
      const pass=Object.values(checks).length===5&&Object.values(checks).every(Boolean)&&state.report.inspection.status==="pass";
      if(!pass)line(actions,"停止並通知負責人 · "+(meta.contact||uiText("異常聯絡人待填")),"fac-alert");
      else if(step+1<plan().setups.length)button(actions,"下一步演練",()=>{
        step++;state.checked=false;face=plan().setups[step].id;show(3);
      },"primary");
      else line(actions,"演練完成，尚未取得量產授權。","fac-ok");
    }
    if(step)button(controls,"上一步演練",()=>{step--;state.checked=false;face=plan().setups[step].id;show(3);});
    reasons(panel);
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
    if(s.stock?.kind==="box"&&Number.isFinite(s.stock.allowance)){
      state.blank.kind="box";state.blank.allowance=s.stock.allowance;state.blank.manualGrip=null;
    }
    state.order={};
    for(const key of ["qty","good_qty","setup_min","rate","other_s","flip_s","measure_s","material","wear","extra","price"])
      if(Number.isFinite(order?.[key]))state.order[key]=order[key];
    state.measurements=(Array.isArray(measurements)?measurements:[]).filter(q=>typeof q?.id==="string")
      .map(({id,nominal,min,max})=>({id,nominal,min,max,actual:null}));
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
    line(old,uiText("上批實測 {t} min · 上批合格件成本 {c}",{t:fmt(previous.order?.actual_min),c:fmt(previous.report?.cost?.unit)}));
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
    const scroll=stage===next?panel.scrollTop:0;
    stage=next;panel.replaceChildren();nav.replaceChildren();
    stages.forEach((label,i)=>{
      const b=button(nav,"0"+(i+1)+"  "+uiText(label),async()=>{
        if(i>=2)await assess();
        if(i===3)face=plan()?.setups[step]?.id??face;
        show(i);
      },next===i?"selected":"");
      b.dataset.stage=i;
    });
    model();
    [paths,programs,costing,floor,repeat][stage]();
    panel.scrollTop=scroll;
  }
  const uploaded=async file=>load(await readWorkbenchCad(file));
  fileButton(head,"選擇零件 STEP",".step,.stp,.cad.json",uploaded);
  button(head,"雙面板範例",()=>load(FACTORY_DEMO,true));
  button(head,"儲存工單草稿",()=>{if(state)return save();});
  const close=add(head,"button","關閉");close.onclick=()=>dialog.close();
  dialog.onclose=()=>{view?.dispose();dialog.remove();};
  document.body.append(dialog);dialog.showModal();
  const cad=cadModel??part.cad;
  line(panel,"選擇零件 STEP 或載入雙面板範例，再確認素材與孔群。");
  button(panel,"載入雙面板範例",()=>load(FACTORY_DEMO,true),"primary");
  if(cad?.kind==="step_topology")await run(()=>load(cad));
}
