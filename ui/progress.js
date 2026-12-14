// Progress of long engine calls. The Rust core reports {stage, done, total, fraction}:
// `fraction` is the share of the whole call that is done (0 to 1, never going back), the stage
// names the step it is on. A call made without its own progress panel shows a row in the
// floating progress tray once it has run for a moment; quick calls never show.
const STAGE_LABELS = {
  operation: "計算工序", trace: "組合機台軌跡", fixtures: "檢查治具遮蔽", mesh: "計算曲面刀路",
  read: "讀取檔案", faces: "建立面區域", edges: "擷取邊線", preview: "建立預覽", weld: "合併頂點",
  write: "寫入網格快取", facets: "讀取曲面網格", audit: "檢查刀把、刀具與治具干涉",
  "chuck-stock": "模擬夾頭剩料", "milling-stock": "模擬銑削剩料", postprocess: "產生 NC 程式",
  readback: "回讀 NC 程式", stock: "模擬剩料", surface: "計算曲面", simulate: "模擬加工",
  sample: "取樣原生曲面", compare: "比對 CAD 版本", boolean: "布林運算剩料",
  "cad-read": "讀取 CAD 檔", "cad-transfer": "轉換 CAD 實體", "cad-mesh": "曲面網格化",
  "cad-faces": "輸出曲面網格", plan: "規劃刀路", other: "計算中",
};
const CALL_TITLES = {
  plan: "計算刀路", simulate: "模擬剩料與干涉", post: "產生 NC 程式", verify: "回讀驗證 NC",
  surface: "計算曲面刀路", "import-stl": "匯入 STL", "import-hypermill": "匯入 hyperMILL 圖檔",
  "stock-history": "計算逐刀剩料", "estimate-time": "估算加工時間", orient: "計算五軸刀軸",
  volume: "計算剩料體積", solve: "求解機台座標", audit: "檢查車銑工序", "replay-nc": "回讀 NC 機台軌跡", "replay-gcode": "回放外部 G-code",
  "cutting-data": "計算切削參數", calibrate: "套用校正資料", "import-lathe": "擷取車削輪廓",
};
function stageLabel(report) {
  if (!report) return "";
  const text = uiText(STAGE_LABELS[report.stage] ?? STAGE_LABELS.other);
  return report.stage === "operation" && report.total > 0
    ? text + " " + Math.min(report.done + 1, report.total) + "/" + report.total : text;
}
// The share of the call done after a report, never going back.
function reportedShare(previous, report) {
  if (typeof report?.fraction !== "number" || !Number.isFinite(report.fraction)) return previous;
  return Math.max(previous ?? 0, Math.min(1, report.fraction));
}
// Durations of earlier calls of the same kind, for an estimate before the first report.
const callDurations = new Map();
function rememberedDuration(key) {
  if (callDurations.has(key)) return callDurations.get(key);
  try { const v = Number(localStorage.getItem("ojc-duration:" + key)); return v > 0 ? v : 0; } catch { return 0; }
}
function rememberDuration(key, ms) {
  callDurations.set(key, ms);
  try { localStorage.setItem("ojc-duration:" + key, String(Math.round(ms))); } catch { /* optional */ }
}

let progressTray = null;
function trayHost() {
  if (progressTray?.isConnected) return progressTray;
  progressTray = el("div", undefined, "progress-tray");
  progressTray.setAttribute("role", "status");
  progressTray.setAttribute("aria-live", "polite");
  document.body.append(progressTray);
  return progressTray;
}
// One row in the progress tray: report(p) with core reports, done(), fail().
function busyTask(title, key = title, delayMs = 400) {
  const started = performance.now(), expected = rememberedDuration(key);
  let row = null, fill, label, pct, share = null, last = null, frame = 0, finished = false;
  function paint() {
    if (finished || !row?.isConnected) return;
    const elapsed = performance.now() - started;
    const estimate = share === null && expected ? Math.min(0.95, elapsed / expected) : null;
    const value = share ?? estimate;
    fill.classList.toggle("indeterminate", value === null);
    if (value !== null) fill.style.width = (100 * value).toFixed(1) + "%";
    const percent = value === null ? "" : Math.floor(100 * value) + "%";
    pct.textContent = (share === null && value !== null ? uiText("預估 {p}%", {p: Math.floor(100 * value)}) : percent)
      + " · " + uiText("已耗時 {s} 秒", {s: (elapsed / 1000).toFixed(1)});
    row.querySelector(".calc-bar").setAttribute("aria-valuenow", value === null ? "0" : String(Math.floor(100 * value)));
    label.textContent = uiText(title) + (last ? " · " + stageLabel(last) : "");
    frame = requestAnimationFrame(paint);
  }
  const timer = setTimeout(() => {
    if (finished) return;
    row = el("div", undefined, "calc-progress tray-row");
    label = el("span", undefined, "calc-label");
    pct = el("span", undefined, "calc-time");
    const bar = el("div", undefined, "calc-bar");
    fill = el("div", undefined, "calc-fill");
    bar.append(fill);
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("aria-valuemax", "100");
    row.append(label, bar, pct);
    trayHost().append(row);
    paint();
  }, delayMs);
  function close() {
    finished = true;
    clearTimeout(timer);
    cancelAnimationFrame(frame);
    row?.remove();
    if (progressTray && !progressTray.childElementCount) progressTray.remove();
  }
  return {
    report(p) { last = p; share = reportedShare(share, p); },
    done() { rememberDuration(key, performance.now() - started); close(); },
    fail() { close(); },
  };
}
// Runs work(onProgress) with a tray row titled `title`, unless the caller has its own panel.
async function withProgress(title, onProgress, work, key = title) {
  if (onProgress) return work(onProgress);
  const task = busyTask(title, key);
  try {
    const value = await work(p => task.report(p));
    task.done();
    return value;
  } catch (e) {
    task.fail();
    throw e;
  }
}
// A request to the local workbench host that streams the engine's progress: the host answers
// with progress lines, then {"value": ...} or {"error": ..., "status": ...}. The result behaves
// like the plain response the call site expects (ok, status, json()).
async function streamFetch(url, init, title, onProgress) {
  return withProgress(title, onProgress, async report => {
    const headers = {...(init.headers ?? {}), "X-AxisCAM-Progress": "1"};
    const res = await fetch(url, {...init, headers});
    if (!/ndjson/.test(res.headers.get("Content-Type") ?? "")) return res;
    const reader = res.body.getReader(), decoder = new TextDecoder();
    let buffer = "", final = null;
    const take = line => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.progress) report(msg.progress);
      else final = msg;
    };
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, {stream: true});
      let cut;
      while ((cut = buffer.indexOf("\n")) >= 0) { take(buffer.slice(0, cut)); buffer = buffer.slice(cut + 1); }
    }
    take(buffer);
    if (!final) final = {error: uiText("原生引擎沒有回應"), status: 502};
    const ok = !("error" in final);
    return {ok, status: ok ? 200 : final.status ?? 422, json: async () => ok ? final.value : {error: final.error}};
  }, url);
}
