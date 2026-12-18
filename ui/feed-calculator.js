// Match the move kinds emitted by holes, indexed, live and turn_groove
// in recipes.recipe. Entry is a motion category, not a Z-axis override.
function toolpathFeedKind(method) {
  if (["tap","turn_thread"].includes(method)) return "sync";
  if (["ream","bore"].includes(method)) return "holeReturn";
  return ["spot","drill","counterbore","enlarge","peck","chip_break","countersink","plunge_mill",
    "index4","index5","groove_od","groove_id","groove_face","part","live_axial","live_radial"]
    .includes(method) ? "entry" : "cut";
}
function toolpathFeedLimits(machine) {
  const {feed_mm_min,spindle_rpm} = CAM_METHODS.common;
  return {
    rpm:Math.min(spindle_rpm.maximum,machine.max_spindle_rpm ?? Infinity),
    feed:Math.min(feed_mm_min.maximum,machine.linear_rate,machine.max_cutting_feed_mm_min ?? Infinity),
  };
}

// Conversion changes the private job only on confirmation. Its persistent
// representation is still integer RPM and mm/min, never an NC feed-mode flag.
function toolpathFeedCalculator({host,part,current,auto,dirty}) {
  const item=current.item, job=item.job, p=job.parameters;
  const kind=toolpathFeedKind(job.method), entry=kind==="entry" || kind==="holeReturn";
  const turning=treeMethodSpec(job.method).tool_role==="turn";
  const milling=(kind==="cut" && !turning) || job.method==="plunge_mill";
  const limits=toolpathFeedLimits(part.machine);
  const primary=entry?"entry_feed_mm_min":"feed_mm_min";
  const secondary=entry?"feed_mm_min":"entry_feed_mm_min";
  const unit=uiText("mm/轉"), toothUnit=uiText("mm/齒");
  const format=n=>String(+n.toPrecision(7));
  const box=el("details",undefined,"feed-calculator");
  const summary=el("summary",kind==="sync"?"同步進給明細":milling?"轉速與進給換算 · Vc / fz / fn":"轉速與進給換算 · Vc / fn");
  const source=el("p"), panel=el("div"), result=el("output"), hint=el("p");
  result.setAttribute("aria-live","polite");
  box.append(summary,source,panel,result,hint);
  host.append(box);
  const describe={
    entry:milling?"插銑以入刀進給切入。每齒或每轉進給換算到入刀欄。":"本工法以入刀進給切入。每轉進給換算到入刀欄，普通切削進給不參與切入。",
    holeReturn:"每轉進給換算到入刀欄。退回時使用切削進給。",
    cut:"入刀進給只用於入刀段。切削段即使改變 Z，仍使用切削進給。",
    sync:"同步段依主軸轉速與導程運動。請在工法設定螺距與主軸，入刀進給只控制接近工件的動作。",
  };
  if (kind==="entry" || kind==="sync") {
    const input=host.querySelector('[data-param="feed_mm_min"]');
    if (input && !item.errors.has("feed_mm_min")) {
      input.readOnly=true;
      input.closest(".orca-row").querySelector(".orca-name").append(el("small","本工法不使用此值"));
    }
  }
  function number(name,label) {
    const input=el("input");
    input.type="number";
    input.step="any";
    input.dataset.feed=name;
    input.setAttribute("aria-label",label);
    input.oninput=preview;
    return input;
  }
  function line(label,input) {
    const row=el("div",undefined,"feed-line");
    row.append(typeof label==="string"?el("span",label):label,input);
    panel.append(row);
    return row;
  }
  const speedMode=el("select"), feedMode=el("select");
  speedMode.setAttribute("aria-label","轉速換算依據");
  feedMode.setAttribute("aria-label","進給換算依據");
  choices(speedMode,{rpm:"主軸 S (rpm)",vc:"切速 Vc (m/min)"},"rpm");
  choices(feedMode,{minute:entry?"切入 mm/min":"切削 mm/min",
    ...(milling?{tooth:"每齒 fz (mm/齒)"}:{}),rev:"每轉 fn (mm/轉)"},"minute");
  const speed=number("speed","試算轉速或切速"), feed=number("feed","試算進給量");
  const extraLabel=entry?"退回切削 mm/min":"入刀 mm/min";
  const extra=number("other",extraLabel), z=number("flutes","試算有效刃數");
  const apply=el("button",auto?"切換手動並帶入":"帶入工序草稿","primary");
  const reset=el("button","重設試算"), footer=el("div",undefined,"feed-actions");
  const limitText=el("p",uiText("上限 {rpm} rpm · {feed} mm/min",{rpm:limits.rpm,feed:limits.feed}));
  reset.type=apply.type="button";
  footer.append(reset,apply);
  const flutes=line("有效刃數 z",z);
  z.step=z.min="1"; z.max="32";
  line(speedMode,speed);
  line(feedMode,feed);
  if(kind!=="entry")line(extraLabel,extra);
  panel.append(limitText);
  const message=el("p",auto?"帶入後，這道工序改為手動，保留目前切深與道距。材料與速度檔位不再自動更新它。":"換算固定為 rpm 與 mm/min。帶入後請重新計算刀路。");
  if(kind!=="sync")box.append(message,footer);

  let last, context, previousFeed;
  function restore() {
    const {rates,tool}=context;
    speedMode.value="rpm";
    feedMode.value=previousFeed="minute";
    speed.value=rates.spindle_rpm;
    feed.value=rates[primary];
    extra.value=rates[secondary];
    z.readOnly=tool.flutes!=null;
    z.value=tool.flutes??"";
    z.placeholder=uiText("請確認實際刃數");
    preview();
  }
  reset.onclick=restore;
  function convert() {
    const {diameter}=context;
    const s=speed.valueAsNumber;
    const rpm=speedMode.value==="rpm" ? s : Math.floor(s*1000/(Math.PI*diameter)+1e-9);
    if(!Number.isInteger(rpm) || rpm<1 || rpm>limits.rpm)
      throw Error(uiText("換算後的轉速須為 1 至 {max} rpm 的整數。",{max:limits.rpm}));
    const teeth=z.valueAsNumber;
    if(milling && (feedMode.value==="tooth" || z.value || z.validity.badInput) &&
      (!Number.isInteger(teeth) || teeth<1 || teeth>32))
      throw Error(uiText("請確認實際有效刃數，輸入 1 至 32 的整數。"));
    const factor=feedMode.value==="minute" ? 1 : rpm*(feedMode.value==="tooth" ? teeth : 1);
    const linear=feed.valueAsNumber*factor;
    if(!(linear>=0.01 && linear<=limits.feed) || (kind!=="entry" &&
      !(extra.valueAsNumber>=0.01 && extra.valueAsNumber<=limits.feed)))
      throw Error(uiText("各段進給須在 0.01 至 {max} mm/min 之間。",{max:limits.feed}));
    const rates={spindle_rpm:rpm,[primary]:linear};
    if(kind!=="entry")rates[secondary]=extra.valueAsNumber;
    return rates;
  }
  function preview() {
    apply.disabled=true;
    try {
      const rates=convert(), rpm=rates.spindle_rpm, f=rates[primary], rev=f/rpm;
      const rows=[rpm+" rpm",format(Math.PI*context.diameter*rpm/1000)+" m/min",
        uiText(entry?"切入 {f} mm/min":"切削 {f} mm/min",{f:format(f)}),"fn "+format(rev)+" "+unit];
      if(milling && z.value)rows.push("fz "+format(rev/z.valueAsNumber)+" "+toothUnit);
      if(kind!=="entry")rows.push(uiText(entry?"退回 {f} mm/min":"入刀 {f} mm/min",{f:rates[secondary]}));
      result.replaceChildren(...rows.map(r=>el("span",r)));
      result.className="";
      apply.disabled=false;
    } catch(e) {
      result.textContent=e.message;
      result.className="error";
    }
  }
  speedMode.onchange=()=>{
    const v=speed.valueAsNumber, factor=Math.PI*context.diameter/1000;
    if(v>0)speed.value=speedMode.value==="vc" ? v*factor : Math.floor(v/factor+1e-9);
    preview();
  };
  feedMode.onchange=()=>{
    // Do not reinterpret a value in mm/min as mm/tooth or vice versa.
    const mode=feedMode.value;
    feedMode.value=previousFeed;
    let value;
    try {
      const r=convert();
      const factor=mode==="minute" ? 1 : r.spindle_rpm*(mode==="tooth"?z.valueAsNumber:1);
      value=r[primary]/factor;
    } catch { /* Invalid old units cannot be carried forward. */ }
    feedMode.value=previousFeed=mode;
    feed.value=Number.isFinite(value)?value:"";
    preview();
  };
  apply.onclick=()=>{
    if(!context || apply.disabled || !box.isConnected || part!==partDraft)return;
    let rates;
    try { rates=convert(); } catch { preview();return; }
    const parameters=context.row?.parameters??{};
    Object.assign(job,rates);
    Object.assign(p,parameters);
    if(part.material_id)item.manualCutting=true;
    item.hasManualValues=true;
    dirty();
    render();
    const updated=document.querySelector(".toolpath-editor .feed-calculator");
    if(updated) {
      updated.open=true;
      updated.querySelector("summary").focus({preventScroll:true});
      updated.scrollIntoView({block:"nearest"});
    }
  };
  return function refresh(row) {
    hint.textContent=uiText(describe[kind])+(activeToolpathLinks(item,current.op)
      ?" "+uiText("已自訂進退刀，個別段的進給設定優先。"):"");
    function unavailable(text) {
      last=context=null;
      panel.hidden=footer.hidden=message.hidden=true;
      apply.disabled=true;
      source.textContent=uiText(text);
      result.textContent="";
    }
    if(item.manual || item.errors.has("toolChoice"))return unavailable("請先選擇有效的工法與刀具。");
    if(auto && !row?.automatic)return unavailable("等待材料切削條件。");
    if(["stock_r","radius","pitch","starts",...methodRates].some(k=>item.errors.has(k)))
      return unavailable("請先修正工序的切削參數。");
    let tool;
    try { tool=resolveToolChoice(part,job,item.toolChoice); }
    catch(error) { return unavailable(error.message); }
    const diameter=turning ? 2*Math.max(part.machine.turn_blank?.radius_mm??0,p.stock_r??0,p.radius??0) : tool.diameter_mm;
    if(!(diameter>0))return unavailable("請先設定工件參考直徑。");
    const rates=auto ? row.rates : job;
    const key=JSON.stringify([tool.id,tool.role,diameter,tool.flutes,p.pitch,p.starts,...methodRates.map(k=>rates[k]),row?.parameters]);
    if(key===last)return;
    last=key;
    context={rates,tool,diameter,row};
    const labels=[uiText(turning?"工件參考 Ø{n} mm":"刀具 Ø{n} mm",{n:diameter})];
    if(auto)labels.push(part.material_id,uiText(CAM_MATERIALS.speed_levels[row.speed_level].label));
    if(milling && !tool.flutes)labels.push(uiText("刀庫未記錄刃數，輸入值只用於換算。"));
    source.textContent="T"+tool.slot+" · "+labels.join(" · ");
    panel.hidden=footer.hidden=message.hidden=kind==="sync";
    flutes.hidden=!milling;
    if(kind==="sync") {
      const lead=p.pitch*(p.starts??1), f=lead*rates.spindle_rpm;
      const max=Math.min(part.machine.linear_rate,part.machine.max_cutting_feed_mm_min??Infinity);
      result.className=f>max?"error":"";
      result.textContent=uiText("導程 {lead} mm/轉 × {rpm} rpm = {feed} mm/min",{lead,rpm:rates.spindle_rpm,feed:format(f)});
      if(f>max)result.textContent+=" · "+uiText("超過進給上限 {max} mm/min",{max});
      return;
    }
    restore();
  };
}
