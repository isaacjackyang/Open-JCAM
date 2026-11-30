// Digital twin in the CAD view: workpiece stock, worktable, vise and fixtures, tool and
// holder replayed along the planned trace. Toolpaths, material removal and collision
// checks come from the cores (plan, stock-history, simulate); this file only draws them.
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
    // Stage report from a core: {stage, done, total}.
    core({stage: name, done, total}) {
      const share = name === "operation" ? 0.05 + 0.85 * done / Math.max(1, total) : name === "trace" ? 0.92 : name === "fixtures" ? 0.96 : reported ?? 0;
      reported = Math.max(reported ?? 0, Math.min(0.99, share));
      label.textContent = baseLabel + " · " + (name === "operation" ? uiText("工序 {done}/{total}", {done: Math.min(done + 1, total), total}) : name === "trace" ? uiText("組合機台軌跡") : name === "fixtures" ? uiText("檢查治具遮蔽") : "");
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
  stage.prepend(tabs);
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
function twinRevolve(id, tip, axes, profile, rgb, segments = 20) {
  const [ex, ey, ez] = axes, triangles = [];
  const at = (hgt, r, a) => [0, 1, 2].map(i => tip[i] + ez[i] * hgt + (ex[i] * Math.cos(a) + ey[i] * Math.sin(a)) * r);
  for (let k = 0; k < segments; k++) {
    const a0 = 2 * Math.PI * k / segments, a1 = 2 * Math.PI * (k + 1) / segments;
    for (let j = 1; j < profile.length; j++) {
      const [h0, r0] = profile[j - 1], [h1, r1] = profile[j];
      const p = [at(h0, r0, a0), at(h0, r0, a1), at(h1, r1, a1), at(h1, r1, a0)];
      triangles.push([p[0], p[1], p[2]], [p[0], p[2], p[3]]);
    }
    const top = profile[profile.length - 1], bottom = profile[0];
    triangles.push([at(top[0], 0, 0), at(top[0], top[1], a0), at(top[0], top[1], a1)]);
    if (bottom[1] > 0) triangles.push([at(bottom[0], 0, 0), at(bottom[0], bottom[1], a1), at(bottom[0], bottom[1], a0)]);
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

async function loadTwin(part, progress) {
  const cached = twinCache.get(part);
  if (cached?.ticket === partTicket) return cached;
  const ticket = partTicket;
  progress.step("規劃整件刀路", 0, 3, planDurations.get("twin-plan") ?? 0);
  let t = performance.now();
  const plan = await partPlan(part, p => progress.core(p));
  planDurations.set("twin-plan", performance.now() - t);
  progress.step("檢查刀把、刀具與治具干涉", 1, 3, planDurations.get("twin-sim") ?? 0);
  t = performance.now();
  const sim = await nativeCall("simulate", part, p => progress.core(p));
  planDurations.set("twin-sim", performance.now() - t);
  progress.step("計算逐刀去料", 2, 3, planDurations.get("twin-stock") ?? 0);
  t = performance.now();
  let stock = null, stockError = "";
  try {
    try { stock = await nativeCall("stock-history", {project: part, playback: true}); }
    catch (e) { if (!/budget|workload|excessive loop/.test(e.message)) throw e; stock = await nativeCall("stock-history", part); }
  } catch (e) { stockError = e.message; }
  planDurations.set("twin-stock", performance.now() - t);
  const twin = {ticket, plan, sim, stock, stockError};
  if (ticket === partTicket) twinCache.set(part, twin);
  return twin;
}

function twinPanel(stage) {
  const part = partDraft, cad = part.cad ?? null;
  stage.append(el("h2", "數位雙生模擬"));
  if (!part.operations.length) { stage.append(el("p", "工件還沒有已計算的刀路。請先在特徵樹新增並計算刀路。")); return; }
  const progressHost = el("div");
  stage.append(progressHost);
  const progress = progressPanel(progressHost);
  const body = el("section", undefined, "twin-body");
  stage.append(body);
  loadTwin(part, progress).then(twin => {
    if (!body.isConnected || twin.ticket !== partTicket) return;
    progress.done(uiText("已完成模擬") + " · " + twin.plan.trace.length + " " + uiText("個機台位置") + " · " + twin.sim.issues.length + " " + uiText("個干涉"));
    twinScene(body, part, cad, twin);
  }).catch(e => { progress.fail(); if (body.isConnected) body.append(el("p", e.message, "error")); });
}

function twinScene(host, part, cad, twin) {
  const {plan, sim, stock} = twin, trace = plan.trace;
  const tools = new Map(part.tools.map(t => [t.id, t]));
  const reports = new Map(plan.operations.map(r => [r.id, r]));
  const setupOf = id => part.setups.find(s => s.id === id) ?? part.setups[0];
  const issuesAt = new Map();
  for (const hit of sim.issues) { if (!issuesAt.has(hit.sample)) issuesAt.set(hit.sample, []); issuesAt.get(hit.sample).push(hit); }
  // Tool tip in model coordinates for every trace sample that maps to a planned move.
  const tips = trace.map(m => {
    const r = reports.get(m.op), moves = r?.plan?.moves;
    if (!moves || m.source < 0 || !moves[m.source]?.xyz) return null;
    return setupToModel(setupOf(r.setup), moves[m.source].xyz);
  });
  for (let i = 0, last = null; i < tips.length; i++) { if (tips[i]) last = tips[i]; else tips[i] = last; }
  const firstTip = tips.find(Boolean);
  for (let i = 0; i < tips.length && !tips[i]; i++) tips[i] = firstTip;
  // Static machine solids: bodies fixed to the table, scene fixtures and an indicative worktable.
  const work = setupOf(part.operations[0].setup);
  const machineToModel = p => setupToModel(work, p.map((v, k) => v - work.origin_mm[k]));
  const statics = [];
  for (const b of part.machine.bodies ?? []) {
    if (b.frame === "spindle") continue;
    const pts = b.convex_vertices_mm ?? [b.min_mm, b.max_mm];
    const lo = [0, 1, 2].map(k => Math.min(...pts.map(p => p[k]))), hi = [0, 1, 2].map(k => Math.max(...pts.map(p => p[k])));
    statics.push(twinBox(b.id, lo, hi, [116, 150, 196], machineToModel));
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
  if (cad) for (const f of cad.faces) for (const t of f.triangles_mm) t.forEach(grow);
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
    const axes = [s.model_axes[0], s.model_axes[1], s.model_axes[2]];
    const hits = new Set((issuesAt.get(n) ?? []).flatMap(h => h.pair));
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
  host.append(modes);
  const bar = el("div", undefined, "twin-controls");
  host.append(bar);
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
  stepButton("⏭", uiText("下一條刀路"), () => go(passes[Math.min(passes.length - 1, passOf[Number(slider.value)] + 1)].first));
  passSelect.onchange = () => go(passes[Number(passSelect.value)].first);
  stepper.append(passSelect);
  host.append(stepper, details);
  host.tabIndex = -1;
  host.addEventListener("keydown", e => {
    if (!twinDetail || /INPUT|SELECT|TEXTAREA/.test(e.target.tagName)) return;
    if (e.key === "ArrowRight") { e.preventDefault(); go(Number(slider.value) + 1); }
    if (e.key === "ArrowLeft") { e.preventDefault(); go(Number(slider.value) - 1); }
  });
  let passEnd = trace.length - 1;
  function syncMode() {
    stepper.hidden = details.hidden = !twinDetail;
    play.hidden = speed.hidden = twinDetail;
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
    let removed = 0;
    for (let i = p.first; i <= p.last; i++) removed += removedAt[i];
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
    if (stock) row("此條去料", removed.toFixed(3) + " mm³");
    row("干涉", hits ? hits.map(h => h.pair.join(" / ")).join("、") : uiText("無"), hits ? "hit" : "ok");
    passSelect.value = String(passOf[n]);
  }
  const toggles = el("div", undefined, "twin-toggles");
  host.append(toggles);
  for (const [k, title] of [["machine", "工作台／虎鉗／治具"], ["holder", "刀把"], ["stock", "切削後毛坯"], ["path", "刀路"]]) {
    const l = el("label"), c = el("input");
    c.type = "checkbox"; c.checked = twinShow[k];
    c.onchange = () => { twinShow[k] = c.checked; paint(); };
    l.append(c, el("span", title));
    toggles.append(l);
  }
  const view = el("section");
  host.append(view);
  const twinCad = {kind: "exact_stock", sha256: cad?.sha256, deflection_mm: cad?.deflection_mm ?? 0.05, faces: [], edges: cad?.edges ?? []};
  const initial = [table, ...statics];
  if (grid) { applyStock(trace.length - 1); initial.push(...stockFaces()); }
  else if (cad) initial.push(...cad.faces);
  // Coordinates and dimensions refer to the workpiece, not the whole scene.
  twinCad.frameFaces = cad ? cad.faces : initial.slice(1 + statics.length);
  cadActiveSetup = work.id;
  const read = cadPicker(view, twinCad, "view", [], () => {}, cadCameras.get(cad ?? twinCad)?.(), initial);
  cadCameras.set(cad ?? twinCad, read);
  const issuesBox = el("div", undefined, "twin-issues");
  host.append(issuesBox);
  if (sim.issues.length) {
    issuesBox.append(el("h3", "干涉"), el("p", "紅色表示該刀位發生干涉的刀把或刀具。點選可跳到該刀位。", "editor-hint"));
    for (const hit of sim.issues.slice(0, 40)) {
      const b = el("button", hit.op + " · " + hit.pair.join(" / ") + " · #" + hit.sample, "twin-hit");
      b.type = "button";
      b.onclick = () => { slider.value = hit.sample; stop(); paint(); };
      issuesBox.append(b);
    }
  } else issuesBox.append(el("p", "整件刀路未偵測到刀把、刀具與機台構件或治具的干涉。", "twin-ok"));
  const cov = sim.coverage;
  issuesBox.append(el("p", uiText("已檢查配對：") + (cov.pairs.map(p => p.join(" / ")).join("、") || uiText("未配置")) + (stock ? "" : " · " + uiText("無法計算去料：") + twin.stockError), "editor-hint"));
  if (part.machine.model !== "xyz") issuesBox.append(el("p", "多軸與車銑工件的刀具姿態以裝夾 Z 軸示意，旋轉台與夾頭不隨刀位轉動；干涉清單仍依核心的完整檢查。", "editor-hint"));

  function paint() {
    const n = Number(slider.value), m = trace[n];
    if (twinShow.stock && grid) applyStock(n);
    const faces = [];
    faces.push(table);
    if (twinShow.machine) faces.push(...statics);
    if (twinShow.stock && grid) faces.push(...stockFaces());
    else if (cad) faces.push(...cad.faces);
    faces.push(...toolFaces(n));
    read.setScene(faces);
    if (twinShow.path && m) {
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
    const hits = issuesAt.get(n);
    readout.textContent = (m ? m.op + " · " + m.tool + " · " + m.kind : "") + " · " + (n + 1) + " / " + trace.length + (hits ? " · ⚠ " + hits.map(h => h.pair.join("/")).join("、") : "");
    readout.classList.toggle("hit", !!hits);
  }
  let playing = false, last = 0;
  function stop() { playing = false; play.textContent = uiText("播放"); if (typeof playPass !== "undefined") playPass.textContent = uiText("播放此條"); }
  function tick(now) {
    if (!playing || !slider.isConnected) return;
    if (now - last > 50) {
      last = now;
      const end = twinDetail ? passEnd : trace.length - 1;
      slider.value = Math.min(end, Number(slider.value) + (twinDetail ? 1 : Number(speed.value)));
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
