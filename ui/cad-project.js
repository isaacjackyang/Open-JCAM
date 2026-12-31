// CAD geometry remains attached to a revision until a new selection is explicitly applied.
const cadModes = {
  mesh_radial: "faces",
  mesh_spiral: "faces",
  mesh_trace: "faces",
  mesh_steep_shallow: "faces",
  mesh_rest_corner: "faces",
  mesh_rough: "faces",
  mesh_adaptive: "faces",
  surface_equidistant: "faces",
  mesh_scallop: "faces",
  native_ball_uv: "faces",
  face: "faces",
  engrave: "edge",
  chamfer: "boundary_edges",
  deburr: "boundary_edges",
  poly_profile: "boundary_edges",
  poly_pocket: "boundary_edges",
  spot: "hole_edges",
  drill: "hole_edges",
  peck: "hole_edges",
  chip_break: "hole_edges",
  ream: "hole_edges",
  bore: "hole_edges",
  counterbore: "hole_edges",
  enlarge: "hole_edges",
  countersink: "hole_edges",
  helix_bore: "hole_edges",
  thread_mill: "hole_edges",
  tap: "hole_edges",
};
// Methods whose tool diameter equals the picked hole: the drill cuts the hole itself.
const cadDrillSized = new Set(["drill", "peck", "chip_break"]);
const cadFixedOpening = new Set(["ream","bore","counterbore","enlarge"]);
// Methods whose finished diameter comes from the picked hole opening.
const cadOpeningSized = new Set([...cadFixedOpening, "countersink", "helix_bore"]);
function suggestHoleTool(part,job,choice,cad,ids) {
  const key=job.method, circle=cad.edges.find(e=>e.id===ids[0])?.circle;
  if(!circle)return;
  const diameter=2*circle.radius_mm;
  if(cadOpeningSized.has(key))job.parameters.hole_dia=diameter;
  if(choice.manualEdited || choice.libraryPicked ||
      !(cadDrillSized.has(key) || cadFixedOpening.has(key) || key==="countersink"))return;
  if(choice.mode==="auto"){
    const fits=t=>key==="countersink" ? t.diameter_mm>=diameter : Math.abs(t.diameter_mm-diameter)<1e-6;
    const candidates=rankedCutters(part,[key],job.parameters.depth??0,fits);
    if(candidates.some(t=>t.id===choice.id))return;
    if(candidates.length){choice.id=candidates[0].id;return;}
    // No matching magazine tool. Show a proposed manual tool before calculation.
    choice.mode="manual";
  }
  choice.dia=String(diameter);
  choice.slot=String(suggestedToolNumber(part,choice.role,diameter,choice,key));
}
// Parameters the engine recomputes from the picked geometry.
function cadDerivedField(key, k) {
  return (key === "face" && (k === "length" || k === "width" || k === "depth")) ||
    (cadOpeningSized.has(key) && k === "hole_dia");
}
function cadHint(key, mode) {
  if (key === "native_ball_uv") return "原生五軸精修一次可選取一個面。";
  if (key === "face") return "點選要銑平的水平面，可複選。面銑範圍取選面的 XY 外框，深度量到選面高度，裝夾 Z0 須在毛坯頂面。";
  if (key === "chamfer" || key === "deburr") return "依序點選位於裝夾 Z0 的相連稜邊，可為開放或封閉邊鏈。";
  if (mode === "hole_edges") return cadOpeningSized.has(key)
    ? "選擇裝夾 XY 平面上的完整圓邊，以圓心設定孔位，完成孔徑取自所選圓邊；多個孔須同徑。"
    : cadDrillSized.has(key)
      ? "選擇裝夾 XY 平面上的完整圓邊，以圓心設定孔位。鑽頭直徑須與圓孔相同，鑽深由工序指定。"
      : "選擇裝夾 XY 平面上的完整圓邊，以圓心設定孔位。刀徑、孔徑與深度由工序指定。";
  return ({
    faces: "在中央 3D 視圖點選要加工的面，可複選。",
    edge: "在中央 3D 視圖點選一條加工邊。",
    boundary_edges: "依序點選構成外框的邊；口袋可再新增島邊界。",
  })[mode];
}
let cadDeflection = 0.05, cadStlUnit = "mm";
let cadModel = null,
  cadRevision = 0;
function cadIds(op, mode) {
  return mode === "edge" ? (op.edge ? [op.edge] : []) : op[mode] || [];
}
function staleCad(op, cad) {
  return !!op?.geometry_rebind_required || (
    !!op?.source_sha256 &&
    (op.source_sha256 !== cad?.sha256 ||
      (op.source_deflection_mm !== undefined &&
        op.source_deflection_mm !== cad?.deflection_mm))
  );
}
function bindCad(op, mode, ids, cad) {
  if (mode === "edge") {
    if (ids.length) op.edge = ids[0];
    else delete op.edge;
  } else if (ids.length) op[mode] = [...ids];
  else delete op[mode];
  op.source_sha256 = cad.sha256;
  if (ids.length) delete op.geometry_rebind_required;
  if (op.job?.method !== "native_ball_uv") op.source_deflection_mm = cad.deflection_mm;
}
function modelBounds(cad) {
  const lo = [Infinity, Infinity, Infinity],
    hi = lo.map(() => -Infinity);
  for (const f of cad.faces)
    for (const tri of f.triangles_mm)
      for (const q of tri)
        for (let i = 0; i < 3; i++) {
          lo[i] = Math.min(lo[i], q[i]);
          hi[i] = Math.max(hi[i], q[i]);
        }
  return { lo, hi };
}
// Compare like-for-like geometry before stock removal. The cap test mirrors
// access.rs, but the final verdict always comes from the actual path inspection.
function autoToolReach(tool, depth) {
  if (tool.flute_mm < depth) return 0;
  return tool.flute_mm > depth + tool.diameter_mm/2 &&
    tool.stickout_mm > depth + tool.holder_diameter_mm/2 ? 2 : 1;
}
function rankedCutters(part, methods, depth, accept=()=>true) {
  const cap=toolCapacity(part);
  return part.tools.filter(t=>t.slot+(t.occupied_slots??1)-1<=cap && t.remaining_min!==0 &&
    t.flute_mm<=t.stickout_mm && accept(t) && methods.every(key=>cutterFitsMethod(t,key)))
    .map(tool=>({
      tool,
      reach:autoToolReach(tool,typeof depth==="function" ? depth(tool) : depth),
      material:!!toolPresetFor(tool,part.material_id),
    }))
    .sort((a,b)=>b.reach-a.reach || b.tool.diameter_mm-a.tool.diameter_mm ||
      b.material-a.material || !!b.tool.cutter_type-!!a.tool.cutter_type ||
      (b.tool.remaining_min??0)-(a.tool.remaining_min??0) ||
      b.tool.flute_mm-a.tool.flute_mm || b.tool.stickout_mm-a.tool.stickout_mm ||
      a.tool.slot-b.tool.slot)
    .map(r=>r.tool);
}
function autoCutterDetails(tool,op,report,usedPreset) {
  const details=["T"+tool.slot+" "+cutterName(tool)+" Ø"+tool.diameter_mm];
  if (report?.requested_tool && report.requested_tool!==report.tool)
    details.push(uiText("替代 {id}",{id:report.requested_tool}));
  if (usedPreset)details.push(uiText("已套用材料配方"));
  if (report?.remaining_after_min!=null)
    details.push(uiText("加工後剩餘 {n} min",{n:+report.remaining_after_min.toFixed(3)}));
  const job=report?.job??op.job;
  const feed=toolpathFeedKind(job.method)==="entry" ? job.entry_feed_mm_min : job.feed_mm_min;
  details.push("S"+job.spindle_rpm+" · F"+(+feed.toFixed(3)));
  return details.join(" · ");
}
function availableTool(part, job, depth=job.parameters.depth??0, managed=!!part.tool_library_name) {
  const spec = CAM_METHODS.methods[job.method],
    dia =
      job.parameters.dia ??
      job.parameters.prepared?.diameter ??
      job.parameters.hole_dia ??
      4;
  const match=rankedCutters(part,[job.method],depth,
    t=>t.role===spec.tool_role && Math.abs(t.diameter_mm-dia)<1e-6)[0];
  if (match) return match;
  if(managed || part.tool_library_name)
    throw Error(uiText("找不到可用的{role} Ø{dia} mm，請檢查刀型、刀位與剩餘壽命。",
      {role:uiText(treeToolRoles[spec.tool_role]),dia}));
  let slot=1;
  while(slot<=toolCapacity(part) && occupiedTool(part,slot))slot++;
  if(slot>toolCapacity(part))throw Error(uiText("沒有空刀位可建立虛擬刀具。"));
  const tool = newProjectTool(part,spec.tool_role,dia,slot);
  part.tools.push(tool);
  return tool;
}
function newProjectTool(part,role,dia,slot) {
  let id = "T" + slot;
  while (part.tools.some((t) => t.id === id)) id += "a";
  return {
    id,
    slot,
    role,
    diameter_mm: dia,
    flute_mm: 8,
    stickout_mm: 18,
    holder_diameter_mm: 16,
    holder_length_mm: 24,
  };
}
// Derive picked-geometry parameters (origin, pattern centre, grid, seed edges) for a CAD-bound job.
function prepareCadJob(cad, s, key, job, ids, setOrigin) {
  const mode = cadModes[key],
    p = job.parameters,
    { lo, hi } = modelBounds(cad);
  if (setOrigin) {
    const first =
      mode === "faces" ? null : cad.edges.find((e) => e.id === ids[0]);
    s.model_origin_mm = [
      lo[0],
      lo[1],
      first ? first.points_mm[0][2] : hi[2],
    ];
  }
  const local = (q) =>
    s.model_axes.map((axis) =>
      axis.reduce(
        (sum, n, i) => sum + n * (q[i] - s.model_origin_mm[i]),
        0,
      ),
    );
  const faceById = new Map(cad.faces.map((f) => [f.id, f]));
  const patch =
    mode === "faces"
      ? ids.flatMap((id) => faceById.get(id).triangles_mm)
      : [];
  if (p.pattern_center) {
    const a = [Infinity, Infinity],
      b = [-Infinity, -Infinity];
    for (const t of patch)
      for (const v of t) {
        const q = local(v);
        for (let i = 0; i < 2; i++) {
          a[i] = Math.min(a[i], q[i]);
          b[i] = Math.max(b[i], q[i]);
        }
      }
    p.pattern_center = a.map((n, i) => (n + b[i]) / 2);
  }
  if ((key === "mesh_rough" || key === "mesh_adaptive") && !p.grid_origin_mm) {
    const min = [Infinity, Infinity, Infinity],
      max = min.map(() => -Infinity);
    for (const f of cad.faces)
      for (const t of f.triangles_mm)
        for (const v of t) {
          const q = local(v);
          for (let k = 0; k < 3; k++) {
            min[k] = Math.min(min[k], q[k]);
            max[k] = Math.max(max[k], q[k]);
          }
        }
    if (min[0] < -1e-6 || min[1] < -1e-6 || max[2] > 1e-6)
      throw Error(
        "網格開粗需要毛坯左下角為 XY 原點、頂面為 Z0。請調整裝夾。",
      );
    p.cell = Math.max(p.cell, max[0] / 48, max[1] / 48);
    p.nx = Math.max(2, Math.ceil(max[0] / p.cell));
    p.ny = Math.max(2, Math.ceil(max[1] / p.cell));
    p.base = Math.min(-0.001, min[2]);
  }
  if (p.seed_edges) {
    const seen = new Map();
    for (const [i, t] of patch.entries())
      for (let j = 0; j < 3; j++) {
        const id = [t[j], t[(j + 1) % 3]]
          .map((q) => q.map((n) => n.toFixed(7)).join(","))
          .sort()
          .join("|");
        seen.set(id, seen.has(id) ? null : [i, j]);
      }
    const seed = [...seen.values()].find(Boolean);
    if (!seed) throw Error("沿面加工需要具有開放邊界的選面。");
    p.seed_edges = [seed];
  }
  if (p.poly_islands) p.poly_islands = [];
  if (key === "face") {
    const a = [Infinity, Infinity], b = [-Infinity, -Infinity];
    let level = null;
    for (const t of patch)
      for (const v of t) {
        const q = local(v);
        level ??= q[2];
        if (Math.abs(q[2] - level) > 1e-4) throw Error("面銑只能選取垂直於裝夾 Z 軸的平面。");
        for (let i = 0; i < 2; i++) { a[i] = Math.min(a[i], q[i]); b[i] = Math.max(b[i], q[i]); }
      }
    if (!(level < -1e-6)) throw Error("所選平面位於裝夾 Z0。請將裝夾 Z0 設在毛坯頂面，面銑會向下銑到選面。");
    p.length = b[0] - a[0];
    p.width = b[1] - a[1];
    p.depth = -level;
  }
  if (mode === "hole_edges") {
    const circle = cad.edges.find((e) => e.id === ids[0]).circle;
    if (circle && cadDrillSized.has(key)) p.dia = 2 * circle.radius_mm;
    if (circle && cadOpeningSized.has(key)) {
      p.hole_dia = 2 * circle.radius_mm;
      // Keep an editable pilot smaller than the picked opening.
      if (p.pilot !== undefined && p.pilot >= p.hole_dia)
        p.pilot = +(p.hole_dia * ({ream: 0.97, bore: 0.9, enlarge: 0.9}[key] ?? 0.5)).toFixed(3);
    }
  }
}
function canPrepareNativeFace(cad) {
  return ["step_topology", "iges_topology"].includes(cad?.kind) &&
    !!(cad.exchange_base64 || cad.exchange_asset_sha256) && !!document.querySelector('meta[name="axiscam-step"]');
}
const nativeCavityErrors = {
  "concave native finishing requires the selected tool assembly": "凹面精修需要指定刀具組件。",
  "ball radius and allowances exceed the concave face radius": "球刀半徑加留量超出凹面半徑。",
  "native cavity machining requires stickout at least the ball diameter": "凹面精修的刀具伸出量需至少等於球刀直徑。",
  "native cavity ball cutter requires flute length at least the ball diameter": "凹面精修的球刀刃長需至少等於球刀直徑。",
  "native cavity ball clearance is blocked by the source model": "球刀會碰到原始模型。",
  "native cavity cutter and shank clearance is blocked by the source model": "刀刃或刀桿會碰到原始模型。",
  "native cavity holder clearance is blocked by the source model": "刀柄會碰到原始模型。",
  "native cavity clearance exceeds the calculation budget": "凹面精修的間隙檢查超出計算上限。",
  "native cavity park height must clear the rotating workpiece and axial approach": "停機位置的 Z 高度需避開旋轉工件，並高於進退刀點。",
  "native cavity tool assembly changed; prepare this face again": "刀具組件已變更，請重新計算原生面刀路。",
  "native cavity machining requires axial Z escape": "凹面精修需沿機床 Z 軸退避。",
  "native ball finishing requires an exterior approach toward setup +Z across the patch": "這個曲面無法沿法線朝裝夾 +Z 進退刀。",
  "native tool axis must face setup +Z": "刀軸需朝裝夾 +Z 進退刀。",
  "native axis search requires the selected tool assembly": "搜尋替代刀軸需要指定刀具組件。",
  "machine travel changed; prepare this native face again": "機台行程、旋轉中心或停機位置已變更，請重新計算原生刀路。",
  "native axis search requires a verified tool assembly": "請重新計算並驗證搜尋替代刀軸的刀具組件。",
  "native tool axis does not keep contact on the ball end": "所選刀軸無法讓球頭保持切削接觸。",
  "native side exits require verified remaining stock or imported milling stock": "側移進退刀需要匯入三維剩料或承接已驗證的前序刀路。",
  "native side exit intersects remaining stock; clear the access channel first": "側移進退刀與剩料相交，請先清除通道的材料。",
  "native side exit search requires alternate axes and machine travel": "側移進退刀需要啟用替代刀軸搜尋並設定機台行程。",
  "native link axis search requires enabled side exit search": "進退刀途中換姿需要啟用側移進退刀搜尋。",
  "native fixture axis search requires alternate axes and machine travel": "治具刀軸搜尋需要啟用替代刀軸並設定 A／C 機台行程。",
  "native scene fixtures changed; prepare this face again": "場景治具或安全間距已變更，請重新計算原生面刀路。",
  "native side exit route enters fixture or machine clearance": "側移刀路進入治具或機件的安全間距。",
};
function nativeFaceError(message) {
  const blocked = /^native axis search found no safe direction for row (\d+)$/.exec(message);
  return blocked ? uiText("第 {row} 道刀路找不到符合間隙與機台行程的刀軸。", {row:blocked[1]}) : uiText(nativeCavityErrors[message] ?? message);
}
function nativeMachineTravel(machine, setup) {
  return {origin_mm:setup.origin_mm, pivot_mm:machine.pivot_mm, limits:machine.limits, park:machine.park};
}
function nativeSceneBounds(part, setup) {
  return (part.scene_objects ?? []).filter(obj => obj.role === "fixture").map(obj => {
    const pad = (part.fixture_avoidance?.clearance_mm ?? 2) + (obj.tolerance_mm ?? 0);
    const corners = Array.from({length:8}, (_,i) => {
      const corner = [0,1,2].map(k => ((i >> k) & 1 ? obj.max_mm : obj.min_mm)[k]);
      return modelToSetup(setup,scenePoint(obj,corner));
    });
    return [Math.min,Math.max].map((extreme,side) =>
      [0,1,2].map(k => extreme(...corners.map(point => point[k])) + (side === 0 ? -pad : pad)));
  });
}
async function prepareNativeFace(cad, setup, ids, job, tool, part, restAxial = false, signal) {
  if (!canPrepareNativeFace(cad)) throw Error(uiText("請從本機工作台開啟原始 STEP 或 IGES，才能準備原生面刀路。"));
  if (ids.length !== 1) throw Error(uiText("原生五軸精修一次可選取一個面。"));
  const p = job.parameters;
  const token = document.querySelector('meta[name="axiscam-step"]').content;
  const request = {asset_sha256:cad.sha256, source_name:cad.source, face:ids[0], exchange_base64:cad.exchange_base64,
    exchange_placement:cad.exchange_placement, model_axes:setup.model_axes, model_origin_mm:setup.model_origin_mm,
    dia:p.dia, step:p.native_step_mm, allow:p.allow, chord:p.chord, safe:p.safe,
    axis_search:p.native_source.axis_search ?? false, rest_axial:restAxial,
    link_search:p.native_source.link_search ?? false, link_side_mm:p.native_source.link_side_mm ?? 20,
    link_max_turns:p.native_source.link_max_turns ?? 1, link_axis_search:p.native_source.link_axis_search ?? false};
  if (tool) request.tool_assembly = {stickout_mm:tool.stickout_mm, holder_diameter_mm:tool.holder_diameter_mm,
    holder_length_mm:tool.holder_length_mm};
  if (request.axis_search && part.machine.model === "xyzac") request.machine_travel = nativeMachineTravel(part.machine, setup);
  if (Array.isArray(p.native_source.fixture_bounds_mm)) request.fixture_bounds_mm = nativeSceneBounds(part,setup);
  const response = await streamFetch("/prepare-native-face", {method:"POST", signal, headers:{"X-AxisCAM-Key":token, "Content-Type":"application/json"}, body:JSON.stringify(request)}, "準備原生面刀路");
  const result = await response.json();
  if (!response.ok) throw Error(nativeFaceError(result.error));
  job.parameters = result.job.parameters;
}
async function refreshNativeMachineTravel(part, fixturesOnly = false, signal) {
  if (part.machine.model !== "xyzac") return;
  for (const op of part.operations) {
    if (op.job.method !== "native_ball_uv" || !op.job.parameters.native_source.axis_search) continue;
    const setup = part.setups.find(s => s.id === op.setup), tool = part.tools.find(t => t.id === op.tool);
    const current = nativeMachineTravel(part.machine, setup);
    const {machine_travel:previous, fixture_bounds_mm:fixtures} = op.job.parameters.native_source;
    const changedTravel = !previous || Object.entries(current).some(([k,v]) => JSON.stringify(v) !== JSON.stringify(previous[k]));
    const changedFixtures = Array.isArray(fixtures) && JSON.stringify(fixtures) !== JSON.stringify(nativeSceneBounds(part,setup));
    if ((!fixturesOnly && changedTravel) || changedFixtures) {
      await prepareNativeFace(part.cad, setup, op.faces ?? [], op.job, tool, part, op.voxel_rest === true, signal);
    }
  }
}
// STL topology is built by the native engine (local workbench) or the same Rust code
// (WebAssembly in the offline page); the page only transfers the file bytes.
async function stlCad(file, unit) {
  const bridge = document.querySelector('meta[name="axiscam-step"]');
  if (bridge) {
    const res = await streamFetch("/stl", {method: "POST", headers: {"X-AxisCAM-Key": bridge.content, "X-AxisCAM-Unit": unit, "X-AxisCAM-Name": encodeURIComponent(file.name)}, body: file}, "匯入 STL");
    const imported = await res.json();
    if (!res.ok) throw Error(imported.error || "STL 匯入失敗");
    return imported;
  }
  if (file.size > 20e6) throw Error(uiText("此 STL 超過離線頁的 20 MB 上限。大型 STL（數百 MB 至數 GB）請用桌面工作台 START_UI.cmd（或 open-jcam serve） 開啟，由原生引擎匯入與加工。"));
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  try {
    return await nativeCall("import-stl", {stl_base64: btoa(binary), source: file.name, unit});
  } catch (e) {
    if (/exceeds \d+ facets/.test(e.message)) throw Error(uiText("此 STL 超過離線頁的 20000 面上限。大型 STL 請用桌面工作台 START_UI.cmd（或 open-jcam serve） 開啟，由原生引擎匯入與加工。"));
    throw e;
  }
}
// The CAD view draws this setup's work coordinate system at its true position.
let cadActiveSetup = null;
function cadWorkFrame(cad) {
  const part = partDraft;
  if (!part?.cad || cad.sha256 !== part.cad.sha256) return null;
  const s = part.setups.find(x => x.id === cadActiveSetup) ?? part.setups[0];
  return s ? {label: "G" + s.wcs + " · " + s.id, origin: s.model_origin_mm, axes: s.model_axes} : null;
}
const cadSelections = new WeakMap();
const cadCameras = new WeakMap();
function cadRevisionButton(host,cad,revision){
  const replace=projectButton(host,"以此版本更新目前零件模型",async()=>{
    const ticket=partTicket;
    replace.disabled=true;
    note(uiText("正在比對新版 CAD 幾何…"));
    try{
      const update=await rebindCadRevision(partDraft,cad);
      if(!replace.isConnected||revision!==cadRevision||ticket!==partTicket)return;
      const turning=isLathe(update.part.machine.model);
      openPart(update.part,partSelected,turning?"cad":"operations");
      note(turning?uiText("模型已更新。已有車削輪廓保留原尺寸，請重新選取需要修改的母線。"):cadRebindSummary(update));
    }catch(e){if(replace.isConnected)note(e.message,true);}
    finally{replace.disabled=false;}
  });
}
// Methods listed under their family (2.5D, holes, roughing, surfaces, multi-axis, turning).
function groupedMethodChoices(select, keys, current) {
  select.replaceChildren();
  const groups = new Map();
  for (const k of keys) {
    const spec = CAM_METHODS.methods[k];
    if (!groups.has(spec.family)) {
      const g = document.createElement("optgroup");
      g.label = CAM_METHODS.families[spec.family - 1] ?? "";
      groups.set(spec.family, g);
      select.append(g);
    }
    const o = el("option", spec.label);
    o.value = k;
    groups.get(spec.family).append(o);
  }
  select.value = keys.includes(current) ? current : keys[0];
}
// An explicit pane choice survives redraws of the same selection, without carrying
// another workpiece's inspector into a freshly opened model.
const cadDrawerState = new WeakMap();
function cadWorkspace(host) {
  // Viewport commands sit on top of the viewport column; the page itself does not scroll.
  const toolbarMain=el("div",undefined,"row cad-actions");
  const managed=!!partDraft.tool_library_name || isLathe(partDraft.machine.model);
  const noModel=el("button",managed?"設定專案毛坯":"從虛擬毛坯開始");
  noModel.onclick=()=>{try{if(managed){switchProjectStage("setup");const stock=document.querySelector("#content .project-stock");if(stock){stock.open=true;stock.scrollIntoView();}}else newStockPart();}catch(e){note(e.message,true);}};
  const stl=el("label","STL 單位"),unit=el("select");choices(unit,{mm:"毫米",inch:"英吋"},cadStlUnit);unit.setAttribute("aria-label","STL 長度單位");unit.onchange=()=>{cadStlUnit=unit.value;};stl.append(unit);stl.className="stl-unit";
  const layout=el("div",undefined,"cad-layout"), stage=el("section",undefined,"cad-stage"), inspector=el("section",undefined,"cad-inspector");
  host.append(layout);layout.append(stage,inspector);stage.append(toolbarMain);host=inspector;
  const switcher=projectButton(toolbarMain,sceneMode?"返回加工幾何":"場景物件與治具",()=>{sceneMode=!sceneMode;render();});
  switcher.setAttribute("aria-pressed",String(sceneMode));
  cadActiveSetup=null;
  if(sceneMode){fixtureScene(stage,inspector);return;}
  const matchingModel = !cadModel || sameCadModel(cadModel, partDraft.cad);
  const treePanel=el("aside",undefined,"cam-tree");
  layout.classList.add("with-tree");layout.prepend(treePanel);
  if(!cadTwinMode){
    const tabs=el("nav",undefined,"cad-drawers");
    tabs.setAttribute("aria-label","工作區");
    const part=partDraft, selection=treeSelection, remembered=cadDrawerState.get(part);
    const panes=[["view","模型視圖",stage],["tree","特徵樹",treePanel],["settings","加工參數",inspector]];
    function show(key){
      cadDrawerState.set(part,{key,selection});
      layout.dataset.drawer=key;
      for(const b of tabs.children)b.setAttribute("aria-pressed",String(b.dataset.drawer===key));
      if(key==="tree")requestAnimationFrame(()=>{
        // The drawer is created before its rows. Also wait for translated labels.
        if(layout.isConnected && layout.dataset.drawer==="tree" && !treePanel.querySelector(".tree-row:focus")){
          treePanel.querySelector('.tree-row[tabindex="0"]:not([hidden])')?.scrollIntoView({block:"center",container:"nearest"});
        }
      });
    }
    for(const [key,label,panel] of panes){
      const button=projectButton(tabs,label,()=>show(key));
      button.dataset.drawer=key;
      panel.id="cad-pane-"+key;
      button.setAttribute("aria-controls",panel.id);
    }
    tabs.onkeydown=e=>{
      if(e.altKey||e.ctrlKey||e.metaKey)return;
      const buttons=[...tabs.children],i=buttons.indexOf(e.target);
      if(i<0)return;
      const next={ArrowLeft:(i+buttons.length-1)%buttons.length,ArrowRight:(i+1)%buttons.length,Home:0,End:buttons.length-1}[e.key];
      if(!Number.isInteger(next))return;
      e.preventDefault();
      buttons[next].focus();
      show(buttons[next].dataset.drawer);
    };
    layout.prepend(tabs);
    show(remembered?.selection===selection ? remembered.key : selection?"settings":"view");
  }
  const treeItem=featureTree(treePanel,cadModel,matchingModel);
  if(!cadTwinMode && !isLathe(partDraft.machine.model))
    sketchCommands(toolbarMain,stage,inspector,treeItem,matchingModel);
  if(!cadTwinMode && matchingModel && treeItem?.op)
    pathEditCommand(toolbarMain,stage,inspector,treeItem);
  if(!cadTwinMode && !isLathe(partDraft.machine.model))manufacturingModelButton(toolbarMain,partDraft);
  if(!cadTwinMode)methodBrowserButton(toolbarMain,cadModel,matchingModel);
  if(cadModel){
    if(!isLathe(partDraft.machine.model))autoMachiningButton(toolbarMain,cadModel);
    for(const [label,command] of [["移動工件","move"],["旋轉工件","rotate"]]){
      projectButton(toolbarMain,label,()=>{
        const camera=cadCameras.get(cadModel)?.();
        if(camera)sceneCameraByPart.set(partDraft,camera);
        sceneMode=true;sceneSelection=cadModel.components?.length>1?"primary-"+cadModel.components[0].id:"__workpiece";
        sceneCommand=command;render();
      });
    }
  }
  const choose = el("button", "開啟 STEP / IGES / STL 檔"),
    drop = el("div", undefined, "step-drop"),
    file = el("input");
  file.type = "file";
  file.accept = ".step,.stp,.igs,.iges,.stl,.cad.json";
  file.hidden = true;
  file.setAttribute("aria-label", "STEP 模型檔");
  choose.onclick = () => file.click();
  file.onchange = () => {
    if (file.files[0]) importWorkbenchFile(file.files[0]);
    file.value = "";
  };
  drop.append(choose, el("span", "或拖入 .step、.igs、.stl（曲面）"), stl, file);
  const turning=isLathe(partDraft.machine.model);
  const combined=machineMode(partDraft.machine.model)==="combined";
  if(combined && (treeItem || profileProject===partDraft))
    projectButton(toolbarMain,"車銑工法",()=>{treeSelection=null;profileProject=null;render();});
  toolbarMain.append(noModel,drop);
  // Simulation keeps only the viewport tabs and its own commands; without a model, start from stock.
  noModel.hidden=!!cadModel;
  if(cadTwinMode&&!sceneMode)for(const b of toolbarMain.children)b.hidden=true;
  if(treeItem){toolpathEditor(stage,inspector,treeItem);if(projectGuide)inspector.append(projectGuide);return;}
  if(cadTwinMode){
    twinPanel(stage);stageTabs(stage);
    const next=el("div",undefined,"stage-next-row");inspector.append(next);
    projectButton(next,"毛坯去料與清角檢查",()=>switchProjectStage("stock"));
    projectButton(next,"下一步：輸出 NC",()=>switchProjectStage("nc")).className="primary";
    if(projectGuide)inspector.append(projectGuide);
    return;
  }
  stageTabs(stage);
  if(turning){
    if(!matchingModel){
      stage.append(uiVerbatim(el("h2",cadModel.source)));
      cadRevisionButton(inspector,cadModel,cadRevision);
      projectButton(inspector,"返回加工幾何",()=>{cadModel=partDraft.cad??null;cadRevision++;render();});
      cadPicker(stage,cadModel,"view",[],()=>{});
    }else if(combined && profileProject!==partDraft)millTurnWorkspace(stage,inspector,cadModel);
    else latheWorkspace(stage,inspector,cadModel);
    return;
  }
  inspector.classList.add("orca-form");
  host.append(el("h2","模型匯入設定"));
  const tolerance = el("input"),
    tolLabel = el("label", "曲面離散弦差 mm");
  tolerance.type = "number";
  tolerance.step = "any";
  tolerance.min = 0.001;
  tolerance.max = 1000;
  tolerance.required = true;
  tolerance.value = cadDeflection;
  tolerance.oninput = () => {
    cadDeflection = tolerance.valueAsNumber;
  };
  tolLabel.append(tolerance);
  host.append(
    tolLabel,settingGuide("tolerance"),
    el("p", "預設 0.05 mm。較小的弦差會增加曲面刀路使用的三角面數。"),
  );
  const localReader = document.querySelector('meta[name="axiscam-step"]');
  if(cadModel?.kind==="step_topology"&&cadModel.components?.length===1&&!isLathe(partDraft.machine.model)){
    const pick=el("div",undefined,"fac-import");
    pick.append(el("strong","素材與裝夾建議"));
    for(const [kind,label] of [["box","方形素材"],["round","圓料"],["casting","鑄件素材"],["forging","鍛件"],["precut","預加工料"],["other","其他素材"]])
      projectButton(pick,label,()=>factoryPlanner(partDraft,kind)).dataset.factoryStock=kind;
    host.prepend(pick);
  }
  if (cadModel?.exchange_base64 || (localReader && cadModel?.exchange_asset_sha256)) {
    const remesh = el("button", "依弦差重新讀取曲面");
    host.append(remesh);
    remesh.onclick = () => {
      if (!tolerance.reportValidity()) return;
      const cad = cadModel;
      const bytes = cad.exchange_base64 ? [Uint8Array.from(atob(cad.exchange_base64), c => c.charCodeAt(0))] : [];
      importWorkbenchFile(new File(bytes, cad.source), false, cad.exchange_placement, cad.exchange_asset_sha256);
    };
  }
  if (!localReader)
    host.append(
      el(
        "p",
        "直接讀取 STEP 與 IGES 需以 START_UI.cmd（或 open-jcam serve） 啟動本機工作台。此頁也可開啟已準備的 .cad.json。",
      ),
    );
  const cad = cadModel;
  if (!cad) {
    const sample=el("button","開啟斜面板範例");sample.onclick=()=>{cadModel=structuredClone(CAM_PART.cad);if(managed){partDraft.cad=cadModel;partTicket++;}cadRevision++;render();};
    if(managed){
      millWorkspace(stage,inspector,partDraft,sample);
      if(projectGuide)inspector.append(projectGuide);
      return;
    }
    const empty=el("div",undefined,"stage-empty");stage.append(empty);
    const open=el("button","開啟 STEP / IGES / STL 檔","primary");open.onclick=()=>file.click();
    empty.append(el("p","開啟模型以選取加工面或邊，或拖入 .step、.igs、.stl。"),open,sample);
    if(projectGuide)inspector.append(projectGuide);
    return;
  }
  host.append(
    el("h2", "加工幾何"),
    el(
      "p",
      cad.faces.length +
        " 個面 · " +
        cad.edges.length +
        " 條邊 · 匯入弦差 " +
        cad.deflection_mm +
        " mm",
    ),
  );
  const revision = cadRevision, matching = sameCadModel(cad, partDraft.cad);
  const target = el("select"),
    method = el("select"),
    toolbar = el("div", undefined, "row actions");
  function label(name, s) {
    const l = el("label", name);
    l.append(s);
    toolbar.append(l);
  }
  choices(
    target,
    managed ? {append:"加入目前工件專案"} : matching
      ? { new: "新建銑削零件", append: "加入目前零件" }
      : { new: "新建銑削零件" },
    managed?"append":matching ? (cadSelections.get(cad)?.target ?? "append") : "new",
  );
  function updateCadMethods(current) {
    const destination=target.value==="new" ? newMillPart("") : partDraft;
    const allowed=new Set(treeMethodChoices(destination).map(([key])=>key));
    // A custom trace needs a drawn line as well as faces. The sketch command owns it.
    groupedMethodChoices(method,Object.keys(cadModes).filter(k=>k!=="mesh_trace" && allowed.has(k) &&
      (k!=="native_ball_uv" || canPrepareNativeFace(cad))),current);
  }
  updateCadMethods(cadSelections.get(cad)?.method ?? "mesh_radial");
  // The machine the operation is planned for: the default profile for a new part, else the
  // project's own; the name opens where it is changed.
  const machineSummary=el("p",undefined,"machine-line"),machineName=el("button",undefined,"machine-pick"),machinePost=el("span");
  machineName.title="選擇加工機台";
  machineName.onclick=()=>target.value==="new"?gotoPage(13):switchProjectStage("setup");
  machineSummary.append(el("span","工序機台"),machineName,machinePost);
  if(!managed)label("工序目的地", target);
  toolbar.append(machineSummary);
  label((cad.kind === "iges_topology" ? "IGES" : "STEP") + " 加工工法", method);
  const setup = el("select");
  choices(
    setup,
    Object.fromEntries(
      partDraft.setups.map((s) => [s.id, s.id + " · G" + s.wcs]),
    ),
    partDraft.setups.find(s=>s.id===cadSelections.get(cad)?.setup)?.id ?? partDraft.setups[0].id,
  );
  label("現有裝夾", setup);
  const locate=el("select");
  if(managed && !partDraft.operations.length){
    label("首道工序模型原點",locate);
    choices(locate,{setup:"沿用所選裝夾原點",geometry:"依選取幾何定位"},partDraft.setups.some(s=>s.model_origin_mm.some(v=>v!==0))?"setup":"geometry");
    locate.onchange=()=>epoch++;
  }
  const toolHost=el("div"), directionHost=el("div"), toolErrors=new Map();
  let choice,picker,toolPart,directionJob,toolJob;
  const depth = el("input");
  depth.type = "number";
  depth.min = 0.001;
  depth.step = "any";
  depth.required = true;
  label("自裝夾 Z0 量至刀尖的深度 mm", depth);
  const search = el("input");
  search.type = "checkbox";
  label("搜尋替代刀軸", search);
  search.onchange = () => { rememberPicks(); epoch++; };
  host.append(toolbar,toolHost,directionHost);
  if (!matching)cadRevisionButton(host,cad,revision);
  const pick = el("section"),
    status = el("p"),
    create = el("button", "從選取幾何建立工序", "primary");
  const progressHost = el("div");
  stage.append(uiVerbatim(el("h2",cad.source)),pick);host.append(create,progressHost,status);
  if (partDraft.machine.model !== "xyzc")
    cadFeaturePanel(host, cad, {fresh: () => target.value === "new", setup: () => setup.value, managed});
  if(projectGuide)host.append(projectGuide);
  status.setAttribute("role", "status");
  let ids = [],
    rings = [],
    epoch = 0,
    region = 0;
  function rememberPicks() {
    cadSelections.set(cad,{method:method.value,target:target.value,setup:setup.value,choice,directionJob,depth:depth.value,axisSearch:search.checked,ids,rings,region});
  }
  function showMachine() {
    const p=preferredMill();
    const post=target.value==="new" ? p?.post ?? "linuxcnc" : projectPost(partDraft);
    const model=target.value==="new" ? p?.name ?? machines.xyz.name : partDraft.machine_profile_name ?? partDraft.machine.model.toUpperCase();
    machineName.textContent=model;machinePost.textContent=uiText(posts[post]);
  }
  showMachine();
  function ready() {
    return (
      !toolErrors.size && (!managed || (matching && !isLathe(partDraft.machine.model))) && ids.length > 0 &&
      (method.value !== "native_ball_uv" || ids.length === 1) &&
      !rings.some((r) => !r.length) &&
      (depth.disabled || (depth.value !== "" && depth.validity.valid))
    );
  }
  depth.oninput = () => {
    rememberPicks();epoch++;
    create.disabled = !ready();
  };
  function configureTool(previous) {
    const job=toolJob=newMethod(method.value);
    toolPart=target.value==="new" ? {tools:[],machine:preferredMill()?.machine ?? CAM_PART.machine} : partDraft;
    const selected=managed ? rankedCutters(toolPart,[method.value],job.parameters.depth??0)[0]?.id : undefined;
    choice=previous ?? initialToolChoice(toolPart,job,selected);
    toolHost.replaceChildren();
    picker=toolSelector(toolHost,toolPart,job,choice,toolErrors,()=>{
      epoch++;rememberPicks();create.disabled=!ready();
    },{
      libraryLabel:"專案刀庫刀具",
      methods:[...method.options].map(o=>[o.value,treeMethodSpec(o.value)]),
      onMethod:(next,state)=>{method.value=next;configure({choice:state});}
    });
  }
  function configure(previous) {
    configureTool(previous?.choice);
    const direction = previous?.directionJob ?? directionJob;
    directionJob = {method:method.value};
    copyCutDirection(directionJob, direction);
    directionHost.replaceChildren();
    directionHost.hidden = !cutDirectionApplies(method.value);
    cutDirectionRows(directionHost, directionJob, () => {
      epoch++;
      rememberPicks();
    });
    depth.disabled =
      !CAM_METHODS.methods[method.value].fields.includes("depth") || method.value === "face";
    depth.parentElement.hidden = depth.disabled;
    search.disabled = method.value !== "native_ball_uv";
    search.parentElement.hidden = search.disabled;
    search.checked = previous?.axisSearch ?? false;
    if (!depth.disabled) depth.value = previous?.depth ?? newMethod(method.value).parameters.depth;
    epoch++;
    region = previous?.region ?? 0;
    ids = previous?.ids ?? [];
    rings = previous?.rings ?? [];
    setup.disabled = target.value === "new";
    status.textContent = managed && !matching ? "請先將此模型套用至目前專案。" : "";
    repaint();
  }
  function syncHoleTool() {
    if(cadModes[method.value]!=="hole_edges")return;
    suggestHoleTool(toolPart,toolJob,choice,cad,ids);
    picker.refresh();
  }
  function repaint() {
    syncHoleTool();
    rememberPicks();
    pick.replaceChildren();
    const key = method.value,
      mode = cadModes[key];
    if (key === "poly_pocket") {
      const groups = el("select"),
        add = el("button", "新增島邊界"),
        remove = el("button", "移除此島");
      groups.setAttribute("aria-label", "口袋邊界組");
      choices(
        groups,
        Object.fromEntries(
          ["外框", ...rings.map((_, i) => "島 " + (i + 1))].map((v, i) => [
            i,
            v,
          ]),
        ),
        String(region),
      );
      groups.onchange = () => {
        region = +groups.value;
        repaint();
      };
      add.onclick = () => {
        rings.push([]);
        region = rings.length;
        epoch++;
        repaint();
      };
      remove.disabled = !region;
      remove.onclick = () => {
        rings.splice(region - 1, 1);
        region = 0;
        epoch++;
        repaint();
      };
      pick.append(groups, add, remove);
    }
    create.disabled = !ready();
    const camera = cadCameras.get(cad)?.();
    const readCamera = cadPicker(pick, cad, mode, region ? rings[region - 1] : ids, (v) => {
      epoch++;
      if (region) rings[region - 1] = v;
      else ids = v;
      syncHoleTool();
      rememberPicks();
      create.disabled = !ready();
      status.textContent = "";
    }, camera, matching?(partDraft.scene_objects??[]).map(sceneFace):[]);
    cadCameras.set(cad,readCamera);
    if (mode === "hole_edges" || key === "face" || key === "chamfer" || key === "deburr")
      pick.append(el("p", cadHint(key, mode)));
  }
  method.onchange = () => configure();
  target.onchange = () => {
    const previous=method.value;
    updateCadMethods(previous);
    showMachine();
    if(method.value!==previous){configure();return;}
    setup.disabled=target.value==="new";configureTool();syncHoleTool();epoch++;rememberPicks();create.disabled=!ready();
  };
  setup.onchange = () => {
    rememberPicks();epoch++;
  };
  configure(cadSelections.get(cad));
  create.onclick = async () => {
    const version = epoch;
    try {
      const key = method.value,
        mode = cadModes[key],
        job = newMethod(key),
        p = job.parameters;
      copyCutDirection(job, directionJob);
      const fresh = target.value === "new",
        part = fresh
          ? newMillPart(cad.source.replace(/\.(step|stp|igs|iges|cad\.json)$/i, ""))
          : structuredClone(partDraft);
      part.cad = cad;
      const s = part.setups.find(
        (s) => s.id === (fresh ? part.setups[0].id : setup.value),
      );
      job.post=projectPost(part);
      if (!depth.disabled) p.depth = Number(depth.value);
      prepareCadJob(cad, s, key, job, ids, fresh || (!part.operations.length && (!managed || locate.value==="geometry")));
      const holeDia=mode==="hole_edges" && cadDrillSized.has(key)?p.dia:undefined;
      const op={setup:s.id,job};
      const tool=assignToolChoice(part,op,choice);
      if(holeDia!==undefined && Math.abs(holeDia-tool.diameter_mm)>1e-6)throw Error("請選擇與圓孔直徑相符的鑽刀。");
      if (key === "native_ball_uv") {
        if (search.checked) p.native_source.axis_search = true;
        if (search.checked && part.machine.model === "xyzac" && part.scene_objects?.some(obj => obj.role === "fixture")) {
          p.native_source.fixture_bounds_mm = [];
        }
        await prepareNativeFace(cad, s, ids, job, tool, part);
      }
      let n = part.operations.length + 1;
      while (part.operations.some((op) => op.id === "OP" + n)) n++;
      op.id="OP"+n;
      bindCad(op, mode, ids, cad);
      // On a large cached STL the unselected faces are check surfaces for finishing too.
      if (key === "mesh_rough" || key === "mesh_adaptive" || (cad.mesh && key.startsWith("mesh_"))) op.limit_to_faces = true;
      if (rings.length) op.island_edges = structuredClone(rings);
      part.operations.push(op);
      status.textContent = "";
      create.disabled = true;
      const progress = progressPanel(progressHost);
      try { await timedPlan(key, part, progress, 0, 1); progress.done("刀路計算完成"); }
      catch (e) { progress.fail(); throw e; }
      if (create.isConnected && revision === cadRevision && version === epoch) {
        if(fresh){
          if(!replaceWorkpiece(part,"cad",undefined,false,{kind:"op",index:part.operations.length-1}))return;
        }else openPart(part, part.operations.length - 1, "cad", {kind:"op",index:part.operations.length-1});
        cadSelections.delete(cad);
        note(
          "已從 " +
            cad.source +
            " 建立 " +
            op.id +
            "。請核對裝夾、刀具與加工參數。",
        );
      }
    } catch (e) {
      if (version === epoch) status.textContent = e.message;
    } finally {
      create.disabled = !ready();
    }
  };
}
