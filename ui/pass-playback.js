// A checkpoint is the cumulative stock at the end of one planned path, even
// when the tool only crosses air or revisits a surface it already machined.
function passPlayback(host, data, samples, renderStep) {
  const passes = data.passes;
  const ends = passes.map((_, i) => passes[i + 1] ? passes[i + 1].first_step - 1 : data.last_step);
  const points = [...new Set([...samples, ...ends])].sort((a, b) => a - b);
  const bar = el("div", undefined, "row actions"), status = el("output");
  host.append(bar, status);
  function button(label, fn) {
    const b = el("button", label);
    b.onclick = fn;
    bar.append(b);
    return b;
  }
  function select(label, options, value) {
    const field = el("label", label), s = el("select");
    choices(s, options, value);
    field.append(s);
    bar.append(field);
    return s;
  }
  function lowerBound(list, value, strict = false) {
    let lo = 0, hi = list.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (strict ? list[mid] <= value : list[mid] < value) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  const mode = select("刀路播放方式", {normal:"沿刀路切削", fast:"快速 · 直接看單條結果"}, "normal");
  const speed = select("模擬播放速度", {"0.25":"0.25×","0.5":"0.5×",1:"1×",2:"2×",4:"4×"}, "1");
  const prev = button("上一條刀路", () => {
    const i = lowerBound(ends, position);
    jump(i > 0 ? ends[i - 1] : 0);
  });
  const next = button("下一條刀路", advance);
  const pause = button("暫停切削", stop);
  const stock = button("回到毛坯", () => jump(0));
  const finish = button("完工", () => jump(data.last_step));
  const pick = select("查看刀路結果", {stock:"初始毛坯"}, "stock");
  for (const [i, pass] of passes.entries()) {
    const opt = el("option", (i + 1) + " · " + pass.operation + " / " + pass.tool + " / 第 " + (pass.path + 1) + " 刀");
    opt.value = i;
    pick.append(opt);
  }
  mode.onchange = stop;
  pick.onchange = () => jump(pick.value === "stock" ? 0 : ends[Number(pick.value)]);
  let position = 0, playing = false, busy = false, timer, disposed = false;
  function update() {
    const i = lowerBound(ends, position);
    const partial = position > 0 && ends[i] !== position;
    const pass = passes[i];
    status.textContent = position === 0 ? "初始毛坯 · 共 " + passes.length + " 條刀路"
      : "刀路 " + (i + 1) + " / " + passes.length + " · " + pass.operation + " · " + pass.tool + (partial ? (playing ? " · 切削中" : " · 已暫停") : " · 已完成");
    pick.value = position === 0 ? "stock" : String(i);
    next.textContent = partial && !playing ? "繼續這條刀路" : "下一條刀路";
    mode.disabled = busy && !playing;
    speed.disabled = mode.value === "fast";
    pause.disabled = !playing;
    next.disabled = busy || playing || !passes.length || position >= data.last_step;
    prev.disabled = stock.disabled = busy || position === 0;
    pick.disabled = busy || !passes.length;
    finish.disabled = busy || position === data.last_step;
  }
  function stop() {
    clearTimeout(timer);
    playing = false;
    if (!disposed) update();
  }
  async function show(step) {
    busy = true;
    update();
    try {
      if (await renderStep(step) === false || disposed) return false;
      position = step;
      return true;
    } catch (e) {
      if (!disposed) note(e.message, true);
      return false;
    } finally {
      busy = false;
      if (!disposed) update();
    }
  }
  function jump(step) {
    if (busy || disposed) return;
    stop();
    return show(step);
  }
  async function advance() {
    const path = lowerBound(ends, position, true);
    if (busy || playing || path >= passes.length) return;
    const end = ends[path];
    if (mode.value === "fast") return jump(end);
    const startIndex = lowerBound(points, path ? ends[path - 1] : 0, true);
    const endIndex = lowerBound(points, end);
    playing = true;
    async function tick() {
      if (!playing || disposed || !host.isConnected) return stop();
      const rate = Number(speed.value);
      const stride = Math.max(1, Math.ceil((endIndex - startIndex + 1) / 80)) * Math.max(1, rate);
      const index = Math.min(endIndex, lowerBound(points, position, true) + stride - 1);
      if (!await show(points[index]) || position >= end || !playing) return stop();
      timer = setTimeout(tick, 100 / Math.min(1, rate));
    }
    await tick();
  }
  update();
  return {jump, stop, dispose() { disposed = true; stop(); }};
}
