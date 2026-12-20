// Display the engine verdict independently of request completion and of export permissions.
const inspectionVerdicts = {
  passed:"已檢查項目通過", limited:"檢查範圍有限", collision:"偵測到干涉",
  overtravel:"軸超程", undecided:"待確認", readback_failed:"NC 回讀未通過",
};
const inspectionEventLabels = {
  overtravel:"軸超程", channel_contact:"跨通道接觸", component_contact:"包絡干涉",
  turning_contact:"車削碰撞", undecided:"待確認", missing_data:"檢查資料不完整",
  plc_interlock:"虛擬 PLC 互鎖", incomplete_pairs:"未指定的配對", unsupported_machine_actions:"未驗證機台動作",
};
const inspectionGaps = {
  machine_pairs:"機件配對", unpaired_components:"未配對構件", spindle_head:"主軸頭",
  spindle_target:"主軸檢查目標", travel:"軸行程", headstock:"夾頭側主軸箱", chuck:"夾頭",
  workpiece_envelopes:"刀具組件與工件干涉",
  incomplete_pairs:"未指定的配對", excluded_pairs:"已排除的配對", unsupported_machine_actions:"未驗證機台動作",
};
function machineIssueLabel(hit) {
  if(hit.state==="plc_interlock") {
    const reasons={missing_response:"未設定回應",wrong_input:"輸入腳位不符",wrong_level:"輸入電位不符",timeout:"等待逾時"};
    const observed=hit.response?" → P"+hit.response.input+" = "+hit.response.level:"";
    return [uiText("虛擬 PLC 互鎖"),hit.action,uiText(reasons[hit.reason]),"P"+hit.input+" = "+hit.level+observed,
      (hit.response?.delay_s??"—")+" / "+hit.timeout_s+" s"].join(" · ");
  }
  if(hit.state==="incomplete_pairs") return uiText("未指定的配對")+" ("+hit.missing_count+") · "+hit.first_missing.join(" / ");
  if(hit.state==="unsupported_machine_actions") return uiText("未檢查換刀與 PLC 時序。");
  if(hit.state==="changer_contact") return [uiText("換刀臂")+" / "+hit.pair[1],
    uiText("第 {n} 段",{n:hit.segment}),hit.offset_s.toFixed(3)+" s"].join(" · ");
  return "";
}
function machineAuditInfo(host,audit) {
  if(!audit)return;
  for(const [key,title] of [["missing_pairs","未指定的配對"],["excluded_pairs","已排除的配對"]]){
    const pairs=audit[key];
    if(!pairs?.length)continue;
    const info=el("details");
    info.append(el("summary",uiText(title)+" ("+pairs.length+")"),uiVerbatim(el("p",pairs.map(p=>p.join(" / ")).join("、"))));
    host.append(info);
  }
  if(audit.not_checked)host.append(el("p","未檢查換刀與 PLC 時序。","sim-unchecked"));
  const arm=audit.tool_changer,plc=audit.virtual_plc;
  if(arm){
    host.append(el("p",uiText("換刀 {n} 次，單次 {seconds} 秒",{n:arm.changes.length,seconds:arm.cycle_s.toFixed(3)})));
    if(arm.near.length)host.append(el("p",uiText("換刀臂近接")+" · "+arm.near.map(h=>h.op+" / "+h.pair[1]+" ≤ "+h.threshold_mm+" mm").join("、"),"sim-unchecked"));
  }
  if(plc){
    const list=el("details");
    list.append(el("summary",uiText("虛擬 PLC 等待 {n} 次，合計 {seconds} 秒",{n:plc.count,seconds:plc.total_wait_s.toFixed(3)})));
    for(const w of plc.waits)list.append(uiVerbatim(el("p",w.op+" · NC "+w.line+" · "+(machineIssueLabel(w)||w.action+" · P"+w.input+" = "+w.level+" · "+w.wait_s+" s"))));
    host.append(list);
  }
  host.append(el("p","換刀臂與 PLC 僅檢查設定的包絡與訊號。實機伺服與 PLC 動態尚待校驗。","editor-hint"));
}
function inspectionCounts(events) {
  const entries = Object.entries(events.counts);
  return entries.length ? entries.map(([key,n])=>uiText("{n} 個{type}",{n,type:uiText(inspectionEventLabels[key] ?? key)})).join(" · ") : uiText("未發現事件");
}
async function withCheckedNc(summary, nc, lines) {
  // File and localhost runs expose Web Crypto. In an opaque embedded page leave the digest absent.
  const digest = globalThis.crypto?.subtle && await crypto.subtle.digest("SHA-256", new TextEncoder().encode(nc));
  return {...summary, nc_sha256:digest ? Array.from(new Uint8Array(digest), b=>b.toString(16).padStart(2,"0")).join("") : null,
    readback:{status:"matched",lines,differences:[]}};
}
function inspectionCard(data, {revision, jumpSample, jumpLine} = {}) {
  const {events,scope,readback}=data;
  const card=el("section",undefined,"inspection-card");
  card.dataset.verdict=data.verdict;
  card.dataset.readback=readback.status;
  const title=el("h3","輸出摘要");
  title.append(el("span",inspectionVerdicts[data.verdict] ?? "待確認"));
  card.append(title);
  const facts=el("dl");
  card.append(facts);
  function row(label, text) {
    const value=el("dd");
    value.append(uiVerbatim(el("span",text)));
    facts.append(el("dt",label),value);
    return value;
  }
  const id=revision?.number ? revision.id+" #"+revision.number : uiText("目前版本");
  row("工件版本",[data.name,id,data.project_sha256.slice(0,12),uiText("{n} 道工序",{n:data.operations.length})].filter(Boolean).join(" · "));
  const ncLabels={not_checked:"尚未回讀", matched:"回讀一致", rejected:"回讀失敗", different:"與刀路不同", warning:"回讀有警示"};
  const difference=readback.differences?.[0];
  const nc=row("NC 一致性",[uiText(ncLabels[readback.status]),readback.lines && uiText("{n} 行",{n:readback.lines}),
    readback.difference_count && uiText("{n} 處不同",{n:readback.difference_count}), difference?.operation,
    difference?.reason==="different arc direction"?uiText("圓弧方向不同"):difference?.reason].filter(Boolean).join(" · "));
  const first=events.first;
  const details=[data.plan_collisions && !events.count ? uiText("NC 重播未發現碰撞") : inspectionCounts(events),
    events.count>events.listed && uiText("共 {n} 筆，保留 {m} 筆明細",{n:events.count,m:events.listed}),
    data.plan_collisions && uiText("原始刀路有 {n} 處碰撞。",{n:data.plan_collisions}),first?.op ?? first?.operation,
    first?.channel && "CH"+first.channel,first?.axis,first && (machineIssueLabel(first)||first.pair?.join(" / ")),first?.kind].filter(Boolean);
  const hits=row("檢查結果",details.join(" · "));
  function jump(host,label,action){
    const button=el("button",label);
    button.type="button";button.onclick=action;host.append(button);
  }
  if(jumpSample && Number.isInteger(first?.sample))jump(hits,uiText("跳至軌跡位置 {n}",{n:first.sample}),()=>jumpSample(first.sample));
  for(const [entry,host] of [[difference,nc],[first,hits]]){
    if(jumpLine && entry?.line>0)jump(host,uiText("跳至 NC 第 {line} 行",{line:entry.line}),()=>jumpLine(entry.line));
  }
  const gaps=scope.not_checked.map(key=>uiText(inspectionGaps[key] ?? key));
  const uncovered=scope.operations?.filter(op=>!op.workpiece_envelopes?.length).map(op=>op.op) ?? [];
  if(uncovered.length)gaps.push(uncovered.join(" / "));
  if(scope.unpaired_components?.length)gaps.push(scope.unpaired_components.join(", "));
  row("檢查範圍",[uiText("僅供虛擬驗證"), scope.pairs && uiText("已檢查 {n} 組配對",{n:scope.pairs.length}),
    gaps.length && uiText("未檢查項目包含 {items}",{items:gaps.join(", ")})].filter(Boolean).join(" · "));
  const more=el("details");
  more.append(el("summary","工序與檔案指紋"));
  for(const op of scope.spindle?.operations ?? []){
    if(op.head)more.append(uiVerbatim(el("p",op.op+" · "+op.head+(op.target?" → "+op.target:""))));
  }
  for(const line of [data.operations.join(" / "),"Open-JCAM "+data.engine,
    "Project SHA-256 "+data.project_sha256,
    data.project_content_sha256!==data.project_sha256 && "Content SHA-256 "+data.project_content_sha256,
    "Recipes SHA-256 "+data.recipes_sha256,
    data.nc_sha256 && "NC SHA-256 "+data.nc_sha256]){
    if(line)more.append(uiVerbatim(el("p",line)));
  }
  const save=el("button","下載檢查摘要");
  save.type="button";
  save.onclick=()=>downloadText((data.name || data.kind)+".inspection.json", JSON.stringify(revision ? {...data,revision} : data,null,2),"application/json");
  more.append(save);card.append(more);
  return card;
}
