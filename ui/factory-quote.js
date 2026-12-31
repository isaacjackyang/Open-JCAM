// Restore inputs only. The next program replay supplies stock, tool usage,
// setup counts and eligibility. Saved offer figures are never authoritative.
function factoryResumeQuote(saved,grade){
  const quote=factoryQuoteDefaults();
  if(!saved||typeof saved!=="object")return quote;
  const keys=["target_pct","step","fixture_cost","fixture_batches","fixture_per_setup","tool_price","life_min"];
  if(grade)keys.push("density","kg_rate");
  for(const key of keys)if(Object.hasOwn(saved,key)&&(Number.isFinite(saved[key])||saved[key]===null))
    quote[key]=saved[key];
  if(grade&&Array.isArray(saved.tools)){
    const seen=new Set();
    for(const t of saved.tools.slice(0,2048)){
      if(typeof t?.id!=="string"||typeof t.cutter!=="string"||!Number.isFinite(t.diameter)||t.diameter<=0)continue;
      const {id,cutter,diameter}=t,key=JSON.stringify([id,cutter,diameter]);
      if(seen.has(key))continue;
      seen.add(key);
      const item={id,cutter,diameter};
      for(const k of ["tool_price","life_min"])if(Number.isFinite(t[k]))item[k]=t[k];
      if(item.tool_price!=null||item.life_min!=null)quote.tools.push(item);
    }
  }
  return quote;
}
function factoryQuoteFields(c,state,helpers,changed){
  const {add,field,fields,line,fmt}=helpers,{order:o}=state,q=o.quote;
  const scope=factoryQuoteScope(state);
  if(scope.length){
    const label=add(c,"label",undefined,"fac-check");
    const confirm=add(label,"input");
    confirm.type="checkbox";confirm.dataset.field="confirm_scope";
    confirm.checked=!!state.quoteScopeConfirmed;
    confirm.onchange=()=>{state.quoteScopeConfirmed=confirm.checked;changed();};
    add(label,"span",uiText("確認本次報價範圍")+" · "+scope.map(s=>uiText(s)).join(" "));
  }
  const batch=add(c,"div",undefined,"fac-fields fac-quote-inputs");
  let linked=o.qty===o.good_qty;
  field(batch,"投料件數",o,"qty","number",()=>{
    if(linked){o.good_qty=o.qty;delivered.value=o.qty??"";}
    changed();
  });
  const delivered=field(batch,"合格交貨件數",o,"good_qty","number",()=>{
    linked=o.good_qty===o.qty;changed();
  });
  const target=field(batch,"目標毛利率 %",q,"target_pct","number",changed);
  target.min=0;target.max=99.99;
  field(batch,"單價進位／元",q,"step","number",changed);
  field(batch,"客戶出價／件（選填）",o,"price","number",changed);
  line(c,"合格件成本 ÷（1 − 目標毛利率），再向上進位。交貨件數預設跟隨投料，可改為預期良品數。");
  const rates=fields(c,q,[["kg_rate","材料／公斤"],["density","密度 g/cm³"],["tool_price","通用刀價／支"],["life_min","預期總壽命 min"]],changed);
  const known=state.report?.cost?.quote?.nominal_density;
  rates.querySelector('[data-field=density]').placeholder=known?uiText("自動 {n}",{n:fmt(known)}):uiText("待核對");
  const more=add(c,"details");
  more.open=o.material!=null||o.wear!=null||q.tools.length>0;
  add(more,"summary","指定每件材料或刀耗金額、逐刀調整");
  line(more,"直接指定每件金額會取代該項估算，清空可恢復自動計費。逐刀欄位留白沿用通用值。");
  fields(more,o,[["material","每件材料費"],["wear","每件刀耗"]],changed);
  const seen=new Set();
  for(const plan of state.plans)for(const {id,cutter,diameter} of plan.result?.strategy?.tools??[]){
    const key=JSON.stringify([id,cutter,diameter]);
    if(seen.has(key))continue;
    seen.add(key);
    const t=q.tools.find(t=>t.id===id&&t.cutter===cutter&&t.diameter===diameter)??{id,cutter,diameter};
    const grid=add(more,"div",undefined,"fac-fields fac-tool-price");
    uiVerbatim(add(grid,"strong",id+" · "+cutter+" Ø"+fmt(diameter)));
    for(const [k,label] of [["tool_price","刀價／支"],["life_min","預期總壽命 min"]]){
      const input=field(grid,label,t,k,"number",()=>{
        if(t.tool_price==null&&t.life_min==null)q.tools=q.tools.filter(x=>x!==t);
        else if(!q.tools.includes(t))q.tools.push(t);
        changed();
      });
      input.dataset.field=k+"_"+seen.size;
      input.dataset.toolrate=k;
    }
  }
  const fixtures=fields(c,q,[["fixture_cost","治具製作費"],["fixture_batches","預計分攤批數"],["fixture_per_setup","每道裝夾耗材／批"]],changed);
  field(fixtures,"外包與其他費／批",o,"extra","number",changed);
  add(c,"h4","機台與人工作業");
  fields(c,o,[["rate","機台費率／小時"],["setup_min","整批架機 min"],["load_s","每件裝卸 s"],["flip_s","每次翻面找正 s"],
    ["measure_s","每件量測占機 s"],["actual_min","本批實測 min"]],changed);
  line(c,"換刀按各支程式的實際換刀指令計次。裝卸時間請排除換刀、翻面與量測。");
  line(c,"可在孔群與圖面的設備庫儲存常用費率。請核對治具分攤與外包費，預設為零。");
  const lib=state.library,profile=lib.collection.profiles.find(p=>p.id===lib.id);
  if(profile&&!state.demo&&!lib.pending&&!lib.error&&profile.material===state.meta.material){
    helpers.button(c,uiText("儲存費率到「{name}」",{name:profile.name}),async()=>{
      const pricing=factoryPricingValues(o);
      if(!state.meta.material){delete pricing.density;delete pricing.kg_rate;}
      const profiles=lib.collection.profiles.map(p=>p.id===lib.id?
        {...p,pricing,handling:factoryHandlingValues(o),rate:o.rate??null}:p);
      lib.collection=await factoryLibraryIO({...lib.collection,profiles});
      lib.appliedPricing=pricing;
      return factorySessionLibrary?"目前僅能暫存設備，請匯出備份。":"已儲存費率，後續新零件會沿用。";
    }).dataset.equipment="rates";
  }
}
function factoryQuotePanel(host,report,state,helpers,apply){
  const {add,line,button,row,fmt}=helpers,cost=report?.cost,q=cost?.quote;
  host.replaceChildren();
  if(!q){
    line(host,"請先完成方案與程式回讀，才能計算建議報價。","fac-alert");
    return;
  }
  const panel=add(host,"section",undefined,"fac-card fac-offer"),offer=q.offer;
  const money=factoryMoney;
  panel.dataset.quote=offer?"ready":"hold";
  const title=row(panel);
  add(title,"strong",uiText("方案 {n}",{n:state.choice+1})+"  ·  "+uiText("未稅估價")+"  /  TWD");
  if(state.demo)add(title,"small","範例採用虛擬機台、刀具與假設費率。");
  factoryCalibrationNote(panel,cost,helpers);
  if(offer){
    const key=add(panel,"div",undefined,"fac-quote-kpi");
    for(const [k,label,value] of [
      ["unit","建議未稅單價",money(offer.unit)],
      ["total","未稅總額",money(offer.total)],
      ["gross","本批預估毛利",money(offer.gross)],
      ["pct","進位後毛利率",money(offer.pct)+"%"]]){
      const cell=add(key,"div");
      add(cell,"span",label);add(cell,"b",value).dataset.offer=k;
    }
    const actions=row(panel);
    button(actions,"下載客戶報價草稿",()=>{
      const now=new Date(),date=new Date(now.getTime()-now.getTimezoneOffset()*60000).toISOString().slice(0,10);
      const {drawing,revision,material}=state.meta;
      const {qty,unit,total}=offer;
      const scope=factoryQuoteScope(state).map(s=>uiText(s)).join(" ");
      downloadText("Open-JCAM-quote.html",factoryQuoteSheet({drawing,revision,material,qty,unit,total,date,scope,currency:"TWD"}),"text/html");
    },"primary").dataset.offer="download";
    if(state.order.price!==offer.unit)
      button(actions,"採用建議單價",()=>apply(offer.unit)).dataset.offer="apply";
    add(actions,"span",uiText("交貨 {n} 件 · 每件成本 {unit} 元",{n:fmt(offer.qty),unit:money(cost.unit)}));
    if(q.target_delta!=null){
      const loss=q.target_delta<-.000001;
      const delta=Math.abs(q.target_delta)<.000001?uiText("達到目標毛利率"):
        uiText(loss?"距目標尚差 {n} 元／批":"超出目標 {n} 元／批",{n:money(Math.abs(q.target_delta))});
      line(panel,uiText("按現有單價毛利率 {pct}% · {delta}",{pct:money(q.customer_pct),delta}),loss?"fac-alert":"fac-ok");
    }
  }else{
    const reasons=(report.strategies?.rows[state.choice]?.issues??[]).map(factoryStrategyIssue);
    if(factoryQuoteScope(state).length&&!state.quoteScopeConfirmed)reasons.push(uiText("確認本次報價範圍"));
    if(!q.material_id)reasons.push(uiText("材料待確認"));
    if(!q.material_override){
      if(!q.density)reasons.push(uiText("密度 g/cm³"));
      if(q.kg_rate==null)reasons.push(uiText("材料／公斤"));
    }
    if(!q.wear_override&&q.wear_each==null)reasons.push(uiText("刀價與預期總壽命"));
    if(q.target_pct==null)reasons.push(uiText("目標毛利率 %"));
    if(q.step==null)reasons.push(uiText("單價進位／元"));
    if(cost.total===0)reasons.push(uiText("整批成本須大於零"));
    for(const k of cost.missing)reasons.push(uiText(k));
    line(panel,uiText("暫不報價 · {items}",{items:reasons.join("、")}),"fac-alert");
  }
  const list=add(panel,"div",undefined,"fac-costs");
  for(const [k,label,value] of [
    ["material","材料",q.material_batch],["machine","加工",q.machine_batch],["wear","刀耗",q.wear_batch],
    ["fixture","治具",q.fixture_batch],["extra","外包與其他",q.extra_batch],["batch","整批成本",cost.total]]){
    const cell=add(list,"div");
    add(cell,"span",label);add(cell,"b",money(value)).dataset.expense=k;
  }
  const details=add(panel,"details");
  add(details,"summary",[q.material_id,q.material_override?uiText("材料費已指定"):uiText("毛坯 {n} kg／件",{n:fmt(q.kg)}),
    q.wear_override?uiText("刀耗已指定"):uiText("{n} 支刀",{n:q.tools.length}),uiText("成本明細")].filter(Boolean).join(" · "));
  if(!q.material_override)line(details,uiText("首面毛坯 {v} mm³ × 密度 {d} g/cm³ ÷ 1,000,000 × {rate} 元／kg ＝ {n} 元／件",
    {v:fmt(q.volume_mm3),d:fmt(q.density),rate:money(q.kg_rate),n:money(q.material_each)}));
  line(details,uiText("整批占機 {n} 分鐘 × {rate} 元／小時 ÷ 60",{n:fmt(cost.total_s==null?null:cost.total_s/60),rate:money(state.order.rate)}));
  if(!q.wear_override)for(const t of q.tools){
    const label=uiText("切削 {n} min × {price} 元 ÷ {life} min ＝ {cost} 元／件",
      {n:fmt(t.minutes),price:money(t.tool_price),life:fmt(t.life_min),cost:money(t.cost)});
    uiVerbatim(line(details,t.id+" · "+t.cutter+" Ø"+fmt(t.diameter)+" · "+label));
  }
  line(details,uiText("治具分攤 {n} 元，加上 {count} 道裝夾耗材共 {amount} 元。",{n:money(q.fixture_amortized),count:q.setups,amount:money(q.fixture_setups)}));
}
