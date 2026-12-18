// Edit an isolated record. References are updated together after project validation.
function partForms(host, part, button, markDirty, machineBox, keys) {
  const roles = isLathe(part.machine.model)
    ? Object.fromEntries(treeMethodChoices(part).map(([,m])=>[m.tool_role,treeToolRoles[m.tool_role]]))
    : treeToolRoles;
  const specs = [
    {
      key: "tools",
      title: "整件刀庫",
      fields: [
        ["id", "刀具識別碼"],
        ["slot", "刀位", "number"],
        ["role", "刀具類型", roles],
        ...(isLathe(part.machine.model) ? [
          ["mount_side", "刀具安裝側", TOOL_MOUNTS], ["handedness", "刀具方向", TOOL_HANDS],
        ] : []),
        ["diameter_mm", "刀徑 mm", "number"],
        ["corner_radius_mm", "刀尖圓角 R (mm)", "optionalNumber"],
        ["v_angle_deg", "刀具夾角 (°)", "optionalNumber"],
        ["tip_radius_mm", "刀尖 R (mm，0 為尖端)", "optionalNumber"],
        ["neck_diameter_mm", "刀頸直徑 (mm)", "optionalNumber"],
        ["head_thickness_mm", "刀頭軸向厚度 (mm)", "optionalNumber"],
        ["flutes","有效刃數","number"],
        ["substrate","刀具材質",{carbide:"硬質合金",hss:"高速鋼"}],
        ["flute_mm", "有效刃長 mm", "number"],
        ["stickout_mm", "伸出量 mm", "number"],
        ["holder_diameter_mm", "刀柄外徑 mm", "number"],
        ["holder_length_mm", "刀柄長度 mm", "number"],
        ["holder_chamfer_mm", "刀柄前端導角軸向長度 mm", "number"],
        ["holder_chamfer_angle_deg", "導角與刀軸夾角 °", "number"],
        ["point_angle_deg", "刀尖角 °", "optionalNumber"],
        ["remaining_min", "可用壽命 min", "optionalNumber"],
        ["sister_group", "姊妹刀群組", "optionalText"],
        ["offset", "刀長補正號", "optionalNumber"],
        ["gauge_length_mm", "量測刀長（主軸量規面至刀尖）mm", "optionalNumber"],
        ["occupied_slots", "連續占用刀位數", "optionalNumber"],
        ["thread_angle_deg", "車螺紋刀尖夾角 °", "optionalNumber"],
      ],
      initial: () => ({
        id: "",
        slot: Array.from({length:toolCapacity(part)},(_,i)=>i+1).find(n=>!occupiedTool(part,n))??"",
        role: isLathe(part.machine.model)?"turn":"flat",
        diameter_mm: 4,
        flute_mm: 10,
        stickout_mm: 20,
        holder_diameter_mm: 16,
        holder_length_mm: 32,
      }),
    },
    {
      key: "setups",
      title: "整件裝夾",
      fields: [
        ["id", "裝夾識別碼"],
        [
          "wcs",
          "工件座標系",
          { 54: "G54", 55: "G55", 56: "G56", 57: "G57", 58: "G58", 59: "G59" },
        ],
        ["origin_mm", "機台工件零點 mm", "vector"],
        ["model_origin_mm", "模型原點 mm", "vector"],
        ["model_axes", "模型座標基底", "matrix"],
        ["escape", "退離方向", { X: "X", Z: "Z" }],
      ],
      initial: () => ({
        id: "",
        wcs:
          [54, 55, 56, 57, 58, 59].find(
            (n) => !part.setups.some((s) => s.wcs === n),
          ) || 54,
        origin_mm: [0, 0, 0],
        model_origin_mm: [0, 0, 0],
        model_axes: [
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
        ],
        escape: "Z",
      }),
    },
    {
      key: "macros",
      title: "整件機台 M 碼",
      fields: [
        ["id", "機台動作識別碼"],
        ["code", "M 碼號碼", "number"],
        ["input", "完成信號輸入（-1 為同步巨集）", "number"],
        ["level", "完成電位", { 1: "高", 0: "低" }],
        ["timeout_s", "等待秒數", "number"],
      ],
      initial: () => ({
        id: "",
        code:
          Array.from({ length: 100 }, (_, i) => 100 + i).find(
            (k) => !part.machine.macros.some((m) => m.code === k),
          ) ?? 100,
        input: -1,
        level: 1,
        timeout_s: 5,
      }),
    },
  ];
  for (const spec of specs.filter(s => !keys || keys.includes(s.key))) {
    const section = el("details");
    section.append(el("summary", spec.title),settingGuide(({tools:"holder",setups:"setup",macros:"mcode"})[spec.key]));
    (spec.key === "macros" ? machineBox : host).append(section);
    if (spec.key === "tools") {
      toolLibraryExport(section,part);
      const l = el("label", "刀庫容量（刀位數）"),
        cap = el("input");
      cap.type = "number";
      cap.min = 1;
      cap.max = 999;
      cap.step = 1;
      cap.value = part.machine.magazine_capacity ?? "";
      l.append(cap);
      machineBox.append(l);
      cap.oninput = markDirty;
      button(machineBox, "套用刀庫容量", async () => {
        const draft = structuredClone(part);
        if (!cap.reportValidity()) throw Error("請檢查刀庫容量");
        if (cap.value) draft.machine.magazine_capacity = Number(cap.value);
        else delete draft.machine.magazine_capacity;
        await validateWorkpiece(draft);
        openPart(draft, partSelected);
      });
    }
    const records = (p) =>
      spec.key === "macros" ? p.machine.macros : p[spec.key];
    const select = el("select");
    select.setAttribute("aria-label", spec.title + "項目");
    for (const [i, item] of records(part).entries()) {
      const o = uiVerbatim(el("option", item.id));
      o.value = i;
      select.append(o);
    }
    const fresh = el("option", "新增項目");
    fresh.value = "new";
    select.append(fresh);
    section.append(select);
    const panel = el("div");
    section.append(panel);
    function edit() {
      panel.replaceChildren();
      const index = select.value === "new" ? -1 : Number(select.value);
      const old = records(part)[index],
        template = old || spec.initial(),
        read = [];
      for (const [key, label, type] of spec.fields) {
        const item = el("label", label),
          value = template[key] ?? ({mount_side:"rear",handedness:"right",flutes:2,substrate:"carbide",holder_chamfer_mm:0,holder_chamfer_angle_deg:45})[key];
        panel.append(item);
        if (type === "vector" || type === "matrix") {
          const vectors = type === "matrix" ? value : [value],
            rows = [];
          for (const [r, vector] of vectors.entries()) {
            const row = el("div", undefined, "row");
            item.append(row);
            const boxes = [];
            vector.forEach((n, k) => {
              const input = el("input");
              input.type = "number";
              input.step = "any";
              input.value = n;
              input.required = true;
              input.setAttribute(
                "aria-label",
                label +
                  " " +
                  (type === "matrix" ? "XYZ"[r] + " " : "") +
                  "XYZ"[k],
              );
              row.append(input);
              boxes.push(input);
            });
            rows.push(boxes);
          }
          read.push((obj) => {
            const r = rows.map((v) => v.map(number));
            obj[key] = type === "matrix" ? r : r[0];
          });
          continue;
        }
        const list = type && typeof type === "object";
        const field = el(list ? "select" : "input");
        field.name=key;field.setAttribute("aria-label", label);
        item.append(field);
        if (list) choices(field, type, String(value));
        else {
          field.type =
            type === "number" || type === "optionalNumber" ? "number" : "text";
          field.step = "any";
          field.value = value ?? "";
        }
        read.push((obj) => {
          if (
            !field.value &&
            ["optionalNumber", "optionalText"].includes(type)
          ) {
            delete obj[key];
            return;
          }
          obj[key] =
            field.type === "number"
              ? number(field)
              : ["level", "wcs"].includes(key)
                ? Number(field.value)
                : field.value.trim();
        });
      }
      if(spec.key==="tools"){
        const role = panel.querySelector('[name="role"]');
        const profile = document.createElement("div");
        role.parentElement.after(profile);
        function refreshProfile() {
          const values={};
          panel.querySelector('[name="point_angle_deg"]').parentElement.hidden=role.value==="v";
          for (const [name,kind] of Object.entries(profileRoles)) {
            const input=panel.querySelector('[name="'+name+'"]');
            input.parentElement.hidden=kind!==role.value;
            input.disabled=kind!==role.value;
            if (!input.disabled && !input.dataset.initialized) {
              if (name==="v_angle_deg" && !input.value) input.value=90;
              if (name==="tip_radius_mm" && !input.value) input.value=0;
              input.dataset.initialized="true";
            }
            if (!input.disabled) values[name]=input.valueAsNumber;
          }
          const dia=panel.querySelector('[name="diameter_mm"]').valueAsNumber;
          drawCutterSection(profile,role.value,dia,values);
        }
        panel.addEventListener("input",refreshProfile);
        refreshProfile();
        read.push(obj=>{
          if(obj.role==="v")delete obj.point_angle_deg;
          for (const [name,kind] of Object.entries(profileRoles)) if(obj.role!==kind)delete obj[name];
          checkCutterProfile(obj);
        });
        const step=holderStepEditor(panel,template,()=>panel.oninput());
        read.push(obj=>step.apply(obj));
        const sections = cuttingSectionsEditor(panel, template, () => panel.oninput());
        read.push(sections);
        const assembly = libraryToolEditor(panel,part,template,role,step);
        read.push(assembly);
        const readPresets = toolPresetEditor(panel,template);
        read.push(t=>{
          const list=readPresets();
          if(list?.length)t.presets=list;
          else delete t.presets;
          checkLibraryTool(t);
        });
        const sources=config.tools.filter(t=>t.holder_diameter_mm && t.holder_length_mm);
        if(sources.length){
          const choice=el("select");choice.setAttribute("aria-label","裝夾刀庫刀柄來源");
          choices(choice,Object.fromEntries(sources.map(t=>[t.id,t.id+" · #"+t.slot])),sources[0].id);panel.append(choice);
          button(panel,"帶入裝夾刀庫的刀柄尺寸",()=>{
            const t=sources.find(t=>t.id===choice.value);
            step.set(t.holder_front_step);
            for(const [key,v] of Object.entries({stickout_mm:t.overhang_mm,holder_diameter_mm:t.holder_diameter_mm,
              holder_length_mm:t.holder_length_mm,holder_chamfer_mm:t.holder_chamfer_mm??0,holder_chamfer_angle_deg:t.holder_chamfer_angle_deg??45}))
              panel.querySelector('[name="'+key+'"]').value=v;
            panel.oninput();
          });
        }
      }
      function number(field) {
        if (field.value.trim() === "" || !Number.isFinite(Number(field.value)))
          throw Error("請填寫有效數字");
        return Number(field.value);
      }
      panel.oninput = () => {
        markDirty();
        select.disabled = true;
      };
      button(panel, "儲存" + spec.title, async () => {
        const next = structuredClone(template);
        for (const apply of read) apply(next);
        const draft = structuredClone(part),
          rows = records(draft);
        if (index < 0) rows.push(next);
        else rows[index] = next;
        if (
          old &&
          old.id !== next.id &&
          spec.key === "macros" &&
          isLathe(part.machine.model) &&
          [
            "orient",
            "engage_c",
            "release_c",
            "clamp",
            "unclamp",
            "live_start",
            "live_stop",
          ].includes(old.id)
        )
          throw Error("車銑交接使用此動作識別碼，可修改其 M 碼與信號。");
        if (old && old.id !== next.id)
          for (const op of draft.operations) {
            if (spec.key === "tools" && op.tool === old.id) op.tool = next.id;
            if (spec.key === "setups" && op.setup === old.id)
              op.setup = next.id;
            if (spec.key === "macros")
              for (const hook of ["before", "after"])
                if (op[hook])
                  op[hook] = op[hook].map((v) => (v === old.id ? next.id : v));
          }
        if(spec.key==="tools"){
          checkToolLibrary(draft.tools);
          if(old)for(const op of draft.operations)if(op.tool===next.id){
            if(next.cutter_type&&!cutterFitsMethod(next,op.job.method))throw Error(uiText("工序 {id} 不適用此刀型。",{id:op.id}));
            applyCutterProfile(op.job,next);
          }
        }
        await validateWorkpiece(draft);
        openPart(draft, partSelected);
      });
      button(panel, "取消編輯", () => openPart(part, partSelected));
      if (old)
        button(panel, "移除" + spec.title + "項目", async () => {
          if (
            part.operations.some((op) =>
              spec.key === "tools"
                ? op.tool === old.id
                : spec.key === "setups"
                  ? op.setup === old.id
                  : [...(op.before || []), ...(op.after || [])].includes(
                      old.id,
                    ),
            )
          )
            throw Error("工序仍使用這個項目");
          const draft = structuredClone(part);
          records(draft).splice(index, 1);
          await validateWorkpiece(draft);
          openPart(draft, partSelected);
        });
    }
    select.onchange = edit;
    edit();
  }
}

function cuttingSectionsEditor(host, tool, markDirty) {
  const fields = [
    ["start_mm", "起點距刀尖 mm", 0, 2000],
    ["end_mm", "終點距刀尖 mm", .001, 2000],
    ["start_diameter_mm", "起點直徑 mm", .01, 1000],
    ["end_diameter_mm", "終點直徑 mm", .01, 1000],
  ];
  const details = el("details"), scroll = el("div", undefined, "cutting-sections");
  const table = el("table", undefined, "turn-log"), header = el("tr"), body = el("tbody");
  const role = host.querySelector('[name="role"]');
  const add = el("button", "新增切削剖面段");
  add.type = "button";
  for (const [, label] of fields) header.append(el("th", label));
  header.append(el("th", "動作"));
  const thead = el("thead");
  thead.append(header);
  table.append(thead, body);
  scroll.append(table);
  const summary = el("summary");
  const threadGuide = settingGuide("threadMill"), holeGuide = settingGuide("holeFinish");
  details.append(summary, threadGuide, holeGuide, scroll, add);
  host.append(details);
  function refresh() {
    const drill = role.value === "drill";
    const supported = drill || role.value === "form";
    summary.textContent = drill ? "孔加工刀具切削剖面" : "螺紋銑刀切削剖面";
    threadGuide.hidden = drill;
    holeGuide.hidden = !drill;
    details.hidden = !supported && body.rows.length === 0;
    scroll.hidden = body.rows.length === 0;
    add.disabled = !supported || body.rows.length >= 16;
  }
  function append(section) {
    const row = body.insertRow();
    for (const [key, label, min, max] of fields) {
      const input = el("input");
      input.type = "number";
      input.step = "any";
      input.min = min;
      input.max = max;
      input.required = true;
      input.value = section[key] ?? "";
      input.setAttribute("aria-label", label);
      row.insertCell().append(input);
    }
    const remove = el("button", "移除剖面段");
    remove.type = "button";
    remove.onclick = () => { row.remove(); refresh(); markDirty(); };
    row.insertCell().append(remove);
    return row;
  }
  for (const section of tool.cutting_sections ?? tool.thread_mill_sections ?? []) append(section);
  refresh();
  role.addEventListener("change", refresh);
  add.onclick = () => {
    const row = append({});
    refresh();
    markDirty();
    row.querySelector("input").focus();
  };
  return next => {
    const sections = Array.from(body.rows, row => Object.fromEntries(fields.map(([key], i) => {
      const input = row.cells[i].firstElementChild;
      if (!input.reportValidity()) throw Error("請填寫有效的刀具剖面尺寸。");
      return [key, input.valueAsNumber];
    })));
    delete next.thread_mill_sections;
    if (sections.length) next.cutting_sections = sections;
    else delete next.cutting_sections;
    checkCuttingSections(next);
  };
}

function checkCuttingSections(tool) {
  if (tool.thread_mill_sections && tool.role !== "form") throw Error("螺紋銑刀剖面須使用成形刀類型。");
  if (tool.cutting_sections && tool.thread_mill_sections) throw Error("每把刀只能指定一組切削剖面。");
  const sections = tool.cutting_sections ?? tool.thread_mill_sections;
  if (!sections) return;
  if (tool.role !== "form" && tool.role !== "drill") throw Error("切削剖面須使用成形刀或鑽刀類型。");
  let end = 0, crest = 0;
  for (const section of sections) {
    if (section.start_mm < end || section.end_mm - section.start_mm < .001 - 1e-9 || section.end_mm > tool.flute_mm)
      throw Error("剖面段須依序排列，每段至少 0.001 mm，且位於有效刃長內。");
    end = section.end_mm;
    crest = Math.max(crest, section.start_diameter_mm, section.end_diameter_mm);
  }
  if (Math.abs(crest - tool.diameter_mm) >= 1e-6) throw Error("剖面最大直徑須等於刀徑。");
}

function operationSettings(host, part, op, button, markDirty, cutting) {
  const section = el("details"),
    grid = el("div", undefined, "operation-method");
  section.append(el("summary", "工序切削參數與機台動作"), settingGuide("speed"),grid);
  host.append(section);
  const draft = structuredClone(op),
    p = draft.job.parameters,
    spec = CAM_METHODS.methods[op.job.method];
  const reserved = new Set([
    "orient",
    "engage_c",
    "release_c",
    "clamp",
    "unclamp",
    "live_start",
    "live_stop",
  ]);
  const updates = [];
  const errors = new Map(), index = partSelected;
  const strategy = methodGroup(grid, "加工策略"), rates = methodGroup(grid, "切削參數");
  const geometry = methodGroup(grid, "加工幾何");
  let applyButton;
  function changed() {
    applyButton.disabled = errors.size > 0;
    markDirty();
  }
  function field(owner,key,def) {
    const locked = Object.hasOwn(cutting.rates,key) || Object.hasOwn(cutting.parameters,key);
    const group = methodCutKeys.has(key) ? rates : ["array","object"].includes(def.type) ? geometry : strategy;
    methodField(group, owner, key, def, errors, changed, {locked});
  }
  cutDirectionRows(rates,draft.job,changed);
  for (const key of methodRates) field(draft.job,key,CAM_METHODS.common[key]);
  const bound = !!op.source_sha256 || ["faces","boundary_edges","hole_edges","edge"].some(k => op[k]?.length);
  for (const key of spec.fields) {
    if (key === "dia" || op.job.method === "native_ball_uv") continue;
    if (bound && treeDerivedFields.has(key)) continue;
    if ((op.stock_from && key === "top") || ((op.stock_from || op.voxel_rest) && key === "stock_grid")) continue;
    field(p,key,CAM_METHODS.fields[key]);
  }
  if (op.edge && p.width_path) {
    const width = {mm:p.width_path[0][2]};
    field(width,"mm",{type:"number",title:"刻字線寬 mm",minimum:0.001});
    updates.push(() => { p.width_path[0][2] = width.mm; });
  }
  for (const group of [strategy,geometry]) group.hidden = !group.querySelector(".orca-row");
  paramGuideSwitch(grid, draft.job.method, strategy);
  for (const [hook, title] of [
    ["before", "工序前"],
    ["after", "工序後"],
  ]) {
    const row = el("div", undefined, "row actions"),
      list = el("select"),
      actions = el("select");
    list.setAttribute("aria-label", title + "已排動作");
    actions.setAttribute("aria-label", title + "可用動作");
    const ids = [...(op[hook] || [])],
      macros = part.machine.macros.filter((m) => !reserved.has(m.id));
    choices(
      actions,
      Object.fromEntries(macros.map((m) => [m.id, m.id + " · M" + m.code])),
      macros[0]?.id || "",
    );
    function redraw(i) {
      choices(
        list,
        Object.fromEntries(ids.map((id, k) => [k, k + 1 + " · " + id])),
        String(i),
      );
    }
    redraw(0);
    section.append(el("h3", title + "機台動作"), row);
    row.append(list, actions);
    button(row, "加入" + title + "動作", () => {
      ids.push(actions.value);
      redraw(ids.length - 1);
      markDirty();
    }).disabled = !macros.length;
    button(row, "移除" + title + "動作", () => {
      if (list.selectedIndex < 0) return;
      ids.splice(list.selectedIndex, 1);
      redraw(0);
      markDirty();
    });
    updates.push(() => {
      if (ids.length) draft[hook] = ids;
      else delete draft[hook];
    });
  }
  applyButton = button(section, "套用工序設定", async () => {
    const revision = partTicket;
    if (errors.size) return;
    for (const apply of updates) apply();
    const project = structuredClone(part);
    project.operations[index] = draft;
    await nativeCall("plan", project);
    if (section.isConnected && revision === partTicket) openPart(project,index);
  });
  applyButton.disabled = errors.size > 0;
  button(section, "取消工序修改", () => openPart(part, partSelected));
}
