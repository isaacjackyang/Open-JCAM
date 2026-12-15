// The local service returns a tessellation of the Boolean result at the selected trace position.
function exactStockView(host, part) {
  host.replaceChildren(el("h2", "精確實體去料"));
  const bridge = document.querySelector('meta[name="axiscam-step"]');
  if (!bridge) {
    host.append(
      el(
        "p",
        "精確模式使用本機 Open CASCADE。請用 START_UI.cmd（或 open-jcam serve） 啟動工作台並開啟此零件。",
      ),
    );
    return { dispose() {} };
  }
  const controls = el("div", undefined, "row actions"),
    status = el("p"),
    view = el("div"),
    metrics = el("p");
  const playbackHost = el("section"), tol = el("input"), sweep = el("input"), mode = el("select"),
    run = el("button", "重算目前刀位");
  const rotary = ["xyza", "xyzac"].includes(part.machine.model);
  let playback, readCamera;
  function field(text, c) {
    const l = el("label", text);
    c.setAttribute("aria-label", text);
    l.append(c);
    controls.append(l);
  }
  tol.type = "number";
  tol.min = 0.001;
  tol.max = 2;
  tol.step = "any";
  tol.value = 0.01;
  tol.required = true;
  field("實體顯示弦差 mm", tol);
  if (rotary) {
    sweep.type = "number";
    sweep.min = 0.001;
    sweep.max = 1;
    sweep.step = "any";
    sweep.value = 0.05;
    sweep.required = true;
    field("同動實體掃掠公差 mm", sweep);
  }
  choices(
    mode,
    {
      stock: "剩餘毛坯（按工法上色）",
      residual: "成品外殘料",
      missing: "成品缺料",
    },
    "stock",
  );
  field("實體顯示內容", mode);
  controls.append(run);
  const methods = methodPalette(part.operations);
  host.append(playbackHost, controls, methods.legend, status, metrics, view);
  if (part.cad && !part.cad.exchange_base64) {
    const file = el("input");
    file.type = "file";
    file.accept = ".step,.stp,.igs,.iges";
    field("補入同版 CAD 原檔以比較成品", file);
    file.onchange = async () => {
      try {
        const f = file.files[0];
        if (!f) return;
        if (f.size > 32 * 1024 * 1024) throw Error("模型超過 32 MiB。");
        const bytes = new Uint8Array(await f.arrayBuffer()),
          digest = Array.from(
            new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
            (b) => b.toString(16).padStart(2, "0"),
          ).join("");
        if (digest !== part.cad.sha256)
          throw Error("原檔與零件的 CAD 版本不同。");
        let raw = "";
        for (let i = 0; i < bytes.length; i += 8192)
          raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
        part.cad.exchange_base64 = btoa(raw);
        playback?.stop();
        await calculate(data?.step ?? 0);
      } catch (e) {
        status.textContent = e.message;
      }
    };
  }
  let data = null,
    disposed = false,
    epoch = 0;
  function paint() {
    methods.legend.hidden = mode.value !== "stock";
    view.replaceChildren();
    if (!data) return;
    const p = data.passes;
    const faces =
      mode.value === "stock"
        ? data.faces.map((f) => ({
            ...f,
            rgb: f.pass_index >= 0 ? methods.color(p[f.pass_index].operation) : f.rgb,
            id:
              f.id +
              (f.pass_index >= 0
                ? " · " +
                  p[f.pass_index].operation +
                  " / 第 " +
                  (p[f.pass_index].path + 1) +
                  " 刀"
                : " · 素材"),
          }))
        : [
            {
              id: mode.value === "residual" ? "殘料" : "缺料",
              surface: "實體差集",
              rgb: mode.value === "residual" ? [225, 152, 63] : [83, 151, 232],
              triangles_mm:
                (mode.value === "residual"
                  ? data.residual_triangles
                  : data.missing_triangles) || [],
            },
          ];
    if (!faces.some((f) => f.triangles_mm.length)) {
      view.append(el("p", "此視圖沒有可顯示的實體。"));
      return;
    }
    readCamera = cadPicker(
      view,
      { kind: "exact_stock", faces, edges: [], deflection_mm: data.display_mm },
      "faces",
      [],
      () => {},
      readCamera?.(),
    );
  }
  async function calculate(n) {
    if (!tol.reportValidity() || (rotary && !sweep.reportValidity())) return false;
    const id = ++epoch;
    run.disabled = true;
    status.textContent = "Open CASCADE 正在計算刀具掃掠體與毛坯差集…";
    try {
      const res = await streamFetch("/exact-stock", {
        method: "POST",
        headers: {
          "X-AxisCAM-Key": bridge.content,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          project: part,
          step: n,
          display_mm: +tol.value,
          ...(rotary ? {sweep_mm: +sweep.value} : {}),
        }),
      }, "計算精確剩料");
      const result = await res.json();
      if (id !== epoch || disposed || !host.isConnected) return false;
      if (!res.ok) throw Error(result.error || "實體計算失敗");
      data = result;
      if (!playback) playback = passPlayback(playbackHost, data, data.playback_steps, calculate);
      status.textContent =
        "Open CASCADE · 刀位 " +
        Number(data.step.toFixed(2)) +
        " / " +
        data.last_step +
        " · 非切削移動去料 " +
        data.positioning_contact_steps.length +
        " 段";
      const items = [
        ["切除", data.removed_mm3],
        ["剩餘毛坯", data.remaining_mm3],
        ["成品外殘料", data.residual_mm3, "residual_mm3_range"],
        ["過切", data.gouge_mm3, "gouge_mm3_range"],
        ["成品缺料（含原始缺料）", data.missing_mm3, "missing_mm3_range"],
      ];
      const envelope = data.rotary_sweep;
      if (envelope) {
        items.shift();
        status.textContent += " · " + uiText("顯示保守剩料上界");
        if (envelope.bounds_method === "analytic_shell_volume")
          status.textContent += " · " + uiText("切除上界含掃掠外殼的保守體積");
      }
      metrics.textContent = items
        .filter(([, v]) => v !== undefined)
        .map(([k, v, range]) => k + " " + (envelope?.[range] ?? [v]).map(value => value.toFixed(4)).join("–") + " mm³")
        .join(" · ");
      if (envelope) {
        const [low, high] = envelope.removed_mm3_range.map(value => value.toFixed(4));
        metrics.textContent = uiText("切除範圍 {low}–{high} mm³，掃掠誤差界限 {error} mm", {
          low, high, error: envelope.error_mm.toPrecision(3),
        }) + " · " + metrics.textContent;
      }
      const source={explicit:"自訂方料",cad_bounds:"CAD 包圍盒方料",operation_grid:"工序方料",inferred:"刀路推估方料"};
      metrics.textContent+=" · "+source[data.bounds_source]+" "+data.bounds_mm[1].map((v,i)=>(v-data.bounds_mm[0][i]).toFixed(2)).join(" × ")+" mm";
      if (data.target_status !== "solid")
        metrics.textContent +=
          " · " +
          ({
            original_required: "需補入同版 CAD 原檔才能比較成品。",
            open_surface: "目標為開放曲面，無封閉體積可比較。",
            no_target: "尚無 CAD 成品實體。",
          }[data.target_status] || "");
      for (const o of mode.options)
        o.disabled = o.value !== "stock" && data.target_status !== "solid";
      if (mode.selectedOptions[0].disabled) mode.value = "stock";
      paint();
      return true;
    } catch (e) {
      if (id === epoch && !disposed) {
        status.textContent = e.message;
        // Keep the last successfully displayed stock available for another attempt.
      }
      return false;
    } finally {
      if (id === epoch && !disposed) {
        run.disabled = false;
      }
    }
  }
  run.onclick = () => {
    playback?.stop();
    calculate(data?.step ?? 0);
  };
  mode.onchange = paint;
  calculate(0);
  return {
    dispose() {
      playback?.dispose();
      disposed = true;
      epoch++;
    },
  };
}
