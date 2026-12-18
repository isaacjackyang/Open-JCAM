// Display the engine verdict independently of request completion and of export permissions.
const inspectionVerdicts = {
  passed:"已檢查項目通過", limited:"檢查範圍有限", collision:"偵測到干涉",
  overtravel:"軸超程", undecided:"待確認", readback_failed:"NC 回讀未通過",
};
const inspectionEventLabels = {
  overtravel:"軸超程", channel_contact:"跨通道接觸", component_contact:"包絡干涉",
  turning_contact:"車削碰撞", undecided:"待確認", missing_data:"檢查資料不完整",
};
const inspectionGaps = {
  machine_pairs:"機件配對", unpaired_components:"未配對構件", spindle_head:"主軸頭",
  spindle_target:"主軸檢查目標", travel:"軸行程", headstock:"夾頭側主軸箱", chuck:"夾頭",
  workpiece_envelopes:"刀具組件與工件干涉",
};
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
    first?.channel && "CH"+first.channel,first?.axis,first?.pair?.join(" / "),first?.kind].filter(Boolean);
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
