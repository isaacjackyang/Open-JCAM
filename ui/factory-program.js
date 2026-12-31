// Build a fresh operation list. Only geometry-bound resources from the same
// workpiece can follow the model. Projects and their tool libraries stay intact.
function factoryFrames(source, setups, inferred) {
  const known = (source?.setups ?? []).filter(t=>!t.factory_stock_frame);
  const frames = setups.map(s => {
    const match = known.filter(t => t.model_axes.every((a,i) =>
      a.every((x,j) => Math.abs(x-s.model_axes[i][j]) < 1e-7)));
    const old = match.find(t => t.id === s.id) ?? (match.length === 1 ? match[0] : null);
    const aligned = old && old.model_origin_mm.every((v,i)=>Math.abs(v-s.model_origin_mm[i]) < 1e-5);
    // Never silently move a measured work offset to a new CAD datum.
    if ((!aligned && !s.origin_mm) || (!old && !s.wcs)) inferred.push(s.id);
    return {
      id:s.id, model_origin_mm:s.model_origin_mm, model_axes:s.model_axes, escape:"Z",
      origin_mm:s.origin_mm ?? (aligned ? old.origin_mm : [0,0,0]),
      wcs:s.wcs ?? old?.wcs
    };
  });
  for (const frame of frames) {
    frame.wcs ??= [54,55,56,57,58,59].find(n=>!frames.some(s=>s.wcs===n));
  }
  return structuredClone(frames);
}

function factoryProgramBlank(source, project) {
  const saved = source?.inspection_stock;
  if (source?.milling_stock) return false; // already in a material frame
  if (!saved?.min_mm || !saved?.max_mm) {
    const box = millStockBox(project);
    project.inspection_stock = box;
    return true;
  }
  // inspection_stock is always expressed in the *first* operation's frame.
  const first = project.setups[0], previous = millStockSetup(source) ?? first;
  const corners = Array.from({length:8}, (_,k) => modelToSetup(first, setupToModel(previous,
    saved.min_mm.map((v,i) => (k & (1<<i)) ? saved.max_mm[i] : v))));
  const axis = i => corners.map(q=>q[i]);
  const size = saved.max_mm.map((v,i) => v-saved.min_mm[i]);
  const min_mm = [0,1,2].map(i=>Math.min(...axis(i)));
  const max_mm = [0,1,2].map(i=>Math.max(...axis(i)));
  const volume = q => q[0]*q[1]*q[2];
  if (Math.abs(volume(size)-volume(max_mm.map((v,i)=>v-min_mm[i]))) > 1e-6*volume(size))
    throw Error("毛坯方向與裝夾不同，請重新確認方料。");
  project.inspection_stock = {...saved,min_mm,max_mm};
  return false;
}

// A establishes the reference edge while leaving the bottom grip plus a >=1 mm
// separation. B overlaps that cut by 0.2 mm. These are virtual trial margins.
function factoryBoxOps(project, frame, blank, groups, virtual) {
  const {allowance:a,grip,width,height,thickness:t} = blank;
  if (![a,grip,width,height,t].every(x=>Number.isFinite(x)&&x>0) ||
      t+a<=2*grip+2.2 || grip-a+1.2<=0)
    throw Error("方料餘量、夾持與翻面避空不足，請重新安排裝夾。");
  const first=t+a-grip-(blank.profile_gap_mm??1), second=t-first+0.2, depth=frame.id==="A"?first:second;
  const reach=Math.max(first,second,a);
  // At the initial diagonal corner even the plunge must be outside the stock.
  const clear=d=>Math.SQRT2*(d/2-a)>d/2+0.05;
  let tool=rankedCutters(project,["face","rect_profile"],reach,t=>
    !t.corner_radius_mm && t.flute_mm>=reach && clear(t.diameter_mm))[0];
  if(!tool){
    if(project.tool_library_name)throw Error("刀庫缺少可避開方料外角且刃長足夠的平刀。");
    let slot=1;
    while(slot<=toolCapacity(project)&&occupiedTool(project,slot))slot++;
    if(slot>toolCapacity(project))throw Error("沒有空刀位可建立虛擬刀具。");
    const d=Math.max(8,Math.ceil((a+0.1)/(1-1/Math.SQRT2))*2);
    tool=newProjectTool(project,"flat",d,slot);
    tool.cutter_type="end_mill";
    tool.flute_mm=Math.ceil(reach+d/2+1);
    tool.stickout_mm=Math.ceil(reach+Math.max(d,tool.holder_diameter_mm)/2+3);
    project.tools.push(tool);
    virtual.push(tool.id);
  }
  const dia=tool.diameter_mm;
  for(const method of ["face","rect_profile"]){
    const job=newMethod(method), isFace=method==="face";
    job.post=projectPost(project);
    const extra=a+1;
    Object.assign(job.parameters,{dia,floor:0,safe:a+4},isFace?
      {length:width+2*extra,width:height+2*extra,stock_top_mm:a,depth:a,down:Math.min(a,dia/5),step:dia*0.55,face_origin:[-extra,-extra]}:
      {length:width,width:height,offset:"outside",depth,down:Math.min(depth,dia/4),side:0});
    const op={id:frame.id+(isFace?"-face":"-profile"),tool:tool.id,setup:frame.id,job};
    applyToolPreset(project,op,tool);
    project.operations.push(op);
    groups[op.id]=isFace?"面銑":"外形";
  }
}

function factoryAddGroup(project, setup, group, groups, virtual, blank) {
  const {holes,rule,no} = group;
  if (!holes?.length || !["drill","tap"].includes(rule?.kind))
    throw Error("請先核對直孔或攻牙要求。");
  if (rule.kind === "tap") {
    if (!["right","left"].includes(rule.hand) || ![rule.nominal,rule.pitch,rule.pilot,rule.threadDepth]
          .every(n=>Number.isFinite(+n) && +n>0) || Math.abs(rule.nominal-holes[0].dia)>1e-5)
      throw Error("請核對螺紋公稱徑、底孔、螺距、旋向與有效深度。");
    if (projectPost(project)!=="linuxcnc") throw Error("同步攻牙僅支援 LinuxCNC，請另行編程。");
  }
  // Exclude taps of the opposite hand from the existing tool ranking while
  // reserving their physical slots. Restore their original data afterwards.
  const before = project.tools, from = project.operations.length;
  const input = {...project,tools:before.map(t=>
    t.cutter_type==="tap" && (t.handedness ?? "right")!==rule.hand ? {...t,remaining_min:0} : t)};
  // The A-side through drill must break through the *unfaced* reverse stock.
  const working = blank && setup.id==="A" ? holes.map(h=>h.through?{...h,bottom:h.bottom-blank.allowance}:h) : holes;
  const next = shopHoleProcess(input,setup,working,{
    kind:rule.kind,pilot:rule.pilot,pitch:rule.pitch,threadDepth:rule.threadDepth,hand:rule.hand,
    spot:true,ratio:4,peck:1,safe:4+(blank?.allowance??0)
  });
  next.tools.splice(0,before.length,...before);
  for (const tool of next.tools.slice(before.length)) {
    virtual.push(tool.id);
    if (tool.cutter_type==="tap") tool.handedness=rule.hand;
    if (tool.cutter_type==="spot_drill") tool.point_angle_deg=90;
  }
  for (const op of next.operations.slice(from)) groups[op.id] = no;
  return next;
}

function factoryProgramDraft(source,cad,setups,options={}) {
  const blank=setups?.[0]?.blank?.kind==="box" ? setups[0].blank : null;
  if (!setups?.length || (!options.complex && !blank && setups.some(s => !s.groups?.length)))
    throw Error("沒有可預覽的裝夾與孔組。");
  if (blank && (setups.length!==2 || setups[0].id!=="A" || setups[1].id!=="B"))
    throw Error("方料必須先加工 A 面再翻至 B 面。");
  if (!sameCadModel(source?.cad,cad)) source = null;
  // Only full, inlined topology can replace the native mesh cache in WASM.
  const {mesh,...inline} = cad;
  if (mesh && (!mesh.exact_faces || mesh.edges_truncated || mesh.faces!==cad.faces.length ||
      mesh.triangles!==cad.faces.reduce((n,f)=>n+f.triangles_mm.length,0)))
    throw Error("整件規劃需要完整面與邊資料。");
  const inferred_setups=[], groups={}, virtual_tools=[];
  let project = source ? structuredClone(source) : newMillPart(cad.source);
  if (project.machine.model!=="xyz" || project.dual_channels)
    throw Error("此規劃目前只支援三軸銑床。");
  project.project_post = projectPost(project);
  project.cad = inline;
  project.setups = factoryFrames(source,setups,inferred_setups);
  project.operations = [];
  const inferred_stock = factoryProgramBlank(source,project);
  if (blank && (inferred_stock || project.milling_stock))
    throw Error("請按方料實際尺寸確認六面餘量。");
  for (const s of setups) {
    const frame = project.setups.find(t=>t.id===s.id);
    if (blank) factoryBoxOps(project,frame,blank,groups,virtual_tools);
    for (const group of s.groups) {
      try { project = factoryAddGroup(project,frame,group,groups,virtual_tools,blank); }
      catch (e) { throw Error(s.id+" · "+group.no+" · "+e.message); }
    }
  }
  // Keep the shop's original sequence as a separate candidate. Never move a
  // drill before its spot or a tap before its own pilot. Each variant posts
  // and replays from a clean copy, including the whole tool life reservation.
  const grouped=factoryGroupSpots(project.operations);
  if(options.grouped)project.operations=grouped??project.operations;
  if(options.sample)for(const t of project.tools)
    if(virtual_tools.includes(t.id))t.shank_diameter_mm=t.diameter_mm;
  return {project,groups,virtual_tools,inferred_setups,inferred_stock,blank,canGroup:!!grouped&&!options.grouped};
}
async function factoryProgram(source, cad, setups, guard, diagnostics=false, options={}) {
  const {project,groups,virtual_tools,inferred_setups,inferred_stock,blank,canGroup}=
    factoryProgramDraft(source,cad,setups,options);
  checkWorkpieceFile(project);
  const issue = millPostProblem(project, project.project_post);
  if (issue) throw Error(issue);
  const metadata = {groups,virtual_tools,inferred_setups,inferred_stock,blank,guard};
  const result = await nativeCall("factory-program", {project,...metadata,diagnostics});
  // Never treat a diagnostic envelope (even after an earlier setup passed)
  // as a usable program. Discard the entire output chain on failure.
  if(result.verified!==true||result.programs?.length!==setups.length||result.programs.some((p,i)=>
      !p.verified||!p.nc||p.id!==setups[i].id||p.guard?.status==="collision")){
    const failure=Error(result.message||uiText("分面程式未通過防撞檢查。"));
    if(result.guard)failure.diagnostic={guard:result.guard,tools:project.tools};
    throw failure;
  }
  return {project,...metadata,...result,canGroup};
}
