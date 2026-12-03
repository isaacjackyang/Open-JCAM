function acPostPanel(host, project, isCurrent) {
  const section = el("details"),
    body = el("div");
  section.append(el("summary", "五軸 NC 與回讀"),settingGuide("post"), body);
  host.append(section);
  if (config.post !== "linuxcnc") {
    body.append(
      el("p", "此虛擬 A/C 後處理支援 LinuxCNC。可在上方「後處理方言」選取。"),
    );
    return () => {};
  }
  const settings = el("div", undefined, "grid");
  const generate = el("button", "產生 LinuxCNC 草稿", "primary"),
    save = el("button", "下載已回讀 NC"),
    verify = el("button", "回讀 NC 文字"),
    simulate = el("button", "從 NC 模擬剩料"),
    load = el("button", "載入 NC 文字"),
    file = el("input"),
    nc = el("textarea"),
    label = el("label", "LinuxCNC 程式（可編輯）"),
    status = el("p"),
    contact = el("div", undefined, "row actions"),
    bar = el("div", undefined, "row actions");
  const map = el("canvas"),
    plane = el("input"),
    depth = el("output");
  file.type = "file";
  file.accept = ".ngc,.nc,text/plain";
  file.hidden = true;
  map.hidden = plane.hidden = depth.hidden = true;
  map.style.cssText =
    "width:100%;max-height:220px;object-fit:contain;image-rendering:pixelated;background:#263432";
  map.setAttribute("aria-label", "五軸 NC 剩料剖面");
  plane.type = "range";
  plane.min = 0;
  plane.setAttribute("aria-label", "NC 毛坯 Z 剖面");
  plane.style.width = "100%";
  nc.rows = 9;
  nc.spellcheck = false;
  nc.style.cssText = "width:100%;font:13px monospace;white-space:pre";
  label.append(nc);
  bar.append(generate, load, file, verify, save, simulate);
  body.append(
    el(
      "p",
      "虛擬雙轉台使用 G93 逆時間進給與逐段精停。首個 G0 假設已在指定起始姿態。",
    ),
    settings,
    bar,
    label,
    status,
    contact,
    map,
    plane,
    depth,
  );
  let revision = 0,
    enabled = false,
    checked = false;
  function controls() {
    generate.disabled = load.disabled = !enabled;
    save.disabled = !enabled || !checked;
    simulate.disabled = !enabled || !nc.value || !project.stock;
    verify.disabled = !enabled || !nc.value;
  }
  function stale(clearText) {
    revision++;
    checked = false;
    if (clearText) nc.value = "";
    contact.replaceChildren();
    map.hidden = plane.hidden = depth.hidden = true;
    status.textContent = "";
    controls();
  }
  for (const [k, name, min, max, value] of [
    ["linear_mm_min", "線性軸上限 (mm/min)", 1, 100000, 3000],
    ["rotary_deg_min", "旋轉軸上限 (°/min)", 1, 100000, 900],
    ["link_mm_min", "定位進給 (mm/min)", 1, 100000, 1200],
    ["min_block_s", "最短段時間 (s)", 0.001, 10, 0.02],
    ["interpolation_mm", "段內偏差上限 (mm)", 0.00001, 0.00045, 0.00045],
  ]) {
    const l = el("label", name),
      input = el("input");
    input.type = "number";
    input.required = true;
    input.setAttribute("form", "ac-orientation-form");
    input.step = "any";
    input.min = min;
    input.max = max;
    input.value = project.ac_post?.[k] ?? value;
    l.append(input);
    settings.append(l);
    input.oninput = () => {
      project.ac_post ??= {};
      project.ac_post[k] = input.valueAsNumber;
      stale(true);
    };
  }
  // Optional per-axis limits. A blank field falls back to the shared
  // linear or rotary limit; a blank acceleration means no acceleration model.
  for (const [group, k, name, min] of [
    ["axis_velocity", "X", "X 軸速限 (mm/min)", 1],
    ["axis_velocity", "Y", "Y 軸速限 (mm/min)", 1],
    ["axis_velocity", "Z", "Z 軸速限 (mm/min)", 1],
    ["axis_velocity", "A", "A 軸速限 (°/min)", 1],
    ["axis_velocity", "C", "C 軸速限 (°/min)", 1],
    ["axis_acceleration", "X", "X 軸加速度 (mm/s²)", 0.01],
    ["axis_acceleration", "Y", "Y 軸加速度 (mm/s²)", 0.01],
    ["axis_acceleration", "Z", "Z 軸加速度 (mm/s²)", 0.01],
    ["axis_acceleration", "A", "A 軸加速度 (°/s²)", 0.01],
    ["axis_acceleration", "C", "C 軸加速度 (°/s²)", 0.01],
  ]) {
    const l = el("label", name),
      input = el("input");
    input.type = "number";
    input.setAttribute("form", "ac-orientation-form");
    input.step = "any";
    input.min = min;
    input.max = 100000;
    input.placeholder = "未設定";
    input.value = project.ac_post?.[group]?.[k] ?? "";
    l.append(input);
    settings.append(l);
    input.oninput = () => {
      project.ac_post ??= {};
      const values = { ...(project.ac_post[group] ?? {}) };
      if (input.value === "" || !Number.isFinite(input.valueAsNumber)) delete values[k];
      else values[k] = input.valueAsNumber;
      if (Object.keys(values).length) project.ac_post[group] = values;
      else delete project.ac_post[group];
      stale(true);
    };
  }
  {
    const cone = el("label", "奇異區圓錐角 (°)"),
      coneInput = el("input"),
      policy = el("label", "奇異區切削"),
      pick = el("select");
    coneInput.type = "number";
    coneInput.required = true;
    coneInput.setAttribute("form", "ac-orientation-form");
    coneInput.step = "any";
    coneInput.min = 0;
    coneInput.max = 30;
    coneInput.value = project.ac_post?.singularity_cone_deg ?? 2;
    for (const [value, text] of [
      ["axis_limited", "依 C 軸速限降速"],
      ["reject", "拒絕並停止產生"],
    ]) {
      const o = el("option", text);
      o.value = value;
      pick.append(o);
    }
    pick.value = project.ac_post?.singularity_policy ?? "axis_limited";
    cone.append(coneInput);
    policy.append(pick);
    settings.append(cone, policy);
    coneInput.oninput = () => {
      project.ac_post ??= {};
      project.ac_post.singularity_cone_deg = coneInput.valueAsNumber;
      stale(true);
    };
    pick.onchange = () => {
      project.ac_post ??= {};
      project.ac_post.singularity_policy = pick.value;
      stale(true);
    };
  }
  function report(r) {
    const m = r.motion_limits;
    return (
      r.feed_blocks +
      " 個 G93 進給段 · 指令總時間 " +
      r.programmed_seconds.toFixed(3) +
      " s · 段內偏差上界 " +
      r.max_interpolation_bound_mm.toFixed(6) +
      " mm" +
      (m
        ? " · 受軸速／加速度限制 " +
          m.axis_limited_blocks +
          " 段 · 奇異區 " +
          m.singular_blocks +
          " 段（切削 " +
          m.singular_cut_blocks +
          " 段）"
        : "")
    );
  }
  async function perform(command) {
    for (const i of settings.querySelectorAll("input"))
      if (!i.reportValidity()) return;
    stale(false);
    const token = revision,
      text = nc.value;
    try {
      const r = await nativeCall(
        command,
        command === "post" ? project : { project, nc: text },
      );
      if (token !== revision || !isCurrent()) return;
      if (command === "post") {
        nc.value = r.nc;
        status.textContent = report(r.readback);
      }
      if (command === "verify") status.textContent = report(r);
      if (command === "simulate-nc") {
        status.textContent =
          "移除 " +
          r.removed_mm3.toFixed(3) +
          " mm³ · 定位接觸 " +
          r.position_contact_lines.length +
          " 個 NC 段";
        if (r.position_contact_lines.length) {
          const pick = el("select"),
            l = el("label", "定位接觸行"),
            go = el("button", "定位到 NC 行");
          for (const n of r.position_contact_lines) {
            const o = el("option", "第 " + n + " 行");
            o.value = n;
            pick.append(o);
          }
          l.append(pick);
          contact.append(l, go);
          go.onclick = () => {
            const rows = nc.value.split("\n"),
              i = Number(pick.value) - 1,
              start = rows.slice(0, i).reduce((a, v) => a + v.length + 1, 0);
            nc.focus();
            nc.setSelectionRange(start, start + rows[i].length);
            nc.scrollTop = i * (nc.scrollHeight / rows.length);
          };
        }
        const [nx, ny, nz] = r.dimensions,
          cells = new Uint8Array(nx * ny * nz);
        for (const i of r.removed) cells[i] = 1;
        map.width = nx;
        map.height = ny;
        plane.max = nz - 1;
        plane.value = Math.floor(nz / 2);
        map.hidden = plane.hidden = depth.hidden = false;
        plane.oninput = () => {
          const k = Number(plane.value),
            ctx = map.getContext("2d"),
            img = ctx.createImageData(nx, ny);
          for (let j = 0; j < ny; j++)
            for (let i = 0; i < nx; i++)
              img.data.set(
                cells[(k * ny + j) * nx + i]
                  ? [32, 49, 51, 255]
                  : [152, 183, 165, 255],
                ((ny - j - 1) * nx + i) * 4,
              );
          ctx.putImageData(img, 0, 0);
          depth.textContent =
            "Z " +
            (r.origin_mm[2] + (k + 0.5) * r.cell_mm[2]).toFixed(2) +
            " mm · 深色為已移除材料";
        };
        plane.oninput();
      }
      checked = true;
      controls();
      note("已完成五軸 NC 回讀。");
    } catch (e) {
      if (isCurrent() && revision === token) {
        status.textContent = e.message;
        note(e.message, true);
      }
    }
  }
  generate.onclick = () => perform("post");
  verify.onclick = () => perform("verify");
  simulate.onclick = () => perform("simulate-nc");
  load.onclick = () => file.click();
  file.onchange = async () => {
    const f = file.files[0];
    if (!f) return;
    stale(false);
    const token = revision;
    try {
      if (f.size > 5000000) throw Error("NC 文字上限為 5 MB。");
      const text = await f.text();
      if (token !== revision || !isCurrent()) return;
      nc.value = text;
      stale(false);
      await perform("verify");
    } catch (e) {
      if (token === revision && isCurrent()) note(e.message, true);
    } finally {
      file.value = "";
    }
  };
  nc.oninput = () => stale(false);
  save.onclick = () =>
    downloadText("Open-JCAM-virtual-ac.ngc", nc.value, "text/plain");
  controls();
  return (ready) => {
    enabled = ready;
    stale(true);
  };
}
