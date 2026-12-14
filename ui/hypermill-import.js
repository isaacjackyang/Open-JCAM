// hyperMILL job lists come from the native engine (local workbench) or the same Rust code
// (WebAssembly in the offline page); the page only transfers the DWG and turns the
// returned jobs into feature-tree drafts that the user still reviews and computes.
async function hyperMillJoblist(file) {
  const bridge = document.querySelector('meta[name="axiscam-step"]');
  if (bridge) {
    const res = await streamFetch("/hypermill", {method: "POST", headers: {"X-AxisCAM-Key": bridge.content, "X-AxisCAM-Name": encodeURIComponent(file.name)}, body: file}, "匯入 hyperMILL 圖檔");
    const data = await res.json();
    if (!res.ok) throw Error(data.error || "hyperMILL 工單匯入失敗");
    return data;
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return nativeCall("import-hypermill", {dwg_base64: btoa(binary), source: file.name});
}
function pickHyperMill(cad, matching) {
  const input = el("input");
  input.type = "file";
  input.accept = ".dwg";
  input.onchange = async () => {
    const file = input.files[0];
    if (!file) return;
    note(uiText("讀取 {name} 的 hyperMILL 工單…", {name: file.name}));
    try {
      const ticket = partTicket, revision = cadRevision;
      const jobs = await hyperMillJoblist(file);
      if (ticket !== partTicket || revision !== cadRevision) return;
      applyHyperMill(jobs, cad, matching);
    } catch (e) {
      const stale = /unknown command|import-hypermill/.test(e.message);
      note(stale ? uiText("離線頁面的 Rust 核心是舊版，請重新建置 WebAssembly，或用 START_UI 開啟工作台。") : e.message, true);
    }
  };
  input.click();
}
function hyperMillValue(name, value) {
  const d = CAM_METHODS.common[name];
  return typeof value === "number" && value >= (d.minimum ?? -Infinity) && value <= (d.maximum ?? Infinity);
}
// Tools join the project library; each job becomes a draft with its tool, cutting
// data, safe plane and Z range. Jobs without a matching method are flagged.
function applyHyperMill(data, cad, matching) {
  if (data?.kind !== "hypermill_joblist") throw Error("這不是 hyperMILL 工單資料。");
  let part = partDraft;
  if (cad && !matching) {
    if (part.tool_library_name) throw Error("請先以此版本更新目前零件模型，再匯入工單。");
    part = newMillPart(cad.source.replace(/\.(step|stp|igs|iges|cad\.json)$/i, ""));
    part.cad = cad;
  }
  const library = data.tool_library.tools, fresh = !part.operations.length && !partToolpathDrafts(part).length;
  let tools = fresh ? structuredClone(library) : structuredClone(part.tools);
  const skipped = [];
  if (!fresh) for (const t of library) {
    if (tools.some(x => x.id === t.id)) continue;
    if (tools.some(x => t.slot >= x.slot && t.slot < x.slot + (x.occupied_slots ?? 1))) { skipped.push(t.id); continue; }
    tools.push(structuredClone(t));
  }
  const capacity = part.machine.magazine_capacity;
  if (capacity) {
    const over = tools.filter(t => t.slot + (t.occupied_slots ?? 1) - 1 > capacity);
    skipped.push(...over.map(t => t.id));
    tools = tools.filter(t => !over.includes(t));
  }
  checkToolLibrary(tools);
  if (part !== partDraft && !replaceWorkpiece(part, "cad", undefined, false)) return;
  part.tools = tools;
  partTicket++;
  if (fresh) part.tool_library_name = data.tool_library.name.slice(0, 100);
  const allowed = new Set(treeMethodChoices(part).map(([k]) => k));
  const missingCorner = (data.tools??[]).filter(t=>t.type_code==="3" && !t.library_id);
  let manual = 0, first = null;
  for (const job of data.jobs) {
    const method = job.method && allowed.has(job.method) ? job.method : null;
    const draft = newToolpathDraft(part, part.cad ?? null);
    if (method) {
      draft.job = newMethod(method);
      draft.job.post = projectPost(part);
      for (const [k, v] of Object.entries(job.parameters)) if (k in draft.job.parameters) draft.job.parameters[k] = v;
    } else { manual++; draft.manual = true; }
    for (const k of ["spindle_rpm", "feed_mm_min", "entry_feed_mm_min"]) if (hyperMillValue(k, job[k])) draft.job[k] = job[k];
    const tool = part.tools.find(t => t.id === job.tool_id);
    draft.tool = tool && toolFitsMethod(tool.role,draft.job.method) ? tool.id : treeTools(part, draft.job.method)[0]?.id ?? "";
    const missing=missingCorner.find(t=>t.slot===job.tool_slot);
    if (missing || (tool?.role==="bull" && draft.tool!==tool.id)){
      draft.tool="";
      draft.toolChoice={mode:"manual",role:"bull",slot:String(job.tool_slot),typed:true,
        dia:String(missing?.diameter_mm??tool?.diameter_mm??""),corner_radius_mm:tool?.corner_radius_mm??""};
    }
    draft.title = job.name;
    if (typeof job.safe_plane_mm === "number") draft.safePlane = job.safe_plane_mm;
    if (typeof job.top_z_mm === "number" && typeof job.bottom_z_mm === "number" && job.top_z_mm > job.bottom_z_mm) {
      draft.zTop = job.top_z_mm;
      draft.zBottom = job.bottom_z_mm;
    }
    first ??= draft;
  }
  if (first) treeSelection = {kind: "draft", uid: first.uid};
  treeCollapsed.delete("tools");
  render();
  const frame = data.frames.find(f => f.id >= 0) ?? data.frames[0];
  let message = uiText("已匯入 hyperMILL 工單「{name}」：{tools} 把刀、{jobs} 條刀路草稿。", {name: data.joblist || data.source, tools: library.length - skipped.length, jobs: data.jobs.length});
  if (manual) message += " " + uiText("{count} 條沒有對應工法，標示為「需選工法」。", {count: manual});
  if(missingCorner.length)message+=" "+uiText("圓鼻刀缺少有效刀尖 R，請確認刀具尺寸。");
  if (skipped.length) message += " " + uiText("刀位衝突或超出刀庫容量而略過：{tools}。", {tools: skipped.join("、")});
  if (frame?.origin_mm) message += " " + uiText("安全平面與 Z 範圍沿用 hyperMILL 座標「{frame}」（原點 {origin}）。請選取加工曲面後再計算。", {frame: frame.name, origin: frame.origin_mm.join(", ")});
  note(message);
}
