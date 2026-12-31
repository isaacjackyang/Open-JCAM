// Named equipment snapshots live independently of workpieces and machine
// commissioning. Only explicitly listed fields cross that boundary.
const factoryEquipmentKey="open-jcam.factory.equipment.v1";
const factoryHandling=["flip_s","load_s","measure_s","setup_min"];
function factoryHandlingValues(order){
  return Object.fromEntries(factoryHandling.filter(k=>order[k]!=null).map(k=>[k,order[k]]));
}
function factoryQuoteDefaults(){
  return {target_pct:30,step:1,fixture_cost:0,fixture_batches:1,fixture_per_setup:0,tools:[]};
}
// Only shop defaults belong to an equipment file. An order's paid blank,
// fixture allocation, customer price and per-tool quotes stay with the job.
const factoryPricingLimits={kg_rate:[0,1e9],density:[.000001,100],tool_price:[0,1e9],
  life_min:[.000001,1e6],target_pct:[0,99.99],step:[.01,10000]};
function factoryPricingValues(order){
  const q=order.quote??{};
  return Object.fromEntries(Object.keys(factoryPricingLimits).filter(k=>Number.isFinite(q[k])).map(k=>[k,q[k]]));
}
function factoryValidPricing(pricing){
  return pricing&&typeof pricing==="object"&&!Array.isArray(pricing)&&Object.entries(pricing).every(([k,v])=>{
    if(!Object.hasOwn(factoryPricingLimits,k)||!Number.isFinite(v))return false;
    const [min,max]=factoryPricingLimits[k];
    return v>=min&&v<=max&&(k!=="step"||Math.abs(v*100-Math.round(v*100))<1e-7);
  });
}
let factorySessionLibrary=null;
function factoryGuardDefaults(){
  return {warning_mm:1,jaw_depth_mm:15,base_thickness_mm:15,jaw_type:"hard",clamps:[]};
}
function factoryGuardIssue(g,vise){
  const inRange=(v,min,max)=>Number.isFinite(v)&&v>=min&&v<=max;
  if(!inRange(g?.warning_mm,.1,10))return "預警間隙須介於 0.1 和 10 mm。";
  if(!inRange(g.jaw_depth_mm,.1,1000)||!inRange(g.base_thickness_mm,.1,1000)||!["hard","soft"].includes(g.jaw_type))
    return "請核對鉗口型式、厚度與底座厚度。";
  if(!Array.isArray(g.clamps)||g.clamps.length>32)return "壓板最多 32 個。";
  const ids=new Set(["vise-base","parallel-low","parallel-high","jaw-low","jaw-high","stock"]);
  if(vise&&factoryVisePreset(vise,g))ids.add("vise-cover");
  for(const c of g.clamps){
    if(typeof c?.id!=="string"||!c.id.trim()||c.id.trim()!==c.id||c.id.length>64||ids.has(c.id)||
       !["A","B","both"].includes(c.side))return "請檢查壓板名稱、重複編號與裝夾面。";
    ids.add(c.id);
    if(![c.min_mm,c.max_mm].every(a=>Array.isArray(a)&&a.length===3&&a.every(v=>inRange(v,-10000,10000)))||
       c.min_mm.some((lo,i)=>lo>=c.max_mm[i]))return "壓板各軸下限須小於上限，座標須介於 ±10000 mm。";
  }
  return null;
}
function factoryCheckEquipment(p){
  const text=v=>typeof v==="string"&&v.trim()&&v.length<=100;
  const keys=(obj,names)=>obj&&typeof obj==="object"&&Object.keys(obj).every(k=>names.includes(k));
  if(!keys(p,["kind","version","id","name","machine","machine_name","post","tool_name","mode","tools","material","allowance","vise","guard","rate","handling","pricing"])||
     (p.pricing!==undefined&&!factoryValidPricing(p.pricing))||
     (p.handling!==undefined&&(!keys(p.handling,factoryHandling)||Array.isArray(p.handling)||
       Object.values(p.handling).some(t=>!Number.isFinite(t)||t<0||t>86400)))||
     p.kind!=="factory_equipment"||p.version!==1||typeof p.id!=="string"||!/^[\w-]{1,80}$/.test(p.id)||
     !text(p.name)||p.name!==p.name.trim()||!text(p.machine_name)||p.machine?.model!=="xyz"||
     typeof p.post!=="string"||!Object.hasOwn(posts,p.post)||!CAM_VALIDATE_MACHINE(p.machine)||p.machine.turn_blank!=null||
     typeof p.material!=="string"||!(p.material===""||Object.hasOwn(CAM_MATERIALS.grades,p.material))||
     !Number.isFinite(p.allowance)||p.allowance<.001||p.allowance>1000||
     (p.rate!=null&&(!Number.isFinite(p.rate)||p.rate<0||p.rate>1e9)))
    throw Error("設備組合的版本、名稱、機型或預設值無效。");
  const m=p.machine;
  if(m.limits.some(([lo,hi],i)=>lo>hi||(i<3&&lo===hi)||m.park[i]<lo||m.park[i]>hi))
    throw Error("各軸的停機位置須在行程範圍內。");
  if(!Array.isArray(p.tools))throw Error("設備缺少刀庫資料。");
  if(p.mode==="library"&&text(p.tool_name)){
    checkToolLibrary(p.tools);
    if(!p.tools.length||p.tools.some(t=>t.slot+(t.occupied_slots??1)-1>(m.magazine_capacity??999)))
      throw Error("所選刀庫的刀位超出這台機台的容量。");
  }else if(p.mode!=="virtual"||p.tool_name!==""||p.tools.length)
    throw Error("請指定實刀庫或選擇虛擬試算。");
  const v=p.vise,g=p.guard;
  if(!keys(v,["jawHeight","jawWidth","opening","pairs","assumed"])||typeof v.assumed!=="boolean"||
     ![v.jawHeight,v.jawWidth,v.opening].every(n=>Number.isFinite(n)&&n>=.1&&n<=10000)||
     typeof v.pairs!=="string"||v.pairs.length>4096||
     (v.pairs.trim()&&!v.pairs.split(/[,，\n]/).every(pair=>{
       const a=pair.trim().split(/\s*[x×*]\s*/i).map(Number);
       return a.length===3&&a.every(n=>Number.isFinite(n)&&n>0&&n<=10000);
     })))throw Error("請核對虎鉗與墊塊長、寬、高。");
  const issue=factoryGuardIssue(g);
  if(issue)throw Error(issue);
  if(!keys(g,["warning_mm","jaw_depth_mm","base_thickness_mm","jaw_type","clamps"])||
      g.clamps.some(c=>!keys(c,["id","side","min_mm","max_mm"])))throw Error("壓板清單無效。");
  return p;
}
function factoryCheckCollection(data){
  if(!Number.isSafeInteger(data?.revision)||data.revision<0||!Array.isArray(data.profiles)||data.profiles.length>64)
    throw Error("設備庫格式無效或超過 64 組。");
  const ids=new Set(),names=new Set();
  for(const p of data.profiles){
    factoryCheckEquipment(p);
    if(ids.has(p.id)||names.has(p.name))throw Error("設備編號或名稱重複。");
    ids.add(p.id);names.add(p.name);
  }
  if(data.defaultId!==null&&!ids.has(data.defaultId))throw Error("預設設備不存在。");
  return data;
}
async function factoryLibraryIO(update){
  const bridge=document.querySelector('meta[name="axiscam-step"]');
  const body=update?JSON.stringify(factoryCheckCollection(update)):undefined;
  if(body&&new TextEncoder().encode(body).length>4*1024*1024)throw Error("設備庫超過 4 MB，請減少資料量。");
  if(bridge){
    const res=await fetch("/factory-library",{method:update?"POST":"GET",cache:"no-store",body,
      headers:{"X-AxisCAM-Key":bridge.content,"Content-Type":"application/json"}});
    const data=await res.json();
    if(!res.ok)throw Error(data.error||"設備庫讀取失敗。");
    return factoryCheckCollection(data);
  }
  const access=()=>{
    let stored;
    try{stored=localStorage.getItem(factoryEquipmentKey);}catch{factorySessionLibrary??={revision:0,profiles:[],defaultId:null};}
    const current=factoryCheckCollection(factorySessionLibrary??(stored?JSON.parse(stored):{revision:0,profiles:[],defaultId:null}));
    if(!update)return structuredClone(current);
    if(current.revision!==update.revision)throw Error("設備庫已變更，請重新載入。");
    const result={...update,revision:current.revision+1};
    if(factorySessionLibrary)factorySessionLibrary=structuredClone(result);
    else localStorage.setItem(factoryEquipmentKey,JSON.stringify(result));
    return result;
  };
  return update&&navigator.locks?navigator.locks.request(factoryEquipmentKey,access):access();
}
function factoryEquipmentDraft(state){
  const {source:p,meta,blank,vise,guard,order,library:lib}=state;
  const mode=p.tools.length||p.tool_library_name?"library":"virtual";
  return structuredClone({kind:"factory_equipment",version:1,id:lib.id||"draft",
    name:lib.active||p.machine_profile_name||"",machine_name:p.machine_profile_name||"XYZ",
    post:projectPost(p),machine:p.machine,mode,tools:p.tools,
    tool_name:mode==="library"?(p.tool_library_name||uiText("專案內刀庫")):"",
    allowance:blank.allowance,material:meta.material,rate:order.rate??null,handling:factoryHandlingValues(order),
    pricing:factoryPricingValues(order),vise,guard});
}
function factoryApplyEquipment(state,profile){
  const lib=state.library,base=lib.base,p=profile?structuredClone(factoryCheckEquipment(profile)):null;
  const selected=p??base,order=state.order,priorQuote=order.quote??{};
  const sameGrade=!!selected.material&&state.meta.material===selected.material;
  const sameBlank=sameGrade&&(state.blank.kind!=="box"||state.blank.allowance===selected.allowance);
  const sameTools=sameGrade&&JSON.stringify(state.source.tools)===JSON.stringify((p??base.source).tools);
  if(p){
    // The reference frame locates existing stock only. A stored machine is
    // never evidence that this part's work offsets were measured on it.
    const original=base.source;
    const prior=original.setups.find(s=>s.id===original.operations[0]?.setup)??original.setups[0];
    const setups=prior?[{id:prior.id,model_origin_mm:prior.model_origin_mm,model_axes:prior.model_axes,factory_stock_frame:true}]:[];
    state.source={...original,machine:p.machine,project_post:p.post,machine_profile_name:p.machine_name,
      machine_profile_architecture:"xyz",operations:[],setups,tools:p.tools};
    if(p.mode==="library")state.source.tool_library_name=p.tool_name;
    else delete state.source.tool_library_name;
  }else state.source=base.source;
  state.vise=structuredClone((p??base).vise);
  state.guard=structuredClone((p??base).guard);
  state.blank.allowance=(p??base).allowance;
  state.blank.manualGrip=null;
  state.selectedPair="";
  state.meta.material=(p??base).material;
  const quote={...factoryQuoteDefaults(),...selected.pricing};
  for(const k of ["fixture_cost","fixture_batches","fixture_per_setup"])
    if(Object.hasOwn(priorQuote,k))quote[k]=priorQuote[k];
  if(sameGrade){
    // A manually entered rate can fill an empty profile for this grade.
    // Never carry the previous equipment's own defaults into another one.
    for(const k of ["kg_rate","density"])
      if(quote[k]==null&&Number.isFinite(priorQuote[k])&&priorQuote[k]!==lib.appliedPricing?.[k])quote[k]=priorQuote[k];
  }
  if(!selected.material){
    delete quote.kg_rate;delete quote.density;
  }
  if(!sameBlank)delete order.material;
  if(sameTools)quote.tools=structuredClone(priorQuote.tools??[]);
  else delete order.wear;
  order.quote=quote;
  lib.appliedPricing=selected.pricing;
  state.order.rate=(p??base).rate;
  for(const k of factoryHandling)state.order[k]=(p??base).handling?.[k]??null;
  state.order.timing={};
  lib.id=p?.id??"";lib.active=p?.name??"";lib.pending=false;
  lib.draft=null;lib.manual=!!p;
}
async function factoryLibraryInit(state,part){
  state.guard=factoryGuardDefaults();
  state.vise??=state.demo==="floor"?factoryViseDefaults():factoryVise(state.guard);
  state.order.quote??=factoryQuoteDefaults();
  const base={source:state.source,material:state.meta.material,rate:state.order.rate,
    pricing:factoryPricingValues(state.order),
    handling:factoryHandlingValues(state.order),allowance:state.blank.allowance,vise:structuredClone(state.vise),guard:structuredClone(state.guard)};
  const lib=state.library={part,base,appliedPricing:base.pricing,active:"",id:"",pending:false,manual:false,collection:{revision:0,profiles:[],defaultId:null}};
  try{
    lib.collection=await factoryLibraryIO();
    const p=lib.collection.profiles.find(item=>item.id===lib.collection.defaultId);
    // A linked project already owns its machine. Never silently replace it.
    if(!state.linked&&!state.demo&&p)factoryApplyEquipment(state,p);
  }catch(e){lib.error=e.message;}
}
function factoryLibraryPanel(to,state,helpers){
  const {add,row,line,field,fields,button,fileButton,revise,show,run,refresh}=helpers;
  const lib=state.library,{profiles}=lib.collection;
  const c=add(to,"section",undefined,"fac-card fac-library");
  c.dataset.factory="library";
  const action=(host,label,key,fn)=>{
    const b=button(host,label,fn);b.dataset.equipment=key;return b;
  };
  function picker(host,label,key,choices,selected,fn){
    const entry=add(host,"label"),s=add(entry,"select");
    s.dataset.equipment=key;s.setAttribute("aria-label",label);
    for(const [id,name] of choices)uiVerbatim(add(s,"option",name)).value=id;
    s.value=selected;
    s.onchange=()=>run(async()=>{
      try{return await fn(s.value);}
      finally{if(s.isConnected)s.value=selected;}
    });
    return s;
  }
  function activate(p){
    factoryApplyEquipment(state,p);revise();show(0);
  }
  async function persist(rows,selected){
    if(lib.error)throw Error(lib.error);
    lib.collection=await factoryLibraryIO({revision:lib.collection.revision,profiles:rows,defaultId:selected});
  }
  const bar=row(c);
  add(bar,"strong","工廠設備");
  const selected=picker(bar,"選用設備","active",[
    ["",uiText(state.linked?"沿用工件設備":"本次試算設備")],...profiles.map(p=>[p.id,p.name])
  ],lib.id,async id=>{
    if(lib.pending)throw Error("請先儲存或取消設備修改。");
    await persist(profiles,id||null);
    activate(profiles.find(p=>p.id===id));
  });
  selected.disabled=profiles.length===0;
  const m=state.source.machine;
  add(bar,"span",[m.model.toUpperCase(),projectPost(state.source),state.source.tool_library_name?
    uiText("{n} 把刀",{n:state.source.tools.length}):uiText("虛擬試算")].join(" · "));
  if(lib.error)line(c,lib.error,"fac-alert");
  if(factorySessionLibrary)line(c,"目前僅能暫存設備，請匯出備份。","fac-alert");
  const pending=line(c,"請先儲存或取消設備修改。","fac-alert");
  pending.hidden=!lib.pending;
  const manage=add(c,"details");
  add(manage,"summary","管理設備、刀庫與壓板").dataset.equipment="manage";
  manage.open=!!lib.open;
  manage.ontoggle=()=>{if(manage.isConnected)lib.open=manage.open;};
  const draft=lib.draft??=factoryEquipmentDraft(state);
  if(!lib.id&&!draft.name)draft.name="XYZ "+String(profiles.length+1).padStart(2,"0");
  function mark(){
    if(!lib.pending){lib.pending=true;pending.hidden=false;revise();}
  }
  function redraw(){
    lib.open=true;show(0);
  }
  const name=field(manage,"設備組合名稱",draft,"name","text",mark);
  name.maxLength=100;name.dataset.equipment="name";
  const savebar=row(manage);
  function collect(){
    const issue=factoryGuardIssue(state.guard,state.vise);
    if(issue)throw Error(issue);
    const p={...draft,vise:state.vise,guard:state.guard,material:state.meta.material,handling:factoryHandlingValues(state.order),
      pricing:factoryPricingValues(state.order),rate:state.order.rate??null,allowance:state.blank.allowance,name:draft.name.trim()};
    const copy=structuredClone(p);
    if(copy.machine.timing&&!Object.keys(copy.machine.timing).length)delete copy.machine.timing;
    return factoryCheckEquipment(copy);
  }
  async function store(p,replace){
    if(!replace){
      if(profiles.some(item=>item.name===p.name))throw Error("設備名稱已存在，請另取名稱。");
      p.id=Array.from(crypto.getRandomValues(new Uint8Array(12)),n=>n.toString(16).padStart(2,"0")).join("");
    }
    const list=replace?profiles.map(item=>item.id===lib.id?p:item):[...profiles,p];
    await persist(list,p.id);
    lib.open=false;
    activate(p);
    return "已儲存設備，新零件會自動帶入。";
  }
  action(savebar,"儲存並設為預設","save",()=>{
    const p=collect();
    return store(p,!!lib.id&&lib.active===p.name);
  }).classList.add("primary");
  action(savebar,"取消設備修改","reset",()=>{lib.pending=false;lib.draft=null;redraw();});
  action(savebar,"匯出設備","export",()=>downloadText("Open-JCAM.equipment.json",JSON.stringify(collect(),null,2),"application/json"));
  fileButton(savebar,"匯入設備",".equipment.json,.json",async file=>{
    if(lib.pending)throw Error("請先儲存或取消設備修改。");
    if(file.size>4*1024*1024)throw Error("設備庫超過 4 MB，請減少資料量。");
    const p=factoryCheckEquipment(JSON.parse(await file.text()));
    const name=p.name;
    for(let i=2;profiles.some(item=>item.name===p.name);++i)p.name=name.slice(0,90)+" ("+i+")";
    return store(p,false);
  }).dataset.equipment="import";
  if(lib.id)action(savebar,"移除這組設備","remove",async()=>{
    if(!confirm(uiText("移除設備「{name}」？",{name:lib.active})))return;
    await persist(profiles.filter(p=>p.id!==lib.id),null);
    activate(null);
  });
  line(manage,"儲存設備、材料費率、通用刀價與壽命、目標毛利率和進位單位。治具費與逐刀覆寫只留在本批。變更名稱可另存新組合。");
  const machine=add(manage,"details");
  add(machine,"summary",uiText("機台與行程")+" · "+draft.machine_name+" · "+draft.post);
  machine.open=!!lib.machineOpen;
  machine.ontoggle=()=>{if(machine.isConnected)lib.machineOpen=machine.open;};
  const source=lib.part;
  const options=machineLibrary.profiles.filter(p=>p.architecture==="xyz").map(p=>[p.id,p]);
  if(source.machine.model==="xyz")options.unshift(["@project",{name:source.machine_profile_name||uiText("目前工件機台"),
    machine:source.machine,post:projectPost(source)}]);
  picker(machine,"機台來源","machine",[["",uiText("選取現有機台")],...options.map(([id,p])=>[id,p.name])],"",key=>{
    const choice=options.find(([id])=>key===id)?.[1];
    if(!choice)return;
    draft.machine=structuredClone(choice.machine);draft.machine_name=choice.name;draft.post=choice.post;
    mark();lib.machineOpen=true;redraw();
  });
  fields(machine,draft,[["machine_name","機台名稱","text"],["post","後處理",posts]],mark);
  const clock=add(machine,"details");
  add(clock,"summary","機台動作時間（秒）");
  const times=add(clock,"div",undefined,"fac-fields");
  const timing=draft.machine.timing??={};
  for(const [key,label] of Object.entries(timingLabels))
    field(times,label,timing,key,"number",()=>{if(timing[key]===null)delete timing[key];mark();});
  line(clock,"每次換刀依程式動作計數，工件翻面另計。裝卸、翻面與費率沿用批量估價欄位。");
  const limits=add(machine,"div",undefined,"fac-fields");
  for(const [i,axis] of ["X","Y","Z"].entries()){
    field(limits,axis+" "+uiText("下限 mm"),draft.machine.limits[i],0,"number",mark);
    field(limits,axis+" "+uiText("上限 mm"),draft.machine.limits[i],1,"number",mark);
    field(limits,axis+" "+uiText("停機位置 mm"),draft.machine.park,i,"number",mark);
  }
  const sizes=add(machine,"div",undefined,"fac-fields");
  for(const [key,label] of [["max_spindle_rpm","主軸上限 rpm"],["max_cutting_feed_mm_min","切削進給上限 mm/min"],
      ["magazine_capacity","刀庫容量"]])
    field(sizes,label,draft.machine,key,"number",()=>{if(draft.machine[key]===null)delete draft.machine[key];mark();});
  const magazine=add(manage,"details");
  add(magazine,"summary",uiText("刀庫與刀柄")+" · "+(draft.tool_name||uiText("虛擬試算"))+" · "+draft.tools.length);
  magazine.open=!!lib.magazineOpen;
  magazine.ontoggle=()=>{if(magazine.isConnected)lib.magazineOpen=magazine.open;};
  const toolBar=row(magazine);
  function replaceTools(name,tools){
    if(name)checkToolLibrary(tools);
    draft.tools=structuredClone(tools);draft.tool_name=name;
    draft.mode=name?"library":"virtual";lib.tool=0;mark();lib.magazineOpen=true;redraw();
  }
  const lists=[
    ...(source.machine.model==="xyz"&&source.tools.length?[["project",source.tool_library_name||uiText("目前工件刀庫"),source.tools]]:[]),
    ["starter",CAM_MILL_LIBRARY.name,CAM_MILL_LIBRARY.tools],["virtual","",[]]
  ];
  picker(toolBar,"刀庫來源","magazine",[["",uiText("選取現有刀庫")],
    ...lists.map(([id,name,tools])=>[id,name?name+" ("+tools.length+")":uiText("僅用虛擬刀具試算")])],"",key=>{
    const lib=lists.find(([id])=>id===key);
    if(lib)replaceTools(lib[1],lib[2]);
  });
  fileButton(toolBar,"匯入刀庫",".tools.json,.json",async file=>{
    if(file.size>4*1024*1024)throw Error("設備庫超過 4 MB，請減少資料量。");
    const data=JSON.parse(await file.text());
    if(data.kind!=="tool_library"||data.version!==1||typeof data.name!=="string"||!data.name.trim()||data.name.length>100)
      throw Error("請選擇有名稱的 .tools.json 刀庫設定檔。");
    replaceTools(data.name.trim(),data.tools);
  }).dataset.equipment="tools-import";
  action(toolBar,"新增刀具","add-tool",()=>{
    let slot=1;
    while(occupiedTool(draft,slot))slot++;
    if(slot>toolCapacity(draft))throw Error("刀庫已滿。");
    const tool=newProjectTool(draft,"flat",6,slot);
    tool.cutter_type="end_mill";
    draft.mode="library";draft.tool_name||=uiText("工廠刀庫");
    lib.tool=draft.tools.push(tool)-1;lib.magazineOpen=true;mark();redraw();
  });
  if(draft.mode==="library"){
    line(magazine,"缺刀或超過刀庫容量時停止排程，請核對實刀與伸出量。");
    field(magazine,"刀庫名稱",draft,"tool_name","text",mark);
    const editor=add(magazine,"div");
    function editTool(){
      editor.replaceChildren();
      if(!draft.tools.length)return;
      const index=lib.tool<draft.tools.length?lib.tool:0,t=draft.tools[index];
      picker(editor,"刀位與刀具","tool",draft.tools.map((o,i)=>[String(i),"T"+o.slot+" · "+cutterName(o)+" Ø"+o.diameter_mm]),String(index),
        key=>{lib.tool=Number(key);editTool();});
      const kinds=Object.fromEntries(["end_mill","spot_drill","twist_drill","tap"].map(k=>[k,cutterName({cutter_type:k})]));
      const kind=t.cutter_type??"";
      if(Object.hasOwn(kinds,kind)||!kind){
        field(editor,"刀型",t,"cutter_type",kind?kinds:{"":uiText("依加工分類"),...kinds},()=>{
          if(!t.cutter_type){delete t.cutter_type;return;}
          t.role=CAM_CUTTERS[t.cutter_type].role;
          delete t.special;delete t.point_angle_deg;delete t.handedness;
          if(t.cutter_type==="tap"){t.special={pitch_mm:1};t.handedness="right";}
          if(t.cutter_type==="spot_drill")t.point_angle_deg=90;
          if(t.cutter_type==="twist_drill")t.point_angle_deg=118;
          mark();editTool();
        });
      }
      fields(editor,t,[["id","刀具 ID","text"],["slot","刀位"],["diameter_mm","刀徑 mm"],["flute_mm","刃長 mm"],
        ["stickout_mm","伸出量 mm"],["holder_diameter_mm","刀柄外徑 mm"],["holder_length_mm","刀柄長 mm"]],mark);
      field(editor,"刀桿直徑 mm",t,"shank_diameter_mm","number",()=>{
        if(t.shank_diameter_mm===null)delete t.shank_diameter_mm;
        mark();
      });
      if(t.cutter_type==="tap"){
        field(editor,"螺距 mm",t.special,"pitch_mm","number",mark);
        field(editor,"旋向",t,"handedness",{right:"右旋",left:"左旋"},mark);
      }
      if(t.cutter_type==="twist_drill"||t.cutter_type==="spot_drill")field(editor,"鑽尖角度",t,"point_angle_deg","number",mark);
      action(editor,"移除此刀","remove-tool",()=>{draft.tools.splice(index,1);lib.tool=0;mark();editTool();});
    }
    editTool();
  }
  return factoryGuardFields(manage,state,helpers);
}
function factoryGuardFields(host,state,{add,row,line,button,fields,field,refresh}){
  const g=state.guard,editor=add(host,"details");
  add(editor,"summary","鉗口、壓板與預警間隙").dataset.equipment="guard";
  const warning=line(editor,"","fac-alert");
  const validate=()=>{
    const issue=factoryGuardIssue(g,state.vise);
    warning.hidden=!issue;warning.textContent=issue??"";
  };
  const update=()=>{validate();refresh();};
  const dimensions=fields(editor,g,[["jaw_type","鉗口型式",{hard:"硬爪",soft:"軟爪"}],["jaw_depth_mm","鉗口厚 mm"],
    ["base_thickness_mm","底座厚 mm"],["warning_mm","預警間隙 mm"]],update);
  line(editor,"壓板外框以各面裝夾座標輸入。軟爪採保守方塊外框，請核對實際形狀及位置。");
  const list=add(editor,"div");
  function draw(){
    list.replaceChildren();
    g.clamps.forEach((c,i)=>{
      const entry=add(list,"section",undefined,"fac-card");
      const bar=row(entry);
      field(bar,"壓板編號",c,"id","text",update);
      field(bar,"適用面",c,"side",{A:"A 正面",B:"B 背面",both:"兩面"},update);
      button(bar,"移除壓板",()=>{g.clamps.splice(i,1);draw();update();});
      const values=add(entry,"div",undefined,"fac-fields");
      for(const k of ["min_mm","max_mm"])for(const [i,a] of ["X","Y","Z"].entries()){
        field(values,a+" "+uiText(k==="min_mm"?"下限 mm":"上限 mm"),c[k],i,"number",update)
          .dataset.clamp=k+"-"+a;
      }
    });
  }
  draw();
  button(editor,"新增壓板",()=>{
    if(g.clamps.length>=32)throw Error("壓板最多 32 個。");
    let i=1;
    while(g.clamps.some(c=>c.id==="C"+i))i++;
    g.clamps.push({id:"C"+i,side:"A",min_mm:[null,null,null],max_mm:[null,null,null]});draw();update();
  }).dataset.equipment="add-clamp";
  return ()=>{
    for(const el of dimensions.querySelectorAll("[data-field]"))el.value=g[el.dataset.field]??"";
    validate();
  };
}
