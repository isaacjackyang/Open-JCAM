// Drawing proposals may reduce repeated input, never silently infer a
// thread, tolerance, pilot diameter or approved entry from nominal geometry.
function factoryProveDrawing(state){
  const session=typeof factoryDrawingSessions!=="undefined"?factoryDrawingSessions.get(state):null;
  const notes=[],rows=[],locations=[];
  if(session){
    if(session.reading||session.error||session.cad!==state.cad||session.manual!==session.applied)
      notes.push("圖面尚未讀完或輸入文字未比對。");
    const docs=[session.doc].filter(Boolean);
    try{if(session.applied?.trim())docs.push(factoryDrawingText(session.applied));}
    catch{notes.push("圖面尚未讀取完成。");}
    for(const doc of docs){
      try{
        const parsed=factoryDrawingParse(doc,session.unit);
        const report=factoryDrawingCompare(parsed,state);
        const inferred=session.unit==="auto"?parsed:factoryDrawingParse(doc);
        const conflict=inferred.unit&&inferred.unit!==parsed.unit;
        const omitted=doc.lines.some(line=>line.unbound||(
          /(?:\bTAP(?:PED)?\b|REAM|DOWEL|COUNTER(?:BORE|SINK)|\bH[6-9]\b|定位銷|銷孔|精孔|鉸孔|攻牙|沉頭|沉孔|螺紋)/i.test(line.text)&&
          !report.rows.some(r=>r.entry.line===line&&r.status!=="candidate")));
        if(typeof factoryRecognitionLocate==="function")locations.push(...factoryRecognitionLocate(doc,parsed,state));
        if(doc.format==="DEMO"||parsed.mixed||report.partial||doc.empty?.length||doc.omitted||!report.rows.length||
           conflict||omitted||doc.unit&&parsed.unit!==doc.unit)
          notes.push("圖面來源、單位或模型辨識不完整。");
        rows.push(...report.rows);
      }catch{notes.push("圖面尚未讀取完成。");}
    }
  }
  if(locations.length)notes.push("孔表對應只供覆核，需逐項確認用途與基準。");
  return {rows,notes:[...new Set(notes)],locations};
}
function factoryProveIntent(state,drawing=factoryProveDrawing(state)){
  const {rows,notes}=drawing,issues=[...notes],proposals=[],rules=new Map(),features=[];
  const uncertain=rows.filter(r=>r.status!=="candidate");
  if(uncertain.length)issues.push("圖面有差異或未定位的要求，請逐項核對。");
  if(state.scan.unresolved?.length)issues.push("仍有未辨識的特徵。");
  const guarded=issues.length>0;
  for(const g of state.groups){
    const h=g.holes[0],deep=h.dia>0&&Math.abs(h.bottom-h.top)>4*h.dia;
    const matches=rows.filter(r=>r.status==="candidate"&&r.entry.kind==="hole"&&
      r.ids?.length===g.holes.length&&g.holes.every(q=>r.ids.includes(q.id)));
    const simple=matches.length===1&&matches[0].entry.count===g.holes.length&&matches[0].entry.through===true&&
      matches[0].entry.depth==null&&matches[0].entry.max===matches[0].entry.min&&!guarded&&
      h.kind==="hole"&&h.through&&Math.abs(h.top)<1e-5&&!deep&&g.rule.kind==="review";
    const label=g.rule.kind==="omit"?"排除待覆核":g.rule.kind==="tap"?"底孔、螺紋與牙規":
      h.kind!=="hole"?"階梯孔與沉孔":deep?"深孔排屑與刀長":!h.through?"盲孔底形與有效深度":
      matches.some(m=>m.entry.min!==m.entry.max)?"精孔加工與量測":"點鑽與鑽孔";
    const issue=factoryIssue(g);
    if(simple)proposals.push(g.no);
    if(issue)issues.push(g.no+" · "+uiText(issue));
    for(const q of g.holes)rules.set(q.id,simple?{kind:"drill",entry:g.rule.entry}:structuredClone(g.rule));
    features.push({id:g.no,side:g.side,count:g.holes.length,diameter:h.dia,depth:Math.abs(h.bottom-h.top),
      label,status:simple?"待確認直孔":issue||"已指定",matched:matches.length});
  }
  // Retain unresolved drawing annotations verbatim for the programmer.
  return {rules,proposals,features,issues,unknown:uncertain.map(r=>r.entry.line?.text??r.entry.kind)};
}
function factoryProveCam(state){
  const drawing=factoryProveDrawing(state),r=factoryProveSource(state);
  const recognition=typeof factoryRecognition==="function"?factoryRecognition(state,drawing):null;
  const intent=factoryProveIntent(state,recognition?.notes.length?{...drawing,notes:[...drawing.notes,...recognition.notes]}:drawing);
  const issues=[...intent.issues,...(recognition?.issues??[])],rows=[],seen=new Set();
  const add=(side,id,method,tool,group,stage,minutes)=>{
    rows.push({side,id,method,tool,group,stage,minutes});
  };
  if(!r)issues.push("尚未產生完整分面回讀。");
  if(r){
    let prev;
    for(const p of r.programs){
      if(!p.verified||!p.nc||!p.ops?.length||seen.has(p.id)||
        prev&&(prev.revision!==p.depends_on||prev.stock?.after_sha256!==p.stock?.before_sha256))
        issues.push("工序或剩料銜接不符。");
      if(prev)add(p.id,"↻","flip","",p.id,"flip",null);
      seen.add(p.id);prev=p;
      for(const op of p.ops??[])add(p.id,op.id,op.method,op.tool,op.group||"","read",op.cut_minutes);
    }
    for(const g of state.groups){
      if(!["drill","tap"].includes(g.rule.kind))continue;
      const ops=rows.filter(o=>o.stage==="read"&&o.group===g.no);
      const drilled=ops.findIndex(o=>["drill","peck","chip_break"].includes(o.method));
      const tapped=ops.findIndex(o=>o.method==="tap");
      if(drilled<0||g.rule.kind==="tap"&&tapped<=drilled||g.rule.kind==="drill"&&tapped>=0)
        issues.push(g.no+" · "+uiText("孔加工漏排或順序不符。"));
    }
  }
  for(const s of state.scan.setups)for(const pocket of s.pockets??[]){
    issues.push(pocket.face+" · "+uiText("區域試排尚未納入整件程式。"));
  }
  const changes=rows.filter((op,i)=>op.tool&&rows[i-1]?.tool!==op.tool).length;
  return {...intent,recognition,issues:[...new Set(issues)],rows,changes};
}
function factoryProveCamPanel(host,state,ctx){
  const {section,table,button,add}=ctx.view;
  const plan=ctx.cam;
  const s=section(host,"圖面與加工意圖");
  add(s,"p","只有圖面明列數量、孔徑及貫穿，且對應唯一的直孔群才可批次提案。螺紋、公差與深孔仍需工程核對。");
  table(s,"intent",["孔群","面","數量","直徑 mm","深度 mm","規劃","狀態"],plan.features.map(f=>[f.id,f.side,f.count,f.diameter,f.depth,uiText(f.label),uiText(f.status)]));
  for(const note of plan.unknown)uiVerbatim(add(s,"p",note));
  if(plan.proposals.length){
    uiVerbatim(add(s,"p",plan.proposals.join(" · ")));
    button(s,"確認上述直孔群並重算","accept",()=>ctx.accept(plan.rules));
  }
  if(plan.recognition)factoryRecognitionPanel(host,state,ctx);
  const q=section(host,"分面程式與換刀順序");
  add(q,"p",uiText("用刀段數")+" · "+plan.changes);
  table(q,"sequence",["面","工序","特徵","工法","刀號","切削 分"],plan.rows.map(o=>[
    o.side,o.id,o.group,o.stage==="flip"?uiText("翻面"):uiText(factoryFloorMethods[o.method]??o.method),o.tool,o.minutes]));
  for(const issue of plan.issues)add(q,"p",issue,"fp-warning");
  const strategies=state.report?.strategies;
  if(strategies?.rows?.length){
    const comparison=section(host,"換刀、翻面與批次毛利");
    table(comparison,"strategies",["方案","工序秒數／件","換刀／件","翻面／件","整批成本","預估批次毛利","狀態"],strategies.rows.map((r,i)=>[
      i===state.choice?uiText("目前方案")+" "+(i+1):i+1,r.cycle_s,r.changes,r.flips,r.cost?.total,r.cost?.margin,
      uiText(!r.eligible?"待核對":strategies.best===i?"優先比較":"可比較")]));
    add(comparison,"p","比較限已排入的工序。補充試算與實機驗收另計。");
  }
  const extra=section(host,"延伸工法與刀路試算");
  const panel=add(extra,"div");
  const toggle=add(extra,"details");
  add(toggle,"summary","檢視粗加工、清角與精加工");
  toggle.ontoggle=()=>{
    if(toggle.open&&!toggle.querySelector(".fmc"))factoryMachiningPanel(add(toggle,"div"),state);
  };
  return factoryProvePathsPanel(panel,state);
}
