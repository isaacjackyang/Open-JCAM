// Presets copy machine ratings into the project so imported custom limits survive a round trip.
function machineLimitFields(field, machine, standalone = false) {
  const presets = CAM_MATERIALS.machine_presets,
    base = presets.standard;
  const select = field(standalone ? "試算機台配置" : "機台配置", el("select"));
  select.setAttribute("aria-label", standalone ? "試算機台配置" : "機台配置");
  const rpm = field(
    standalone ? "試算主軸上限 rpm" : "主軸上限 rpm",
    el("input"),
  );
  const feed = field(
    standalone ? "試算進給上限 mm/min" : "切削進給上限 mm/min",
    el("input"),
  );
  for (const input of [rpm, feed]) {
    input.type = "number";
    input.required = true;
    input.min = 1;
    input.max = 100000;
  }
  rpm.step = 1;
  feed.step = "any";
  rpm.value = machine.max_spindle_rpm ?? base.max_spindle_rpm;
  feed.value =
    machine.max_cutting_feed_mm_min ??
    machine.linear_rate ??
    base.max_cutting_feed_mm_min;
  const labels = Object.fromEntries(
    Object.entries(presets).map(([id, p]) => [id, p.label]),
  );
  choices(select, labels, "standard");
  const custom = el("option", "自訂上限");
  custom.value = "";
  custom.disabled = true;
  select.append(custom);
  function match() {
    select.value =
      Object.keys(presets).find((key) => {
        const [lo, hi] = presets[key].rated_rpm_range;
        return +rpm.value >= lo && +rpm.value <= hi;
      }) ?? "";
  }
  match();
  rpm.addEventListener("input", match);
  select.onchange = () => {
    const preset = presets[select.value];
    rpm.value = preset.max_spindle_rpm;
    feed.value = preset.max_cutting_feed_mm_min;
    feed.dispatchEvent(new Event("input", { bubbles: true }));
  };
  return { rpm, feed };
}

function cuttingSpeedField(field, title, level) {
  const select = field(title, el("select"));
  select.setAttribute("aria-label", title);
  choices(
    select,
    Object.fromEntries(
      Object.entries(CAM_MATERIALS.speed_levels).map(([id, g]) => [
        id,
        g.label,
      ]),
    ),
    level,
  );
  return select;
}

// A single workpiece material feeds all automatic operations. Manual operations retain their settings.
function cuttingPanel(host, part, op, button, pending, machineBox) {
  const panel = el("details"),
    grid = el("div", undefined, "grid"),
    output = el("output");
  panel.append(
    el("summary", "工件材料與切削條件 · " + (part.material_id || "工序自訂")),
    settingGuide("speed"),grid,
    output,
  );
  host.append(panel);
  function field(name, c) {
    const lab = el("label", name);
    lab.append(c);
    grid.append(lab);
    return c;
  }
  const family = field("工件材料類別", el("select")),
    grade = field("材料牌號與供料狀態", el("select")),
    mode = field("目前工序切削條件", el("select")),
    level = cuttingSpeedField(
      field,
      "整件加工速度檔位",
      part.speed_level ?? "normal",
    );
  const overrides=el("details"), limitsGrid=el("div",undefined,"grid");
  overrides.append(el("summary","此零件的機台上限"),limitsGrid);
  machineBox.append(overrides);
  const {rpm:limit,feed:feedLimit}=machineLimitFields((text,input)=>{
    const l=el("label",text);l.append(input);limitsGrid.append(l);return input;
  },part.machine);
  feedLimit.oninput=limit.oninput=pending;
  button(overrides,"套用零件機台上限",async()=>{
    const revision = partTicket;
    const draft=structuredClone(part);
    if(!limit.reportValidity() || !feedLimit.reportValidity())return;
    draft.machine.max_spindle_rpm=limit.valueAsNumber;draft.machine.max_cutting_feed_mm_min=feedLimit.valueAsNumber;
    await nativeCall("plan",draft);
    if (revision === partTicket && overrides.isConnected) openPart(draft,partSelected);
  });
  const { profiles, grades } = CAM_MATERIALS;
  choices(
    family,
    {
      "": "工序自訂",
      ...Object.fromEntries(
        Object.entries(profiles).map(([id, p]) => [id, p.label]),
      ),
    },
    grades[part.material_id]?.family || "",
  );
  choices(
    mode,
    { auto: "依材料與實際刀具推算", manual: "手動設定" },
    op.manual_cutting ? "manual" : "auto",
  );
  function list(prefer) {
    const values = Object.keys(grades).filter(
      (id) => grades[id].family === family.value,
    );
    grade.replaceChildren();
    choices(
      grade,
      Object.fromEntries(values.map((s) => [s, s])),
      values.includes(prefer) ? prefer : values[0],
    );
    grade.disabled = mode.disabled = !values.length;
  }
  list(part.material_id);
  async function candidate() {
    const draft = structuredClone(part);
    draft.speed_level = level.value;
    if (grade.value) draft.material_id = grade.value;
    else delete draft.material_id;
    // Freeze the last effective values when disabling material-based calculation.
    if (
      part.material_id &&
      (!grade.value || (mode.value === "manual" && !op.manual_cutting))
    ) {
      const previous = await nativeCall("cutting-data", {
        ...part,
        machine: draft.machine,
        speed_level: draft.speed_level,
        material_id: draft.material_id ?? part.material_id,
      });
      for (const [i, row] of previous.operations.entries())
        if (row.automatic && (!grade.value || i === partSelected)) {
          Object.assign(draft.operations[i].job, row.rates);
          Object.assign(draft.operations[i].job.parameters, row.parameters);
        }
    }
    if (mode.value === "manual" && grade.value)
      draft.operations[partSelected].manual_cutting = true;
    else delete draft.operations[partSelected].manual_cutting;
    return draft;
  }
  let ticket = 0;
  async function preview() {
    const rev = ++ticket;
    try {
      if (!grade.value || mode.value === "manual") {
        output.textContent = "使用工序表單的轉速、進給與切深。";
        return;
      }
      const { operations } = await nativeCall(
        "cutting-data",
        await candidate(),
      );
      if (rev !== ticket || !panel.isConnected) return;
      const row = operations[partSelected],
        r = row.rates;
      const lengths = Object.entries(row.parameters).map(
        ([k, v]) => CAM_METHODS.fields[k].title + " " + v.toFixed(2),
      );
      output.textContent = [
        row.material_id,
        CAM_MATERIALS.speed_levels[row.speed_level].label,
        "計算直徑 " + row.cutting_diameter_mm + " mm",
        row.flutes + " 刃",
        r.spindle_rpm + " rpm",
        r.feed_mm_min.toFixed(1) + " mm/min",
        "實際 Vc " + row.actual_vc_m_min.toFixed(1) + " m/min",
        "每轉 " + row.feed_per_rev_mm.toFixed(3) + " mm",
        ...(row.feed_per_tooth_mm == null
          ? []
          : ["每齒 " + row.feed_per_tooth_mm.toFixed(3) + " mm"]),
        ...lengths,
      ].join(" · ");
    } catch (e) {
      if (rev === ticket) output.textContent = e.message;
    }
  }
  family.onchange = () => {
    list();
    pending();
    preview();
  };
  grade.onchange =
    level.onchange =
    mode.onchange =
      () => {
        pending();
        preview();
      };
  button(panel, "套用材料與切削條件", async () => {
    const revision = partTicket;
    const draft = await candidate();
    if (revision !== partTicket || !panel.isConnected) return;
    await nativeCall("plan", draft);
    if (revision === partTicket && panel.isConnected) openPart(draft, partSelected);
  });
  button(panel, "取消材料修改", () => openPart(part, partSelected));
  panel.append(
    el(
      "p",
      "內建值供虛擬試算。實際切削請依刀具廠資料、材料硬度、裝夾與機台能力校正。",
    ),
  );
  preview();
}

// Standalone method files store the calculated numeric values. Ordered parts also store the grade.
function methodCuttingPanel(host, job, spec, inputs, selectedTool, onApply) {
  const section = el("details"),
    grid = el("div", undefined, "grid");
  section.append(el("summary", "依材料帶入工法起始值"),settingGuide("speed"), grid);
  host.append(section);
  function add(s, c) {
    const l = el("label", s);
    l.append(c);
    grid.append(l);
    return c;
  }
  const saved = job.cutting_setup ?? {};
  const level = cuttingSpeedField(
    add,
    "試算加工速度檔位",
    saved.speed_level ?? config.options.speed_level ?? "normal",
  );
  const grade = add("試算材料牌號", el("select"));
  for (const [family, p] of Object.entries(CAM_MATERIALS.profiles)) {
    const group = el("optgroup");
    group.label = p.label;
    for (const [name, g] of Object.entries(CAM_MATERIALS.grades))
      if (g.family === family) {
        const o = el("option", name);
        o.value = name;
        group.append(o);
      }
    grade.append(group);
  }
  grade.value = saved.material_id ?? "6061-T6";
  const sub = add("試算刀具材質", el("select"));
  choices(
    sub,
    { carbide: "硬質合金", hss: "高速鋼" },
    saved.substrate ?? "carbide",
  );
  function num(title, val) {
    const n = add(title, el("input"));
    n.type = "number";
    n.required = true;
    n.min = 0.01;
    n.step = "any";
    n.value = val;
    return n;
  }
  const diameter = num(
    spec.tool_role === "turn" ? "車削工件參考外徑 mm" : "試算刀具直徑 mm",
    spec.tool_role === "turn"
      ? 2 * (job.parameters.stock_r ?? 14)
      : (job.parameters.dia ??
          job.parameters.prepared?.diameter ??
          job.parameters.hole_dia ??
          4),
  );
  if (spec.tool_role==="turn" && saved.diameter_mm !== undefined) diameter.value = saved.diameter_mm;
  const flutes = num("試算刃數", saved.flutes ?? 2);
  const machineBox=el("details"),limitGrid=el("div",undefined,"grid");
  machineBox.append(el("summary","這份工法檔的試算機台"),limitGrid);section.append(machineBox);
  const {rpm,feed:rate}=machineLimitFields((text,input)=>{
    const label=el("label",text);label.append(input);limitGrid.append(label);return input;
  },job.cutting_setup ?? preferredForMethod(spec)?.machine ?? saved,true);
  flutes.step = flutes.min = 1;
  flutes.max = 32;
  const apply = el("button", "將試算值帶入工法"),
    result = el("output");
  section.append(apply, result);
  let revision = 0;
  function invalidateTrial() {
    revision++;
    result.textContent = "";
    apply.disabled = false;
  }
  function syncTrial(tool) {
    selectedTool=tool;
    const input=inputs.get("dia");
    if(spec.tool_role!=="turn") {
      diameter.value=input.value;
      diameter.readOnly=input.readOnly;
    }
    if(input.readOnly && tool){
      flutes.value=tool.flutes ?? 2;
      sub.value=tool.substrate ?? "carbide";
    }
    invalidateTrial();
  }
  syncTrial(selectedTool);
  inputs.get("dia").addEventListener("tool-change",e=>syncTrial(e.detail));
  host.addEventListener("input",invalidateTrial);
  apply.onclick = async () => {
    const version = ++revision;
    try {
      if ([diameter, flutes, rpm, rate].some((n) => !n.reportValidity()))
        return;
      apply.disabled = true;
      result.textContent = "計算中…";
      const part = structuredClone(
        spec.tool_role === "turn" ? CAM_SLEEVE : CAM_PART,
      );
      delete part.cad;
      const tool = part.tools[0];
      if(selectedTool)Object.assign(tool,structuredClone(selectedTool));
      else tool.role = spec.tool_role;
      tool.substrate = sub.value;
      tool.flutes = +flutes.value;
      if (spec.tool_role === "turn")
        part.machine.turn_blank.radius_mm = +diameter.value / 2;
      else tool.diameter_mm = +diameter.value;
      part.material_id = grade.value;
      part.speed_level = level.value;
      part.tools = [tool];
      part.operations = [
        {
          id: "sample",
          setup: part.setups[0].id,
          tool: tool.id,
          job: structuredClone(job),
        },
      ];
      part.machine.max_spindle_rpm = +rpm.value;
      part.machine.max_cutting_feed_mm_min = +rate.value;
      part.machine.linear_rate = +rate.value;
      const row = (await nativeCall("cutting-data", part)).operations[0];
      if (!section.isConnected || revision !== version) return;
      if ("dia" in job.parameters) row.parameters.dia = +diameter.value;
      job.cutting_setup = {
        speed_level: level.value,
        material_id: grade.value,
        substrate: sub.value,
        flutes: +flutes.value,
        diameter_mm: +diameter.value,
        max_spindle_rpm: +rpm.value,
        max_cutting_feed_mm_min: +rate.value,
      };
      onApply(row);
      result.textContent =
        CAM_MATERIALS.speed_levels[row.speed_level].label +
        " · " +
        grade.value +
        " · " +
        row.rates.spindle_rpm +
        " rpm · " +
        row.rates.feed_mm_min.toFixed(1) +
        " mm/min";
    } catch (e) {
      if (version === revision) result.textContent = e.message;
    } finally {
      if (version === revision) apply.disabled = false;
    }
  };
}
