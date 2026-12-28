// Machining feature tree for the CAD workspace. Setups own their toolpaths; a new
// toolpath starts as a draft, is edited in the inspector and joins the workpiece
// only after the planner accepts it, so the saved project never holds half-made work.
const toolpathDrafts = new WeakMap();
const toolpathEdits = new WeakMap();
const toolpathDirty = new WeakSet();
const methodVariants = new WeakMap();
const toolpathPlans = new WeakMap();
const treeFilters = new WeakMap();
const filteredGroups = new WeakMap();
const inspectionIssues = new WeakMap();
function recordInspectionIssues(part, issues) {
  const ids=new Set(issues.flatMap(hit=>[hit.op,hit.peer_op]).filter(Boolean));
  inspectionIssues.set(part,{ticket:partTicket,ids});
  document.querySelector(".cam-tree .tree-filter")?.dispatchEvent(new Event("refresh"));
}
// Job names from an imported hyperMILL job list, by workpiece name and operation ID.
const operationTitles = new Map();
let treeAutoPath = false;
try { treeAutoPath = localStorage.getItem("open-jcam.tree.autopath") === "1"; } catch { /* Storage may be unavailable. */ }
let treeSelection = null, toolpathSerial = 0, treeCollapsed = new Set(["tools"]);
const treeMachineFamilies = {xyz:["xyz"], xyza:["xyz","xyz_a","sim_a"], xyzac:["xyz","xyz_a","xyz_ac","sim_a","sim_ac"], xz:["xyzc"], xzc:["xyzc"], xyzc:["xyzc"]};
const treeToolRoles = {flat:"平刀", ball:"球刀", bull:"圓鼻刀", t_slot:"T 型刀", v:"V 型刀", form:"成形刀", drill:"鑽刀", turn:"車刀", live_axial:"軸向動力刀", live_radial:"徑向動力刀"};
const treeGeometryKeys = ["faces","boundary_edges","hole_edges","edge","island_edges","limit_to_faces","source_sha256","source_deflection_mm","geometry_rebind_required"];
// Parameters that the CAD binding derives from the picked faces or edges.
const treeDerivedFields = new Set(["surface_mesh","seed_edges","pattern_center","mesh","mesh_origin","nx","ny","base","boundary","poly_islands","holes","width_path","path","native_contact_rows","native_clearance_z","native_source"]);

function partToolpathDrafts(part) {
  let list = toolpathDrafts.get(part);
  if (!list) { list = []; toolpathDrafts.set(part, list); }
  return list;
}
// Project edits return a validated clone; drafts follow the same workpiece.
function carryToolpathDrafts(from, to) {
  if (!from || from === to) return;
  const same = from.name === to.name && (from.cad?.sha256 ?? null) === (to.cad?.sha256 ?? null);
  if(same)carryTurningProfile(from,to);
  const list = toolpathDrafts.get(from);
  if (same && list?.length && !toolpathDrafts.has(to)) toolpathDrafts.set(to, list);
  if (same && treeFilters.has(from)) treeFilters.set(to,treeFilters.get(from));
  if (!same) treeSelection = null;
  else for (const op of from.operations) {
    if (!toolpathDirty.has(op)) continue;
    const next = to.operations.find(o => o.id === op.id);
    if (next && JSON.stringify(next) === JSON.stringify(op)) {
      toolpathEdits.set(next,toolpathEdits.get(op));
      toolpathDirty.add(next);
    }
  }
}
function treeMethodSpec(key) { return CAM_METHODS.methods[key]; }
function treeMethodChoices(part) {
  const allowed = treeMachineFamilies[part.machine.model] ?? ["xyz"];
  return Object.entries(CAM_METHODS.methods).filter(([key, s]) => allowed.includes(s.machine) && millSupports(part,s) &&
    (part.machine.model !== "xz" || s.tool_role === "turn") &&
    (part.machine.model !== "xzc" || !["live_face_pocket","live_radial_flat"].includes(key)));
}
function treeTools(part, key) {
  return part.tools.filter(t => cutterFitsMethod(t,key));
}
function treeDefaultMethod(part, cad) {
  const allowed = treeMethodChoices(part).map(([k]) => k);
  const preferred = isLathe(part.machine.model) ? "turn_face" : cad ? "mesh_radial" : "slot";
  return allowed.includes(preferred) ? preferred : allowed[0];
}
function treeGeometryMode(cad, key, item) { return cad && item?.geometry !== false ? cadModes[key] ?? null : null; }
function isRestGrid(key) { return ["rest_flat", "rest_rough"].includes(key); }
function acceptsVoxelRest(key) { return isRestGrid(key) || key === "native_ball_uv"; }
const voxelRestErrors = {
  "voxel stock clipping requires imported milling stock": "請先匯入三維剩料。",
  "in-process voxel rest machining requires a preceding operation": "請先安排一道加工工序，再承接前序刀路的三維剩料。",
  "voxel rest machining requires fixed-axis vertical entry and retract": "體素清角需使用定軸垂直進退刀。",
  "native voxel rest machining requires Z escape and the prepared links": "五軸球刀清角須使用 Z 退避和原生精修的進退刀。",
  "voxel rest machining requires the remaining stock below setup Z zero": "裝夾 Z 零位需在匯入剩料頂面或其上方。",
  "voxel rest safe plane must clear the remaining stock": "安全平面需高於匯入剩料頂面。",
  "voxel rest park height must clear the remaining stock": "停機位置的 Z 高度需高於匯入剩料頂面。",
  "voxel rest cut is deeper than the tool flute below remaining stock top": "剩料頂面至切削深度超出刀具刃長。",
  "voxel rest intersection budget exceeded; increase the rest spacing": "體素清角超出計算上限，請增大道距。",
  "voxel rest exceeds cutter location budget; increase the rest spacing": "體素清角超出刀位上限，請增大道距。",
};
function stockSourceOptions(part, end) {
  const grids = ["mesh_rough", "mesh_adaptive", "zrough", "semi", "rest_flat", "rest_rough"];
  return {"":"專案參數", ...Object.fromEntries(part.operations.slice(0, end)
    .filter(op => !op.voxel_rest && grids.includes(op.job.method)).map(op => [op.id, op.id]))};
}
function newToolpathDraft(part, cad, from, method, settings = {}) {
  const list = partToolpathDrafts(part);
  const used = new Set([...part.operations.flatMap(o => [o.id,toolpathEdits.get(o)?.id]), ...list.map(d => d.id)]);
  let n = part.operations.length + list.length + 1;
  while (used.has("OP" + n)) n++;
  const key = from?.job.method ?? method ?? treeDefaultMethod(part, cad);
  const job = from ? structuredClone(from.job) : newMethod(key);
  job.post = projectPost(part);
  const draft = {
    uid: ++toolpathSerial, id: "OP" + n,
    setup: from?.setup ?? settings.setup ?? part.setups[0].id,
    tool: from?.tool ?? settings.tool ?? treeTools(part, key)[0]?.id ?? "",
    job, ids: [...(from?.ids ?? settings.ids ?? [])], rings: structuredClone(from?.rings ?? settings.rings ?? []), region: 0,
    origin: part.setups.some(s => s.model_origin_mm.some(v => v !== 0)) ? "setup" : "geometry",
    toolChoice: structuredClone(from?.toolChoice),
    manualCutting: !!from?.manualCutting,
    geometry: from?.geometry ?? settings.geometry ?? !!cad, errors: new Map(),
    stockFrom: from?.stockFrom ?? "", stockTransfer: structuredClone(from?.stockTransfer ?? null),
    voxelSource: from?.voxelSource ?? "",
    links: structuredClone(from?.links ?? null), regionLimit: structuredClone(from?.regionLimit ?? null),
    drawing: structuredClone(from?.drawing ?? []),pilotDia:from?.pilotDia,
    cornerSlowdown: structuredClone(from?.cornerSlowdown ?? null),
    safePlane: from?.safePlane ?? "", zTop: from?.zTop ?? "", zBottom: from?.zBottom ?? "", zMode: from?.zMode ?? "trim",
  };
  if(!from && isLathe(part.machine.model))latheDefaults(part,draft);
  if (!from && settings.tool !== undefined) {
    if (draft.ids.length && cadModes[key]==="hole_edges") {
      const circle=cad?.edges.find(edge=>edge.id===draft.ids[0])?.circle;
      if (circle && cadDrillSized.has(key)) job.parameters.dia=2*circle.radius_mm;
      if (circle && cadOpeningSized.has(key)) job.parameters.hole_dia=2*circle.radius_mm;
    }
    draft.toolChoice=initialToolChoice(part,job,draft.tool,!draft.tool);
  }
  if (!settings.detached) list.push(draft);
  return draft;
}
// The inspector edits a working copy of a planned operation until it is recomputed.
function operationWorkingCopy(part, index) {
  const op = part.operations[index];
  let item = toolpathEdits.get(op);
  if (!item) {
    const bound = !!op.source_sha256 || ["faces","boundary_edges","hole_edges","edge"].some(k => op[k]?.length);
    const mode = treeGeometryMode(part.cad, op.job.method, {geometry: bound}), stale = staleCad(op, part.cad);
    item = {
      toolChoice: initialToolChoice(part,op.job,op.tool,op.manual_tool),
      manualCutting: !!op.manual_cutting,
      id: op.id, setup: op.setup, tool: op.tool, job: structuredClone(op.job),pilotDia:op.pilot_dia_mm,
      ids: mode && !stale ? cadIds(op, mode) : [],
      rings: mode && !stale ? structuredClone(op.island_edges ?? []) : [],
      region: 0, origin: "setup", errors: new Map(), method: op.job.method, geometry: bound, title: operationTitles.get(part.name + "\u0000" + op.id),
      stockFrom: op.stock_from ?? "", stockTransfer: structuredClone(op.stock_transfer ?? null),
      voxelSource: op.voxel_rest ? op.voxel_rest_source ?? "imported" : "",
      links: structuredClone(op.links ?? null), regionLimit: structuredClone(op.machining_region ?? null),
      drawing: structuredClone(op.drawing ?? []),
      cornerSlowdown: structuredClone(op.corner_slowdown ?? null),
      safePlane: op.safe_plane_mm ?? "", zTop: op.z_range?.top_mm ?? "", zBottom: op.z_range?.bottom_mm ?? "", zMode: op.z_range?.bottom_mode ?? "trim",
    };
    toolpathEdits.set(op, item);
  }
  return item;
}
function selectedTreeItem(part) {
  if (!treeSelection) return null;
  if (treeSelection.kind === "op") {
    const index = treeSelection.index;
    if (index < 0 || index >= part.operations.length) { treeSelection = null; return null; }
    return {kind: "op", index, item: operationWorkingCopy(part, index), op: part.operations[index]};
  }
  const draft = partToolpathDrafts(part).find(d => d.uid === treeSelection.uid);
  if (!draft) { treeSelection = null; return null; }
  return {kind: "draft", item: draft};
}
// Picking a toolpath from any project stage opens it in the operations workspace.
function selectTreeItem(selection, keyboard=false) {
  treeSelection = selection;
  // Keyboard users stay in the tree to explore adjacent rows. A pointer pick on
  // a small display opens the selected toolpath's editor directly.
  if(matchMedia("(max-width:1000px)").matches)
    cadDrawerState.set(partDraft,{key:keyboard?"tree":selection?"settings":"view",selection});
  if(page!==12){switchProjectStage("cad");return;}
  render();
}
// A model loaded beside a workpiece without one becomes a new milling part.
function toolpathDestination(cad, matching) {
  if (!cad || matching) return partDraft;
  if (partDraft.tool_library_name || isLathe(partDraft.machine.model))
    throw Error(uiText("請先以此版本更新目前零件模型，再新增刀路。"));
  const part = newMillPart(cad.source.replace(/\.(step|stp|igs|iges|stl|cad\.json)$/i, ""));
  part.cad = cad;
  return part;
}
function revealToolpathDraft(part,draft) {
  if (treeFilters.get(part)==="issues") treeFilters.set(part,"all");
  treeCollapsed.delete("setup:"+draft.setup);
  filteredGroups.get(part)?.delete("setup:"+draft.setup);
  treeSelection={kind:"draft",uid:draft.uid};
  switchProjectStage("cad");
  document.querySelector('.tree-row[data-draft="'+draft.uid+'"]')?.scrollIntoView({block:"nearest",container:"nearest"});
}
function addToolpath(cad, matching, method) {
  const part=toolpathDestination(cad,matching);
  if (part!==partDraft && !replaceWorkpiece(part,"cad",undefined,false))return;
  const picks=cad && !treeSelection && cadSelections.get(cad);
  const key=method ?? (picks?.ids?.length ? picks.method : treeDefaultMethod(part,part.cad));
  const settings=methodDraftSettings(part,key,picks);
  const draft=newToolpathDraft(part,part.cad ?? null,null,key,settings);
  revealToolpathDraft(part,draft);
  note(uiText("已新增 {id}，請在右側設定工法、刀具與加工幾何。", {id: draft.id}));
}
function treeStatus(part, op) {
  if (staleCad(op, part.cad) || staleCad(op.machining_region, part.cad)) return ["stale", "須重選幾何"];
  if (toolpathDirty.has(op)) return ["edited", "已修改"];
  return ["ok", "已計算"];
}
function featureTree(host, cad, matching) {
  const part = partDraft, drafts = partToolpathDrafts(part);
  host.setAttribute("aria-label", "加工特徵樹");
  const head = el("div", undefined, "tree-head");
  head.append(el("strong", "加工特徵樹"));
  const add = el("button", "＋ 新增刀路", "primary");
  add.type = "button";
  add.onclick = () => { try { addToolpath(cad, matching); } catch (e) { note(e.message, true); } };
  head.append(add);
  const dwg = el("button", "匯入 hyperMILL 工單");
  dwg.type = "button";
  dwg.title = "讀取 DWG 內 hyperMILL 的刀庫與工單，建立刀路草稿。曲面請另外以 IGES／STEP 匯入。";
  dwg.onclick = () => pickHyperMill(cad, matching);
  if(!isLathe(part.machine.model)){
    const imports=el("details",undefined,"tree-import");
    imports.append(el("summary","匯入工單"),dwg);
    head.append(imports);
  }
  // The operation list: every operation with its setup, tool and method in one table.
  const list = el("button", "工序清單");
  list.type = "button";
  list.title = "以表格檢視全部工序與裝夾、刀具指派";
  list.setAttribute("aria-pressed", String(page === 11 && projectStage === "operations"));
  list.onclick = () => switchProjectStage("operations");
  head.append(list);
  host.append(head);
  const auto = el("button", undefined, "tree-autopath");
  auto.type = "button";
  auto.setAttribute("aria-pressed", String(treeAutoPath));
  auto.append(el("span", undefined, "switch"), el("span", "自動顯示刀路"));
  auto.title = "開啟後，點選已計算的刀路會在 3D 視圖疊加顯示刀路。";
  auto.onclick = () => {
    const keyboard=auto.matches(":focus-visible");
    treeAutoPath = !treeAutoPath;
    try { localStorage.setItem("open-jcam.tree.autopath", treeAutoPath ? "1" : "0"); } catch { /* Session preference still applies. */ }
    render();
    if(keyboard)document.querySelector(".cam-tree .tree-autopath")?.focus();
  };
  host.append(auto);
  const filter=el("select",undefined,"tree-filter");
  filter.setAttribute("aria-label","篩選刀路");
  choices(filter,{all:"全部刀路",pending:"未重算或草稿",issues:"有干涉或超程"},treeFilters.get(part)??"all");
  const filterInfo=el("small",undefined,"tree-filter-info");
  filterInfo.setAttribute("role","status");
  host.append(filter,filterInfo);
  const tree = el("div", undefined, "tree");
  tree.setAttribute("role", "tree");
  tree.setAttribute("aria-label", "加工特徵樹");
  host.append(tree);
  function focusRow(button) {
    if(!button)return;
    button.focus({preventScroll:true});
    // Translation and the focused label's wrapping can both change the row height.
    requestAnimationFrame(()=>{
      if(button===document.activeElement)button.scrollIntoView({block:"nearest"});
    });
  }
  function row(parent, depth, icon, label, sub, selected, onclick, badge) {
    const b = el("button", undefined, "tree-row");
    b.type = "button";
    b.setAttribute("role", "treeitem");
    b.setAttribute("aria-level",String(depth+1));
    b.style.setProperty("--depth", depth);
    b.setAttribute("aria-selected", String(!!selected));
    const glyph = el("span", icon, "tree-icon"), text = el("span", undefined, "tree-text");
    if (typeof label === "string") text.append(el("span", label, "tree-label")); else text.append(label);
    if (sub) text.append(typeof sub === "string" ? el("small", sub) : sub);
    b.append(glyph, text);
    if (badge) b.append(el("span", badge[1], "tree-badge " + badge[0]));
    b.onpointerenter=()=>{b.title=[...text.children].map(t=>t.textContent).join("\n");};
    if (onclick) b.onclick = event => {
      const keyboard=event.detail===0, index=[...tree.children].indexOf(b);
      onclick(keyboard);
      if(keyboard && !b.isConnected) {
        const rows=document.querySelector('.cam-tree [role="tree"]')?.children;
        focusRow(rows?.[index]);
      }
    }; else b.disabled = true;
    parent.append(b);
    return b;
  }
  function collapsedGroups(key) {
    if(!filteredGroups.has(part))filteredGroups.set(part,new Set());
    return filter.value==="all"||key==="tools" ? treeCollapsed : filteredGroups.get(part);
  }
  function group(key, depth, icon, label, sub, fill) {
    const open = !collapsedGroups(key).has(key);
    const b = row(tree, depth, open ? "▾" : "▸", label, sub, false, () => {
      const collapsed=collapsedGroups(key);
      if (open) collapsed.add(key); else collapsed.delete(key);
      render();
    });
    b.classList.add("tree-group");
    b.setAttribute("aria-expanded", String(open));
    b.querySelector(".tree-icon").after(el("span", icon, "tree-kind"));
    if (open) fill();
  }
  const root = row(tree, 0, "◆", uiVerbatim(el("span", part.name, "tree-label")),
    uiBind(el("small"), "{tools} 把刀 · {operations} 道工序", () => ({tools: part.tools.length, operations: part.operations.length})),
    page === 12 && !treeSelection, keyboard => selectTreeItem(null,keyboard));
  root.classList.add("tree-root");
  row(tree, 1, "M", "機台", uiVerbatim(el("small", part.machine_profile_name || part.machine.model.toUpperCase())), page === 11 && projectStage === "setup", () => switchProjectStage("setup"));
  if (part.cad) row(tree, 1, "▣", "模型", uiVerbatim(el("small", part.cad.source)), false, null);
  group("tools", 1, "T", "刀庫", uiBind(el("small"), "{tools} 把刀", () => ({tools: part.tools.length})), () => {
    for (const t of part.tools)
      row(tree, 2, "•", uiVerbatim(el("span", t.id, "tree-label")),
        uiBind(el("small"), "{role} · Ø{dia} mm · #{slot}", () => ({role: cutterName(t), dia: t.diameter_mm, slot: t.slot})),
        false, () => switchProjectStage("tools"));
  });
  for (const s of part.setups) {
    const ops = part.operations.map((op, i) => [op, i]).filter(([op]) => op.setup === s.id);
    const pending = drafts.filter(d => d.setup === s.id);
    group("setup:" + s.id, 1, "⌖", uiBind(el("span", undefined, "tree-label"), "裝夾 {id}", () => ({id: s.id})), uiBind(el("small"), "G{wcs} · {count} 條刀路", () => ({wcs: s.wcs, count: ops.length + pending.length})), () => {
      for (const [op, i] of ops) {
        const selected = page === 12 && treeSelection?.kind === "op" && treeSelection.index === i;
        row(tree, 2, String(i + 1),
          uiBind(el("span", undefined, "tree-label"), "{id} · {method}", () => ({id: op.id, method: autoStageName(op.id) || uiText(treeMethodSpec(op.job.method)?.label || op.job.method)})),
          operationTitles.has(part.name + "\u0000" + op.id) ? uiVerbatim(el("small", operationTitles.get(part.name + "\u0000" + op.id))) : uiBind(el("small"), "{tool} · Ø{dia} mm", () => ({tool: op.tool, dia: part.tools.find(t => t.id === op.tool)?.diameter_mm ?? "?"})),
          selected, keyboard => { if (typeof cadTwinMode !== "undefined" && cadTwinMode) twinJumpOp = op.id; selectTreeItem({kind: "op", index: i},keyboard); }, treeStatus(part, op)).dataset.op=String(i);
      }
      for (const d of pending) {
        const selected = page === 12 && treeSelection?.kind === "draft" && treeSelection.uid === d.uid;
        row(tree, 2, "○",
          uiBind(el("span", undefined, "tree-label"), "{id} · {method}", () => ({id: d.id, method: uiText(treeMethodSpec(d.job.method)?.label || d.job.method)})),
          d.title ? uiVerbatim(el("small", d.title)) : d.tool ? uiBind(el("small"), "{tool} · 尚未計算", () => ({tool: d.tool})) : "尚未計算",
          selected, keyboard => selectTreeItem({kind: "draft", uid: d.uid},keyboard), d.manual ? ["stale", "需選工法"] : ["draft", "草稿"]).dataset.draft=String(d.uid);
      }
      if (!ops.length && !pending.length) row(tree, 2, "", "按「新增刀路」建立第一條刀路", null, false, null).classList.add("tree-empty");
    });
  }
  const tools = el("div", undefined, "tree-tools");
  function tabStop(){
    const enabled=[...tree.querySelectorAll("button:not([hidden]):enabled")];
    const matches=filter.value==="all" ? [] : enabled.filter(b=>b.matches("[data-op],[data-draft]"));
    const candidates=matches.length ? matches : enabled;
    const focus=enabled.find(b=>b===document.activeElement)??candidates.find(b=>b.getAttribute("aria-selected")==="true")??candidates[0];
    for(const b of enabled)b.tabIndex=b===focus?0:-1;
  }
  function applyFilter(){
    const checked=inspectionIssues.get(part);
    const ids=checked?.ticket===partTicket && !hasPendingToolpaths(part) ? checked.ids : null;
    const value=filter.value;
    let count=0;
    for(const b of tree.querySelectorAll("[data-op],[data-draft]")){
      const op=part.operations[b.dataset.op];
      b.hidden=value==="pending" ? !!op && treeStatus(part,op)[0]==="ok" :
        value==="issues" ? !op || !ids?.has(op.id) : false;
      if(!b.hidden)count++;
    }
    filterInfo.textContent=value==="issues"&&!ids ? uiText("請先套用修改並驗證整件。") :
      value!=="all" ? uiText("顯示 {n} 條刀路",{n:count}) : "";
    // A filtered-out selection must not leave a working Delete or Move button.
    tools.hidden=!!treeSelection && !tree.querySelector('[aria-selected="true"]:not([hidden])');
    tabStop();
  }
  filter.onchange=()=>{
    treeFilters.set(part,filter.value);
    const folded=filteredGroups.get(part)?.size || part.setups.some(s=>treeCollapsed.has("setup:"+s.id));
    filteredGroups.delete(part);
    // A folded setup must not conceal a filter match. Restore the original
    // expanded/collapsed groups when the user returns to the full list.
    if(folded){
      render();
      document.querySelector(".cam-tree .tree-filter")?.focus({preventScroll:true});
    }else applyFilter();
  };
  filter.addEventListener("refresh",applyFilter);
  applyFilter();
  tree.onfocusin=tabStop;
  tree.onkeydown=e=>{
    const rows=[...tree.querySelectorAll("button:not([hidden]):enabled")];
    const b=e.target,i=rows.indexOf(b);
    if(i<0 || e.altKey || e.ctrlKey || e.metaKey)return;
    const level=r=>Number(r.getAttribute("aria-level"));
    let next;
    switch(e.key){
      case "Home":next=rows[0];break;
      case "End":next=rows.at(-1);break;
      case "ArrowDown":next=rows[i+1];break;
      case "ArrowUp":next=rows[i-1];break;
      case "ArrowRight":
        if(b.getAttribute("aria-expanded")==="false")b.click();
        else if(rows[i+1] && level(rows[i+1])>level(b))next=rows[i+1];
        break;
      case "ArrowLeft":
        if(b.getAttribute("aria-expanded")==="true")b.click();
        else next=rows.slice(0,i).reverse().find(r=>level(r)<level(b));
        break;
      default:return;
    }
    e.preventDefault();
    focusRow(next);
  };
  host.append(tools);
  const current = page === 12 ? selectedTreeItem(part) : null;
  function act(label, fn, disabled) {
    const b = projectButton(tools, label, fn);
    b.disabled = !!disabled;
    return b;
  }
  const isOp = current?.kind === "op";
  act("上移", () => moveOperation(current.index, -1), !isOp || current.index === 0);
  act("下移", () => moveOperation(current.index, 1), !isOp || current.index === part.operations.length - 1);
  act("複製", () => {
    const draft = newToolpathDraft(part, part.cad ?? null, current.item);
    revealToolpathDraft(part,draft);
  }, !current);
  act("刪除", () => removeToolpath(current), !current);
  return current;
}
function moveOperation(i, by) {
  const part = partDraft, j = i + by;
  if (j < 0 || j >= part.operations.length) return;
  if (!canReorderOperation(part,i,j)) return;
  [part.operations[i], part.operations[j]] = [part.operations[j], part.operations[i]];
  partTicket++;
  treeSelection = {kind: "op", index: j};
  render();
}
function removeToolpath(current) {
  const part = partDraft;
  if (current.kind === "draft") {
    const list = partToolpathDrafts(part);
    list.splice(list.indexOf(current.item), 1);
    treeSelection = null;
    render();
    return;
  }
  if (!canRemoveOperation(part,current.index) || !confirm(uiText("刪除此刀路？"))) return;
  part.operations.splice(current.index, 1);
  partTicket++;
  treeSelection = null;
  openPart(part, Math.max(0, current.index - 1), "cad");
}
// Orca-style property rows: label on the left, control and unit on the right.
function propertySection(host, title) {
  const section = el("section", undefined, "orca-section");
  section.append(el("h3", title));
  host.append(section);
  return section;
}
function propertyRow(section, title, control, hint, guideKey, guideTitle) {
  const row = el("label", undefined, "orca-row");
  const name = el("span", undefined, "orca-name");
  name.append(typeof title === "string" ? el("span", title) : title);
  if (hint) { name.append(el("small", hint)); row.title = hint; }
  if (guideKey) {
    row.dataset.guide = guideKey;
    row.dataset.title = guideTitle || guideKey;
  }
  const value = el("span", undefined, "orca-value");
  value.append(control);
  row.append(name, value);
  section.append(row);
  return row;
}
function splitUnit(title) {
  const m = /^(.*?)\s*[(（]([^()（）]+)[)）]\s*$/.exec(title || "");
  return m ? [m[1], m[2]] : [title, ""];
}
function toolpathEditor(stage, inspector, current) {
  const part = partDraft, cad = part.cad ?? null, item = current.item, isOp = current.kind === "op";
  const key = item.job.method, spec = treeMethodSpec(key), mode = treeGeometryMode(cad, key, item);
  inspector.classList.add("orca-form", "toolpath-editor");
  // Keep the last field's help visible when focus moves to an action. Otherwise
  // the button can move between pointerdown and pointerup as the row shrinks.
  inspector.addEventListener("focusin",event=>{
    const row=event.target.closest(".orca-row");
    if(!row)return;
    inspector.querySelector(".last-guide")?.classList.remove("last-guide");
    row.classList.add("last-guide");
  });
  const head = el("div", undefined, "editor-head");
  const status = isOp ? treeStatus(part, current.op) : ["draft", "草稿"];
  head.append(uiBind(el("h2"), "刀路 {id}", () => ({id: item.id})), el("span", status[1], "tree-badge " + status[0]));
  inspector.append(head, el("p", spec.scope ?? "", "editor-scope"));
  if (isOp && current.op.path_edits?.actions.length && !cadTwinMode)
    pathEditReset(inspector,current,dirty);
  const raw = rawInputsFor(item);
  item.errors.clear();
  const auto = !!part.material_id && !item.manualCutting;
  const controls = new Map(), editFields = new Map();
  let linkHint, updatePlunge, cornerFeed;
  let automatic, rateResult, rateVersion = 0, feedCalculator, presetPreview;
  const feedback = el("p", undefined, "editor-feedback");
  feedback.setAttribute("role", "status");
  const run = el("button", isOp ? "重新計算刀路" : "計算刀路", "primary");
  let editVersion = 0, discard, review, computing = false;
  let redrawMill,redrawPattern;
  function dirty(changed = true) {
    redrawMill?.();
    redrawPattern?.();
    if (changed) {
      editVersion++;
      toolpathEditVersions.set(item,(toolpathEditVersions.get(item) ?? 0) + 1);
    }
    if (discard && changed) discard.hidden = false;
    if (isOp && changed && !toolpathDirty.has(current.op)) {
      toolpathDirty.add(current.op);
      for (const badge of document.querySelectorAll(".tree-row[aria-selected=true] .tree-badge, .toolpath-editor .editor-head .tree-badge")) {
        badge.className = "tree-badge edited"; badge.textContent = uiText("已修改");
      }
    }
    if (changed) updatePendingToolpaths();
    run.disabled = computing || item.manual || item.errors.size > 0;
    feedback.textContent = item.errors.size ? [...item.errors.values()][0] : "";
    feedCalculator?.(rateResult);
    presetPreview?.(rateResult);
    review?.refresh();
    updatePlunge?.();
    cornerFeed?.refresh();
    if(linkHint) {
      const zigzag=item.job.cut_direction==="zigzag" && typeof item.job.zigzag_retract==="boolean";
      linkHint.hidden=!zigzag;
      if(zigzag)linkHint.textContent=uiText(item.job.zigzag_retract
        ?"來回切削已指定折返提刀，不使用連接上限。"
        :"來回切削已指定折返不提刀，連接上限由道距決定。");
    }
  }
  // Basic settings.
  const basic = propertySection(inspector, "基本設定");
  const name = el("input");
  name.value = item.id; name.required = true; name.maxLength = 40; name.pattern = "[A-Za-z0-9_\\-]+";
  name.setAttribute("aria-label", "刀路名稱");
  name.oninput = () => {
    const clash = part.operations.some((op,i) => (!isOp || i !== current.index) &&
      (op.id === name.value || (toolpathDirty.has(op) && toolpathEdits.get(op)?.id === name.value)))
      || partToolpathDrafts(part).some(d => d !== item && d.id === name.value);
    if (!name.validity.valid || clash) item.errors.set("id", clash ? "刀路名稱已被使用。" : "刀路名稱僅可使用英數字、底線與連字號。");
    else { item.errors.delete("id"); item.id = name.value; }
    dirty();
  };
  function retain(input,k) {
    if (raw.has(k)) input.value = raw.get(k);
    const update = input.oninput;
    function reflect() {
      input.setAttribute("aria-invalid",String(item.errors.has(k)));
      if (item.errors.has(k)) raw.set(k,input.value); else raw.delete(k);
    }
    input.oninput = () => { update(); reflect(); };
    if (raw.has(k)) input.oninput();
  }
  retain(name,"id");
  propertyRow(basic, "刀路名稱", name);
  const method = el("select");
  method.setAttribute("aria-label", "刀路加工工法");
  if (item.manual) {
    const placeholder = el("option", "需選工法");
    placeholder.value = "";
    placeholder.disabled = true;
    method.append(placeholder);
  }
  const families = new Map();
  for (const [k, s] of treeMethodChoices(part)) {
    if (k === "native_ball_uv" && k !== key && !canPrepareNativeFace(cad)) continue;
    if (!families.has(s.family)) {
      const g = document.createElement("optgroup");
      g.label = CAM_METHODS.families[s.family - 1] ?? "";
      families.set(s.family, g);
      method.append(g);
    }
    const o = el("option", s.label + (cad && cadModes[k] ? " ◇" : ""));
    o.value = k;
    families.get(s.family).append(o);
  }
  method.value = item.manual ? "" : key;
  method.onchange = () => switchMethod(method.value);
  function switchMethod(next,choice) {
    const job = newMethod(next);
    job.post = projectPost(part);
    for (const k of ["feed_mm_min", "entry_feed_mm_min", "spindle_rpm"]) job[k] = item.job[k] ?? job[k];
    copyCutDirection(job, item.job);
    if (!methodVariants.has(item)) methodVariants.set(item,new Map());
    const variants = methodVariants.get(item);
    const fields = ["job","geometry","ids","rings","region","tool","toolChoice","hasManualValues","voxelSource","stockTransfer","stockFrom","manualCutting"];
    if (!item.manual) variants.set(key,Object.fromEntries(fields.map(k => [k,item[k]])));
    delete item.manual;
    if (variants.has(next)) {
      Object.assign(item,variants.get(next));
      if(choice)item.toolChoice=choice;
      dirty(); render(); return;
    }
    if (next === "native_ball_uv" || !cadModes[key]) item.geometry = true;
    item.ids = [...item.ids]; item.rings = structuredClone(item.rings); item.region = 0;
    item.stockTransfer = structuredClone(item.stockTransfer);
    if (treeGeometryMode(cad, next, item) !== mode) { item.ids = []; item.rings = []; item.region = 0; }
    if (next !== "poly_pocket") item.rings = [];
    if (!isRestGrid(next)) { item.stockFrom = ""; item.stockTransfer = null; }
    if (!acceptsVoxelRest(next)) item.voxelSource = "";
    item.job = job;
    if (item.tool || part.tool_library_name) {
      const suitable=methodToolsFor(part,next,{...item,method:next});
      if(!suitable.some(t=>t.id===item.tool))item.tool=suitable[0]?.id ?? "";
    }
    if(isLathe(part.machine.model))latheDefaults(part,item);
    item.toolChoice=choice;
    dirty(); render();
  };
  propertyRow(basic, "加工工法", method, cad ? "◇ 表示由模型幾何選取" : undefined);
  if(typeof addMethodBrowserLink==='function')addMethodBrowserLink(method,part,cad,switchMethod);
  if (cad && cadModes[key] && key !== "native_ball_uv") {
    const source = el("select");
    source.setAttribute("aria-label", "刀路幾何來源");
    choices(source, {model: "由模型選取面／邊", params: "使用工法參數"}, item.geometry === false ? "params" : "model");
    source.onchange = () => { item.geometry = source.value === "model"; dirty(); render(); };
    propertyRow(basic, "幾何來源", source);
  }
  const setup = el("select");
  setup.setAttribute("aria-label", "刀路裝夾");
  choices(setup, Object.fromEntries(part.setups.map(s => [s.id, s.id + " · G" + s.wcs])), item.setup);
  for (const o of setup.options) uiVerbatim(o);
  setup.onchange = () => { item.setup = setup.value; dirty(); render(); };
  propertyRow(basic, "裝夾", setup);
  if (acceptsVoxelRest(key)) {
    const stock = propertySection(inspector, "前刀剩料");
    const earlier = isOp ? current.index : part.operations.length;
    if (isRestGrid(key)) {
      const source = el("select");
      source.setAttribute("aria-label", "前刀剩料工序");
      const options = stockSourceOptions(part, earlier);
      if (item.stockFrom && !Object.hasOwn(options, item.stockFrom)) options[item.stockFrom] = item.stockFrom;
      choices(source, options, item.stockFrom);
      for (const option of source.options) if (option.value) uiVerbatim(option);
      source.onchange = () => {
        item.stockFrom = source.value;
        if (!source.value) { item.stockTransfer = null; item.errors.delete("stockBottom"); }
        dirty(); render();
      };
      propertyRow(stock, "前刀剩料工序", source);
    }
    const voxel = el("select");
    voxel.setAttribute("aria-label", "剩料裁切來源");
    choices(voxel, {"":isRestGrid(key) ? "高度格剩料" : "完整曲面精修",
      imported:"匯入的三維剩料", in_process:"本專案前序刀路"}, item.voxelSource);
    voxel.querySelector('[value="imported"]').disabled = !part.milling_stock;
    voxel.querySelector('[value="in_process"]').disabled = !earlier;
    voxel.onchange = () => { item.voxelSource = voxel.value; dirty(); render(); };
    propertyRow(stock, "剩料裁切來源", voxel, key === "native_ball_uv"
      ? "有三維剩料時，可略過完整空切刀道及可安全重接的道內空段。"
      : item.voxelSource === "in_process" ? "重算時回讀前序刀路並承接其三維剩料。"
        : "目標高度與留量由目前工序或指定的前刀高度格提供。");
    if (item.stockFrom) {
      const transfer = el("select");
      transfer.setAttribute("aria-label", "剩料承接方式");
      choices(transfer, {aligned:"沿用已對齊高度格", rebuild:"依裝夾重建高度格"}, item.stockTransfer ? "rebuild" : "aligned");
      transfer.onchange = () => {
        item.stockTransfer = transfer.value === "rebuild" ? {} : null;
        raw.delete("stockBottom"); dirty(); render();
      };
      propertyRow(stock, "剩料承接方式", transfer);
      if (item.stockTransfer) {
        const bottom = el("input");
        bottom.type = "number"; bottom.step = "any"; bottom.min = -10000; bottom.max = 0;
        bottom.setAttribute("aria-label", "來源毛坯底部 Z (mm)");
        bottom.value = item.stockTransfer.source_bottom_mm ?? "";
        bottom.oninput = () => {
          if (!bottom.checkValidity()) item.errors.set("stockBottom", "來源毛坯底部需介於 −10000 與 0 mm。");
          else {
            item.errors.delete("stockBottom");
            if (bottom.value === "") delete item.stockTransfer.source_bottom_mm;
            else item.stockTransfer.source_bottom_mm = bottom.valueAsNumber;
          }
          dirty();
        };
        retain(bottom,"stockBottom");
        propertyRow(stock, "來源毛坯底部 Z (mm)", bottom, "以來源裝夾為基準。傾斜或翻面且前工序沒有保存底部時必填。");
      }
    }
  }
  const firstOp = isOp ? part.operations.length === 1 : !part.operations.length;
  if (mode && firstOp) {
    const origin = el("select");
    origin.setAttribute("aria-label", "首道刀路模型原點");
    choices(origin, {setup: "沿用所選裝夾原點", geometry: "依選取幾何定位"}, item.origin);
    origin.onchange = () => { item.origin = origin.value; dirty(); };
    propertyRow(basic, "首道工序模型原點", origin);
  }
  // Tool.
  const toolSection=el("section");
  inspector.append(toolSection);
  item.toolChoice ??= initialToolChoice(part,item.job,item.tool);
  const picker=toolSelector(toolSection,part,item.job,item.toolChoice,item.errors,tool=>{
    item.tool=item.toolChoice.mode==="auto" ? item.toolChoice.id : "";
    if(tool && key.endsWith("_slot") && controls.has("channel"))
      controls.get("channel").value=item.job.parameters.channel;
    dirty();
    if(auto && !item.manual)updateRates();
  },{
    methods:treeMethodChoices(part).filter(([k])=>k!=="native_ball_uv" || canPrepareNativeFace(cad)),
    onMethod:switchMethod
  });
  item.tool=item.toolChoice.mode==="auto" ? item.toolChoice.id : "";
  projectButton(toolSection, "編輯專案刀庫", () => switchProjectStage("operations")).classList.add("link-button");
  // Geometry.
  let geometryRead = null;
  if (mode) {
    const geometry = propertySection(inspector, "加工幾何");
    geometryRead = el("p", undefined, "geometry-read");
    geometry.append(geometryRead, el("p", cadHint(key, mode), "editor-hint"));
  }
  function showGeometry() {
    if (!geometryRead) return;
    const count = item.ids.length + item.rings.reduce((n, r) => n + r.length, 0);
    geometryRead.textContent = count ? uiText("已選 {count} 個幾何", {count}) + (item.rings.length ? " · " + uiText("{count} 個島", {count: item.rings.length}) : "") : uiText("尚未選取加工幾何");
    geometryRead.classList.toggle("missing", !item.ids.length || item.rings.some(r => !r.length));
  }
  showGeometry();
  // Z range and safe plane (both cores clip and relink the toolpath).
  if (supportsToolpathLimits(item,current.op)) {
    const zone = propertySection(inspector, "Z 範圍與安全平面");
    zone.append(el("p", "高度以裝夾座標表示，留白表示不限制。設定後會在 3D 視圖畫出對應平面。", "editor-hint"));
    const numberField = (key, title, placeholder) => {
      const input = el("input"), wrap = el("span", undefined, "orca-input");
      input.type = "number"; input.step = "any"; input.min = -10000; input.max = 10000;
      input.placeholder = placeholder; input.value = item[key]; input.setAttribute("aria-label", title);
      wrap.append(input, el("span", "mm", "orca-unit"));
      input.oninput = () => {
        if (!input.validity.valid) item.errors.set(key, uiText(title) + " · " + uiText("請檢查數值範圍"));
        else { item.errors.delete(key); item[key] = input.value === "" ? "" : Number(input.value); }
        if (item.zTop !== "" && item.zBottom !== "" && item.zTop <= item.zBottom) item.errors.set("z", uiText("Z 上限必須高於 Z 下限。"));
        else item.errors.delete("z");
        dirty(); stagePlanes(item);
      };
      retain(input,key);
      propertyRow(zone, title, wrap, undefined, key, title + " (mm)");
    };
    numberField("safePlane", "安全平面 Z", uiText("依刀路最高點"));
    numberField("zTop", "Z 上限", uiText("不限制"));
    numberField("zBottom", "Z 下限", uiText("不限制"));
    if (item.zTop !== "" && item.zBottom !== "" && item.zTop <= item.zBottom) item.errors.set("z", uiText("Z 上限必須高於 Z 下限。"));
    const mode = el("select");
    mode.setAttribute("aria-label", "Z 下限處理");
    choices(mode, {trim: "修剪：低於下限的刀路不加工", clamp: "壓平：低於下限的刀路抬到下限"}, item.zMode);
    mode.onchange = () => { item.zMode = mode.value; dirty(); };
    propertyRow(zone, "Z 下限處理", mode);
  }
  updatePlunge=toolpathLinkSettings(inspector,current,dirty);
  // Cutting parameters.
  const cutting = propertySection(inspector, "切削參數");
  cutDirectionRows(cutting, item.job, dirty);
  if (part.material_id) {
    automatic = el("select");
    automatic.setAttribute("aria-label","切削條件來源");
    choices(automatic,{auto:"依材料與實際刀具推算",manual:"手動設定"},auto?"auto":"manual");
    propertyRow(cutting,"切削條件來源",automatic,part.material_id);
    automatic.onchange = () => {
      item.manualCutting = automatic.value === "manual";
      if (item.manualCutting && rateResult && !item.hasManualValues) {
        Object.assign(item.job,rateResult.rates);
        Object.assign(item.job.parameters,rateResult.parameters);
      }
      if (!item.manualCutting) item.hasManualValues = true;
      dirty(); render();
    };
  }
  const advanced = [];
  function parameterChanged(k) {
    // Preserve malformed values during recovery without ever writing them to
    // a job. The ordinary method field keeps its raw text on the field owner.
    const {owner,storage} = editFields.get(k);
    if (rawInputsFor(owner).has(k)) raw.set(storage,rawInputsFor(owner).get(k));
    else raw.delete(storage);
    if(k==="hole_dia" || k==="prepared")picker.refresh();
    dirty();
    if (auto && ["dia","stock_r","radius","pitch","starts"].includes(k)) updateRates();
  }
  function bindField(sectionHost,owner,k,def,locked=false) {
    const storage = "field:"+key+":"+k;
    if (raw.has(storage)) rawInputsFor(owner).set(k,raw.get(storage));
    const input = methodField(sectionHost,owner,k,def,item.errors,parameterChanged,{locked});
    editFields.set(k,{input,owner,def,storage});
    return input;
  }
  function field(sectionHost, owner, k, def) {
    if (["array","object"].includes(def.type)) { advanced.push([owner,k,def]); return; }
    const locked = auto && !(key==="mesh_trace" && k==="surface_step") && (methodRates.includes(k) ||
      (spec.tool_role !== "turn" && methodCutKeys.has(k) && owner[k] > 0));
    const input = bindField(sectionHost,owner,k,def,locked);
    controls.set(k,input);
  }
  for (const k of methodRates) field(cutting,item.job,k,CAM_METHODS.common[k]);
  presetPreview = toolPresetPanel({host:cutting,part,current,auto,dirty});
  feedCalculator = toolpathFeedCalculator({host:cutting, part, current, auto, dirty});
  cornerFeed=toolpathCornerFeed(cutting,current,dirty,()=>Math.min(controls.get("feed_mm_min").valueAsNumber,
    part.machine.linear_rate,part.machine.max_cutting_feed_mm_min??Infinity));
  const p = item.job.parameters;
  const strategy = propertySection(inspector, "加工策略");
  if (key === "native_ball_uv") {
    const search = el("input");
    search.type = "checkbox";
    search.setAttribute("aria-label", "搜尋替代刀軸");
    search.checked = p.native_source.axis_search === true;
    const fixtureAxes = el("input");
    fixtureAxes.type = "checkbox";
    fixtureAxes.setAttribute("aria-label", "搜尋避開治具的切削刀軸");
    fixtureAxes.checked = Array.isArray(p.native_source.fixture_bounds_mm);
    const side = el("input"), swivel = el("input"), distance = el("input"), turns = el("input");
    side.type = "checkbox";
    side.setAttribute("aria-label", "搜尋側移進退刀");
    side.checked = p.native_source.link_search === true;
    swivel.type = "checkbox";
    swivel.setAttribute("aria-label", "允許進退刀途中換姿");
    swivel.checked = p.native_source.link_axis_search === true;
    distance.type = "number";
    distance.min = .1; distance.max = 500; distance.step = "any"; distance.required = true;
    distance.value = p.native_source.link_side_mm ?? 20;
    distance.setAttribute("aria-label", "側移上限 (mm)");
    turns.type = "number";
    turns.min = 1; turns.max = 6; turns.step = 1; turns.required = true;
    turns.value = p.native_source.link_max_turns ?? 1;
    turns.setAttribute("aria-label", "側移轉折上限");
    function linkFields() {
      fixtureAxes.disabled = !search.checked || partDraft.machine.model !== "xyzac";
      side.disabled = !search.checked;
      swivel.disabled = !side.checked;
      distance.disabled = !side.checked;
      turns.disabled = !side.checked;
      if (distance.checkValidity()) item.errors.delete("nativeSideDistance");
      else item.errors.set("nativeSideDistance", "側移上限需介於 0.1 與 500 mm。");
      if (turns.checkValidity()) item.errors.delete("nativeSideTurns");
      else item.errors.set("nativeSideTurns", "側移轉折上限須為 1 至 6 的整數。");
    }
    search.onchange = () => {
      p.native_source.axis_search = search.checked;
      if (!search.checked) {
        side.checked = p.native_source.link_search = false;
        swivel.checked = p.native_source.link_axis_search = false;
        fixtureAxes.checked = false;
        delete p.native_source.fixture_bounds_mm;
      }
      linkFields(); dirty();
    };
    side.onchange = () => {
      p.native_source.link_search = side.checked;
      if (!side.checked) swivel.checked = p.native_source.link_axis_search = false;
      linkFields(); dirty();
    };
    swivel.onchange = () => { p.native_source.link_axis_search = swivel.checked; dirty(); };
    fixtureAxes.onchange = () => {
      if (fixtureAxes.checked) p.native_source.fixture_bounds_mm = [];
      else delete p.native_source.fixture_bounds_mm;
      dirty();
    };
    distance.oninput = () => {
      if (distance.checkValidity()) {
        p.native_source.link_side_mm = distance.valueAsNumber;
        item.errors.delete("nativeSideDistance");
      }
      linkFields(); dirty();
    };
    turns.oninput = () => {
      if (turns.checkValidity()) p.native_source.link_max_turns = turns.valueAsNumber;
      linkFields(); dirty();
    };
    linkFields();
    retain(distance,"nativeSideDistance"); retain(turns,"nativeSideTurns");
    propertyRow(strategy, "搜尋替代刀軸", search, "法線方向受阻時，可改用固定傾角或在同一道內連續換姿。切削和進退刀均檢查刀具組件與原始模型的間隙。");
    propertyRow(strategy, "搜尋避開治具的切削刀軸", fixtureAxes, undefined, "fixture_bounds_mm", "搜尋避開治具的切削刀軸");
    propertyRow(strategy, "搜尋側移進退刀", side, "軸向路徑受阻時，可先側移再抬升。須匯入三維剩料或承接本專案前序刀路。");
    propertyRow(strategy, "允許進退刀途中換姿", swivel, "可在多段側移中換姿一次，朝裝夾 +Z 最多調整 30°。", "link_axis_search", "允許進退刀途中換姿");
    propertyRow(strategy, "側移上限 (mm)", distance, undefined, "link_side_mm", "側移上限 (mm)");
    propertyRow(strategy, "側移轉折上限", turns, undefined, "link_max_turns", "側移轉折上限");
  }
  for (const k of spec.fields) {
    if (isRestGrid(key) && item.stockFrom && (k === "top" || k === "stock_grid")) continue;
    if (isRestGrid(key) && item.voxelSource && k === "stock_grid") continue;
    if (isToolDimension(key,k)) continue;
    if (key==="mesh_rest_corner" && k==="previous_dia" && p.previous_allow!==undefined) {
      field(strategy,p,"previous_allow",{...CAM_METHODS.fields.allow,title:"前道留量 (mm)"});
      continue;
    }
    if (mode && (treeDerivedFields.has(k) || cadDerivedField(key,k)) && !(key==="mesh_trace" && k==="path")) continue;
    field(methodCutKeys.has(k) ? cutting : strategy, p, k, CAM_METHODS.fields[k]);
  }
  if(key==="mesh_steep_shallow" && p.down!==undefined) {
    field(cutting,p,"down",CAM_METHODS.fields.down);
    if(p.stock_top_mm!==undefined)field(strategy,p,"stock_top_mm",{type:"number",minimum:-100000,maximum:100000,title:"毛坯頂面 Z (mm)"});
  }
  // Optional fields (entry ramp, stay-down links) show their catalog default until edited.
  for (const k of spec.options || []) field(strategy, p, k, CAM_METHODS.fields[k]);
  if(machineMode(part.machine.model)==="combined")
    redrawPattern=compoundEditorLayout(strategy,part,item,controls);
  if(spec.options?.includes("link_mm") && ["planar","terrain"].includes(spec.routine)) {
    linkHint=el("p",undefined,"editor-hint");
    strategy.append(linkHint);
  }
  if (!strategy.querySelector(".orca-row")) strategy.append(el("p", "此工法的幾何由模型選取決定。", "editor-hint"));
  if (advanced.length) {
    const box = el("details", undefined, "orca-advanced");
    box.append(el("summary", "進階參數（JSON）"));
    inspector.append(box);
    for (const [owner,k,def] of advanced) {
      bindField(box,owner,k,def);
      if (item.errors.has(k)) box.open = true;
    }
  }
  async function updateRates() {
    const version = ++rateVersion;
    rateResult = null;
    feedCalculator(rateResult);
    presetPreview(rateResult);
    for (const control of controls.values()) if (control.disabled) {
      control.value = ""; control.placeholder = "…";
    }
    cornerFeed?.refresh();
    try {
      const sample = {...part,tools:[...part.tools]};
      if (item.errors.has("toolChoice")) return;
      const actual=resolveToolChoice(sample,item.job,item.toolChoice);
      if(!sample.tools.includes(actual))sample.tools.push(actual);
      sample.operations = [{id:"sample",setup:item.setup,tool:actual.id,job:structuredClone(item.job)}];
      const result = await nativeCall("cutting-data",sample);
      if (version !== rateVersion || !run.isConnected) return;
      rateResult = result.operations[0];
      feedCalculator(rateResult);
      presetPreview(rateResult);
      for (const [k,value] of Object.entries({...rateResult.rates,...rateResult.parameters})) {
        const control = controls.get(k);
        if (control?.disabled) {
          control.value = value;
          control.dispatchEvent(new Event("guide-refresh"));
        }
      }
      cornerFeed?.refresh();
    } catch (e) {
      if (version === rateVersion && run.isConnected) feedback.textContent = e.message;
    }
  }
  // Actions.
  const actions = el("div", undefined, "editor-actions");
  const progressHost = el("div");
  inspector.append(actions, progressHost, feedback);
  actions.append(run);
  if (isOp) projectButton(actions, "詳細設定", () => openPart(part, current.index));
  if (isOp) {
    discard = projectButton(actions, "放棄修改", () => { toolpathEdits.delete(current.op); toolpathDirty.delete(current.op); render(); });
    discard.hidden = !toolpathDirty.has(current.op);
  }
  review = toolpathEditReview({part,current,head,inspector,fields:editFields,run,mode,dirty,switchMethod});
  run.onclick = async () => {
    const ticket = partTicket, version = editVersion;
    computing = true;
    review.button.disabled = true;
    run.disabled = true;
    feedback.textContent = "";
    const progress = progressPanel(progressHost);
    try {
      await computeToolpath(current, ticket, progress, () => run.isConnected && version === editVersion);
    } catch (e) {
      progress.fail();
      const stale = /(safe_plane_mm|z_range).*unknown field/.test(e.message);
      if (run.isConnected) {
        feedback.textContent = stale ? uiText("工作台內嵌的 Rust 核心是舊版，還不認得 Z 範圍與安全平面。請重建 wasm 並執行 npm run build 後再計算。") : toolpathPlanMessage(e.message);
        computing = false;
        review.button.disabled = false;
        run.disabled = item.manual || item.errors.size > 0;
      }
    }
  };
  dirty(false);
  paramGuideSwitch(inspector,key,basic);
  if (auto && !item.manual) updateRates();
  const plan = toolpathPlans.get(part);
  if (isOp && plan?.ticket === partTicket) toolpathPreview(inspector, part, plan.result, item.id);
  cadActiveSetup = item.setup;
  function geometryChanged(){
    if(!isOp && mode==="hole_edges"){
      if(!item.pilotDia)suggestHoleTool(part,item.job,item.toolChoice,cad,item.ids);
      picker.refresh();
      item.tool=item.toolChoice.mode==="auto" ? item.toolChoice.id : "";
      if(auto && !item.manual)updateRates();
    }
    showGeometry(); dirty();
  }
  if (cadTwinMode) twinPanel(stage);
  else {
    if(!cad && !isLathe(part.machine.model) && !sketchGuides(item,current.op).length)redrawMill=millDraftPlan(stage,part,item);
    if(redrawMill)redrawMill();
    else toolpathStage(stage,cad,item,mode,geometryChanged,isOp ? current.op : null);
  }
  stageTabs(stage);
}
// The planner reports moves in setup coordinates; the CAD view draws model coordinates.
function setupToModel(setup, q) {
  return [0, 1, 2].map(i => setup.model_origin_mm[i] + setup.model_axes.reduce((sum, axis, k) => sum + axis[i] * q[k], 0));
}
async function partPlan(part, onProgress) {
  const cached = toolpathPlans.get(part);
  if (cached?.ticket === partTicket) return cached.result;
  const ticket = partTicket, result = await nativeCall("plan", part, onProgress);
  if (ticket === partTicket) toolpathPlans.set(part, {ticket, result});
  return result;
}
function operationPaths(part, result, op) {
  const report = result.operations.find(r => r.id === op.id);
  const setup = part.setups.find(s => s.id === (report?.setup ?? op.setup));
  const moves = displayMoves(part, result, report);
  if (!setup || !moves?.length || !moves[0].xyz) return [];
  return [{points: moves.map(m => setupToModel(setup, m.xyz)), categories: toolpathCategories(moves)}];
}
// Paired channel B samples live on the peer of the synchronized trace row.
function toolpathTrace(result,id) {
  const samples=[];
  for (const move of result.trace) {
    if (move.op===id) samples.push(move);
    else if (move.peer?.op===id) samples.push(move.peer);
  }
  return samples;
}
function displayMoves(part, result, report, trace) {
  if (!report?.plan?.indexed_ac && report?.plan?.coordinates !== "XYZC" && report?.plan?.voxel_rest?.mode !== "native_ball" && !["rotary_z", "chuck"].includes(report?.plan?.fixture_routing?.mode)) return report?.plan?.moves;
  const setup = part.setups.find(s => s.id === report.setup);
  return (trace ?? toolpathTrace(result,report.id)).map(move => ({
    kind: move.kind, xyz: rotaryToolTipInSetup(part, setup, move.q),
  }));
}
// Planes drawn in the CAD view for the edited toolpath, in its setup frame.
let stagePicker = null;
function stagePlanes(item) {
  const planes = [];
  if (item.safePlane !== "" && item.safePlane !== undefined) planes.push({z: item.safePlane, color: "#5ec8ff", label: uiText("安全平面") + " Z " + item.safePlane});
  if (item.zTop !== "" && item.zTop !== undefined) planes.push({z: item.zTop, color: "#ffb74d", label: uiText("Z 上限") + " " + item.zTop});
  if (item.zBottom !== "" && item.zBottom !== undefined) planes.push({z: item.zBottom, color: "#ff6b6b", label: uiText("Z 下限") + " " + item.zBottom});
  stagePicker?.setPlanes?.(planes);
}
function toolpathStage(stage, cad, item, mode, changed, op) {
  stagePicker = null;
  const guides=sketchGuides(item,op);
  if(!cad && guides.length)cad=sketchStock(partDraft);
  if (!cad && isLathe(partDraft.machine.model)) cad=chuckModel(partDraft);
  if (!cad) {
    stage.append(el("h2", "參數式刀路"), el("p", "此刀路以工法參數定義加工範圍，不需選取模型幾何。可開啟 STEP / IGES 模型改用模型面或邊建立刀路。"));
    return;
  }
  stage.append(uiVerbatim(el("h2", cad.source)));
  const pick = el("section");
  stage.append(pick);
  function paint() {
    pick.replaceChildren();
    if (mode && item.job.method === "poly_pocket") {
      const groups = el("select"), add = el("button", "新增島邊界"), remove = el("button", "移除此島");
      groups.setAttribute("aria-label", "口袋邊界組");
      choices(groups, Object.fromEntries(["外框", ...item.rings.map((_, i) => "島 " + (i + 1))].map((v, i) => [i, v])), String(item.region));
      groups.onchange = () => { item.region = +groups.value; paint(); };
      add.onclick = () => { item.rings.push([]); item.region = item.rings.length; changed(); paint(); };
      remove.disabled = !item.region;
      remove.onclick = () => { item.rings.splice(item.region - 1, 1); item.region = 0; changed(); paint(); };
      const bar = el("div", undefined, "row");
      bar.append(groups, add, remove);
      pick.append(bar);
    }
    const camera = cadCameras.get(cad)?.();
    const overlays = (partDraft.scene_objects ?? []).map(sceneFace);
    const frame=cad.kind==="blank" && partDraft.setups.find(s=>s.id===item.setup);
    const read = cadPicker(pick, cad, mode ?? "view", mode ? (item.region ? item.rings[item.region - 1] : item.ids) : [], v => {
      if (item.region) item.rings[item.region - 1] = v; else item.ids = v;
      changed();
    }, camera, overlays,null,frame?{label:"G"+frame.wcs,origin:frame.model_origin_mm,axes:frame.model_axes}:null);
    cadCameras.set(cad, read);
    stagePicker = read;
    if(guides.length)read.setGuides(guides);
    stagePlanes(item);
    if (op && treeAutoPath) showPaths(read);
  }
  const pathNote = el("p", undefined, "editor-hint");
  async function showPaths(read) {
    const part = partDraft, ticket = partTicket;
    pathNote.textContent = uiText("載入刀路中…");
    pick.append(pathNote);
    try {
      const result = await partPlan(part);
      if (ticket !== partTicket || !pick.isConnected) return;
      const paths = operationPaths(part, result, op);
      read.setPaths(paths);
      pathNote.textContent = paths.length ? uiText("刀路依移動類型著色，可在下方圖例自訂顏色或隱藏。") : uiText("此刀路的座標無法疊加在模型上。");
    } catch (e) {
      if (pick.isConnected) pathNote.textContent = uiText("無法顯示刀路：") + e.message;
    }
  }
  paint();
}
function toolpathPreview(host, part, plan, id) {
  const trace = toolpathTrace(plan,id), report = plan.operations.find(r => r.id === id);
  const moves = displayMoves(part, plan, report, trace), trimming = report?.plan?.voxel_rest;
  const canDraw = trace.length >= 2 && moves?.[0]?.xyz;
  if (!trimming && !canDraw) return;
  const section = propertySection(host, "刀路預覽");
  cornerFeedReport(section,report?.plan?.corner_slowdown);
  const source = report?.job?.parameters?.native_source;
  if (source?.fixture_bounds_mm?.length) {
    section.append(el("p", uiText("已納入 {count} 個場景治具搜尋刀軸", {count:source.fixture_bounds_mm.length})));
  }
  const sides = source?.access_links?.flat(1) ?? [];
  const axes = source?.access_axes?.flat(1) ?? [];
  if (sides.length) {
    section.append(el("p", uiText("已驗證 {count} 段側移進退刀", {count:sides.filter(link => link.length).length})));
    const radius = report.job.parameters.dia / 2;
    const legs = sides.map((link, side) => {
      if (!axes[side]?.length) return Math.max(0,link.length - 1);
      // The first low point is sideways from contact. A later point can
      // share its predecessor's ball center and rotate in place.
      return 1 + link.slice(1, -1).filter((point, i) => {
        const before = axes[side][i], after = axes[side][i+1];
        const dx = point[0] - link[i][0] + radius*(after[0]-before[0]);
        const dy = point[1] - link[i][1] + radius*(after[1]-before[1]);
        return Math.hypot(dx,dy) > 1e-6;
      }).length;
    });
    const turns = Math.max(...legs);
    if (turns > 1) section.append(el("p", uiText("單條進退刀最多 {count} 個轉折", {count:turns})));
    const swivels = axes.filter(link => link.length).length;
    if (swivels) section.append(el("p", uiText("已驗證 {count} 段進退刀途中換姿", {count:swivels})));
    const combined = legs.filter((n, i) => n > 1 && axes[i]?.length).length;
    if (combined) section.append(el("p", uiText("其中 {count} 段結合多次側移與換姿", {count:combined})));
  }
  if (trimming) {
    const label = trimming.mode === "native_ball" ? "依三維剩料保留 {kept}／{total} 道候選刀路" : "依三維剩料保留 {kept}／{total} 段候選切削";
    section.append(el("p", uiText(label, {kept:trimming.retained_passes, total:trimming.candidate_passes})));
    if (trimming.omitted_spans?.length) {
      section.append(el("p", uiText("已略過 {count} 段道內空切", {count:trimming.omitted_spans.length})));
    }
  }
  if (!canDraw) return;
  const canvas = el("canvas", undefined, "toolpath-preview");
  canvas.width = 480; canvas.height = 260;
  const turning = report.plan.coordinates.startsWith("XZ");
  const projected = turning ? moves.map(m=>[m.xyz[2],m.xyz[0]]) : moves.map(m=>m.xyz);
  canvas.setAttribute("aria-label", turning ? "刀路 XZ 預覽" : "刀路 XY 預覽");
  const cuts = trace.filter(m => m.kind === "cut").length;
  section.append(canvas, uiBind(el("small"), "{points} 個機台位置 · {cuts} 段切削", () => ({points: trace.length, cuts})));
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x,y] of projected) { x0 = Math.min(x0,x); x1 = Math.max(x1,x); y0 = Math.min(y0,y); y1 = Math.max(y1,y); }
  const s = Math.min(440 / Math.max(x1 - x0, 0.01), 220 / Math.max(y1 - y0, 0.01));
  const at = q => [240 + (q[0] - (x0 + x1) / 2) * s, 130 - (q[1] - (y0 + y1) / 2) * s];
  const g = canvas.getContext("2d");
  g.fillStyle = "#1f2627"; g.fillRect(0, 0, 480, 260);
  const paint = () => { g.fillStyle = "#1f2627"; g.fillRect(0, 0, 480, 260); drawToolpathSegments(g, projected.map(at), categories); };
  const categories = toolpathCategories(moves);
  uiRedraw.set(canvas, paint);
  paint();
}
async function applyToolpathEdit(part, current, signal) {
  const isOp = current.kind === "op", item = current.item;
  const cad = part.cad ?? null;
  const key = item.job.method, mode = treeGeometryMode(cad, key, item), spec = treeMethodSpec(key);
  const job = structuredClone(item.job);
  job.post = projectPost(part);
  const original=isOp && part.operations[current.index];
  const keepPatch=mode && key==="surface_equidistant" && original?.job?.parameters.drive_facets &&
    !original.geometry_rebind_required && JSON.stringify(original.faces)===JSON.stringify(item.ids);
  const s = part.setups.find(x => x.id === item.setup);
  if (!s) throw Error(uiText("請重新選取刀路裝夾。"));
  if (mode) {
    if (!item.ids.length) throw Error("請先在中央 3D 視圖選取加工幾何。");
    if (item.rings.some(r => !r.length)) throw Error("每個島邊界都需要選取邊。");
    const first = isOp ? current.index === 0 && part.operations.length === 1 : !part.operations.length;
    if(!keepPatch)prepareCadJob(cad, s, key, job, item.ids, first && item.origin === "geometry");
  }
  const op = isOp ? structuredClone(part.operations[current.index]) : {};
  if (item.dropPathEdits) delete op.path_edits;
  if(mode==="hole_edges" && cadDrillSized.has(key) && item.pilotDia) {
    op.pilot_dia_mm=job.parameters.dia=item.pilotDia;
  } else delete op.pilot_dia_mm;
  if(!keepPatch)delete job.parameters.drive_facets;
  Object.assign(op, {id: item.id, setup: s.id, job});
  const holeDia = mode === "hole_edges" && cadDrillSized.has(key) ? job.parameters.dia : undefined;
  const tool = assignToolChoice(part,op,item.toolChoice ?? initialToolChoice(part,job,item.tool));
  if (holeDia!==undefined && Math.abs(holeDia-tool.diameter_mm)>1e-6) throw Error("請選擇與圓孔直徑相符的鑽刀。");
  if (key === "native_ball_uv") await prepareNativeFace(cad, s, item.ids, job, tool, part, !!item.voxelSource, signal);
  if (part.material_id && item.manualCutting) op.manual_cutting = true;
  else delete op.manual_cutting;
  const limits=supportsToolpathLimits(item,op), links=activeToolpathLinks(item,op);
  if(limits && item.regionLimit)op.machining_region=structuredClone(item.regionLimit);
  else delete op.machining_region;
  if(links)op.links=structuredClone(links);
  else delete op.links;
  const corner=activeCornerFeed(item,op);
  if(corner)op.corner_slowdown=structuredClone(corner);
  else delete op.corner_slowdown;
  delete op.stock_from; delete op.stock_transfer; delete op.voxel_rest; delete op.voxel_rest_source;
  if (acceptsVoxelRest(key) && item.voxelSource) {
    op.voxel_rest = true;
    if (item.voxelSource === "in_process") op.voxel_rest_source = item.voxelSource;
  }
  if (isRestGrid(key) && item.stockFrom) {
    op.stock_from = item.stockFrom;
    if (item.stockTransfer) op.stock_transfer = structuredClone(item.stockTransfer);
  }
  if (mode || (isOp && (item.method !== key || item.geometry === false))) for (const k of treeGeometryKeys) delete op[k];
  if (mode) {
    bindCad(op, mode, item.ids, cad);
    if (key==="mesh_trace" || ((key === "mesh_rough" || key === "mesh_adaptive" || (cad.mesh && key.startsWith("mesh_"))) && (!job.parameters.grid_origin_mm || item.ids.length !== cad.faces.length))) op.limit_to_faces = true;
    if (item.rings.length) op.island_edges = structuredClone(item.rings);
  }
  delete op.safe_plane_mm; delete op.z_range;
  if (limits) {
    if (item.safePlane !== "") op.safe_plane_mm = item.safePlane;
    const range = {};
    if (item.zTop !== "") range.top_mm = item.zTop;
    if (item.zBottom !== "") { range.bottom_mm = item.zBottom; if (item.zMode === "clamp") range.bottom_mode = "clamp"; }
    if (Object.keys(range).length) op.z_range = range;
  }
  // Typed JSON edits, removed limits or a changed method can invalidate the control points.
  syncSketchMetadata(op,item.drawing);
  if (isOp) part.operations[current.index] = op;
  else {
    useInitialMillStock(part);
    part.operations.push(op);
  }
  return op;
}
// A trial and a commit run the same binding and planning checks. No editor or
// stock reference changes until every operation on the private copy succeeds.
const toolpathEditVersions = new WeakMap();
async function planToolpathEdits(current, ticket, progress, active, edits, signal, inspect=false) {
  const base = partDraft, drafts = partToolpathDrafts(base);
  const versions = new Map(edits.map(({item})=>[item, toolpathEditVersions.get(item)]));
  const stale = () => Error(uiText("專案已變更，請重新計算刀路。"));
  function checkCurrent() {
    signal?.throwIfAborted();
    if (!active() || ticket !== partTicket || partDraft !== base ||
        versions.size !== edits.length || !versions.has(current.item)) throw stale();
    for (const {op, index, item} of edits) {
      if (toolpathEditVersions.get(item) !== versions.get(item) ||
          (op ? base.operations[index] !== op || toolpathEdits.get(op) !== item : !drafts.includes(item))) throw stale();
    }
  }
  progress?.step("準備加工幾何", 0, 2);
  await new Promise(requestAnimationFrame);
  checkCurrent();
  const part = structuredClone(base), renames = new Map();
  let index;
  for (const edit of edits) {
    const {item,op} = edit;
    if (item.errors.size || item.manual) throw Error(item.id+" · "+uiText([...item.errors.values()][0] ?? "請先修正刀路設定。"));
    if (op && op.id !== item.id) renames.set(op.id,item.id);
    if (item === current.item) index = op ? edit.index : part.operations.length;
    try {
      await applyToolpathEdit(part, edit, signal);
    } catch (e) {
      if (edits.length > 1 && e.name !== "AbortError") throw Error(item.id+" · "+e.message);
      throw e;
    }
    checkCurrent();
  }
  // Apply renames once, after the children have been edited. Otherwise an
  // edited child can write its old stock_from back over the new reference.
  for (const op of part.operations) if (renames.has(op.stock_from)) op.stock_from = renames.get(op.stock_from);
  for (const pair of part.dual_channels ?? []) {
    for (const side of ["first","second"]) if (renames.has(pair[side])) pair[side] = renames.get(pair[side]);
  }
  const ids = part.operations.map(op=>op.id);
  if (new Set(ids).size !== ids.length) throw Error(uiText("刀路名稱已被使用。"));
  const repairing = cadRebindPending(part);
  let result, summary;
  if (repairing) checkWorkpieceFile(part);
  else {
    await refreshNativeMachineTravel(part, true, signal);
    checkCurrent();
    if (inspect) {
      const checked=await nativeCall("inspect-summary",{project:part,include_report:true},undefined,signal);
      result=checked.plan; summary=checked.inspection_summary;
    } else result = progress ? await timedPlan(current.item.job.method, part, progress, 1, 2) : await nativeCall("plan", part, undefined, signal);
  }
  checkCurrent();
  return {part, index, result, repairing, renames, summary, checkCurrent};
}
async function computeToolpath(current, ticket, progress, active, edits = [current], signal) {
  const candidate = await planToolpathEdits(current,ticket,progress,active,edits,signal);
  return commitToolpathEdits(edits, candidate, progress);
}
// Commit the exact preview. Revalidate its project, selected drafts and edit
// versions at the last synchronous boundary before changing the undo history.
function commitToolpathEdits(edits, {part,index,result,repairing,renames,checkCurrent}, progress) {
  const op = part.operations[index];
  progress?.done(repairing ? uiText("已套用選取，整件仍有待修正的 CAD 參照。") : "刀路計算完成");
  checkCurrent();
  for (const edit of edits) if (edit.item.title) operationTitles.set(part.name + "\u0000" + edit.item.id, edit.item.title);
  const drafts = partToolpathDrafts(partDraft);
  for (const edit of edits) {
    if (edit.op) toolpathDirty.delete(edit.op);
    else drafts.splice(drafts.indexOf(edit.item),1);
  }
  if (renames.size) {
    const update = item => {
      for (const variant of [item, ...(methodVariants.get(item)?.values() ?? [])]) {
        if (renames.has(variant.stockFrom)) variant.stockFrom = renames.get(variant.stockFrom);
      }
    };
    drafts.forEach(update);
    partDraft.operations.forEach((source,i)=>{
      if (!toolpathDirty.has(source)) return;
      const copy = toolpathEdits.get(source);
      update(copy);
      // The automatically renamed stock_from is the only committed change
      // to this operation. Keep its independent, uncommitted editor intact.
      toolpathEdits.set(part.operations[i],copy);
      toolpathDirty.add(part.operations[i]);
    });
  }
  if (result) toolpathPlans.set(part, {ticket: partTicket + 1, result}); // openPart advances the ticket once.
  cadTwinMode = false;
  openPart(part, index, "cad", {kind: "op", index});
  if (result && edits.length > 1) return note(uiText("已重算 {count} 道修改與後續刀路。",{count:edits.length}));
  note(result ? uiText("已計算 {id} 的刀路 · {points} 個機台位置。", {id: op.id, points: toolpathTrace(result,op.id).length})
    : uiText("已套用選取，整件仍有待修正的 CAD 參照。"));
}
