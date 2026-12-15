// A missing machine delay is distinct from an explicitly measured zero seconds.
const timingLabels = {
  tool_change_s: "每次換刀",
  setup_change_s: "每次人工換裝夾",
  spindle_start_s: "主軸啟動",
  spindle_stop_s: "主軸停止",
  sync_engage_s: "每次主軸同步接合",
  tap_reverse_s: "每次剛性攻牙的換向合計",
};
function cycleTimeView(parent, report) {
  if(report.groups){parent.replaceChildren();dualSummary(parent,report);return;}
  const format = (s) =>
    s >= 60
      ? Math.floor(s / 60) + " 分 " + (s % 60).toFixed(1) + " 秒"
      : s.toFixed(1) + " 秒";
  parent.replaceChildren(el("h2", "加工時間估計"));
  parent.append(
    el(
      "strong",
      report.estimated_cycle_s === null
        ? "已知時間小計 " + format(report.known_total_s)
        : "預估整件週期 " + format(report.estimated_cycle_s),
    ),
  );
  const table = el("table", undefined, "turn-log"),
    header = el("tr");
  for (const k of ["工序", "切削", "進刀", "定位／退刀", "換刀", "其他動作"])
    header.append(el("th", k));
  table.append(header);
  parent.append(table);
  const pending = new Map();
  for (const op of report.operations) {
    const row = el("tr");
    row.append(el("td", op.op));
    table.append(row);
    const unknown = op.events.filter((e) => e.seconds === null);
    for (const key of [
      "cutting_s",
      "entry_s",
      "positioning_s",
      "tool_change_s",
      "auxiliary_s",
    ]) {
      const missing = unknown.some((e) =>
        key === "tool_change_s"
          ? e.kind === "machine" && e.id === "tool_change_s"
          : key === "auxiliary_s" &&
            !(e.kind === "machine" && e.id === "tool_change_s"),
      );
      row.append(el("td", format(op[key]) + (missing ? " ＋ 待填" : "")));
    }
    for (const event of unknown) {
      const name =
        event.kind === "macro" ? "M 動作 " + event.id : timingLabels[event.id];
      pending.set(name, (pending.get(name) || 0) + 1);
    }
  }
  if (pending.size)
    parent.append(
      el(
        "p",
        "尚待設定的動作時間：" +
          [...pending].map(([name, n]) => name + " × " + n).join("、"),
      ),
    );
  parent.append(
    el(
      "p",
      "運動依程式進給與旋轉軸速度計算。機台加減速、轉角平滑、進給倍率與臨時停機會影響實際節拍。",
    ),
  );
}
function timingSettings(host, part, button) {
  const s = el("details"),
    grid = el("div", undefined, "grid"),
    fields = [];
  s.append(
    el("summary", "機台動作時間（秒）"),settingGuide("timing"),
    el(
      "p",
      "填入量測或預估值，留白表示時間未知。機台 M 動作的時間含信號等待。",
    ),
    grid,
  );
  host.append(s);
  function add(label, id, value, macro) {
    const l = el("label", label),
      f = el("input");
    f.type = "number";
    f.min = 0;
    f.max = 86400;
    f.step = "any";
    f.placeholder = "待設定";
    f.value = value ?? "";
    l.append(f);
    grid.append(l);
    fields.push({ f, id, macro });
  }
  for (const [id, label] of Object.entries(timingLabels))
    add(label, id, part.machine.timing?.[id], false);
  for (const m of part.machine.macros)
    add("M" + m.code + " · " + m.id, m.id, m.expected_s, true);
  button(s, "套用時間設定並估算", async () => {
    const draft = structuredClone(part),
      rev = partTicket;
    draft.machine.timing = {};
    for (const { f, id, macro } of fields) {
      if (!f.reportValidity()) throw Error("請輸入有效秒數");
      const owner = macro
          ? draft.machine.macros.find((m) => m.id === id)
          : draft.machine.timing,
        key = macro ? "expected_s" : id;
      if (f.value === "") delete owner[key];
      else owner[key] = Number(f.value);
    }
    const report = await nativeCall("estimate-time", draft);
    if (rev !== partTicket || !s.isConnected) return;
    openPart(draft, partSelected);
    cycleTimeView(byId("part-time"), report);
  });
}
