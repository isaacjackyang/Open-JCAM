// Build on a detached project. The only commit point is the preview's Apply button.
const autoStages = {R:"等高降層",M:"投影",C:"中刀清角",S:"小刀等高降層",F:"小刀投影",G:"小刀沿面等距",
  A:"粗後清角",UR:"粗加工",UA:"粗後清角",UM:"中加工",UB:"中後清角",UF:"精加工",UG:"沿面等距精加工"};
function autoStageName(id) {
  const match = /^AUTO\d+-(U[RAMBFG]|[RAMCSFG])(\d*)$/.exec(id);
  return match ? uiText(autoStages[match[1]]) + (match[2] ? " "+match[2] : "") : "";
}
function autoEnvelope(cad, setup) {
  const lo = [Infinity, Infinity, Infinity], hi = lo.map(() => -Infinity);
  const mesh=[], visible=[];
  for (const face of cad.faces) for (const tri of face.triangles_mm) {
    mesh.push(tri.map(point => setup.model_axes.map((axis,i) => {
      const v = axis.reduce((sum,n,j) => sum + n * (point[j] - setup.model_origin_mm[j]),0);
      lo[i] = Math.min(lo[i],v);
      hi[i] = Math.max(hi[i],v);
      return v;
    })));
  }
  if (mesh.length > CAM_METHODS.fields.surface_mesh.maxItems)
    throw Error(uiText("模型超出曲面刀路的三角面上限，請調整匯入弦差。"));
  // Estimate depth from the first hit along the setup axis. A thick base or
  // the reverse side of a closed STL must not trigger deep-pocket machining.
  const n=32, bins=Array.from({length:n*n},()=>[]), projected=[];
  const slot=(v,i)=>Math.max(0,Math.min(n-1,Math.floor(n*(v-lo[i])/(hi[i]-lo[i]))));
  for (const [index,[a,b,c]] of mesh.entries()) {
    const u=b.map((v,i)=>v-a[i]), v=c.map((x,i)=>x-a[i]), det=u[0]*v[1]-u[1]*v[0];
    if (Math.abs(det)<1e-10) continue;
    const record={index,a,u,v,det};
    projected.push(record);
    const x=[a,b,c].map(p=>slot(p[0],0)), y=[a,b,c].map(p=>slot(p[1],1));
    for(let j=Math.min(...y);j<=Math.max(...y);j++)
      for(let i=Math.min(...x);i<=Math.max(...x);i++)bins[j*n+i].push(record);
  }
  if (!projected.length) throw Error(uiText("目前刀軸方向沒有可加工的投影面，請旋轉工件。"));
  let lowest=hi[2];
  function sample(x,y) {
    let z=-Infinity;
    for(const {a,u,v,det} of bins[slot(y,1)*n+slot(x,0)]) {
      const s=((x-a[0])*v[1]-(y-a[1])*v[0])/det, t=(u[0]*(y-a[1])-u[1]*(x-a[0]))/det;
      if(s>=-1e-9 && t>=-1e-9 && s+t<=1+1e-9)z=Math.max(z,a[2]+s*u[2]+t*v[2]);
    }
    if(Number.isFinite(z))lowest=Math.min(lowest,z);
    return z;
  }
  for(let i=0;i<n;i++)for(let j=0;j<n;j++)
    sample(lo[0]+(i+0.5)*(hi[0]-lo[0])/n,lo[1]+(j+0.5)*(hi[1]-lo[1])/n);
  for(const {index,a,u,v} of projected) {
    const [x,y,z]=a.map((w,i)=>w+(u[i]+v[i])/3);
    if(Math.abs(sample(x,y)-z)<1e-7) {
      visible.push(index);
      for(const p of mesh[index])sample(p[0],p[1]);
    }
  }
  return {lo,hi,count:mesh.length,mesh,visible,lowest};
}

// Each geodesic solve needs one connected open patch and a boundary seed.
// Retain original triangle indices so re-planning uses the same CAD geometry.
function autoSurfacePatches({mesh,visible}) {
  const edges=new Map(), links=new Map(visible.map(i=>[i,[]]));
  for(const i of visible) {
    const tri=mesh[i].map(p=>JSON.stringify(p));
    for(let j=0;j<3;j++) {
      const key=[tri[j],tri[(j+1)%3]].sort().join("/");
      if(edges.has(key)) {
        const other=edges.get(key);
        links.get(other).push(i);
        links.get(i).push(other);
      } else edges.set(key,i);
    }
  }
  const seen=new Set(), patches=[];
  for(const i of visible) {
    if(seen.has(i))continue;
    const indices=[i];
    seen.add(i);
    for(const k of indices)for(const neighbour of links.get(k))if(!seen.has(neighbour)){
      indices.push(neighbour);
      seen.add(neighbour);
    }
    const triangles=indices.sort((a,b)=>a-b).map(k=>mesh[k]);
    let seed=null,length=0,peak=-Infinity;
    for(const tri of triangles)for(const p of tri)peak=Math.max(peak,p[2]);
    for(const e of patchEdges(triangles))if(e.count===1) {
      const d=Math.hypot(...e.a.map((x,j)=>x-e.b[j]));
      if(d>length){seed=[e.face,e.side];length=d;}
    }
    if(!seed)throw Error(uiText("找不到開放曲面的起始邊，請改用小刀投影。"));
    patches.push({indices,seed,peak});
  }
  if(!patches.length)throw Error(uiText("找不到開放曲面的起始邊，請改用小刀投影。"));
  return patches.sort((a,b)=>b.peak-a.peak);
}

function autoMachiningProject(base, cad) {
  if (cad.components?.length > 1) throw Error(uiText("請先在場景中指定加工工件，其餘實體轉為治具。"));
  const fresh = !sameCadModel(base.cad,cad);
  if (fresh && base.tool_library_name) throw Error(uiText("請先以此版本更新目前零件模型，再新增刀路。"));
  const part = fresh ? newMillPart(cad.source.replace(/\.(step|stp|igs|iges|stl|cad\.json)$/i,"")) : structuredClone(base);
  if (fresh) {
    part.cad = structuredClone(cad);
    if (base.tools?.length) part.tools = structuredClone(base.tools);
  }
  if (!part.tools.length && !part.tool_library_name) {
    part.tools = structuredClone(CAM_PART.tools);
    part.tool_library_name = uiText("標準銑削刀庫");
  }
  if (isLathe(part.machine.model)) throw Error(uiText("這是定軸銑削零件，請在機台庫選擇銑床。"));
  if (part.milling_stock) throw Error(uiText("已匯入剩料，請使用剩料加工，避免重新開粗。"));
  if (cadRebindPending(part)) throw Error(uiText("請先修正失效的 CAD 參照。"));
  return {part,fresh};
}

async function automaticToolpaths(part, setup, retract, options={}) {
  const cad = part.cad, envelope=autoEnvelope(cad,setup), {lo,hi,count}=envelope;
  const stock = part.inspection_stock ?? {};
  const inferred = !stock.min_mm && !stock.max_mm;
  const reference = part.setups.find(s=>s.id===part.operations[0]?.setup) ?? part.setups[0];
  if ((!inferred || part.operations.length) && setup !== reference)
    throw Error(uiText("已指定方料，請使用方料所屬的第一個裝夾。"));
  // The blank is in setup coordinates. Never move the WCS to fit the grid.
  const min = inferred ? [lo[0],lo[1],Math.min(lo[2],hi[2]-1)] : stock.min_mm;
  const max = inferred ? [hi[0],hi[1],hi[2]+1] : stock.max_mm;
  if (!min || !max || lo.some((n,i)=>n < min[i]-1e-7 || hi[i] > max[i]+1e-7))
    throw Error(uiText("工件超出設定的方料，請檢查定位與毛坯尺寸。"));
  const sx = max[0]-min[0], sy = max[1]-min[1], span = Math.min(sx,sy);
  const top = Math.max(hi[2],max[2]);
  if (inferred) {
    const pitch = Math.max(0.05,Math.max(sx,sy,top-min[2])/100);
    part.inspection_stock = {min_mm:min,max_mm:max,pitch_mm:stock.pitch_mm ?? pitch};
  }
  const depth=top-envelope.lowest;
  function candidates(role) {
    const list=part.tools.filter(t=>(t.role===role || (role==="flat" && t.role==="bull")) && t.diameter_mm<span &&
      t.slot<=toolCapacity(part) && t.flute_mm<=t.stickout_mm)
      .sort((a,b)=>b.diameter_mm-a.diameter_mm || b.flute_mm-a.flute_mm ||
        b.stickout_mm-a.stickout_mm || a.slot-b.slot);
    // Retain the longest assembly at each diameter, including for the
    // smallest tool at the end of the list.
    const sizes=list.filter((t,i)=>!i || t.diameter_mm!==list[i-1].diameter_mm);
    const long=sizes.filter(t=>t.flute_mm>=depth);
    return long.length ? long : sizes;
  }
  const singleMode=options.mode==="single";
  const single=singleMode && part.tools.find(t=>t.id===options.toolId);
  if(singleMode && (!single || !["flat","bull","ball"].includes(single.role) || single.diameter_mm>=span ||
      single.slot>toolCapacity(part) || single.flute_mm>single.stickout_mm))
    throw Error(uiText("請選擇平刀、圓鼻刀或球刀，刀徑須小於毛坯短邊。"));
  const flats=candidates("flat"), flat=flats[0], balls=candidates("ball");
  const ball=singleMode ? (single.role==="ball" ? single : null) : balls[0];
  const lead=single||flat;
  const projection=singleMode ? !!ball : options.projection??true;
  const ballFinish=options.singleFinish==="geodesic" ? "geodesic" : "projection";
  const finish=singleMode ? (ball ? ballFinish : "grid") : options.finish??"projection";
  if (!singleMode && (!flat || (!ball && (projection || finish!=="none"))))
    throw Error(uiText("粗加工需平刀或圓鼻刀，曲面投影需球刀。請檢查刀徑、刃長和刀號。"));
  const deep=depth>=1.25*lead.diameter_mm;
  const corner=!singleMode && (options.corner??deep), small=!singleMode && (options.small??deep);
  const afterRough=!!options.afterRough, afterMiddle=singleMode && !!options.afterMiddle;
  const settings={projection,corner,small,finish,afterRough,afterMiddle,singleMode};
  const area = (hi[0]-lo[0])*(hi[1]-lo[1]);
  const minStep = Math.sqrt(area/4800);
  const fine=singleMode ? ball : balls.filter(t=>t.diameter_mm>=minStep*4).at(-1)??ball;
  const smaller=flats.filter(t=>t.diameter_mm<flat.diameter_mm);
  const midBall=!singleMode && projection && balls.find(t=>t.diameter_mm<ball.diameter_mm-0.002 && t.diameter_mm>=minStep*4);
  const cell = Math.max(0.01,Math.max(sx,sy)/(singleMode && !ball ? 40 : 32));
  const round = n => Math.round(n*10000)/10000;
  const leave = round(Math.min(0.4,lead.diameter_mm*0.08,(singleMode?depth:top-lo[2])*0.25));
  if (leave < 0.003) throw Error(uiText("毛坯沒有足夠的加工餘量，請核對毛坯頂面。"));
  const clearance = Math.max(4,lead.diameter_mm);
  const density = Math.sqrt(count/38400);
  const finishStep = fine && Math.max(0.01, fine.diameter_mm*Math.max(0.1,density), minStep);
  const mediumStep = ball && Math.max(ball.diameter_mm*Math.max(0.22,density),finishStep*1.5);
  if ((fine && finish!=="none" && finishStep>fine.diameter_mm) || (projection && mediumStep>ball.diameter_mm))
    throw Error(uiText("刀徑相對於加工範圍過小，請在刀庫加入較大的球刀。"));
  let n=1;
  while (part.operations.some(o=>o.id.startsWith("AUTO"+n+"-"))) n++;
  const faces = cad.faces.filter(f=>f.triangles_mm.length).map(f=>f.id);
  const ops=[], tools=[], notes=[];
  function add(code,method,tool,params,parent=null) {
    if(part.operations.length+ops.length>=128)throw Error(uiText("工序超過 128 道，請減少工序或改用小刀投影。"));
    const job=newMethod(method);
    // The automatic stages specify their own entry, linking and XY projection rules.
    for(const option of CAM_METHODS.methods[method].options ?? [])delete job.parameters[option];
    Object.assign(job,{post:projectPost(part),cut_direction:"zigzag",zigzag_retract:retract});
    const op={id:"AUTO"+n+"-"+(singleMode?"U":"")+code,setup:setup.id,job};
    assignToolChoice(part,op,{mode:"auto",id:tool.id});
    Object.assign(job.parameters,params);
    if(parent)op.stock_from=parent.id;
    else bindCad(op,"faces",faces,cad);
    ops.push(op);
    tools.push(tool);
    return op;
  }
  const layers=(tool,allow)=>({cell,layer_only:true,side:allow,floor:allow,
    step:round(tool.diameter_mm*0.4),down:Math.min(tool.flute_mm,tool.diameter_mm/2),safe:clearance});
  const safe=clearance+top-hi[2];
  const midLeave=round(leave*(corner||small?0.6:1/3));
  function cleanup(code,parent,prior,next) {
    const allow=round((prior+next)/2);
    if(lead.role==="flat" || lead.role==="bull") {
      // The first reachable scanline can be a full stepover beyond
      // the wall clearance. Keep it inside the corner neighbourhood.
      const step=round(lead.diameter_mm*(code==="A"?0.30:0.18));
      const band=lead.diameter_mm/2+allow+cell/2+step;
      return add(code,"rest_flat",lead,{...layers(lead,allow),corner_band_mm:band,step},parent);
    }
    return add(code,"mesh_rest_corner",lead,{previous_dia:lead.diameter_mm,previous_allow:prior,
      allow,rest_mode:"multi",rest_min:Math.max(0.001,Math.min(0.02,round((prior-allow)/3))),
      surface_step:round(Math.max(minStep,lead.diameter_mm*(code==="A"?0.18:0.12))),safe});
  }
  let grid;
  if(singleMode && ball) {
    const roughStep=Math.max(ball.diameter_mm*0.35,mediumStep*1.4);
    if(roughStep>ball.diameter_mm)throw Error(uiText("刀徑相對於加工範圍過小，請在刀庫加入較大的球刀。"));
    add("R","mesh_steep_shallow",ball,{allow:leave,surface_step:round(roughStep),split_angle:45,
      down:Math.min(ball.flute_mm,ball.diameter_mm*0.35),stock_top_mm:top,safe:clearance});
    if(afterRough)cleanup("A",null,leave,midLeave);
  } else {
    grid=add("R","mesh_rough",lead,{...layers(lead,leave),
      nx:Math.max(2,Math.ceil(sx/cell)),ny:Math.max(2,Math.ceil(sy/cell)),
      grid_origin_mm:[min[0],min[1],top],base:min[2]-top});
    if(afterRough)grid=cleanup("A",grid,leave,midLeave);
    if(singleMode) {
      let middle=add("M","rest_rough",lead,{...layers(lead,midLeave),
        step:round(lead.diameter_mm*0.24)},grid);
      if(afterMiddle)middle=cleanup("B",middle,midLeave,0);
      add("F","rest_flat",lead,{...layers(lead,0),step:round(lead.diameter_mm*0.12),follow_grid:true},middle);
      notes.push(uiText("依高度格分層精修，曲面可能留下階差。"));
    }
  }
  if(projection)add("M","mesh_steep_shallow",ball,{allow:midLeave,
    surface_step:round(mediumStep),safe,split_angle:45});
  if(afterMiddle && ball)cleanup("B",null,midLeave,0);
  if(corner) {
    if(midBall) {
      add("C","mesh_rest_corner",midBall,{previous_dia:ball.diameter_mm,rest_mode:"multi",
        allow:round(leave*0.35),surface_step:round(Math.max(midBall.diameter_mm*0.18,minStep)),safe});
    } else if(smaller.length) {
      grid=add("C","rest_flat",smaller[0],{...layers(smaller[0],round(leave*0.35)),
        corner_band_mm:flat.diameter_mm/2+cell},grid);
    } else notes.push(uiText("缺少較小刀徑，略過中刀清角。"));
  }
  if(small) {
    if(smaller.length)add("S","rest_rough",smaller.at(-1),layers(smaller.at(-1),round(leave*0.15)),grid);
    else notes.push(uiText("缺少較小的平刀或圓鼻刀，略過小刀等高降層。"));
  }
  if(finish!=="none" && finish!=="grid") {
    if(!singleMode && projection && fine.diameter_mm===ball.diameter_mm)notes.push(uiText("投影與精加工共用同徑球刀。"));
    const params={allow:0,surface_step:round(finishStep),safe};
    if(finish==="geodesic") {
      for(const [i,{indices,seed}] of autoSurfacePatches(envelope).entries()) {
        const op=add(i?"G"+(i+1):"G","surface_equidistant",fine,{...params,
          seed_edges:[seed],subdivisions:Math.min(5,Math.floor(Math.sqrt(60000/indices.length)))});
        if(indices.length!==count)op.job.parameters.drive_facets=indices;
      }
    } else add("F","mesh_steep_shallow",fine,{...params,split_angle:45});
  }
  part.operations.push(...ops);
  if (part.material_id) {
    const data = await nativeCall("cutting-data",part);
    for (const [i,row] of data.operations.slice(-ops.length).entries()) {
      const op=ops[i];
      Object.assign(op.job,row.rates);
      if(singleMode) {
        // Preserve stage-specific spacing while respecting material limits.
        const p=op.job.parameters;
        if(row.parameters.down)p.down=Math.min(p.down,row.parameters.down);
        if(!ball && row.parameters.step) {
          const factor={R:1,A:0.8,M:0.65,B:0.5,F:0.35}[op.id.at(-1)];
          p.step=Math.max(0.01,Math.min(p.step,round(row.parameters.step*factor)));
        }
        op.manual_cutting=true;
      } else if (tools[i].role==="flat" || tools[i].role==="bull") Object.assign(op.job.parameters,row.parameters);
      else op.manual_cutting=true;
    }
  }
  return {ops,tools,inferred,min,max,settings,depth,deep,notes};
}

async function autoPlanBatch(part,{ops,tools,notes,settings},plan) {
  // Drop empty optional passes before recalculating the stock chain and trace.
  function omit(i) {
    const [op]=ops.splice(i,1);
    tools.splice(i,1);
    part.operations.splice(part.operations.indexOf(op),1);
    for(const child of ops)if(child.stock_from===op.id)child.stock_from=op.stock_from;
    notes.push(uiText("{stage}沒有可切削的殘料，已略過。",{stage:autoStageName(op.id)}));
  }
  for(;;) {
    let result;
    try { result=await plan(); }
    catch(e) {
      const i=ops.findIndex(o=>o.job.method==="mesh_rest_corner" && o.job.parameters.previous_allow===undefined);
      if(i===-1 || !String(e).includes("no rest material above the minimum thickness"))throw e;
      omit(i);
      continue;
    }
    const reports=result.operations.slice(-ops.length);
    const empty=[];
    for(const [i,r] of reports.entries()) {
      if(r.plan.moves.some(m=>m.kind==="cut"))continue;
      const op=ops[i];
      if(op.job.method==="mesh_rest_corner" || op.job.parameters.corner_band_mm ||
         (!settings.singleMode && op.stock_from))empty.push(i);
      else throw Error(uiText("{stage}沒有可切削區域，請檢查毛坯餘量或刀徑。",{stage:autoStageName(op.id)}));
    }
    if(!empty.length)return {result,reports};
    empty.forEach((i,removed)=>omit(i-removed));
  }
}

function autoMachiningButton(host,cad) {
  const button = projectButton(host,"自動加工",()=>autoMachiningDialog(cad));
  button.classList.add("primary");
  button.title=uiText("依目前定位產生粗加工、中加工與精加工刀路");
}

function autoMachiningDialog(cad) {
  const base = partDraft, ticket = partTicket, revision = cadRevision;
  const initial = autoMachiningProject(base,cad);
  const dialog=el("dialog",undefined,"auto-machining"), header=el("div",undefined,"row"),
    content=el("div",undefined,"auto-layout"), viewer=el("section",undefined,"cad-stage"), panel=el("section"),
    controls=el("div",undefined,"row"), setup=el("select"), turn=el("select"),
    rows=el("div",undefined,"auto-rows"), summary=el("p"), status=el("p"),
    progressHost=el("div"), actions=el("div",undefined,"row actions");
  dialog.setAttribute("aria-label","自動加工");
  header.append(el("h2","自動加工"),uiVerbatim(el("strong",cad.source)));
  dialog.append(header,content,actions);
  content.append(viewer,panel);
  const setupLabel=el("label","裝夾"), turnLabel=el("label","折返方式");
  setupLabel.append(setup); turnLabel.append(turn);
  const setups=initial.part.setups;
  const current=initial.part.operations[0]?.setup ?? cadSelections.get(cad)?.setup ?? cadActiveSetup;
  choices(setup,Object.fromEntries(setups.map(s=>[s.id,s.id+" · G"+s.wcs])),setups.find(s=>s.id===current)?.id??setups[0].id);
  choices(turn,{stay:"不提刀",retract:"提刀"},"stay");
  controls.append(setupLabel,turnLabel);
  const toolRow=el("div",undefined,"row auto-tool-row"), mode=el("select"), cutter=el("select");
  const modeLabel=el("label","刀具模式"), cutterLabel=el("label","全程刀具");
  mode.setAttribute("aria-label","刀具模式");
  cutter.setAttribute("aria-label","全程刀具");
  const library=initial.part.tools.filter(t=>["ball","flat","bull"].includes(t.role) &&
    t.slot<=toolCapacity(initial.part) && t.flute_mm<=t.stickout_mm)
    .sort((a,b)=>a.slot-b.slot);
  choices(mode,{multi:"多刀模式",single:"單刀模式"},library.length===1?"single":"multi");
  for(const t of library) {
    const slot="T"+t.slot;
    const entry=el("option",slot+" · "+uiText(treeToolRoles[t.role])+" Ø"+t.diameter_mm+
      (t.id===slot?"":" · "+t.id));
    entry.value=t.id;
    cutter.append(entry);
  }
  cutter.value=(library.find(t=>t.role==="ball")??library[0])?.id??"";
  modeLabel.append(mode);
  cutterLabel.append(cutter);
  toolRow.append(modeLabel,cutterLabel);
  const stages=el("div",undefined,"auto-options"), finish=el("select"), finishLabel=el("label","精加工");
  const options={}, inputs={};
  for(const [key,title] of [["afterRough","粗後清角"],["projection","投影"],["corner","中刀清角"],
    ["afterMiddle","中後清角"],["small","小刀等高降層"]]) {
    const label=el("label"), box=el("input");
    box.type="checkbox";
    box.checked=key==="projection";
    inputs[key]=box;
    box.onchange=()=>{options[key]=box.checked;calculate();};
    label.append(box,el("span",title));
    stages.append(label);
  }
  finish.setAttribute("aria-label","精加工");
  finishLabel.append(finish);
  function updateMode() {
    const single=mode.value==="single";
    options.mode=mode.value;
    options.toolId=cutter.value;
    cutterLabel.hidden=!single;
    for(const key of ["projection","corner","small"])inputs[key].parentElement.hidden=single;
    inputs.afterMiddle.parentElement.hidden=!single;
    finishLabel.hidden=single && library.find(t=>t.id===cutter.value)?.role!=="ball";
    if(single)choices(finish,{projection:"投影",geodesic:"沿面等距"},options.singleFinish??"projection");
    else choices(finish,{projection:"小刀投影",geodesic:"小刀沿面等距",none:"不精加工"},options.finish??"projection");
    for(const [key,box] of Object.entries(inputs))box.checked=options[key]??(key==="projection");
  }
  updateMode();
  mode.onchange=cutter.onchange=()=>{updateMode();calculate();};
  finish.onchange=()=>{options[mode.value==="single"?"singleFinish":"finish"]=finish.value;calculate();};
  const fields=[setup,turn,mode,cutter,finish,...Object.values(inputs)];
  status.setAttribute("role","status");
  panel.append(controls,toolRow,summary,stages,finishLabel,rows,progressHost,status,
    el("p","僅規劃目前刀軸可達的上表面。側壁、倒扣與孔位請另行檢查。","editor-hint"));
  actions.append(el("span",initial.fresh?"套用後建立新工件專案。":"套用後追加工序，保留原有刀路。"));
  projectButton(actions,"取消",()=>dialog.close());
  const apply=el("button","套用工序","primary");
  apply.disabled=true;
  actions.append(apply);
  byId("content").append(dialog);
  dialog.showModal();
  const view=cadPicker(viewer,cad,"view",[],()=>{},cadCameras.get(cad)?.(),(initial.part.scene_objects??[]).map(sceneFace));
  const valid=()=>dialog.open && dialog.isConnected && ticket===partTicket && revision===cadRevision && base===partDraft;
  const mm=n=>Number(n.toFixed(4));
  let progress;
  dialog.onclose=()=>{progress?.fail();dialog.remove();};
  async function calculate() {
    for(const field of fields)field.disabled=true;
    apply.disabled=true;
    apply.onclick=null;
    apply.textContent=uiText("套用工序");
    status.textContent=summary.textContent="";
    rows.replaceChildren();view.setPaths([]);
    progressHost.replaceChildren();progress=progressPanel(progressHost);
    progress.step("準備加工幾何",0,3);
    try {
      const {part,fresh}=autoMachiningProject(base,cad);
      const selected=part.setups.find(s=>s.id===setup.value);
      const batch=await automaticToolpaths(part,selected,turn.value==="retract",options);
      const {ops,tools,inferred,min,max,settings,depth,deep,notes}=batch;
      for(const [key,box] of Object.entries(inputs))box.checked=settings[key];
      if(!valid())return;
      summary.textContent=uiText(inferred?"推算方料 {size} mm · 頂面加料 1 mm":"指定方料 {size} mm",
        {size:max.map((v,i)=>mm(v-min[i])).join(" × ")});
      summary.append(el("span",uiText(deep?"深件，估計切深 {depth} mm":"估計切深 {depth} mm",{depth:mm(depth)}),"auto-depth"));
      const {result,reports}=await autoPlanBatch(part,batch,()=>timedPlan("auto-machining",part,progress,1,3));
      if(!valid())return;
      const short=[...new Set(tools.filter(t=>t.flute_mm<depth).map(t=>"T"+t.slot))];
      if(short.length)notes.push(uiText("{tools} 刃長小於估計切深，請核對刀桿與刀柄間隙。",{tools:short.join("、")}));
      const buttons=ops.map((op,i)=>{
        const report=reports[i], p=report.job.parameters, tool=tools[i];
        const button=projectButton(rows,autoStageName(op.id),()=>{
          buttons.forEach((b,k)=>b.setAttribute("aria-pressed",String(k===i)));
          view.setPaths(operationPaths(part,result,op));
        });
        button.replaceChildren(el("strong",autoStageName(op.id)),el("span","T"+tool.slot+" · "+uiText(treeToolRoles[tool.role])+" Ø"+tool.diameter_mm),
          el("small",uiText("留量 {allow} mm · 道距 {step} mm",{allow:mm(p.allow??p.floor),step:mm(p.surface_step??p.step)})),
          el("small",p.down?uiText("降深 {down} mm",{down:mm(p.down)}):uiText("{count} 個刀位",{count:report.plan.moves.length})));
        return button;
      });
      buttons[0].click();
      progress.step("檢查機台與治具干涉",2,3);
      const audit=await nativeCall("simulate",part);
      if(!valid())return;
      if(audit.issues.length)throw Error(uiText("整件檢查發現 {count} 處干涉，請先檢查刀具與裝夾。",{count:audit.issues.length})+" "+JSON.stringify(audit.issues[0]).slice(0,200));
      progress.done("刀路已計算");
      status.className="editor-hint";
      status.textContent=uiText(audit.coverage?.pairs?.length?"已檢查設定的機件配對。":"機件碰撞配對未配置。");
      if(reports.some(r=>r.plan.fixture_routing?.skipped_cut_spans))status.textContent+=" "+uiText("治具遮蔽處仍有剩料。");
      status.textContent+=" "+notes.join(" ");
      apply.textContent=uiText("套用 {count} 道工序",{count:ops.length});
      apply.disabled=false;
      apply.onclick=()=>{
        if(!valid()){dialog.close();return;}
        const index=part.operations.length-ops.length;
        toolpathPlans.set(part,{ticket:ticket+1,result});
        treeCollapsed.delete("setup:"+selected.id);
        if(fresh) {
          if(!replaceWorkpiece(part,"cad",undefined,false))return;
        } else {
          treeSelection={kind:"op",index};
          cadTwinMode=false;openPart(part,index,"cad");
        }
        dialog.close();
        note(uiText("已加入 {count} 道工序。請模擬並核對剩料。",{count:ops.length}));
      };
    } catch(e) {
      progress.fail();
      status.className="error";
      status.textContent=e.message;
    } finally {
      if(valid())for(const field of fields)field.disabled=false;
    }
  }
  setup.onchange=turn.onchange=calculate;
  calculate();
}
