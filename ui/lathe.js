function isLathe(model) { return ["xz","xzc","xyzc"].includes(model); }

function chuckStockForm(host,part,button,pending){
  const stock=part.machine.turn_blank??CAM_SLEEVE.machine.turn_blank;
  const section=el("details",undefined,"project-stock"),form=el("form"),grid=el("div",undefined,"grid");
  section.open=true;form.append(grid);section.append(el("summary","圓棒毛坯 · mm"),form);host.append(section);
  let edited=false;
  const fields=[];
  function value(title,v,min,max,step="any"){
    const input=el("input"),label=el("label",title);
    Object.assign(input,{type:"number",value:v,min,max,step,required:true});
    label.append(input);grid.append(label);fields.push(input);
    input.oninput=()=>{edited=true;pending();};
    return input;
  }
  const od=value("外徑 Ø",2*stock.radius_mm,.02,2000),bore=value("預孔 Ø",2*stock.bore_mm,0,2000),
    length=value("總長",stock.length_mm,.01,1000),grip=value("夾持長度",stock.grip_mm??0,0,1000),
    radial=value("徑向格數",stock.radial_bins,2,256,1),axial=value("軸向格數",stock.axial_bins,2,256,1);
  const resolution=el("p",undefined,"editor-hint");section.append(resolution);
  const update=()=>{
    resolution.textContent=fields.every(f=>f.checkValidity())?
      "XY "+(+od.value/(2*radial.value)).toFixed(3)+" mm · Z "+(+length.value/axial.value).toFixed(3)+" mm":"";
  };
  grid.oninput=update;update();
  function snapshot(){
    section.open=true;
    if(!form.reportValidity())throw Error("請填寫有效的圓棒尺寸和格數。");
    if(+bore.value>=+od.value||+grip.value>=+length.value)throw Error("預孔須小於外徑，夾持長度須小於總長。");
    if(4*radial.value**2*axial.value>1500000)throw Error("圓棒格數超過 150 萬，請降低徑向或軸向格數。");
    const draft={...part,machine:structuredClone(part.machine)};
    draft.machine.turn_blank={...stock,radius_mm:od.value/2,bore_mm:bore.value/2,length_mm:+length.value,
      grip_mm:+grip.value,radial_bins:+radial.value,axial_bins:+axial.value};
    virtualLatheBodies(draft);
    return draft;
  }
  form.applyStockEdits=()=>{
    if(!edited)return;
    const draft=snapshot();
    if(!CAM_VALIDATE_MACHINE(draft.machine))throw Error(uiText("機台參數格式錯誤 ")+CAM_VALIDATE_MACHINE.errors[0].instancePath);
    part.machine=draft.machine;
    edited=false;partTicket++;scheduleRecovery();
  };
  const apply=button(section,"套用圓棒毛坯",async()=>{
    const draft=snapshot(),ticket=partTicket;
    await validateWorkpiece(draft);
    if(ticket===partTicket&&section.isConnected)openPart(draft,partSelected,"setup");
  },true);
  form.onsubmit=event=>{event.preventDefault();apply.click();};
}

function chuckModel(part){
  const b=part.machine.turn_blank;
  if(!b)return null;
  const setup=part.setups[0],r=b.radius_mm,h=-b.length_mm,bore=b.bore_mm;
  const profile=bore?[[h,r],[0,r],[0,bore],[h,bore],[h,r]]:[[h,r],[0,r]];
  const blank=twinRevolve("stock",setup.model_origin_mm,setup.model_axes,profile,[167,182,185],96,!bore);
  return {kind:"exact_stock",chuck:true,source:uiText("圓棒毛坯 · mm")+" · Ø"+2*r+" × "+b.length_mm,faces:[blank],edges:[]};
}

// Both the profile editor and the mill-turn assistant use radii internally.
// The suggestions leave material at the bore and room in front of the jaws.
function suggestedTurn(blank,inner=false){
  const {radius_mm:r,bore_mm:b,length_mm:length,grip_mm:grip=0}=blank;
  const free=length-grip, wall=r-b;
  const round=v=>+v.toFixed(3);
  return {radius:round(inner?b+.2*wall:r-.2*wall),reach:round(free*.6),
    down:round(Math.max(.001,Math.min(2,wall*.1)))};
}
function turningOperationId(draft,original){
  const used=new Set([...draft.operations,...partToolpathDrafts(original)].map(op=>op.id));
  let n=draft.operations.length+1;
  while(used.has("OP"+n))n++;
  return "OP"+n;
}
async function turningReplay(draft,signal){
  try{
    return await nativeCall("replay-nc",{project:draft,fine_preview:true},undefined,signal);
  }catch(error){
    // The post can refuse to emit NC before replay begins. Retrieve the
    // planned path only to locate the fault, never as a substitute for NC.
    if(!/machine enclosure collision/.test(error.message)||signal?.aborted)throw error;
    let report;
    try{report=await nativeCall("inspect-summary",{project:draft,include_report:true},undefined,signal);}
    catch(e){throw signal?.aborted?e:error;}
    if(!report.simulation?.issues?.length)throw error;
    throw Error(turningIssue(report,draft));
  }
}
function turningIssue(report,draft){
  const {issues}=report.simulation;
  const first=issues.reduce((a,b)=>b.sample<a.sample?b:a);
  return inspectionSummary(issues,report.inspection_summary?.events)+" · "+inspectionLocation(first,report.plan,draft);
}
// The two indexed drills plunge in a single entry move. They never use the
// ordinary cutting feed. Show the commanded mm/min before G93 conversion.
function turningRatesText(part,tool,job,automatic,verified=false){
  const {machine}=part,hole=["live_axial","live_radial"].includes(job.method);
  const limit=Math.min(machine.linear_rate,machine.max_cutting_feed_mm_min??Infinity);
  const entry=Math.min(job.entry_feed_mm_min,limit),feed=Math.min(job.feed_mm_min,limit);
  const rpm=job.spindle_rpm,dia=hole?tool?.diameter_mm:2*machine.turn_blank.radius_mm;
  const summary=el("div",undefined,"turning-rate-summary");
  const show=(v,precision=6)=>Number(v.toFixed(precision));
  const line=(text,style)=>summary.append(uiVerbatim(el("div",text,style)));
  const source=automatic?part.material_id:uiText("手動設定");
  const vc=dia?" · Vc "+show(Math.PI*dia*rpm/1000,2)+" m/min @ Ø"+show(dia):"";
  line(source+" · "+rpm+" rpm"+vc);
  line((hole?uiText("鑽孔"):uiText("入刀"))+" "+show(entry)+(hole?"":" · "+uiText("切削")+" "+show(feed))+
    " mm/min · fn "+show((hole?entry:feed)/rpm,8)+" mm/rev");
  if(verified)line(uiText("淨空 {safe} mm · 退刀上限 {rate} mm/min",{safe:job.parameters.safe,rate:machine.linear_rate}));
  if(entry<job.entry_feed_mm_min||(!hole&&feed<job.feed_mm_min))
    line(uiText("進給已受機台上限 {n} mm/min 限制。",{n:limit}),"turning-rate-limit");
  return summary;
}

// Keep editable values separate from material suggestions. Merely opening an
// automatic operation or switching sources must not overwrite manual values.
function turningRatesPanel(host,part,method,toolId,stockRadius,{compound=false,down}={}){
  const hole=["live_axial","live_radial"].includes(method()),grid=el("div",undefined,"turning-rates");
  grid.classList.add(compound?"grid":"lathe-fields");
  host.append(grid);
  const mode=el("select"),output=el("div",undefined,"turning-effective");
  const controls={};
  if(part.material_id){
    const label=el("label","切削條件來源");
    mode.setAttribute("aria-label","切削條件來源");
    choices(mode,{auto:"依材料與實際刀具推算",manual:"手動設定"},"auto");
    label.append(mode);grid.append(label);
    controls.rateMode=mode;
  }
  function field(title,def){
    const label=el("label",title),input=el("input");
    Object.assign(input,{type:"number",min:def.minimum,max:def.maximum,step:def.type==="integer"?1:"any",required:true});
    label.append(input);grid.append(label);
    return input;
  }
  const safe=compound?field("淨空距離 mm",CAM_METHODS.fields.safe):null;
  const {common}=CAM_METHODS;
  const rpm=controls.rpm=field(hole?"動力刀轉速 rpm":"主軸 rpm",common.spindle_rpm);
  rpm.max=Math.min(+rpm.max,part.machine.max_spindle_rpm??Infinity);
  const entry=controls.entry=field(hole?"鑽孔進給 mm/min":"入刀進給 mm/min",common.entry_feed_mm_min);
  const feed=hole?null:(controls.feed=field("進給 mm/min",common.feed_mm_min));
  const inputs=[rpm,entry,...(feed?[feed]:[])];
  grid.append(output);
  let version=0,request;
  const automatic=()=>part.material_id&&mode.value==="auto";
  function load(job,manual=false){
    mode.value=manual?"manual":"auto";
    rpm.value=job.spindle_rpm;
    entry.value=job.entry_feed_mm_min;
    if(feed)feed.value=job.feed_mm_min;
    if(safe&&job.parameters?.safe!==undefined)safe.value=job.parameters.safe;
  }
  function assign(op){
    if(safe)op.job.parameters.safe=safe.valueAsNumber;
    if(automatic()){
      delete op.manual_cutting;
      // Never save unfinished hidden inputs into an otherwise valid job.
      if(!inputs.every(f=>f.valueAsNumber>=+f.min&&f.valueAsNumber<=+f.max)||!Number.isInteger(rpm.valueAsNumber))return;
    }else if(part.material_id)op.manual_cutting=true;
    op.job.spindle_rpm=rpm.valueAsNumber;
    op.job.entry_feed_mm_min=entry.valueAsNumber;
    if(feed)op.job.feed_mm_min=feed.valueAsNumber;
  }
  async function refresh(enabled=!grid.hidden){
    const ticket=++version,auto=automatic();
    request?.abort();request=null;
    grid.hidden=!enabled;
    for(const field of grid.querySelectorAll("input,select"))field.disabled=!enabled;
    for(const input of inputs){
      input.disabled=!enabled||!!auto;
      input.parentElement.hidden=!!auto;
    }
    output.replaceChildren();
    const tool=part.tools.find(t=>t.id===toolId()),radius=stockRadius();
    if(enabled&&!auto&&rpm.valueAsNumber>part.machine.max_spindle_rpm)
      output.append(el("div",uiText("轉速超過機台上限 {n} rpm。",{n:part.machine.max_spindle_rpm}),"error"));
    if(!enabled||!tool||!(radius>0)||inputs.some(f=>!f.validity.valid&&!f.disabled))return;
    const sample={...part,machine:{...part.machine,turn_blank:{...part.machine.turn_blank,radius_mm:radius}}};
    const job=newMethod(method());
    if("stock_r" in job.parameters)job.parameters.stock_r=radius;
    const op={id:"sample",setup:part.setups[0].id,tool:tool.id,job};
    function offerPreset(){
      if(!toolPresetFor(tool,sample.material_id))return;
      let changes;
      try {changes=toolPresetPlan(sample,op,tool);}
      catch(error){output.append(el("p",error.message,"error"));return;}
      if(!changes)return;
      const {rates,fields}=changes;
      const preview=el("section",undefined,"preset-preview");
      preview.append(el("strong",uiText("T{slot} · 材料配方",{slot:tool.slot})+" · "+sample.material_id));
      const info=el("p");
      info.append(el("span",rates.spindle_rpm+" rpm"));
      if(rates.feed_mm_min)info.append(el("span",uiText("切削 {f} mm/min",{f:+rates.feed_mm_min.toFixed(7)})));
      if(rates.entry_feed_mm_min)info.append(el("span",uiText("切入 {f} mm/min",{f:+rates.entry_feed_mm_min.toFixed(7)})));
      if(down&&fields.down)info.append(el("span","ap "+fields.down+" mm"));
      preview.append(info);
      projectButton(preview,"帶入材料配方",()=>{
        if(ticket!==version||!grid.isConnected)return;
        // Freeze the effective rates, preserving the operator's clearance,
        // position and any feed without an override in this recipe.
        load({feed_mm_min:job.feed_mm_min,entry_feed_mm_min:job.entry_feed_mm_min,...rates},true);
        if(down&&fields.down)down.value=fields.down;
        mode.dispatchEvent(new Event("input",{bubbles:true}));
        rpm.focus();
      });
      output.append(preview);
    }
    if(!auto){
      assign(op);
      output.append(turningRatesText(sample,tool,job,false));
      offerPreset();
      return;
    }
    sample.operations=[op];
    request=new AbortController();
    output.textContent=uiText("計算中");
    try{
      const rows=await nativeCall("cutting-data",sample,undefined,request.signal);
      if(ticket!==version||!grid.isConnected)return;
      const rates=rows.operations[0].rates;
      Object.assign(job,rates);
      output.replaceChildren(turningRatesText(sample,tool,job,true));
      projectButton(output,"帶入材料值並微調",()=>{
        load(rates,true);
        mode.dispatchEvent(new Event("input",{bubbles:true}));
        rpm.focus();
      });
      offerPreset();
    }catch(error){if(ticket===version)output.textContent=error.message;}
  }
  grid.oninput=e=>{if(e.target!==safe)refresh();};
  return {controls,load,assign,refresh,cancel:()=>request?.abort()};
}
function turningReview(host,draft,result,operations){
  const {simulation,plan,chuck_replay:stock}=result;
  const {issues,coverage}=simulation;
  host.replaceChildren();
  if(issues.length)throw Error(turningIssue(result,draft));
  if(!stock)throw Error(result.chuck_replay_error||uiText("無法計算圓棒去料。"));
  const volumes=new Map();
  for(const pass of stock.passes)volumes.set(pass.operation,(volumes.get(pass.operation)??0)+pass.removed_mm3);
  const list=el("ol");
  for(const op of operations){
    const row=el("li"),amount=volumes.get(op.id)??0;
    const report=plan.operations.find(record=>record.id===op.id);
    if(!report?.job)throw Error(uiText("檢查資料不完整"));
    row.append(uiVerbatim(el("strong",op.id+" · "+uiText(treeMethodSpec(op.job.method).label))),
      uiVerbatim(el("span",(report.tool??op.tool)+" · "+amount.toFixed(2)+" mm³")));
    const tool=draft.tools.find(t=>t.id===op.tool);
    row.append(turningRatesText(draft,tool,report.job,report.cutting_data?.automatic,true));
    if(!amount)row.append(el("small","取樣未見去料，請核對前序、深度與毛坯精度。","sim-unchecked"));
    list.append(row);
  }
  host.append(el("strong","回讀試算 · 各工序去料量"),list);
  if(coverage.operations?.some(o=>!o.workpiece_envelopes?.length))
    host.append(el("p","部分工序未檢查刀具組件與工件干涉，請在輸出前核對。","editor-hint"));
}

function equivalentHolePhase(previous,next){
  if(!next.count)return true;
  const step=360/next.count,delta=(previous.start_c_deg??0)-(next.start_c_deg??0);
  return Math.abs(delta-Math.round(delta/step)*step)<1e-8;
}
// Preview in the first chuck setup. A failed calculation, edited field or
// cancelled dialog must never append half a job.
function compoundBatch(host,part){
  const blank=part.machine.turn_blank, r=blank.radius_mm, free=blank.length_mm-(blank.grip_mm??0);
  const ticket=partTicket,dialog=el("dialog",undefined,"compound-batch"),form=el("form");
  dialog.setAttribute("aria-label","自動車銑");
  host.append(dialog);dialog.append(form);
  form.append(el("h2","自動車銑"),el("p","依第一組裝夾追加工序。端面與徑向孔可分別設定首孔 C 角度，沿正向等分。","editor-hint"));
  const controls=el("section",undefined,"turning-inputs"),results=el("section",undefined,"turning-results");
  form.append(controls,results);
  const rows=[],first=part.setups[0].id;
  const prior=part.operations.filter(op=>op.setup===first);
  const suggestion=suggestedTurn(blank);
  const intro=el("div",undefined,"turning-stock");
  intro.append(uiVerbatim(el("strong",first+" · G"+part.setups[0].wcs+" · Ø"+2*r+" × "+blank.length_mm+" mm")),
    el("span",uiText("預孔 Ø{bore} · 伸出 {free} mm",{bore:2*blank.bore_mm,free:+free.toFixed(3)})));
  controls.append(intro);
  if(prior.length)controls.append(el("p","已加工的工法預設略過。若要修正已有工序，請從特徵樹開啟。","editor-hint"));
  if(hasToolpathEdits(part))controls.append(el("p","儲存與模擬僅含已套用工序。","editor-hint"));
  const mm=v=>+v.toFixed(3);
  function operation(key,fields,fit){
    const group=el("fieldset"),legend=el("legend"),label=el("label"),enabled=el("input"),grid=el("div",undefined,"grid");
    enabled.type="checkbox";label.append(enabled,el("span",treeMethodSpec(key).label));legend.append(label);
    group.append(legend,grid);controls.append(group);
    const tools=methodToolsFor(part,key),tool=el("select"),tag=el("label",treeToolRoles[treeMethodSpec(key).tool_role]);
    const recommended=tools.find(t=>!fit||fit(t));
    choices(tool,Object.fromEntries(tools.map(t=>[t.id,t.id+" · Ø"+t.diameter_mm+" · "+uiText("刃長 {n} mm",{n:t.flute_mm})])),(recommended??tools[0])?.id);
    tag.append(tool);grid.append(tag);
    const inputs=fields.map(([title,v,step])=>{
      const l=el("label",title),input=el("input");
      Object.assign(input,{type:"number",min:step??.001,step:step??"any",value:mm(v),required:true});
      l.append(input);grid.append(l);return input;
    });
    if(key!=="turn_od"){
      inputs[0].max=CAM_METHODS.fields.count.maximum;
      const angle=CAM_METHODS.fields.start_c_deg;
      inputs[3].min=angle.minimum;inputs[3].max=angle.maximum;
    }
    const existing=prior.filter(op=>op.job.method===key).map(op=>op.id);
    enabled.checked=!!recommended&&!existing.length;enabled.disabled=!tools.length;
    if(!tools.length)group.append(el("p","刀塔缺少相容刀具。","editor-hint"));
    else if(existing.length)group.append(uiVerbatim(el("p",uiText("已有工序 {ids}",{ids:existing.join(", ")}),"editor-hint")));
    else if(!recommended)group.append(el("p","現有刀具不適合建議尺寸，請選刀並調整孔位。","editor-hint"));
    const rates=turningRatesPanel(group,part,()=>key,()=>tool.value,()=>r,{compound:true,down:key==="turn_od"?inputs[2]:null});
    rates.load(newMethod(key));
    const toggle=()=>{
      grid.hidden=!enabled.checked;
      for(const f of [tool,...inputs])f.disabled=!enabled.checked;
      rates.refresh(enabled.checked);
    };
    tool.oninput=()=>rates.refresh();
    enabled.onchange=toggle;toggle();
    rows.push({key,enabled,tool,inputs,rates,values:()=>inputs.map(n=>n.valueAsNumber)});
  }
  operation("turn_od",[["成品外徑 Ø",2*suggestion.radius],["車削長度 mm",suggestion.reach],["每刀切深",suggestion.down]]);
  // Use the finished wall for the bolt circle, not the full stock diameter.
  const turned=prior.filter(op=>op.job.method==="turn_od").map(op=>op.job.parameters.profile);
  function limits(){
    const [diameter,reach]=rows[0].values();
    const end=rows[0].enabled.checked?reach:0,outer=rows[0].enabled.checked?diameter/2:r;
    const radiusAt=d=>{
      let radius=d<end?outer:r;
      for(const profile of turned){
        if(d>profile.at(-1)[0])continue;
        for(let i=1;i<profile.length;i++){
          const [a,x]=profile[i-1],[b,y]=profile[i];
          if(d<=b){radius=Math.min(radius,x+(y-x)*(d-a)/(b-a));break;}
        }
      }
      return radius;
    };
    const bore=Math.max(blank.bore_mm,...prior.filter(op=>op.job.method==="turn_id").map(op=>op.job.parameters.profile[0][1]));
    const face=radiusAt(0),station=mm(Math.min(free*.35,(end||free)*.6));
    return {bore,face,end,station,radiusAt};
  }
  function holeSuggestion({bore,face,station,radiusAt}){
    const wall=face-bore;
    return {bolt:mm(2*(bore+.55*wall)),axialDepth:mm(Math.min(4,free*.25)),
      station,radialDepth:mm(Math.max(.001,Math.min(4,(radiusAt(station)-bore)*.4)))};
  }
  const shape=limits(),holes=holeSuggestion(shape);
  operation("live_axial",[["端面孔數",4,1],["節圓直徑 Ø",holes.bolt],["軸向孔深 mm",holes.axialDepth],["端面首孔 C (°)",0]],
    t=>t.diameter_mm<Math.min(2*shape.face-holes.bolt,holes.bolt-2*shape.bore,holes.bolt*Math.SQRT1_2)&&t.flute_mm>=.001);
  operation("live_radial",[["徑向孔數",4,1],["距端面 mm",holes.station],["徑向孔深 mm",holes.radialDepth],["徑向首孔 C (°)",0]],
    t=>t.diameter_mm/2<Math.min(holes.station,(shape.end||free)-holes.station,(shape.radiusAt(holes.station)-holes.radialDepth)*Math.SQRT1_2)&&t.flute_mm>=.001);
  function suggestHoles(){
    const {bolt,axialDepth,station,radialDepth}=holeSuggestion(limits());
    for(const [row,position,depth] of [[rows[1],bolt,axialDepth],[rows[2],station,radialDepth]]){
      const tool=part.tools.find(t=>t.id===row.tool.value);
      if(!tool)continue;
      row.inputs[1].value=position;
      row.inputs[2].value=Math.min(tool.flute_mm,depth);
    }
  }
  suggestHoles();
  const help=el("div",undefined,"turning-suggest");
  help.append(el("small","孔位依成品外徑、預孔及伸出長度估算，深度受刃長限制。"));
  projectButton(help,"重算建議孔位與孔深",()=>{suggestHoles();invalidate();});
  controls.append(help);
  const status=el("p"),actions=el("div",undefined,"row"),preview=el("button","計算並驗證","primary");
  status.setAttribute("role","status");
  const scope=el("section",undefined,"compound-scope"),summary=el("div"),heading=el("div",undefined,"row");
  heading.append(el("strong","碰撞檢查範圍"));
  scope.append(heading,summary);
  const review=el("section",undefined,"turning-review");
  const drawHoles=compoundHoleLayout(results,blank,rows.slice(1).map(row=>({
    key:row.key,enabled:row.enabled,count:row.inputs[0],bolt:row.inputs[1],diameter:true,phase:row.inputs[3],
    toolDiameter:()=>part.tools.find(t=>t.id===row.tool.value)?.diameter_mm??0
  })),()=>limits().face);
  results.append(scope,status,review);form.append(actions);actions.append(preview);
  let prepared=null,version=0,machine=part.machine,controller;
  function apply(editIndex){
    if(!prepared||ticket!==partTicket||!dialog.open)return;
    dialog.close();treeSelection=null;cadTwinMode=editIndex===undefined;
    openPart(prepared,editIndex??part.operations.length,"cad",cadTwinMode?null:{kind:"op",index:editIndex});
  }
  const accept=projectButton(actions,"加入並模擬",()=>apply());
  accept.disabled=true;
  projectButton(actions,"取消",()=>dialog.close());
  function showScope(coverage,project){
    summary.replaceChildren();
    if(coverage){
      const pairs=coverage.pairs??[],list=el("details");
      list.append(el("summary",uiText("已檢查配對：")+(pairs.length||uiText("未配置"))));
      if(pairs.length)list.append(uiVerbatim(el("p",pairs.map(p=>p.join(" / ")).join("、"))));
      summary.append(list);
    }
    const tools=coverage?project.operations.map(o=>part.tools.find(t=>t.id===o.tool)):
      rows.filter(row=>row.enabled.checked).map(row=>part.tools.find(t=>t.id===row.tool.value));
    const heads=new Set(tools.map(t=>toolHeadKey(machine,t)));
    heads.add("headstock");
    for(const key of heads){
      const spec=machine[key],title=uiText(spindleTitles[key]);
      if(!spindleEnabled(spec))summary.append(el("p",title+" · "+uiText(spec?"已停用，未檢查":"未設定，未檢查"),"sim-unchecked"));
      else summary.append(el("p",title+" · "+uiText("安全間距")+" "+(spec.clearance_mm??0)+" mm"));
    }
    if(coverage&&!coverage.spindle&&[...heads].some(key=>spindleEnabled(machine[key])))
      summary.append(el("p","目前引擎未檢查主軸頭，請更新引擎。","error"));
  }
  const invalidate=()=>{
    version++;controller?.abort();prepared=null;accept.disabled=true;
    status.textContent="";review.replaceChildren();showScope();drawHoles();
    form.querySelectorAll('[aria-invalid="true"]').forEach(input=>input.removeAttribute("aria-invalid"));
  };
  form.oninput=e=>{if(controls.contains(e.target))invalidate();};
  dialog.addEventListener("close",()=>{controller?.abort();for(const row of rows)row.rates.cancel();});
  // Edit a private copy. Cancelling the batch must not change the machine or add operations.
  projectButton(heading,"主軸頭形狀",()=>spindleEditor(machine,updated=>{
    if(!CAM_VALIDATE_MACHINE(updated))throw Error(uiText("機台參數格式錯誤 ")+CAM_VALIDATE_MACHINE.errors[0].instancePath);
    machine=updated;invalidate();
    status.className="";status.textContent=uiText("主軸頭設定已變更，請重新計算並驗證。");
  },false,part.tools[0],part.tools));
  showScope();
  form.onsubmit=async event=>{
    event.preventDefault();
    invalidate();
    const revision=version,draft=structuredClone({...part,machine});
    controller=new AbortController();preview.disabled=true;
    status.textContent=uiText("檢查機台與治具干涉");status.className="";
    try{
      const {face,bore,end,radiusAt}=limits();
      for(const row of rows){
        if(!row.enabled.checked)continue;
        const [a,b,c,phase]=row.values(),job=newMethod(row.key),p=job.parameters;
        const tool=draft.tools.find(t=>t.id===row.tool.value);
        const check=(ok,index,message)=>{
          if(ok)return;
          const input=row.inputs[index];
          input.setAttribute("aria-invalid","true");input.focus();
          throw Error(uiText(treeMethodSpec(row.key).label)+" · "+uiText("請檢查尺寸、刀徑、刃長與夾持範圍。")+" "+message);
        };
        if(row.key==="turn_od"){
          check(a/2>bore && a/2<r,0,uiText("成品外徑須大於 {min} 且小於 {max} mm。",{min:2*bore,max:2*r}));
          check(b<free,1,uiText("車削長度須小於伸出長度 {n} mm。",{n:mm(free)}));
          Object.assign(p,{stock_r:r,profile:[[0,a/2],[b,a/2]],down:c});
        }else{
          const half=tool.diameter_mm/2;
          const [minC,maxC]=machine.limits[4];
          check(phase>=minC && phase+360*(a-1)/a<=maxC,3,uiText("孔位超出 C 軸行程，請調整首孔角度。"));
          if(phase!==0)p.start_c_deg=phase;
          check(c<=tool.flute_mm,2,uiText("孔深不得超過刃長 {n} mm。",{n:tool.flute_mm}));
          if(row.key==="live_axial"){
            check(b/2+half<face && b/2-half>bore,1,uiText("孔緣須位於 Ø{min} 與 Ø{max} 之間。",{min:2*bore,max:2*face}));
            check(c<free,2,uiText("孔深須小於伸出長度 {n} mm。",{n:mm(free)}));
            check(a===1||b*Math.sin(Math.PI/a)>2*half,0,uiText("鄰孔會重疊，請減少孔數。"));
            Object.assign(p,{count:a,bolt:b/2,depth:c});
          }else{
            check(b>half && b+half<free && (!end||Math.abs(b-end)>half)&&turned.every(profile=>Math.abs(b-profile.at(-1)[0])>half),
              1,uiText("孔緣需避開端面、台階和夾爪。"));
            const outer=radiusAt(b);
            check(c<outer-bore,2,uiText("孔深須小於目前壁厚 {n} mm。",{n:mm(outer-bore)}));
            check(a===1||(outer-c)*Math.sin(Math.PI/a)>half,0,uiText("鄰孔會重疊，請減少孔數。"));
            Object.assign(p,{count:a,station:b,depth:c,radius:outer});
          }
        }
        job.post=projectPost(part);
        const next={id:turningOperationId(draft,part),tool:tool.id,setup:first,job};
        row.rates.assign(next);
        const duplicate=prior.find(op=>op.job.method===job.method && op.tool===tool.id &&
          equivalentHolePhase(op.job.parameters,p) &&
          Object.keys(p).every(key=>key==="start_c_deg" || JSON.stringify(op.job.parameters[key])===JSON.stringify(p[key])));
        if(duplicate)throw Error(uiText("與 {id} 使用相同刀具和參數，請取消勾選或編輯原工序。",{id:duplicate.id}));
        draft.operations.push(next);
      }
      if(draft.operations.length===part.operations.length)throw Error(uiText("請至少選取一道工序。"));
      const result=await turningReplay(draft,controller.signal);
      if(!dialog.open||version!==revision||ticket!==partTicket)return;
      showScope(result.simulation.coverage,draft);
      const added=draft.operations.slice(part.operations.length);
      turningReview(review,draft,result,added);
      const editor=el("div",undefined,"row"),target=el("select");
      target.setAttribute("aria-label","加入後編輯工序");
      choices(target,Object.fromEntries(added.map(op=>[op.id,op.id+" · "+uiText(treeMethodSpec(op.job.method).label)])),added[0].id);
      editor.append(target);review.append(editor);
      projectButton(editor,"加入全部並編輯",()=>apply(draft.operations.findIndex(op=>op.id===target.value)));
      prepared=draft;accept.disabled=false;
      status.textContent=uiText("已回讀 NC，將新增 {count} 道工序。",{count:draft.operations.length-part.operations.length});
      if(matchMedia("(max-width:960px)").matches)results.scrollIntoView({block:"start"});
    }catch(e){if(version===revision){status.className="error";status.textContent=e.message;}}
    finally{preview.disabled=false;controller=null;}
  };
  dialog.onclose=()=>dialog.remove();dialog.showModal();
}

function millTurnWorkspace(stage,inspector,cad){
  const part=partDraft,model=cad??chuckModel(part),blank=part.machine.turn_blank;
  inspector.classList.add("compound-panel");
  compoundHeader(inspector,part);
  const controls=el("div",undefined,"compound-tools");
  inspector.append(controls);
  if(blank)projectButton(controls,"自動車銑",()=>compoundBatch(stage,part)).className="primary";
  projectButton(controls,"圓棒與裝夾",()=>switchProjectStage("setup"));
  projectButton(controls,"刀塔與刀具",()=>switchProjectStage("tools"));
  if(blank)dualChannelButton(controls,part);
  projectButton(controls,"車削輪廓",()=>{profileProject=part;render();});
  if(part.operations.length)projectButton(controls,"檢視車銑程式",()=>compoundProgram(stage,part));
  const methods=treeMethodChoices(part);
  for(const role of ["turn","live_axial","live_radial"]){
    const group=el("div",undefined,"compound-tools");
    inspector.append(el("h3",treeToolRoles[role]),group);
    for(const [key,spec] of methods){
      if(spec.tool_role!==role)continue;
      const b=projectButton(group,spec.label,()=>addToolpath(cad,true,key));
      b.dataset.method=key;
    }
  }
  if(part.operations.length){
    inspector.append(el("h3","工序清單"));
    for(const [i,op] of part.operations.entries()){
      const b=projectButton(inspector,op.id+" · "+uiText(treeMethodSpec(op.job.method).label)+" · "+op.tool,()=>selectTreeItem({kind:"op",index:i}));
      b.className="compound-op";
    }
  }
  if(model){
    stage.append(uiVerbatim(el("h2",model.source)));
    const camera=cadCameras.get(model)?.();
    const overlays=(part.scene_objects??[]).map(sceneFace);
    if(!cad){
      const setup=part.setups[0];
      const shapes=latheAssembly(part,setup,[[1,0,0],[0,1,0],[0,0,1]]).filter(s=>s.frame==="chuck_c");
      for(const body of part.machine.bodies)
        if(body.frame==="chuck_c" && /jaw/i.test(body.id) && body.convex_vertices_mm?.length===8)shapes.push(latheJawFace(body));
      const toModel=p=>setupToModel(setup,p.map((v,i)=>v-setup.origin_mm[i]));
      for(const shape of shapes)overlays.push({...shape,triangles_mm:shape.triangles_mm.map(t=>t.map(toModel))});
    }
    const read=cadPicker(stage,model,"view",[],()=>{},camera,overlays);
    cadCameras.set(model,read);
  }
}
let profileProject=null;

// Changes in the section view can include stock, setup and turret settings.
// Keep only fields that the operator actually changed, per source operation.
// Never restore computed reports or insert a draft into a saved part.
const turningProfiles=new WeakMap();
const turningActiveSource=new WeakMap();
function pendingTurningProfiles(part){return turningProfiles.get(part)??[];}
function carryTurningProfile(from,to){
  if(!isLathe(to.machine.model))return;
  const drafts=pendingTurningProfiles(from);
  if(drafts.length)turningProfiles.set(to,structuredClone(drafts));
}
function restoreTurningProfiles(part,entries){
  if(!entries?.length)return;
  if(!isLathe(part.machine.model)||!Array.isArray(entries)||entries.some(entry=>
    typeof entry?.id!=="string" || !entry.values || typeof entry.values!=="object" ||
    Object.values(entry.values).some(v=>typeof v!=="string") ||
    (entry.points && (!Array.isArray(entry.points)||entry.points.length<2||entry.points.length>512||
      entry.points.some(p=>!Array.isArray(p)||p.length!==2||p.some(v=>typeof v!=="string"))))))
    throw Error(uiText("復原草稿格式不符。"));
  turningProfiles.set(part,entries);
}
function pendingTurningLinks(host,part){
  for(const draft of pendingTurningProfiles(part)){
    const label=uiText("編輯輪廓 · {id}",{id:draft.id||uiText("新輪廓")});
    const b=projectButton(host,label,()=>{
      turningActiveSource.set(part,draft.id);
      profileProject=part;treeSelection=null;
      cadDrawerState.set(part,{key:"view",selection:null});
      switchProjectStage("cad");
    });
    b.className="turning-pending";
  }
}

// A CAD generatrix must remain on the same ray in the spindle plane.
// Preserve edge order and continuity instead of sorting arbitrary samples by Z.
function latheProfile(cad, setup, ids) {
  const edges = ids.map(id => cad.edges.find(e => e.id === id).points_mm.map(p => modelToSetup(setup,p)));
  const points = [], eps = 1e-5;
  let ray;
  for (const edge of edges) {
    if (edge.at(-1)[2] > edge[0][2]) edge.reverse();
    if (points.length && Math.hypot(...edge[0].map((v,i)=>v-points.at(-1)[i])) > eps)
      throw Error("請從端面開始，依序選取相連的母線。");
    for (const p of edge) {
      const [x,y,z] = p, radius = Math.hypot(x,y);
      ray ??= [x/radius,y/radius];
      if (radius < eps || Math.hypot(x-ray[0]*radius,y-ray[1]*radius)>eps)
        throw Error("請選取同一軸向剖面上的母線。");
      if (points.length && Math.hypot(...p.map((v,i)=>v-points.at(-1)[i])) < eps) continue;
      if (!points.length ? Math.abs(z)>eps : z>=points.at(-1)[2]-eps)
        throw Error("輪廓須從 Z0 開始，沿負 Z 方向前進。");
      points.push(p);
    }
  }
  if (points.length<2 || points.length>512) throw Error("請選取含 2 至 512 個點的輪廓。");
  return points.map(([x,y,z],i)=>[i?+(-z).toFixed(6):0,+Math.hypot(x,y).toFixed(6)]);
}

function latheWorkspace(stage, inspector, cad) {
  const part=partDraft, machine=part.machine, blank=machine.turn_blank??CAM_SLEEVE.machine.turn_blank;
  const base=part.setups[0], ticket=partTicket;
  const frame=el("div",undefined,"lathe"), heading=el("div",undefined,"row"),
    canvas=el("canvas"), info=el("output"), rows=el("div",undefined,"lathe-rows"),
    status=el("p",undefined,"error"), actions=el("div",undefined,"row");
  status.setAttribute("role","alert");
  canvas.width=960;canvas.height=428;canvas.setAttribute("aria-label","車削輪廓剖面");
  stage.append(frame);
  const method=el("select"), source=el("select");
  choices(method,{turn_od:"外徑車削",turn_id:"內孔搪削"},"turn_od");
  method.setAttribute("aria-label","輪廓工法");
  source.setAttribute("aria-label","輪廓來源");
  const profiles=part.operations.filter(o=>o.setup===base.id&&["turn_od","turn_id"].includes(o.job.method));
  const detached=pendingTurningProfiles(part).filter(d=>d.id&&!profiles.some(op=>op.id===d.id));
  choices(source,Object.fromEntries([["","新輪廓"],...profiles.map(o=>[o.id,o.id]),
    ...detached.map(d=>[d.id,d.id+" · "+uiText("原工序已變更")])]),"");
  heading.append(el("h2","車削輪廓剖面"),el("strong",machine.model.toUpperCase()),source,method);
  frame.append(heading,canvas,info,actions,status,el("p","點選剖面上的節點可定位尺寸。深度從端面起算，沿負 Z 遞增。"),rows);
  inspector.classList.add("lathe-settings");
  function section(title) {
    const g=el("div",undefined,"lathe-fields");inspector.append(el("h2",title),g);return g;
  }
  function field(host,title,value,min=0) {
    const label=el("label",title),input=el("input");
    input.type="number";input.step="any";input.min=min;input.value=value;input.required=true;
    input.oninput=draw;label.append(input);host.append(label);return input;
  }
  const stock=section("圓棒毛坯 · mm"), od=field(stock,"外徑 Ø",2*blank.radius_mm,0.02),
    bore=field(stock,"預孔 Ø",2*blank.bore_mm), length=field(stock,"總長",blank.length_mm,0.01),
    grip=field(stock,"夾持長度",blank.grip_mm??(part.operations.length?0:Math.min(8,blank.length_mm/5)));
  const fixture=section("裝夾與端面"), wcs=field(fixture,"工件座標 G",base.wcs,54),
    face=field(fixture,"端面 Z",base.origin_mm[2],-10000);
  wcs.max=59;wcs.step=1;
  const origin=cad?base.model_origin_mm.map((v,i)=>field(fixture,"CAD "+"XYZ"[i],v,-10000)):[];
  const setup=()=>{
    const s=structuredClone(base);s.wcs=wcs.valueAsNumber;s.origin_mm[2]=face.valueAsNumber;
    if(origin.length)s.model_origin_mm=origin.map(f=>f.valueAsNumber);
    return s;
  };
  const controller=el("select"), postLabel=el("label","虛擬後處理");
  choices(controller,lathePosts(),projectPost(part));
  postLabel.append(controller);fixture.append(postLabel);
  const turret=section("刀塔與切削"), tool=el("select"), label=el("label","車刀");
  const inserts=part.tools.filter(t=>t.role==="turn");
  choices(tool,Object.fromEntries(inserts.map(t=>[t.id,t.id])),inserts[0]?.id);
  label.append(tool);turret.append(label);
  const slot=field(turret,"刀塔工位",inserts[0]?.slot??1,1);slot.step=1;
  const orientation=orientationFields(turret);
  tool.onchange=()=>{
    const selected=inserts.find(t=>t.id===tool.value);
    slot.value=selected?.slot??1;
    orientation.show(selected);
  };
  tool.onchange();
  const example=CAM_SLEEVE.operations[0].job;
  const down=field(turret,"每刀切深",example.parameters.down,0.001),safe=field(turret,"退刀距離",example.parameters.safe,CAM_METHODS.fields.safe.minimum);
  const rates=turningRatesPanel(inspector,part,()=>method.value,()=>tool.value,()=>od.valueAsNumber/2,{down});
  for(const input of [tool,method,od])input.addEventListener("input",()=>rates.refresh());
  const review=el("section",undefined,"turning-review");
  status.after(review);
  let points=structuredClone(example.parameters.profile),selected=0,screen=[],prepared=null;
  const controls={method,od,bore,length,grip,wcs,face,controller,tool,slot,down,safe,...rates.controls,
    ...Object.fromEntries(origin.map((input,i)=>["axis"+i,input])),
    ...Object.fromEntries([...turret.querySelectorAll("select[name]")].map(input=>[input.name,input]))};
  const initial=readControls();
  let baseline,originalPoints;
  function readControls(){return Object.fromEntries(Object.entries(controls).map(([k,input])=>[k,input.value]));}
  function readPoints(){return [...rows.children].map(row=>[...row.querySelectorAll("input")].map(input=>input.value));}
  function saveChanges(){
    prepared=null;review.replaceChildren();status.textContent="";
    const id=source.value,values=readControls(),raw=readPoints();
    for(const key of Object.keys(values))if(values[key]===baseline[key])delete values[key];
    const changed=JSON.stringify(raw)!==originalPoints;
    const drafts=pendingTurningProfiles(part).filter(d=>d.id!==id);
    const dirty=changed||Object.keys(values).length>0;
    if(dirty)drafts.push({id,values,points:changed?raw:undefined});
    turningProfiles.set(part,drafts);
    discard.hidden=!dirty;
    updatePendingToolpaths();
  }
  function updateSuggestion(){
    const r=od.valueAsNumber/2,b=bore.valueAsNumber/2,L=length.valueAsNumber,g=grip.valueAsNumber;
    if(!(r>b && b>=0 && L>g && g>=0)){status.textContent=uiText("預孔須小於外徑，夾持長度須小於總長。");return;}
    if(method.value==="turn_id"&&!b){status.textContent=uiText("內孔搪削需要預孔。");return;}
    const proposed=suggestedTurn({radius_mm:r,bore_mm:b,length_mm:L,grip_mm:g},method.value==="turn_id");
    const undoPoints=readPoints(),undoDepth=down.value;
    points=[[0,proposed.radius],[proposed.reach,proposed.radius]];
    down.value=proposed.down;selected=0;table();saveChanges();
    review.append(el("p",uiText("依目前壁厚取 20% 作為徑向去料，車削長度取伸出的 60%。請核對成品尺寸。")));
    projectButton(review,"撤回建議",()=>{down.value=undoDepth;loadPoints(undoPoints);saveChanges();});
  }
  function draw() {
    const ctx=canvas.getContext("2d"),r=+od.value/2,b=+bore.value/2,L=+length.value,g=+grip.value;
    const scale=Math.min(770/Math.max(L,1,...points.map(p=>p[0])),156/Math.max(r,1,...points.map(p=>p[1])));
    const right=480+Math.max(L,...points.map(p=>p[0]))*scale/2;
    const x=d=>right-d*scale,y=a=>212-a*scale;
    ctx.fillStyle="#112738";ctx.fillRect(0,0,960,428);
    function line(list,color,width=1,dash=[]) {
      ctx.beginPath();ctx.setLineDash(dash);ctx.strokeStyle=color;ctx.lineWidth=width;
      for(const p of list)ctx.lineTo(...p);ctx.stroke();ctx.setLineDash([]);
    }
    for(let i=10;i<960;i+=40)line([[i,0],[i,428]],"#1c3749");
    for(let i=12;i<428;i+=40)line([[0,i],[960,i]],"#1c3749");
    for(const sign of [1,-1]){
      ctx.fillStyle="#526d81";ctx.fillRect(x(L),y(sign*b),scale*L,-sign*scale*(r-b));
      ctx.fillStyle="#d8984d";ctx.fillRect(x(L),y(sign*r),g*scale,-sign*25);
      line([[x(L-g),y(sign*r)],[x(L-g),y(sign*b)]],"#ffc478",2,[5,4]);
      line(points.map(([d,a])=>[x(d),y(sign*a)]),sign>0?"#6ef2d4":"#41a699",4);
    }
    line([[30,212],[923,212]],"#a9c4d2",1.5,[12,6,2,6]);
    line([[right,28],[right,390]],"#bddce6",1,[5,5]);
    ctx.fillStyle="#d6e7ed";ctx.font="19px monospace";ctx.fillText("Z−",24,200);ctx.fillText("X+",right+14,40);ctx.fillText("Z0",right+14,406);
    ctx.fillText("−"+L,Math.max(10,x(L)-12),406);
    screen=points.map(([d,a],i)=>{
      const p=[x(d),y(a)];ctx.beginPath();ctx.arc(...p,i===selected?9:6,0,2*Math.PI);ctx.fillStyle=i===selected?"#ffd38e":"#86ffe4";ctx.fill();
      return p;
    });
    info.textContent=uiText("伸出 {length} mm · 夾持 {grip} mm · 毛坯 Ø{diameter}",{length:+(L-g).toFixed(4),grip:g,diameter:2*r});
  }
  function selectPoint(i){
    selected=i;
    [...rows.children].forEach((row,j)=>row.classList.toggle("active",j===i));draw();
  }
  canvas.onclick=e=>{
    const rect=canvas.getBoundingClientRect(),dist=screen.map(([x,y])=>Math.hypot(x-(e.clientX-rect.left)*960/rect.width,y-(e.clientY-rect.top)*428/rect.height));
    const i=dist.indexOf(Math.min(...dist));
    if(dist[i]<26)rows.children[i].querySelectorAll("input")[1].focus();
  };
  function table(){
    rows.replaceChildren();
    points.forEach((p,i)=>{
      const row=el("div",undefined,"lathe-point");
      row.append(el("strong",String(i+1)));
      const d=field(row,"深度",p[0]),dia=field(row,"直徑 Ø",+(2*p[1]).toFixed(6),0.000001);
      d.disabled=!i;
      for(const f of [d,dia]){
        f.onfocus=()=>selectPoint(i);
        f.oninput=()=>{points[i]=[+d.value,+dia.value/2];selectPoint(i);};
      }
      projectButton(row,"移除",()=>{points.splice(i,1);table();saveChanges();}).disabled=!i||points.length<=2;
      rows.append(row);
    });
    selectPoint(Math.min(selected,points.length-1));
  }
  function loadPoints(raw){
    points=raw.map(([depth,dia])=>[Number(depth),Number(dia)/2]);
    selected=0;table();
    [...rows.children].forEach((row,i)=>{
      row.querySelectorAll("input").forEach((input,j)=>input.value=raw[i][j]);
    });
  }
  source.onchange=()=>{
    turningActiveSource.set(part,source.value);
    prepared=null;review.replaceChildren();status.textContent="";
    const op=profiles.find(o=>o.id===source.value),j=op?.job??example;
    for(const [key,input] of Object.entries(controls))input.value=initial[key];
    const proposal=suggestedTurn(blank);
    points=op?structuredClone(j.parameters.profile):[[0,proposal.radius],[proposal.reach,proposal.radius]];
    method.value=j.method;selected=0;
    down.value=j.parameters.down;safe.value=j.parameters.safe;rates.load(j,op?.manual_cutting);
    if(op)tool.value=op.tool;
    else down.value=proposal.down;
    tool.onchange();
    apply.textContent=op?"更新輪廓工序":"加入輪廓工序";table();
    baseline=readControls();originalPoints=JSON.stringify(readPoints());
    const draft=pendingTurningProfiles(part).find(d=>d.id===source.value);
    discard.hidden=!draft;
    if(draft){
      for(const [key,input] of Object.entries(controls))if(Object.hasOwn(draft.values,key))input.value=draft.values[key];
      if(draft.points)loadPoints(draft.points);
      else draw();
    }
    rates.refresh();
    const unavailable=!!source.value&&!op;
    save.disabled=apply.disabled=check.disabled=unavailable;
    if(unavailable)status.textContent=uiText("原工序已變更，請核對並放棄舊輪廓。");
  };
  projectButton(actions,"依毛坯建議輪廓",updateSuggestion);
  projectButton(actions,"新增節點",()=>{
    if(points.length>=512)return;
    const [d,a]=points.at(-1);points.push([d+1,a]);selected=points.length-1;table();saveChanges();
    rows.lastElementChild.querySelector("input").focus();
  });
  if(cad?.edges.length)projectButton(actions,"選取模型母線",()=>{
    const dialog=el("dialog",undefined,"lathe-pick"),pick=el("div"),msg=el("p",undefined,"error");
    let ids=[];
    dialog.append(el("h2","請從端面開始，依序選取相連的母線。"),pick,msg);
    stage.append(dialog);dialog.onclose=()=>dialog.remove();dialog.showModal();
    cadPicker(pick,cad,"edges",[],v=>{ids=v;},cadCameras.get(cad)?.());
    projectButton(dialog,"套用母線",()=>{
      try{points=latheProfile(cad,setup(),ids);selected=0;table();saveChanges();dialog.close();}
      catch(e){msg.textContent=e.message;}
    });
    projectButton(dialog,"取消",()=>dialog.close());
  });
  async function prepare(add){
    status.textContent="";
    const fields=[...inspector.querySelectorAll("input"),...rows.querySelectorAll("input")];
    if(!fields.every(f=>f.reportValidity()))return;
    const draft=structuredClone(part),r=+od.value/2,b=+bore.value/2,L=+length.value,g=+grip.value;
    if(b>=r || g>=L)throw Error("預孔須小於外徑，夾持長度須小於總長。");
    draft.machine.turn_blank={...blank,radius_mm:r,bore_mm:b,length_mm:L,grip_mm:g};
    draft.setups[0]=setup();
    draft.project_post=controller.value;
    for(const op of draft.operations)op.job.post=controller.value;
    virtualLatheBodies(draft);
    const insert=draft.tools.find(t=>t.id===tool.value);
    if(insert)Object.assign(insert,{slot:+slot.value},orientation.read());
    checkToolLibrary(draft.tools);
    let index=partSelected;
    if(add){
      if(!insert)throw Error("請先在刀庫加入車刀。");
      const outer=method.value==="turn_od";
      if(!outer&&!b)throw Error("內孔搪削需要預孔。");
      if(points.some(([d,a],i)=>d>=L-g||a<b||a>r||(i&&d<=points[i-1][0])))
        throw Error("深度須遞增且小於伸出長度，直徑須介於預孔與外徑之間。");
      const op=draft.operations.find(o=>o.id===source.value);
      if(op&&toolpathDirty.has(part.operations[draft.operations.indexOf(op)]))
        throw Error(uiText("此工序另有手動編輯，請先重算或放棄該修改。"));
      const job=op?.job.method===method.value?op.job:newMethod(method.value);
      job.post=projectPost(draft);
      Object.assign(job.parameters,{profile:structuredClone(points),down:+down.value,safe:+safe.value,[outer?"stock_r":"bore_r"]:outer?r:b});
      if(op){Object.assign(op,{tool:insert.id,job});index=draft.operations.indexOf(op);}
      else{
        index=draft.operations.push({id:turningOperationId(draft,part),tool:insert.id,setup:base.id,job})-1;
      }
      rates.assign(draft.operations[index]);
    }
    if(part.operations.some((op,i)=>toolpathDirty.has(op)&&JSON.stringify(draft.operations[i])!==JSON.stringify(op)))
      throw Error(uiText("此工序另有手動編輯，請先重算或放棄該修改。"));
    frame.inert=inspector.inert=true;
    try{
      if(add){
        const result=await turningReplay(draft);
        if(ticket!==partTicket||!frame.isConnected)return;
        turningReview(review,draft,result,[draft.operations[index]]);
        const coverage=result.simulation.coverage;
        if(!coverage.pairs.length)review.append(el("p","機件碰撞配對未配置","editor-hint"));
        if(!coverage.spindle?.operations?.every(item=>item.head)||!spindleEnabled(machine.headstock))
          review.append(el("p","主軸頭或夾頭側主軸箱未完整設定，檢查範圍有限。","editor-hint"));
      }else await validateWorkpiece(draft);
    }
    finally{frame.inert=inspector.inert=false;}
    if(ticket!==partTicket||!frame.isConnected)return;
    return {draft,index};
  }
  function commit({draft,index},add,edit){
    if(ticket!==partTicket||!frame.isConnected)return;
    const remaining=pendingTurningProfiles(part).filter(d=>d.id!==source.value);
    if(!add){
      const pending=pendingTurningProfiles(part).find(d=>d.id===source.value);
      if(pending){
        const values=Object.fromEntries(Object.entries(pending.values).filter(([k])=>["method","down","safe","tool"].includes(k)||Object.hasOwn(rates.controls,k)));
        if(pending.points||Object.keys(values).length)remaining.push({...pending,values});
      }
    }
    turningProfiles.set(part,remaining);
    if(!edit){profileProject=draft;turningActiveSource.set(draft,add?draft.operations[index].id:source.value);}
    openPart(draft,index,"cad",edit?{kind:"op",index}:null);
    note(add?"輪廓工序已通過規劃。":"已更新車床設定。");
  }
  const run=async (add,previewOnly=false)=>{
    save.disabled=apply.disabled=check.disabled=true;
    try{
      const result=add&&prepared?prepared:await prepare(add);
      if(!result)return;
      if(previewOnly){
        if(!prepared)projectButton(review,"套用並微調",()=>commit(result,true,true));
        prepared=result;
        review.scrollIntoView({block:"nearest"});
      }else commit(result,add,false);
    }catch(e){status.textContent=e.message;}
    finally{save.disabled=apply.disabled=check.disabled=false;}
  };
  const discard=projectButton(actions,"放棄輪廓修改",()=>{
    turningProfiles.set(part,pendingTurningProfiles(part).filter(d=>d.id!==source.value));
    if(source.value&&!profiles.some(o=>o.id===source.value))source.value="";
    source.onchange();updatePendingToolpaths();
  });
  const check=projectButton(actions,"試算輪廓",()=>run(true,true));
  const save=projectButton(actions,"套用裝夾與刀位",()=>run(false)),apply=projectButton(actions,"加入輪廓工序",()=>run(true));
  apply.classList.add("primary");
  frame.addEventListener("input",event=>{if(event.target!==source)saveChanges();});
  inspector.addEventListener("input",saveChanges);
  tool.addEventListener("change",saveChanges);
  inspector.append(el("p","新輪廓依毛坯比例預填。先試算去料，再套用或進入工法編輯。","editor-hint"));
  inspector.append(el("p","僅供虛擬驗證。JCAM_WAIT 代表待整合的 PLC 訊號，請勿直接上機。"));
  const active=part.operations[partSelected];
  source.value=turningActiveSource.get(part)??(profiles.includes(active)?active.id:"");
  source.onchange();
}

function lathePosts(){
  return Object.fromEntries(Object.entries(posts).filter(([k])=>["linuxcnc","fanuc","mitsubishi","siemens"].includes(k)));
}

// Only update our generated bodies. Imported collision models keep their own geometry.
function latheJaws(part) {
  const {radius_mm:r,length_mm:L,grip_mm:g}=part.machine.turn_blank;
  const [x,y,z]=part.setups[0].origin_mm;
  return [0,1,2].map(k=>{
    const angle=2*Math.PI*k/3,c=Math.cos(angle),s=Math.sin(angle),v=[];
    for(const a of [r,r+Math.max(7,r*.8)])for(const b of [-r*.28,r*.28])for(const d of [-L,-L+g])
      v.push([x+a*c-b*s,y+a*s+b*c,z+d]);
    const bounds=fn=>[0,1,2].map(i=>fn(...v.map(p=>p[i])));
    return {id:"jcamJaw"+(k+1),frame:"chuck_c",min_mm:bounds(Math.min),max_mm:bounds(Math.max),convex_vertices_mm:v};
  });
}
function virtualLatheBodies(part,create=false){
  const m=part.machine, generated=["jcamJaw1","jcamJaw2","jcamJaw3","jcamTurret"];
  if(!create&&!m.bodies.some(b=>b.id==="jcamTurret"))return;
  if(create&&m.bodies.length)return;
  m.bodies=m.bodies.filter(b=>!generated.includes(b.id));
  m.collision_pairs=m.collision_pairs.filter(pair=>!pair.some(id=>generated.includes(id)));
  m.bodies.push({id:"jcamTurret",frame:"spindle",min_mm:[12,-10,24],max_mm:[36,10,44]});
  if(!m.turn_blank.grip_mm)return;
  for(const jaw of latheJaws(part)){
    m.bodies.push(jaw);
    for(const id of ["shank","holder","jcamTurret"])m.collision_pairs.push([id,jaw.id]);
  }
}

// Reference solids supplement the collision bodies. All dimensions are in machine space.
function latheAssembly(part,work,axes) {
  const m=part.machine,b=m.turn_blank,items=[];
  if(!b)return items;
  const at=[...work.origin_mm];at[2]-=b.length_mm;
  const r=b.radius_mm,R=Math.max(16,r*2),dark=[64,87,110],steel=[155,179,196],gold=[233,162,64];
  const solid=(face,frame="chuck_c")=>items.push({...face,kind:"machine",frame});
  const ring=(id,z1,z2,r1,r2,rgb)=>solid(twinRevolve(id,at,axes,[[z1,r1],[z1,r2],[z2,r2],[z2,r1],[z1,r1]],rgb,48,false));
  if(spindleEnabled(m.headstock)){
    for(const face of spindleFaces(m.headstock,0,at,[axes[0],axes[1],[0,0,-1]],"headstock"))solid(face,"fixed");
  }else ring("spindle",-1.24*R,-.5*R,r*.92,R*.75,dark);
  ring("collar",-R*.74,-R*.62,r*.93,R*.81,steel);
  ring("chuck",-R*.54,-R*.06,r*.93,R,steel);
  ring("rim",-R*.43,-R*.32,R*.99,R*1.01,dark);
  ring("faceplate",-R*.06,0,r*.94,R*.93,[88,107,127]);
  ring("lip",0,R*.012,R*.81,R*.84,gold);
  if(!m.bodies.some(b=>b.id.toLowerCase().includes("jaw"))){
    for(const jaw of latheJaws({machine:{turn_blank:{...b,grip_mm:b.grip_mm??b.length_mm*.18}},setups:[work]}))
      if(jaw.max_mm[2]>jaw.min_mm[2])solid(latheJawFace(jaw));
  }
  const t=m.bodies.find(b=>b.frame==="spindle"&&/turret/i.test(b.id));
  const center=t?t.min_mm.map((v,k)=>(v+t.max_mm[k])/2):[24,0,34];
  const a=t?(t.max_mm[0]-t.min_mm[0])/2:12;
  solid(twinRevolve("turret-drum",center,axes,[[-a*.91,a],[-a*.8,a*1.12],[a*.7,a*1.12],[a*.85,a]],dark,12),"spindle");
  solid(twinRevolve("turret-cap",center,axes,[[-a,a*.58],[a,a*.58]],steel,24),"spindle");
  const stations=Math.min(24,m.magazine_capacity??Math.max(12,...part.tools.map(t=>t.slot)));
  for(let i=0;i<stations;i++){
    const angle=i*2*Math.PI/stations;
    const p=[center[0]-a*.88*Math.cos(angle),center[1]+a*.88*Math.sin(angle),center[2]];
    const marker=twinRevolve("station"+i,p,axes,[[-a*.95,a*.105],[a*.88,a*.105]],steel,8);
    solid({...marker,station:i+1},"spindle");
  }
  return items;
}
function latheJawFace(body){
  const v=body.convex_vertices_mm;
  return twinBox(body.id,[0,0,0],[1,1,1],[179,196,205],p=>v[p[0]*4+p[1]*2+p[2]]);
}

function latheDefaults(part,item){
  const blank=part.machine.turn_blank;
  if(!blank)return;
  const {method,parameters:p}=item.job,tool=part.tools.find(t=>t.id===item.tool);
  const r=blank.radius_mm,free=blank.length_mm-(blank.grip_mm??0);
  if(method==="turn_thread"){
    const m=part.machine,feed=Math.min(m.linear_rate,m.max_cutting_feed_mm_min??Infinity);
    item.job.spindle_rpm=Math.min(item.job.spindle_rpm,m.max_spindle_rpm??Infinity,Math.floor(feed/(p.pitch*p.starts)));
  }
  if("stock_r" in p)p.stock_r=r;
  if("radius" in p)p.radius=r;
  if("bore_r" in p && blank.bore_mm)p.bore_r=blank.bore_mm;
  if("dia" in p && tool){
    p.dia=tool.diameter_mm;
    p.step=Math.min(p.step,p.dia);
    if("channel" in p && part.machine.model==="xzc")p.channel=p.dia;
    if(method.startsWith("live_face")){
      p.length=Math.min(p.length,1.2*r);
      if("width" in p)p.width=Math.min(p.width,r);
      if("islands" in p)p.islands=[];
    }else if(method.startsWith("live_radial")){
      p.station=Math.min(p.station,free*.25);
      p.length=Math.min(p.length,(free-p.station)*.7);
      if("width" in p)p.width=Math.min(p.width,r);
    }
  }
}

// The lathe workbench: a two-axis XZ job (diameter programming) drawn as its section, with its
// operations, tools, stock and chuck to edit, simulation playback move by move, NC in the
// LinuxCNC lathe and FANUC 0i-TF dialects, and NC read-back that replays the cut. Planning,
// simulation, posting and read-back run in the in-page WebAssembly core. A model becomes a lathe
// job through import-lathe: STL in the page, STEP and IGES in the native engine (open-jcam serve).
let latheDraft = structuredClone(CAM_LATHE), latheName = "lathe-shaft.lathe.json";
let latheResult = null, latheStale = true, latheError = "", latheStep = 0, latheTab = "operations";
let latheOp = 0, latheTool = 0, latheNc = "", latheCheck = null, latheInfo = null, latheTicket = 0;
let latheNcTicket = 0, latheApprovedNc = "";
let lathePlay = null, latheView = {zoom: 1, z: null, x: null}, latheObserver = null, latheBusy = false, latheRevision = 0;
const latheModel = {unit: "mm", axis: "auto", front: "auto", tolerance: 0.002};
const LATHE_METHODS = {face: "端面", rough: "粗車", finish: "精車", groove: "車槽", part: "切斷", thread: "車螺紋", drill: "鑽孔"};
const LATHE_TOOL_TYPES = {turn: "車刀", groove: "槽刀", thread: "螺紋刀", drill: "鑽頭"};
const LATHE_SIDES = {od: "外徑", id: "內孔"};
const LATHE_INFEED = {radial: "徑向進刀", flank: "側面進刀", alternate: "左右交替"};
const LATHE_SHAPES = ["C", "D", "E", "M", "V", "S", "T", "W", "R"];
const LATHE_CONTROLLERS = {linuxcnc: "LinuxCNC 車床", fanuc: "FANUC 0i-TF"};
// The fields each operation method and tool type reads, as [key, label, kind].
const LATHE_OP_COMMON = [["feed_mm_rev", "進給 mm/rev"], ["css_m_min", "恆線速 m/min"], ["rpm", "固定轉速 rpm"], ["clearance_mm", "安全距離 mm"]];
const LATHE_OP_FIELDS = {
  face: [["z_mm", "端面位置 z mm"], ["doc_mm", "每刀切深 mm"], ["allowance_mm", "精修留量 mm"], ["finish_feed_mm_rev", "末刀進給 mm/rev"], ["retract_mm", "退刀量 mm"]],
  rough: [["side", "加工側", "side"], ["doc_mm", "每刀切深 mm"], ["allowance_mm", "精修留量 mm"], ["allowance_x_mm", "X 向留量 mm"], ["allowance_z_mm", "Z 向留量 mm"], ["retract_mm", "退刀量 mm"], ["z_from_mm", "起點 z mm"], ["z_to_mm", "終點 z mm"], ["start_bore_d_mm", "既有孔徑 mm"], ["overrun_mm", "超越量 mm"]],
  finish: [["side", "加工側", "side"], ["allowance_mm", "精修留量 mm"], ["allowance_x_mm", "X 向留量 mm"], ["allowance_z_mm", "Z 向留量 mm"], ["z_from_mm", "起點 z mm"], ["z_to_mm", "終點 z mm"], ["start_bore_d_mm", "既有孔徑 mm"], ["overrun_mm", "超越量 mm"]],
  groove: [["side", "加工側", "side"], ["z_from_mm", "槽起點 z mm"], ["z_to_mm", "槽終點 z mm"], ["finish", "精修槽壁", "bool"], ["allowance_mm", "精修留量 mm"], ["step_ratio", "步距比"], ["peck_mm", "啄切深 mm"]],
  part: [["z_mm", "切斷位置 z mm"], ["slow_d_mm", "減速直徑 mm"], ["slow_feed_ratio", "減速比"], ["x_end_mm", "終點直徑 mm"]],
  thread: [["side", "加工側", "side"], ["pitch_mm", "螺距 mm"], ["d_mm", "公稱直徑 mm"], ["z_start_mm", "起點 z mm"], ["z_end_mm", "終點 z mm"], ["depth_mm", "牙深 mm"], ["first_depth_mm", "首刀切深 mm"], ["min_depth_mm", "最小切深 mm"], ["spring_passes", "空刀次數", "int"], ["starts", "線數", "int"], ["infeed", "進刀方式", "infeed"], ["infeed_angle_deg", "側進角 °"], ["pullout_mm", "退刀距離 mm"]],
  drill: [["z_mm", "鑽尖位置 z mm"], ["depth_mm", "深度 mm"], ["peck_mm", "啄鑽量 mm"]],
};
const LATHE_TOOL_COMMON = [["label", "名稱", "text"], ["station", "刀塔位置", "int"], ["offset", "補正號", "int"]];
const LATHE_TOOL_FIELDS = {
  turn: [["side", "加工側", "side"], ["insert.shape", "刀片形狀", "shape"], ["insert.ic_mm", "內切圓 mm"], ["insert.nose_radius_mm", "刀尖圓弧 mm"], ["holder.approach_deg", "主偏角 °"], ["holder.shank_mm", "刀桿寬 mm"], ["holder.bar_d_mm", "搪孔刀桿徑 mm"], ["holder.length_mm", "刀桿伸出 mm"]],
  groove: [["side", "加工側", "side"], ["insert.width_mm", "刀寬 mm"], ["insert.corner_radius_mm", "刀角圓弧 mm"], ["insert.max_depth_mm", "最大切深 mm"], ["holder.shank_mm", "刀桿寬 mm"], ["holder.bar_d_mm", "搪孔刀桿徑 mm"]],
  thread: [["side", "加工側", "side"], ["insert.angle_deg", "牙角 °"], ["insert.tip_radius_mm", "刀尖圓弧 mm"], ["holder.shank_mm", "刀桿寬 mm"], ["holder.bar_d_mm", "搪孔刀桿徑 mm"]],
  drill: [["diameter_mm", "鑽頭直徑 mm"], ["point_angle_deg", "鑽尖角 °"], ["flute_mm", "刃長 mm"]],
};
const LATHE_NEW_TOOL = {
  turn: {type: "turn", insert: {shape: "C", ic_mm: 12.7, nose_radius_mm: 0.8}, holder: {approach_deg: 95, shank_mm: 20}},
  groove: {type: "groove", insert: {width_mm: 3, corner_radius_mm: 0.2, max_depth_mm: 20}},
  thread: {type: "thread", insert: {angle_deg: 60, tip_radius_mm: 0.1}},
  drill: {type: "drill", diameter_mm: 10, point_angle_deg: 118, flute_mm: 60},
};
const LATHE_TOOL_FOR = {face: "turn", rough: "turn", finish: "turn", groove: "groove", part: "groove", thread: "thread", drill: "drill"};

function setLatheNc(text, approved = false) {
  ++latheNcTicket;
  latheNc = text;
  latheApprovedNc = approved ? text : "";
  latheCheck = null;
}
function openLathe(job, name, info) {
  latheDraft = structuredClone(job);
  latheName = name || (job.name || "lathe") + ".lathe.json";
  latheInfo = info ?? null;
  latheResult = null; latheStale = true; latheError = ""; setLatheNc("");
  latheOp = 0; latheTool = 0; latheView = {zoom: 1, z: null, x: null};
  stopLathePlay();
  page = 14; render();
  computeLathe();
}
function latheChanged(rebuild = true) {
  latheStale = true; setLatheNc(""); latheRevision++;
  if (rebuild) render(); else drawLathe();
}
async function computeLathe() {
  const ticket = ++latheTicket, revision = latheRevision, job = structuredClone(latheDraft);
  latheBusy = true;
  try {
    const result = await nativeCall("inspect-summary", {project:job,reuse_preview:true,include_report:true});
    if (ticket !== latheTicket) return;
    // An edit made while computing keeps the result marked as out of date.
    latheResult = result; latheStale = revision !== latheRevision; latheError = "";
    latheStep = latheMoves().length;
    const c = result.simulation.compare, hits = result.simulation.collision_count;
    note(uiText("車床刀路完成：{n} 道工序、{m} 分鐘；過切 {over} mm、殘料 {left} mm、碰撞 {hits} 處。", {n: result.operations.length, m: result.minutes.toFixed(2), over: c.overcut_mm, left: c.left_mm, hits}), hits > 0);
  } catch (e) {
    if (ticket !== latheTicket) return;
    latheResult = null; latheError = e.message;
    note(uiText("車床刀路計算失敗：") + e.message, true);
  }
  latheBusy = false;
  if (page === 14) render();
}
const latheTracks = new WeakMap();
function latheMoves() {
  if (!latheResult) return [];
  if (!latheTracks.has(latheResult)) {
    const methods = [...new Set(latheResult.operations.map(op => op.method))];
    latheTracks.set(latheResult, latheResult.operations.flatMap((op, k) =>
      op.moves.map((m,index) => ({...m, index, op: k, color:methods.indexOf(op.method)}))));
  }
  return latheTracks.get(latheResult);
}

// ---- Geometry for the section view ----
// Profile points [z, diameter, bulge] as [z, radius] polylines; a bulge belongs to the segment
// ending at its point (tan of a quarter of the sweep, counterclockwise positive with z right and
// x up).
function latheChain(points) {
  const out = [];
  points.forEach((p, i) => {
    const b = [p[0], p[1] / 2];
    if (i && p[2]) out.push(...latheBulge(out[out.length - 1], b, p[2]).slice(1));
    else out.push(b);
  });
  return out;
}
function latheBulge(a, b, bulge) {
  const cz = b[0] - a[0], cx = b[1] - a[1], len = Math.hypot(cz, cx), sweep = 4 * Math.atan(bulge);
  if (len < 1e-12 || Math.abs(sweep) < 1e-9) return [a, b];
  const r = len / (2 * Math.sin(sweep / 2)), h = r * Math.cos(sweep / 2);
  const c = [(a[0] + b[0]) / 2 - h * cx / len, (a[1] + b[1]) / 2 + h * cz / len];
  return latheArc(a, c, sweep);
}
function latheArc(a, c, sweep) {
  const r = Math.hypot(a[0] - c[0], a[1] - c[1]), start = Math.atan2(a[1] - c[1], a[0] - c[0]);
  const n = Math.max(2, Math.ceil(Math.abs(sweep) / 0.08));
  return Array.from({length: n + 1}, (_, i) => [c[0] + r * Math.cos(start + sweep * i / n), c[1] + r * Math.sin(start + sweep * i / n)]);
}
function latheMovePoints(m) {
  if (!m.center) return [m.from, m.to];
  const a0 = Math.atan2(m.from[1] - m.center[1], m.from[0] - m.center[0]);
  let sweep = Math.atan2(m.to[1] - m.center[1], m.to[0] - m.center[0]) - a0;
  if (m.ccw && sweep <= 0) sweep += 2 * Math.PI;
  if (!m.ccw && sweep >= 0) sweep -= 2 * Math.PI;
  return latheArc(m.from, m.center, sweep);
}
const TOOL_MOUNTS = {front:"外側（靠使用者）", rear:"內側（靠近機台內部）"};
const TOOL_HANDS = {right:"右手刀", left:"左手刀"};
function toolOrientation(tool, fallback = "rear") {
  return {mount_side: tool?.mount_side ?? fallback, handedness: tool?.handedness ?? "right"};
}
function orientationFields(host, onEdit) {
  const side = el("select"), hand = el("select");
  for (const [input, key, title, options] of [
    [side, "mount_side", "刀具安裝側", TOOL_MOUNTS], [hand, "handedness", "刀具方向", TOOL_HANDS]
  ]) {
    const label = el("label", title);
    input.name = key;
    input.dataset.field = key;
    choices(input, options, "");
    input.onchange = () => onEdit?.(read());
    label.append(input);
    host.append(label);
  }
  function read() { return {mount_side: side.value, handedness: hand.value}; }
  return {read, show(tool, fallback) {
    const direction = toolOrientation(tool, fallback);
    side.value = direction.mount_side;
    hand.value = direction.handedness;
  }};
}
function latheExtent(job) {
  const s = job.stock, c = job.chuck ?? {}, front = s.front_mm ?? 1, back = front - s.length_mm;
  const jawL = c.jaw_length_mm ?? 30, chuckZ = c.z_mm ?? back + jawL;
  const head=spindleSections(job.machine?.headstock);
  const body=job.machine?.tailstock??job.machine?.sub_spindle;
  const support=body?.od_mm>0 && body.length_mm>0 && Number.isFinite(body.z_mm) ?
    {z:body.z_mm,r:body.od_mm/2,end:body.z_mm+body.length_mm,point:body.point_mm??0}:null;
  const r = Math.max(s.od_mm / 2, support?.r??0, (c.jaw_od_mm ?? s.od_mm + 20) / 2,...head.map(s=>Math.abs(s.x)+(s.round?Math.max(s.a,s.b):s.a)));
  return {z0: Math.min(back-(head.at(-1)?.hi??0), chuckZ - jawL) - 3, z1: Math.max(front + 8,(support?.end??front)+3), x0: -r - 3, x1: r + 3, back, front, chuckZ, jawL, jawR: (c.jaw_od_mm ?? s.od_mm + 20) / 2, support};
}

// ---- The section view ----
// Rebuild from the immutable initial section when seeking backward.
const latheSections = new WeakMap();
function latheSectionAt(playback, step, moves) {
  if (!playback) return null;
  let state = latheSections.get(playback);
  if (!state || step < state.step) {
    state = {rows: playback.initial.slice(), frame: 0, owners: playback.initial.map(()=>[])};
    latheSections.set(playback, state);
  }
  while (state.frame < playback.frames.length && playback.frames[state.frame][0] <= step) {
    const [move,changes] = playback.frames[state.frame++];
    for (const [i, spans] of changes) {
      // Store the removed radial intervals. A later boring pass must not
      // recolor the outside of the same column, or vice versa.
      const removed = state.owners[i], color = moves[move-1].color;
      for (const [lo,hi] of state.rows[i][1]) {
        let r=lo;
        for (const [a,b] of spans) {
          if (a>r) removed.push([r,Math.min(a,hi),color]);
          r=Math.max(r,b);
          if (r>=hi) break;
        }
        if (r<hi) removed.push([r,hi,color]);
      }
      removed.sort((a,b)=>a[0]-b[0]);
      state.rows[i] = [playback.initial[i][0], spans];
    }
  }
  state.step = step;
  return state;
}
let lathe3D = true;
function drawLathe() {
  const view = document.querySelector(".lathe-view");
  if (!view) return;
  const moves = latheResult && !latheStale ? latheMoves() : [];
  const step = Math.min(latheStep, moves.length);
  const current = step > 0 ? moves[step - 1].op : -1;
  const playback = moves.length ? latheResult.simulation.playback : null;
  const section = latheSectionAt(playback, step, moves);
  const sideOf = latheResult?.operations.map(op => {
    const t = latheDraft.tools.find(t => t.id === op.tool);
    return toolOrientation(t, latheDraft.machine?.turret).mount_side === "front" ? -1 : 1;
  });
  const supportHit=current>=0 && latheResult.simulation.collisions.some(hit=>
    ["tailstock","sub_spindle"].includes(hit.kind) && hit.operation===latheResult.operations[current].id && hit.move===moves[step-1].index);
  if (section && lathe3D && liveView?.update) {
    const move = moves[step-1];
    const tool = move && latheResult.tools.find(t => t.id === latheResult.operations[move.op].tool);
    const headHit=move && latheResult.simulation.collisions.some(hit=>
      hit.kind==="headstock" && hit.operation===latheResult.operations[current].id && hit.move===move.index);
    liveView.update(section,playback.pitch_mm,tool,move,sideOf[current],headHit,supportHit);
    return;
  }
  const canvas = view.querySelector("canvas:not(.lathe-solid)");
  if (!canvas) return;
  const box = view.getBoundingClientRect(), dpr = devicePixelRatio || 1;
  const W = Math.max(1, box.width), H = Math.max(1, box.height);
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
  }
  const g = canvas.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = "#1e2b2c"; g.fillRect(0, 0, W, H);
  const job = latheDraft, e = latheExtent(job);
  const base = Math.min((W - 24) / (e.z1 - e.z0), (H - 24) / (e.x1 - e.x0)), scale = base * latheView.zoom;
  const zc = latheView.z ?? (e.z0 + e.z1) / 2, xc = latheView.x ?? (e.x0 + e.x1) / 2;
  const sx = z => W / 2 + (z - zc) * scale, sy = x => H / 2 - (x - xc) * scale;
  canvas._lathe = {scale, zc, xc, W, H};
  const poly = (pts, mirror = 1) => { g.beginPath(); pts.forEach(([z, x], i) => i ? g.lineTo(sx(z), sy(mirror * x)) : g.moveTo(sx(z), sy(mirror * x))); };
  // Spindle axis.
  g.strokeStyle = "#5d7378"; g.setLineDash([12, 4, 2, 4]); g.lineWidth = 1;
  poly([[e.z0 - 50, 0], [e.z1 + 50, 0]]); g.stroke(); g.setLineDash([]);
  g.fillStyle="#6f95ac";
  for(const s of spindleSections(job.machine?.headstock)){
    const a=s.a,b=s.round?s.b:a;
    poly([[e.back-s.lo,s.x-a],[e.back-s.lo,s.x+a],[e.back-s.hi,s.x+b],[e.back-s.hi,s.x-b]]);
    g.fill();
  }
  // Jaws, above and below.
  if(e.support){
    const {z,r,end,point}=e.support;
    g.fillStyle=supportHit?"#eb5446":"#87a7af";
    poly([[z,0],[z+point,-r],[end,-r],[end,r],[z+point,r]]);
    g.fill();
  }
  g.fillStyle = "#56656b";
  for (const m of [1, -1]) {
    const y0 = sy(m * job.stock.od_mm / 2), y1 = sy(m * e.jawR);
    g.fillRect(sx(e.chuckZ - e.jawL), Math.min(y0, y1), e.jawL * scale, Math.abs(y1 - y0));
  }
  // Older engines only supplied completed-operation sections.
  const ends = latheResult ? latheResult.operations.map((op, k) => latheResult.operations.slice(0, k + 1).reduce((n, o) => n + o.moves.length, 0)) : [];
  const done = step > 0 ? (ends[current] === step ? current : current - 1) : -1;
  g.fillStyle = "rgba(170,186,190,.55)";
  const stage = done >= 0 ? latheResult.simulation.stages[done] : null;
  const rows = section?.rows ?? stage?.section;
  if (rows?.length > 1) {
    const h = playback?.pitch_mm ?? Math.abs(rows[1][0] - rows[0][0]);
    for (const [z, spans] of rows) for (const [a, b] of spans) for (const m of [1, -1]) {
      const y0 = sy(m * a), y1 = sy(m * b);
      g.fillRect(sx(z - h / 2), Math.min(y0, y1), h * scale + 0.6, Math.abs(y1 - y0));
    }
  } else {
    const r0 = (job.stock.id_mm ?? 0) / 2, r1 = job.stock.od_mm / 2;
    for (const m of [1, -1]) g.fillRect(sx(e.back), Math.min(sy(m * r0), sy(m * r1)), job.stock.length_mm * scale, (r1 - r0) * scale);
  }
  // The drawn part: outside and bore chains, both halves.
  const od = latheChain(job.profile?.od ?? []), id = latheChain(job.profile?.id ?? []);
  g.strokeStyle = "#bbda74"; g.lineWidth = 1.6;
  for (const m of [1, -1]) {
    if (od.length) { poly(od, m); g.stroke(); }
    if (id.length) { poly(id, m); g.stroke(); }
    if (od.length) { poly([[od[0][0], id.length ? id[0][1] : 0], od[0]], m); g.stroke(); }
    if (od.length) { const last = od[od.length - 1]; poly([[last[0], id.length ? id[id.length - 1][1] : 0], last], m); g.stroke(); }
  }
  // Toolpaths: finished operations faint, the current one bright, rapids dashed.
  for (let i = 0; i < step; i++) {
    const m = moves[i];
    g.globalAlpha = m.op === current ? 1 : 0.35;
    g.strokeStyle = m.kind === "rapid" ? "#e0a040" : "#3fd0bd";
    g.setLineDash(m.kind === "rapid" ? [5, 4] : []);
    g.lineWidth = 1.2; poly(latheMovePoints(m), sideOf[m.op]); g.stroke();
  }
  g.globalAlpha = 1; g.setLineDash([]);
  // The tool at the end of the current move.
  if (step > 0) {
    const m = moves[step - 1], tool = latheResult.tools.find(t => t.id === latheResult.operations[m.op].tool);
    for (const shape of tool?.shapes ?? []) {
      g.beginPath();
      shape.poly.forEach(([dz, dx], i) => i ? g.lineTo(sx(m.to[0] + dz), sy(sideOf[m.op] * (m.to[1] + dx))) : g.moveTo(sx(m.to[0] + dz), sy(sideOf[m.op] * (m.to[1] + dx))));
      if (shape.poly.length > 2) g.closePath();
      g.lineJoin = "round"; g.lineWidth = Math.max(1, 2 * shape.radius_mm * scale);
      g.strokeStyle = g.fillStyle = shape.cutting ? "#f2d36b" : "#8a96a0";
      g.stroke(); if (shape.poly.length > 2) g.fill();
    }
  }
  // Collisions, overcut and material left, at their [z, diameter].
  if (moves.length) {
    const mark = ([z, d], color, r = 6) => { g.strokeStyle = color; g.lineWidth = 2; g.beginPath(); g.arc(sx(z), sy(d / 2), r, 0, 2 * Math.PI); g.stroke(); };
    const sim = latheResult.simulation;
    for (const hit of sim.collisions) {
      const op = latheResult.operations.findIndex(o => o.id === hit.operation);
      if (op >= 0 && op <= done) mark([hit.at[0], hit.at[1] * sideOf[op]], "#ff5a4a", 7);
    }
    if (step === moves.length) {
      if (sim.compare.overcut_mm > 1e-3) mark(sim.compare.overcut_at, "#ff5a4a", 9);
      if (sim.compare.left_mm > 1e-2) mark(sim.compare.left_at, "#ffd24a", 9);
    }
  }
}
function latheViewEvents(canvas) {
  const toWorld = (ev) => {
    const v = canvas._lathe, r = canvas.getBoundingClientRect();
    return [v.zc + (ev.clientX - r.left - v.W / 2) / v.scale, v.xc - (ev.clientY - r.top - v.H / 2) / v.scale];
  };
  canvas.addEventListener("wheel", ev => {
    ev.preventDefault();
    // Zoom about the point under the cursor.
    const v = canvas._lathe, [z, x] = toWorld(ev);
    const zoom = Math.min(200, Math.max(0.5, latheView.zoom * (ev.deltaY < 0 ? 1.25 : 0.8))), f = latheView.zoom / zoom;
    latheView.zoom = zoom; latheView.z = z - (z - v.zc) * f; latheView.x = x - (x - v.xc) * f;
    drawLathe();
  }, {passive: false});
  let drag = null;
  canvas.addEventListener("pointerdown", ev => { drag = {x: ev.clientX, y: ev.clientY, z0: canvas._lathe.zc, x0: canvas._lathe.xc}; canvas.setPointerCapture(ev.pointerId); });
  canvas.addEventListener("pointermove", ev => {
    if (!drag) return;
    const s = canvas._lathe.scale;
    latheView.z = drag.z0 - (ev.clientX - drag.x) / s; latheView.x = drag.x0 + (ev.clientY - drag.y) / s; drawLathe();
  });
  canvas.addEventListener("pointerup", () => { drag = null; });
  canvas.addEventListener("dblclick", () => { latheView = {zoom: 1, z: null, x: null}; drawLathe(); });
}
function stopLathePlay() { if (lathePlay) { clearInterval(lathePlay); lathePlay = null; } }

// ---- The page ----
function lathePanel(content) {
  stopLathePlay();
  const head = el("section", undefined, "project-head lathe-head"), row = el("div", undefined, "row project-head-row");
  const title = el("div");
  title.append(uiVerbatim(el("h2", latheDraft.name || latheName)), el("p", latheStale && latheResult ? "已修改，請重新計算刀路與模擬。" : latheError ? "刀路計算失敗，請檢查設定。" : "z 0 為完成端面，負向往夾頭；直徑程式。"));
  const actions = el("div", undefined, "row");
  const compute = el("button", "計算刀路與模擬", "primary");
  const model = el("button", "從模型建立"), open = el("button", "開啟車床工作"), save = el("button", "儲存車床工作"), sample = el("button", "載入階梯軸範例");
  const modelFile = el("input"), jobFile = el("input");
  modelFile.type = jobFile.type = "file"; modelFile.hidden = jobFile.hidden = true;
  modelFile.accept = ".stl,.step,.stp,.igs,.iges"; jobFile.accept = ".json,application/json";
  compute.onclick = computeLathe;
  model.onclick = () => modelFile.click();
  open.onclick = () => jobFile.click();
  modelFile.onchange = () => { if (modelFile.files[0]) latheFromModel(modelFile.files[0]); modelFile.value = ""; };
  jobFile.onchange = async () => {
    const f = jobFile.files[0]; jobFile.value = "";
    if (!f) return;
    try { const job = JSON.parse(await f.text()); if (job.kind !== "lathe") throw Error(uiText("不是車床工作檔（kind 須為 lathe）。")); openLathe(job, f.name); note(uiText("已開啟 ") + f.name); }
    catch (e) { note(uiText("開啟失敗：") + e.message, true); }
  };
  save.onclick = () => { downloadText(latheName.endsWith(".lathe.json") ? latheName : (latheDraft.name || "lathe") + ".lathe.json", JSON.stringify(latheDraft, null, 2) + "\n", "application/json"); note(uiText("已儲存車床工作。")); };
  sample.onclick = () => openLathe(CAM_LATHE, "lathe-shaft.lathe.json");
  actions.append(compute, model, open, save, sample, modelFile, jobFile);
  spindleButton(actions,latheDraft.machine??{},machine=>{
    latheDraft.machine=machine;
    latheChanged();
  },true);
  row.append(title, actions); head.append(row); content.append(head);

  const layout = el("div", undefined, "lathe-layout"), stage = el("section", undefined, "lathe-stage"), side = el("aside", undefined, "lathe-inspector");
  layout.append(stage, side); content.append(layout);
  const view = el("div", undefined, "lathe-view"), canvas = el("canvas");
  canvas.setAttribute("role", "img"); canvas.setAttribute("aria-label", "車床 XZ 剖面：毛坯、夾頭、零件輪廓與刀路");
  view.append(canvas, el("div", "滾輪縮放 · 拖曳平移 · 雙擊還原", "lathe-hint"));
  stage.append(view);
  latheViewEvents(canvas);
  latheObserver?.disconnect();
  latheObserver = new ResizeObserver(() => drawLathe());
  latheObserver.observe(view);
  const track = latheTrack(stage);
  if (!latheStale && latheResult?.simulation.playback) {
    const grid=latheGrid(latheDraft,latheResult);
    grid.limited=latheResult.precision?.target.limited;
    view.before(precisionBar(grid,latheResult.precision,async precision=>{
      stopLathePlay();
      const ticket=++latheTicket,revision=latheRevision;
      const job=structuredClone(latheDraft);
      const result=await nativeCall("simulate",{project:job,reuse_preview:true,...precisionRequest(precision)});
      if(ticket!==latheTicket || revision!==latheRevision || !stage.isConnected)return;
      latheResult=result;
      latheResult.precision=precision;
      latheStep=Math.min(latheStep,latheMoves().length);
      render();
    }));
    const toggle = el("button"), hint = view.querySelector(".lathe-hint");
    function switchView(solid) {
      liveView?.dispose();
      liveView = null;
      lathe3D = solid;
      if (solid) {
        const methods = new Set(latheResult.operations.map(op => op.method));
        try {
          liveView = CAM_VIEW.latheSolid(view,latheDraft.stock,latheExtent(latheDraft),
            Array.from({length:methods.size+1},(_,i)=>CAM_VIEW.cutColor(i-1)),spindleSections(latheDraft.machine?.headstock));
        } catch(e) {
          lathe3D = false;
          note(uiText("無法啟動三維視圖，已切回剖面。"),true);
        }
      }
      if (lathe3D) canvas.remove();
      else view.prepend(canvas);
      hint.textContent = uiText(lathe3D ? "拖曳旋轉 · 滾輪縮放" : "滾輪縮放 · 拖曳平移 · 雙擊還原");
      toggle.textContent = uiText(lathe3D ? "XZ 剖面" : "實體切削");
      drawLathe();
    }
    toggle.onclick = () => switchView(!lathe3D);
    track.prepend(toggle);
    switchView(lathe3D);
  }
  latheStats(stage);
  const tabs = el("div", undefined, "stage-tabs lathe-tabs");
  for (const [key, label] of [["operations", "工序"], ["tools", "刀具"], ["stock", "毛坯與輪廓"], ["nc", "NC 輸出"]]) {
    const b = el("button", label); b.type = "button"; b.setAttribute("aria-pressed", String(latheTab === key));
    b.onclick = () => { latheTab = key; render(); };
    tabs.append(b);
  }
  side.append(tabs);
  ({operations: latheOpsTab, tools: latheToolsTab, stock: latheStockTab, nc: latheNcTab})[latheTab](side);
  requestAnimationFrame(drawLathe);
  // Opened from the menu: compute the job on show.
  if (!latheResult && !latheError && !latheBusy) computeLathe();
}
function latheTrack(host) {
  const moves = latheResult && !latheStale ? latheMoves() : [];
  const track = el("div", undefined, "row track lathe-track"), play = el("button", "播放"), range = el("input"), label = el("output");
  range.type = "range"; range.min = "0"; range.max = String(moves.length); range.value = String(Math.min(latheStep, moves.length));
  range.setAttribute("aria-label", "刀路回放位置");
  play.disabled = range.disabled = !moves.length;
  const show = () => {
    const k = Number(range.value);
    if (!k) { label.value = uiText("毛坯"); return; }
    const m = moves[k - 1], op = latheResult.operations[m.op];
    label.value = uiText("{op} · {method} · {tool} · 第 {i}/{n} 步", {op: op.id, method: uiText(LATHE_METHODS[op.method] ?? op.method), tool: op.tool, i: k, n: moves.length});
  };
  range.oninput = () => { latheStep = Number(range.value); show(); drawLathe(); };
  play.onclick = () => {
    if (lathePlay) { stopLathePlay(); play.textContent = uiText("播放"); return; }
    if (latheStep >= moves.length) { latheStep = 0; range.value = "0"; show(); drawLathe(); }
    play.textContent = uiText("暫停");
    lathePlay = setInterval(() => {
      if (!range.isConnected || latheStep >= moves.length) { stopLathePlay(); if (play.isConnected) play.textContent = uiText("播放"); return; }
      latheStep++; range.value = String(latheStep); show(); drawLathe();
      if (latheStep === moves.length) { stopLathePlay(); play.textContent = uiText("播放"); }
    }, 40);
  };
  show();
  track.append(play, range, label);
  host.append(track);
  return track;
}
function latheStats(host) {
  const stats = el("div", undefined, "cam-stats lathe-stats");
  host.append(stats);
  if (latheError) { stats.append(el("p", uiText("無法計算：") + latheError, "error")); return; }
  if (!latheResult) { stats.append(el("p", "計算中…")); return; }
  const r = latheResult, sim = r.simulation, c = sim.compare;
  const tile = (t, v) => { const d = el("div", undefined, "tile"); d.append(el("span", t), uiVerbatim(el("strong", v))); stats.append(d); };
  tile("加工時間", r.minutes.toFixed(2) + " min");
  tile("移除體積", Math.round(sim.removed_mm3).toLocaleString() + " mm³");
  tile("圖面體積", Math.round(c.drawn_mm3).toLocaleString() + " mm³");
  tile("最大過切", c.overcut_mm.toFixed(4) + " mm");
  tile("最大殘料", c.left_mm.toFixed(4) + " mm");
  tile("碰撞", String(sim.collision_count));
  const notes = [];
  for (const op of r.operations) {
    for (const w of op.warnings) notes.push(op.id + "：" + w);
    for (const u of op.unreachable) notes.push(uiText("{op}：z {a} 至 {b} 刀具不可達（深 {d} mm）", {op: op.id, a: u.z_from_mm.toFixed(3), b: u.z_to_mm.toFixed(3), d: u.depth_mm.toFixed(3)}));
  }
  for (const hit of sim.collisions.slice(0, 8)) notes.push(uiText("{op} 第 {move} 步：{kind}碰撞於 z {z}、直徑 {d}", {op: hit.operation, move: hit.move + 1, kind: uiText({chuck: "夾頭", headstock:"夾頭側主軸箱", tailstock:"尾座", sub_spindle:"副主軸", holder: "刀桿", rapid: "快速移動切入"}[hit.kind] ?? hit.kind), z: hit.at[0], d: hit.at[1]}));
  if (sim.collision_count > 8) notes.push(uiText("另有 {n} 處碰撞。", {n: sim.collision_count - 8}));
  if (notes.length) {
    const list = el("ul", undefined, "lathe-notes");
    for (const n of notes) list.append(uiVerbatim(el("li", n)));
    host.append(list);
  }
}

// ---- Editors ----
function latheGet(obj, path) { return path.split(".").reduce((o, k) => o?.[k], obj); }
function latheSet(obj, path, value) {
  const keys = path.split("."), last = keys.pop();
  let o = obj;
  for (const k of keys) o = o[k] ??= {};
  if (value === undefined) delete o[last]; else o[last] = value;
  if (keys.length && !Object.keys(o).length) delete obj[keys[0]];
}
function latheField(target, [key, label, kind = "num"], onChange) {
  const wrap = el("label", label), value = latheGet(target, key);
  let ctl;
  const choices = {side: LATHE_SIDES, infeed: LATHE_INFEED, shape: Object.fromEntries(LATHE_SHAPES.map(s => [s, s]))}[kind];
  if (choices) {
    ctl = el("select");
    const blank = el("option", "預設"); blank.value = ""; ctl.append(blank);
    for (const [v, t] of Object.entries(choices)) { const o = el("option", t); o.value = v; ctl.append(o); }
    ctl.value = value ?? "";
    ctl.onchange = () => { latheSet(target, key, ctl.value || undefined); onChange(); };
  } else if (kind === "bool") {
    ctl = el("select");
    for (const [v, t] of [["", "預設"], ["true", "是"], ["false", "否"]]) { const o = el("option", t); o.value = v; ctl.append(o); }
    ctl.value = value === undefined ? "" : String(value);
    ctl.onchange = () => { latheSet(target, key, ctl.value ? ctl.value === "true" : undefined); onChange(); };
  } else {
    ctl = el("input");
    ctl.type = kind === "text" ? "text" : "number";
    if (kind !== "text") ctl.step = kind === "int" ? "1" : "any";
    ctl.value = value ?? ""; ctl.placeholder = "預設";
    ctl.onchange = () => {
      const raw = ctl.value.trim();
      if (kind === "text") latheSet(target, key, raw || undefined);
      else if (raw === "") latheSet(target, key, undefined);
      else { const n = Number(raw); if (!Number.isFinite(n)) return; latheSet(target, key, kind === "int" ? Math.round(n) : n); }
      onChange();
    };
  }
  ctl.dataset.field = key;
  wrap.append(ctl);
  return wrap;
}
function latheList(host, items, selected, label, pick, move, remove) {
  const list = el("div", undefined, "lathe-list");
  items.forEach((item, i) => {
    const row = el("div", undefined, "lathe-row"), b = el("button", undefined, "lathe-pick");
    b.type = "button"; b.setAttribute("aria-current", String(i === selected));
    b.append(uiVerbatim(el("span", label(item, i))));
    b.onclick = () => pick(i);
    const up = el("button", "↑"), down = el("button", "↓"), del = el("button", "×");
    up.title = "上移"; down.title = "下移"; del.title = "刪除";
    up.disabled = !i; down.disabled = i === items.length - 1;
    up.onclick = () => move(i, -1); down.onclick = () => move(i, 1); del.onclick = () => remove(i);
    row.append(b, up, down, del); list.append(row);
  });
  host.append(list);
}
function latheOpsTab(side) {
  const ops = latheDraft.operations, tools = latheDraft.tools;
  latheOp = Math.min(latheOp, ops.length - 1);
  latheList(side, ops, latheOp, (op, i) => (i + 1) + ". " + op.id + " · " + uiText(LATHE_METHODS[op.method] ?? op.method) + " · " + op.tool,
    i => { latheOp = i; render(); },
    (i, d) => { [ops[i], ops[i + d]] = [ops[i + d], ops[i]]; latheOp = i + d; latheChanged(); },
    i => { ops.splice(i, 1); latheChanged(); });
  const add = el("div", undefined, "row lathe-add"), method = el("select"), plus = el("button", "新增工序");
  for (const [k, t] of Object.entries(LATHE_METHODS)) { const o = el("option", t); o.value = k; method.append(o); }
  method.setAttribute("aria-label", "新增工序的方法");
  plus.onclick = () => {
    const m = method.value, tool = tools.find(t => (t.type ?? "turn") === LATHE_TOOL_FOR[m]);
    let n = 1; while (ops.some(o => o.id === m + (n > 1 ? "-" + n : ""))) n++;
    const op = {id: m + (n > 1 ? "-" + n : ""), method: m, tool: tool?.id ?? tools[0]?.id ?? "T1"};
    if (m === "part") op.z_mm = Math.min(0, ...(latheDraft.profile?.od ?? [[-10]]).map(p => p[0]));
    if (m === "groove") { op.z_from_mm = -10; op.z_to_mm = -14; }
    if (m === "thread") { op.pitch_mm = 1.5; op.d_mm = 20; op.z_end_mm = -15; }
    if (m === "drill") op.z_mm = -20;
    ops.push(op); latheOp = ops.length - 1; latheChanged();
    if (!tool) note(uiText("沒有適合此工序的刀具，請到「刀具」新增。"), true);
  };
  add.append(method, plus); side.append(add);
  const op = ops[latheOp];
  if (!op) return;
  const form = el("div", undefined, "lathe-form");
  form.append(latheField(op, ["id", "工序代號", "text"], () => latheChanged()));
  const mWrap = el("label", "方法"), mSel = el("select");
  for (const [k, t] of Object.entries(LATHE_METHODS)) { const o = el("option", t); o.value = k; mSel.append(o); }
  mSel.value = op.method; mSel.onchange = () => {
    op.method = mSel.value;
    if(op.method!=="thread")delete op.use_g76;
    if(op.method!=="rough"){delete op.use_g70;delete op.use_g71;}
    latheChanged();
  };
  mWrap.append(mSel); form.append(mWrap);
  const tWrap = el("label", "刀具"), tSel = el("select");
  for (const t of tools) { const o = uiVerbatim(el("option", t.id + " · " + (t.label ?? ""))); o.value = t.id; tSel.append(o); }
  tSel.value = op.tool; tSel.onchange = () => { op.tool = tSel.value; latheChanged(); };
  tWrap.append(tSel); form.append(tWrap);
  for (const f of [...(LATHE_OP_FIELDS[op.method] ?? []), ...LATHE_OP_COMMON]) form.append(latheField(op, f, () => latheChanged()));
  side.append(form);
  if(op.method==="rough" && (latheDraft.machine?.controller==="fanuc" || op.use_g71)){
    for(const [key,title] of [["use_g71","FANUC G71"],["use_g70","G70"]]){
      if(key==="use_g70"&&!op.use_g71)continue;
      const row=el("label"),check=el("input");
      check.type="checkbox";check.checked=!!op[key];check.dataset.field=key;
      check.onchange=()=>{
        if(check.checked)op[key]=true;
        else {delete op[key];if(key==="use_g71")delete op.use_g70;}
        latheChanged();
      };
      row.append(check,el("span",title));
      side.append(row);
    }
    if(op.use_g70)form.append(latheField(op,["finish_feed_mm_rev","末刀進給 mm/rev"],()=>latheChanged()));
    side.append(el("p","G71 限右手刀與單調直線外輪廓，勾選 G70 後會用同一把刀精車。","lathe-caption"));
  }
  if(op.method==="thread" && (latheDraft.machine?.controller==="fanuc" || op.use_g76)){
    const row=el("label"),check=el("input");
    check.type="checkbox";check.checked=!!op.use_g76;check.dataset.field="use_g76";
    check.onchange=()=>{
      if(check.checked)op.use_g76=true;
      else delete op.use_g76;
      latheChanged();
    };
    row.append(check,el("span","FANUC G76"));
    side.append(row,el("p","限 FANUC 外螺紋、單線、徑向進刀，退刀距離為零。","lathe-caption"));
  }
  const result = latheResult && !latheStale ? latheResult.operations.find(o => o.id === op.id) : null;
  if (result) side.append(el("p", uiText("{n} 步、{m} 分鐘", {n: result.moves.length, m: result.minutes.toFixed(2)}), "lathe-caption"));
}
function latheToolsTab(side) {
  const tools = latheDraft.tools, ops = latheDraft.operations;
  latheTool = Math.min(latheTool, tools.length - 1);
  latheList(side, tools, latheTool, t => t.id + " · " + uiText(LATHE_TOOL_TYPES[t.type ?? "turn"]) + (t.label ? " · " + t.label : ""),
    i => { latheTool = i; render(); },
    (i, d) => { [tools[i], tools[i + d]] = [tools[i + d], tools[i]]; latheTool = i + d; latheChanged(); },
    i => {
      const users = ops.filter(o => o.tool === tools[i].id).map(o => o.id);
      if (users.length) { note(uiText("刀具 {id} 仍被工序 {ops} 使用。", {id: tools[i].id, ops: users.join("、")}), true); return; }
      tools.splice(i, 1); latheChanged();
    });
  const add = el("div", undefined, "row lathe-add"), type = el("select"), plus = el("button", "新增刀具");
  for (const [k, t] of Object.entries(LATHE_TOOL_TYPES)) { const o = el("option", t); o.value = k; type.append(o); }
  type.setAttribute("aria-label", "新增刀具的類型");
  plus.onclick = () => {
    let n = tools.length + 1; while (tools.some(t => t.id === "T" + n)) n++;
    const used = new Set(tools.map(t => t.station));
    let station = 1; while (used.has(station)) station++;
    tools.push({id: "T" + n, label: uiText(LATHE_TOOL_TYPES[type.value]), station, ...structuredClone(LATHE_NEW_TOOL[type.value])});
    latheTool = tools.length - 1; latheChanged();
  };
  add.append(type, plus); side.append(add);
  const tool = tools[latheTool];
  if (!tool) return;
  const form = el("div", undefined, "lathe-form");
  const idWrap = el("label", "刀具代號"), idIn = el("input");
  idIn.value = tool.id; idIn.dataset.field = "id";
  idIn.onchange = () => {
    const next = idIn.value.trim();
    if (!next || tools.some(t => t !== tool && t.id === next)) { note(uiText("刀具代號須唯一且不可空白。"), true); idIn.value = tool.id; return; }
    for (const o of ops) if (o.tool === tool.id) o.tool = next;
    tool.id = next; latheChanged();
  };
  idWrap.append(idIn); form.append(idWrap);
  const tWrap = el("label", "類型"), tSel = el("select");
  for (const [k, t] of Object.entries(LATHE_TOOL_TYPES)) { const o = el("option", t); o.value = k; tSel.append(o); }
  tSel.value = tool.type ?? "turn";
  tSel.onchange = () => { const keep = {id: tool.id, label: tool.label, station: tool.station, offset: tool.offset, mount_side: tool.mount_side, handedness: tool.handedness}; for (const k of Object.keys(tool)) delete tool[k]; Object.assign(tool, keep, structuredClone(LATHE_NEW_TOOL[tSel.value])); latheChanged(); };
  tWrap.append(tSel); form.append(tWrap);
  orientationFields(form, value => { Object.assign(tool, value); latheChanged(); }).show(tool, latheDraft.machine?.turret);
  for (const f of [...LATHE_TOOL_COMMON, ...LATHE_TOOL_FIELDS[tool.type ?? "turn"]]) form.append(latheField(tool, f, () => latheChanged()));
  side.append(form);
}
function latheStockTab(side) {
  const job = latheDraft;
  job.chuck ??= {}; job.machine ??= {};
  const section = (title, target, fields) => {
    side.append(el("h3", title, "lathe-subhead"));
    const form = el("div", undefined, "lathe-form");
    for (const f of fields) form.append(latheField(target, f, () => latheChanged()));
    side.append(form);
  };
  section("毛坯", job.stock, [["od_mm", "外徑 mm"], ["length_mm", "長度 mm"], ["front_mm", "端面預留 mm"], ["id_mm", "內孔徑 mm"], ["material", "材料", "text"]]);
  section("夾頭", job.chuck, [["z_mm", "卡爪前端 z mm"], ["jaw_od_mm", "卡爪外徑 mm"], ["jaw_length_mm", "卡爪長度 mm"]]);
  section("機台", job.machine, [["max_rpm", "最高轉速 rpm"], ["rapid_mm_min", "快速移動 mm/min"], ["program_number", "程式號", "int"]]);
  const station=el("label","對向機件"), select=el("select");
  for(const [key,title] of [["","無"],["tailstock","尾座"],["sub_spindle","副主軸"]]){
    const option=el("option",title);option.value=key;select.append(option);
  }
  select.value=job.machine.tailstock?"tailstock":job.machine.sub_spindle?"sub_spindle":"";
  select.onchange=()=>{
    const key=select.value;
    delete job.machine.tailstock;
    delete job.machine.sub_spindle;
    if(key)job.machine[key]={z_mm:job.stock.front_mm??1, length_mm:45, od_mm:30,
      ...(key==="tailstock"?{point_mm:20}:{}), clearance_mm:0};
    latheChanged();
  };
  station.append(select);side.append(station);
  if(select.value){
    side.append(el("p","固定同軸外形，沿 +Z 延伸。僅檢查刀具和刀桿干涉，不模擬工件交接。","lathe-caption"));
    section(select.value==="tailstock"?"尾座":"副主軸",job.machine[select.value],
      [["z_mm","前端 Z mm"],["od_mm","機件外徑 mm"],["length_mm","總長度 mm"],
      ...(select.value==="tailstock"?[["point_mm","頂尖長度 mm"]]:[]),["clearance_mm","預留間隙 mm"]]);
  }
  side.append(el("h3", "零件輪廓（[z, 直徑, bulge]）", "lathe-subhead"));
  const area = el("textarea", undefined, "lathe-profile");
  area.rows = 8; area.spellcheck = false; area.value = JSON.stringify(job.profile, null, 1);
  area.setAttribute("aria-label", "零件輪廓 JSON");
  const apply = el("button", "套用輪廓");
  apply.onclick = () => {
    try {
      const p = JSON.parse(area.value);
      if (!Array.isArray(p.od) && !Array.isArray(p.id)) throw Error(uiText("輪廓須有 od 或 id 點列。"));
      job.profile = p; latheChanged(); note(uiText("已套用輪廓，請重新計算。"));
    } catch (e) { note(uiText("輪廓格式錯誤：") + e.message, true); }
  };
  side.append(area, apply);
  side.append(el("h3", "從模型建立的選項", "lathe-subhead"));
  const opts = el("div", undefined, "lathe-form");
  const pick = (label, key, values) => {
    const w = el("label", label), s = el("select");
    for (const [v, t] of Object.entries(values)) { const o = el("option", t); o.value = v; s.append(o); }
    s.value = latheModel[key]; s.onchange = () => { latheModel[key] = s.value; };
    s.dataset.model = key; w.append(s); opts.append(w);
  };
  pick("STL 單位", "unit", {mm: "mm", inch: "inch"});
  pick("主軸", "axis", {auto: "自動判斷", x: "X 軸", y: "Y 軸", z: "Z 軸"});
  pick("正面（完成端面）", "front", {auto: "自動判斷", "+": "軸向正端", "-": "軸向負端"});
  const tolWrap = el("label", "STL 擬合公差 mm"), tol = el("input");
  tol.type = "number"; tol.step = "any"; tol.min = "0.0001"; tol.max = "1"; tol.value = latheModel.tolerance; tol.dataset.model = "tolerance";
  tol.onchange = () => { const n = Number(tol.value); if (n >= 0.0001 && n <= 1) latheModel.tolerance = n; else tol.value = latheModel.tolerance; };
  tolWrap.append(tol); opts.append(tolWrap); side.append(opts);
  if (latheInfo) {
    const src = latheInfo.profile?.source ?? {};
    side.append(uiVerbatim(el("p", uiText("來源：{name}（{format}）· 長 {l} mm · 最大直徑 {d} mm · 內孔 {bore}", {name: src.name ?? "", format: src.format ?? "", l: latheInfo.profile?.length_mm, d: latheInfo.profile?.max_diameter_mm, bore: uiText({none: "無", through: "通孔", blind: "盲孔"}[latheInfo.profile?.bore] ?? latheInfo.profile?.bore ?? "")}), "lathe-caption")));
    if (latheInfo.warnings?.length) {
      const list = el("ul", undefined, "lathe-notes");
      for (const w of latheInfo.warnings) list.append(uiVerbatim(el("li", w)));
      side.append(list);
    }
  }
}
function latheNcTab(side) {
  const job = latheDraft;
  job.machine ??= {};
  const form = el("div", undefined, "lathe-form");
  const cWrap = el("label", "後處理方言"), cSel = el("select");
  for (const [k, t] of Object.entries(LATHE_CONTROLLERS)) { const o = el("option", t); o.value = k; cSel.append(o); }
  cSel.value = job.machine.controller ?? "linuxcnc"; cSel.dataset.field = "controller";
  cSel.onchange = () => { job.machine.controller = cSel.value; latheChanged(); };
  cWrap.append(cSel); form.append(cWrap);
  const tWrap = el("label", "刀塔位置"), tSel = el("select");
  for (const [k, t] of [["rear", "後刀塔"], ["front", "前刀塔"]]) { const o = el("option", t); o.value = k; tSel.append(o); }
  tSel.value = job.machine.turret ?? "rear";
  tSel.onchange = () => { job.machine.turret = tSel.value; latheChanged(); };
  tWrap.append(tSel); form.append(tWrap);
  side.append(form);
  const bar = el("div", undefined, "row lathe-add"), post = el("button", "產生 NC", "primary"), download = el("button", "下載 NC"), load = el("button", "載入外部 NC"), check = el("button", "讀回並重跑模擬");
  if(cSel.value==="fanuc")side.append(el("p","可回讀直線輪廓 G71／G70 及直螺紋 G76 的雙行格式。僅供虛擬對照。","lathe-caption"));
  const file = el("input"); file.type = "file"; file.hidden = true; file.accept = ".ngc,.nc,.tap,.txt,.cnc,.gcode";
  check.disabled = !latheNc;
  download.disabled = !latheNc || latheNc !== latheApprovedNc;
  bar.append(post, download, load, check, file); side.append(bar);
  const area = el("textarea", undefined, "lathe-nc");
  area.rows = 14; area.spellcheck = false; area.value = latheNc; area.placeholder = "按「產生 NC」或載入外部 NC；可直接修改後讀回。";
  area.setAttribute("aria-label", "NC 程式");
  const hint = el("p", "修改或載入 NC 後，請讀回並重跑模擬。通過檢查後才能下載。");
  hint.hidden = !latheNc || !download.disabled || !!latheCheck;
  area.oninput = () => {
    setLatheNc(area.value);
    download.disabled = true;
    check.disabled = hint.hidden = !latheNc;
    side.querySelector(".lathe-check, .inspection-card")?.remove();
  };
  side.append(area, hint);
  post.onclick = async () => {
    const ticket = ++latheNcTicket;
    try {
      const out = await nativeCall("post", {project:structuredClone(job),include_report:true});
      if (ticket !== latheNcTicket) return;
      setLatheNc(out.nc, out.export_allowed === true);
      latheCheck=out.report;
      render();
      note(uiText("已產生 {post} NC：{n} 行。", {post: uiText(LATHE_CONTROLLERS[out.post] ?? out.post), n: out.lines}));
    } catch (e) { if (ticket === latheNcTicket) note(uiText("NC 產生失敗：") + e.message, true); }
  };
  download.onclick = () => {
    if (!latheNc || latheNc !== latheApprovedNc || area.value !== latheNc) return;
    const ext = (job.machine.controller ?? "linuxcnc") === "fanuc" ? ".nc" : ".ngc";
    downloadText((job.name || "lathe").replace(/[\\/:*?"<>|]+/g, "-") + ext, latheNc.endsWith("\n") ? latheNc : latheNc + "\n", "text/plain");
  };
  load.onclick = () => file.click();
  file.onchange = async () => {
    const f = file.files[0]; file.value = ""; if (!f) return;
    const ticket = ++latheNcTicket, text = await f.text();
    if (ticket !== latheNcTicket) return;
    setLatheNc(text.replace(/\r\n?/g, "\n")); render(); note(uiText("已載入 ") + f.name);
  };
  check.onclick = async () => {
    const ticket = ++latheNcTicket;
    latheApprovedNc = "";
    download.disabled = true;
    try {
      const nc=latheNc.endsWith("\n") ? latheNc : latheNc+"\n";
      const result = await nativeCall("inspect-summary", {project: structuredClone(job), nc, include_report:true});
      if (ticket !== latheNcTicket) return;
      latheCheck = result;
      if (result.export_allowed === true) latheApprovedNc = latheNc = nc;
      render();
      const rb = latheCheck.readback;
      if (!rb.matches_plan) note(uiText("NC 與刀路有 {n} 處不同。", {n: rb.difference_count}), true);
      else if (!result.export_allowed) note(uiText("NC 未通過檢查，已停用下載。"), true);
      else note(uiText("NC 讀回與刀路一致，最大偏差 {d} mm。", {d: rb.deviation_mm}));
    } catch (e) {
      if (ticket !== latheNcTicket) return;
      latheCheck = null; render(); note(uiText("NC 讀回失敗：") + e.message, true);
    }
  };
  if (!latheCheck) {
    if (!latheNc && !latheStale && latheResult?.inspection_summary) {
      side.append(inspectionCard(latheResult.inspection_summary));
    }
    return;
  }
  const rb = latheCheck.readback, sim = latheCheck.simulation, c = sim.compare;
  const box = el("div", undefined, "lathe-check " + (latheCheck.export_allowed ? "ok" : "bad"));
  box.append(inspectionCard(latheCheck.inspection_summary,{jumpLine(line){
    const start=area.value.split("\n",line-1).reduce((n,s)=>n+s.length+1,0);
    const end=area.value.indexOf("\n",start);
    area.focus();area.setSelectionRange(start,end<0?area.value.length:end);
    area.scrollTop=Math.max(0,(line-4)*(parseFloat(getComputedStyle(area).lineHeight)||16));
  }}));
  box.append(el("strong", !rb.matches_plan ? "讀回與刀路不同" : latheCheck.export_allowed ? "讀回與刀路一致" : "NC 未通過檢查，已停用下載。"));
  const facts = [
    uiText("最大偏差 {d} mm（容許 {t} mm）", {d: rb.deviation_mm, t: rb.tolerance_mm.toFixed(5)}),
    uiText("NC 時間 {nc} 分鐘、刀路 {plan} 分鐘", {nc: latheCheck.minutes.nc.toFixed(2), plan: latheCheck.minutes.plan.toFixed(2)}),
    uiText("重跑模擬：過切 {over} mm、殘料 {left} mm、碰撞 {hits} 處", {over: c.overcut_mm, left: c.left_mm, hits: sim.collision_count}),
  ];
  if (latheCheck.plan_collision_count) facts.push(uiText("原始刀路有 {n} 處碰撞。", {n: latheCheck.plan_collision_count}));
  for(const cycle of rb.cycles??[])facts.push(uiText("第 {line} 行 {cycle} 已展開為 {n} 段運動。",{line:cycle.line,cycle:cycle.code,n:cycle.moves}));
  for (const f of facts) box.append(uiVerbatim(el("p", f)));
  const list = el("ul", undefined, "lathe-notes");
  for (const d of rb.differences) list.append(uiVerbatim(el("li", (d.line ? uiText("第 {line} 行", {line: d.line}) + " " : "") + (d.operation ? d.operation + "：" : "") + d.reason)));
  for (const hit of sim.collisions.slice(0, 8)) list.append(uiVerbatim(el("li", uiText("第 {line} 行：{kind}碰撞於 z {z}、直徑 {d}", {line: hit.line ?? "?", kind: uiText({chuck: "夾頭", headstock:"夾頭側主軸箱", tailstock:"尾座", sub_spindle:"副主軸", holder: "刀桿", rapid: "快速移動切入"}[hit.kind] ?? hit.kind), z: hit.at[0], d: hit.at[1]}))));
  if (sim.collision_count > 8) list.append(el("li", uiText("另有 {n} 處碰撞。", {n: sim.collision_count - 8})));
  for (const w of rb.warnings ?? []) list.append(uiVerbatim(el("li", w)));
  if (list.children.length) box.append(list);
  side.append(box);
}

// ---- Models to lathe jobs ----
async function latheFromModel(file) {
  try {
    let built;
    if (/\.stl$/i.test(file.name)) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = "";
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      built = await nativeCall("import-lathe", {stl_base64: btoa(binary), name: file.name, unit: latheModel.unit, axis: latheModel.axis, front: latheModel.front, tolerance_mm: latheModel.tolerance});
    } else if (/\.(step|stp|igs|iges)$/i.test(file.name)) {
      const bridge = document.querySelector('meta[name="axiscam-step"]');
      if (!bridge) throw Error(uiText("STEP／IGES 需以 START_UI.cmd（或 open-jcam serve）啟動工作台，由內建 Open CASCADE 擷取輪廓；離線頁可用 STL。"));
      const res = await streamFetch("/lathe", {method: "POST", headers: {"X-AxisCAM-Key": bridge.content, "X-AxisCAM-Name": encodeURIComponent(file.name), "X-AxisCAM-Axis": latheModel.axis, "X-AxisCAM-Front": latheModel.front, "X-AxisCAM-Tolerance": String(latheModel.tolerance)}, body: file}, "擷取車削輪廓");
      built = await res.json();
      if (!res.ok) throw Error(built.error || uiText("輪廓擷取失敗"));
    } else throw Error(uiText("請選擇 STL、STEP 或 IGES 模型。"));
    openLathe(built.project, built.project.name + ".lathe.json", {profile: built.profile, warnings: built.warnings});
    latheTab = "stock"; render();
    note(uiText("已由 {name} 建立車床工作：長 {l} mm、最大直徑 {d} mm。", {name: file.name, l: built.profile.length_mm, d: built.profile.max_diameter_mm}) + (built.warnings.length ? uiText("有 {n} 項警告，請檢查。", {n: built.warnings.length}) : ""), built.warnings.length > 0);
  } catch (e) { note(uiText("由模型建立車床工作失敗：") + e.message, true); }
}
