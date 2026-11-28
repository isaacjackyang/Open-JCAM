function linkSettings(host, part, op, button, pending) {
  if (
    !CAM_METHODS.methods[op.job.method]?.machining_region ||
    op.indexed_ac_options?.length
  )
    return;
  const details = el("details"),
    cfg = structuredClone(op.links || {}),
    form = el("div");
  details.append(
    el("summary", "下刀、進刀與退刀" + (op.links ? " · 已自訂" : "")),settingGuide("link"),
    form,
  );
  host.append(details);
  const fieldNames = {
    angle_deg: "方向角 °（裝夾 +X 起算）",
    distance_mm: "直線距離 mm",
    radius_mm: "半徑 mm",
    sweep_deg: "圓弧掃角 °",
    feed_mm_min: "進給 mm/min",
    stock_top_mm: "素材頂面 Z mm",
    approach_gap_mm: "起始面高於素材 mm",
    ramp_angle_deg: "斜坡角 °",
    pitch_mm: "螺旋每圈降深 mm",
    chord_mm: "圓弧弦差 mm",
  };
  const setup = part.setups.find((s) => s.id === op.setup);
  let top = part.inspection_stock?.max_mm[2] ?? 0;
  for (const face of part.cad?.faces || [])
    for (const tri of face.triangles_mm)
      for (const q of tri)
        top = Math.max(
          top,
          setup.model_axes[2].reduce(
            (sum, v, i) => sum + v * (q[i] - setup.model_origin_mm[i]),
            0,
          ),
        );
  function build() {
    form.replaceChildren();
    const reads = [];
    function number(grid, obj, key, value, min, max) {
      const l = el("label", fieldNames[key]),
        f = el("input");
      f.type = "number";
      f.step = "any";
      f.min = min;
      f.max = max;
      f.required = true;
      f.value = obj[key] ?? value;
      l.append(f);
      grid.append(l);
      f.oninput = () => {
        obj[key] = f.value === "" ? null : Number(f.value);
        pending();
      };
      reads.push(f);
    }
    function select(grid, obj, key, title, values, defaultValue) {
      const l = el("label", title),
        s = el("select");
      choices(s, values, obj[key] ?? defaultValue);
      s.setAttribute("aria-label", title);
      l.append(s);
      grid.append(l);
      s.onchange = () => {
        obj[key] = s.value;
        pending();
        build();
      };
      return s.value;
    }
    for (const [key, title] of [
      ["plunge", "下刀"],
      ["lead_in", "進刀"],
      ["lead_out", "退刀"],
    ]) {
      const group = el("fieldset"),
        grid = el("div", undefined, "grid");
      group.append(el("legend", title), grid);
      form.append(group);
      const obj = (cfg[key] ??= {});
      const plunge = key === "plunge";
      const mode = select(
        grid,
        obj,
        "mode",
        title + "方式",
        plunge
          ? { vertical: "垂直下刀", ramp: "直線斜坡下刀", helix: "螺旋下刀" }
          : { none: "接在輪廓端點", line: "直線", arc: "切線圓弧" },
        plunge ? "vertical" : "none",
      );
      if (mode === "none") continue;
      number(
        grid,
        obj,
        "feed_mm_min",
        key === "lead_out" ? op.job.feed_mm_min : op.job.entry_feed_mm_min,
        0.01,
        100000,
      );
      if (plunge) {
        number(grid, obj, "stock_top_mm", top, -10000, 10000);
        number(grid, obj, "approach_gap_mm", 1, 0, 1000);
      }
      if (mode !== "vertical") {
        const direction = select(
          grid,
          obj,
          "direction",
          "方向",
          { tangent: "沿輪廓切線", angle: "指定裝夾 XY 方向角" },
          "tangent",
        );
        if (direction === "angle") number(grid, obj, "angle_deg", 0, -360, 360);
      }
      if (mode === "line") number(grid, obj, "distance_mm", 2, 0.001, 2000);
      if (mode === "ramp") number(grid, obj, "ramp_angle_deg", 5, 0.1, 89);
      if (mode === "arc" || mode === "helix") {
        select(
          grid,
          obj,
          "rotation",
          "旋向（從 +Z 看）",
          { ccw: "逆時針", cw: "順時針" },
          "ccw",
        );
        number(grid, obj, "radius_mm", 2, 0.001, 1000);
        if (mode === "arc") number(grid, obj, "sweep_deg", 90, 0.1, 360);
        else number(grid, obj, "pitch_mm", 1, 0.001, 1000);
      }
    }
    number(form, cfg, "chord_mm", 0.01, 0.00001, 0.5);
    form.append(
      el(
        "p",
        "下刀先到進刀段起點，再進入切削輪廓。退刀段在該道深度離開，最後沿 Z 抬到安全高度。",
      ),
    );
    button(form, "套用進退刀與下刀", async () => {
      if (reads.some((f) => !f.reportValidity()))
        throw Error("請檢查進退刀數值。");
      const draft = structuredClone(part);
      draft.operations[partSelected].links = cfg;
      await nativeCall("plan", draft);
      openPart(draft, partSelected);
    });
    button(form, "取消進退刀修改", () => openPart(part, partSelected));
    if (op.links)
      button(form, "恢復工法原始進退刀", () => {
        const draft = structuredClone(part);
        delete draft.operations[partSelected].links;
        openPart(draft, partSelected);
      });
  }
  build();
}
