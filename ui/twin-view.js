// The CAD view can replay the plan or a verified virtual rotary mill program.
let cadTwinMode = false, twinDetail = false;
const twinCache = new WeakMap();
const twinShow = {machine: true, holder: true, stock: true, path: true};
const planDurations = new Map();

// Staged progress for core calls. The cores report planning stages (operation i of n,
// trace, fixtures); without those reports the bar inside a stage is an estimate from
// the previous run of the same kind, never more than 95 %.
function progressPanel(host) {
  const box = el("div", undefined, "calc-progress"), label = el("span", undefined, "calc-label");
  const bar = el("div", undefined, "calc-bar"), fill = el("div", undefined, "calc-fill"), time = el("span", undefined, "calc-time");
  bar.append(fill);
  bar.setAttribute("role", "progressbar");
  bar.setAttribute("aria-valuemin", "0");
  bar.setAttribute("aria-valuemax", "100");
  box.append(label, bar, time);
  host.append(box);
  const started = performance.now();
  let stage = 0, stages = 1, stageStart = started, estimate = 0, timer = 0, finished = false, reported = null, baseLabel = "";
  function paint() {
    if (finished || !box.isConnected) return;
    const now = performance.now(), within = reported ?? (estimate ? Math.min(0.95, (now - stageStart) / estimate) : 0);
    const pct = Math.round(100 * (stage + within) / stages);
    fill.style.width = pct + "%";
    fill.classList.toggle("indeterminate", !estimate && reported === null);
    bar.setAttribute("aria-valuenow", String(pct));
    time.textContent = uiText("已耗時 {s} 秒", {s: ((now - started) / 1000).toFixed(1)}) + (reported !== null ? " · " + pct + "%" : estimate ? " · " + uiText("預估 {p}%", {p: pct}) : "");
    timer = requestAnimationFrame(paint);
  }
  return {
    step(text, index, total, expectMs = 0) {
      baseLabel = uiText(text) + " (" + (index + 1) + "/" + total + ")";
      label.textContent = baseLabel;
      stage = index; stages = total; stageStart = performance.now(); estimate = expectMs; reported = null;
      cancelAnimationFrame(timer); paint();
    },
    done(text) {
      finished = true; cancelAnimationFrame(timer);
      fill.style.width = "100%"; fill.classList.remove("indeterminate");
      label.textContent = uiText(text);
      time.textContent = uiText("已耗時 {s} 秒", {s: ((performance.now() - started) / 1000).toFixed(1)});
      box.classList.add("done");
    },
    fail() { finished = true; cancelAnimationFrame(timer); box.remove(); },
    // Stage report from a core: {stage, done, total, fraction}; fraction is the share of the
    // call done, which fills this panel stage.
    core(p) {
      const {stage: name, done, total} = p;
      const fallback = name === "operation" ? 0.05 + 0.85 * done / Math.max(1, total) : name === "trace" ? 0.92 : name === "fixtures" ? 0.96 : reported ?? 0;
      const share = typeof p.fraction === "number" ? reportedShare(reported, p) : Math.max(reported ?? 0, fallback);
      reported = Math.min(0.99, share);
      label.textContent = baseLabel + " · " + (name === "operation" ? uiText("工序 {done}/{total}", {done: Math.min(done + 1, total), total}) : stageLabel(p));
    },
  };
}
async function timedPlan(key, part, progress, index, total) {
  progress.step("計算選取幾何的刀路…", index, total, planDurations.get(key) ?? 0);
  const t = performance.now(), result = await nativeCall("plan", part, p => progress.core(p));
  planDurations.set(key, performance.now() - t);
  return result;
}

function stageTabs(stage) {
  const tabs = el("div", undefined, "stage-tabs");
  tabs.setAttribute("role", "tablist");
  tabs.setAttribute("aria-label", "CAD 視圖");
  for (const [twin, title] of [[false, "模型與選取"], [true, "數位雙生模擬"]]) {
    const b = el("button", title, "stage-tab");
    b.type = "button";
    b.setAttribute("role", "tab");
    b.setAttribute("aria-selected", String(cadTwinMode === twin));
    b.onclick = () => { if (cadTwinMode !== twin) { cadTwinMode = twin; render(); } };
    tabs.append(b);
  }
  // In the workspace the tabs lead the viewport toolbar.
  (stage.querySelector(":scope>.cad-actions") ?? stage).prepend(tabs);
}

// Solids as CAD faces: {id, rgb, triangles_mm}.
function twinBox(id, lo, hi, rgb, map = p => p) {
  const c = (i, j, k) => map([[lo[0], hi[0]][i], [lo[1], hi[1]][j], [lo[2], hi[2]][k]]);
  const quads = [[[0,0,0],[1,0,0],[1,1,0],[0,1,0]], [[0,0,1],[0,1,1],[1,1,1],[1,0,1]], [[0,0,0],[0,0,1],[1,0,1],[1,0,0]],
    [[0,1,0],[1,1,0],[1,1,1],[0,1,1]], [[0,0,0],[0,1,0],[0,1,1],[0,0,1]], [[1,0,0],[1,0,1],[1,1,1],[1,1,0]]];
  const triangles = [];
  for (const q of quads) { const v = q.map(p => c(...p)); triangles.push([v[0], v[1], v[2]], [v[0], v[2], v[3]]); }
  return {id, surface: id, rgb, triangles_mm: triangles};
}
// Revolved section along a frame axis: [[height, radius], ...] from the tool tip upwards.
function twinRevolve(id, tip, axes, profile, rgb, segments = 20, caps = true) {
  const [ex, ey, ez] = axes, triangles = [];
  const at = (hgt, r, a) => [0, 1, 2].map(i => tip[i] + ez[i] * hgt + (ex[i] * Math.cos(a) + ey[i] * Math.sin(a)) * r);
  for (let k = 0; k < segments; k++) {
    const a0 = 2 * Math.PI * k / segments, a1 = 2 * Math.PI * (k + 1) / segments;
    for (let j = 1; j < profile.length; j++) {
      const [h0, r0] = profile[j - 1], [h1, r1] = profile[j];
      const p = [at(h0, r0, a0), at(h0, r0, a1), at(h1, r1, a1), at(h1, r1, a0)];
      triangles.push([p[0], p[1], p[2]], [p[0], p[2], p[3]]);
    }
    if (caps) {
      const top = profile[profile.length - 1], bottom = profile[0];
      triangles.push([at(top[0], 0, 0), at(top[0], top[1], a0), at(top[0], top[1], a1)]);
      if (bottom[1] > 0) triangles.push([at(bottom[0], 0, 0), at(bottom[0], bottom[1], a1), at(bottom[0], bottom[1], a0)]);
    }
  }
  return {id, surface: id, rgb, triangles_mm: triangles};
}
function holderProfile(tool) {
  const base = tool.stickout_mm, r = tool.holder_diameter_mm / 2, chamfer = tool.holder_chamfer_mm ?? 0;
  const front = (tool.holder_front_step?.diameter_mm ?? tool.holder_diameter_mm) / 2;
  const shoulder = base + (tool.holder_front_step?.length_mm ?? tool.holder_length_mm);
  const nose = Math.max(tool.diameter_mm / 2, front - chamfer * Math.tan((tool.holder_chamfer_angle_deg ?? 45) * Math.PI / 180));
  const profile = [[base, nose], [base + chamfer, front], [shoulder, front]];
  if (tool.holder_front_step) profile.push([shoulder, r], [base + tool.holder_length_mm, r]);
  return profile;
}

function twinLinear(frame, layout) {
  if (layout === "c_frame_table_xy") {
    if (frame === "spindle") return [0, 0, 1];
    if (frame === "x_slide") return [-1, 0, 0];
    if (["xy_slide", "table", "table_a", "table_ac"].includes(frame)) return [-1, -1, 0];
  }
  return [
    ["spindle", "x_slide", "xy_slide"].includes(frame) ? 1 : 0,
    ["spindle", "xy_slide"].includes(frame) ? 1 : 0,
    frame === "spindle" ? 1 : 0,
  ];
}

function twinFrame(machine, frame, q, inverse = false) {
  const pivot = machine.pivot_mm;
  const linear = twinLinear(frame, machine.layout).map((factor, i) => factor * q[i]);
  const a = ["table_a", "table_ac"].includes(frame) ? q[3] * Math.PI / 180 : 0;
  const c = ["chuck_c", "table_ac"].includes(frame) ? q[4] * Math.PI / 180 : 0;
  const ca = Math.cos(a), sa = Math.sin(a), cc = Math.cos(c), sc = Math.sin(c);
  if (inverse) return point => {
    const [x, y, z] = point.map((v, i) => v - pivot[i] - linear[i]);
    const v = ca * y + sa * z;
    return [cc * x + sc * v, -sc * x + cc * v, -sa * y + ca * z].map((v, i) => v + pivot[i]);
  };
  return point => {
    const [x, y, z] = point.map((v, i) => v - pivot[i]);
    const v = sc * x + cc * y;
    return [cc * x - sc * y, ca * v - sa * z, sa * v + ca * z].map((v, i) => v + pivot[i] + linear[i]);
  };
}

function modelToSetup(setup, point) {
  return setup.model_axes.map(axis =>
    axis.reduce((sum, v, i) => sum + v * (point[i] - setup.model_origin_mm[i]), 0)
  );
}

function playbackFrames(events, map) {
  return events.map(([step, ranges]) => {
    let count = 0;
    for (let i = 0; i < ranges.length; i += 2) count += ranges[i + 1] - ranges[i];
    const removed = new Uint32Array(count);
    let p = 0;
    for (let i = 0; i < ranges.length; i += 2) {
      for (let index = ranges[i]; index < ranges[i + 1]; index++) removed[p++] = map(index);
    }
    return [step, removed];
  });
}

const millingStockMessages = {
  "voxel stock requires a supported milling machine": "三維剩料需使用支援的銑削機台。",
  "voxel stock requires a right-handed orthonormal frame": "三維剩料需使用右手正交座標。",
  "invalid voxel stock bounds or grid size": "三維剩料的邊界或格數有誤。",
  "invalid voxel occupancy intervals": "三維剩料的占用區間有誤。",
  "voxel stock belongs to a different CAD revision or placement": "三維剩料與目前的 CAD 版本或擺放位置不符。",
  "milling voxel replay requires a finite CAD envelope or configured blank": "三維去料需要有厚度的 CAD 外框或明訂毛坯。",
  "milling voxel replay exceeds grid budget; increase the pitch": "三維去料超出網格上限，請增大格距。",
  "milling voxel replay exceeds sweep sampling budget; increase the pitch": "三維去料超出取樣上限，請增大格距。",
  "milling voxel replay exceeds intersection budget; increase the pitch": "三維去料超出計算上限，請增大格距。",
  "milling voxel replay requires a flat, ball, or drill tool": "三維去料支援平刀、球刀及鑽頭。",
};

function millingPlayback(part, stock) {
  const reference = stock.initial, {shape:size, bounds_mm:[lo, hi]} = reference;
  const cell = size.map((n, i) => (hi[i] - lo[i]) / n);
  const initialOwners = new Int32Array(size.reduce((a, b) => a * b, 1)).fill(-2);
  const ranges = reference.occupied;
  for (let i = 0; i < ranges.length; i += 2) initialOwners.fill(-1, ranges[i], ranges[i + 1]);
  return {reference, lo, hi, size, cell, cellVolume:cell.reduce((a,b) => a*b, 1),
    frames:playbackFrames(stock.events, i => i), initialOwners, configured:!!part.inspection_stock?.min_mm};
}

function chuckPlayback(part, stock) {
  const {shape:size, xy_min_mm:edge, xy_pitch_mm:dx, z_pitch_mm:dz} = stock;
  const [nx, ny, nz] = size, stride = nx * ny;
  const lo = [edge, edge, -nz * dz], hi = [edge + nx * dx, edge + ny * dx, 0];
  const initialOwners = new Int32Array(stride * nz).fill(-2);
  const flip = index => (nz - 1 - Math.floor(index / stride)) * stride + index % stride;
  for (const [row, runs] of stock.initial_rows.entries()) {
    const base = flip(row * nx);
    for (let i = 0; i < runs.length; i += 2) initialOwners.fill(-1, base + runs[i], base + runs[i + 1]);
  }
  const reference = part.setups.find(setup => setup.id === stock.setup);
  return {reference, lo, hi, size, cell:[dx, dx, dz], cellVolume:dx * dx * dz,
    frames:playbackFrames(stock.events, flip), initialOwners};
}

const hasRotaryTable = part => ["xyza", "xyzac"].includes(part.machine.model);
const rotaryTableFrame = part => ({xyza: "table_a", xyzac: "table_ac", xyzc: "chuck_c"})[part.machine.model];
function rotaryToolTipInSetup(part, setup, q) {
  const machine = part.machine;
  const tip = twinLinear("spindle", machine.layout).map((factor, i) => factor * q[i]);
  const point = twinFrame(machine, rotaryTableFrame(part), q, true)(tip);
  return point.map((value, i) => value - setup.origin_mm[i]);
}
const canReplayNC = part => {
  const millPosts = ["linuxcnc", "fanuc", "mitsubishi", "siemens"];
  const posts = part.machine.model === "xyzc" ? ["linuxcnc"] :
    part.machine.model === "xyz" ? [...millPosts, "grbl"] :
    hasRotaryTable(part) ? millPosts : [];
  return part.operations.every(op => posts.includes(op.job.post));
};
// Any G-code, from an outside CAM system or edited by hand, runs on a milling machine's twin.
const canReplayGcode = part => ["xyz", "xyza", "xyzac"].includes(part.machine.model);
// A twin issue: a contact between two bodies, or an axis past its travel.
const issueLabel = hit => hit.pair ? hit.pair.join(" / ") : hit.axis ? hit.axis + " " + uiText("超程") : uiText("干涉");

async function loadTwin(part, progress, nc, foreign = false) {
  const cached = twinCache.get(part);
  if (cached?.ticket === partTicket && cached.nc === nc && !!cached.foreign === foreign) return cached;
  const ticket = partTicket;
  if (foreign) {
    // The program's own words drive the machine: no planned toolpath is compared.
    progress.step("解譯 G-code 並模擬", 0, 1);
    const replay = await nativeCall("replay-gcode", {project: part, nc}, p => progress.core(p));
    let voxels = null, stockError = "";
    try { if (replay.milling_replay) voxels = millingPlayback(part, replay.milling_replay); }
    catch (e) { stockError = e.message; }
    const millingError = replay.milling_replay_error;
    stockError ||= millingStockMessages[millingError] ?? millingError ?? "";
    const twin = {ticket, plan: replay.plan, sim: replay.simulation, stock: null, voxels, stockError, replay, replayError: "", nc, foreign: true};
    if (ticket === partTicket) twinCache.set(part, twin);
    return twin;
  }
  let replay, replayError = "";
  if (canReplayNC(part)) {
    progress.step("回讀 NC 機台軌跡", 0, 3);
    try {
      replay = await nativeCall("replay-nc", nc === undefined ? part : {project: part, nc}, p => progress.core(p));
    } catch (e) {
      if (nc !== undefined) throw e;
      replayError = e.message;
    }
  }
  progress.step("規劃整件刀路", 0, 3, planDurations.get("twin-plan") ?? 0);
  let t = performance.now();
  const plan = replay?.plan ?? await partPlan(part, p => progress.core(p));
  planDurations.set("twin-plan", performance.now() - t);
  progress.step("檢查刀把、刀具與治具干涉", 1, 3, planDurations.get("twin-sim") ?? 0);
  t = performance.now();
  const sim = replay?.simulation ?? await nativeCall("simulate", part, p => progress.core(p));
  planDurations.set("twin-sim", performance.now() - t);
  progress.step("計算逐刀去料", 2, 3, planDurations.get("twin-stock") ?? 0);
  t = performance.now();
  let stock = null, voxels = null, stockError = "";
  try {
    if (replay?.chuck_replay) {
      voxels = chuckPlayback(part, replay.chuck_replay);
    } else if (replay?.milling_replay) {
      voxels = millingPlayback(part, replay.milling_replay);
    } else if (part.machine.model !== "xyzc" && !part.milling_stock && !(replay && hasRotaryTable(part))) {
      try { stock = await nativeCall("stock-history", {project: part, playback: true}); }
      catch (e) { if (!/budget|workload|excessive loop/.test(e.message)) throw e; stock = await nativeCall("stock-history", part); }
    }
  } catch (e) { stockError = e.message; }
  const millingError = replay?.milling_replay_error;
  stockError ||= replay?.chuck_replay_error ?? (millingStockMessages[millingError] ?? millingError ?? "");
  planDurations.set("twin-stock", performance.now() - t);
  const twin = {ticket, plan, sim, stock, voxels, stockError, replay, replayError, nc};
  if (ticket === partTicket) twinCache.set(part, twin);
  return twin;
}

function twinPanel(stage) {
  const part = partDraft, cad = part.cad ?? null;
  stage.append(el("h2", "數位雙生模擬", "sr-only"));
  const planned = part.operations.length > 0;
  if (!planned && !canReplayGcode(part)) { stage.append(el("p", "工件還沒有已計算的刀路。請先在特徵樹新增並計算刀路。")); return; }
  const progressHost = el("div");
  const body = el("section", undefined, "twin-body");
  let run = 0;
  if (planned && ["xyz", "xyza", "xyzac"].includes(part.machine.model)) {
    const tools = el("div", undefined, "row actions"), input = el("input");
    input.type = "file";
    input.accept = ".json";
    input.hidden = true;
    input.setAttribute("aria-label", "三維剩料檔案");
    const load = el("button", "匯入三維剩料");
    load.onclick = () => input.click();
    input.onchange = async () => {
      const selected = input.files[0], ticket = partTicket;
      if (!selected) return;
      try {
        if (selected.size > 4 * 1024 * 1024) throw Error(uiText("三維剩料檔案超過 4 MB。"));
        const stock = JSON.parse(await selected.text());
        const updated = {...part, milling_stock: stock};
        await nativeCall("plan", updated);
        if (input.isConnected && input.files[0] === selected && ticket === partTicket) {
          openPart(updated, partSelected, "cad");
          note(uiText("已使用匯入的三維剩料。"));
        }
      } catch (error) {
        if (input.isConnected && input.files[0] === selected) {
          const message = error instanceof SyntaxError ? "三維剩料檔案格式有誤。" : millingStockMessages[error.message] ?? error.message;
          note(uiText(message), true);
        }
      } finally {
        if (input.files[0] === selected) input.value = "";
      }
    };
    tools.append(load, input);
    const toolbar = stage.querySelector(":scope>.cad-actions");
    if (part.milling_stock) {
      const restore = el("button", "改用原始毛坯");
      restore.onclick = () => {
        const updated = {...part, operations: part.operations.map(op => {
          if (!op.voxel_rest || op.voxel_rest_source === "in_process") return op;
          const operation = {...op};
          delete operation.voxel_rest;
          delete operation.voxel_rest_source;
          return operation;
        })};
        delete updated.milling_stock;
        openPart(updated, partSelected, "cad");
      };
      tools.append(restore);
    }
    if (toolbar) toolbar.append(...tools.childNodes); else stage.append(tools);
  }
  async function show(nc, foreign = false) {
    const current = ++run;
    progressHost.replaceChildren();
    body.replaceChildren();
    const progress = progressPanel(progressHost);
    try {
      const twin = await loadTwin(part, progress, nc, foreign);
      if (!body.isConnected || current !== run || twin.ticket !== partTicket) return;
      progress.done(uiText("已完成模擬") + " · " + twin.plan.trace.length + " " + uiText("個機台位置") + " · " + twin.sim.issues.length + " " + uiText("個干涉"));
      twinScene(body, part, cad, twin);
    } catch (e) {
      progress.fail();
      if (body.isConnected && current === run) {
        body.append(el("p", e.message, "error"));
        if (nc !== undefined && !foreign && canReplayGcode(part)) {
          // A program that is not the part's own: run its words instead of matching them.
          const again = el("button", "改以外部 G-code 回放");
          again.onclick = () => show(nc, true);
          body.append(el("p", "這份 NC 與目前工件規劃的程式不一致；外部或手改的程式可以用通用解譯器回放。", "editor-hint"), again);
        }
      }
    }
  }
  async function readNC(file, use) {
    const selected = file.files[0];
    if (!selected) return;
    try {
      if (selected.size > 16 * 1024 * 1024) throw Error(uiText("NC 檔案超過 16 MB。"));
      const nc = await selected.text();
      if (file.files[0] === selected && body.isConnected) await use(nc);
    } catch (e) {
      if (file.files[0] === selected && body.isConnected) {
        run++;
        progressHost.replaceChildren();
        body.replaceChildren(el("p", e.message, "error"));
      }
    } finally {
      if (file.files[0] === selected) file.value = "";
    }
  }
  const toolbar = el("div", undefined, "row actions");
  if (planned && canReplayNC(part)) {
    const file = el("input"), open = el("button", "載入並驗證 NC"), reset = el("button", "回讀目前工件的 NC");
    file.type = "file"; file.accept = ".ngc,.nc,.mpf,.tap,.txt"; file.hidden = true;
    open.onclick = () => file.click();
    reset.onclick = () => show();
    file.onchange = () => readNC(file, nc => show(nc));
    toolbar.append(open, reset, file);
  }
  if (canReplayGcode(part)) {
    const file = el("input"), open = el("button", "載入外部 G-code");
    file.type = "file"; file.accept = ".ngc,.nc,.mpf,.spf,.tap,.txt,.gcode,.cnc,.eia,.min,.ptp"; file.hidden = true;
    file.setAttribute("aria-label", "外部 G-code 檔案");
    open.title = uiText("執行外部 CAM 或手改的 G-code：回放刀路、檢查干涉並重新計算切削模擬");
    open.onclick = () => file.click();
    file.onchange = () => readNC(file, nc => show(nc, true));
    toolbar.append(open, file);
  }
  if (toolbar.childNodes.length) {
    const shared = stage.querySelector(":scope>.cad-actions") ?? stage.querySelector(":scope>.row.actions");
    if (shared) shared.append(...toolbar.childNodes); else stage.append(toolbar);
  }
  stage.append(progressHost, body);
  if (planned) show();
  else body.append(el("p", "工件還沒有已計算的刀路。可載入外部 G-code 回放並模擬切削，或先在特徵樹新增並計算刀路。", "editor-hint"));
}

// What the G-code interpreter found and passed over, by NC line; a click goes to the line.
function gcodeFindings(box, gcode, trace, go) {
  const firstSample = line => {
    const i = trace.findIndex(m => m.nc_line >= line);
    return i < 0 ? trace.length - 1 : i;
  };
  box.append(el("h3", "G-code 檢查"));
  box.append(el("p", uiText("{lines} 行 · {blocks} 個單節 · 切削 {cut} mm · 快速移動 {rapid} mm · 運動 {time} s", {
    lines: gcode.lines, blocks: gcode.blocks, cut: gcode.cut_mm.toFixed(1), rapid: gcode.rapid_mm.toFixed(1), time: gcode.motion_s.toFixed(1),
  }), "editor-hint"));
  const labels = {
    rapid_into_stock: f => uiText("快速移動切入材料"),
    spindle_stopped: f => uiText("主軸停止時切削"),
    feed_over_limit: f => uiText("進給 {feed} mm/min 超過機台上限 {limit}", {feed: f.feed_mm_min.toFixed(0), limit: f.limit_mm_min}),
    spindle_over_limit: f => uiText("轉速 {rpm} rpm 超過機台上限 {limit}", {rpm: f.rpm.toFixed(0), limit: f.limit_rpm}),
  };
  for (const f of gcode.findings.slice(0, 40)) {
    const b = el("button", (labels[f.kind]?.(f) ?? f.kind) + " · NC " + f.line, "twin-hit");
    b.type = "button";
    b.onclick = () => go(f.sample ?? firstSample(f.line));
    box.append(uiVerbatim(b));
  }
  if (!gcode.findings.length) box.append(el("p", "未發現快速移動切入材料、主軸停止切削或超過機台上限的進給與轉速。", "twin-ok"));
  if (gcode.warnings.length) {
    const list = el("details", undefined, "gcode-warnings"), summary = el("summary", uiText("未解譯或略過的指令（{count}）", {count: gcode.warnings.length}));
    list.append(summary);
    for (const w of gcode.warnings) {
      const b = el("button", "NC " + w.line + " · " + w.message + (w.count > 1 ? " ×" + w.count : ""), "twin-warning");
      b.type = "button";
      b.onclick = () => go(firstSample(w.line));
      list.append(uiVerbatim(b));
    }
    box.append(list);
  }
}

function twinScene(host, part, cad, twin) {
  const {plan, sim, stock, voxels} = twin, trace = plan.trace;
  const tools = new Map(part.tools.map(t => [t.id, t]));
  const reports = new Map(plan.operations.map(r => [r.id, r]));
  const setupOf = id => part.setups.find(s => s.id === id) ?? part.setups[0];
  const work = setupOf(plan.operations[0]?.setup ?? part.operations[0]?.setup);
  const millTurn = part.machine.model === "xyzc";
  const rotary = hasRotaryTable(part) || millTurn;
  const machineAxes = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const spindleFactors = twinLinear("spindle", part.machine.layout);
  const machineTip = m => spindleFactors.map((factor, i) => factor * m.q[i]);
  const modelToMachine = (p, setup = work) => setup.model_axes.map((axis, i) =>
    setup.origin_mm[i] + axis.reduce((sum, a, k) => sum + a * (p[k] - setup.model_origin_mm[k]), 0));
  const tablePose = q => twinFrame(part.machine, rotaryTableFrame(part), q);
  const setupAt = m => setupOf(reports.get(m.op)?.setup);
  const workPoint = (q, setup = work) => {
    const pose = tablePose(q);
    return point => pose(modelToMachine(point, setup));
  };
  const poseFace = (face, map) => ({...face, triangles_mm: face.triangles_mm.map(tri => tri.map(map))});
  // Readouts, interference and telemetry go to the properties column; the viewport keeps its height.
  const column = host.closest(".cad-layout")?.querySelector(":scope>.cad-inspector");
  column?.querySelector(":scope>.twin-side")?.remove();
  const side = column ? el("section", undefined, "twin-side") : host;
  if (column) { side.append(el("h3", "模擬結果")); column.insertBefore(side, column.querySelector(":scope>.stage-next-row")); }
  if (twin.foreign) side.append(el("p", "資料來源：外部 G-code · 通用解譯器 · 時間為指令運動估計", "editor-hint"));
  else if (twin.replay) side.append(el("p", "資料來源：已回讀 NC · 時間為指令運動估計", "editor-hint"));
  else if (twin.replayError) side.append(el("p", uiText("只能播放規劃軌跡：") + twin.replayError, "editor-hint"));
  if (twin.replay?.readback?.tcp === "linuxcnc_xyzac_trt") {
    side.append(el("p", "已回讀控制器 RTCP · LinuxCNC XYZAC", "editor-hint"));
  } else if (twin.replay?.readback?.tcp === "mitsubishi_m800v_type1") {
    side.append(el("p", "已回讀控制器 RTCP · 三菱 M800V／M80V Type 1", "editor-hint"));
  } else if (twin.replay?.readback?.tcp === "fanuc_30i_type1") {
    side.append(el("p", "已回讀控制器 RTCP · FANUC 30i Type 1", "editor-hint"));
  } else if (twin.replay?.readback?.tcp === "siemens_840d_traori") {
    side.append(el("p", "已回讀控制器 RTCP · Siemens 840D sl TRAORI", "editor-hint"));
  }
  for (const {id, plan:operation} of plan.operations) {
    const avoided = operation.fixture_routing;
    if (["rotary_z", "chuck"].includes(avoided?.mode) && avoided.skipped_cut_spans > 0) {
      side.append(el("p", uiText("{id} 因旋轉治具避讓保留了 {count} 個進給段的材料。", {id,count:avoided.skipped_cut_spans}), "editor-hint"));
    }
    if (avoided?.recovered_cut_spans > 0)
      side.append(el("p", uiText("{id} 已重接並保留 {count} 個進給段。",{id,count:avoided.recovered_cut_spans}), "editor-hint"));
  }
  if (voxels) {
    const bounds = millTurn ? uiText("車銑圓柱毛坯") : part.milling_stock ? uiText("承接三維剩料") : voxels.configured ? uiText("明訂毛坯") : uiText("以 CAD 外框作為毛坯");
    side.append(el("p", uiText("取樣體素去料") + " · " + bounds + " · " +
      voxels.cell.map(v => v.toFixed(3)).join(" × ") + " mm", "editor-hint"));
  }
  const blank = millTurn ? part.machine.turn_blank : null;
  let turnBlank = null;
  if (blank) {
    const r = blank.radius_mm, h = -blank.length_mm, bore = blank.bore_mm;
    const face = twinRevolve("chuck-blank", [0, 0, 0], machineAxes,
      [[h, bore], [h, r], [0, r], [0, bore], [h, bore]], [168, 180, 182], 48, false);
    turnBlank = poseFace(face, point => setupToModel(work, point));
    if (!voxels) side.append(el("p", "3D 顯示初始毛坯與受控 C 軸角度，完工餘料另見截面。", "editor-hint"));
  }
  const issuesAt = new Map();
  for (const hit of sim.issues) { if (!issuesAt.has(hit.sample)) issuesAt.set(hit.sample, []); issuesAt.get(hit.sample).push(hit); }
  // Tool tip in model coordinates for every trace sample that maps to a planned move.
  const tips = trace.map(m => {
    if (rotary) return machineTip(m);
    if (twin.replay) {
      const setup = setupAt(m);
      return setupToModel(setup, m.q.slice(0, 3).map((v, k) => v - setup.origin_mm[k]));
    }
    const r = reports.get(m.op), moves = r?.plan?.moves;
    if (!moves || m.source < 0 || !moves[m.source]?.xyz) return null;
    return setupToModel(setupOf(r.setup), moves[m.source].xyz);
  });
  for (let i = 0, last = null; i < tips.length; i++) { if (tips[i]) last = tips[i]; else tips[i] = last; }
  const firstTip = tips.find(Boolean);
  for (let i = 0; i < tips.length && !tips[i]; i++) tips[i] = firstTip;
  // Static machine solids: bodies fixed to the table, scene fixtures and an indicative worktable.
  const machineToModel = p => setupToModel(work, p.map((v, k) => v - work.origin_mm[k]));
  const statics = [];
  for (const b of part.machine.bodies ?? []) {
    if (b.frame === "spindle" && !rotary) continue;
    const pts = b.convex_vertices_mm ?? [b.min_mm, b.max_mm];
    const lo = [0, 1, 2].map(k => Math.min(...pts.map(p => p[k]))), hi = [0, 1, 2].map(k => Math.max(...pts.map(p => p[k])));
    statics.push({...twinBox(b.id, lo, hi, [116, 150, 196], machineToModel), frame: b.frame, lo, hi});
  }
  for (const o of part.scene_objects ?? []) statics.push(sceneFace(o));
  // Stock heightfield in its setup frame, downsampled for interactive drawing.
  let heights = null, stockFrame = null, grid = null;
  if (stock) {
    const {nx, ny, bounds_mm: [lo, hi]} = stock, f = Math.max(1, Math.ceil(Math.max(nx, ny) / 72));
    grid = {nx, ny, lo, hi, f, gx: Math.ceil(nx / f), gy: Math.ceil(ny / f), dx: (hi[0] - lo[0]) / nx, dy: (hi[1] - lo[1]) / ny};
    heights = new Float64Array(nx * ny).fill(hi[2]);
    stockFrame = setupOf(stock.setup);
  }
  // Worktable under everything, indicative only (not part of the collision model).
  const extent = [[Infinity, Infinity, Infinity], [-Infinity, -Infinity, -Infinity]];
  const grow = p => { for (let k = 0; k < 3; k++) { extent[0][k] = Math.min(extent[0][k], p[k]); extent[1][k] = Math.max(extent[1][k], p[k]); } };
  for (const s of statics) for (const t of s.triangles_mm) t.forEach(grow);
  if (grid) for (const z of [grid.lo[2], grid.hi[2]]) for (const x of [grid.lo[0], grid.hi[0]]) for (const y of [grid.lo[1], grid.hi[1]]) grow(setupToModel(stockFrame, [x, y, z]));
  if (voxels) for (const z of [voxels.lo[2], voxels.hi[2]]) for (const x of [voxels.lo[0], voxels.hi[0]]) for (const y of [voxels.lo[1], voxels.hi[1]]) grow(setupToModel(voxels.reference, [x, y, z]));
  if (cad) for (const f of cad.faces) for (const t of f.triangles_mm) t.forEach(grow);
  if (turnBlank) for (const triangle of turnBlank.triangles_mm) triangle.forEach(grow);
  if (!Number.isFinite(extent[0][0])) tips.forEach(p => p && grow(p));
  const pad = Math.max(10, 0.15 * Math.max(extent[1][0] - extent[0][0], extent[1][1] - extent[0][1]));
  const table = twinBox("worktable", [extent[0][0] - pad, extent[0][1] - pad, extent[0][2] - 12], [extent[1][0] + pad, extent[1][1] + pad, extent[0][2] - 0.01], [74, 84, 88]);

  let frame = 0, applied = -1;
  function applyStock(n) {
    if (!heights) return;
    if (n < applied) { heights.fill(grid.hi[2]); frame = 0; applied = -1; }
    const frames = stock.frames;
    while (frame < frames.length && frames[frame][0] <= n) {
      const delta = frames[frame][2];
      for (let i = 0; i < delta.length; i += 2) heights[delta[i]] = delta[i + 1];
      frame++;
    }
    applied = n;
  }
  function stockFaces() {
    const {nx, ny, lo, hi, f, gx, gy, dx, dy} = grid, top = hi[2], depthSpan = Math.max(1e-6, top - lo[2]);
    const cell = new Float64Array(gx * gy);
    for (let j = 0; j < gy; j++) for (let i = 0; i < gx; i++) {
      let z = Infinity;
      for (let b = j * f; b < Math.min(ny, (j + 1) * f); b++) for (let a = i * f; a < Math.min(nx, (i + 1) * f); a++) z = Math.min(z, heights[b * nx + a]);
      cell[j * gx + i] = z;
    }
    const buckets = new Map(), M = q => setupToModel(stockFrame, q);
    const add = (shade, tri) => { if (!buckets.has(shade)) buckets.set(shade, []); buckets.get(shade).push(tri.map(M)); };
    const x = i => lo[0] + Math.min(nx, i * f) * dx, y = j => lo[1] + Math.min(ny, j * f) * dy;
    for (let j = 0; j < gy; j++) for (let i = 0; i < gx; i++) {
      const z = cell[j * gx + i], cut = top - z > 1e-4, shade = cut ? 1 + Math.min(4, Math.floor(4 * (top - z) / depthSpan)) : 0;
      const p = [[x(i), y(j), z], [x(i + 1), y(j), z], [x(i + 1), y(j + 1), z], [x(i), y(j + 1), z]];
      add(shade, [p[0], p[1], p[2]]); add(shade, [p[0], p[2], p[3]]);
      // Vertical walls where neighbouring cells differ, and on the stock boundary.
      for (const [di, dj, a, b] of [[1, 0, 1, 2], [-1, 0, 3, 0], [0, 1, 2, 3], [0, -1, 0, 1]]) {
        const ni = i + di, nj = j + dj, inside = ni >= 0 && nj >= 0 && ni < gx && nj < gy;
        const other = inside ? cell[nj * gx + ni] : lo[2];
        if (other >= z - 1e-6) continue;
        const A = p[a], B = p[b], A2 = [A[0], A[1], other], B2 = [B[0], B[1], other];
        add(6, [A, A2, B2]); add(6, [A, B2, B]);
      }
    }
    const colors = [[168, 180, 182], [120, 196, 172], [90, 178, 160], [70, 160, 150], [55, 140, 140], [40, 120, 128], [140, 152, 154]];
    return [...buckets].map(([shade, tris]) => ({id: "stock" + shade, surface: "stock", rgb: colors[shade], triangles_mm: tris}));
  }
  function toolFaces(n) {
    const m = trace[n], tool = tools.get(m?.tool), tip = tips[n];
    if (!tool || !tip) return [];
    const r = reports.get(m.op), s = setupOf(r?.setup);
    const radial = tool.role === "live_radial" || (tool.role === "turn" && r?.plan.fixture_routing?.mode === "chuck");
    const axes = millTurn && radial ?
      [machineAxes[1], machineAxes[2], machineAxes[0]] : rotary ? machineAxes : s.model_axes;
    const hits = new Set((issuesAt.get(n) ?? []).flatMap(h => h.pair ?? []));
    const red = [235, 84, 70];
    const out = [twinRevolve("tool", tip, axes, [[0, tool.diameter_mm / 2 * (tool.role === "ball" ? 0.35 : 1)], [tool.role === "ball" ? tool.diameter_mm / 2 : 0.001, tool.diameter_mm / 2], [tool.stickout_mm, tool.diameter_mm / 2]], hits.has("shank") || hits.has("ball") || hits.has("tool") ? red : [222, 186, 102])];
    if (twinShow.holder) out.push(twinRevolve("holder", tip, axes, holderProfile(tool), hits.has("holder") ? red : [150, 158, 170]));
    return out;
  }

  // Passes: consecutive samples on one planned path of one operation; machine moves
  // between operations form their own groups.
  const passOf = new Int32Array(trace.length), passes = [];
  let passKey = null;
  trace.forEach((m, i) => {
    const mv = reports.get(m.op)?.plan?.moves?.[m.source];
    const k = m.op + "|" + (mv ? mv.path : "machine");
    if (k !== passKey) { passes.push({op: m.op, tool: m.tool, path: mv ? mv.path : null, first: i, last: i}); passKey = k; }
    else passes[passes.length - 1].last = i;
    passOf[i] = passes.length - 1;
  });
  const cutColors = [[109, 201, 172], [103, 159, 211], [214, 167, 106], [161, 137, 211], [222, 138, 155], [143, 190, 109]];
  const blankColor = [168, 180, 182];
  const voxelOwners = voxels ? (voxels.initialOwners?.slice() ?? new Int32Array(voxels.size.reduce((a,b) => a * b, 1)).fill(-1)) : null;
  let voxelFrame = 0, voxelStep = -1, voxelMesh = [], meshFrame = -1;
  function applyVoxels(n) {
    if (n < voxelStep) {
      if (voxels.initialOwners) voxelOwners.set(voxels.initialOwners); else voxelOwners.fill(-1);
      voxelFrame = 0; meshFrame = -1;
    }
    while (voxelFrame < voxels.frames.length && voxels.frames[voxelFrame][0] <= n) {
      const [step, gone] = voxels.frames[voxelFrame++];
      for (const id of gone) voxelOwners[id] = passOf[step];
    }
    voxelStep = n;
  }
  function voxelFaces(n) {
    applyVoxels(n);
    if (meshFrame === voxelFrame) return voxelMesh;
    meshFrame = voxelFrame;
    const size = voxels.size, stride = [1, size[0], size[0] * size[1]];
    const facesByColor = Array.from({length: cutColors.length + 1}, () => []);
    // Merge runs of coplanar faces with the same pass color without changing the grid.
    for (const axis of [0, 1, 2]) for (const sign of [-1, 1]) {
      const u = (axis + 1) % 3, v = (axis + 2) % 3;
      for (let layer = 0; layer < size[axis]; layer++) {
        const adjacent = layer + sign >= 0 && layer + sign < size[axis];
        const neighbor = sign * stride[axis];
        const color = i => {
          if (voxelOwners[i] !== -1) return -1;
          const owner = adjacent ? voxelOwners[i + neighbor] : -2;
          return owner === -1 ? -1 : owner < 0 ? 0 : 1 + owner % cutColors.length;
        };
        for (let row = 0; row < size[v]; row++) {
          const offset = layer * stride[axis] + row * stride[v];
          let start = 0;
          while (start < size[u]) {
            const bucket = color(offset + start * stride[u]);
            if (bucket < 0) { start++; continue; }
            let end = start + 1;
            while (end < size[u] && color(offset + end * stride[u]) === bucket) end++;
            const corner = (a, b) => {
              const point = [];
              point[axis] = layer + (sign > 0 ? 1 : 0); point[u] = a; point[v] = b;
              return setupToModel(voxels.reference, point.map((q, k) => voxels.lo[k] + q * voxels.cell[k]));
            };
            const a = corner(start, row), b = corner(end, row), c = corner(end, row + 1), d = corner(start, row + 1);
            if (sign > 0) facesByColor[bucket].push([a, b, c], [a, c, d]);
            else facesByColor[bucket].push([a, d, c], [a, c, b]);
            start = end;
          }
        }
      }
    }
    voxelMesh = facesByColor.map((triangles_mm, i) => ({
      id: "voxel-stock-" + i, surface: "stock", rgb: i ? cutColors[i - 1] : blankColor, triangles_mm,
    })).filter(face => face.triangles_mm.length);
    return voxelMesh;
  }
  // Material removed at each trace step, from the core's stock replay.
  const removedAt = new Float64Array(trace.length);
  if (stock) {
    const scratch = new Float64Array(grid.nx * grid.ny).fill(grid.hi[2]), area = grid.dx * grid.dy;
    for (const [step, , delta] of stock.frames) {
      let v = 0;
      for (let i = 0; i < delta.length; i += 2) { v += Math.max(0, scratch[delta[i]] - delta[i + 1]) * area; scratch[delta[i]] = delta[i + 1]; }
      if (step < removedAt.length) removedAt[step] += v;
    }
  }
  if (voxels) for (const [step, gone] of voxels.frames) removedAt[step] = gone.length * voxels.cellVolume;
  const categoriesOf = new Map([...reports].map(([id, r]) => [id, toolpathCategories(r.plan?.moves ?? [])]));
  // Controls.
  const modes = el("div", undefined, "stage-tabs twin-modes");
  modes.setAttribute("role", "tablist");
  modes.setAttribute("aria-label", "模擬模式");
  for (const [detail, title] of [[false, "連續播放"], [true, "逐條細節"]]) {
    const b = el("button", title, "stage-tab");
    b.type = "button"; b.setAttribute("role", "tab"); b.setAttribute("aria-selected", String(twinDetail === detail));
    b.onclick = () => {
      if (twinDetail === detail) return;
      twinDetail = detail; stop();
      if (detail && Number(slider.value) >= trace.length - 1) slider.value = passes.find(p => p.path !== null)?.first ?? 0;
      syncMode(); paint();
    };
    modes.append(b);
  }
  const bar = el("div", undefined, "twin-controls");
  host.append(bar);
  bar.append(modes);
  const play = el("button", "播放", "primary"), slider = el("input"), speed = el("select"), readout = el("output", undefined, "twin-readout");
  play.type = "button";
  slider.type = "range"; slider.min = 0; slider.max = trace.length - 1; slider.value = trace.length - 1;
  slider.setAttribute("aria-label", "模擬刀位");
  choices(speed, {1: "1×", 4: "4×", 16: "16×", 64: "64×"}, "4");
  speed.setAttribute("aria-label", "播放速度");
  bar.append(play, slider, speed, readout);
  // Detail mode: step through one move or one pass at a time with full readouts.
  const stepper = el("div", undefined, "twin-stepper"), passSelect = el("select"), details = el("dl", undefined, "twin-details");
  passSelect.setAttribute("aria-label", "選擇刀路");
  choices(passSelect, Object.fromEntries(passes.map((p, i) => [i, "#" + (i + 1) + " · " + p.op + (p.path === null ? " · " + uiText("機台移動") : " · " + uiText("路徑") + " " + p.path) + " · " + p.tool])), "0");
  for (const o of passSelect.options) uiVerbatim(o);
  const go = n => { stop(); slider.value = Math.max(0, Math.min(trace.length - 1, n)); paint(); };
  const stepButton = (label, title, fn) => { const b = el("button", label, "twin-step"); b.type = "button"; b.title = title; b.setAttribute("aria-label", title); b.onclick = fn; stepper.append(b); return b; };
  stepButton("⏮", uiText("上一條刀路"), () => { const n = Number(slider.value), p = passes[passOf[n]]; go(n > p.first ? p.first : passes[Math.max(0, passOf[n] - 1)].first); });
  stepButton("◀", uiText("上一步"), () => go(Number(slider.value) - 1));
  const playPass = stepButton(uiText("播放此條"), uiText("播放此條刀路"), () => {
    if (playing) { stop(); return; }
    const p = passes[passOf[Number(slider.value)]];
    if (Number(slider.value) >= p.last) slider.value = p.first;
    passEnd = p.last; playing = true; playPass.textContent = uiText("暫停"); requestAnimationFrame(tick);
  });
  stepButton("▶", uiText("下一步"), () => go(Number(slider.value) + 1));
  stepButton(uiText("完成此條"), uiText("直接顯示此條刀路完成結果"), () => go(passes[passOf[Number(slider.value)]].last));
  stepButton("⏭", uiText("下一條刀路"), () => go(passes[Math.min(passes.length - 1, passOf[Number(slider.value)] + 1)].first));
  passSelect.onchange = () => go(passes[Number(passSelect.value)].first);
  stepper.append(passSelect);
  host.append(stepper);
  side.append(details);
  host.tabIndex = -1;
  host.addEventListener("keydown", e => {
    if (!twinDetail || /INPUT|SELECT|TEXTAREA/.test(e.target.tagName)) return;
    if (e.key === "ArrowRight") { e.preventDefault(); go(Number(slider.value) + 1); }
    if (e.key === "ArrowLeft") { e.preventDefault(); go(Number(slider.value) - 1); }
  });
  let passEnd = trace.length - 1;
  function syncMode() {
    stepper.hidden = details.hidden = !twinDetail;
    play.hidden = twinDetail;
    for (const b of modes.children) b.setAttribute("aria-selected", String((b === modes.children[1]) === twinDetail));
  }
  function showDetails(n) {
    const m = trace[n], p = passes[passOf[n]], r = reports.get(m.op), moves = r?.plan?.moves ?? [], s = setupOf(r?.setup);
    const mv = moves[m.source], prev = trace[n - 1], pmv = prev && prev.op === m.op ? moves[prev.source] : null;
    const cat = mv && m.source > 0 ? categoriesOf.get(m.op)?.[m.source] : null, kind = toolpathKinds.find(k => k[0] === cat);
    const fmt3 = v => v.map(x => x.toFixed(3)).join(", ");
    const len = mv && pmv ? Math.hypot(...mv.xyz.map((v, i) => v - pmv.xyz[i])) : 0;
    // The trace leaves feeds to the post; take the operation rate for the move kind.
    const job = r?.job ?? {}, rapid = m.kind === "rapid" || m.source < 0;
    const feed = m.feed_mm_min > 0 ? m.feed_mm_min : rapid ? 0 : (m.kind === "entry" ? job.entry_feed_mm_min : job.feed_mm_min) ?? 0;
    let removed = 0, removedSoFar = 0;
    for (let i = p.first; i <= p.last; i++) {
      removed += removedAt[i];
      if (i <= n) removedSoFar += removedAt[i];
    }
    const hits = issuesAt.get(n);
    details.replaceChildren();
    const row = (title, value, cls) => { const dt = el("dt", title), dd = el("dd"); if (typeof value === "string") dd.append(uiVerbatim(el("span", value))); else dd.append(value); if (cls) dd.className = cls; details.append(dt, dd); };
    row("刀路", "#" + (passOf[n] + 1) + " / " + passes.length + " · " + m.op + (p.path === null ? "" : " · " + uiText("路徑") + " " + p.path) + " · " + uiText("刀位") + " " + (p.first + 1) + "–" + (p.last + 1));
    row("刀位", (n + 1) + " / " + trace.length + " · " + uiText("此條第") + " " + (n - p.first + 1) + " / " + (p.last - p.first + 1));
    const moveCell = el("span");
    if (kind) { const sw = el("i", undefined, "twin-swatch"); sw.style.background = toolpathColor(kind[0]); moveCell.append(sw, el("span", kind[1])); }
    else moveCell.append(uiVerbatim(el("span", m.kind)));
    row("移動類型", moveCell);
    row("刀具", m.tool + (tools.get(m.tool) ? " · Ø" + tools.get(m.tool).diameter_mm + " mm" : ""));
    if (pmv) row("起點", fmt3(pmv.xyz) + " (" + s.id + ")");
    if (mv) row("終點", fmt3(mv.xyz) + " (" + s.id + ")");
    if (len) row("長度", len.toFixed(3) + " mm");
    row("進給", feed > 0 ? feed.toFixed(0) + " mm/min" + (len ? " · " + (len / feed * 60).toFixed(2) + " s" : "") : uiText("快速移動"));
    if (stock || voxels) row("此條去料（目前／全程）", removedSoFar.toFixed(3) + " / " + removed.toFixed(3) + " mm³");
    if (m.spindle_sync) {
      const sync = m.spindle_sync;
      row("主軸同步（程式估計）", sync.signed_revolutions.toFixed(3) + " rev · K" + sync.lead_mm + " mm/rev · S" + sync.nominal_rpm + " rpm");
    }
    if (m.nc_auxiliary?.length) row("NC 程式動作", m.nc_auxiliary.map(
      action => "#" + action.line + " " + action.words.map(([letter, value]) => letter + value).join(" "),
    ).join(" · "));
    row("干涉", hits ? hits.map(issueLabel).join("、") : uiText("無"), hits ? "hit" : "ok");
    passSelect.value = String(passOf[n]);
  }
  const toggles = el("div", undefined, "twin-toggles");
  host.append(toggles);
  for (const [k, title] of [["machine", millTurn ? "車銑機台構件" : "工作台／虎鉗／治具"], ["holder", "刀把"], ["stock", millTurn && !voxels ? "初始毛坯" : "切削後毛坯"], ["path", "刀路"]]) {
    const l = el("label"), c = el("input");
    c.type = "checkbox"; c.checked = twinShow[k];
    c.onchange = () => { twinShow[k] = c.checked; paint(); };
    l.append(c, el("span", title));
    toggles.append(l);
  }
  if (twin.replay?.milling_replay && voxels) {
    const save = el("button", "匯出目前三維剩料");
    save.onclick = () => {
      applyVoxels(Number(slider.value));
      const occupied = [];
      for (let i = 0; i < voxelOwners.length;) {
        if (voxelOwners[i] !== -1) { i++; continue; }
        const start = i++;
        while (i < voxelOwners.length && voxelOwners[i] === -1) i++;
        occupied.push(start, i);
      }
      const snapshot = {...twin.replay.milling_replay.initial, occupied};
      downloadText(part.name + ".stock.json", JSON.stringify(snapshot), "application/json");
    };
    toggles.append(save);
  }
  const view = el("section");
  host.append(view);
  const twinCad = {kind: "exact_stock", sha256: cad?.sha256, deflection_mm: cad?.deflection_mm ?? 0.05, faces: [], edges: cad?.edges ?? []};
  const initial = millTurn ? [...statics] : [table, ...statics];
  if (voxels) initial.push(...voxelFaces(0));
  else if (turnBlank) initial.push(turnBlank);
  else if (grid) { applyStock(trace.length - 1); initial.push(...stockFaces()); }
  else if (cad) initial.push(...cad.faces);
  // Coordinates and dimensions refer to the workpiece, not the whole scene.
  twinCad.frameFaces = turnBlank ? [turnBlank] : cad ? cad.faces : initial.slice(1 + statics.length);
  if (!twinCad.frameFaces.length) twinCad.frameFaces = statics.length ? statics : [table];
  if (rotary) twinCad.frameFaces = twinCad.frameFaces.map(face => poseFace(face, workPoint(part.machine.park)));
  cadActiveSetup = work.id;
  const read = cadPicker(view, twinCad, "view", [], () => {}, cadCameras.get(cad ?? twinCad)?.(), initial);
  cadCameras.set(cad ?? twinCad, read);
  const issuesBox = el("div", undefined, "twin-issues");
  side.append(issuesBox);
  if (sim.issues.length) {
    issuesBox.append(el("h3", "干涉"), el("p", "紅色表示該刀位發生干涉的刀把或刀具。點選可跳到該刀位。", "editor-hint"));
    for (const hit of sim.issues.slice(0, 40)) {
      const line = trace[hit.sample]?.nc_line;
      const b = el("button", hit.op + " · " + issueLabel(hit) + " · #" + hit.sample + (line ? " · NC " + line : ""), "twin-hit");
      b.type = "button";
      b.onclick = () => { slider.value = hit.sample; stop(); paint(); };
      issuesBox.append(b);
    }
  } else issuesBox.append(el("p", "整件刀路未偵測到刀把、刀具與機台構件或治具的干涉。", "twin-ok"));
  const cov = sim.coverage;
  issuesBox.append(el("p", uiText("已檢查配對：") + (cov.pairs.map(p => p.join(" / ")).join("、") || uiText("未配置")) + (twin.stockError ? " · " + uiText("無法計算去料：") + twin.stockError : ""), "editor-hint"));
  if (twin.replay?.gcode) gcodeFindings(issuesBox, twin.replay.gcode, trace, sample => { slider.value = sample; stop(); paint(); });
  const ms = sim.mesh_stock;
  if (sim.mesh_stock_error) issuesBox.append(el("p", uiText("無法比對設計：") + sim.mesh_stock_error, "editor-hint"));
  if (ms) {
    // Z-map stock against the design: a large cached STL at full resolution, or the CAD faces.
    const mm = v => v.toFixed(3);
    issuesBox.append(el("h3", cad?.mesh ? "大型 STL 剩料與過切" : "Z-map 剩料與過切"));
    issuesBox.append(el("p", uiText("Z-map {nx} × {ny} 格，格距 {pitch} mm。平均殘料 {mean} mm，最大 {max} mm。", {nx: ms.grid[0], ny: ms.grid[1], pitch: mm(ms.pitch_mm), mean: mm(ms.mean_remaining_mm), max: mm(ms.max_remaining_mm)}), "editor-hint"));
    issuesBox.append(ms.gouge_cells
      ? el("p", uiText("過切 {cells} 格，最深 {depth} mm，位於 X{x} Y{y}。", {cells: ms.gouge_cells, depth: mm(ms.gouge_max_mm), x: mm(ms.gouge_worst_mm[0]), y: mm(ms.gouge_worst_mm[1])}), "twin-hit")
      : el("p", "完整網格上未偵測到過切。", "twin-ok"));
    if (ms.rapid_into_stock) issuesBox.append(el("p", uiText("快速移動切入材料：{op} · #{sample}", ms.rapid_into_stock), "twin-hit"));
    if (ms.skipped.length) issuesBox.append(el("p", uiText("未模擬的工序：{ops}", {ops: ms.skipped.map(s => s.op).join("、")}), "editor-hint"));
  }
  if (cov.fixture_clearance_bodies?.length && part.scene_objects?.some(o => o.role === "fixture")) {
    issuesBox.append(el("p", uiText("已對場景治具檢查的機件：{bodies}", {bodies:cov.fixture_clearance_bodies.join("、")}), "editor-hint"));
  }
  let drawChuckSection = null;
  if (twin.replay?.chuck_replay && voxels) {
    const [nx, ny, nz] = voxels.size;
    drawChuckSection = chuckStockSection(issuesBox, twin.replay.chuck_replay, (z, y) => {
      const begin = ((nz - 1 - z) * ny + y) * nx, spans = [];
      let x = 0;
      while (x < nx) {
        if (voxelOwners[begin + x] !== -1) { x++; continue; }
        const start = x++;
        while (x < nx && voxelOwners[begin + x] === -1) x++;
        spans.push(start, x);
      }
      return spans;
    });
  } else if (sim.chuck_stock) chuckStockSection(issuesBox, sim.chuck_stock);
  const workTips = rotary ? trace.map((m, i) => {
    const setup = setupAt(m), unrotate = twinFrame(part.machine, rotaryTableFrame(part), m.q, true);
    return setupToModel(setup, unrotate(tips[i]).map((v, k) => v - setup.origin_mm[k]));
  }) : [];
  const axisIndices = millTurn ? [0, 1, 2, 4] : part.machine.model === "xyza" ? [0, 1, 2, 3] :
    rotary ? [0, 1, 2, 3, 4] : [0, 1, 2];
  const showTelemetry = telemetryPanel(side, trace, axisIndices, (q, move) => {
    const setup = setupAt(move);
    const machinePoint = rotary ? twinFrame(part.machine, rotaryTableFrame(part), q, true)(machineTip({q})) : q;
    return setup.origin_mm.map((origin, i) => machinePoint[i] - origin);
  });

  function paint() {
    const n = Number(slider.value), m = trace[n];
    if (twinShow.stock && grid) applyStock(n);
    const faces = [];
    const map = rotary ? workPoint(m.q, setupAt(m)) : p => p;
    if (twinShow.machine) {
      if (!millTurn) faces.push(rotary ? poseFace(table, map) : table);
      for (const solid of statics) {
        if (!rotary) faces.push(solid);
        else if (solid.frame) faces.push(twinBox(solid.id, solid.lo, solid.hi, solid.rgb, twinFrame(part.machine, solid.frame, m.q)));
        else faces.push(poseFace(solid, map));
      }
    }
    const material = twinShow.stock && voxels ? voxelFaces(n) : twinShow.stock && turnBlank ? [turnBlank] : twinShow.stock && grid ? stockFaces() : cad?.faces ?? [];
    if (drawChuckSection) { applyVoxels(n); drawChuckSection(); }
    faces.push(...(rotary ? material.map(face => poseFace(face, map)) : material));
    faces.push(...toolFaces(n));
    read.setScene(faces);
    if (twinShow.path && rotary) {
      const p = passes[passOf[n]], start = twinDetail ? Math.max(0, p.first - 1) : 0;
      const path = workTips.slice(start, n + 1).map(map);
      read.setPaths(path.length > 1 ? [{
        points: path,
        categories: toolpathCategories(trace.slice(start, n + 1).map((sample, i) => ({kind: sample.kind, xyz: path[i]}))),
      }] : []);
    } else if (twinShow.path && m) {
      const r = reports.get(m.op), s = setupOf(r?.setup), moves = r?.plan?.moves ?? [], cats = categoriesOf.get(m.op) ?? [];
      const upto = m.source >= 0 ? m.source + 1 : 0, piece = (a, b, alpha) => {
        if (b - a < 2) return null;
        return {points: moves.slice(a, b).map(v => setupToModel(s, v.xyz)), categories: [null, ...cats.slice(a + 1, b)], alpha};
      };
      if (twinDetail) {
        // Earlier passes faint, the current pass bright up to the tool, the rest of it previewed.
        const p = passes[passOf[n]], first = trace[p.first].source, last = trace[p.last].source;
        const start = Math.max(0, first >= 0 ? first - 1 : 0);
        read.setPaths([piece(0, start + 1, 0.18), piece(start, upto, 1), last >= 0 ? piece(Math.max(start, upto - 1), last + 1, 0.35) : null].filter(Boolean));
      } else {
        const done = moves.slice(0, upto);
        read.setPaths(upto > 1 ? [{points: done.map(v => setupToModel(s, v.xyz)), categories: toolpathCategories(done)}] : []);
      }
    } else read.setPaths([]);
    if (twinDetail && m) showDetails(n);
    showTelemetry(n);
    const hits = issuesAt.get(n);
    readout.textContent = (m ? m.op + " · " + m.tool + " · " + m.kind : "") + " · " + (n + 1) + " / " + trace.length + (hits ? " · ⚠ " + hits.map(issueLabel).join("、") : "");
    if (rotary || twin.replay) {
      readout.textContent += " · " + axisIndices.map(i => "XYZAC"[i] + m.q[i].toFixed(3)).join(" ");
      if (twin.replay) readout.textContent += (m.nc_line ? " · NC " + m.nc_line : "") + " · " + m.elapsed_motion_s.toFixed(3) + " s";
    }
    readout.classList.toggle("hit", !!hits);
  }
  let playing = false, last = 0, clock = 0;
  function stop() { playing = false; last = 0; play.textContent = uiText("播放"); playPass.textContent = uiText("播放此條"); }
  function tick(now) {
    if (!playing || !slider.isConnected) return;
    const end = twinDetail ? passEnd : trace.length - 1;
    if (twin.replay) {
      let n = Number(slider.value);
      if (!last) clock = trace[n].elapsed_motion_s;
      else clock += (now - last) / 1000 * Number(speed.value);
      last = now;
      while (n < end && trace[n + 1].elapsed_motion_s <= clock) n++;
      if (n !== Number(slider.value)) { slider.value = n; paint(); }
      if (n >= end) { stop(); return; }
      requestAnimationFrame(tick);
      return;
    }
    if (now - last > 50) {
      last = now;
      slider.value = Math.min(end, Number(slider.value) + Number(speed.value));
      paint();
      if (Number(slider.value) >= end) { stop(); return; }
    }
    requestAnimationFrame(tick);
  }
  play.onclick = () => {
    if (playing) { stop(); return; }
    if (Number(slider.value) >= trace.length - 1) slider.value = 0;
    playing = true; play.textContent = uiText("暫停"); requestAnimationFrame(tick);
  };
  slider.oninput = () => { stop(); paint(); };
  if (twinDetail) slider.value = passes.find(p => p.path !== null)?.first ?? 0;
  syncMode();
  paint();
}
