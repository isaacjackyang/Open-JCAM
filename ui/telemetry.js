// MTConnect reports observations by data-item ID. Axis names and machine
// coordinates are explicit in the mapping, since controller conventions vary.
const TELEMETRY_BYTES = 8 * 1024 * 1024;
const TELEMETRY_SAMPLES = 50000;

function telemetryTime(value) {
  if (typeof value !== "string" || !/T.*(?:Z|[+-]\d\d:\d\d)$/.test(value)) return NaN;
  return Date.parse(value);
}

function parseMtconnect(text, acquired) {
  if (/<!DOCTYPE/i.test(text)) throw Error(uiText("MTConnect XML 不接受文件型別宣告。"));
  const doc = new DOMParser().parseFromString(text, "application/xml");
  const root = doc.documentElement;
  if (root.localName !== "MTConnectStreams" || !/^urn:mtconnect\.org:MTConnectStreams:\d+\.\d+$/.test(root.namespaceURI ?? "")) {
    throw Error(uiText("請選擇有效的 MTConnectStreams XML。"));
  }
  const header = [...root.children].find(node => node.localName === "Header");
  const instance = header?.getAttribute("instanceId");
  if (!instance || !/^\d+$/.test(instance)) throw Error(uiText("MTConnect XML 缺少有效的執行個體。"));
  const samples = [];
  for (const node of root.getElementsByTagNameNS(root.namespaceURI, "*")) {
    if (node.localName !== "Position" && node.localName !== "Angle") continue;
    if (node.parentElement?.localName !== "Samples" || node.getAttribute("subType") !== "ACTUAL") continue;
    let stream = node.parentElement;
    while (stream && stream.localName !== "DeviceStream") stream = stream.parentElement;
    const device = stream?.getAttribute("uuid") || stream?.getAttribute("name");
    const id = node.getAttribute("dataItemId");
    const sequence = node.getAttribute("sequence");
    const time = telemetryTime(node.getAttribute("timestamp"));
    const raw = node.textContent.trim();
    const numeric = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw);
    const value = raw === "UNAVAILABLE" ? null : numeric ? Number(raw) : NaN;
    if (!device || !id || !sequence || !/^\d{1,20}$/.test(sequence) ||
        !Number.isFinite(time) || (value !== null && !Number.isFinite(value))) {
      throw Error(uiText("MTConnect 位置觀測值缺少識別碼、時間或有效數值。"));
    }
    if (samples.length >= TELEMETRY_SAMPLES) throw Error(uiText("遙測觀測值超出上限。"));
    samples.push({device, id, sequence, time, value, acquired});
  }
  if (!samples.length) throw Error(uiText("找不到 MTConnect 實際位置觀測值。"));
  return {instance, samples};
}

function telemetrySeries(recording, device, mapping) {
  const used = new Set();
  return mapping.map(({id, factor, offset}) => {
    if (!id || factor === 0 || !Number.isFinite(factor) || !Number.isFinite(offset) || used.has(id)) return [];
    used.add(id);
    return recording.samples.filter(row => row.device === device && row.id === id)
      .map(row => ({time: row.time, sequence: BigInt(row.sequence), acquired: row.acquired,
        value: row.value === null ? null : factor * row.value + offset}))
      .sort((a, b) => a.time - b.time || (a.sequence < b.sequence ? -1 : a.sequence > b.sequence ? 1 : 0));
  });
}

function telemetryAfter(series, time) {
  let lo = 0, hi = series.length;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (series[mid].time <= time) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function sampleStatus(sample, time, maxAge) {
  if (!sample) return {status: "missing"};
  const age = Math.abs(time - sample.time);
  if (age > maxAge) return {status: "stale", age};
  if (sample.value === null || !Number.isFinite(sample.value)) return {status: "unavailable", age};
  if (sample.acquired !== null && sample.acquired - sample.time > maxAge) return {status: "late", age};
  return {status: "ok", value: sample.value, age};
}

function telemetryAt(series, time, maxAge) {
  return sampleStatus(series[telemetryAfter(series, time) - 1], time, maxAge);
}

function spindleAngleAt(series, time, maxAge) {
  const next = telemetryAfter(series, time), before = series[next - 1];
  const left = sampleStatus(before, time, maxAge);
  if (left.status !== "ok" || before.time === time) return left;
  const after = series[next];
  const right = sampleStatus(after, time, maxAge);
  if (right.status !== "ok") return right;
  const fraction = (time - before.time) / (after.time - before.time);
  const value = (1 - fraction) * left.value + fraction * right.value;
  return Number.isFinite(value) ? {status:"ok", value} : {status:"unavailable"};
}

function decodeTelemetryRecording(text) {
  const data = JSON.parse(text);
  if (data?.kind !== "open-jcam-telemetry" || data.version !== 1 ||
      typeof data.instance !== "string" || !/^\d+$/.test(data.instance) || !Array.isArray(data.samples) ||
      !data.samples.length || data.samples.length > TELEMETRY_SAMPLES) {
    throw Error(uiText("遙測記錄格式不正確。"));
  }
  for (const row of data.samples) {
    if (!row || typeof row.device !== "string" || !row.device || typeof row.id !== "string" || !row.id ||
        typeof row.sequence !== "string" || !/^\d{1,20}$/.test(row.sequence) ||
        !Number.isFinite(row.time) || Math.abs(row.time) > 8.64e15 ||
        (row.value !== null && !Number.isFinite(row.value)) ||
        (row.acquired !== null && !Number.isFinite(row.acquired))) {
      throw Error(uiText("遙測記錄格式不正確。"));
    }
  }
  return data;
}

async function telemetryResponseText(response) {
  if (!response.ok || !response.body) throw Error(uiText("MTConnect 讀取失敗。"));
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", {fatal: true});
  let size = 0, text = "";
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > TELEMETRY_BYTES) throw Error(uiText("單一遙測檔案上限為 8 MB。"));
      text += decoder.decode(value, {stream: true});
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function telemetryPanel(host, trace, indices, tipAt) {
  const panel = el("details", undefined, "telemetry-panel");
  panel.append(el("summary", "MTConnect 遙測"));
  host.append(panel);
  if (!trace.some(move => Number.isFinite(move.elapsed_motion_s))) {
    panel.append(el("p", "完成 NC 回讀後可對照實際軸值。"));
    return () => {};
  }
  const file = el("input"), url = el("input"), status = el("output");
  file.type = "file"; file.accept = ".xml,.json";
  url.type = "url"; url.placeholder = "http://localhost:5000/current";
  const controls = el("div", undefined, "row");
  const connect = el("button", "開始唯讀連線"), disconnect = el("button", "停止連線");
  const save = el("button", "儲存遙測記錄");
  connect.type = disconnect.type = save.type = "button";
  disconnect.disabled = save.disabled = true;
  const label = (name, input) => { const node = el("label", name); node.append(input); return node; };
  controls.append(connect, disconnect, save);
  status.setAttribute("aria-live", "polite");
  panel.append(label("載入 MTConnect XML 或遙測記錄", file), label("MTConnect 唯讀網址", url), controls, status);
  const device = el("select"), start = el("input"), timeout = el("input");
  start.placeholder = "2026-12-02T09:00:00.000Z";
  timeout.type = "number"; timeout.min = "0.01"; timeout.max = "600"; timeout.step = "any"; timeout.value = "1.5";
  const settings = el("div", undefined, "grid");
  panel.append(el("p", "以實際開始時間對齊 NC 的 0 秒。倍率可換算單位或反向，偏置採機台單位。"), settings);
  settings.append(label("遙測機台", device), label("實際開始時間（含時區）", start), label("有效取樣間隔上限（秒）", timeout));
  const itemIds = el("datalist");
  itemIds.id = "mtconnect-position-ids";
  settings.append(itemIds);
  const mapping = indices.map(i => {
    const axis = "XYZAC"[i], id = el("input"), factor = el("input"), offset = el("input");
    id.placeholder = axis;
    id.setAttribute("list", itemIds.id);
    factor.type = offset.type = "number"; factor.step = offset.step = "any";
    factor.value = "1"; offset.value = "0";
    settings.append(label(uiText("{axis} 位置資料 ID", {axis}), id),
      label(uiText("{axis} 倍率", {axis}), factor), label(uiText("{axis} 偏置", {axis}), offset));
    return {id, factor, offset};
  });
  const spindleId = el("input"), spindleFactor = el("input");
  if (trace.some(move => move.spindle_sync)) {
    spindleId.setAttribute("list", itemIds.id);
    spindleFactor.type = "number"; spindleFactor.step = "any"; spindleFactor.value = "1";
    settings.append(label("主軸連續角度資料 ID", spindleId), label("主軸角度倍率", spindleFactor));
    panel.append(el("p", "主軸同步比對需連續累加的編碼器角度，倍率換算成度。以對齊後的指令段起訖時間比較角位移。"));
  }
  const table = el("table", undefined, "telemetry-values"), head = el("thead"), header = el("tr"), rows = el("tbody");
  for (const text of ["軸", "NC 指令", "遙測實際位置", "偏差（實際－指令）", "取樣狀態"]) header.append(el("th", text));
  head.append(header); table.append(head, rows);
  const time = el("output"), tip = el("output");
  panel.append(time, table, tip);

  let recording = null, seen = new Set(), series = [], spindleSeries = [], index = 0, stream = null, fileTicket = 0, sessionEndpoint = "";
  const states = {ok: "有效", missing: "資料缺口", stale: "資料過期", unavailable: "訊號不可用", late: "採集延遲"};
  const inputs = () => mapping.map(({id, factor, offset}) => ({
    id: id.value.trim(), factor: factor.valueAsNumber, offset: offset.valueAsNumber,
  }));
  const spindleInput = () => ({id:spindleId.value.trim(), factor:spindleFactor.valueAsNumber});

  function show(n) {
    index = n;
    if (!panel.open) return;
    const move = trace[n], begin = telemetryTime(start.value.trim()), ageLimit = timeout.valueAsNumber * 1000;
    rows.replaceChildren();
    tip.textContent = "";
    if (!recording || !device.value) { time.textContent = uiText("尚未載入遙測。"); return; }
    if (!Number.isFinite(begin) || !timeout.checkValidity() || !Number.isFinite(ageLimit)) {
      time.textContent = uiText("請輸入含時區的開始時間及有效取樣間隔。"); return;
    }
    const target = begin + move.elapsed_motion_s * 1000;
    if (Math.abs(target) > 8.64e15) return;
    time.textContent = new Date(target).toISOString();
    const actual = move.q.slice();
    let valid = true;
    function addRow(title, planned, measured, status) {
      const row = el("tr");
      const ok = status === "ok";
      for (const value of [title, planned.toFixed(3), ok ? measured.toFixed(3) : "—",
        ok ? (measured - planned).toFixed(3) : "—", uiText(states[status])]) row.append(uiVerbatim(el("td", value)));
      rows.append(row);
    }
    for (const [j, axis] of indices.entries()) {
      const observation = telemetryAt(series[j], target, ageLimit);
      if (observation.status === "ok") actual[axis] = observation.value;
      else valid = false;
      addRow("XYZAC"[axis] + (axis < 3 ? " mm" : " °"), move.q[axis], observation.value, observation.status);
    }
    if (move.spindle_sync && spindleId.value.trim()) {
      const a = spindleAngleAt(spindleSeries, target - move.motion_s * 1000, ageLimit);
      const b = spindleAngleAt(spindleSeries, target, ageLimit);
      const delta = b.value - a.value;
      const status = a.status !== "ok" ? a.status : b.status !== "ok" ? b.status : Number.isFinite(delta) ? "ok" : "unavailable";
      addRow(uiText("主軸角位移 °"), move.spindle_sync.signed_revolutions * 360, delta, status);
    }
    if (valid) tip.textContent = uiText("推算刀尖（裝夾 mm） {xyz}", {xyz: tipAt(actual, move).map(v => v.toFixed(3)).join(", ")});
  }

  function refresh() {
    series = recording ? telemetrySeries(recording, device.value, inputs()) : [];
    spindleSeries = recording ? telemetrySeries(recording, device.value, [{...spindleInput(), offset:0}])[0] : [];
    show(index);
  }
  function suggestIds() {
    const ids = [...new Set(recording.samples.filter(row => row.device === device.value).map(row => row.id))];
    itemIds.replaceChildren(...ids.slice(0, 400).map(id => new Option(id, id)));
  }
  device.onchange = () => { suggestIds(); refresh(); };
  for (const field of [start, timeout]) field.oninput = () => show(index);
  for (const item of mapping) for (const field of Object.values(item)) field.oninput = refresh;
  spindleId.oninput = spindleFactor.oninput = refresh;
  panel.ontoggle = () => show(index);

  function populate(preserve = true) {
    const selected = preserve ? device.value : "";
    const devices = [...new Set(recording.samples.map(row => row.device))];
    device.replaceChildren(...devices.map(name => uiVerbatim(new Option(name, name))));
    if (devices.includes(selected)) device.value = selected;
    suggestIds();
    refresh();
    save.disabled = false;
  }

  function replace(data) {
    recording = data;
    seen = new Set(data.samples.map(row => row.device + "\n" + row.id + "\n" + row.sequence));
    populate(false);
  }

  function stop() {
    const current = stream;
    stream = null;
    if (current) {
      clearTimeout(current.timer);
      current.controller?.abort();
    }
    connect.disabled = false;
    disconnect.disabled = true;
  }
  function clearMapping() {
    for (const item of mapping) {
      item.id.value = "";
      item.factor.value = "1";
      item.offset.value = "0";
    }
    spindleId.value = "";
    spindleFactor.value = "1";
  }
  disconnect.onclick = () => { stop(); status.textContent = uiText("已停止遙測連線。"); };
  file.onchange = async () => {
    const selected = file.files[0];
    if (!selected) return;
    stop();
    const ticket = ++fileTicket;
    try {
      if (selected.size > TELEMETRY_BYTES) throw Error(uiText("單一遙測檔案上限為 8 MB。"));
      const raw = await selected.text();
      if (ticket !== fileTicket || !panel.isConnected) return;
      const data = selected.name.toLowerCase().endsWith(".json") ? decodeTelemetryRecording(raw) : parseMtconnect(raw, null);
      sessionEndpoint = "";
      start.value = data.alignment?.start ?? "";
      if (data.alignment && Number.isFinite(data.alignment.max_age_s)) timeout.value = data.alignment.max_age_s;
      clearMapping();
      replace(data);
      if (data.alignment && [...device.options].some(option => option.value === data.alignment.device)) {
        device.value = data.alignment.device;
        for (const [i, axis] of indices.entries()) {
          const fields = data.alignment.axes?.["XYZAC"[axis]];
          if (typeof fields?.id !== "string" || !Number.isFinite(fields.factor) || !Number.isFinite(fields.offset)) continue;
          mapping[i].id.value = fields.id;
          mapping[i].factor.value = fields.factor;
          mapping[i].offset.value = fields.offset;
        }
        const spindle = data.alignment.spindle;
        if (typeof spindle?.id === "string" && Number.isFinite(spindle.factor)) {
          spindleId.value = spindle.id;
          spindleFactor.value = spindle.factor;
        }
      }
      suggestIds();
      refresh();
      status.textContent = uiText("已載入 {count} 筆位置觀測。", {count: data.samples.length});
    } catch (error) {
      if (ticket === fileTicket) status.textContent = error.message;
    } finally {
      if (ticket === fileTicket) file.value = "";
    }
  };
  save.onclick = () => {
    const {instance, samples} = recording;
    const axes = Object.fromEntries(inputs().map((item, i) => ["XYZAC"[indices[i]], item]));
    const data = {kind: "open-jcam-telemetry", version: 1, instance, samples,
      alignment: {device: device.value, start: start.value, max_age_s: timeout.valueAsNumber, axes}};
    if (spindleId.value.trim()) data.alignment.spindle = spindleInput();
    const text = JSON.stringify(data);
    if (new Blob([text]).size > TELEMETRY_BYTES) {
      status.textContent = uiText("單一遙測檔案上限為 8 MB。"); return;
    }
    downloadText("open-jcam-telemetry.json", text, "application/json");
  };

  connect.onclick = () => {
    let endpoint;
    try {
      endpoint = new URL(url.value.trim());
      if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password) throw Error();
    } catch {
      status.textContent = uiText("請輸入有效的 HTTP 或 HTTPS MTConnect 網址。"); return;
    }
    fileTicket++;
    file.value = "";
    const current = {timer: 0, controller: null};
    stream = current;
    connect.disabled = true;
    disconnect.disabled = false;
    async function poll() {
      if (current !== stream || !panel.isConnected) return;
      const controller = new AbortController();
      current.controller = controller;
      const timer = setTimeout(() => controller.abort(), 4000);
      try {
        const response = await fetch(endpoint, {signal: controller.signal, credentials: "omit",
          cache: "no-store", redirect: "error", headers: {Accept: "application/xml"}});
        const data = parseMtconnect(await telemetryResponseText(response), Date.now());
        if (current !== stream || !panel.isConnected) return;
        if (sessionEndpoint === endpoint.href && recording?.instance !== data.instance) {
          sessionEndpoint = "";
          stop();
          status.textContent = uiText("MTConnect 代理已重啟。可先儲存舊記錄，再重新連線。");
          return;
        }
        if (sessionEndpoint !== endpoint.href) {
          start.value = "";
          clearMapping();
          sessionEndpoint = endpoint.href;
          replace(data);
        } else {
          for (const row of data.samples) {
            const key = row.device + "\n" + row.id + "\n" + row.sequence;
            if (seen.has(key)) continue;
            if (recording.samples.length >= TELEMETRY_SAMPLES) {
              stop(); status.textContent = uiText("遙測觀測值超出上限。"); return;
            }
            seen.add(key);
            recording.samples.push(row);
          }
          populate();
        }
        const now = Date.now(), ageLimit = timeout.valueAsNumber * 1000;
        const available = series.length && series.every(axis => telemetryAt(axis, now, ageLimit).status === "ok");
        status.textContent = uiText(available ? "MTConnect 已連線" : "MTConnect 已連線，軸映射缺漏或資料過期。");
      } catch {
        if (current === stream && panel.isConnected)
          status.textContent = uiText("MTConnect 連線失敗。請檢查網址、網路及代理的跨來源讀取設定。");
      } finally {
        clearTimeout(timer);
        if (current === stream && panel.isConnected) current.timer = setTimeout(poll, 1000);
      }
    }
    poll();
  };
  return show;
}
