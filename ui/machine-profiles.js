// A project takes a copy of the machine at assignment time.
const machineTemplates = {
  xyz: CAM_PART,
  xyz_a: CAM_FOURTH,
  sim_a: CAM_FOURTH,
  xyz_ac: CAM_INDEXED,
  sim_ac: CAM_INDEXED,
  xz: {machine:{...CAM_SLEEVE.machine,model:"xz",macros:[]}},
  xzc: {machine:{...CAM_SLEEVE.machine,model:"xzc"}},
  xyzc: CAM_SLEEVE,
};
const tcpProfiles = {
  linuxcnc: "linuxcnc_xyzac_trt",
  mitsubishi: "mitsubishi_m800v_type1",
  fanuc: "fanuc_30i_type1",
  siemens: "siemens_840d_traori",
};
const libraryKey = "open-jcam.machine-library.v1";
let machineLibrary = { revision: 0, profiles: [], defaultId: null };
const pendingProfileEdits = new WeakMap();
let profileDraft = null,
  libraryError = "",
  sessionLibrary = false;

function preferredMachine() {
  return machineLibrary.profiles.find((p) => p.id === machineLibrary.defaultId);
}
function machineOptions(p, operation, existing = {}) {
  const machining = Object.fromEntries(
    Object.entries(existing).filter(
      ([k]) => fields[k]?.["x-scope"] !== "machine",
    ),
  );
  const options = {
    ...machining,
    ...p.options,
    max_spindle_rpm: p.machine.max_spindle_rpm,
    max_cutting_feed_mm_min: p.machine.max_cutting_feed_mm_min,
  };
  for (const [k, v] of Object.entries(fields)) {
    if (
      options[k] == null ||
      (v["x-modes"] && !v["x-modes"].includes(operation)) ||
      (v["x-axis"] && !machines[p.architecture].axes.includes(v["x-axis"])) ||
      Object.entries(v["x-when"] || {}).some(
        ([dep, values]) =>
          !values.includes(options[dep] ?? fields[dep].default),
      )
    )
      delete options[k];
  }
  return options;
}
function checkProfile(p) {
  if (
    p?.kind !== "machine_profile" ||
    p.version !== 1 ||
    typeof p.id !== "string" ||
    !/^[\w-]{1,80}$/.test(p.id) ||
    typeof p.name !== "string" ||
    !p.name.trim() ||
    p.name.length > 100 ||
    !Object.hasOwn(machineTemplates, p.architecture) ||
    !Object.hasOwn(posts, p.post) ||
    machineTemplates[p.architecture].machine.model !== p.machine?.model
  )
    throw Error("機台設定檔的名稱、架構或後處理無效。");
  if (
    !CAM_VALIDATE_MACHINE(p.machine) ||
    !CAM_VALIDATE_MACHINE_OPTIONS(p.options)
  )
    throw Error(
      "機台參數格式錯誤 " +
        (CAM_VALIDATE_MACHINE.errors || CAM_VALIDATE_MACHINE_OPTIONS.errors)[0]
          .instancePath,
    );
  if (Object.hasOwn(p.machine, "turn_blank"))
    throw Error("車削毛坯屬於零件，請自機台設定檔移除。");
  if (p.machine.tcp && p.machine.tcp !== "cam_axes" &&
      (p.machine.model !== "xyzac" || tcpProfiles[p.post] !== p.machine.tcp))
    throw Error(uiText("RTCP 參考設定需要對應的控制器後處理與 XYZAC 轉台。"));
  for (const key of ["id", "code"]) {
    if (
      new Set(p.machine.macros.map((m) => m[key])).size !==
      p.machine.macros.length
    )
      throw Error("機台 NC 巨集的識別碼及號碼必須唯一。");
  }
  if (
    p.machine.limits.some(
      ([lo, hi], i) =>
        lo > hi || p.machine.park[i] < lo || p.machine.park[i] > hi,
    )
  )
    throw Error("各軸的停機位置須在行程範圍內。");
  for (const operation of machines[p.architecture].modes) {
    const error = problem({
      version: 1,
      machine: p.architecture,
      post: p.post,
      operation,
      tools: [],
      m_codes: p.m_codes,
      options: machineOptions(p, operation),
    });
    if (error) throw Error(error);
  }
  return p;
}
function newProfile(architecture, source) {
  const machine = structuredClone(
    source || machineTemplates[architecture].machine,
  );
  delete machine.turn_blank;
  if (!source) {
    machine.bodies = [];
    machine.collision_pairs = [];
    if (architecture === config.machine)
      for (const k of ["max_spindle_rpm", "max_cutting_feed_mm_min"])
        if (config.options[k] != null) machine[k] = config.options[k];
  }
  machine.max_spindle_rpm ??=
    CAM_MATERIALS.machine_presets.standard.max_spindle_rpm;
  machine.max_cutting_feed_mm_min ??= Math.min(
    machine.linear_rate,
    CAM_MATERIALS.machine_presets.standard.max_cutting_feed_mm_min,
  );
  const same = !source && architecture === config.machine;
  const preferredPost = same ? config.post : "linuxcnc";
  const post = architecture === "sim_ac" && !tcpProfiles[preferredPost] ? "linuxcnc" : preferredPost;
  if (!source && architecture === "sim_ac") {
    machine.tcp = tcpProfiles[post];
  }
  return {
    kind: "machine_profile",
    version: 1,
    id: Array.from(crypto.getRandomValues(new Uint8Array(12)), (v) =>
      v.toString(16).padStart(2, "0"),
    ).join(""),
    name: machines[architecture].name,
    architecture,
    post,
    machine,
    options: same
      ? Object.fromEntries(
          Object.entries(config.options).filter(
            ([k]) =>
              fields[k]?.["x-scope"] === "machine" && !k.startsWith("max_"),
          ),
        )
      : {},
    m_codes: same ? structuredClone(config.m_codes) : [],
  };
}
async function libraryIO(update) {
  const bridge = document.querySelector('meta[name="axiscam-step"]');
  if (bridge) {
    const r = await fetch("/machine-library", {
      method: update ? "POST" : "GET",
      headers: {
        "X-AxisCAM-Key": bridge.content,
        "Content-Type": "application/json",
      },
      body: update ? JSON.stringify(update) : undefined,
    });
    const data = await r.json();
    if (!r.ok) throw Error(data.error || "機台庫讀取失敗。");
    return data;
  }
  let storage;
  try {
    storage = localStorage;
  } catch {
    sessionLibrary = true;
  }
  let stored;
  try {
    stored = storage?.getItem(libraryKey);
  } catch {
    storage = null;
    sessionLibrary = true;
  }
  const current = stored
    ? JSON.parse(stored)
    : sessionLibrary
      ? machineLibrary
      : { revision: 0, profiles: [], defaultId: null };
  if (!update) return current;
  if (current.revision !== update.revision)
    throw Error("機台庫已變更，請重新載入。");
  const next = { ...update, revision: update.revision + 1 };
  if (storage) storage.setItem(libraryKey, JSON.stringify(next));
  return next;
}
async function loadMachineLibrary() {
  const value = await libraryIO();
  value.profiles.forEach(checkProfile);
  machineLibrary = value;
  libraryError = "";
}
let librarySaving = false;
async function storeMachines(profiles, defaultId) {
  if (librarySaving) throw Error("機台庫正在儲存。");
  if (libraryError) throw Error(libraryError);
  profiles.forEach(checkProfile);
  librarySaving = true;
  try {
    machineLibrary = await libraryIO({
      revision: machineLibrary.revision,
      profiles,
      defaultId,
    });
  } finally {
    librarySaving = false;
  }
}
function machineSetup(p) {
  const operation = machines[p.architecture].modes.includes(config.operation)
    ? config.operation
    : machines[p.architecture].modes[0];
  const same = config.machine === p.architecture;
  const machining = same
    ? Object.fromEntries(
        Object.entries(config.options).filter(
          ([k]) => fields[k]?.["x-scope"] !== "machine",
        ),
      )
    : {};
  const setup = {
    version: 1,
    machine: p.architecture,
    operation,
    post: p.post,
    options: machineOptions(p, operation, machining),
    tools: structuredClone(
      toolCache.get(scopedKey(p.id, p.architecture)) || [],
    ),
    m_codes: structuredClone(p.m_codes),
  };
  profileBinding.set(setup, p.id);
  return setup;
}
function assignMachine(part, p) {
  const blank = part.machine.turn_blank;
  part.machine = structuredClone(p.machine);
  if (blank && isLathe(part.machine.model)) part.machine.turn_blank = blank;
  part.project_post=p.post;
  part.machine_profile_name = p.name;
  part.machine_profile_architecture = p.architecture;
  for (const op of part.operations) op.job.post = p.post;
}
function machineSettingsLink(host) {
  const saved = machineLibrary.profiles.find(
    (p) => p.id === profileBinding.get(config),
  );
  const button = el(
    "button",
    saved ? "在機台設定檔中儲存修改" : "從目前裝夾建立機台設定檔",
  );
  host.append(button);
  button.onclick = () => {
    const draft = saved ? structuredClone(saved) : newProfile(config.machine);
    // Preserve options belonging to other operations of this machine.
    for (const [k, spec] of Object.entries(fields)) {
      if (
        spec["x-scope"] !== "machine" ||
        !active(spec) ||
        k.startsWith("max_")
      )
        continue;
      if (Object.hasOwn(config.options, k))
        draft.options[k] = config.options[k];
      else delete draft.options[k];
    }
    draft.m_codes = structuredClone(config.m_codes);
    draft.post = config.post;
    profileDraft = draft;
    gotoPage(13);
    note("請確認機台名稱與設定，再按「儲存機台設定檔」。");
  };
}
function machineManager(host) {
  const bar = el("div", undefined, "row actions"),
    editor = el("div"),
    status = el("p");
  status.setAttribute("role", "status");
  host.append(bar, status, editor);
  function action(parent, title, fn) {
    const b = el("button", title);
    parent.append(b);
    b.onclick = async () => {
      b.disabled = true;
      try {
        await fn();
      } catch (e) {
        status.textContent = e.message;
        status.className = "error";
      } finally {
        b.disabled = false;
      }
    };
    return b;
  }
  if (libraryError) status.textContent = libraryError;
  if (sessionLibrary)
    status.textContent = "此瀏覽器僅暫存本次機台庫，請匯出設定檔留存。";
  const choose = el("select");
  choose.setAttribute("aria-label", "機台庫");
  choices(
    choose,
    Object.fromEntries(
      machineLibrary.profiles.map((p) => [
        p.id,
        p.name + (p.id === machineLibrary.defaultId ? " · 預設" : ""),
      ]),
    ),
    profileDraft?.id || machineLibrary.defaultId,
  );
  for(const opt of choose.options) {
    const profile=machineLibrary.profiles.find(entry=>entry.id===opt.value);
    if(profile.id===machineLibrary.defaultId)uiBind(opt,"{name} · 預設",()=>({name:profile.name}));
    else uiVerbatim(opt);
  }
  choose.onchange = () => {
    profileDraft = structuredClone(
      machineLibrary.profiles.find((p) => p.id === choose.value),
    );
    render();
  };
  bar.append(choose);
  action(bar, "新增機台", () => {
    profileDraft = newProfile(config.machine);
    render();
  });
  action(bar, "從目前零件建立", () => {
    const model = partDraft.machine.model;
    const simultaneous = partDraft.operations.some((op) =>
      CAM_METHODS.methods[op.job.method]?.machine.startsWith("sim_"),
    );
    const arch =
      partDraft.machine_profile_architecture ??
      Object.keys(machineTemplates).find(
        (k) =>
          machineTemplates[k].machine.model === model &&
          (!simultaneous || k.startsWith("sim_")),
      );
    profileDraft = newProfile(arch, partDraft.machine);
    profileDraft.post = projectPost(partDraft);
    render();
  });
  action(bar, "重新載入機台庫", async () => {
    await loadMachineLibrary();
    profileDraft = null;
    render();
  });
  const file = el("input");
  file.type = "file";
  file.accept = ".json";
  file.hidden = true;
  file.setAttribute("aria-label", "匯入機台設定檔");
  bar.append(file);
  action(bar, "匯入機台設定檔", () => file.click());
  file.onchange = async () => {
    try {
      profileDraft = structuredClone(
        checkProfile(JSON.parse(await file.files[0].text())),
      );
      render();
      note("請確認內容後儲存機台設定檔。");
    } catch (e) {
      status.textContent = e.message;
    }
  };
  const p =
    profileDraft ??
    structuredClone(
      preferredMachine() ||
        machineLibrary.profiles[0] ||
        newProfile(config.machine),
    );
  profileDraft = p;
  choose.value = p.id;
  const saved = machineLibrary.profiles.find((item) => item.id === p.id);
  const grid = el("div", undefined, "grid");
  editor.append(grid);
  function field(parent, text, input) {
    const label = el("label", text);
    label.append(input);
    parent.append(label);
    return input;
  }
  const name = field(grid, "機台名稱", el("input"));
  name.value = p.name;
  name.maxLength = 100;
  const arch = field(grid, "設定檔機台架構", el("select"));
  choices(
    arch,
    Object.fromEntries(Object.entries(machines).map(([k, v]) => [k, v.name])),
    p.architecture,
  );
  arch.disabled = !!saved;
  arch.onchange = () => {
    const fresh = newProfile(arch.value);
    fresh.id = p.id;
    if (name.value !== machines[p.architecture].name) fresh.name = name.value;
    profileDraft = fresh;
    render();
  };
  const dialect = field(grid, "機台後處理風格", el("select"));
  choices(
    dialect,
    Object.fromEntries(
      Object.entries(posts).filter(
        ([k]) => k !== "grbl" || p.architecture === "xyz",
      ),
    ),
    p.post,
  );
  const { rpm, feed } = machineLimitFields(
    (label, input) => field(grid, label, input),
    p.machine,
  );
  const hardware = el("details");
  hardware.append(el("summary", "軸行程、停機點與機台組件"),settingGuide("rotary"));
  editor.append(hardware);
  const axes = el("div", undefined, "grid");
  hardware.append(axes);
  const hardwareFields = [];
  function number(parent, label, value, set) {
    const input = field(parent, label, el("input"));
    input.type = "number";
    input.step = "any";
    input.required = true;
    input.value = value;
    hardwareFields.push([input, set]);
  }
  for (const axis of machines[p.architecture].axes) {
    const i = "XYZAC".indexOf(axis),
      unit = i < 3 ? "mm" : "°";
    number(
      axes,
      axis + " 最小行程 " + unit,
      p.machine.limits[i][0],
      (m, v) => (m.limits[i][0] = v),
    );
    number(
      axes,
      axis + " 最大行程 " + unit,
      p.machine.limits[i][1],
      (m, v) => (m.limits[i][1] = v),
    );
    number(
      axes,
      axis + " 停機位置 " + unit,
      p.machine.park[i],
      (m, v) => (m.park[i] = v),
    );
  }
  number(
    axes,
    "直線軸速 mm/min",
    p.machine.linear_rate,
    (m, v) => (m.linear_rate = v),
  );
  number(
    axes,
    "旋轉軸速 °/min",
    p.machine.rotary_rate,
    (m, v) => (m.rotary_rate = v),
  );
  const extras = el("textarea");
  extras.rows = 7;
  const layout = field(axes, "運動架構", el("select"));
  choices(
    layout,
    { moving_spindle: "移動主軸", c_frame_table_xy: "C 型 XY 移動工作台" },
    p.machine.layout ?? "moving_spindle",
  );
  for (const [i, axis] of [..."XYZ"].entries())
    number(
      axes,
      "旋轉中心 " + axis + " mm",
      p.machine.pivot_mm[i],
      (m, v) => (m.pivot_mm[i] = v),
    );
  const tcp = p.machine.model === "xyzac" ? field(grid, "五軸刀尖點補償", el("select")) : null;
  if (tcp) {
    const simultaneous = p.architecture === "sim_ac";
    tcp.setAttribute("aria-label", "五軸刀尖點補償");
    choices(tcp, {
      ...(!simultaneous && { cam_axes: "CAM 解算機械軸" }),
      linuxcnc_xyzac_trt: "控制器 RTCP · LinuxCNC XYZAC",
      mitsubishi_m800v_type1: "控制器 RTCP · 三菱 M800V／M80V Type 1",
      fanuc_30i_type1: "控制器 RTCP · FANUC 30i Type 1",
      siemens_840d_traori: "控制器 RTCP · Siemens 840D sl TRAORI",
    }, simultaneous ? tcpProfiles[dialect.value] : p.machine.tcp ?? "cam_axes");
    grid.append(el("p", simultaneous
      ? "五軸同動必須使用與後處理相符的控制器 RTCP。請核對旋轉中心及刀長表。"
      : "RTCP 依控制器設定、旋轉中心及刀長表換算刀尖。", "editor-hint"));
    dialect.addEventListener("input", () => {
      if ((simultaneous || tcp.value !== "cam_axes") && tcpProfiles[dialect.value])
        tcp.value = tcpProfiles[dialect.value];
    });
  }
  const cap = field(axes, "刀庫容量（刀位數）", el("input"));
  cap.type = "number";
  cap.min = 1;
  cap.max = 999;
  cap.value = p.machine.magazine_capacity ?? "";
  const time = el("details"),
    timeGrid = el("div", undefined, "grid"),
    delays = [];
  time.append(
    el("summary", "機台動作時間（秒）"),settingGuide("timing"),
    el("p", "留白表示時間未知。"),
    timeGrid,
  );
  editor.append(time);
  for (const [key, text] of Object.entries(timingLabels)) {
    const input = field(timeGrid, text, el("input"));
    input.type = "number";
    input.step = "any";
    input.min = 0;
    input.max = 86400;
    input.value = p.machine.timing?.[key] ?? "";
    delays.push([key, input]);
  }
  const spindleData = el("input");
  spindleData.type = "hidden";
  const serializedHeads=m=>JSON.stringify(Object.fromEntries(Object.keys(spindleTitles).map(k=>[k,m[k]])));
  spindleData.value = serializedHeads(p.machine);
  editor.append(spindleData);
  const headButton = el("button","主軸頭形狀");
  headButton.type="button";
  headButton.onclick=()=>spindleEditor({...JSON.parse(spindleData.value),model:p.machine.model},draft=>{
    spindleData.value=serializedHeads(draft);
    spindleData.dispatchEvent(new Event("input",{bubbles:true}));
  });
  editor.append(headButton);
  const editable = ["bodies", "collision_pairs", "fixture_clearance_bodies", "macros",
    "tool_changer", "excluded_pairs", "require_complete_pairs", "virtual_plc", "near_mm"];
  extras.value = JSON.stringify(
    Object.fromEntries(
      editable.filter((k) => k in p.machine).map((k) => [k, p.machine[k]]),
    ),
    null,
    2,
  );
  const advanced=el("details");
  advanced.append(el("summary","進階 JSON"));
  hardware.append(advanced);
  field(advanced, "機件、干涉檢查配對與 NC 巨集 JSON", extras);
  advanced.append(el("p", "在 fixture_clearance_bodies 填入要與場景治具檢查間隙的機件 ID。治具固定座等原本會接觸的機件可省略。"));
  const codes = el("textarea");
  codes.rows = 3;
  codes.value = JSON.stringify(p.m_codes, null, 2);
  field(advanced, "裝夾 M 碼動作 JSON", codes);
  const components=el("button","機件、碰撞與控制訊號");
  components.type="button";
  components.onclick=()=>{
    try{
      const draft=JSON.parse(extras.value), actions=JSON.parse(codes.value);
      if(!draft||!Array.isArray(actions)||!["bodies","collision_pairs","macros"].every(k=>Array.isArray(draft[k])))
        throw Error(uiText("機台組件欄位無效。"));
      machineComponentsEditor(draft,actions,dialect.value,(m,c)=>{
        const saved=[extras.value,codes.value];
        extras.value=JSON.stringify(m,null,2);
        codes.value=JSON.stringify(c,null,2);
        try{collect();}catch(e){[extras.value,codes.value]=saved;throw e;}
        extras.dispatchEvent(new Event("input",{bubbles:true}));
      });
    }catch(e){status.textContent=e.message;}
  };
  editor.append(components);
  const opts = el("details");
  opts.append(el("summary", "後處理輸出與機台行為"),settingGuide("post"));
  editor.append(opts);
  const values = [];
  for (const [k, s] of Object.entries(fields)) {
    if (
      s["x-scope"] !== "machine" ||
      k.startsWith("max_") ||
      (s["x-axis"] && !machines[p.architecture].axes.includes(s["x-axis"])) ||
      (s["x-modes"] &&
        !s["x-modes"].some((m) => machines[p.architecture].modes.includes(m)))
    )
      continue;
    const input = field(opts, s.title, el(s.enum ? "select" : "input"));
    if (s.enum)
      choices(
        input,
        s["x-labels"] || Object.fromEntries(s.enum.map((v) => [v, v])),
        p.options[k] ?? s.default,
      );
    else {
      input.type = "number";
      input.step = "any";
      input.value = p.options[k] ?? s.default;
    }
    values.push([k, input, s]);
  }
  function collect() {
    const q = structuredClone(p);
    q.name = name.value.trim();
    q.post = dialect.value;
    q.machine.max_spindle_rpm = rpm.valueAsNumber;
    q.machine.max_cutting_feed_mm_min = feed.valueAsNumber;
    for (const [input, set] of hardwareFields)
      set(q.machine, input.valueAsNumber);
    if (p.machine.layout || layout.value !== "moving_spindle")
      q.machine.layout = layout.value;
    if (tcp && tcp.value !== "cam_axes") q.machine.tcp = tcp.value;
    else delete q.machine.tcp;
    if (cap.value) q.machine.magazine_capacity = cap.valueAsNumber;
    else delete q.machine.magazine_capacity;
    const timing = Object.fromEntries(
      delays
        .filter(([, input]) => input.value !== "")
        .map(([key, input]) => [key, input.valueAsNumber]),
    );
    if (Object.keys(timing).length || p.machine.timing)
      q.machine.timing = timing;
    const extra = JSON.parse(extras.value);
    if (
      !extra ||
      Array.isArray(extra) ||
      typeof extra !== "object" ||
      Object.keys(extra).some((k) => !editable.includes(k))
    )
      throw Error("機台組件欄位無效。");
    for (const k of editable) delete q.machine[k];
    for(const key of Object.keys(spindleTitles))delete q.machine[key];
    Object.assign(q.machine, extra, JSON.parse(spindleData.value));
    q.m_codes = JSON.parse(codes.value);
    for (const [k, input, s] of values) {
      const v = s.enum ? input.value : input.valueAsNumber;
      if (v === s.default) delete q.options[k];
      else q.options[k] = v;
    }
    return checkProfile(q);
  }
  const controls = [...editor.querySelectorAll("input,select,textarea")];
  const pending = pendingProfileEdits.get(p);
  if (pending)
    controls.forEach((c, i) => {
      c.value = pending[i];
    });
  let dirty = !!pending;
  editor.addEventListener("input", () => {
    dirty = true;
    pendingProfileEdits.set(
      p,
      controls.map((c) => c.value),
    );
    status.textContent = "機台設定檔有尚待儲存的修改。";
  });
  const actions = el("div", undefined, "row actions");
  editor.append(actions);
  action(actions, "儲存機台設定檔", async () => {
    const q = collect();
    if (machineLibrary.profiles.some((v) => v.id !== q.id && v.name === q.name))
      throw Error("機台名稱已存在。");
    const rows = saved
      ? machineLibrary.profiles.map((v) => (v.id === q.id ? q : v))
      : [...machineLibrary.profiles, q];
    await storeMachines(rows, machineLibrary.defaultId);
    if (profileBinding.get(config) === q.id) {
      remember();
      config = machineSetup(q);
      remember();
    }
    profileDraft = q;
    render();
    note("已儲存「" + q.name + "」。");
  });
  action(actions, "匯出機台設定檔", () => {
    const q = collect();
    downloadText(
      q.name + ".machine.json",
      JSON.stringify(q, null, 2),
      "application/json",
    );
  });
  if (!saved) return;
  action(actions, "設為新專案預設機台", async () => {
    if (dirty) throw Error("請先儲存機台設定檔。");
    await storeMachines(machineLibrary.profiles, saved.id);
    remember();
    config = machineSetup(saved);
    remember();
    render();
    note("新專案將使用「" + saved.name + "」。");
  });
  action(actions, "套用已存機台至目前零件", async () => {
    if (dirty) throw Error("請先儲存機台設定檔。");
    const ticket = partTicket,
      draft = structuredClone(partDraft);
    assignMachine(draft, saved);
    await refreshNativeMachineTravel(draft);
    await validateWorkpiece(draft);
    if (!editor.isConnected || ticket !== partTicket) return;
    openPart(draft, partSelected);
    note("已套用機台「" + saved.name + "」。");
  });
  action(actions, "刪除機台設定檔", async () => {
    if (
      !confirm(
        uiText("從機台庫刪除「{name}」？已儲存零件保有自己的機台設定。",{name:saved.name}),
      )
    )
      return;
    await storeMachines(
      machineLibrary.profiles.filter((v) => v.id !== saved.id),
      machineLibrary.defaultId === saved.id ? null : machineLibrary.defaultId,
    );
    profileDraft = null;
    render();
  });
}
