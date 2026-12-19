// Progress of long engine calls. The Rust core reports {stage, done, total, fraction}:
// `fraction` is the share of the whole call that is done (0 to 1, never going back), the stage
// names the step it is on. Long calls have a cancel button in the floating tray,
// including calls that also report progress in their own panel.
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
  "inspect-summary": "模擬剩料與干涉",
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
function busyTask(title, key = title, delayMs = 400, cancel = null) {
  const expected = rememberedDuration(key);
  let started = performance.now(), waiting = false;
  let row = null, fill, label, pct, share = null, last = null, frame = 0, finished = false;
  function paint() {
    if (finished || !row?.isConnected) return;
    const elapsed = performance.now() - started;
    const estimate = !waiting && share === null && expected ? Math.min(0.95, elapsed / expected) : null;
    const value = share ?? estimate;
    fill.classList.toggle("indeterminate", value === null);
    if (value !== null) fill.style.width = (100 * value).toFixed(1) + "%";
    const percent = value === null ? "" : Math.floor(100 * value) + "%";
    pct.textContent = (share === null && value !== null ? uiText("預估 {p}%", {p: Math.floor(100 * value)}) : percent)
      + " · " + uiText("已耗時 {s} 秒", {s: (elapsed / 1000).toFixed(1)});
    row.querySelector(".calc-bar").setAttribute("aria-valuenow", value === null ? "0" : String(Math.floor(100 * value)));
    label.textContent = uiText(title) + (waiting ? " · " + uiText("等待") : last ? " · " + stageLabel(last) : "");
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
    if (cancel) {
      const stop = el("button", uiText("取消"));
      stop.type = "button";
      stop.onclick = () => { stop.disabled = true; cancel(); };
      row.append(stop);
    }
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
    waiting(value) {
      if (waiting && !value) started = performance.now();
      waiting = value;
    },
    report(p) { last = p; share = reportedShare(share, p); },
    done() { rememberDuration(key, performance.now() - started); close(); },
    fail() { close(); },
  };
}
// A local worker listens to its own signal. Only desktop requests have a host job ID.
async function withProgress(title, onProgress, work, key = title, desktop = false, signal) {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const job = {signal: controller.signal};
  if (desktop) job.id = crypto.randomUUID();
  const cancel = () => {
    if (controller.signal.aborted) return;
    controller.abort(new DOMException(uiText("取消"), "AbortError"));
    if (!desktop) return;
    const token = document.querySelector('meta[name="axiscam-step"]')?.content;
    if (token) fetch("/cancel", {method: "POST", headers: {"X-AxisCAM-Key": token,
      "X-AxisCAM-Job": job.id}, keepalive: true}).catch(() => {});
  };
  const task = busyTask(title, key, 400, cancel);
  if (!desktop) job.waiting = task.waiting;
  signal?.addEventListener("abort", cancel, {once:true});
  try {
    const value = await work(p => { task.report(p); onProgress?.(p); }, job);
    job.signal.throwIfAborted();
    task.done();
    return value;
  } catch (e) {
    task.fail();
    job.signal.throwIfAborted();
    throw e;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}
// Streaming fetch readers can reach EOF before Chromium records the request as
// finished. XHR exposes progress separately and settles on load/error/abort.
function workbenchRequest(url, {method, headers, body, signal}, onProgress) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const xhr = new XMLHttpRequest();
    xhr.open(method, url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    const abort = () => xhr.abort();
    const streamed = () => /ndjson/i.test(xhr.getResponseHeader("Content-Type") ?? "");
    let offset = 0, result = null, readingResult = false;
    function consume(complete) {
      // Progress records are small. Once the large result starts, leave it in
      // the browser's buffer until load instead of copying it on every event.
      if (!complete && readingResult) return;
      const text = xhr.responseText;
      while (offset < text.length) {
        const end = text.indexOf("\n", offset);
        if (end < 0 && !complete) {
          readingResult = text.startsWith('{"value":', offset);
          return;
        }
        const line = text.slice(offset, end < 0 ? text.length : end);
        offset = end < 0 ? text.length : end + 1;
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.progress) onProgress?.(msg.progress);
        else result = msg;
      }
    }
    xhr.onprogress = () => {
      if (!streamed()) return;
      try { consume(false); } catch (error) { reject(error); xhr.abort(); }
    };
    xhr.onload = () => {
      try {
        if (!streamed()) {
          const text = xhr.responseText;
          resolve({ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status, json: async () => JSON.parse(text)});
          return;
        }
        consume(true);
        if (!result || typeof result !== "object" || !("value" in result || "error" in result)) {
          throw Error(uiText("原生引擎沒有回應"));
        }
        const success = xhr.status >= 200 && xhr.status < 300;
        const ok = success && !("error" in result);
        const status = success && !ok ? result.status ?? 422 : xhr.status;
        resolve({ok, status, json: async () => ok ? result.value : result});
      } catch (error) { reject(error); }
    };
    xhr.onerror = () => reject(Error(uiText("原生引擎呼叫失敗")));
    xhr.onabort = () => reject(signal?.reason ?? new DOMException(uiText("取消"), "AbortError"));
    const cleanup = () => signal?.removeEventListener("abort", abort);
    xhr.onloadend = cleanup;
    signal?.addEventListener("abort", abort, {once: true});
    try { xhr.send(body); } catch (error) { cleanup(); reject(error); }
  });
}

// The host streams progress records and one final result or error.
function streamFetch(url, init, title, onProgress) {
  return withProgress(title, onProgress, (report, job) => {
    const headers = {...init.headers, "X-AxisCAM-Progress": "1", "X-AxisCAM-Job": job.id};
    return workbenchRequest(url, {...init, headers, signal: job.signal}, report);
  }, url, true, init.signal);
}
