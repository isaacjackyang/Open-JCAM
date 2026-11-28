const motionDrafts = new Map();
function motionKey() {return scopedKey(profileBinding.get(config),config.machine+"/"+config.operation);}
function motionGeometry(architecture) {
  const p=preferredMachine();
  if(p?.architecture!==architecture)
    return {limits:structuredClone(CAM_MOTION.limits),pivot_mm:[...CAM_MOTION.pivot_mm]};
  return {limits:Object.fromEntries([..."XYZAC"].map((axis,i)=>[axis,[...p.machine.limits[i]]])),
    pivot_mm:[...p.machine.pivot_mm]};
}
function makeMotion() {
  const m = structuredClone(CAM_MOTION);
  m.machine = config.machine;
  m.operation = config.operation;
  Object.assign(m,motionGeometry(config.machine));
  if (config.operation === "mill") for (const p of m.poses) p.axis = [0, 0, 1];
  if (["sim4", "index4"].includes(config.operation))
    m.poses[2].axis = [0, -0.6, 0.8];
  if (["index4", "index5"].includes(config.operation)) {
    m.poses[1].kind = "position";
    m.poses[2].axis = [...m.poses[1].axis];
  }
  return m;
}
function axisView(content) {
  const sampleButton = el("button", "載入五軸同動範例"),
    toolbar = el("div", undefined, "row actions");
  toolbar.append(sampleButton);
  content.append(toolbar);
  sampleButton.onclick = () => {
    const next = {
      ...config,
      machine: "sim_ac",
      operation: "sim5",
      post: "linuxcnc",
    };
    activateContext(next);
    motionDrafts.set(motionKey(),structuredClone(CAM_MOTION));
    render();
  };
  if (config.machine === "xyzc") {
    content.append(
      el(
        "p",
        "X/Y/Z/C 車銑使用主軸與 C 軸的交接模型。此頁支援銑床分度台與同動轉台。",
      ),
    );
    return;
  }
  const id = motionKey();
  if (!motionDrafts.has(id)) motionDrafts.set(id, makeMotion());
  const draft = motionDrafts.get(id),
    run = el("button", "求解軸路徑", "primary"),
    save = el("button", "儲存運動專案");
  toolbar.prepend(run, save);
  const canvas = el("canvas");
  canvas.width = 840;
  canvas.height = 320;
  canvas.className = "axis-canvas";
  canvas.setAttribute("aria-label", "旋轉台、刀位及工件座標系");
  const output = el("div", undefined, "axis-output"),
    slider = el("input");
  slider.type = "range";
  slider.min = 0;
  slider.value = 0;
  slider.setAttribute("aria-label", "軸路徑採樣點");
  slider.style.width = "100%";
  content.append(
    canvas,
    slider,
    output,
    el("p", "虛擬 A 外環／C 內台。讀值以 mm 與度表示，檢查各採樣點的軸行程。"),
  );
  const details = el("details"),
    title = el("summary", "編輯刀尖位置、方向與軸行程");
  details.append(title,settingGuide("rotary"));
  content.append(details);
  const table = el("table"),
    head = el("tr");
  for (const h of ["段型", "X", "Y", "Z", "刀軸 X", "刀軸 Y", "刀軸 Z", ""])
    head.append(el("th", h));
  table.append(head);
  table.className = "poses";
  const scroll = el("div");
  scroll.style.overflowX = "auto";
  scroll.append(table);
  details.append(scroll);
  const token = computeToken;
  let samples = [];
  function stale() {
    samples = [];
    slider.disabled = true;
    output.replaceChildren(el("p", "設定已變更，請重新求解。"));
    canvas.getContext("2d").clearRect(0, 0, canvas.width, canvas.height);
  }
  function rows() {
    while (table.rows.length > 1) table.deleteRow(1);
    draft.poses.forEach((p, index) => {
      const row = el("tr"),
        sel = el("select");
      choices(sel, { position: "定位", cut: "切削" }, p.kind);
      sel.setAttribute("aria-label", "段型 " + (index + 1));
      sel.onchange = () => {
        p.kind = sel.value;
        stale();
      };
      const td = el("td");
      td.append(sel);
      row.append(td);
      for (const k of ["tip_mm", "axis"])
        for (let j = 0; j < 3; j++) {
          const c = el("input");
          c.type = "number";
          c.step = "any";
          c.value = p[k][j];
          c.setAttribute("aria-label", k + " " + "XYZ"[j] + " " + (index + 1));
          c.oninput = () => {
            p[k][j] = c.valueAsNumber;
            stale();
          };
          const cell = el("td");
          cell.append(c);
          row.append(cell);
        }
      const cell = el("td"),
        remove = el("button", "刪除");
      remove.disabled = draft.poses.length === 1;
      remove.onclick = () => {
        draft.poses.splice(index, 1);
        rows();
        stale();
      };
      cell.append(remove);
      row.append(cell);
      table.append(row);
    });
  }
  rows();
  const add = el("button", "新增刀位");
  add.onclick = () => {
    draft.poses.push(structuredClone(draft.poses.at(-1)));
    rows();
    stale();
  };
  details.append(add);
  const text = el("textarea"),
    label = el("label", "旋轉中心、軸行程與球頭毛坯（JSON）");
  text.rows = 5;
  text.value = JSON.stringify(
    { limits: draft.limits, pivot_mm: draft.pivot_mm, stock: draft.stock },
    null,
    1,
  );
  text.style.width = "100%";
  text.oninput = stale;
  label.append(text);
  details.append(label);
  function update() {
    const spec = JSON.parse(text.value);
    draft.limits = spec.limits;
    draft.pivot_mm = spec.pivot_mm;
    if (spec.stock) draft.stock = spec.stock;
    else delete draft.stock;
  }
  function draw() {
    if (!samples.length) return;
    const s = samples[Number(slider.value)],
      ctx = canvas.getContext("2d"),
      [x, y, z, a, c] = s.xyzac;
    const rad = Math.PI / 180,
      sa = Math.sin(a * rad),
      ca = Math.cos(a * rad),
      sc = Math.sin(c * rad),
      cc = Math.cos(c * rad);
    const size =
      Math.max(
        16,
        ...draft.poses.flatMap((p) =>
          p.tip_mm.map((v, k) => Math.abs(v - draft.pivot_mm[k])),
        ),
      ) * 1.25;
    function rot([u, v, w]) {
      const y1 = u * sc + v * cc;
      return [u * cc - v * sc, y1 * ca - w * sa, y1 * sa + w * ca];
    }
    function xy([u, v, w]) {
      return [
        400 + ((u * 0.82 - v * 0.57) * 180) / size,
        175 + ((u * 0.27 + v * 0.38 - w * 0.85) * 180) / size,
      ];
    }
    function line(points, color, width = 2) {
      ctx.beginPath();
      for (const [i, p] of points.entries()) {
        const q = xy(p);
        if (i) ctx.lineTo(...q);
        else ctx.moveTo(...q);
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.stroke();
    }
    ctx.fillStyle = "#1e2b2c";
    ctx.fillRect(0, 0, 840, 320);
    const ring = Array.from({ length: 73 }, (_, i) =>
      rot([
        size * Math.cos((i * Math.PI) / 36),
        size * Math.sin((i * Math.PI) / 36),
        0,
      ]),
    );
    line(ring, "#8baba4", 3);
    for (let i = -3; i <= 3; i++) {
      const v = (i * size) / 4,
        u = Math.sqrt(size * size - v * v);
      line([rot([-u, v, 0]), rot([u, v, 0])], "#455d59", 1);
    }
    const colors = ["#ee976d", "#b7df82", "#7bbbd9"];
    for (let i = 0; i < 3; i++) {
      let q = [0, 0, 0];
      q[i] = size * 0.65;
      line([[0, 0, 0], rot(q)], colors[i], 3);
      ctx.fillStyle = colors[i];
      ctx.font = "14px sans-serif";
      ctx.fillText("XYZ"[i], ...xy(rot(q)));
    }
    const cl = draft.poses.map((p) =>
      rot(p.tip_mm.map((v, k) => v - draft.pivot_mm[k])),
    );
    line(cl, "#9cb8b4", 1.5);
    const tip = [
      x - draft.pivot_mm[0],
      y - draft.pivot_mm[1],
      z - draft.pivot_mm[2],
    ];
    line([tip, [tip[0], tip[1], tip[2] + size * 0.35]], "#eed78b", 7);
    ctx.fillStyle = "#e9f2dc";
    ctx.font = "16px sans-serif";
    uiRedraw.set(canvas,draw);
    ctx.fillText(uiText("工件旋轉中心視圖"), 16, 27);
    output.replaceChildren();
    s.xyzac.forEach((v, i) => {
      const tile = el("div", undefined, "tile");
      tile.append(
        el("small", "XYZAC"[i] + (i < 3 ? " · mm" : " · °")),
        el("strong", v.toFixed(3)),
      );
      output.append(tile);
    });
  }
  const section = el("section"),
    sliceButton = el("button", "計算三維剩料剖面"),
    slice = el("canvas"),
    plane = el("input"),
    measure = el("p"),
    contactNav = el("div", undefined, "row actions");
  plane.type = "range";
  plane.min = 0;
  plane.setAttribute("aria-label", "毛坯 Z 剖面");
  plane.style.width = "100%";
  slice.style.cssText =
    "display:block;width:100%;max-height:230px;object-fit:contain;image-rendering:pixelated;background:#1e2b2c";
  section.append(
    el("h2", "球頭掃掠與材料剖面"),
    sliceButton,
    measure,
    contactNav,
    slice,
    plane,
  );
  content.append(section);
  let solid = null,
    occupancy;
  function clearSolid() {
    solid = null;
    contactNav.replaceChildren();
    slice.hidden = plane.hidden = true;
    measure.textContent =
      "顯示球形切削區的三維材料移除。拖曳剖面可檢查保留或移除的材料。";
  }
  clearSolid();
  function showSlice() {
    const [nx, ny] = solid.dimensions,
      k = Number(plane.value);
    slice.width = nx;
    slice.height = ny;
    const ctx = slice.getContext("2d"),
      img = ctx.createImageData(nx, ny);
    for (let j = 0; j < ny; j++)
      for (let i = 0; i < nx; i++) {
        const empty = occupancy[(k * ny + j) * nx + i];
        img.data.set(
          empty ? [32, 49, 51, 255] : [152, 183, 165, 255],
          ((ny - j - 1) * nx + i) * 4,
        );
      }
    ctx.putImageData(img, 0, 0);
    measure.textContent =
      "移除 " +
      solid.removed_mm3.toFixed(3) +
      " mm³ · Z " +
      (solid.origin_mm[2] + (k + 0.5) * solid.cell_mm[2]).toFixed(2) +
      " mm · 定位段接觸毛坯 " +
      solid.position_contact_poses.length +
      " 處。深色為已移除。";
  }
  plane.oninput = showSlice;
  let revision = 0;
  sliceButton.onclick = async () => {
    const rev = revision;
    try {
      update();
      const r = await nativeCall("volume", draft);
      if (token !== computeToken || rev !== revision) return;
      solid = r;
      contactNav.replaceChildren();
      if (r.position_contact_poses.length && samples.length) {
        const label = el("label", "定位接觸刀位"),
          select = el("select"),
          locate = el("button", "顯示接觸段終點");
        for (const i of r.position_contact_poses) {
          const opt = el("option", "刀位 " + (i + 1));
          opt.value = i;
          select.append(opt);
        }
        locate.onclick = () => {
          const idx = samples.findIndex(
            (s) => s.pose === Number(select.value) && s.t === 1,
          );
          if (idx >= 0) {
            slider.value = idx;
            draw();
            canvas.scrollIntoView({ block: "nearest" });
          }
        };
        label.append(select);
        contactNav.append(label, locate);
      }
      occupancy = new Uint8Array(r.dimensions.reduce((a, b) => a * b));
      for (const i of r.removed) occupancy[i] = 1;
      slice.hidden = plane.hidden = false;
      plane.max = r.dimensions[2] - 1;
      plane.value = Math.floor(r.dimensions[2] * 0.65);
      showSlice();
    } catch (e) {
      clearSolid();
      note(e.message, true);
    }
  };
  details.addEventListener("input", clearSolid);
  details.addEventListener("click", clearSolid);
  const reset = stale;
  details.addEventListener("input", () => revision++);
  details.addEventListener("click", () => revision++);
  run.onclick = async () => {
    const current = ++revision;
    run.disabled = true;
    try {
      update();
      const answer = await nativeCall("solve", draft);
      if (token !== computeToken || current !== revision) return;
      samples = answer.samples;
      slider.max = samples.length - 1;
      slider.value = samples.length - 1;
      slider.disabled = false;
      draw();
      note("已求解 " + samples.length + " 個刀位採樣點。");
    } catch (e) {
      if (token === computeToken) {
        reset();
        note(e.message, true);
      }
    } finally {
      run.disabled = false;
    }
  };
  slider.oninput = draw;
  save.onclick = async () => {
    try {
      update();
      await nativeCall("solve", draft);
      downloadText(
        "Open-JCAM.motion.json",
        JSON.stringify(draft, null, 2),
        "application/json",
      );
    } catch (e) {
      note(e.message, true);
    }
  };
  run.click();
}
