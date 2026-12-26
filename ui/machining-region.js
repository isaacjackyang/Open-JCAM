// Region sketches and the preview use the selected setup's XY coordinates.
function machiningRegionPanel(host, part, op, button, pending) {
  const saved = op.machining_region;
  const supported =
    CAM_METHODS.methods[op.job.method]?.machining_region &&
    !op.indexed_ac_options?.length;
  if (!supported && !saved) return;
  const details = el("details");
  details.id = "machining-region";
  details.append(el("summary", "限制加工範圍" + (saved ? " · 已套用" : "")));
  details.append(settingGuide("region"));host.append(details);
  let mounted = false;
  details.ontoggle = () => {
    if (details.open && !mounted) {
      mounted = true;
      edit();
    }
  };
  function edit() {
    const cad = part.cad,
      stale =
        saved &&
        saved.source !== "sketch" &&
        (!cad || staleCad(saved,cad) || saved.source_sha256 !== cad.sha256 || saved.source_deflection_mm !== cad.deflection_mm);
    const setup = part.setups.find((s) => s.id === op.setup);
    const xy = (p) =>
      setup.model_axes
        .slice(0, 2)
        .map((row) =>
          row.reduce((v, n, i) => v + n * (p[i] - setup.model_origin_mm[i]), 0),
        );
    const controls = el("div", undefined, "grid");
    details.append(controls);
    function field(label, node) {
      const l = el("label", label);
      l.append(node);
      controls.append(l);
      return node;
    }
    const source = field("限制邊界來源", el("select")),
      side = field("保留加工側", el("select"));
    const options = { sketch: "在裝夾 XY 畫線" };
    if (cad) {
      options.faces = cad.kind==="iges_topology"?"點選 IGES 面":"點選 STEP 面";
      options.edges = cad.kind==="iges_topology"?"點選 IGES 邊鏈":"點選 STEP 邊鏈";
    }
    choices(source, options, options[saved?.source] ? saved.source : "sketch");
    const reference = field("限制對象", el("select"));
    choices(
      reference,
      { envelope: "整個刀徑", center: "刀具中心" },
      saved?.tool_reference || "envelope",
    );
    const clearance = field("邊界追加間距 mm", el("input"));
    clearance.type = "number";
    clearance.min = 0;
    clearance.max = 1000;
    clearance.step = "any";
    clearance.value = saved?.clearance_mm ?? 0;
    const picker = el("div"),
      hint = el("p"),
      canvas = el("canvas", undefined, "axis-canvas"),
      feedback = el("p"),
      bar = el("div", undefined, "row actions");
    canvas.width = 840;
    canvas.height = 360;
    canvas.setAttribute("aria-label", "裝夾 XY 限制邊界與刀路");
    canvas.style.cssText =
      "display:block;aspect-ratio:840/360;touch-action:none";
    const inputs = el("div", undefined, "row actions");
    details.append(picker, hint, canvas, inputs, bar, feedback);
    const pointField = (name) => {
      const f = el("input");
      f.type = "number";
      f.step = "any";
      f.placeholder = name + " mm";
      f.style.width = "100px";
      f.setAttribute("aria-label", "邊界點 " + name + " mm");
      inputs.append(f);
      return f;
    };
    const x = pointField("X"),
      y = pointField("Y"),
      coords = el("output");
    let points = structuredClone(saved?.points_mm || []),
      ids = stale ? [] : [...(saved?.ids || [])],
      base = [],
      preview = null,
      version = 0,
      mapping;
    const edges = cad ? cad.edges.map((edge) => edge.points_mm.map(xy)) : [];
    const faces = cad
      ? cad.faces.map((face) => face.triangles_mm.map((t) => t.map(xy)))
      : [];
    let limits;
    function fit() {
      let xmin = Infinity,
        xmax = -Infinity,
        ymin = Infinity,
        ymax = -Infinity;
      const add = (q) => {
        xmin = Math.min(xmin, q[0]);
        xmax = Math.max(xmax, q[0]);
        ymin = Math.min(ymin, q[1]);
        ymax = Math.max(ymax, q[1]);
      };
      for (const line of edges) for (const p of line) add(p);
      for (const m of base) add(m.xyz);
      for (const p of points) add(p);
      if (!Number.isFinite(xmin)) {
        xmin = ymin = 0;
        xmax = ymax = 40;
      }
      limits = {
        cx: (xmax + xmin) / 2,
        cy: (ymax + ymin) / 2,
        scale: Math.min(
          760 / Math.max(1, xmax - xmin),
          300 / Math.max(1, ymax - ymin),
        ),
      };
    }
    function paint() {
      const g = canvas.getContext("2d");
      if (!limits) fit();
      const { cx, cy, scale } = limits;
      mapping = (p) => [420 + (p[0] - cx) * scale, 180 - (p[1] - cy) * scale];
      g.fillStyle = "#1d2b2a";
      g.fillRect(0, 0, 840, 360);
      const path = (line, color, close = false) => {
        if (!line.length) return;
        g.strokeStyle = color;
        g.beginPath();
        g.moveTo(...mapping(line[0]));
        for (const v of line.slice(1)) g.lineTo(...mapping(v));
        if (close) g.closePath();
        g.stroke();
      };
      if (source.value === "faces")
        for (const [i, f] of (cad?.faces || []).entries())
          if (ids.includes(f.id))
            for (const tri of faces[i]) {
              g.beginPath();
              g.moveTo(...mapping(tri[0]));
              g.lineTo(...mapping(tri[1]));
              g.lineTo(...mapping(tri[2]));
              g.closePath();
              g.fillStyle = "#365e55";
              g.fill();
            }
      for (const [i, line] of edges.entries())
        path(
          line,
          source.value === "edges" && ids.includes(cad.edges[i].id)
            ? "#ffc570"
            : "#829993",
        );
      for (const [moves, color] of [
        [base, "#586e68"],
        [preview || [], "#82e2a8"],
      ]) {
        g.beginPath();
        g.strokeStyle = color;
        for (let i = 1; i < moves.length; i++)
          if (moves[i].kind === "cut") {
            g.moveTo(...mapping(moves[i - 1].xyz));
            g.lineTo(...mapping(moves[i].xyz));
          }
        g.stroke();
      }
      if (
        source.value === "edges" &&
        ids.length === 1 &&
        ["left", "right"].includes(side.value)
      ) {
        const line = edges[cad.edges.findIndex((e) => e.id === ids[0])];
        for (const [i, q] of [line[0], line.at(-1)].entries()) {
          const [u, v] = mapping(q);
          g.fillStyle = "#ffdca0";
          g.font = "14px sans-serif";
          g.fillText(String(i + 1), u + 4, v - 4);
        }
      }
      if (source.value === "sketch") {
        path(
          points,
          "#ffc570",
          !["left", "right"].includes(side.value) && points.length >= 3,
        );
        for (const [i, p] of points.entries()) {
          const [u, v] = mapping(p);
          g.beginPath();
          g.arc(u, v, 3, 0, 2 * Math.PI);
          g.fillStyle = "#ffdca0";
          g.fill();
          if (i < 2) {
            g.font = "12px sans-serif";
            g.fillText(String(i + 1), u + 4, v - 5);
          }
        }
      }
      g.font = "14px sans-serif";
      g.fillStyle = "#e2ebe2";
      g.fillText(setup.id + " · G" + setup.wcs + " · X →   Y ↑   mm", 12, 24);
    }
    function changed() {
      version++;
      preview = null;
      pending();
      feedback.textContent = "邊界有修改，請預覽或套用。";
      paint();
    }
    function addPoint(p) {
      if (["left", "right"].includes(side.value) && points.length >= 2) {
        feedback.textContent = "單側限制使用兩點，請先復原或清除。";
        return;
      }
      points.push(p);
      changed();
    }
    button(inputs, "加入座標點", () => {
      if (!x.value || !y.value || !x.validity.valid || !y.validity.valid)
        throw Error("請填寫邊界點 X、Y");
      addPoint([+x.value, +y.value]);
      fit();
      paint();
    });
    button(inputs, "復原上一點", () => {
      points.pop();
      changed();
    });
    button(inputs, "清除畫線", () => {
      points = [];
      changed();
    });
    inputs.append(coords);
    function mouse(e) {
      const rect = canvas.getBoundingClientRect();
      return [
        limits.cx +
          (((e.clientX - rect.left) * 840) / rect.width - 420) / limits.scale,
        limits.cy +
          (180 - ((e.clientY - rect.top) * 360) / rect.height) / limits.scale,
      ];
    }
    canvas.onpointermove = (e) => {
      const p = mouse(e);
      coords.textContent = "X " + p[0].toFixed(2) + " · Y " + p[1].toFixed(2);
    };
    canvas.onclick = (e) => {
      if (source.value === "sketch") addPoint(mouse(e));
    };
    function settings(initial) {
      const modes = { inside: "閉合邊界內", outside: "避開閉合區域" };
      if (source.value !== "faces") {
        modes.left = "有向直線左側";
        modes.right = "有向直線右側";
      }
      const want = initial ? saved?.side : side.value;
      choices(side, modes, modes[want] ? want : "inside");
      picker.replaceChildren();
      inputs.hidden = source.value !== "sketch";
      if (source.value !== "sketch")
        cadPicker(
          picker,
          cad,
          source.value === "faces" ? "faces" : "boundary_edges",
          ids,
          (list) => {
            ids = list;
            changed();
          },
        );
      hint.textContent =
        source.value === "faces"
          ? "選面的裝夾 XY 投影決定範圍，孔洞保留。"
          : source.value === "edges"
            ? "選取封閉邊鏈。單側模式選一條直邊，方向依原生邊的點序。"
            : "在工件俯視圖依序點選頂點，或輸入 XY。閉合範圍會自動連回起點；有向直線由第 1 點指向第 2 點並延伸。";
      paint();
    }
    source.onchange = () => {
      ids = [];
      settings(false);
      changed();
    };
    side.onchange = reference.onchange = clearance.oninput = changed;
    function scopedProject(project) {
      const required = new Set([op.id]);
      let through = -1;
      for (let i = project.operations.length - 1; i >= 0; i--) {
        const item = project.operations[i];
        if (i > through && !required.has(item.id)) continue;
        required.add(item.id);
        if (item.stock_from) required.add(item.stock_from);
        if (item.voxel_rest_source === "in_process") through = Math.max(through,i-1);
      }
      return {
        ...project,
        operations: project.operations.filter((item) => required.has(item.id)),
      };
    }
    function spec() {
      if (clearance.value === "" || !clearance.validity.valid)
        throw Error("請填寫有效的邊界間距");
      if (source.value !== "sketch" && !ids.length) throw Error(uiText("請選取新版 CAD 的限制範圍。"));
      const r = {
        source: source.value,
        side: side.value,
        tool_reference: reference.value,
        clearance_mm: +clearance.value,
      };
      if (source.value === "sketch") r.points_mm = points;
      else
        Object.assign(r, {
          ids,
          source_sha256: cad.sha256,
          source_deflection_mm: cad.deflection_mm,
        });
      return r;
    }
    async function calculate(apply) {
      const rev = version,
        draft = structuredClone(part),
        idx = part.operations.indexOf(op);
      draft.operations[idx].machining_region = spec();
      syncSketchMetadata(draft.operations[idx],op.drawing);
      feedback.textContent = "正在裁切刀路…";
      try {
        if (apply && cadRebindPending(part) && cadRebindPending(draft)) {
          checkWorkpieceFile(draft);
          openPart(draft, idx);
          note(uiText("已套用選取，整件仍有待修正的 CAD 參照。"));
          return;
        }
        const report = await nativeCall("plan", scopedProject(draft));
        if (!details.isConnected || rev !== version) return;
        if (apply) {
          openPart(draft, idx);
          note("已套用加工範圍，請重新驗證整件。");
        } else {
          preview = report.operations.find((r) => r.id === op.id).plan.moves;
          paint();
          feedback.textContent =
            "綠線為限制後的切削刀路，共 " +
            preview.filter((m) => m.kind === "cut").length +
            " 段。";
        }
      } catch (e) {
        if (rev === version) feedback.textContent = e.message;
      }
    }
    button(bar, "預覽限制刀路", () => calculate(false));
    button(bar, "套用加工範圍", () => calculate(true));
    button(bar, "取消邊界修改", () =>
      openPart(part, part.operations.indexOf(op)),
    );
    if (saved)
      button(bar, "移除加工限制", () => {
        const draft = structuredClone(part),
          idx = part.operations.indexOf(op);
        delete draft.operations[idx].machining_region;
        syncSketchMetadata(draft.operations[idx],op.drawing);
        openPart(draft, idx);
      });
    settings(true);
    if (stale) feedback.textContent = "STEP 模型已換版，請重新選取限制範圍。";
    const draft = structuredClone(part),
      idx = part.operations.indexOf(op);
    delete draft.operations[idx].machining_region;
    nativeCall("plan", scopedProject(draft))
      .then((r) => {
        if (details.isConnected) {
          base = r.operations.find((item) => item.id === op.id).plan.moves;
          if (!version) fit();
          paint();
        }
      })
      .catch(() => {});
    if (saved && !stale)
      nativeCall("plan", scopedProject(part))
        .then((r) => {
          if (!version && details.isConnected) {
            preview = r.operations.find((item) => item.id === op.id).plan.moves;
            paint();
          }
        })
        .catch((e) => {
          if (!version) feedback.textContent = e.message;
        });
  }
}
