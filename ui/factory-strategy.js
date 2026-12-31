// Pricing consumes only a freshly replayed chain's compact timing and
// collision summary. Imported economic results are never reused as evidence.
function factoryQuoteScope(state){
  const limited=[];
  if(state.blank?.kind!=="box")limited.push("僅含孔加工，未含外形與修面。");
  if(state.groups.some(g=>g.rule.kind!=="omit"&&g.holes.some(h=>!h.through)))
    limited.push("盲孔按鑽尖深度估算，未含全徑深度修整與平底。");
  if(state.groups.some(g=>g.rule.kind==="omit"))limited.push("已排除的孔群不在本次報價內。");
  return limited;
}
function factoryStrategyInput(state){
  const {plans,choice,groups,scan}=state;
  return {
    active:choice,material_id:state.meta?.material??"",strategies:plans.map(r=>r.result?.verified?r.result.strategy:null),
    ...(state.feedback?.data?.decisions?.length?{calibrations:plans.map(r=>factoryCalibration(state,r))}:{}),
    quote_scope_confirmed:!factoryQuoteScope(state).length||!!state.quoteScopeConfirmed,
    complete_intent:groups.every(g=>!factoryIssue(g))&&!(scan.unresolved?.length)&&
      scan.setups.every(s=>!s.pockets?.length)&&!state.library?.pending
  };
}
function factoryGroupSpots(ops){
  const out=[],byTool=new Map();
  for(const op of ops){
    if(op.job.method!=="spot")continue;
    const key=JSON.stringify([op.setup,op.tool]);
    if(!byTool.has(key))byTool.set(key,[]);
    byTool.get(key).push(op);
  }
  for(const op of ops){
    if(op.job.method!=="spot"){out.push(op);continue;}
    const key=JSON.stringify([op.setup,op.tool]);
    for(const spot of byTool.get(key)??[])out.push(spot);
    byTool.delete(key);
  }
  const changes=list=>list.filter((op,i)=>!i||op.setup!==list[i-1].setup||op.tool!==list[i-1].tool).length;
  return changes(out)<changes(ops)?out:null;
}
// The demonstration uses a dedicated, already squared plate and a virtual
// machine. Nothing is inferred from or copied to a user's equipment library.
function factoryProfitDemo(state){
  const {source,guard,blank,meta}=state;
  blank.kind="current";
  source.machine.bodies=[{id:"bed",frame:"table",min_mm:[-100,-100,-80],max_mm:[210,170,-40]}];
  source.machine.collision_pairs=[["holder","bed"]];
  source.machine.spindle_head={sections:[{shape:"round",size_mm:[64,88],length_mm:100}]};
  source.machine.timing={tool_change_s:6,spindle_start_s:2,spindle_stop_s:1,sync_engage_s:.5,tap_reverse_s:1};
  source.inspection_stock={min_mm:[0,0,-12],max_mm:[100,64,0],pitch_mm:.5};
  source.setups=state.scan.setups.map(({id,model_origin_mm,model_axes},i)=>({
    id,model_origin_mm,model_axes,wcs:54+i,origin_mm:[0,0,0],escape:"Z"
  }));
  guard.clamps=[
    {id:"C1",side:"both",min_mm:[-10,-12,-35],max_mm:[110,0,-8]},
    {id:"C2",side:"both",min_mm:[-10,64,-35],max_mm:[110,76,-8]}
  ];
  meta.datum=uiText("範例已修方板料，靠兩側定位");
  state.profitDemo=true;
}
function factoryStrategyIssue(key){
  return uiText(({scope:"機件檢查缺項",near:"近接待覆核",guard:"裝夾或間隙未通過",
    intent:"加工要求不完整",blocked:"程式未通過回讀",shank:"刀桿直徑待核對"})[key]??"檢查不完整");
}
function factoryMoney(n){
  return Number.isFinite(n)?n.toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2}):"—";
}
function factoryStrategySummary(host,report,choice,helpers,apply,demo){
  if(!report?.rows?.length)return;
  const {add,row,line,button,fmt}=helpers;
  const {best,basis,delta,eligible_count:n,rows}=report;
  const win=rows[best],loss=win?.cost?.margin!=null&&win.cost.margin<=0;
  const box=add(host,"section",undefined,"fac-strategy");
  box.dataset.basis=basis;
  if(win)box.dataset.best=best;
  if(!win||loss)box.classList.add("hold");
  const bar=row(box);
  const title=win?(loss?"沒有正毛利方案":basis==="margin"?"預估批次毛利最高":basis==="cost"?"預估批次成本最低":"已排工序時間最短"):
    basis==="incomplete"?"工時缺項，暫不推薦":"防撞或工序待覆核，暫不推薦";
  add(bar,"strong",uiText(title)+(win?" · "+uiText("方案 {n}",{n:best+1}):""));
  if(win){
    const value=basis==="margin"?win.cost.margin:basis==="cost"?win.cost.total:win.cycle_s;
    add(bar,"b",basis==="time"?fmt(value)+" s":factoryMoney(value)+" "+uiText("元／批"));
    if(best!==choice&&!loss)button(bar,"切換至建議方案",()=>apply(best),"primary").dataset.strategy="apply";
    const compare=delta==null?uiText("只有一個方案符合條件"):delta<.000001?uiText("前兩案同值，依時間、換刀及翻面次數排序"):
      basis==="time"?uiText("較次選每件省 {s} 秒",{s:fmt(delta)}):
      uiText("較次選每批省 {c} 元",{c:factoryMoney(delta)});
    line(box,uiText("{n} 案通過比較條件",{n})+" · "+compare);
    const runner=rows.filter(r=>r!==win&&r.eligible).sort((a,b)=>a.cycle_s-b.cycle_s)[0];
    if(runner&&runner.cycle_s>win.cycle_s){
      const gain=uiText("每件省 {s} 秒",{s:fmt(runner.cycle_s-win.cycle_s)});
      const less=[];
      if(runner.flips>win.flips)less.push(uiText("少翻面 {n} 次",{n:runner.flips-win.flips}));
      if(runner.changes>win.changes)less.push(uiText("少換刀 {n} 次",{n:runner.changes-win.changes}));
      line(box,[gain,...less].join(" · "));
    }
    if(loss)line(box,"請覆核報價與成本，最低損失方案僅供比較。");
    if(basis!=="margin"&&!win.cost.quote?.offer)line(box,"缺少完整報價或成本，未推算最高毛利。");
  }else{
    const why=[...new Set(rows.flatMap(r=>r.issues))].map(factoryStrategyIssue);
    if(why.length)line(box,why.join(" · "));
    if(basis==="incomplete")line(box,"請在批量估價補齊未計時動作及翻面時間。");
  }
  if(demo)line(box,"範例採用虛擬機台、刀具與假設費率。");
  line(box,"只比較已排工序，量產仍鎖定。未計入控制器加減速及現場停機。","fac-small");
}
function factoryStrategyRow(host,item,helpers){
  if(!item?.cost)return;
  const {add,line,fmt}=helpers;
  const grid=add(host,"div",undefined,"fac-route-grid");
  const sec=v=>v==null?"—":fmt(v)+" s";
  const money=factoryMoney;
  for(const [label,value,hint] of [
    ["工序時間／件",sec(item.cycle_s),uiText("純運動 {s} 秒",{s:fmt(item.motion_s)})],
    ["換刀／件",item.changes+" "+uiText("次")+" · "+sec(item.change_s),uiText("每批 {c} 元",{c:money(item.change_cost)})],
    ["翻面／件",item.flips+" "+uiText("次")+" · "+sec(item.flip_s),uiText("每批 {c} 元",{c:money(item.flip_cost)})],
    ["整批成本",money(item.cost.total),item.cost.total==null?uiText("已知 {c} 元",{c:money(item.cost.known_cost)}):uiText("占機 {t} 分",{t:fmt(item.cost.total_s/60)})],
    ["預估批次毛利",money(item.cost.margin),uiText("合格件成本 {c}",{c:money(item.cost.unit)})]
  ]){
    const cell=add(grid,"div");
    add(cell,"span",label);add(cell,"b",value);add(cell,"small",hint);
  }
  const offer=item.cost.quote?.offer;
  factoryCalibrationNote(host,item.cost,helpers);
  if(offer)line(host,uiText("目標毛利率 {pct}% · 建議未稅單價 {n} 元",{pct:fmt(item.cost.quote.target_pct),n:money(offer.unit)}));
  if(item.issues.length)line(host,uiText("排除推薦 · {items}",{items:item.issues.map(factoryStrategyIssue).join("、")}),"fac-alert");
  const untimed=Object.entries(item.missing_events).map(([k,n])=>uiText(timingLabels[k]??k)+" × "+n);
  if(untimed.length)line(host,uiText("未計時 · {items}",{items:untimed.join("、")}),"fac-alert");
  if(item.estimated_events)line(host,uiText("已依本批秒數補估 {n} 次機台動作。",{n:item.estimated_events}));
}
