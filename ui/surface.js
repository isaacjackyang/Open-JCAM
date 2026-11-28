let surfaceDraft = structuredClone(CAM_SURFACE),
  surfaceLabel = "拱面範例";
function surfacePanel(content) {
  if (config.machine !== "xyz" || config.operation !== "mill") {
    content.append(el("p", "曲面精加工使用 C 型三軸機與垂直球刀。"));
    const b = el("button", "切換至三軸銑削");
    b.onclick = () => {
      activateContext({
        ...config,
        machine: "xyz",
        operation: "mill",
        post: surfaceDraft.post,
      });
      render();
    };
    content.append(b);
    return;
  }
  const job = surfaceDraft;
  job.post = config.post;
  const tools = el("div", undefined, "row actions"),
    load = el("button", "匯入 STL"),
    file = el("input"),
    unit = el("select"),
    calc = el("button", "計算曲面刀路", "primary"),
    save = el("button", "儲存曲面專案"),
    nc = el("button", "回讀並匯出 NC"),
    demo = el("button", "載入拱面範例");
  file.type = "file";
  file.accept = ".stl";
  file.hidden = true;
  unit.setAttribute("aria-label", "STL 長度單位");
  choices(unit, { mm: "STL 單位 · mm", inch: "STL 單位 · inch" }, "mm");
  const orient = el("button", "用此曲面產生五軸刀路");
  orient.onclick = () => {
    if (form.reportValidity()) orientCurrentSurface();
  };
  tools.append(load, file, unit, calc, orient, save, nc, demo);
  content.append(tools);
  const board = el("div", undefined, "cam-view"),
    track = el("div", undefined, "row track"),
    slider = el("input"),
    readout = el("output"),
    stats = el("div", undefined, "cam-stats");
  slider.type = "range";
  slider.min = 0;
  slider.step = 1;
  slider.setAttribute("aria-label", "曲面刀位");
  track.append(el("span", "刀位"), slider, readout);
  content.append(board, track, stats);
  const check = el("button", "計算剩料與過切"),
    auditBox = el("div"),
    auditStats = el("div", undefined, "cam-stats"),
    map = el("canvas"),
    legend = el("p");
  map.setAttribute("aria-label", "目標曲面剩料俯視圖");
  map.style.cssText =
    "display:block;width:100%;max-height:230px;object-fit:contain;image-rendering:pixelated;background:#243231";
  auditBox.append(auditStats, map, legend);
  auditBox.hidden = true;
  content.append(check, auditBox);
  const name = el(
    "p",
    surfaceLabel +
      " · " +
      job.triangles_mm.length +
      " 個三角面 · " +
      posts[config.post],
  );
  content.append(name);
  const params = el("details"),
    summary = el("summary", "球刀與平行精加工參數"),
    form = el("form"),
    inputs = el("div", undefined, "grid");
  params.append(summary, form);
  form.append(inputs);
  content.append(params);
  const doc = el(
    "p",
    "平行刀路之間先退到淨空 Z，再移到下一道起點。綠線為切削、橘線為進退刀與連接。",
  );
  content.append(doc);
  let report = null,
    revision = 0,
    loadId = 0;
  const active = computeToken;
  function invalidate() {
    revision++;
    report = null;
    collisions.replaceChildren();
    check.disabled = true;
    auditBox.hidden = true;
    liveView?.dispose();
    liveView = null;
    nc.disabled = slider.disabled = true;
    board.replaceChildren(el("p", "參數已變更，請重新計算曲面刀路。"));
    stats.replaceChildren();
    readout.textContent = "";
  }
  const fieldMap = {
    ball_diameter_mm: "球刀直徑 (mm)",
    stepover_mm: "跨距 (mm)",
    step_mm: "刀位間距 (mm)",
    allowance_mm: "曲面留量 (mm)",
    stock_top_mm: "毛坯頂面 Z (mm)",
    clearance_mm: "退刀淨距 (mm)",
    feed_mm_min: "切削進給 (mm/min)",
    entry_feed_mm_min: "入刀進給 (mm/min)",
    spindle_rpm: "主軸轉速 (rpm)",
  };
  for (const [key, text] of Object.entries(fieldMap)) {
    const label = el("label", text),
      input = el("input");
    input.type = "number";
    input.step = key === "spindle_rpm" ? 1 : "any";
    input.required = true;
    input.value = job[key];
    label.append(input);
    inputs.append(label);
    input.oninput = () => {
      job[key] = input.valueAsNumber;
      invalidate();
    };
  }
  const axisLabel = el("label", "平行走刀方向"),
    axis = el("select");
  choices(axis, { X: "沿 X", Y: "沿 Y" }, job.scan_axis || "X");
  axisLabel.append(axis);
  inputs.append(axisLabel);
  axis.onchange = () => {
    job.scan_axis = axis.value;
    invalidate();
  };
  for (const [key, text] of [
    ["stepdown_mm", "每層最大降深 (mm，空白為單層)"],
    ["stock_bottom_mm", "毛坯底面 Z (mm，空白依模型)"],
    ["audit_pitch_mm", "剩料取樣間距 (mm，空白為自動)"],
  ]) {
    const l = el("label", text),
      c = el("input");
    c.type = "number";
    c.step = "any";
    c.value = job[key] ?? "";
    l.append(c);
    inputs.append(l);
    c.oninput = () => {
      if (c.value === "") delete job[key];
      else job[key] = c.valueAsNumber;
      invalidate();
    };
  }
  const fixtureDetails = el("details"),
    fixtureTitle = el("summary", "刀桿、刀柄與矩形夾具"),
    assemblyForm = el("div", undefined, "grid"),
    fixtureList = el("div"),
    addFixture = el("button", "新增矩形夾具"),
    toggle = el("button");
  fixtureDetails.append(
    fixtureTitle,settingGuide("holder"),
    toggle,
    assemblyForm,
    fixtureList,
    addFixture,
  );
  content.append(fixtureDetails);
  function assembly() {
    assemblyForm.replaceChildren();
    toggle.textContent = job.tool_assembly
      ? "移除刀具組件設定"
      : "設定刀具組件";
    toggle.disabled = !!job.fixtures?.length;
    if (!job.tool_assembly) return;
    for (const [k, text] of [
      ["stickout_mm", "刀尖至刀柄底 (mm)"],
      ["holder_diameter_mm", "刀柄直徑 (mm)"],
      ["holder_length_mm", "刀柄長度 (mm)"],
      ["holder_chamfer_mm","刀柄前端導角軸向長度 mm"],
      ["holder_chamfer_angle_deg","導角與刀軸夾角 °"],
    ]) {
      const l = el("label", text),
        c = el("input");
      c.type = "number";
      c.step = "any";
      c.value = job.tool_assembly[k] ?? (k==="holder_chamfer_angle_deg"?45:0);
      l.append(c);
      assemblyForm.append(l);
      c.oninput = () => {
        job.tool_assembly[k] = c.valueAsNumber;
        invalidate();
      };
    }
    const step=holderStepEditor(assemblyForm,job.tool_assembly,()=>{step.apply(job.tool_assembly);invalidate();});
  }
  function ensureAssembly() {
    job.tool_assembly ??= {
      stickout_mm: Math.max(18, job.ball_diameter_mm),
      holder_diameter_mm: job.ball_diameter_mm * 2,
      holder_length_mm: 18,
    };
  }
  toggle.onclick = () => {
    if (job.tool_assembly) delete job.tool_assembly;
    else ensureAssembly();
    assembly();
    invalidate();
  };
  function fixtures() {
    fixtureList.replaceChildren();
    (job.fixtures || []).forEach((f, i) => {
      const grid = el("div", undefined, "grid"),
        name = el("label", "夾具名稱"),
        id = el("input");
      id.value = f.id;
      name.append(id);
      grid.append(name);
      id.oninput = () => {
        f.id = id.value;
        invalidate();
      };
      for (const [key, prefix] of [
        ["min_mm", "最小"],
        ["max_mm", "最大"],
      ])
        for (let k = 0; k < 3; k++) {
          const l = el("label", prefix + "XYZ"[k] + " (mm)"),
            v = el("input");
          v.type = "number";
          v.step = "any";
          v.value = f[key][k];
          l.append(v);
          grid.append(l);
          v.oninput = () => {
            f[key][k] = v.valueAsNumber;
            invalidate();
          };
        }
      const remove = el("button", "刪除夾具 " + (i + 1));
      remove.onclick = () => {
        job.fixtures.splice(i, 1);
        fixtures();
        assembly();
        invalidate();
      };
      fixtureList.append(grid, remove);
    });
  }
  addFixture.onclick = () => {
    ensureAssembly();
    job.fixtures ??= [];
    let i = 1;
    while (job.fixtures.some((f) => f.id === "J" + i)) i++;
    const minX = job.triangles_mm.reduce(
      (v, f) => Math.min(v, ...f.map((p) => p[0])),
      Infinity,
    );
    job.fixtures.push({
      id: "J" + i,
      min_mm: [minX - 15, 0, job.stock_top_mm - 5],
      max_mm: [minX - 10, 10, job.stock_top_mm + 2],
    });
    fixtures();
    assembly();
    invalidate();
  };
  assembly();
  fixtures();
  const collisions = el("div");
  content.insertBefore(collisions, params);
  form.onsubmit = (e) => e.preventDefault();
  function seek() {
    const index = Number(slider.value);
    liveView?.seek(index);
    const p = report.moves[index];
    readout.textContent =
      index +
      1 +
      " / " +
      report.moves.length +
      " · Z " +
      p.xyz[2].toFixed(3) +
      " mm";
  }
  slider.oninput = seek;
  load.onclick = () => file.click();
  file.onchange = async () => {
    const selected = file.files[0];
    if (!selected) return;
    const token = ++loadId,
      units = unit.value;
    try {
      if (selected.size > 20_000_000) throw Error("STL 檔案上限為 20 MB。");
      const triangles = readStl(await selected.arrayBuffer(), units);
      if (active !== computeToken || token !== loadId) return;
      job.triangles_mm = triangles;
      delete job.stock_bottom_mm;
      job.stock_top_mm = triangles.reduce(
        (z, f) => Math.max(z, ...f.map((p) => p[2])),
        -Infinity,
      );
      surfaceLabel = selected.name;
      render();
    } catch (e) {
      if (active === computeToken && token === loadId) note(e.message, true);
    } finally {
      file.value = "";
    }
  };
  calc.onclick = async () => {
    if (!form.reportValidity()) return;
    invalidate();
    const token = revision;
    board.replaceChildren(el("p", "正在計算球刀與三角面的接觸…"));
    calc.disabled = true;
    try {
      const result = await nativeCall("surface", job);
      if (active !== computeToken || token !== revision) return;
      report = result;
      liveView = CAM_VIEW.surfaceView(board, job, report);
      slider.max = result.moves.length - 1;
      slider.value = Math.min(2, result.moves.length - 1);
      slider.disabled = nc.disabled = false;
      seek();
      for (const [label, value] of [
        [
          "平行刀路",
          result.stroke_count + " 道 · " + result.layer_count + " 層",
        ],
        ["刀位數", String(result.moves.length)],
        ["最大段內抬刀修正", result.max_segment_lift_mm.toFixed(4) + " mm"],
      ]) {
        const card = el("div", undefined, "tile");
        card.append(el("small", label), el("strong", value));
        stats.append(card);
      }
      check.disabled = false;
      if (result.fixture_hits.length) {
        nc.disabled = true;
        collisions.append(
          el("p", "偵測到夾具干涉。點選項目可查看該移動段的終點。", "error"),
        );
        for (const h of result.fixture_hits) {
          const btn = el(
            "button",
            h.fixture +
              " · " +
              { ball: "球頭", shank: "刀桿", holder: "刀柄" }[h.component] +
              " · 段 " +
              (h.move_index + 1),
          );
          btn.onclick = () => {
            slider.value = h.move_index;
            seek();
          };
          collisions.append(btn);
        }
        note("夾具干涉，請修改裝夾後重算。", true);
      } else note("已完成曲面刀路與段內球刀包絡檢查。");
    } catch (e) {
      if (active === computeToken && token === revision) {
        board.replaceChildren(el("p", "無法產生曲面刀路。"));
        note(e.message, true);
      }
    } finally {
      calc.disabled = false;
    }
  };
  check.onclick = async () => {
    const token = revision;
    check.disabled = true;
    try {
      const result = await nativeCall("simulate", job);
      if (active !== computeToken || token !== revision) return;
      const [nx, ny] = result.dimensions;
      map.width = nx;
      map.height = ny;
      const ctx = map.getContext("2d"),
        image = ctx.createImageData(nx, ny);
      for (let j = 0; j < ny; j++)
        for (let i = 0; i < nx; i++) {
          const idx = j * nx + i,
            z = result.target_z_mm[idx],
            res = result.stock_z_mm[idx] - z;
          const v = Math.min(
            1,
            Math.max(0, res / Math.max(0.001, result.max_remaining_mm)),
          );
          const color =
            z === null
              ? [35, 49, 49]
              : res < -0.000001
                ? [210, 74, 62]
                : [
                    Math.round(56 + 175 * v),
                    Math.round(119 + 72 * v),
                    Math.round(116 - 33 * v),
                  ];
          image.data.set([...color, 255], ((ny - 1 - j) * nx + i) * 4);
        }
      ctx.putImageData(image, 0, 0);
      auditStats.replaceChildren();
      for (const [label, value] of [
        ["模擬移除量", result.removed_mm3.toFixed(3) + " mm³"],
        ["取樣最大過切", result.max_gouge_mm.toFixed(4) + " mm"],
        ["取樣最大剩料", result.max_remaining_mm.toFixed(4) + " mm"],
      ]) {
        const card = el("div", undefined, "tile");
        card.append(el("small", label), el("strong", value));
        auditStats.append(card);
      }
      legend.textContent =
        "俯視剩料圖 · 青色接近目標，黃色剩料較厚，紅色為過切。已比對 " +
        result.compared_cells +
        " 個網格中心。";
      auditBox.hidden = false;
    } catch (e) {
      if (active === computeToken && revision === token) note(e.message, true);
    } finally {
      if (active === computeToken && revision === token) check.disabled = false;
    }
  };
  save.onclick = async () => {
    if (!form.reportValidity()) return;
    const saved = structuredClone(job);
    try {
      if (!report) await nativeCall("surface", saved);
      downloadText(
        "Open-JCAM.surface.json",
        JSON.stringify(saved),
        "application/json",
      );
    } catch (e) {
      note(e.message, true);
    }
  };
  nc.onclick = async () => {
    const token = revision,
      project = structuredClone(job);
    try {
      const code = await nativeCall("post", project);
      const check = await nativeCall("verify", { project, nc: code.nc });
      if (active !== computeToken || token !== revision) return;
      downloadText(
        "Open-JCAM-surface-" + project.post + "." + code.extension,
        code.nc,
        "text/plain",
      );
      note("已回讀 " + check.moves_checked + " 個曲面刀位。");
    } catch (e) {
      if (active === computeToken) note(e.message, true);
    }
  };
  demo.onclick = () => {
    surfaceDraft = structuredClone(CAM_SURFACE);
    surfaceLabel = "拱面範例";
    render();
  };
  calc.click();
}
