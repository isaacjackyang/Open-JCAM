// Per-tool conditions use the project's exact material grade. Installing a
// recipe copies effective values into an operation, never a live reference.
function toolPresetFor(tool,materialId) {
  return materialId ? tool?.presets?.find(p=>p.material_id===materialId) : undefined;
}
function checkToolPresets(tool) {
  const seen=new Set();
  for(const p of tool.presets??[]) {
    if(seen.has(p.material_id))throw Error(uiText("同一把刀的材料配方不可重複。"));
    seen.add(p.material_id);
    if(p.speed_mode==="rpm" && !Number.isInteger(p.speed))throw Error(uiText("主軸轉速須為整數。"));
    if(p.feed_mode==="minute" && p.feed<.01)
      throw Error(uiText("各段進給須在 0.01 至 {max} mm/min 之間。",{max:10000}));
    if(p.feed_mode==="tooth" && (!tool.flutes || tool.role==="turn"))
      throw Error(uiText("每齒進給須有有效刃數，車刀請選每轉或每分鐘進給。"));
    if(p.down_mm>tool.flute_mm)throw Error(uiText("配方切深超過此刀的有效刃長。"));
    if(p.step_mm>tool.diameter_mm)throw Error(uiText("配方切寬超過此刀的直徑。"));
  }
}

// Validate and resolve all changes before touching the job. A rejected auto
// match must leave both toolpath settings and the material calculation intact.
function toolPresetPlan(part,op,tool) {
  const preset=toolPresetFor(tool,part.material_id);
  const {method,parameters}=op.job;
  if(!preset || !cutterFitsMethod(tool,method))return null;
  checkToolPresets(tool);
  const kind=toolpathFeedKind(method);
  if(kind==="sync")throw Error(uiText("同步工法使用導程與轉速，不套用刀具配方。"));
  const diameter=tool.role==="turn" ? 2*Math.max(part.machine.turn_blank?.radius_mm??0,
    parameters.stock_r??0,parameters.radius??0) : tool.diameter_mm;
  const rpm=preset.speed_mode==="rpm" ? preset.speed : Math.floor(1000*preset.speed/(Math.PI*diameter)+1e-9);
  const limits=toolpathFeedLimits(part.machine);
  if(!Number.isInteger(rpm) || rpm<1 || rpm>limits.rpm)
    throw Error(uiText("換算後的轉速須為 1 至 {max} rpm 的整數。",{max:limits.rpm}));
  const feed=preset.feed*(preset.feed_mode==="minute"?1:rpm*(preset.feed_mode==="tooth"?tool.flutes:1));
  const entry=kind==="entry" || kind==="holeReturn";
  const rates={spindle_rpm:rpm};
  rates[entry?"entry_feed_mm_min":"feed_mm_min"]=feed;
  const fields={}, changes={rates,fields}, links=op.links;
  if(!entry && preset.entry_feed_mm_min!=null)rates.entry_feed_mm_min=preset.entry_feed_mm_min;
  // An explicit plunge may override the entry feed only when the path
  // already has such a segment. Do not introduce a new lead or force a
  // vertical plunge on an automatically generated ramp.
  if(links && !op.voxel_rest && supportsToolpathLimits(op,op)) {
    for(const k of ["plunge","lead_in","lead_out"]) {
      const f=preset[k+"_feed_mm_min"];
      if(f==null || (k!=="plunge" && !["line","arc"].includes(links[k]?.mode)))continue;
      const output=changes.links??=structuredClone(links);
      output[k]={...output[k],feed_mm_min:f};
    }
  } else if(!entry && preset.plunge_feed_mm_min!=null && preset.entry_feed_mm_min==null) {
    rates.entry_feed_mm_min=preset.plunge_feed_mm_min;
  }
  const feeds=[feed,rates.entry_feed_mm_min,...Object.values(changes.links??{}).map(x=>x.feed_mm_min)];
  if(feeds.some(f=>f!=null && !(f>=0.01 && f<=limits.feed)))
    throw Error(uiText("各段進給須在 0.01 至 {max} mm/min 之間。",{max:limits.feed}));
  if(preset.down_mm!=null && parameters.down>0)fields.down=preset.down_mm;
  for(const k of ["step","surface_step"])if(preset.step_mm!=null && parameters[k]>0)fields[k]=preset.step_mm;
  if(preset.corner_slowdown && supportsCornerSlowdown(method,op))
    changes.corner=structuredClone(preset.corner_slowdown);
  return changes;
}
function applyToolPreset(part,op,tool) {
  let changes;
  try {changes=toolPresetPlan(part,op,tool);} catch {return false;}
  if(!changes)return false;
  Object.assign(op.job,changes.rates);
  Object.assign(op.job.parameters,changes.fields);
  if(changes.links)op.links=changes.links;
  if(changes.corner)op.corner_slowdown=changes.corner;
  op.manual_cutting=true;
  return true;
}

function toolPresetEditor(host,tool) {
  const group=el("section",undefined,"tool-presets"), header=el("div",undefined,"preset-header");
  const add=el("button","新增材料配方"), cards=el("div");
  add.type="button";
  header.append(el("strong","分材料切削配方"),add);
  group.append(header,el("p","依工件牌號配對。切深、切寬可留白。各段進給只套用至已有的動作，鑽孔以主進給控制切入。","editor-hint"),cards);
  host.append(group);
  const entries=new Map();
  const markDirty=()=>group.dispatchEvent(new Event("input",{bubbles:true}));
  function append(data) {
    const card=el("div",undefined,"preset-card"), grid=el("div",undefined,"preset-grid");
    const controls={}, remove=el("button","移除配方");
    remove.type="button";
    remove.onclick=()=>{entries.delete(card);card.remove();markDirty();};
    function field(key,title,ctrl) {
      controls[key]=ctrl;
      ctrl.dataset.preset=key;
      ctrl.setAttribute("aria-label",title);
      const label=el("label");
      label.append(el("span",title),ctrl);
      grid.append(label);
      return ctrl;
    }
    function select(key,title,options) {
      const ctrl=field(key,title,el("select"));
      choices(ctrl,options,data[key]??Object.keys(options)[0]);
      return ctrl;
    }
    function numeric(key,title,min=.01,max=10000,required=false) {
      const ctrl=field(key,title,el("input"));
      ctrl.type="number"; ctrl.step="any";ctrl.min=min;ctrl.max=max;ctrl.required=required;
      ctrl.value=data[key]??"";
      return ctrl;
    }
    const grade=select("material_id","配方材料",Object.fromEntries(Object.keys(CAM_MATERIALS.grades).map(id=>[id,id])));
    grid.append(remove);
    const speedMode=select("speed_mode","轉速單位",{rpm:"主軸 S (rpm)",vc:"切速 Vc (m/min)"});
    const speed=numeric("speed","轉速或切速",.01,100000,true);
    const feedMode=select("feed_mode","主進給單位",{minute:"每分鐘 (mm/min)",tooth:"每齒 fz (mm/齒)",rev:"每轉 fn (mm/轉)"});
    const feed=numeric("feed","主進給量",.000001,10000,true);
    // Clear a typed value on unit changes so mm/min cannot become mm/tooth.
    const unit=()=>{
      speed.step=speedMode.value==="rpm"?"1":"any";
      speed.min=speedMode.value==="rpm"?1:.01;
      feed.min=feedMode.value==="minute"?.01:.000001;
    };
    unit();
    speedMode.onchange=()=>{speed.value="";unit();};
    feedMode.onchange=()=>{feed.value="";unit();};
    numeric("down_mm","切深 ap (mm)");
    numeric("step_mm","切寬 ae (mm)");
    numeric("entry_feed_mm_min","入刀進給 (mm/min)");
    numeric("plunge_feed_mm_min","下刀路徑進給 (mm/min)");
    numeric("lead_in_feed_mm_min","進刀段進給 (mm/min)");
    numeric("lead_out_feed_mm_min","退刀段進給 (mm/min)");
    card.append(grid);
    let corner=data.corner_slowdown, error;
    cornerFeedControls(card,corner,(value,message)=>{corner=value;error=message;});
    cards.append(card);
    entries.set(card,()=>{
      const p={};
      for(const [key,ctrl] of Object.entries(controls)) {
        if(!ctrl.reportValidity())throw Error(uiText("請檢查材料配方的必填值與數值範圍。"));
        if(ctrl.value!=="")p[key]=ctrl.type==="number"?ctrl.valueAsNumber:ctrl.value;
      }
      if(error)throw Error(error);
      if(corner)p.corner_slowdown={...corner};
      return p;
    });
    return grade;
  }
  add.onclick=()=>{
    const used=new Set([...cards.querySelectorAll('[data-preset="material_id"]')].map(input=>input.value));
    const material_id=[partDraft?.material_id,...Object.keys(CAM_MATERIALS.grades)].find(id=>id&&!used.has(id));
    if(material_id){append({material_id}).focus();markDirty();}
  };
  for(const recipe of tool.presets??[])append(recipe);
  return ()=>entries.size?[...entries.values()].map(read=>read()):undefined;
}

// Manual editing leaves all changes on the private toolpath draft. The
// user still reviews/recalculates it in the normal feature tree workflow.
function toolPresetPanel({host,part,current,auto,dirty}) {
  const {item}=current;
  const box=el("section",undefined,"preset-preview"), title=el("strong"), preview=el("p"),
    note=el("p",undefined,"editor-hint"), apply=el("button","帶入材料配方");
  apply.type="button";
  box.hidden=true;
  box.append(title,preview,note,apply);
  host.append(box);
  function refresh(row) {
    box.hidden=true;
    apply.disabled=true;
    if(item.manual || item.errors.has("toolChoice"))return;
    let tool;
    try {tool=resolveToolChoice(part,item.job,item.toolChoice);} catch {return;}
    if(!tool.presets?.length)return;
    box.hidden=false;
    title.textContent=uiText("T{slot} · 材料配方",{slot:tool.slot});
    const preset=toolPresetFor(tool,part.material_id);
    preview.className="";note.textContent="";
    if(!preset) {
      preview.textContent=uiText("尚無相同牌號的配方，請核對工件材料及專案刀庫。");
      return;
    }
    title.textContent+=" · "+preset.material_id;
    if(item.errors.size || auto&&!row?.automatic) {
      preview.textContent=uiText(item.errors.size?"請先修正工序的切削參數。":"等待材料切削條件。");
      return;
    }
    const job=item.job;
    const op={job,links:activeToolpathLinks(item,current.op),voxel_rest:!!item.voxelSource,
      indexed_ac_options:current.op?.indexed_ac_options};
    let changes;
    try {changes=toolPresetPlan(part,op,tool);} catch(e) {
      preview.className="error";
      preview.textContent=e.message;
      return;
    }
    if(!changes)return;
    const {rates,fields,links,corner}=changes;
    const fmt=n=>String(+n.toPrecision(7));
    const parts=[rates.spindle_rpm+" rpm"];
    if(rates.feed_mm_min)parts.push(uiText("切削 {f} mm/min",{f:fmt(rates.feed_mm_min)}));
    if(rates.entry_feed_mm_min)parts.push(uiText("切入 {f} mm/min",{f:fmt(rates.entry_feed_mm_min)}));
    if(fields.down)parts.push("ap "+fields.down+" mm");
    if(fields.step || fields.surface_step)parts.push("ae "+(fields.step??fields.surface_step)+" mm");
    for(const [k,label] of [["plunge","下刀"],["lead_in","進刀"],["lead_out","退刀"]])
      if(preset[k+"_feed_mm_min"] && links?.[k]?.feed_mm_min)
        parts.push(uiText(label)+" "+links[k].feed_mm_min+" mm/min");
    if(corner)parts.push(uiText("轉角自動減速")+" "+corner.angle_deg+"° / "+corner.min_feed_percent+"% / "+corner.distance_mm+" mm");
    preview.replaceChildren(...parts.map(text=>el("span",text)));
    note.textContent=uiText("僅帶入上列相容欄位，工序改為手動設定，請重新計算刀路。");
    apply.disabled=false;
    apply.onclick=()=>{
      if(apply.disabled || !box.isConnected || part!==partDraft)return;
      if(auto) {
        Object.assign(job,row.rates);
        Object.assign(job.parameters,row.parameters);
      }
      Object.assign(job,rates);
      Object.assign(job.parameters,fields);
      if(links)item.links=links;
      if(corner)item.cornerSlowdown=corner;
      item.manualCutting=item.hasManualValues=true;
      dirty();
      render();
      document.querySelector(".toolpath-editor .preset-preview")?.scrollIntoView({block:"nearest"});
    };
  }
  return refresh;
}
