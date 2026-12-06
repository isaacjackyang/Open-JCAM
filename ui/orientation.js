let orientationDraft = structuredClone(CAM_ORIENTATION);
let orientationName = "雙曲率試件";
function openOrientation(project, name) {
  activateContext({
    ...config,
    machine: "sim_ac",
    operation: "sim5",
    post: project.surface.post === "grbl" ? "linuxcnc" : project.surface.post,
  });
  orientationDraft = project;
  orientationName = name;
  page = 9;
  render();
}
function orientCurrentSurface() {
  const job = structuredClone(surfaceDraft);
  const project = {
    surface: job,
    ...motionGeometry("sim_ac"),
  };
  const machine=preferredMachine();
  if(machine?.architecture==="sim_ac") {
    job.post=machine.post;
    project.ac_post={linear_mm_min:machine.machine.linear_rate,rotary_deg_min:machine.machine.rotary_rate};
  }
  const min = [Infinity, Infinity, Infinity],
    max = [-Infinity, -Infinity, -Infinity];
  for (const tri of job.triangles_mm)
    for (const p of tri)
      for (let k = 0; k < 3; k++) {
        min[k] = Math.min(min[k], p[k]);
        max[k] = Math.max(max[k], p[k]);
      }
  min[2] = job.stock_bottom_mm ?? min[2];
  max[2] = job.stock_top_mm;
  const size = max.map((v, k) => v - min[k]);
  if (size.every((v) => v >= 0.001))
    project.stock = {
      origin_mm: min,
      size_mm: size,
      pitch_mm: Math.min(
        100,
        Math.max(0.5, Math.max(...size) / 80, job.ball_diameter_mm / 12),
      ),
      ball_diameter_mm: job.ball_diameter_mm,
    };
  openOrientation(project, surfaceLabel);
}
function orientationPanel(content) {
  if (config.machine !== "sim_ac" || config.operation !== "sim5") {
    const switcher = el("button", "切換至 A/C 五軸同動");
    switcher.onclick = () => openOrientation(orientationDraft, orientationName);
    content.append(switcher);
    return;
  }
  const project = orientationDraft,
    active = computeToken;
  project.surface.post = config.post;
  const form = el("form"),
    grid = el("div", undefined, "grid"),
    bar = el("div", undefined, "row actions");
  const run = el("button", "產生五軸刀路", "primary"),
    save = el("button", "儲存五軸曲面專案"),
    send = el("button", "檢視轉台與三維剩料"),
    demo = el("button", "載入雙曲率試件");
  const details = el("details"),
    machine = el("textarea"),
    label = el("label", "旋轉中心、軸行程與模擬毛坯（JSON）");
  machine.rows = 6;
  machine.style.width = "100%";
  machine.value = JSON.stringify(
    {
      pivot_mm: project.pivot_mm,
      limits: project.limits,
      stock: project.stock,
    },
    null,
    1,
  );
  label.append(machine);
  details.append(el("summary", "轉台與毛坯設定"),settingGuide("setup"), label);
  const cavity=el("button","載入深腔避碰試件");
  cavity.onclick=()=>openOrientation(structuredClone(CAM_CAVITY),"雙壁深腔");
  bar.append(run, send, save, demo,cavity);
  form.append(grid, details);
  const board = el("div", undefined, "cam-view"),
    track = el("div", undefined, "row track"),
    slider = el("input"),
    readout = el("output"),
    metrics = el("p");
  slider.type = "range";
  slider.min = 0;
  slider.step = 1;
  slider.setAttribute("aria-label", "五軸曲面採樣點");
  track.append(el("span", "刀位"), slider, readout);
  content.append(
    el(
      "p",
      orientationName +
        " · A/C 雙轉台 · 球刀 Ø" +
        project.surface.ball_diameter_mm +
        " mm",
    ),
    bar,
    board,
    track,
    metrics,
    form,
    el(
      "p",
      "前傾與側傾從曲面法向量起算；前傾方向可沿走刀軸正向（往返共用同一組方向）或跟隨每一刀的切削方向。",
    ),
  );
  form.id = "ac-orientation-form";
  const ncReady = acPostPanel(content, project, () => active === computeToken);
  let result = null,
    revision = 0;
  function invalidate() {
    result = null;
    ncReady(false);
    revision++;
    send.disabled = slider.disabled = save.disabled = true;
    liveView?.dispose();
    liveView = null;
    board.replaceChildren(el("p", "請依目前參數重新產生五軸刀路。"));
    readout.textContent = metrics.textContent = "";
  }
  for (const [k, text, min, max, fallback] of [
    ["lead_deg", "前傾 (°)", -45, 45, 0],
    ["side_deg", "側傾 (°)", -45, 45, 0],
    ["max_tilt_deg", "對 +Z 最大傾角 (°)", 0, 75, 60],
    ["max_rotary_step_deg", "相鄰採樣點最大轉角 (°)", 0.01, 180, 45],
  ]) {
    const l = el("label", text),
      i = el("input");
    i.type = "number";
    i.step = "any";
    i.min = min;
    i.max = max;
    i.required = true;
    i.value = project[k] ?? fallback;
    i.oninput = () => {
      project[k] = i.valueAsNumber;
      invalidate();
    };
    l.append(i);
    grid.append(l);
  }
  const leadLabel = el("label", "前傾方向"),
    lead = el("select");
  choices(
    lead,
    { scan: "沿走刀軸正向", travel: "跟隨切削方向" },
    project.lead_reference ?? "scan",
  );
  lead.onchange = () => {
    project.lead_reference = lead.value;
    invalidate();
  };
  leadLabel.append(lead);
  grid.append(leadLabel);
  const retractLabel = el("label", "退刀段模式"),
    retract = el("select");
  choices(
    retract,
    { position: "定位退刀", feed: "切削進給退刀" },
    project.retract_mode ?? "position",
  );
  retract.onchange = () => {
    project.retract_mode = retract.value;
    invalidate();
  };
  retractLabel.append(retract);
  grid.append(retractLabel);
  const search=el('label','連續刀軸避碰搜尋'),enable=el('input');enable.type='checkbox';enable.checked=!!project.axis_search;search.append(enable);grid.append(search);
  const options={};
  for(const [key,label,val] of [['flute_mm','切削刃長 mm',4],['search_tilt_deg','搜尋傾角 °',30],['azimuths','搜尋方位數',4],['max_change_deg','每段最大刀軸變化 °',60]]){
    const l=el('label',label),field=el('input');field.type='number';field.step='any';field.value=project.axis_search?.[key]??val;l.append(field);grid.append(l);field.disabled=!enable.checked;options[key]=field;field.oninput=invalidate;
  }
  const assembly={};
  for(const [key,label,val] of [['stickout_mm','刀具伸出量 mm',18],['holder_diameter_mm','刀柄直徑 mm',12],['holder_length_mm','刀柄長度 mm',25],['holder_chamfer_mm','刀柄前端導角軸向長度 mm',0],['holder_chamfer_angle_deg','導角與刀軸夾角 °',45]]){
    const l=el('label',label),f=el('input');f.type='number';f.step='any';f.value=project.surface.tool_assembly?.[key]??val;f.disabled=!enable.checked;f.oninput=invalidate;l.append(f);grid.append(l);assembly[key]=f;
  }
  const step=holderStepEditor(grid,project.surface.tool_assembly??{},invalidate);
  step.enable(enable.checked);
  enable.onchange=()=>{step.enable(enable.checked);for(const f of [...Object.values(options),...Object.values(assembly)])f.disabled=!enable.checked;invalidate();};
  machine.oninput = invalidate;
  form.onsubmit = (e) => e.preventDefault();
  demo.onclick = () =>
    openOrientation(structuredClone(CAM_ORIENTATION), "雙曲率試件");
  function seek() {
    const idx = Number(slider.value),
      s = result.samples[idx];
    liveView.seek(idx);
    readout.textContent =
      idx +
      1 +
      " / " +
      result.samples.length +
      " · A " +
      s.xyzac[3].toFixed(2) +
      "° · C " +
      s.xyzac[4].toFixed(2) +
      "°";
  }
  slider.oninput = seek;
  run.onclick = async () => {
    if (!form.reportValidity()) return;
    invalidate();
    const rev = revision;
    run.disabled = true;
    try {
      const spec = JSON.parse(machine.value);
      if (
        !spec ||
        typeof spec !== "object" ||
        Array.isArray(spec) ||
        Object.keys(spec).some(
          (k) => !["stock", "limits", "pivot_mm"].includes(k),
        )
      )
        throw Error("請檢查轉台設定欄位。");
      const candidate = {
        ...project,
        pivot_mm: spec.pivot_mm,
        limits: spec.limits,
      };
      if (spec.stock === undefined) delete candidate.stock;
      else candidate.stock = spec.stock;
      if(enable.checked){
        const tool=Object.fromEntries(Object.entries(assembly).map(([k,f])=>[k,Number(f.value)]));
        step.apply(tool);candidate.surface={...project.surface,tool_assembly:tool};
      }
      if(enable.checked)candidate.axis_search=Object.fromEntries(Object.entries(options).map(([k,f])=>[k,Number(f.value)]));else delete candidate.axis_search;
      const ans = await nativeCall("orient", candidate);
      if (active !== computeToken || revision !== rev) return;
      Object.assign(project, candidate);if(!enable.checked)delete project.axis_search;
      if (!("stock" in candidate)) delete project.stock;
      result = ans;
      ncReady(true);
      const moves = ans.samples.map((s) => ({
        xyz: s.tip_mm,
        axis: s.axis,
        kind: ans.motion.poses[s.pose].kind,
      }));
      liveView = CAM_VIEW.surfaceView(board, project.surface, {
        moves,
        fixture_hits: [],
      });
      slider.max = moves.length - 1;
      slider.value = Math.floor(moves.length / 2);
      slider.disabled = send.disabled = save.disabled = false;
      metrics.textContent =
        ans.motion.poses.length +
        " 個刀位 · 球心段內偏差上界 " +
        ans.center_error_bound_mm.toFixed(6) +
        " mm · 最大採樣轉角 " +
        ans.max_rotary_step_deg.toFixed(2) +
        "°";
      seek();
      note("已產生曲面五軸刀路。");
    } catch (e) {
      if (active === computeToken && rev === revision)
        note(
          e.message === "sampled rotary step exceeds limit"
            ? "相鄰採樣點的 A 或 C 轉角超出設定。請檢查刀軸方向與轉台分支。"
            : e.message,
          true,
        );
    } finally {
      run.disabled = false;
    }
  };
  save.onclick = () =>
    form.reportValidity() &&
    downloadText(
      "Open-JCAM.orientation.json",
      JSON.stringify(project, null, 2),
      "application/json",
    );
  send.onclick = () => {
    motionDrafts.set(motionKey(), structuredClone(result.motion));
    page = 6;
    render();
  };
  run.click();
}
