function applyPendingStock() {
  try {
    for (const form of document.querySelectorAll(".project-stock form")) form.applyStockEdits?.();
    return true;
  } catch (e) { note(e.message,true); return false; }
}

// The voxel engine uses the first programmed setup as the stock frame.
function millStockSetup(part) {
  return part.setups.find(s => s.id === part.operations[0]?.setup) ?? part.setups[0];
}
function millStockBox(part) {
  const saved = part.inspection_stock, imported = part.milling_stock?.bounds_mm;
  if (imported) return {min_mm:imported[0],max_mm:imported[1],pitch_mm:saved?.pitch_mm ?? 0.25};
  if (saved?.min_mm && saved.max_mm) return {...saved,pitch_mm:saved.pitch_mm ?? 0.25};
  const setup = millStockSetup(part);
  if (part.cad && setup) {
    const lo = [Infinity,Infinity,Infinity], hi = lo.map(()=>-Infinity);
    for (const face of part.cad.faces) for (const tri of face.triangles_mm) for (const point of tri) {
      const v = modelToSetup(setup,point);
      for(let i=0;i<3;i++) {lo[i]=Math.min(lo[i],v[i]);hi[i]=Math.max(hi[i],v[i]);}
    }
    if (hi.every((v,i)=>v>lo[i])) {
      const pitch = Math.max(0.001,Math.max(...hi.map((v,i)=>v-lo[i]))/100);
      return {min_mm:lo,max_mm:hi,pitch_mm:saved?.pitch_mm ?? Number(pitch.toPrecision(6))};
    }
  }
  return {...defaultBoxStock(),...saved};
}

// Both replay modes consume the same box in setup coordinates.
function boxStockForm(host, part, invalidate, refreshView) {
  const section = el("details",undefined,"project-stock"), summary = el("summary");
  const form = el("form"), grid = el("div", undefined, "grid");
  const status = el("output"), apply = el("button", "套用虛擬毛坯");
  apply.type = "submit";
  form.append(el("p", "位置以裝夾座標表示，方料由頂面沿負 Z 延伸。"), grid, apply, status);
  section.append(summary,settingGuide("stock"), form);
  host.append(section);
  let edited = false;
  function number(label, min, max) {
    const field = el("input"), container = el("label", label);
    field.type = "number";
    field.required = true;
    field.step = "any";
    field.min = min;
    field.max = max;
    container.append(field);
    grid.append(container);
    return field;
  }
  const sizes = ["長 X", "寬 Y", "高 Z"].map(s => number("毛坯" + s + " mm", 0, 20000));
  const anchor = ["最小 X", "最小 Y", "頂面 Z"].map(s => number("毛坯" + s + " mm", -10000, 10000));
  const pitch = number("快速模擬格距 mm", 0.001, 100);
  function showBounds([lo, hi], spacing) {
    if (edited) return;
    sizes.forEach((field, i) => { field.value = Number((hi[i] - lo[i]).toPrecision(15)); });
    [lo[0], lo[1], hi[2]].forEach((v, i) => { anchor[i].value = v; });
    pitch.value = spacing;
    summary.textContent = part.inspection_stock?.min_mm ? "模擬毛坯 · 自訂方料" : "模擬毛坯 · 自動推估";
  }
  const box = millStockBox(part), saved = part.inspection_stock ?? {};
  section.open = !part.cad && !!saved.min_mm;
  showBounds([box.min_mm,box.max_mm],box.pitch_mm);
  if (part.milling_stock) {
    summary.textContent="承接三維剩料";
    form.replaceChildren(el("p","使用已匯入的三維剩料。要改用方料，請先在模擬頁移除剩料。"));
    return {section,showBounds() {},open() {section.open=true;},applyEdits() {}};
  }
  function commit() {
    if (!form.checkValidity()) {
      section.open = true;
      form.reportValidity();
      throw Error("請填寫有效的毛坯尺寸、位置與格距。");
    }
    const [length, width, height] = sizes.map(f => f.valueAsNumber);
    const [x, y, top] = anchor.map(f => f.valueAsNumber);
    const lo = [x, y, top - height], hi = [x + length, y + width, top];
    if (hi.some((v, i) => v <= lo[i]) || lo.some(v => v < -10000) || hi.some(v => v > 10000))
      throw Error("毛坯長寬高須大於零，兩端座標須在 ±10000 mm 內。");
    part.inspection_stock = {min_mm: lo, max_mm: hi, pitch_mm: pitch.valueAsNumber};
    edited = false;
    invalidate();
    showBounds([lo, hi], pitch.valueAsNumber);
    const cells = [length,width,height].reduce((n,v)=>n*Math.ceil(v/pitch.valueAsNumber),1);
    status.textContent = cells > 1500000 ? "三維毛坯超過 150 萬格，請加大格距。" : "已套用方料。";
  }
  form.oninput = () => {
    edited = true;
    status.textContent = "模擬或儲存時會套用此尺寸。";
  };
  form.onchange = () => {
    if (edited && form.checkValidity()) {
      try { commit(); } catch (e) { status.textContent=e.message; }
    }
  };
  form.onsubmit = event => {
    event.preventDefault();
    try {
      if(edited || !part.inspection_stock?.min_mm)commit();
      refreshView();
    } catch (e) { status.textContent = e.message; }
  };
  form.applyStockEdits = () => { if (edited) commit(); };
  return {section, showBounds, open() { section.open = true; sizes[0].focus(); }, applyEdits:form.applyStockEdits};
}

// A project may reuse the same method in several operations and with different
// tools. Pass IDs remain available to the probe, independently of face color.
function methodPalette(operations) {
  const methods = new Map(), indices = new Map(), colors = [];
  const legend = el("div", undefined, "method-legend");
  legend.setAttribute("aria-label", "工法顏色");
  for (const op of operations) {
    const method = op.job?.method;
    // Outside G-code has no CAM strategy metadata. Keep its operation groups.
    const key = !method || method === "nc_program" ? op.id : method;
    if (!methods.has(key)) {
      methods.set(key, colors.length);
      const rgb = CAM_VIEW.cutColor(colors.length);
      colors.push(rgb);
      const entry = el("span"), swatch = el("i", undefined, "twin-swatch");
      swatch.style.background = "rgb(" + rgb.join(",") + ")";
      entry.append(swatch, el("span", treeMethodSpec(key)?.label ?? key));
      legend.append(entry);
    }
    indices.set(op.id, methods.get(key));
  }
  const index = id => indices.get(id) ?? 0;
  return {legend, colors, index, color: id => colors[index(id)]};
}

// The engine sends only cells whose material height changed at a trace step.
function inspectStock(host, data, editStock, part) {
  const {
    nx,
    ny,
    cell_mm: [dx, dy],
    bounds_mm: [lo, hi],
    frames,
    passes,
  } = data;
  const heights = new Float64Array(nx * ny).fill(hi[2]),
    owners = new Int32Array(nx * ny).fill(-1);
  const backups = new Array(frames.length);
  let frame = 0,
    selected = -1,
    worst = -1,
    position = 0,
    mesh = null,
    disposed = false;
  host.replaceChildren(el("h2", "逐刀去料與清角檢查"));
  const source = {
    explicit: "指定方料",
    cad_bounds: "STEP 包圍盒推估方料",
    operation_grid: "工序網格方料",
    inferred: "刀路包圍盒推估方料",
  };
  host.append(
    el(
      "p",
      source[data.bounds_source] +
        " · " +
        data.setup +
        " · 取樣格 " +
        dx.toFixed(3) +
        " × " +
        dy.toFixed(3) +
        " mm",
    ),
  );
  const controls = el("div", undefined, "row actions"),
    mode = el("select"),
    view = el("select"),
    tol = el("input");
  const label = (bar, name, c) => {
    const l = el("label", name);
    l.append(c);
    bar.append(l);
  };
  choices(
    mode,
    {
      pass: "按工法上色",
      tool: "按實際刀具上色",
      deviation: "清角與過切",
    },
    "pass",
  );
  label(controls, "材料著色", mode);
  choices(view, { top: "俯視檢查", solid: "旋轉三維表面" }, "top");
  label(controls, "材料視角", view);
  tol.type = "number";
  tol.min = 0;
  tol.step = 0.01;
  tol.value = 0.05;
  label(controls, "殘料公差 mm", tol);
  host.append(controls);
  const canvas = el("canvas"),
    solid = el("div", undefined, "cam-view");
  solid.hidden = true;
  canvas.width = nx;
  canvas.height = ny;
  canvas.style.cssText =
    "width:min(100%,760px);height:auto;max-height:460px;object-fit:contain;image-rendering:pixelated;cursor:crosshair";
  canvas.style.maxHeight = "none";
  canvas.style.width = "min(100%,760px," + (440 * nx) / ny + "px)";
  canvas.setAttribute("aria-label", "逐刀切削剩料圖");
  host.append(canvas, solid);
  const ctx = canvas.getContext("2d"),
    image = ctx.createImageData(nx, ny),
    rgba = new Uint8Array(nx * ny * 4);
  const bar = el("div", undefined, "row actions"),
    playbackHost = el("section"),
    info = el("output"),
    legend = el("p"),
    stats = el("p"),
    probe = el("output");
  host.insertBefore(playbackHost, canvas);
  host.append(bar, info, legend, stats, probe);
  const playback = passPlayback(playbackHost, data, frames.map(f => f[0]), n => {
    position = n;
    draw();
  });
  function action(parent, title, fn) {
    const b = el("button", title);
    b.onclick = fn;
    parent.append(b);
    return b;
  }
  action(bar, "定位最大殘料", () => {
    if (worst >= 0) {
      selected = worst;
      view.value = "top";
      switchView();
    }
  });
  function apply(n) {
    while (frame < frames.length && frames[frame][0] <= n) {
      const delta = frames[frame][2];
      if (!backups[frame]) {
        const h = new Float64Array(delta.length / 2),
          p = new Int32Array(delta.length / 2);
        for (let i = 0; i < delta.length; i += 2) {
          h[i / 2] = heights[delta[i]];
          p[i / 2] = owners[delta[i]];
        }
        backups[frame] = [h, p];
      }
      for (let i = 0; i < delta.length; i += 2) {
        heights[delta[i]] = delta[i + 1];
        owners[delta[i]] = frames[frame][1];
      }
      frame++;
    }
    while (frame > 0 && frames[frame - 1][0] > n) {
      frame--;
      const delta = frames[frame][2],
        [h, p] = backups[frame];
      for (let i = 0; i < delta.length; i += 2) {
        heights[delta[i]] = h[i / 2];
        owners[delta[i]] = p[i / 2];
      }
    }
  }
  const tools = [...new Set(passes.map((p) => p.tool))];
  function hue(k) {
    const h = ((k * 137.507764 + 24) % 360) / 60,
      v = 0.91,
      c = 0.62,
      x = c * (1 - Math.abs((h % 2) - 1)),
      m = v - c;
    return [
      [c, x, 0],
      [x, c, 0],
      [0, c, x],
      [0, x, c],
      [x, 0, c],
      [c, 0, x],
    ][Math.floor(h)].map((a) => Math.round(255 * (a + m)));
  }
  const methods = methodPalette(part.operations),
    palette = passes.map(p => methods.color(p.operation)),
    toolColors = passes.map((p) => hue(tools.indexOf(p.tool)));
  controls.after(methods.legend);
  function name(i) {
    const p = passes[i];
    return p
      ? p.operation + " · " + p.tool + " · 第 " + (p.path + 1) + " 刀"
      : "素材／定位";
  }
  const dtext = (v) => (v >= 0 ? "+" : "") + v.toFixed(3);
  function draw() {
    methods.legend.hidden = mode.value !== "pass";
    const n = position;
    apply(n);
    const epsilon = Number(tol.value);
    let extra = 0,
      gouge = 0,
      maxExtra = 0,
      maxGouge = 0,
      compared = 0;
    worst = -1;
    for (let j = 0; j < ny; j++)
      for (let i = 0; i < nx; i++) {
        const k = j * nx + i,
          nom = data.target_z_mm[k],
          z = heights[k],
          d = z - nom;
        let rgb = [167, 179, 176];
        if (nom !== null) {
          compared++;
          if (d > epsilon) extra++;
          if (d < -epsilon) gouge++;
          if (d > maxExtra) {
            maxExtra = d;
            worst = k;
          }
          maxGouge = Math.max(maxGouge, -d);
        }
        if (mode.value === "deviation")
          rgb =
            nom === null
              ? [86, 96, 100]
              : d > epsilon
                ? [236, 142, 54]
                : d < -epsilon
                  ? [90, 155, 238]
                  : [104, 174, 132];
        else if (owners[k] >= 0) {
          const owner = owners[k];
          rgb = mode.value === "tool" ? toolColors[owner] : palette[owner];
        }
        const dst = 4 * ((ny - 1 - j) * nx + i);
        for (let c = 0; c < 3; c++) {
          rgba[4 * k + c] = rgb[c];
          image.data[dst + c] = rgb[c];
        }
        image.data[dst + 3] = 255;
      }
    ctx.putImageData(image, 0, 0);
    if (mesh) mesh.update(heights, rgba);
    info.textContent =
      "刀位 " +
      Number(n.toFixed(2)) +
      " / " +
      data.last_step +
      " · 最近去料：" +
      (frame ? name(frames[frame - 1][1]) : "尚未切削");
    legend.textContent =
      mode.value === "deviation"
        ? "橘色：殘料超差　藍色：過切　綠色：公差內　灰色：無目標面"
        : "灰色：原始素材。切削面保留最後實際去料的" +
          (mode.value === "tool" ? "刀具" : "工法") +
          "顏色。";
    stats.textContent = compared
      ? "目標 " +
        (data.target_source === "step" ? "STEP 上表面" : "工序高度格") +
        " · 最大殘料 " +
        maxExtra.toFixed(3) +
        " mm · 最大過切 " +
        maxGouge.toFixed(3) +
        " mm · 殘料超差面積 " +
        (extra * dx * dy).toFixed(2) +
        " mm² · 過切面積 " +
        (gouge * dx * dy).toFixed(2) +
        " mm²"
      : "此工件尚無可比較的目標上表面，可用 STEP 或高度格檢查清角。";
    if (selected >= 0) {
      const i = selected % nx,
        j = Math.floor(selected / nx),
        nom = data.target_z_mm[selected];
      ctx.strokeStyle = "#161c19";
      ctx.lineWidth = 1;
      ctx.strokeRect(i - 1, ny - 2 - j, 3, 3);
      probe.textContent =
        "X " +
        (lo[0] + (i + 0.5) * dx).toFixed(3) +
        " · Y " +
        (lo[1] + (j + 0.5) * dy).toFixed(3) +
        " · 目前 Z " +
        heights[selected].toFixed(3) +
        (nom === null
          ? " · 無目標面"
          : " · 目標 Z " +
            nom.toFixed(3) +
            " · 差值 " +
            dtext(heights[selected] - nom)) +
        " mm · " +
        name(owners[selected]);
    }
  }
  canvas.onclick = (e) => {
    const b = canvas.getBoundingClientRect(),
      i = Math.min(nx - 1, Math.floor(((e.clientX - b.left) * nx) / b.width)),
      j =
        ny -
        1 -
        Math.min(ny - 1, Math.floor(((e.clientY - b.top) * ny) / b.height));
    selected = j * nx + i;
    draw();
  };
  function switchView() {
    if (mesh) {
      mesh.dispose();
      mesh = null;
    }
    solid.hidden = view.value !== "solid";
    canvas.hidden = !solid.hidden;
    if (!solid.hidden) {
      try {
        mesh = CAM_VIEW.inspectionMesh(solid, data);
      } catch {
        view.value = "top";
        solid.hidden = true;
        canvas.hidden = false;
        note("此環境使用俯視材料檢查。");
      }
    }
    draw();
  }
  view.onchange = switchView;
  mode.onchange = draw;
  tol.oninput = () => {
    if (tol.value !== "" && tol.validity.valid) draw();
  };
  if (data.positioning_contact_steps.length)
    action(
      host,
      "檢查定位段去料（" + data.positioning_contact_steps.length + " 段）",
      () => {
        playback.jump(
          data.positioning_contact_steps.find((s) => s > position) ??
            data.positioning_contact_steps[0],
        );
      },
    );
  action(host, "調整毛坯尺寸與格距", editStock);
  draw();
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      playback.dispose();
      mesh?.dispose();
    },
  };
}
