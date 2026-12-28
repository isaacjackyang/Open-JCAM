// Both the toolpath inspector and the operation settings use the same model.
// An omitted feed follows the effective cutting data, including material rates.
// An omitted stock height is resolved by the planner in setup coordinates.
function toolpathLinkFields(cfg) {
  const result=[];
  function add(group,key,title,definition) {
    const path=group ? "links."+group+"."+key : "links."+key;
    const section=({plunge:"下刀",lead_in:"進刀",lead_out:"退刀"})[group];
    const label=group && key!=="mode" && key!=="feed_mm_min" ? uiText("{section} · {field}",{section:uiText(section),field:uiText(title)}) : uiText(title);
    const value=(group ? cfg[group] : cfg)?.[key];
    result.push({group,key,path,title,label,section,value,...definition});
    return value ?? definition.fallback;
  }
  for (const group of ["plunge","lead_in","lead_out"]) {
    const plunge=group==="plunge";
    const numeric=(key,title,min,max,fallback,hint)=>add(group,key,title,{min,max,fallback,hint});
    const select=(key,title,options,fallback)=>add(group,key,title,{options,fallback});
    const mode=plunge ? select("mode","下刀方式",{vertical:"垂直下刀",ramp:"直線斜坡下刀",helix:"螺旋下刀"},"vertical") :
      select("mode",group==="lead_in"?"進刀方式":"退刀方式",{none:"接在輪廓端點",line:"直線",arc:"切線圓弧"},"none");
    if(mode==="none")continue;
    const feed=plunge?"下刀路徑進給 (mm/min)":group==="lead_in"?"進刀段進給 (mm/min)":"退刀段進給 (mm/min)";
    numeric("feed_mm_min",feed,0.01,100000,undefined,group==="lead_out"?"沿用切削進給":"沿用入刀進給");
    if(plunge) {
      numeric("stock_top_mm","素材頂面 Z mm",-10000,10000,undefined,"依模型與毛坯");
      numeric("approach_gap_mm","起始面高於素材 mm",0,1000,1);
    }
    if(mode==="vertical")continue;
    const direction=select("direction","方向",{tangent:"沿輪廓切線",angle:"指定裝夾 XY 方向角"},"tangent");
    if(direction==="angle")numeric("angle_deg","方向角 °（裝夾 +X 起算）",-360,360,0);
    if(mode==="line")numeric("distance_mm","直線距離 mm",0.001,2000,2);
    if(mode==="ramp")numeric("ramp_angle_deg","斜坡角 °",0.1,89,5);
    if(mode==="arc" || mode==="helix") {
      select("rotation","旋向（從 +Z 看）",{ccw:"逆時針",cw:"順時針"},"ccw");
      numeric("radius_mm","半徑 mm",0.001,1000,2);
      if(mode==="arc")numeric("sweep_deg","圓弧掃角 °",0.1,360,90);
      else numeric("pitch_mm","螺旋每圈降深 mm",0.001,1000,1);
    }
  }
  add("","chord_mm","圓弧弦差 mm",{min:0.00001,max:0.5,fallback:0.01});
  return result;
}
function setLinkField(cfg,{group,key},value) {
  if (value===undefined) {
    const object=group ? cfg[group] : cfg;
    if (object) delete object[key];
    if (group && object && !Object.keys(object).length)delete cfg[group];
  } else {
    const object=group ? (cfg[group] ??= {}) : cfg;
    object[key]=value;
  }
}
function clearLinkInputs(item,prefix="links.") {
  for(const map of [item.errors,rawInputsFor(item)]) {
    for(const k of map.keys())if(k.startsWith(prefix))map.delete(k);
  }
}
// The engine samples an ideal helix into chords. These estimates use the
// ideal tangent, not the controller's acceleration or axis-limited velocity.
function plungeCalculator(host,context) {
  const field=k=>host.querySelector('[data-param="links.plunge.'+k+'"]');
  const mode=field("mode").value, feed=field("feed_mm_min");
  const pitch=field("pitch_mm"), radius=field("radius_mm"), ramp=field("ramp_angle_deg");
  const box=el("div",undefined,"plunge-info"), summary=el("output"), speed=el("output"), warning=el("p");
  const details=el("details");
  details.append(el("summary",pitch?"以螺旋角或下降速度換算":"以下降速度換算"));
  box.append(summary,speed,warning);
  if(mode!=="vertical")box.append(details,el("small","以理想路徑估算，實際下降速度受弦差、機台限速與加減速影響。"));
  const end=pitch??ramp??field("approach_gap_mm");
  end.closest(".orca-row").after(box);
  function conversion(label,button,target,compute) {
    const row=el("div"), input=el("input"), apply=el("button",button), result=el("small");
    input.type="number";input.step="any";input.setAttribute("aria-label",label);
    input.placeholder=uiText(label);
    apply.type="button";
    const valid=n=>Number.isFinite(n) && n>=+target.min && n<=+target.max;
    let value;
    function update() {
      value=compute(input.valueAsNumber);
      apply.disabled=!valid(value);
      result.textContent=!input.value?"":apply.disabled
        ?uiText("換算值須在 {min} 至 {max} 之間。",{min:target.min,max:target.max})
        :uiText("{field} 約 {value}",{field:uiText(target.getAttribute("aria-label")),value:+value.toFixed(6)});
    }
    input.oninput=update;
    apply.onclick=()=>{
      if(!valid(value))return;
      target.value=+value.toFixed(6);
      input.value="";
      target.dispatchEvent(new Event("input",{bubbles:true}));
    };
    row.append(input,apply,result);
    details.append(row);
    return update;
  }
  const number=input=>input?.validity.valid ? input.valueAsNumber : NaN;
  const circumference=()=>2*Math.PI*number(radius);
  const radians=()=>pitch ? Math.atan(number(pitch)/circumference()) : ramp ? number(ramp)*Math.PI/180 : Math.PI/2;
  const updatePitch=pitch && conversion("目標螺旋角 (°)","帶入每圈降深",pitch,
    angle=>angle>0 && angle<90 ? circumference()*Math.tan(angle*Math.PI/180) : NaN);
  const updateFeed=mode!=="vertical" && conversion("目標 Z 下降速度 (mm/min)","帶入下刀進給",feed,z=>z/Math.sin(radians()));
  const format=v=>+v.toFixed(4);
  function refresh() {
    const angle=radians(), diameter=2*number(radius), pathRate=feed.value==="" && feed.validity.valid ? context.entry() : number(feed);
    const zRate=pathRate*Math.sin(angle);
    summary.textContent=pitch && Number.isFinite(angle) ? uiText("刀心軌跡直徑 {dia} mm · 螺旋角 {angle}°",{
      dia:format(diameter),angle:format(angle*180/Math.PI)}) : "";
    speed.textContent=Number.isFinite(zRate) ? uiText("下刀路徑 {feed} mm/min · Z 向下降約 {z} mm/min",{
      feed:format(pathRate),z:format(zRate)}) : "";
    const tool=pitch ? context.diameter() : null;
    warning.textContent=tool && diameter>tool ? uiText("刀心軌跡直徑大於刀徑 {dia} mm，中心可能留柱。",{dia:tool}) : "";
    if(updatePitch)updatePitch();
    if(updateFeed)updateFeed();
  }
  refresh();
  return refresh;
}
function renderLinkFields(host,item,changed,context) {
  const raw=rawInputsFor(item);
  let calculate;
  function rebuild(focusPath) {
    host.replaceChildren();
    calculate=null;
    for(const path of item.errors.keys())if(path.startsWith("links."))item.errors.delete(path);
    if(!item.links)return;
    for(const field of toolpathLinkFields(item.links)) {
      const {path,title,label,options,value,fallback,hint,min,max}=field;
      if(field.key==="mode")host.append(el("h4",field.section));
      const control=el(options?"select":"input");
      control.setAttribute("aria-label",label);
      control.dataset.param=path;
      const row=propertyRow(host,title,control);
      if(options){
        choices(control,options,value??fallback);
        control.onchange=()=>{
          setLinkField(item.links,field,control.value);
          rebuild(path);changed();
        };
      } else {
        control.type="number";control.step="any";control.min=min;
        control.max=field.key==="feed_mm_min" ? Math.min(max,context.machine.linear_rate,context.machine.max_cutting_feed_mm_min??Infinity) : max;
        control.required=!hint;
        if(hint)control.placeholder=uiText(hint);
        control.value=raw.get(path) ?? value ?? fallback ?? "";
        const error=el("small",undefined,"field-error");
        error.id=path.replaceAll(".","-")+"-error";
        control.setAttribute("aria-describedby",error.id);
        row.append(error);
        function validate(commit) {
          const bad=!control.validity.valid || (!commit && raw.has(path));
          control.setAttribute("aria-invalid",String(bad));
          if(bad) {
            raw.set(path,control.value);
            error.textContent=uiText("請輸入 {min} 至 {max} 之間的數值。",{min,max:control.max});
            item.errors.set(path,label+" · "+error.textContent);
          } else {
            error.textContent="";
            raw.delete(path);item.errors.delete(path);
            if(commit)setLinkField(item.links,field,control.value==="" ? undefined : control.valueAsNumber);
          }
          if(commit){calculate?.();changed();}
        }
        control.oninput=()=>validate(true);
        validate(false);
      }
      if(path===focusPath)control.focus({preventScroll:true});
    }
    calculate=plungeCalculator(host,context);
  }
  rebuild();
  return ()=>calculate?.();
}
function supportsToolpathLimits(item,op) {
  return treeMethodSpec(item.job.method).machining_region && !op?.indexed_ac_options?.length;
}
function activeToolpathLinks(item,op) {
  return supportsToolpathLimits(item,op) && !item.voxelSource ? item.links : null;
}
function toolpathPlanMessage(message) {
  if (message.includes("stale path edits"))
    return uiText("原刀路已變更，請移除失效編修並重新選取刀段。");
  const linkErrors={
    "entry or exit exceeds machining region":"進退刀超出加工範圍，請調整方向、長度或半徑。",
    "helix exceeds entry point budget":"螺旋下刀的刀位過多，請增大每圈降深或弦差。",
    "entry settings need a milling stroke with an XY direction":"自訂進退刀需要 XY 切削方向，請檢查輪廓或改回工法預設。",
    "custom links require a supported fixed-axis milling operation":"目前工法不支援自訂進退刀。",
    "safe plane is below the machining height":"安全平面低於加工高度，請提高安全平面 Z。",
    "Z range contains no cutting moves":"Z 範圍內沒有切削刀路，請檢查上限與下限。"
  };
  return nativeFaceError(linkErrors[message]??voxelRestErrors[message]??millingStockMessages[message]??message);
}
function toolpathLinkSettings(host,{item,op},dirty) {
  const limits=supportsToolpathLimits(item,op);
  const lost=[];
  if(!limits) {
    if(item.regionLimit)lost.push("限制加工範圍");
    if(item.safePlane!=="" || item.zTop!=="" || item.zBottom!=="")lost.push("Z 範圍與安全平面");
  }
  if(item.links && !activeToolpathLinks(item,op))lost.push("下刀、進刀與退刀");
  if(lost.length) {
    host.append(el("p",uiText("目前工法或剩料設定不支援下列設定，套用後將移除 {fields}。",{
      fields:lost.map(k=>uiText(k)).join(" · ")}),"link-warning"));
  }
  if(!limits)return;
  if(item.regionLimit)host.append(el("p","沿用加工範圍限制，請核對裝夾與邊界。","editor-hint"));
  if(item.voxelSource) {
    host.append(el("p","體素清角需使用定軸垂直進退刀。","editor-hint"));
    return;
  }
  const section=propertySection(host,"下刀、進刀與退刀");
  const source=el("select");
  source.dataset.param="links";
  source.setAttribute("aria-label","進退刀設定");
  choices(source,{method:"依工法預設",custom:"自訂進退刀"},item.links?"custom":"method");
  propertyRow(section,"進退刀設定",source);
  const note=el("p","下刀、進刀與退刀會依序套用至每條切削路徑。進給留白時，依切削參數決定。","editor-hint");
  const body=el("div",undefined,"editor-links");
  section.append(note,body);
  let update;
  function refresh() {
    note.hidden=!item.links;
    update=renderLinkFields(body,item,dirty,{
      machine:partDraft.machine,
      entry:()=>host.querySelector('[data-param="entry_feed_mm_min"]')?.valueAsNumber,
      diameter:()=>{
        try{return resolveToolChoice(partDraft,item.job,item.toolChoice).diameter_mm;}
        catch{return null;}
      }
    });
  }
  source.onchange=()=>{
    if(source.value==="custom") {
      item.links=item.linkBackup??{};
      delete item.linkBackup;
    } else {
      item.linkBackup=item.links;
      item.links=null;
    }
    refresh();dirty();
  };
  refresh();
  host.addEventListener("guide-refresh",()=>update(),true);
  return ()=>update();
}

// Legacy project settings have their own Apply and Cancel actions.
function linkSettings(host, part, op, button, pending) {
  if(!supportsToolpathLimits(op,op) || op.voxel_rest)return;
  const details=el("details"), body=el("div",undefined,"editor-links"), bar=el("div",undefined,"row");
  details.append(el("summary","下刀、進刀與退刀"+(op.links?" · 已自訂":"")),settingGuide("link"),body,bar);
  host.append(details);
  const temp={links:structuredClone(op.links??{}),errors:new Map()};
  renderLinkFields(body,temp,pending,{
    machine:part.machine, entry:()=>op.job.entry_feed_mm_min, diameter:()=>part.tools.find(t=>t.id===op.tool)?.diameter_mm
  });
  button(bar,"套用進退刀與下刀",async()=>{
    if(temp.errors.size) {
      body.querySelector('[aria-invalid="true"]')?.reportValidity();
      throw Error("請檢查進退刀數值。");
    }
    const draft=structuredClone(part);
    draft.operations[partSelected].links=temp.links;
    await nativeCall("plan",draft);
    openPart(draft,partSelected);
  });
  button(bar,"取消進退刀修改",()=>openPart(part,partSelected));
  if(op.links)button(bar,"恢復工法原始進退刀",()=>{
    const draft=structuredClone(part);
    delete draft.operations[partSelected].links;
    openPart(draft,partSelected);
  });
}
