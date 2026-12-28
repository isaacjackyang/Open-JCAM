// Standalone static handover draft. User-supplied CAD names, IDs, shop notes
// and tool labels are data only. Never put program text in a printable sheet.
function factorySheet(cad, plan, meta, measurements, digest, checks) {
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
  const showRails = rail?.clear===true &&
    [rail.length,rail.width,rail.height].every(n=>Number.isFinite(n)&&n>0) &&
    rail.length<=w && rail.width*2<h;
  function stockNotes(side) {
    if (!blank) return "";
    const order = side==="A" ? t("A 面先銑平基準面，再粗銑外形並加工本面特徵。") :
      t("翻至 B 面，以已加工平面與方正側邊定位，精銑餘料及第二面。");
    const dims = ns => ns.map(fmt).join(" × ")+" mm";
    const vise = showRails ? '<div>'+t(rail.assumed?"假設虎鉗":"虎鉗")+'　'+t("鉗口寬 × 高")+' '+
      dims([rail.jawWidth,rail.jawHeight])+'　'+t("最大開口")+' '+fmt(rail.opening)+' mm</div>'+
      '<div>'+t("等高墊塊兩支（長 × 寬 × 高）")+' '+dims([rail.length,rail.width,rail.height])+'</div>'+
      '<div>'+t("墊塊沿 X 置中，靠齊 ±Y 兩側夾持邊。B 面改靠成品外緣。")+'</div>'+
      '<strong>'+t("僅供示意，實際夾持力與治具干涉尚未驗證。")+'</strong>' :
      '<strong>'+t("無可用的墊塊建議，請交由架機師傅覆核。")+'</strong>';
    return '<aside><b>'+order+'</b><div>'+t("方料尺寸")+' '+dims(stock)+'　'+t("夾持高度")+' '+
      fmt(blank.grip)+' mm</div>'+vise+'</aside>';
  }

  // The front and rear frames use the lower left of the visible face as origin.
  function drawing(s,index) {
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
      return '<circle cx="'+x+'" cy="'+(h-y)+'" r="'+(dia/2)+'"/>'+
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
  const confirm = {revision:"圖號與版次",orientation:"工件朝向",fixture:"夾持與靠邊",zero:"原點與找正",tools:"實刀與刀補"};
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
    const ops=p.ops.map((o,j)=>[j+1,txt(o.group),t(methods[o.method]??o.method),txt(o.tool),"T"+fmt(o.slot),"Ø"+fmt(o.diameter)]);
    const marks=Object.entries(confirm).map(([key,label])=>'<span>'+(checks?.[s.id]?.[key]===true?"☑ ":"□ ")+t(label)+'</span>').join("");
    return '<section>'+header(txt(p.name)+"　"+side)+
      '<div class="hash">NC SHA-256　'+txt(p.nc_sha256)+'</div>'+
      '<p>'+t("定位與夾持")+'　'+txt(meta.datum)+'</p>'+
      '<div>G'+fmt(p.wcs)+'　'+t("模型原點")+' ('+xyz(s.model_origin_mm)+') mm　'+t("機台偏置")+' ('+xyz(p.origin_mm)+') mm</div>'+
      (i?'<strong>'+t("翻面後重新找正，核對前一面的剩料與孔位。")+'</strong>':"")+stockNotes(s.id)+
      drawing(s,i)+(holes.length?table(["孔組","尺寸與數量","孔深 mm","加工要求","孔中心 XY（mm）"],holes):"")+
      table(["順序","孔組","工法","刀具","刀位","刀徑 mm"],ops)+
      '<p class="checks">'+marks+'</p>'+stop+'</section>';
  });
  const measured = measurements.map(m=>[txt(m.id),fmt(m.nominal),fmt(m.min),fmt(m.max),m.actual==null?"________":fmt(m.actual)]);
  const gaps = [...new Set(result.blockers ?? [])];
  const review = '<section>'+header(t("首件實測"))+
    (measured.length?table(["量測項目","公稱值","下限","上限","實測值"],measured):'<p>'+t("尚未指定首件量測項目。")+'</p>')+
    '<p>'+t("檢驗人")+' __________________　'+t("日期")+' __________________</p>'+
    '<h2>'+t("待確認事項")+'</h2><ul>'+gaps.map(b=>'<li>'+t(b)+'</li>').join("")+'</ul>'+stop+'</section>';
  return '<!doctype html><html lang="'+esc(typeof uiLanguage==="string"?uiLanguage:"zh-TW")+'"><head><meta charset="utf-8">'+
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">'+
    '<title>'+title+' · '+txt(meta.drawing)+'</title><style>'+
    '@page{size:A4;margin:13mm}body{color:#152f41;font:10pt/1.5 system-ui,sans-serif;margin:0;overflow-wrap:anywhere}'+
    'section{max-width:184mm;margin:0 auto;break-before:page}section:first-of-type{break-before:auto}'+
    'header,.checks{display:flex;justify-content:space-between;gap:.6em;flex-wrap:wrap}header{border-bottom:2px solid #00756b;padding-bottom:6px}'+
    'header b,.stop{color:#953900;font-weight:700}.stop{border:1px solid;padding:8px}.hash{font:9pt/1.55 monospace}'+
    'h1{font-size:15pt;margin:8px 0}h2{font-size:12pt}p{margin:7px 0}svg{display:block;width:100%;height:54mm;margin-top:8px}'+
    'aside{font:9pt/1.4 system-ui,sans-serif;background:#fff7df;border-left:3px solid #916827;padding:4px 8px;break-inside:avoid}aside+svg{height:44mm}'+
    'svg circle:not([stroke]){stroke:#195e62;stroke-width:1.2;vector-effect:non-scaling-stroke;fill:#e5f5f2}svg g[stroke-dasharray] circle{stroke:#6d7a80;stroke-width:inherit;vector-effect:none;fill:none}'+
    '.legend{text-align:center;color:#43596a}table{width:100%;border-collapse:collapse;margin:9px 0;font-size:9pt}'+
    'tr,.checks,.stop,svg{break-inside:avoid}td,th{text-align:left;padding:4px 6px;border:1px solid #adbdc5}th{background:#edf3f4}'+
    printPages+'@media screen{section{padding:20px;border-bottom:2px dashed #bbc9d2}}</style></head><body>'+sheets.join("")+review+'</body></html>';
}
