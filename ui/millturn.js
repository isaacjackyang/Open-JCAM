let turnEvents = structuredClone(CAM_TURN.events);
function turnView(content) {
  const run = el("button", "檢查交接", "primary"),
    save = el("button", "儲存交接專案"),
    bar = el("div", undefined, "row actions");
  bar.append(run, save);
  save.disabled = true;
  for (const [model, label] of [["xzc", "載入 XZC 車銑範例"], ["xyzc", "載入 XYZC 車銑範例"]]) {
    const sample = el("button", label);
    sample.onclick = () => {
      remember();
      config = structuredClone(CAM_TURN_SETUP);
      config.machine = model;
      turnEvents = structuredClone(CAM_TURN.events);
      render();
    };
    bar.append(sample);
  }
  content.append(bar, el("p", "此頁獨立檢查交接事件。要核對目前工件的實際程式段，請到「輸出」選「檢視車銑程式」。"));
  if (!["xzc","xyzc"].includes(config.machine)) {
    run.disabled = save.disabled = true;
    content.append(
      el(
        "p",
        "選擇 XZC 或 XYZC 車銑複合機或載入範例，檢查主軸、C 軸、刀塔與機台 M 碼的工序交接。",
      ),
    );
    return;
  }
  const stateNames = {
    idle: "待機",
    turning: "主軸車削",
    c_servo: "C 軸伺服",
    c_index: "C 軸已定位",
    c_clamped: "C 軸已夾緊",
    live_index: "定位動力刀",
    live_interp: "插補動力刀",
  };
  const names = {
    load_tool: "裝刀",
    start_main: "啟動工件主軸",
    cut_turn: "車削",
    retract: "退至淨空位置",
    stop_main: "停止工件主軸",
    engage_c: "C 軸接管",
    index_c: "C 軸分度",
    clamp_c: "夾緊 C 軸",
    start_live_index: "啟動定位動力刀",
    cut_index: "定位銑削",
    stop_live_index: "停止定位動力刀",
    unclamp_c: "鬆開 C 軸",
    start_live_interp: "啟動插補動力刀",
    cut_contour: "C 軸輪廓插補",
    stop_live_interp: "停止插補動力刀",
    release_c: "釋放 C 軸",
    begin_aux: "取得機台資源",
    finish_aux: "確認機台動作",
  };
  const table = el("table", undefined, "turn-log"),
    scroll = el("div"),
    details = el("details"),
    summary = el("summary", "編輯工序事件（JSON）"),
    input = el("textarea");
  scroll.style.overflowX = "auto";
  scroll.append(table);
  content.append(
    el("p", "驗證退刀、換刀、工件主軸與 C 軸互鎖，以及已登錄的 M 碼完成條件。"),
    scroll,
    details,
  );
  input.rows = 12;
  input.value = JSON.stringify(turnEvents, null, 2);
  input.style.width = "100%";
  input.setAttribute("aria-label", "車銑工序事件");
  details.append(summary, input);
  let revision = 0;
  const view = computeToken;
  function snapshot() {
    const pick = (row, keys) =>
      Object.fromEntries(keys.map((k) => [k, row[k]]));
    return {
      machine: config.machine,
      tools: config.tools
        .filter((t) =>
          ["turn_insert", "live_axial", "live_radial"].includes(t.type),
        )
        .map((t) => pick(t, ["id", "type", "slot", "remaining_min"])),
      m_codes: config.m_codes.map((m) =>
        pick(m, ["action", "code", "phase", "completion", "signal", "mutex"]),
      ),
      events: JSON.parse(input.value),
    };
  }
  input.oninput = () => {
    revision++;
    table.replaceChildren();
    save.disabled = true;
  };
  run.onclick = async () => {
    const rev = ++revision;
    save.disabled = true;
    try {
      const project = snapshot(),
        out = await nativeCall("audit", project);
      if (view !== computeToken || rev !== revision) return;
      turnEvents = project.events;
      table.replaceChildren();
      const h = el("tr");
      for (const t of ["步驟", "動作", "完成狀態", "裝刀", "C 角度", "淨空"])
        h.append(el("th", t));
      table.append(h);
      for (const e of out.timeline) {
        const row = el("tr");
        for (const cell of [
          e.event,
          names[e.action],
          stateNames[e.state],
          e.tool ?? "—",
          e.c_deg === null ? "—" : e.c_deg + "°",
          e.clearance ? "已退刀" : "加工中",
        ])
          row.append(el("td", String(cell)));
        table.append(row);
      }
      save.disabled = false;
      note("已通過 " + out.timeline.length + " 個虛擬事件的交接檢查。");
    } catch (e) {
      if (view === computeToken && rev === revision) {
        table.replaceChildren();
        save.disabled = true;
        note(e.message, true);
      }
    }
  };
  save.onclick = () =>
    downloadText(
      "Open-JCAM.sequence.json",
      JSON.stringify(snapshot(), null, 2),
      "application/json",
    );
  run.click();
}
