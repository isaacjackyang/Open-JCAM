let geometryDraft = structuredClone(CAM_EXAMPLE),
  liveView = null,
  computeToken = 0,
  worker = null;
let previousResult = null;
const pending = new Map();
let callId = 0, activeWasmCall = null;
function cancelView() {
  computeToken++;
  liveView?.dispose();
  liveView = null;
}
// The Rust core reports planning stages through the imported env.progress(stage, done, total).
// A part or job on a large STL names the desktop engine's mesh cache, which the in-page
// WebAssembly core cannot read: the local workbench runs those commands natively.
function usesMeshCache(project) {
  const p = project?.project ?? project;
  const q = p?.parameters;
  return !!(p?.cad?.mesh?.cache || q?.mesh?.mesh_cache || q?.surface_mesh?.mesh_cache);
}
async function desktopCall(command, project, onProgress, job) {
  const bridge = document.querySelector('meta[name="axiscam-step"]');
  if (!bridge) throw Error(uiText("大型 STL 零件需在桌面工作台以原生引擎計算，請用 START_UI.cmd（或 open-jcam serve） 開啟。"));
  const res = await fetch("/native", {method: "POST", headers: {"X-AxisCAM-Key": bridge.content,
    ...(job ? {"X-AxisCAM-Job": job.id} : {}), "Content-Type": "application/json"}, signal: job?.signal,
    body: JSON.stringify({command, project})});
  if (!res.ok) throw Error((await res.json().catch(() => ({}))).error || uiText("原生引擎呼叫失敗"));
  const reader = res.body.getReader(), decoder = new TextDecoder();
  // One result can span hundreds of chunks. Scan each character only once.
  const fragments = [];
  let result = null;
  const take = line => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.progress) onProgress?.(msg.progress);
    else result = msg;
  };
  for (;;) {
    const {value, done} = await reader.read();
    if (done) break;
    const chunk = decoder.decode(value, {stream: true});
    let offset = 0, cut;
    while ((cut = chunk.indexOf("\n", offset)) >= 0) {
      fragments.push(chunk.slice(offset, cut));
      take(fragments.join(""));
      fragments.length = 0;
      offset = cut + 1;
    }
    if (offset < chunk.length) fragments.push(chunk.slice(offset));
  }
  fragments.push(decoder.decode());
  take(fragments.join(""));
  if (!result) throw Error(uiText("原生引擎沒有回應"));
  if (result.error) throw Error(result.error);
  return result.value;
}
// Desktop requests and offline worker calls use separate cancellation paths.
function desktopRoute(command, project) {
  const input = project?.project ?? project;
  const adaptive = input?.method === "mesh_adaptive" || input?.operations?.some?.(op => op.job?.method === "mesh_adaptive");
  if (adaptive) return "adaptive";
  return usesMeshCache(project) && !command.startsWith("import-") ? "mesh" : null;
}
function nativeCall(command, project, onProgress, signal) {
  const route = desktopRoute(command, project);
  return withProgress(CALL_TITLES[command] ?? "計算中", onProgress,
    (report, job) => engineCall(command, project, report, job, route), command, !!route, signal);
}
function engineCall(command, project, onProgress, job, route = desktopRoute(command, project)) {
  if (project?.project && (command==="stock-history" || command==="replay-gcode" ||
      (command==="replay-nc" && project.fine_preview))) {
    project={...project,reuse_preview:true};
  }
  if (route === "adaptive" && !document.querySelector('meta[name="axiscam-step"]')) {
    throw Error(uiText("三角網格三維自適應開粗需在桌面工作台計算，請用 START_UI.cmd 或 open-jcam serve 開啟。"));
  }
  if (route) return desktopCall(command, project, onProgress, job);
  const id = ++callId, signal = job?.signal;
  signal?.throwIfAborted();
  // postMessage snapshots an immediate call synchronously. Waiting inputs need
  // their own snapshot because the editor can change them before dispatch.
  const queued = pending.size > 0;
  const message = {id, command, project: queued ? structuredClone(project) : project};
  return new Promise((resolve, reject) => {
    const task = {id, message, resolve, reject, onProgress, signal, waiting: job?.waiting};
    task.cancel = () => interruptWasmCall(task, signal.reason);
    signal?.addEventListener("abort", task.cancel, {once: true});
    pending.set(id, task);
    if (queued) task.waiting?.(true);
    dispatchWasmCall();
  });
}
// Only the running call is sent to the worker. Terminating synchronous WASM
// cannot discard another call or its progress listener.
function dispatchWasmCall() {
  if (activeWasmCall || !pending.size) return;
  const task = activeWasmCall = pending.values().next().value;
  try {
    task.waiting?.(false);
    wasmWorker().postMessage(task.message);
    task.message = null;
  } catch (e) { interruptWasmCall(task, e); }
}
function finishWasmCall(task, error, value) {
  if (!pending.delete(task.id)) return;
  task.signal?.removeEventListener("abort", task.cancel);
  if (activeWasmCall === task) {
    activeWasmCall = null;
    queueMicrotask(dispatchWasmCall);
  }
  if (error) task.reject(error);
  else task.resolve(value);
}
function interruptWasmCall(task, error) {
  if (activeWasmCall === task) {
    worker?.terminate();
    worker = null;
  }
  finishWasmCall(task, error);
}
function wasmWorker() {
  if (!worker) {
    const source = `let modulePromise,current=0;const stages=${JSON.stringify(CAM_PROGRESS_STAGES)};
      const imports={env:{progress:(s,done,total,fraction)=>postMessage({id:current,progress:{stage:stages[s]??"other",done,total,fraction}})}};
      onmessage=async({data:{id,command,project}})=>{try{
      modulePromise??=WebAssembly.instantiate(Uint8Array.from(atob('${CAM_WASM}'),c=>c.charCodeAt(0)),imports);
      const e=(await modulePromise).instance.exports,b=new TextEncoder().encode(JSON.stringify({command,project})),p=e.reserve(b.length);current=id;
      new Uint8Array(e.memory.buffer,p,b.length).set(b);const n=e.execute(),o=e.output();
      postMessage({id,value:JSON.parse(new TextDecoder().decode(new Uint8Array(e.memory.buffer,o,n)))});
    }catch(err){postMessage({id,value:{error:String(err)}});}};`;
    const url = URL.createObjectURL(
      new Blob([source], { type: "text/javascript" }),
    );
    try { worker = new Worker(url); }
    finally { URL.revokeObjectURL(url); }
    const current = worker;
    worker.onmessage = ({ data: { id, value, progress } }) => {
      const task = activeWasmCall;
      if (worker !== current || task?.id !== id) return;
      if (progress) { task.onProgress?.(progress); return; }
      finishWasmCall(task, value?.error ? Error(value.error) : null, value);
    };
    worker.onerror = worker.onmessageerror = e => {
      if (worker !== current || !activeWasmCall) return;
      interruptWasmCall(activeWasmCall, Error(e.message || uiText("原生引擎沒有回應")));
    };
  }
  return worker;
}
function downloadText(name, raw, type) {
  const url = URL.createObjectURL(new Blob([raw], { type })),
    link = el("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function machining(content) {
  const inspect=el('button','檢查目前零件的逐刀剩料');inspect.disabled=!partDraft.operations.length;inspect.onclick=()=>switchProjectStage('simulation');content.append(inspect);
  const job = geometryDraft;
  const toolbar = el("div", undefined, "row actions"),
    run = el("button", "計算刀路與剩料", "primary"),
    saveProject = el("button", "儲存加工專案"),
    post = el("button", "匯出 NC 草稿");
  const demo = el("button", "載入直槽範例");
  toolbar.append(run, saveProject, post, demo);
  content.append(toolbar);
  const board = el("div", undefined, "cam-view"),
    stats = el("div", undefined, "cam-stats"),
    track = el("div", undefined, "row track");
  content.append(board, track, stats);
  const info = el(
    "p",
    "模型使用方料、垂直平刀與指定中心線。夾具、刀柄干涉與實機校驗尚待驗證。",
  );
  content.append(info);
  const details = el("details"),
    summary = el("summary", "編輯毛坯、刀具及路徑");
  details.append(summary);
  content.append(details);
  const form = el("form"),
    dims = el("div", undefined, "grid");
  details.append(form);
  form.append(dims);
  function input(label, initial, set) {
    const l = el("label", label),
      c = el("input");
    c.type = "number";
    c.step = "any";
    c.required = true;
    c.min = "0.0001";
    c.value = initial;
    c.oninput = () => {
      set(c.valueAsNumber);
      invalidate();
    };
    l.append(c);
    dims.append(l);
  }
  ["X", "Y", "Z"].forEach((k, i) =>
    input("毛坯 " + k + " (mm)", job.stock_mm[i], (v) => (job.stock_mm[i] = v)),
  );
  input("切削進給 (mm/min)", job.feed_mm_min, (v) => (job.feed_mm_min = v));
  input(
    "入刀進給 (mm/min)",
    job.entry_feed_mm_min,
    (v) => (job.entry_feed_mm_min = v),
  );
  input("主軸轉速 (rpm)", job.spindle_rpm, (v) => (job.spindle_rpm = v));
  const toolLabel = el("label", "使用刀具"),
    tool = el("select");
  toolLabel.append(tool);
  dims.append(toolLabel);
  const tools = config.tools.filter((t) => ["endmill","end_mill"].includes(t.type));
  choices(
    tool,
    {
      "": "請選擇平刀",
      ...Object.fromEntries(
        tools.map((t) => [t.id, t.id + " · Ø" + t.diameter_mm]),
      ),
    },
    tools.some((t) => t.id === job.tool_id) ? job.tool_id : "",
  );
  tool.onchange = () => {
    job.tool_id = tool.value;
    invalidate();
  };
  const routes = el("div");
  form.append(routes);
  function drawPaths() {
    routes.replaceChildren();
    job.paths.forEach((path, i) => {
      const row = el("div", undefined, "route"),
        label = el("label", "路徑 " + (i + 1) + " · XY 點列 (mm，每行 X,Y)"),
        area = el("textarea");
      area.value = path.points.map((p) => p.join(", ")).join("\n");
      area.rows = Math.min(5, Math.max(2, path.points.length));
      area.required = true;
      label.append(area);
      area.oninput = () => {
        path.points = area.value
          .split("\n")
          .map((line) =>
            line.split(",").map((s) => (s.trim() === "" ? NaN : Number(s))),
          );
        invalidate();
      };
      const depthLabel = el("label", "深度 (mm)"),
        d = el("input");
      d.type = "number";
      d.step = "any";
      d.min = ".0001";
      d.required = true;
      d.value = path.depth_mm;
      d.oninput = () => {
        path.depth_mm = d.valueAsNumber;
        invalidate();
      };
      depthLabel.append(d);
      const rem = el("button", "刪除路徑");
      rem.type = "button";
      rem.disabled = job.paths.length === 1;
      rem.onclick = () => {
        job.paths.splice(i, 1);
        drawPaths();
        invalidate();
      };
      row.append(label, depthLabel, rem);
      routes.append(row);
    });
  }
  const add = el("button", "新增路徑");
  add.type = "button";
  add.onclick = () => {
    job.paths.push(structuredClone(job.paths.at(-1)));
    drawPaths();
    invalidate();
  };
  form.append(add);
  form.onsubmit = (e) => e.preventDefault();
  drawPaths();
  const cad = el("div", undefined, "row actions"),
    dxf = el("input"),
    loadDxf = el("button", "以 DXF 取代路徑"),
    unit = el("select"),
    depth = el("input");
  dxf.type = "file";
  dxf.accept = ".dxf";
  dxf.hidden = true;
  unit.setAttribute("aria-label", "DXF 圖面單位");
  choices(
    unit,
    { auto: "圖面指定單位", mm: "以 mm 讀取", inch: "以 inch 讀取" },
    "auto",
  );
  depth.type = "number";
  depth.step = "any";
  depth.min = ".0001";
  depth.value = job.paths[0].depth_mm;
  depth.setAttribute("aria-label", "DXF 匯入切深 (mm)");
  depth.style.width = "90px";
  loadDxf.type = "button";
  loadDxf.onclick = () => dxf.click();
  cad.append(loadDxf, unit, el("span", "切深 mm"), depth, dxf);
  details.append(
    cad,
    el(
      "p",
      "DXF 中心線沿用圖面 XY 座標。支援 LINE、多段線與圓弧，圓弧弦差為 0.01 mm。",
    ),
  );
  dxf.onchange = async () => {
    const f = dxf.files[0];
    if (!f) return;
    try {
      const paths = dxfPaths(await f.text(), unit.value, depth.valueAsNumber);
      job.paths = paths;
      drawPaths();
      invalidate();
      note("已載入 " + paths.length + " 條 DXF 中心線。");
    } catch (e) {
      note(e.message, true);
    } finally {
      dxf.value = "";
    }
  };
  function current() {
    return { ...job, setup: config, tool_id: tool.value };
  }
  function invalidate() {
    cancelView();
    previousResult = null;
    board.replaceChildren(el("p", "參數已改變，請重新計算。"));
    stats.replaceChildren();
    post.disabled = true;
    track.replaceChildren();
    run.disabled = false;
  }
  function show(report) {
    const project = {...current(), ...report.effective_rates};
    const scene = CAM_VIEW.mount(board, report);
    const passes = [], samples = [];
    for (const [i, move] of report.moves.entries()) {
      if (!passes.length || passes[passes.length - 1].path !== move.path)
        passes.push({first_step:i, path:move.path, operation:"中心線", tool:project.tool_id});
      if (i === 0) continue;
      const previous = report.moves[i - 1].xyz;
      const length = Math.hypot(...move.xyz.map((v, k) => v - previous[k]));
      const feed = move.kind === "entry" ? project.entry_feed_mm_min : project.feed_mm_min;
      const count = ["cut", "entry"].includes(move.kind)
        ? Math.min(32, Math.max(1, Math.ceil(300 * length / feed))) : 1;
      for (let j = 1; j <= count; j++) samples.push(i - 1 + j / count);
    }
    track.replaceChildren();
    const player = passPlayback(track, {passes, last_step:report.moves.length - 1}, samples, scene.seek);
    liveView = {dispose() { player.dispose(); scene.dispose(); }};
    stats.replaceChildren();
    for (const [label, num] of [
      ["材料移除", report.removed_mm3.toFixed(3) + " mm³"],
      ["刀位數", String(report.moves.length)],
      ["材料網格", report.grid.nx + " × " + report.grid.ny],
    ]) {
      const tile = el("div", undefined, "tile");
      tile.append(el("small", label), el("strong", num));
      stats.append(tile);
    }
    post.disabled = false;
  }
  run.onclick = async () => {
    if (!form.reportValidity()) return;
    cancelView();
    const token = computeToken,
      j = current();
    previousResult = null;
    run.disabled = true;
    post.disabled = true;
    track.replaceChildren();
    board.replaceChildren(el("p", "正在計算刀路與材料移除…"));
    stats.replaceChildren();
    try {
      const report = await nativeCall("simulate", j);
      if (token !== computeToken) return;
      previousResult = { key: JSON.stringify(j), report };
      show(report);
      note("已完成方料材料移除計算。");
    } catch (err) {
      if (token === computeToken) {
        board.replaceChildren(el("p", "請檢查工序與刀具設定。"));
        note(err.message, true);
      }
    } finally {
      if (token === computeToken) run.disabled = false;
    }
  };
  saveProject.onclick = async () => {
    if (!form.reportValidity()) return;
    try {
      const j = current();
      await nativeCall("plan", j);
      downloadText(
        "Open-JCAM.project.json",
        JSON.stringify(j, null, 2),
        "application/json",
      );
    } catch (e) {
      note(e.message, true);
    }
  };
  post.onclick = async () => {
    try {
      const project = current(),
        r = await nativeCall("post", project);
      await nativeCall("verify", { project, nc: r.nc });
      note("已回讀並核對 NC 刀位、進給及主軸狀態。");
      downloadText(
        "Open-JCAM-" + config.post + "-draft." + r.extension,
        r.nc,
        "text/plain",
      );
    } catch (e) {
      note(e.message, true);
    }
  };
  demo.onclick = () => {
    remember();
    config = structuredClone(CAM_EXAMPLE.setup);
    geometryDraft = structuredClone(CAM_EXAMPLE);
    previousResult = null;
    render();
  };
  post.disabled = true;
  if (previousResult?.key === JSON.stringify(current()))
    show(previousResult.report);
  else if (
    config.machine === "xyz" &&
    config.operation === "mill" &&
    tool.value
  )
    run.click();
  else
    board.append(
      el("p", "請選擇 C 型三軸、三軸銑削及一把平刀，或載入直槽範例。"),
    );
}
