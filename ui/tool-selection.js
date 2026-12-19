// A tool ID belongs to the project. The T number is its physical magazine
// position. Never change another operation's tool when editing an assignment.
const methodToolChoices = new WeakMap();
const profileRoles={corner_radius_mm:"bull",neck_diameter_mm:"t_slot",head_thickness_mm:"t_slot",v_angle_deg:"v",tip_radius_mm:"v"};
function isToolDimension(key,name){
  return name==="dia" || (key==="t_slot" && ["neck","head_h"].includes(name)) ||
    (name==="angle" && CAM_METHODS.v_methods.includes(key));
}
function toolFitsMethod(role,key) {
  return role===treeMethodSpec(key).tool_role || (role==="bull" && CAM_METHODS.bull_methods.includes(key))
    || (role==="v" && CAM_METHODS.v_methods.includes(key));
}
function checkCutterProfile(t) {
  const c=t.corner_radius_mm, head=t.head_thickness_mm, neck=t.neck_diameter_mm;
  for(const [name,role] of Object.entries(profileRoles))
    if(t[name]!==undefined && t.role!==role)throw Error("刀具尺寸與刀型不符。");
  if(t.role==="bull" && !(c>=.001 && 2*c<t.diameter_mm && c<=t.flute_mm))
    throw Error("刀尖 R 必須大於零、小於刀徑的一半，且不能超過刃長。");
  if(t.role==="t_slot" && !(neck>=.01 && neck<t.diameter_mm && head>=.01 && head<=t.flute_mm && head<t.stickout_mm))
    throw Error("刀頸須小於刀徑，刀頭厚度須在刃長內且小於伸出量。");
  if(t.role==="v" && !(t.v_angle_deg>=1 && t.v_angle_deg<=179 && t.tip_radius_mm>=0 &&
      2*t.tip_radius_mm<t.diameter_mm && 2*t.tip_radius_mm<=t.flute_mm))
    throw Error("V 型刀夾角須為 1 至 179 度，刀尖 R 可為零且須小於半徑，直徑 2R 不得超過刃長。");
}
function applyCutterProfile(job,tool) {
  const p=job.parameters;
  if("dia" in p)p.dia=tool.diameter_mm;
  if(tool.role==="bull")p.corner_radius_mm=tool.corner_radius_mm;
  else delete p.corner_radius_mm;
  if(tool.role==="t_slot"){
    p.neck=tool.neck_diameter_mm;
    p.head_h=tool.head_thickness_mm;
  }
  if(tool.role==="v"){
    p.angle=tool.v_angle_deg;p.tip_radius_mm=tool.tip_radius_mm;p.v_diameter_mm=tool.diameter_mm;
  }else{
    delete p.tip_radius_mm;delete p.v_diameter_mm;
  }
}
function drawCutterSection(box,role,dia,values) {
  box.replaceChildren();
  box.hidden=!(role==="bull" || role==="t_slot" || role==="v");
  if(box.hidden || !(dia>0))return;
  const c=values.corner_radius_mm, h=values.head_thickness_mm, neck=values.neck_diameter_mm;
  const v=role==="v", tip=values.tip_radius_mm, angle=values.v_angle_deg;
  if(v?!(angle>=1 && angle<=179 && tip>=0 && 2*tip<dia):role==="bull"?!(c>0 && 2*c<dia):!(h>0 && neck>0 && neck<dia))return;
  const canvas=el("canvas");canvas.width=480;canvas.height=156;
  canvas.style.cssText="display:block;width:100%;max-width:240px;height:auto;margin:auto";
  const label=v?angle+"° · R"+tip:role==="bull"?"R "+c+" mm":"Ø"+neck+" / "+h+" mm";
  canvas.setAttribute("aria-label",uiText(treeToolRoles[role])+" · "+label);
  box.append(canvas);
  const ctx=canvas.getContext("2d");
  ctx.scale(2,2);
  const half=angle*Math.PI/360;
  const cone=v?dia/2/Math.tan(half)-tip*(1/Math.sin(half)-1):0;
  const s=Math.min(76/dia,v?52/cone:role==="bull"?100/dia:38/h),r=s*dia/2;
  const shade=ctx.createLinearGradient(70-r,0,70+r,0);
  for(const [f,color] of [[0,"#435569"],[.35,"#ebf3fa"],[.67,"#8fa7bc"],[1,"#405467"]])shade.addColorStop(f,color);
  ctx.beginPath();
  if(v){
    ctx.moveTo(70-r,6);ctx.lineTo(70-r,66-s*cone);
    if(tip)ctx.arc(70,66-s*tip,s*tip,Math.PI-half,half,true);
    else ctx.lineTo(70,66);
    ctx.lineTo(70+r,66-s*cone);ctx.lineTo(70+r,6);ctx.closePath();
  }else if(role==="bull"){
    ctx.roundRect(70-r,6,2*r,60,[0,0,c*s,c*s]);
  }else{
    ctx.rect(70-neck*s/2,6,neck*s,60-h*s);
    ctx.rect(70-r,66-h*s,2*r,h*s);
  }
  ctx.fillStyle=shade;ctx.fill();ctx.strokeStyle="#435569";ctx.stroke();
  ctx.strokeStyle="#008c90";ctx.beginPath();
  if(v)ctx.moveTo(70,66);
  else ctx.moveTo(70+r-(role==="bull"?c*s*.293:0),66-(role==="bull"?c*s*.293:h*s/2));
  ctx.lineTo(126,38);ctx.lineTo(134,38);ctx.stroke();
  ctx.fillStyle=getComputedStyle(box).color;ctx.font="12px system-ui";
  ctx.fillText(label,138,42,100);
  ctx.setLineDash([5,3]);ctx.beginPath();ctx.moveTo(70,1);ctx.lineTo(70,76);ctx.stroke();
}
function toolCapacity(part) {
  return Math.min(part.machine.magazine_capacity ?? 999, isLathe(part.machine.model) ? 99 : 999);
}
function occupiedTool(part,slot) {
  return part.tools.find(t => t.slot <= slot && slot < t.slot + (t.occupied_slots ?? 1));
}
function matchingTools(part,role,dia,dimensions={}) {
  return part.tools.filter(t=>t.role===role && Math.abs(t.diameter_mm - dia)<1e-6 &&
    Object.entries(profileRoles).every(([k,kind])=>kind!==role || dimensions[k]==null || Math.abs(t[k]-Number(dimensions[k]))<1e-7));
}
function suggestedToolNumber(part,role,dia,dimensions,method) {
  const match = matchingTools(part,role,dia,dimensions).find(t=>
    (!method||cutterFitsMethod(t,method)) && t.remaining_min!==0);
  if (match) return match.slot;
  for (let slot=1;slot<=toolCapacity(part);slot++) if (!occupiedTool(part,slot)) return slot;
  return "";
}
function initialToolChoice(part,job,id,manual=false) {
  const p=job.parameters, saved=job.tool_selection;
  const assigned=part.tools.find(t=>t.id===id);
  const legacy=job.method==="t_slot" && assigned?.role==="form";
  const role=legacy?"t_slot":assigned?.role??(p.corner_radius_mm!=null?"bull":
    p.tip_radius_mm!=null || ["engrave","chamfer","deburr"].includes(job.method)?"v":treeMethodSpec(job.method).tool_role);
  const dia=saved?.diameter_mm ?? assigned?.diameter_mm ?? p.dia ?? p.v_diameter_mm ?? p.prepared?.diameter ?? p.hole_dia ?? 4;
  const dims={corner_radius_mm:assigned?.corner_radius_mm??p.corner_radius_mm,
    v_angle_deg:assigned?.v_angle_deg??p.angle,tip_radius_mm:assigned?.tip_radius_mm??p.tip_radius_mm??(role==="v"?0:undefined),
    neck_diameter_mm:assigned?.neck_diameter_mm??p.neck,head_thickness_mm:assigned?.head_thickness_mm??p.head_h};
  const match=assigned ?? matchingTools(part,role,dia,dims).find(t=>cutterFitsMethod(t,job.method)&&t.remaining_min!==0);
  const mode=saved?.mode ?? (!manual && (id || (part.tool_library_name && match)) ? "auto":"manual");
  const slot=saved?.slot ?? match?.slot ?? suggestedToolNumber(part,role,dia,dims,job.method);
  return {...dims,legacy,mode:legacy?"manual":mode,role,dia:String(dia),slot:String(slot),typed:!!(manual || saved || legacy),id:saved?.tool_id ?? id ?? match?.id ?? ""};
}
function resolveToolChoice(part,job,state) {
  const role=state.role, required=treeMethodSpec(job.method).tool_role;
  if (state.mode==="auto") {
    const tool=part.tools.find(t=>t.id===state.id && cutterFitsMethod(t,job.method));
    if (!tool) throw Error("請從刀庫選擇相容的刀具。");
    checkCutterProfile(tool);
    return tool;
  }
  if (!toolFitsMethod(role,job.method)) throw Error(uiText("此工法需使用{role}，請切換刀型或工法。",{role:uiText(treeToolRoles[required])}));
  const slot=Number(state.slot), dia=Number(state.dia), cap=toolCapacity(part);
  if (!(dia>=.01 && dia<=1000)) throw Error("刀徑須介於 0.01 與 1000 mm。");
  if (!Number.isInteger(slot) || slot<1 || slot>cap) throw Error(uiText("刀號須為 1 至 {max} 的整數。",{max:cap}));
  const used=occupiedTool(part,slot);
  const fresh=newProjectTool(part,role,dia,slot);
  for(const [k,kind] of Object.entries(profileRoles))if(kind===role)
    fresh[k]=state[k]==="" ? NaN : Number(state[k]);
  checkCutterProfile(fresh);
  if (used) {
    if (used.slot===slot && cutterFitsMethod(used,job.method) && matchingTools(part,role,dia,state).includes(used)) return used;
    if(state.legacy && used.id===state.id && used.role==="form" && role==="t_slot" && used.diameter_mm===dia)return used;
    throw Error(uiText("T{slot} 已由 {id} 占用，請改用其他刀號。",{slot,id:used.id}));
  }
  return fresh;
}
function assignToolChoice(part,op,state) {
  const tool=resolveToolChoice(part,op.job,state);
  const direction=state.orientations?.[tool.slot+":"+tool.role];
  if (direction && isLathe(part.machine.model)) Object.assign(tool,direction);
  if (!part.tools.includes(tool)) part.tools.push(tool);
  op.tool=tool.id;
  if (state.mode==="manual") op.manual_tool=true;
  else delete op.manual_tool;
  applyCutterProfile(op.job,tool);
  if(state.legacy && tool.role==="form")Object.assign(op.job.parameters,{neck:+state.neck_diameter_mm,head_h:+state.head_thickness_mm});
  delete op.job.tool_selection;
  return tool;
}

function toolSelector(host,part,job,state,errors,changed,{methods,onMethod,libraryLabel="刀路刀具"}={}) {
  const box=el("section",undefined,"tool-selector");
  const top=el("div",undefined,"pick-heading"), buttons=el("div",undefined,"pick-modes");
  const fields=el("div",undefined,"pick-fields");
  const role=el("select"), library=el("select"), dia=el("input"), sizes=el("select"), slot=el("input");
  const info=el("div",undefined,"pick-info"), other=el("select");
  info.setAttribute("role","status");
  top.append(el("strong","刀具"),buttons);
  box.append(top,fields,info,other);
  host.append(box);
  const candidates=treeTools(part,job.method).sort((a,b)=>a.slot-b.slot);
  choices(role,treeToolRoles,state.role);
  const prompt=el("option","選擇刀庫刀具");
  prompt.value="";prompt.disabled=true;library.append(prompt);
  for (const t of candidates) {
    const option=uiVerbatim(el("option",t.id+" · Ø"+t.diameter_mm+" · T"+t.slot+(t.cutter_type?" · "+cutterName(t):"")));
    option.value=t.id;
    library.append(option);
  }
  function column(title,control,aria=title) {
    const col=el("div",undefined,"pick-col");
    control.setAttribute("aria-label",aria);
    col.append(el("span",title),control);
    fields.append(col);
    return col;
  }
  const roleCol=column("刀型",role);
  const libraryCol=column("刀庫刀具",library,libraryLabel);
  const diameter=column("直徑 (mm)",dia,"刀具直徑 (mm)");
  const number=column("刀號",slot,"刀號");
  const dimensions=el("div",undefined,"grid"), sketch=el("div");
  fields.after(dimensions,sketch);
  const mounting=el("div",undefined,"grid");
  let orientation, directionKey;
  if(isLathe(part.machine.model)){
    fields.after(mounting);
    orientation=orientationFields(mounting,value=>{
      (state.orientations??={})[directionKey]=value;
      sync();
    });
  }
  const extra={};
  for(const [name,title] of Object.entries({corner_radius_mm:"刀尖圓角 R (mm)",neck_diameter_mm:"刀頸直徑 (mm)",head_thickness_mm:"刀頭軸向厚度 (mm)",v_angle_deg:"刀具夾角 (°)",tip_radius_mm:"刀尖 R (mm，0 為尖端)"})){
    const label=el("label",title), input=el("input");
    input.type="number";input.min=name==="corner_radius_mm" ? .001 : name==="tip_radius_mm" ? 0 : .01;input.step="any";
    if(name==="v_angle_deg"){input.min=1;input.max=179;}
    input.setAttribute("aria-label",title);
    input.oninput=()=>{state.manualEdited=true;state[name]=input.value;suggest();sync();};
    extra[name]=input;label.append(input);dimensions.append(label);
  }
  const wrap=el("div",undefined,"pick-diameter");
  sizes.setAttribute("aria-label","選擇直徑");
  wrap.append(dia,sizes);
  diameter.append(wrap);
  const t=el("div",undefined,"pick-number");
  t.append(el("span","T"),slot);number.append(t);
  for (const n of [slot,dia]) { n.type="number";n.required=true; }
  slot.min=1;slot.step=1;slot.max=toolCapacity(part);
  dia.min=.01;dia.max=1000;dia.step="any";dia.dataset.param="dia";
  other.setAttribute("aria-label","相容工法");
  other.onchange=()=>onMethod(other.value,structuredClone(state));
  const guide=el("div",undefined,"orca-row pick-guide");
  guide.dataset.guide="dia";guide.dataset.title="刀具直徑 (mm)";
  guide.append(el("span",undefined,"orca-name"));
  guide.guideInput=dia;
  top.insertBefore(guide,buttons);
  function refreshSizes() {
    const set=new Set([.5,1,1.5,2,2.5,3,3.175,4,5,6,8,10,12,16,20,25,32,40,50]);
    for (const tool of part.tools) if(tool.role===state.role)set.add(tool.diameter_mm);
    if (+state.dia>0)set.add(+state.dia);
    sizes.replaceChildren();
    for(const d of [...set].sort((a,b)=>a-b))sizes.add(new Option("Ø"+d+" mm",String(d)));
    sizes.value=state.dia;
  }
  function sync(notify=true) {
    const auto=state.mode==="auto";
    const selected=auto && candidates.find(t=>t.id===state.id);
    roleCol.hidden=auto;libraryCol.hidden=!auto;
    role.value=state.role;library.value=selected?selected.id:"";
    for(const b of buttons.children)b.setAttribute("aria-pressed",String(b.value===state.mode));
    dia.readOnly=slot.readOnly=auto;sizes.hidden=auto;
    const d=auto?selected?.diameter_mm ?? "":state.dia;
    const n=auto?selected?.slot ?? "":state.slot;
    if(dia.value!==String(d))dia.value=d;
    if(slot.value!==String(n))slot.value=n;
    sizes.value=String(d);
    const active=auto?selected?.role:state.role;
    if(orientation){
      directionKey=Number(n)+":"+active;
      mounting.hidden=!["turn","live_axial","live_radial"].includes(active);
      orientation.show(state.orientations?.[directionKey] ?? (auto?selected:occupiedTool(part,+n)));
    }
    const values={};
    for(const [name,input] of Object.entries(extra)){
      const fallbackAngle=name==="v_angle_deg" && active!=="v" && CAM_METHODS.v_methods.includes(job.method);
      const visible=profileRoles[name]===active || fallbackAngle;
      input.parentElement.hidden=!visible;input.disabled=!visible;input.readOnly=auto && !fallbackAngle;
      if(!visible)continue;
      const key=name==="neck_diameter_mm"?"neck":name==="head_thickness_mm"?"head_h":"corner_radius_mm";
      if(state[name]==null)state[name]=name==="v_angle_deg"?job.parameters.angle??90:name==="tip_radius_mm"?0:
        job.parameters[key]??(active==="bull"?Math.min(.5,+d/8):+d/2);
      const value=auto&&!fallbackAngle?selected[name]:state[name];
      if(fallbackAngle)job.parameters.angle=+value;
      if(input.value!==String(value))input.value=value??"";
      values[name]=+value;
    }
    dimensions.hidden=!Object.keys(values).length;
    drawCutterSection(sketch,active,+d,values);
    const mismatch=!auto && !toolFitsMethod(state.role,job.method);
    other.hidden=!mismatch || !onMethod;
    if (!other.hidden) {
      choices(other,{"":"選擇相容工法",...Object.fromEntries(methods.filter(([k])=>toolFitsMethod(state.role,k)).map(([k,s])=>[k,s.label]))},"");
      other.options[0].disabled=true;
    }
    let tool=null;
    errors.delete("toolChoice");
    try {
      tool=resolveToolChoice(part,job,state);
      const p=job.parameters;
      if (p.prepared?.diameter!==undefined && Math.abs(p.prepared.diameter-tool.diameter_mm)>1e-6)
        throw Error("此刀徑與已準備的刀路不符，請重新準備刀路。");
      if (["ream","bore","counterbore","enlarge"].includes(job.method) && Math.abs(p.hole_dia-tool.diameter_mm)>1e-6)
        throw Error("請選擇與圓孔直徑相符的鑽刀。");
      applyCutterProfile(job,tool);
      if(state.legacy && tool.role==="form")Object.assign(p,{neck:+state.neck_diameter_mm,head_h:+state.head_thickness_mm});
      if (part.machine.model==="xzc" && job.method.endsWith("_slot"))p.channel=tool.diameter_mm;
      const existing=part.tools.includes(tool);
      info.textContent=(existing?tool.id:uiText("套用時新增 {id}",{id:tool.id}))+" · "+cutterName(tool)+" · "+
        uiText("有效刃長")+" "+tool.flute_mm+" mm · "+uiText("伸出量")+" "+tool.stickout_mm+" mm";
      if(tool.special)for(const [key,value] of Object.entries(tool.special))
        info.textContent+=" · "+uiText(cutterDimensions[key])+" "+value;
    } catch(e) {
      tool=null;
      errors.set("toolChoice",e.message);
      info.textContent=e.message;
    }
    info.classList.toggle("error",!tool);
    dia.setAttribute("aria-invalid",String(!auto && !dia.validity.valid));
    slot.setAttribute("aria-invalid",String(!auto && !mismatch && !tool && dia.validity.valid));
    dia.dispatchEvent(new Event("guide-refresh"));
    if(notify) {
      changed(tool);
      dia.dispatchEvent(new CustomEvent("tool-change",{detail:tool}));
    }
    return tool;
  }
  function suggest() {
    if(!state.typed)state.slot=String(suggestedToolNumber(part,state.role,+state.dia,state,job.method));
  }
  for (const [mode,title] of [["manual","手動選刀"],["auto","自動對應"]]) {
    const b=el("button",title);b.type="button";b.value=mode;
    b.onclick=()=>{
      if(mode===state.mode)return;
      if(mode==="auto"){
        const matches=matchingTools(part,state.role,+state.dia,state).filter(t=>candidates.includes(t)&&t.remaining_min!==0);
        state.id=matches.find(t=>t.slot===+state.slot)?.id ?? matches.find(t=>t.id===state.id)?.id ??
          matches[0]?.id ?? candidates.find(t=>t.id===state.id&&t.remaining_min!==0)?.id ?? candidates.find(t=>t.remaining_min!==0)?.id ?? "";
      } else if(!state.manualEdited) {
        const selected=candidates.find(t=>t.id===state.id);
        if(selected){
          Object.assign(state,{role:selected.role,dia:String(selected.diameter_mm),slot:String(selected.slot),typed:false});
          for(const k in profileRoles)state[k]=selected[k];
        }
      }
      state.mode=mode;sync();
    };
    buttons.append(b);
  }
  library.onchange=()=>{state.libraryPicked=true;state.id=library.value;sync();};
  role.onchange=()=>{state.manualEdited=true;state.role=role.value;suggest();refreshSizes();sync();};
  dia.oninput=()=>{
    if (state.mode==="auto" && candidates.find(t=>t.id===state.id)?.diameter_mm!==dia.valueAsNumber) state.mode="manual";
    if (state.mode==="manual") {state.manualEdited=true;state.dia=dia.value;suggest();}
    sync();
  };
  sizes.onchange=()=>{dia.value=sizes.value;dia.dispatchEvent(new Event("input",{bubbles:true}));};
  slot.oninput=()=>{state.manualEdited=true;state.typed=true;state.slot=slot.value;sync();};
  refreshSizes();
  sync(false);
  return {dia,refresh:()=>sync(false)};
}
