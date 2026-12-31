// Standalone static handover draft. User-supplied CAD names, IDs, shop notes
// and tool labels are data only. Never put program text in a printable sheet.
function factorySheet(cad, plan, meta, measurements, digest, checks, floor) {
  const {setups, result} = plan;
  const esc = v => String(v ?? "").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const t = (label,args) => esc(uiText(label,args));
  const txt = value => String(value ?? "").trim() ? esc(value) : "________";
  const fmt = n => Number.isFinite(n) ? String(+n.toFixed(6)) : "—";
  const xyz = p => (p ?? []).map(fmt).join(", ");
  const [lo,hi] = cad.bounds_mm ?? cad.mesh.bounds_mm;
  const [w,h,z] = hi.map((v,k)=>v-lo[k]);
  if (![w,h,z].every(v=>Number.isFinite(v)&&v>0) || !setups.length ||
      result.programs.length !== setups.length || !digest) throw Error(uiText("工單或裝夾資料不完整，請重新試算。"));
  const title = t("現場作業單"), warning = t("虛擬演練，禁止上機");
  // A long operation list can span several pages. Repeat the face and revision
  // in the print margin. CSS hex escapes keep shop-supplied text inert.
  const printPages = [...setups.map(s=>s.id),uiText("首件實測")].map((face,i)=>{
    const short = v => Array.from(String(v||"___")).slice(0,20).join("");
    const caption = [short(meta.drawing),short(meta.revision),face,String(digest).slice(0,12),uiText("虛擬演練，禁止上機")].join(" · ");
    const literal = Array.from(caption,c=>"\\"+c.codePointAt(0).toString(16)+" ").join("");
    return 'section:nth-of-type('+(i+1)+'){page:fac'+i+'}@page fac'+i+
      '{@bottom-center{font:8pt system-ui,sans-serif;content:"'+literal+'" "  ·  " counter(page)}}';
  }).join("");
  const methods = {spot:"點鑽",drill:"鑽孔",peck:"啄鑽",tap:"攻牙",face:"面銑",rect_profile:"外形銑削"};
  const table = (labels,rows) => "<table><thead><tr>"+labels.map(l=>"<th>"+t(l)+"</th>").join("")+
    "</tr></thead><tbody>"+rows.map(row=>"<tr>"+row.map(cell=>"<td>"+cell+"</td>").join("")+"</tr>").join("")+"</tbody></table>";
  const header = caption => '<header><strong>Open-JCAM · '+title+'</strong><b>'+warning+'</b></header>'+
    '<h1>'+caption+'　'+txt(meta.drawing)+'　'+t("版次")+' '+txt(meta.revision)+'</h1>'+
    '<div>'+txt(cad.source)+'　·　'+[w,h,z].map(fmt).join(" × ")+' mm　·　'+txt(meta.material)+'</div>'+
    '<div class="hash">'+t("工單識別碼")+'　'+txt(digest)+'</div>';
  const stop = '<p class="stop">'+t("方向、版次、刀具或量測不符時，停止並通知負責人。")+'　'+txt(meta.contact)+'</p>';
  const blank = setups[0].blank?.kind==="box" ? setups[0].blank : null;
  const stock = blank && [blank.width,blank.height,blank.thickness].map(n=>n+2*blank.allowance);
  if (blank && (![...stock,blank.grip].every(n=>Number.isFinite(n)&&n>0) || !Number.isFinite(blank.allowance) || blank.allowance<0))
    throw Error(uiText("工單或裝夾資料不完整，請重新試算。"));
  const rail = blank?.support;
  const preset = rail?.viseId && CAM_VISES.find(p=>p.id===rail.viseId);
  const showRails = rail?.clear===true &&
    [rail.length,rail.width,rail.height].every(n=>Number.isFinite(n)&&n>0) &&
    rail.length<=w && rail.width*2<h;
  function stockNotes(side) {
    if (!blank) return "";
    const order = side==="A" ? t("A 面先銑平基準面，再粗銑外形並加工本面特徵。") :
      t("翻至 B 面，以已加工平面與方正側邊定位，精銑餘料及第二面。");
    const dims = ns => ns.map(fmt).join(" × ")+" mm";
    const vise = showRails ? '<div>'+t(rail.assumed?"假設虎鉗":"虎鉗")+(preset?' '+esc(preset.model):'')+'　'+t("鉗口寬 × 高")+' '+
      dims([rail.jawWidth,rail.jawHeight])+'　'+t("最大開口")+' '+fmt(rail.opening)+' mm</div>'+
      '<div>'+t("等高墊塊兩支（長 × 寬 × 高）")+' '+dims([rail.length,rail.width,rail.height])+'</div>'+
      '<div>'+t("墊塊沿 X 置中，靠齊 ±Y 兩側夾持邊。B 面改靠成品外緣。")+'</div>'+
      '<strong>'+t("夾持力、變形及現場治具尺寸待驗證。")+'</strong>' :
      '<strong>'+t("無可用的墊塊建議，請交由架機師傅覆核。")+'</strong>';
    return '<aside><b>'+order+'</b><div>'+t("方料尺寸")+' '+dims(stock)+'　'+t("夾持高度")+' '+
      fmt(blank.grip)+' mm</div>'+vise+'</aside>';
  }

  // The front and rear frames use the lower left of the visible face as origin.
  function drawing(s,index,targets) {
    const u = Math.max(w,h)/100;
    // A starts on oversize bar. B seats on the newly cut edges. Both drawings
    // retain the finished XY datum even when the stock extends past it.
    const a = blank && s.id==="A" ? blank.allowance : 0;
    const supports = showRails ? [-a,h+a-rail.width].map(y=>
      '<rect x="'+((w-rail.length)/2)+'" y="'+y+'" width="'+rail.length+'" height="'+rail.width+
      '" fill="#fce5ac" stroke="#916827" stroke-width="'+(.2*u)+'"/>').join("") : "";
    const prior = setups.slice(0,index).flatMap(a=>a.groups.flatMap(g=>g.holes.filter(h=>h.through).map(h=>{
      const [x,y] = modelToSetup(s,setupToModel(a,[h.x,h.y,h.top ?? 0]));
      return {x,y,dia:h.dia};
    })));
    const ring = (hole,no) => {
      const {x,y,dia} = hole;
      if (![x,y,dia].every(Number.isFinite) || dia<=0) throw Error(uiText("孔位資料不完整。"));
      const mark=no!=null&&targets.some(m=>(!m.group||m.group===no)&&(!m.hole||m.hole===hole.id)&&
        Number.isFinite(m.x)&&Number.isFinite(m.y)&&Math.abs(m.x-x)<1e-6&&Math.abs(m.y-y)<1e-6);
      return (mark?'<circle cx="'+x+'" cy="'+(h-y)+'" r="'+(dia/2+u)+'" stroke="#a64809" fill="none" stroke-width="'+(.65*u)+'"/>':"")+
        '<circle cx="'+x+'" cy="'+(h-y)+'" r="'+(dia/2)+'"/>'+
        (no==null?"":'<text x="'+x+'" y="'+(h-y)+'">'+esc(no)+'</text>');
    };
    return '<svg viewBox="'+[-10*u-a,-4*u-a,w+15*u+2*a,h+14*u+2*a].join(" ")+'" xmlns="http://www.w3.org/2000/svg">'+
      (a?'<rect x="'+(-a)+'" y="'+(-a)+'" width="'+(w+2*a)+'" height="'+(h+2*a)+'" fill="none" stroke="#85919a" stroke-width="'+(.2*u)+'"/>':"")+supports+
      '<g stroke="#234656" fill="none" stroke-width="'+(.38*u)+'"><rect width="'+w+'" height="'+h+'"/>'+
      '<path d="M '+(-3*u)+' 0 v '+h+' h '+(w+3*u)+' m 0 '+(3*u)+' H 0 M '+(-5*u)+' '+(3*u)+' l '+(2*u)+' '+(-3*u)+' '+(2*u)+' '+(3*u)+
      ' M '+(w-3*u)+' '+(h+u)+' l '+(3*u)+' '+(2*u)+' '+(-3*u)+' '+(2*u)+'"/></g>'+
      '<g font-size="'+(3.4*u)+'" text-anchor="middle" dominant-baseline="central" font-weight="bold" fill="#114354">'+
      '<text x="'+(-7*u)+'" y="'+(3*u)+'">Y</text><text x="'+w+'" y="'+(h+8*u)+'">X</text>'+
      '<text x="'+(-3*u)+'" y="'+(h+4*u)+'">0</text>'+
      '<g fill="none" stroke="#6d7a80" stroke-width="'+(.45*u)+'" stroke-dasharray="'+u+' '+u+'">'+prior.map(q=>ring(q)).join("")+'</g>'+
      s.groups.map(g=>g.holes.map(hole=>ring(hole,g.no)).join("")).join("")+'</g></svg>'+
      '<p class="legend">'+t("本面孔位示意，虛線為前序通孔，請勿重鑽。")+'</p>';
  }
  const position=m=>[m.x,m.y].every(Number.isFinite)?xyz([m.x,m.y]):txt(m.location||"—");
  const measurementRow=m=>[txt(m.id),txt(m.group),position(m),fmt(m.nominal),fmt(m.min),fmt(m.max)];
  const labels=["量測項目","孔組","孔中心 XY（mm）","公稱值","下限","上限"];
  const operationGroup=o=>o.method==="face"||o.method==="rect_profile"?t(o.group):txt(o.group);
  const sheets = setups.map((s,i)=>{
    const p = result.programs[i];
    if (p.id!==s.id || !p.nc_sha256 || !p.verified) throw Error(uiText("程式與裝夾不符或尚未回讀。"));
    const side = s.id==="A" ? t("正面 A") : t("背面 B");
    const holes = s.groups.map(g=>{
      const q=g.holes[0],r=g.rule;
      const process = r.kind==="tap" ? "M"+fmt(r.nominal)+" × "+fmt(r.pitch)+" "+(r.hand==="right"?t("右旋"):t("左旋"))+
        "　"+t("底孔")+" Ø"+fmt(r.pilot)+"　"+t("有效牙深")+" "+fmt(r.threadDepth) : t("鑽孔");
      return [txt(g.no), "Ø"+fmt(q.dia)+" × "+g.holes.length,
        (q.through?t("貫穿"):t("盲孔"))+" "+fmt((q.top ?? 0)-q.bottom), process,
        g.holes.map(q=>"("+fmt(q.x)+", "+fmt(q.y)+")").join("　")];
    });
    const ops=p.ops.map((o,j)=>{
      const tool=result.project?.tools?.find(tool=>tool.id===o.tool);
      return [j+1,operationGroup(o),t(methods[o.method]??o.method),txt(o.tool),"T"+fmt(o.slot),
        "Ø"+fmt(o.diameter),fmt(tool?.stickout_mm),"□"];
    });
    // Legacy measurements without a side belong to the first setup only.
    // Never pre-fill a blank intended for an independent observation.
    const targets=measurements.filter(m=>(m.side===undefined?setups[0].id:m.side)===s.id);
    const measured=targets.length?table([...labels,"實測值"],targets.map(m=>[...measurementRow(m),"________"])):
      '<strong class="hold">'+t("尚未指定首件量測項目。")+'</strong>';
    const report=floor?.rows?.[i];
    const checked=key=>floor?(report?.id===s.id&&report.checks?.[key]===true):checks?.[s.id]?.[key]===true;
    const step=(n,label,done,detail="")=>'<h2><span>0'+n+'</span> '+(done?"☑ ":"□ ")+t(label)+(detail?'　'+detail:"")+'</h2>';
    const flip=i?'<strong>'+t("繞 X 軸翻面，核對前一面孔位與靠邊後重新找正。")+'</strong><div>'+
      t("沿用前序剩料，已完成通孔不再鑽。")+'</div>':"";
    const token=["JC1",digest.slice(0,12),p.id,encodeURIComponent(meta.revision??""),p.nc_sha256.slice(0,12)].join("|");
    const guard=p.guard, hit=guard?.first??guard?.closest;
    const gaps=p.scope?.not_checked;
    const issues=[];
    if(!guard||guard.status!=="clear"||guard.first||guard.closest?.clearance_mm<=guard.warning_mm+1e-6)
      issues.push(guard?.status==="near"||guard?.status==="collision"?factoryGuardLabel(guard.status):uiText("裝夾或間隙未通過"));
    if(p.machine_near!==false)issues.push(uiText(p.machine_near?"機件近接待覆核":"機件檢查缺項"));
    if(guard?.shank_assumed!==false)issues.push(uiText("刀桿直徑待核對"));
    if(!Array.isArray(gaps))issues.push(uiText("機件檢查缺項"));
    else if(gaps.length)issues.push(uiText("未檢查 · {items}",{items:gaps.map(k=>uiText(inspectionGaps[k]??k)).join("、")}));
    if(!Number.isFinite(hit?.clearance_mm)||!(guard?.segments>0)||guard?.side!==p.id||!guard?.bodies?.length||
        !(guard?.warning_mm>=.1&&guard?.warning_mm<=10))issues.push(uiText("檢查不完整"));
    if(floor&&(report?.id!==s.id||!Array.isArray(report.safety)))issues.push(uiText("檢查不完整"));
    else if(report?.safety.length){
      const labels={tool:"實刀與刀補",intent:"加工要求不完整",program:"程式未通過回讀",stock:"毛坯",
        sequence:"工單或裝夾資料不完整，請重新試算。"};
      for(const key of report.safety)if(Object.hasOwn(labels,key))issues.push(uiText(labels[key]));
      if(!issues.length)issues.push(uiText("檢查不完整"));
    }
    for(const [j,rec] of (floor?.rows??[]).entries())if(j!==i&&rec.safety?.length)
      issues.push(uiText("待確認事項")+" · "+result.programs[j].name);
    const alert=issues.length?'<b class="hold">'+t("暫停演練，請覆核")+' · '+esc([...new Set(issues)].join(" / "))+'</b>':"";
    const guardInfo=guard?'<aside>'+alert+'<b>'+txt(factoryGuardLabel(guard.status))+'</b> · '+
      t("檢查 {n} 段軌跡 · 近接門檻 {mm} mm",{n:guard.segments,mm:guard.warning_mm})+
      (hit?'<div>'+txt(factoryGuardPair(hit))+' · '+txt(factoryGuardGap(hit))+' · '+txt(factoryGuardDetail(hit))+'</div>':"")+
      (guard.bodies??[]).filter(b=>b.kind==="clamp").map(b=>'<div>'+txt(b.id)+' · XYZ ('+txt(xyz(b.min_mm))+') → ('+txt(xyz(b.max_mm))+') mm</div>').join("")+
      '</aside>':alert+'<strong>'+t("缺少防撞報告，請重新計算。")+'</strong>';
    return '<section>'+header(txt(p.name)+"　"+side)+
      guardInfo+step(1,"圖號與版次",checked("revision")&&checked("orientation"),t("工件朝向")+" · "+side)+
      '<p>'+t("工廠設備")+'　'+txt(result.project?.machine_profile_name||result.project?.machine?.model)+' · '+
      txt(result.project?.tool_library_name||uiText("虛擬試算"))+'</p>'+
      '<div class="setup"><div>'+step(2,"夾持與靠邊",checked("fixture")&&(!i||checked("flip")))+
      flip+'<div>'+t("定位與夾持")+'　'+txt(meta.datum)+'</div>'+stockNotes(s.id)+
      step(3,"原點與找正",checked("zero"))+
      '<div>G'+fmt(p.wcs)+'　'+t("模型原點")+' ('+xyz(s.model_origin_mm)+') mm　'+t("機台偏置")+' ('+xyz(p.origin_mm)+') mm</div>'+
      '</div><div>'+drawing(s,i,targets)+(targets.length?'<p class="legend">'+t("雙圈標示本面量測孔，位置以表列 XY 為準。")+'</p>':"")+'</div></div>'+
      (holes.length?table(["孔組","尺寸與數量","孔深 mm","加工要求","孔中心 XY（mm）"],holes):"")+
      step(4,"實刀與刀補",checked("tools"))+
      table(["順序","孔組","工法","刀具","刀位","刀徑 mm","伸出量 mm","核對"],ops)+
      '<div class="program">'+step(5,"程式識別碼前 12 碼",checked("program"),txt(p.name)+" · "+txt(p.nc_sha256.slice(0,12)))+
      '<div class="hash">NC SHA-256　'+txt(p.nc_sha256)+'</div>'+
      '<div>'+t("演練核對碼")+'　<code dir="ltr">'+esc(token)+'</code></div></div>'+
      step(6,"首件量測 · mm",checked("inspection"))+measured+
      s.groups.filter(g=>g.rule.kind==="tap").map(g=>'<div>□ '+txt(g.no)+' · '+t("攻牙")+' M'+fmt(g.rule.nominal)+' × '+
        fmt(g.rule.pitch)+' · '+t(g.rule.hand==="right"?"右旋":"左旋")+' · '+t("有效牙深")+' '+fmt(g.rule.threadDepth)+' mm</div>').join("")+
      stop+'</section>';
  });
  const measured = measurements.map(m=>[txt(m.side===undefined?setups[0].id:m.side),...measurementRow(m),m.actual==null?"________":fmt(m.actual)]);
  const gaps = [...new Set(result.blockers ?? [])];
  const review = '<section>'+header(t("首件實測"))+
    (measured.length?table(["工件朝向",...labels,"演練輸入值"],measured):'<p>'+t("尚未指定首件量測項目。")+'</p>')+
    '<p>'+t("檢驗人")+' __________________　'+t("日期")+' __________________</p>'+
    '<h2>'+t("待確認事項")+'</h2><ul>'+gaps.map(b=>'<li>'+t(b)+'</li>').join("")+'</ul>'+stop+'</section>';
  return '<!doctype html><html lang="'+esc(typeof uiLanguage==="string"?uiLanguage:"zh-TW")+'"><head><meta charset="utf-8">'+
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">'+
    '<title>'+title+' · '+txt(meta.drawing)+'</title><style>'+
    '@page{size:A4;margin:12mm 13mm 14mm}body{color:#152f41;font:9pt/1.32 system-ui,sans-serif;margin:0;overflow-wrap:anywhere}'+
    'section{max-width:184mm;margin:0 auto;break-before:page}section:first-of-type{break-before:auto}'+
    'header{display:flex;justify-content:space-between;gap:.6em;flex-wrap:wrap;border-bottom:2px solid #00756b;padding-bottom:4px}'+
    'header b,.stop,.hold{color:#953900;font-weight:700}.hold{display:block}.stop{border:1px solid;padding:5px}.hash,code{font:8.5pt/1.4 monospace}'+
    'code{user-select:all;font-weight:bold}h1{font-size:14pt;margin:4px 0}h2{font-size:10pt;margin:5px 0 2px;color:#115c56;break-after:avoid}h2 span{font-weight:800;margin-right:4px}'+
    'p{margin:3px 0}.setup{display:grid;grid-template-columns:55% 44%;gap:1%;align-items:center}svg{display:block;width:100%;height:45mm;margin-top:4px}'+
    'aside{font:8.5pt/1.32 system-ui,sans-serif;background:#fff7df;border-left:3px solid #916827;padding:3px 6px;margin:3px 0;break-inside:avoid}'+
    'svg circle:not([stroke]){stroke:#195e62;stroke-width:1.2;vector-effect:non-scaling-stroke;fill:#e5f5f2}svg g[stroke-dasharray] circle{stroke:#6d7a80;stroke-width:inherit;vector-effect:none;fill:none}'+
    '.legend{text-align:center;color:#43596a;font-size:8pt}table{width:100%;border-collapse:collapse;margin:4px 0;font-size:8.5pt}'+
    'tr,.program,.stop,svg{break-inside:avoid}td,th{text-align:left;padding:2px 4px;border:1px solid #adbdc5}th{background:#edf3f4}'+
    '@media screen and (max-width:650px){.setup{display:block}table{display:block;overflow:auto}}'+
    printPages+'@media screen{section{padding:20px;border-bottom:2px dashed #bbc9d2}}</style></head><body>'+sheets.join("")+review+'</body></html>';
}
