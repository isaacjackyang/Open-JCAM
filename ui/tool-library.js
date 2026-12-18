// The role is retained for old projects. A named cutter can narrow the set of
// operations, never make an otherwise unsupported operation available.
function cutterFitsMethod(tool,key) {
  if(!tool || !toolFitsMethod(tool.role,key))return false;
  if(!tool.cutter_type)return true;
  const type=CAM_CUTTERS[tool.cutter_type];
  return type?.role===tool.role && (type.methods===null || type.methods.includes(key));
}
function cutterName(t){
  const type=CAM_CUTTERS[t.cutter_type];
  return type?(uiLanguage==="en"?type.en:type.title):uiText(treeToolRoles[t.role]??t.role);
}
function checkLibraryTool(t) {
  checkToolPresets(t);
  if(t.overall_length_mm<t.stickout_mm)throw Error("刀具總長不可小於伸出量。");
  if(t.insert_edge && (!t.insert_edges || t.insert_edge>t.insert_edges))throw Error("使用刃位超過刀片可用刃數。");
  const s=t.special??{}, kind=t.cutter_type, spec=CAM_CUTTERS[kind];
  if(!kind&&!t.special)return;
  if(!spec||spec.role!==t.role||spec.fields.length!==Object.keys(s).length||spec.fields.some(k=>!(s[k]>0)))
    throw Error("刀型、加工分類或特殊尺寸不相符。");
  if(s.neck_mm>=t.diameter_mm || (kind!=="grooving" && s.width_mm>t.flute_mm) ||
     kind==="dovetail" && t.diameter_mm-2*s.width_mm*Math.tan(s.flank_deg*Math.PI/180)<s.neck_mm-1e-8 ||
     kind==="corner_round" && (2*s.profile_radius_mm>=t.diameter_mm || s.profile_radius_mm>t.flute_mm) ||
     kind==="barrel" && 2*s.profile_radius_mm<t.flute_mm ||
     kind==="lens" && 2*s.profile_radius_mm<t.diameter_mm ||
     kind==="lollipop" && t.flute_mm<t.diameter_mm)
    throw Error("特殊刀具的頸徑、刀頭厚度或曲率與刀徑及刃長不符。");
}
const cutterDimensions={
  pitch_mm:"螺距 (mm)",taper_deg:"單側錐角 (°)",neck_mm:"縮頸直徑 (mm)",
  width_mm:"刀頭寬度 (mm)",flank_deg:"刀側角 (°)",profile_radius_mm:"輪廓半徑 (mm)"
};
function libraryToolEditor(panel,part,template,role,step) {
  const group=el("section",undefined,"library-spec"), top=el("div",undefined,"library-top");
  const picker=el("select"),size=el("select"),info=el("div",undefined,"library-info");
  const fields=el("div",undefined,"library-fields"), extra=el("div",undefined,"library-fields");
  const preview=el("div",undefined,"library-preview");
  const named=(parent,title,input)=>{
    const label=el("label");label.append(el("span",title),input);
    input.setAttribute("aria-label",title);parent.append(label);return input;
  };
  group.append(top,info,fields,preview);
  role.parentElement.after(group);
  named(top,"詳細刀型",picker);named(top,"常用直徑 (mm)",size);
  const permitted=new Set([...role.options].map(o=>o.value));
  choices(picker,{"":"依加工分類",...Object.fromEntries(Object.entries(CAM_CUTTERS)
    .filter(([,v])=>permitted.has(v.role)).map(([k,v])=>[k,uiLanguage==="en"?v.en:v.title]))},template.cutter_type??"");
  const attr=el("details",undefined,"library-attributes");
  attr.append(el("summary","刀桿、筒夾、廠牌與刀片"),extra);
  group.append(attr);
  const attrs={},dims={};
  function add(parent,key,label,initial,type="number"){
    const box=named(parent,label,el("input"));box.type=type;box.value=initial??"";box.dataset.cutter=key;
    if(type==="number"){box.step=key.startsWith("insert_")?"1":"any";box.min=key.startsWith("insert_")?"1":"0.001";}
    else box.maxLength=120;
    return box;
  }
  for(const [key,label] of Object.entries(cutterDimensions))dims[key]=add(fields,key,label,template.special?.[key]);
  for(const [key,label] of Object.entries({shank_diameter_mm:"刀桿直徑 (mm)",overall_length_mm:"刀具總長 (mm)",
    collet:"筒夾規格",brand:"廠牌",model:"訂購型號",coating:"塗層",insert_code:"刀片型號",insert_grade:"刀片材種",
    insert_edges:"刀片可用刃數",insert_edge:"目前使用刃位"}))
    attrs[key]=add(extra,key,label,template[key],key.endsWith("_mm")||key.startsWith("insert_edge")?"number":"text");
  attr.open=Object.keys(attrs).some(k=>template[k]!=null);
  const get=k=>panel.querySelector('[name="'+k+'"]');
  function refresh(){
    const spec=CAM_CUTTERS[picker.value];
    const sizes=spec?.sizes??[];
    choices(size,{"":"自行輸入",...Object.fromEntries(sizes.map(d=>[String(d),"Ø"+d]))},"");
    size.disabled=!sizes.length;
    for(const [key,input] of Object.entries(dims)) {
      const active=!!spec?.fields.includes(key);input.disabled=!active;input.parentElement.hidden=!active;
    }
    fields.hidden=!spec?.fields.length;
    info.hidden=!spec;
    info.classList.toggle("inventory",spec?.methods?.length===0);
    if(!spec)return;
    const methods=treeMethodChoices(part).filter(([key])=>cutterFitsMethod({role:spec.role,cutter_type:picker.value},key));
    info.textContent=methods.length?uiText("相容工法 {n} 種",{n:methods.length})+" · "+methods.slice(0,4).map(([,m])=>uiText(m.label)).join("、")+(methods.length>4?"…":"")
      :uiText("僅供建檔與組件預覽，目前機台沒有相符刀路，無法選用或輸出 NC。");
  }
  function apply(t){
    for(const [key,box] of Object.entries(attrs)){
      const v=box.value.trim();
      if(!v)delete t[key];else t[key]=box.type==="number"?box.valueAsNumber:v;
    }
    if(picker.value)t.cutter_type=picker.value;else delete t.cutter_type;
    delete t.special;
    for(const [key,input] of Object.entries(dims))if(!input.disabled)(t.special??={})[key]=input.valueAsNumber;
  }
  function current(){
    const t={...template,role:role.value};
    for(const k of ["diameter_mm","flute_mm","stickout_mm","holder_diameter_mm","holder_length_mm",
      "holder_chamfer_mm","holder_chamfer_angle_deg","flutes","point_angle_deg",...Object.keys(profileRoles)]){
      const box=get(k);
      if(!box.disabled && box.value!=="")t[k]=box.valueAsNumber;else delete t[k];
    }
    step.apply(t);apply(t);return t;
  }
  picker.onchange=()=>{
    const spec=CAM_CUTTERS[picker.value];
    if(spec)role.value=spec.role;
    if(spec?.role==="drill" && !get("point_angle_deg").value)
      get("point_angle_deg").value=["reamer","boring_bar","tap","counterbore","step_drill"].includes(picker.value)?180:118;
    refresh();role.dispatchEvent(new Event("input",{bubbles:true}));role.dispatchEvent(new Event("change"));
  };
  size.onchange=()=>{if(size.value){get("diameter_mm").value=size.value;get("diameter_mm").dispatchEvent(new Event("input",{bubbles:true}));}};
  role.addEventListener("change",()=>{if(CAM_CUTTERS[picker.value]?.role!==role.value){picker.value="";refresh();}draw();});
  const draw=()=>{if(typeof renderToolAssembly==="function")renderToolAssembly(preview,current());};
  panel.addEventListener("input",e=>{
    if(e.target===get("diameter_mm")&&Number(size.value)!==get("diameter_mm").valueAsNumber)size.value="";
    draw();
  });
  refresh();draw();return apply;
}

// The same axial sections drive the library and twin. Raw dimensions remain
// authoritative: an incomplete new cutter must not show an old valid shape.
function assemblyProfiles(t){
  const h=t.flute_mm,r=t.diameter_mm/2,s=t.special??{},kind=t.cutter_type;
  let reach=h, neck=r, cut;
  const curve=(count,fn)=>Array.from({length:count+1},(_,i)=>fn(i/count));
  const sections=t.cutting_sections??t.thread_mill_sections;
  if(sections?.length) {
    cut=sections.flatMap(a=>[[a.start_mm,a.start_diameter_mm/2],[a.end_mm,a.end_diameter_mm/2]]);
    reach=cut.at(-1)[0];
  }else if(t.role==="t_slot"){
    reach=t.head_thickness_mm;neck=t.neck_diameter_mm/2;cut=[[0,r],[reach,r]];
  }else if(kind==="dovetail"){
    reach=s.width_mm;neck=s.neck_mm/2;cut=[[0,r],[reach,r-reach*Math.tan(s.flank_deg*Math.PI/180)]];
  }else if(kind==="tapered_mill"||kind==="tapered_ball"){
    const ball=kind==="tapered_ball";
    cut=ball?curve(18,f=>[r*(1-Math.cos(f*Math.PI/2)),r*Math.sin(f*Math.PI/2)]):[[0,r]];
    neck=r+Math.max(0,h-(ball?r:0))*Math.tan(s.taper_deg*Math.PI/180);
    cut.push([h,neck]);
  }else if(kind==="lollipop"||kind==="probe"){
    neck=s.neck_mm/2;
    const stop=Math.PI-Math.asin(neck/r);
    cut=curve(40,f=>[r*(1-Math.cos(stop*f)),r*Math.sin(stop*f)]);
    reach=cut.at(-1)[0];
  }else if(kind==="barrel"||kind==="lens"||kind==="corner_round"){
    const R=s.profile_radius_mm;
    if(kind==="barrel")cut=curve(32,f=>[h*f,r-R+Math.sqrt(R*R-((f-.5)*h)**2)]);
    if(kind==="lens")cut=[...curve(32,f=>[R-Math.sqrt(R*R-(r*f)**2),r*f]),[h,r]];
    if(kind==="corner_round")cut=[...curve(32,f=>[R*Math.sin(f*Math.PI/2),r-R*Math.cos(f*Math.PI/2)]),[h,r]];
  }else{
    cut=legacyCutterProfile(t).slice(0,-1).filter(([z])=>z<=h);
    if(cut.length===0)cut.push([0,r]);
    cut.push([h,r]);
  }
  const shaft=(t.shank_diameter_mm??2*neck)/2;
  const shank=[[reach,shaft],[t.stickout_mm,shaft]];
  const holder=holderProfile(t),collet=t.holder_front_step?holder.splice(0,3):[];
  return {cut,shank,holder,collet};
}
function renderToolAssembly(host,tool){
  const paint=()=>{
    delete host.drawFrame;
    if(!host.isConnected)return;
    const t=host.nextTool;
    try{
      checkLibraryTool({...t,presets:[]});
      checkCutterProfile(t);
      if(holderStepError(t)||t.flute_mm>t.stickout_mm||
         ![t.stickout_mm,t.flute_mm,t.diameter_mm,t.holder_diameter_mm,t.holder_length_mm].every(n=>n>0))throw Error();
      const profiles=assemblyProfiles(t);
      if(!Object.values(profiles).flat().every(([z,r])=>Number.isFinite(z+r)&&r>=0&&z>=0))throw Error();
      if(!host.viewer){
        const legend=el("div",undefined,"legend");host.append(legend);
        for(const [name,marker] of [["切削部","#f6bf68"],["刀桿","#90b0d0"],["筒夾／前段","#44c6b7"],["刀柄","#c8d2db"]]){
          const item=el("span",name);item.style.setProperty("--marker",marker);legend.append(item);
        }
        const reset=el("button","重設視角");reset.type="button";legend.append(reset);
        host.viewer=CAM_VIEW.assemblyPreview(host,uiText("刀具組件 3D 預覽"));
        reset.onclick=()=>host.viewer.reset();
      }
      host.hidden=false;
      host.viewer.update(profiles,t);
    }catch{
      host.hidden=true;
    }
  };
  host.nextTool=tool;
  host.drawFrame??=requestAnimationFrame(paint);
}

const assemblyKeys=["holder_diameter_mm","holder_length_mm","holder_front_step","holder_chamfer_mm","holder_chamfer_angle_deg"];
function setupToolFromProject(tool){
  const type=tool.cutter_type??({flat:"endmill",ball:"ballmill",turn:"turn_insert"})[tool.role]??tool.role;
  const row={id:tool.id,type,slot:tool.slot,diameter_mm:tool.diameter_mm,overhang_mm:tool.stickout_mm,
    remaining_min:tool.remaining_min??0,offset:tool.offset??0,sister:tool.sister_group??"",assembly:structuredClone(tool)};
  for(const k of assemblyKeys)if(tool[k]!=null)row[k]=structuredClone(tool[k]);
  return row;
}
function projectToolFromSetup(row){
  const t=structuredClone(row.assembly);
  if(!t||setupToolFromProject(t).type!==row.type)throw Error("請先從專案刀庫登錄完整刀具組件。");
  Object.assign(t,{id:row.id,slot:row.slot,diameter_mm:row.diameter_mm,stickout_mm:row.overhang_mm});
  for(const k of assemblyKeys)if(row[k]!=null)t[k]=structuredClone(row[k]);else delete t[k];
  if(row.remaining_min||t.remaining_min!=null)t.remaining_min=row.remaining_min;
  if(row.offset)t.offset=row.offset;else delete t.offset;
  if(row.sister)t.sister_group=row.sister;else delete t.sister_group;
  checkToolLibrary([t]);
  return t;
}
function libraryActions(host,table,part,selector,commit){
  const actions=el("div",undefined,"library-actions"), search=el("input");
  const status=el("p",undefined,"editor-hint");
  status.setAttribute("role","status");
  search.type="search";search.placeholder="搜尋刀號、刀型、廠牌或刀片";search.setAttribute("aria-label",search.placeholder);
  table.before(actions,status);actions.append(search);
  const exchange=host.querySelector(":scope > button");
  if(exchange&&exchange.textContent===uiText("刀庫交換"))actions.append(exchange);
  function activate(index){
    if(selector.disabled)throw Error("請先儲存或取消刀具編輯。");
    selector.value=String(index);selector.dispatchEvent(new Event("change"));
    selector.scrollIntoView({block:"start",behavior:"instant"});
  }
  function action(label,run){
    const b=projectButton(actions,label,async()=>{
      status.textContent="";
      try{if(selector.disabled)throw Error("請先儲存或取消刀具編輯。");await run();}
      catch(e){status.textContent=e.message;throw e;}
    });
    return b;
  }
  action("新增刀具",()=>activate("new"));
  const selected=()=>{const t=part.tools[+selector.value];if(!t)throw Error("請先選取刀具。");return t;};
  action("複製刀具",async()=>{
    const t=structuredClone(selected()),span=t.occupied_slots??1;
    let slot=1;
    while(slot+span-1<=toolCapacity(part)&&Array.from({length:span},(_,i)=>occupiedTool(part,slot+i)).some(Boolean))slot++;
    if(slot+span-1>toolCapacity(part))throw Error("找不到可用的連續刀位。");
    let id="T"+slot;
    while(part.tools.some(o=>o.id===id))id+="_";
    t.id=id;t.slot=slot;delete t.offset;delete t.sister_group;
    await commit([...part.tools,t]);
  });
  action("登錄至裝夾刀庫",()=>{
    const t=selected(),row=setupToolFromProject(t);
    const i=config.tools.findIndex(a=>a.id===t.id);
    const rows=config.tools.slice();rows[i<0?rows.length:i]=row;
    const error=problem({...config,tools:rows});if(error)throw Error(error);
    if(i>=0&&!confirm(uiText("裝夾刀庫已有 {id}，要更新這把刀的組件與配方嗎？",{id:t.id})))return;
    config.tools=rows;remember();
    status.textContent=uiText("已登錄 {id} 至本次裝夾設定。",{id:t.id});
  });
  const saved=[...config.tools].sort((a,b)=>Number(!!b.assembly)-Number(!!a.assembly));
  if(saved.length){
    const source=el("select");source.setAttribute("aria-label","裝夾組件");
    choices(source,Object.fromEntries(saved.map((t,i)=>[i,t.id+" · T"+t.slot])),"0");
    actions.append(source);
    action("從裝夾刀庫加入",async()=>{
      const row=saved[+source.value];
      if(row.assembly){
        const t=projectToolFromSetup(row);
        await commit([...part.tools,t]);
        return;
      }
      // Older setups never stored flute lengths, which cannot be inferred
      // from the total overhang. Require the operator to complete the record.
      const type=CAM_CUTTERS[row.type],role=type?.role??({endmill:"flat",ballmill:"ball"})[row.type]??row.type;
      activate("new");
      const form=selector.nextElementSibling;
      const field=k=>form.querySelector('[name="'+k+'"]');
      if(![...field("role").options].some(o=>o.value===role))throw Error("此機台不支援指定刀型。");
      const choice=type?form.querySelector(".library-top select"):field("role");
      choice.value=type?row.type:role;choice.dispatchEvent(new Event("change",{bubbles:true}));
      const draft={id:row.id,slot:row.slot,diameter_mm:row.diameter_mm,stickout_mm:row.overhang_mm,
        remaining_min:row.remaining_min,offset:row.offset||"",sister_group:row.sister,flute_mm:"",
        holder_length_mm:row.holder_length_mm??"",holder_diameter_mm:row.holder_diameter_mm??"",
        holder_chamfer_mm:row.holder_chamfer_mm??0,holder_chamfer_angle_deg:row.holder_chamfer_angle_deg??45};
      for(const [k,v] of Object.entries(draft))field(k).value=v;
      if(row.holder_front_step){
        const holder=form.querySelector(".holder-step"),toggle=holder.querySelector("input[type=checkbox]");
        toggle.checked=true;toggle.dispatchEvent(new Event("change"));
        const inputs=holder.querySelectorAll('input[type=number]');
        inputs[0].value=row.holder_front_step.diameter_mm;inputs[1].value=row.holder_front_step.length_mm;
      }
      field("flute_mm").dispatchEvent(new Event("input",{bubbles:true}));
      field("flute_mm").focus();
      status.textContent=uiText("已載入裝夾資料，請補齊有效刃長與組件尺寸後儲存。");
    });
  }
  const rows=[...table.rows].slice(1);
  for(const [i,row] of rows.entries()){
    const t=part.tools[i];
    const id=row.cells[0];id.replaceChildren();
    const b=el("button",t.id,"library-edit");b.type="button";
    b.onclick=()=>{try{activate(i);}catch(e){status.textContent=e.message;}};
    id.append(b);
    const text=[t.brand,t.model,t.coating,t.insert_code].filter(Boolean).join(" · ");
    if(text)row.cells[2].append(uiVerbatim(el("small",text,"catalog-meta")));
    if(t.presets?.length)row.cells[2].append(el("small",uiText("{n} 組材料配方",{n:t.presets.length}),"catalog-meta"));
  }
  const mark=()=>rows.forEach((row,i)=>row.classList.toggle("library-used",String(i)===selector.value));
  selector.addEventListener("change",mark);mark();
  search.oninput=()=>{
    const terms=search.value.toLowerCase().trim().split(/\s+/);
    rows.forEach((row,i)=>{
      const t=part.tools[i];
      const category=CAM_CUTTERS[t.cutter_type];
      const desc=[row.textContent,t.cutter_type,category?.en,category?.title,"T"+t.slot,t.insert_grade,t.collet,t.presets?.map(p=>p.material_id)].join(" ").toLowerCase();
      row.hidden=!terms.every(term=>desc.includes(term));
    });
  };
}
