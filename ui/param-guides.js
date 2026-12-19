// Per-parameter schematics for the toolpath editor. Each entry pairs a one-line
// explanation with a small drawing (viewBox 0 0 120 60): grey is material, orange is
// the tool or its path, thin lines are dimensions. Switchable to keep forms compact.
// Modes: "off", "each" (a small drawing per row) or "iso" (one labelled isometric view).
let paramGuideMode = "each";
try {
  const saved = localStorage.getItem("open-jcam.param-guides");
  paramGuideMode = saved === "0" ? "off" : ["off", "each", "iso"].includes(saved) ? saved : "each";
} catch { /* Session preference still applies. */ }
const paramGuides = {
  link_side_mm: ["從切削刀位到轉折點的裝夾 XY 距離上限。", g => {
    g.body("M8 14H74V23H8Z M8 46H110V51H8Z");
    g.cut("M34 40H96V9m-4 5l4-5l4 5");
    g.dim("M34 56H96");
  }],
  link_max_turns: ["繞過隔板時允許使用的轉折點數。", g => {
    g.body("M12 21H76V28H12Z M45 36H108V43H45Z");
    g.cut("M43 10H90V32H29V51H103m-5-4l5 4l-5 4");
  }],
  link_axis_search: ["側移直通受阻時，允許改變一次刀軸再抬升，最多 30°。", g => {
    g.body("M8 10H74V18H8Z M101 10H114V18H101Z M8 53H114V59H8Z");
    g.cut("M33 46H88V5m-4 5l4-5l4 5 M88 46L71 25");
    g.arc("M79 35A14 14 0 0 1 88 32");
  }],
  fixture_bounds_mm: ["規劃時將治具安全間距計入刀具掃掠。", g => {
    g.body("M8 50H112V57H8Z M65 26H101V42H65Z");
    g.line("M60 21H106V47H60Z", true);
    g.cut("M47 47L23 16M34 41L18 20M49 35L33 15");
  }],
  length: ["加工範圍沿 X 方向的長度。", g => { g.body("M18 16H102V44H18Z"); g.dim("M18 52H102");  }],
  width: ["加工範圍沿 Y 方向的寬度。", g => { g.body("M18 10H102V46H18Z"); g.dim("M110 10V46");  }],
  floor: ["底面先保留的厚度，留給後續精加工。", g => { g.body("M8 12H30V48H90V12H112V56H8Z"); g.hatch("M30 42H90V48H30Z"); g.cut("M30 42H90");  }],
  side: ["側壁先保留的厚度，留給後續精加工。", g => { g.body("M8 12H36V56H8Z M84 12H112V56H84Z M8 48H112V56H8Z"); g.hatch("M36 12H42V48H36Z M78 12H84V48H78Z"); g.cut("M42 12V48M78 12V48");  }],
  radius: ["圓柱或球面的半徑。", g => { g.body("M20 56A40 40 0 0 1 100 56Z"); g.dim("M60 56L86 26");  }],
  chord: ["曲線用直線段逼近時允許的最大偏差。越小越精細、刀位越多。", g => { g.line("M10 50Q60 0 110 50"); g.cut("M10 50L35 27L60 20L85 27L110 50"); g.dim("M60 20V25"); }],
  allow: ["沿曲面法向保留的材料厚度。0 表示加工到曲面。", g => { g.body("M8 56V40Q60 14 112 40V56Z"); g.line("M8 34Q60 8 112 34", true);  }],
  angle: ["刀具刀尖的夾角，例如 90° 倒角刀或 118° 鑽頭。", g => { g.cut("M42 10H78V30L60 52L42 30Z"); g.line("M60 52L48 38M60 52L72 38"); g.arc("M52 44A10 10 0 0 0 68 44"); }],
  hole_dia: ["加工完成後的孔徑。", g => { g.body("M8 8H112V52H8Z"); g.hole(60, 30, 16); g.dim("M44 30H76"); }],
  pilot: ["已經存在的底孔直徑，會從這個尺寸開始擴大。", g => { g.body("M8 8H112V52H8Z"); g.hole(60, 30, 18); g.line("M60 30m-8 0a8 8 0 1 0 16 0a8 8 0 1 0 -16 0", true); }],
  c_deg: ["C 軸（繞 Z）分度角度。", g => { g.line("M60 52V8", true); g.arc("M40 40A22 10 0 1 0 80 40"); g.cut("M80 40l-6-5m6 5l-7 2");  }],
  a_deg: ["A 軸（繞 X）分度角度。", g => { g.line("M8 30H112", true); g.arc("M52 12A10 20 0 1 0 52 48"); g.cut("M52 48l6-4m-6 4l2-7");  }],
  station: ["車削位置距離端面的 Z 距離。", g => { g.body("M14 18H96V44H14Z"); g.line("M96 10V52"); g.dim("M66 52H96"); g.cut("M62 8V18"); }],
  channel: ["槽的寬度。", g => { g.body("M8 12H44V56H8Z M76 12H112V56H76Z M8 46H112V56H8Z"); g.dim("M44 24H76"); }],
  pitch: ["螺紋螺距，或螺旋下刀每圈下降的深度。", g => { g.cut("M30 10L90 18L30 26L90 34L30 42L90 50"); g.dim("M98 18V34"); }],
  cell: ["高度格的網格邊長。越小越貼合曲面，但計算越久。", g => { g.grid(14, 10, 92, 42, 6, 4); g.hatch("M44 20.5H59.3V31H44Z"); }],
  cap: ["球冠加工範圍的截止極角，從頂點量起。", g => { g.body("M14 50A46 46 0 0 1 106 50Z"); g.line("M60 50V6", true); g.line("M60 50L92 18", true); g.arc("M60 22A28 28 0 0 1 80 30"); }],
  stock_r: ["車削毛坯的半徑。", g => { g.body("M14 14H100V46H14Z"); g.line("M8 30H112", true); g.dim("M106 30V14"); }],
  hand: ["螺紋旋向：右旋或左旋。", g => { g.cut("M30 44C30 10 90 50 90 16"); g.cut("M90 16l-6 2m6-2l-1 6");  }],
  tool_width: ["切槽刀的刃寬。", g => { g.body("M8 34H112V56H8Z"); g.cut("M50 6H70V34H50Z"); g.dim("M50 40H70"); }],
  groove_width: ["要切出的槽寬，可大於刀寬，會分多刀完成。", g => { g.body("M8 30H40V56H8Z M80 30H112V56H80Z M8 48H112V56H8Z"); g.dim("M40 24H80"); }],
  surface_step: ["沿曲面量的相鄰刀路間距。", g => { g.body("M8 56V40Q60 14 112 40V56Z"); for (const x of [22, 42, 62, 82, 100]) g.cut("M" + x + " " + (40 - Math.sin((x - 8) / 104 * Math.PI) * 13) + "v-6"); }],
  offset: ["輪廓加工在線的內側或外側。", g => { g.line("M30 14H90V46H30Z"); g.cut("M24 8H96V52H24Z"); g.line("M36 20H84V40H36Z", true); }],
  bevel: ["倒角的寬度。", g => { g.body("M8 20H90L104 34V56H8Z"); g.cut("M90 20L104 34"); g.dim("M90 14H104"); }],
  flute: ["刀具可切削的刃長，用來檢查切深是否超過。", g => { g.tool(60, 6, 44, 10); g.hatch("M50 30H70V50H50Z"); g.dim("M78 30V50"); }],
  engagement: ["刀具與材料接觸的最大角度，越小刀具負荷越穩定。", g => { g.body("M8 8H112V52H8Z"); g.hole(60, 30, 14); g.arc("M60 16A14 14 0 0 1 74 30"); g.line("M60 30L60 16M60 30L74 30"); }],
  split: ["淺陡分區的分界角：比這個角度陡的區域另外加工。", g => { g.body("M8 56V44H50L80 14H112V56Z"); g.arc("M62 44A12 12 0 0 0 58 36");  }],
  split_angle: ["淺陡分區的分界角：比這個角度陡的區域另外加工。", g => { g.body("M8 56V44H50L80 14H112V56Z"); g.arc("M62 44A12 12 0 0 0 58 36");  }],
  previous_dia: ["前一把刀的球徑。比它小的角落會留下殘料，本工序只清這些地方。", g => { g.body("M8 12L60 54L112 12V58H8Z"); g.line("M60 22m-14 0a14 14 0 1 0 28 0a14 14 0 1 0 -28 0", true); g.cut("M60 40m-6 0a6 6 0 1 0 12 0a6 6 0 1 0 -12 0");  }],
  rest_mode: ["一刀清角沿角落走一刀；多刀清角在殘料帶內來回多道。", g => { g.body("M8 12L60 54L112 12V58H8Z"); g.cut("M60 50V44"); for (const x of [44, 52, 68, 76]) g.line("M" + x + " " + (12 + (x < 60 ? x - 8 : 112 - x) * 42 / 52) + "v-5", true);  }],
  rest_min: ["殘料比這個薄就不加工，避免在已經乾淨的地方空跑。", g => { g.body("M8 12L60 54L112 12V58H8Z"); g.hatch("M50 46L60 54L70 46Q60 38 50 46Z"); g.dim("M86 42V50");  }],
  subdivisions: ["每條三角形邊再細分的次數，越多越貼合曲面。", g => { g.line("M20 52L60 8L100 52Z"); g.line("M40 30L80 30L60 52L40 30", true); }],
  count: ["沿圓周平均分布的孔數。", g => { g.line("M60 30m-22 0a22 22 0 1 0 44 0a22 22 0 1 0 -44 0", true); for (const a of [0, 1.57, 3.14, 4.71]) g.hole(60 + 22 * Math.cos(a), 30 + 22 * Math.sin(a), 4); }],
  bolt: ["孔位所在節圓的半徑。", g => { g.line("M60 30m-22 0a22 22 0 1 0 44 0a22 22 0 1 0 -44 0", true); g.hole(82, 30, 4); g.dim("M60 30H78"); }],
  feed_mm_min: ["切削時的進給速度。", g => { g.body("M8 40H112V56H8Z"); g.tool(40, 12, 28); g.cut("M54 34H100m-6-4l6 4l-6 4"); }],
  entry_feed_mm_min: ["下刀與切入時的進給速度，通常比切削進給低。", g => { g.body("M8 40H112V56H8Z"); g.tool(60, 4, 22); g.cut("M84 10V36m-4-6l4 6l4-6"); }],
  spindle_rpm: ["主軸每分鐘轉速。", g => { g.tool(60, 8, 40, 12); g.arc("M42 22A18 6 0 1 0 78 22"); g.cut("M78 22l-6-3m6 3l-5 4"); }],
  safePlane: ["所有連接移動走這個高度，避免快速移動撞到工件或治具。", g => { g.body("M8 40H112V56H8Z M70 30H90V40H70Z"); g.line("M4 12H116", true); g.cut("M24 40V12H100V40");  }],
  zTop: ["高於這個高度的切削不加工。", g => { g.body("M8 20H112V56H8Z"); g.line("M4 30H116", true); g.hatch("M8 20H112V30H8Z");  }],
  zBottom: ["低於這個高度的切削依「下限處理」修剪或壓平。", g => { g.body("M8 12H112V56H8Z"); g.line("M4 40H116", true); g.hatch("M8 40H112V56H8Z");  }],
};
// Technical illustrations use the same palette for sectioned stock, cutter and
// dimensions. Keep dimension text in HTML so it remains legible at narrow widths.
Object.assign(paramGuides,{
  target_r:["從車削中心線量到成品外圓。",g=>{g.body("M12 9H42V16H94V44H42V51H12Z");g.line("M6 30H112 M94 16H110",true);g.dim("M104 16V30");}],
  bore_r:["從車削中心線量到既有內孔壁。",g=>{g.body("M12 6H94V19H12Z M12 41H94V54H12Z");g.line("M6 30H112 M94 19H110",true);g.dim("M104 19V30");}],
  turn_len:["從端面沿主軸量到車削終點。",g=>{g.body("M12 14H42V20H98V42H42V48H12Z");g.line("M42 15V4M98 19V4M7 31H111",true);g.dim("M42 8H98");}],
  starts:["不同起點的螺旋線數。",g=>{g.body("M13 12H107V48H13Z");for(const x of [18,48,78]){g.cut("M"+x+" 12l13 36");g.line("M"+(x+15)+" 12l13 36");}}],
  thread_depth:["沿半徑方向量測牙頂到牙底的距離。",g=>{g.body("M9 14L23 36L37 14L51 36L65 14L79 36L93 14V54H9Z");g.line("M93 14H112M79 36H112",true);g.dim("M105 14V36");}],
  thread_side:["內螺紋加工孔壁，外螺紋加工外圓。",g=>{g.body("M9 12H105V23H9Z M9 37H105V48H9Z");g.cut("M20 12H60M65 37H98");g.line("M6 30H111",true);}],
  spacing:["沿同一道刀路量測相鄰刀位的距離。",g=>{g.body("M8 38H112V54H8Z");g.line("M9 31H111");for(const x of [15,45,75,105])g.hole(x,31,2.5);g.dim("M45 15H75");g.line("M45 15V31M75 15V31",true);}],
  slope:["V 谷單側高度變化與水平距離的比值。",g=>{g.body("M8 10L60 48L112 10V56H8Z");g.line("M60 48H112V10",true);g.cut("M60 48L112 10");}],
  flank:["側刃相對刀軸的夾角。",g=>{g.body("M50 6H70V24L90 52H30L50 24Z");g.line("M70 24V56",true);g.cut("M70 24L90 52");g.arc("M70 42A18 18 0 0 0 81 39");}],
  cut_direction:["箭頭表示進給方向，弧線表示主軸旋轉方向。選「來回」後，可設定折返方式。", (g,v)=>{
    g.body("M8 40H112V56H8Z");g.hole(33,26,14);
    g.cut("M21 19A14 14 0 0 1 46 21l-6-3m6 3l1-6");
    if(v==="zigzag")g.cut("M52 15H102V31H52l6-4m-6 4l6 4");
    else if(v==="conventional")g.cut("M104 24H56l7-5m-7 5l7 5");
    else if(v==="climb")g.cut("M56 24H104l-7-5m7 5l-7 5");
    else g.line("M56 24H104",true);
  }],
  zigzag_retract:["提刀會先退到安全高度，再從同一側反向切削。不提刀會直接銜接相鄰刀路，跨島、跨缺口或無法確認間距時仍會退刀。", (g,v)=>{
    const lift=v==="retract";
    g.body("M8 44H112V56H8Z");
    g.line("M8 18H112",true);
    g.tool(33,lift?2:28,16,7);
    if(lift)g.cut("M45 44V18H94V44l-4-6m4 6l4-6");
    else g.cut("M45 44H94l-6-4m6 4l-6 4");
  }],
  depth:["從頂面（Z0）往下量到加工底部的深度。",g=>{g.body("M7 12H31V45H77V12H91V55H7Z");g.line("M91 12H113M77 45H113",true);g.dim("M105 12V45");}],
  down:["每一層最多往下切多深；總深度會自動分成幾層。",g=>{g.body("M8 10H24V23H46V37H68V50H92V56H8Z");g.line("M24 23H112M46 37H112",true);g.cut("M26 23H46M48 37H68");g.dim("M103 23V37");}],
  step:["相鄰兩道刀路的水平間距。越小表面越平順，但加工越久。",g=>{g.body("M7 7H86V53H7Z");for(const y of [14,30,46])g.cut("M14 "+y+"H78");g.line("M78 14H110M78 30H110",true);g.dim("M102 14V30");}],
  scallop:["相鄰兩道球刀刀路之間允許留下的殘脊高度。",g=>{g.body("M6 29Q26 53 46 29Q66 53 86 29V55H6Z");g.line("M46 29H113M26 41H113",true);g.dim("M104 29V41");g.cut("M8 20Q26 61 44 20");}],
  dia:["實際切削直徑。指定刀庫刀具時會自動帶入刀具直徑。",g=>{g.tool(60,6,31,15);g.line("M45 38V55M75 38V55",true);g.dim("M45 49H75");}],
  safe:["刀具在工件頂面上方多高開始下刀，也是快速移動的高度。",g=>{g.body("M8 44H112V56H8Z");g.tool(45,5,19,10);g.line("M55 24H101",true);g.dim("M90 24V44");}],
  peck:["分段鑽孔時每次下刀的深度，之後會退刀排屑。",g=>{g.body("M8 12H39V40L51 48L63 40V12H86V55H8Z");g.cut("M47 4V25l-4-5m4 5l4-5M55 24V39l-4-5m4 5l4-5");g.line("M47 25H111M55 39H111",true);g.dim("M103 25V39");}],
  lift:["斷屑鑽每次回提的距離。",g=>{g.body("M8 10H39V43L51 51L63 43V10H92V56H8Z");g.cut("M51 43V25l-4 5m4-5l4 5");g.line("M51 43H112M51 25H112",true);g.dim("M104 25V43");}],
});
for(const [key,line] of Object.entries({neck:"M51 16H69",head_h:"M89 32V48",opening:"M43 6H77",lip:"M15 13V31"})){
  paramGuides[key]=["",g=>{
    g.body("M7 13H43V31H26V50H94V31H77V13H113V56H7Z");
    g.tool(60,4,28,9);g.tool(60,32,16,25);g.dim(line);
  }];
}
for(const [key,line] of Object.entries({nx:"M18 6H102",ny:"M110 13V53",top:"M32 23H46V33H32Z",stock_grid:"M46 33H74V43H46Z",base:"M12 52H108",mesh_origin:"M18 13H46M18 13V33"})){
  paramGuides[key]=["",g=>{g.grid(18,13,84,40,6,4);if(key==="nx"||key==="ny")g.dim(line);else g.cut(line);}];
}
for(const key of ["start_angle","stop_angle","sweep_deg","arc_start_deg","arc_center","pattern_center"]){
  paramGuides[key]=["",g=>{g.hole(60,30,24);g.line("M60 30V6M60 30H84M60 30L43 13",true);if(key.endsWith("center"))g.cut("M55 30H65M60 25V35");else g.arc(key.startsWith("start")?"M60 13A17 17 0 0 0 48 18":"M48 18A17 17 0 0 1 77 30");}];
}
const sketchFields = new Set(["boundary","poly_islands","islands","holes","path","polar_path","width_path","profile","wrap","rot_path"]);
function coordinateSketch(g,raw,key) {
  // Use an equal XY scale. The input may be midway through an edit.
  let data;
  try {
    data=JSON.parse(raw);
    checkMethodValue(data,CAM_METHODS.fields[key]);
  } catch { return; }
  const rings=key==="poly_islands"?data:key==="islands"?
    data.map(([x,y,u,v])=>[[x,y],[u,y],[u,v],[x,v]]):[data];
  const points=rings.flat();
  if (!points.length) return;
  const xs=points.map(p=>p[0]),ys=points.map(p=>p[1]);
  const left=Math.min(...xs),right=Math.max(...xs),bottom=Math.min(...ys),top=Math.max(...ys);
  const scale=Math.min(102/(right-left||.001),46/(top-bottom||.001));
  const project=([x,y])=>[60+scale*(x-(left+right)/2),30-scale*(y-(bottom+top)/2)];
  const closed=["boundary","poly_islands","islands"].includes(key);
  if(key==="holes"){
    for(const q of points){
      const [x,y]=project(q);
      g.hole(x,y,3.2);g.cut(`M${x-1} ${y}h2M${x} ${y-1}v2`);
    }
  } else for(const ring of rings){
    const d="M"+ring.map(q=>project(q).join(" ")).join("L")+(closed?"Z":"");
    if(closed)g.body(d);
    g.cut(d);
  }
}
for (const key of sketchFields) paramGuides[key]=["",(g,v)=>coordinateSketch(g,v,key)];
paramGuides.prepared=["",g=>{g.body("M8 7H112V53H8Z");g.cut("M17 43L37 23H66L80 35L102 15");}];
for(const key of ["ruled_low","ruled_high","rail0","rail1","mesh","surface_mesh","seed_edges","native_contact_rows","native_source","native_step_mm","native_clearance_z"]){
  paramGuides[key]=["",g=>{
    const a="M12 24L42 11L76 18L106 8",b="M12 50L42 37L76 44L106 34";
    g.line(a+" "+b+" M12 24V50L42 11V37L76 18V44L106 8V34");
    g.cut(key==="ruled_low"||key==="rail0"?b:key==="seed_edges"?"M12 24L42 11":a);
  }];
}
let guideSequence = 0;
function guidePaint(svg) {
  const id = "diagram-" + (++guideSequence);
  const defs = document.createElementNS(svg.namespaceURI,"defs");
  defs.innerHTML = `
    <linearGradient id="${id}-stock" x2=".25" y2="1">
      <stop stop-color="#f9fbfd"/><stop offset=".38" stop-color="#d2dde3"/><stop offset="1" stop-color="#98acb9"/>
    </linearGradient>
    <linearGradient id="${id}-steel">
      <stop stop-color="#485d70"/><stop offset=".24" stop-color="#bbcbd6"/><stop offset=".41" stop-color="#f7fbff"/><stop offset=".74" stop-color="#97aab8"/><stop offset="1" stop-color="#415465"/>
    </linearGradient>
    <linearGradient id="${id}-carbide">
      <stop stop-color="#8a561e"/><stop offset=".3" stop-color="#e7ae56"/><stop offset=".48" stop-color="#fff1b8"/><stop offset="1" stop-color="#9f6420"/>
    </linearGradient>
    <marker id="${id}-arrow" viewBox="0 0 6 6" refX="5.8" refY="3" markerWidth="4" markerHeight="4" orient="auto-start-reverse"><path d="M0 0L6 3L0 6Z" fill="#0065a4"/></marker>`;
  svg.append(defs);
  for(const name of ["stock","steel","carbide","arrow"])svg.style.setProperty("--"+name,"url(#"+id+"-"+name+")");
}
function paramGuide(key, title, value) {
  const entry = paramGuides[key];
  const box = el("span", undefined, "param-guide");
  const ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 120 60");
  svg.setAttribute("role","img");
  const description = document.createElementNS(ns,"title");
  description.textContent = title;
  svg.append(description);
  guidePaint(svg);
  const node = (tag, attrs) => { const n = document.createElementNS(ns, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); svg.append(n); };
  const g = {
    body: d => node("path", {d, class:"pg-body"}),
    hatch: d => node("path", {d, class:"pg-hatch"}),
    cut: d => node("path", {d, class:"pg-cut"}),
    line: (d,dashed) => node("path",{d,class:"pg-line","stroke-dasharray":dashed?"3 2":"none"}),
    arc: d => node("path",{d,class:"pg-cut"}),
    dim: d => node("path",{d,class:"pg-dim"}),
    hole: (x,y,r) => node("circle",{cx:x,cy:y,r,class:"pg-hole"}),
    tool: (x,y,h,r=7) => {
      node("rect",{x:x-r,y,width:r*2,height:h,rx:.8,fill:"var(--steel)",stroke:"#425765","stroke-width":.7});
      const a=x-r,b=x+r,z=y+h;
      for(let i=0;i<2;i++){
        const t=z-h*.32*i;
        node("path",{d:`M${a} ${t} Q${x} ${t-h*.05} ${b} ${t-h*.36} V${t-h*.53} Q${x} ${t-h*.19} ${a} ${t-h*.14}Z`,fill:"var(--carbide)",stroke:"#765122","stroke-width":.45});
      }
    },
    grid:(x,y,w,h,nx,ny)=>{
      g.body(`M${x} ${y}h${w}v${h}h${-w}Z`);
      for(let i=1;i<nx;i++)g.line(`M${x+w*i/nx} ${y}v${h}`);
      for(let j=1;j<ny;j++)g.line(`M${x} ${y+h*j/ny}h${w}`);
    }
  };
  entry[1](g,value);
  box.append(svg);
  return box;
}

// One selected dimension at a time. The isometric view supplies context, the
// orthographic inset shows the exact measurement without perspective distortion.
function methodScene(spec) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg","svg");
  svg.setAttribute("viewBox","0 0 200 148");
  svg.setAttribute("aria-label",spec.label);
  svg.setAttribute("role","img");
  svg.classList.add("method-scene");
  guidePaint(svg);
  function path(d,fill,stroke="#526879",width=.85){
    const p=document.createElementNS(svg.namespaceURI,"path");
    for(const [k,v] of Object.entries({d,fill,stroke,"stroke-width":width,"stroke-linejoin":"round"}))p.setAttribute(k,v);
    svg.append(p);
  }
  if(spec.tool_role==="turn"){
    path("M39 34L152 54C182 59 167 125 142 120L30 100C1 94 12 29 39 34Z","var(--stock)");
    path("M154 54C183 59 169 125 141 120C113 115 126 49 154 54Z","var(--steel)");
    path("M151 72C163 74 156 105 144 103C132 101 139 70 151 72Z","#35495b");
    path("M114 40L137 8L173 15L150 49Z","var(--steel)");
    path("M114 40L150 49V64L114 56Z","#506272");
    path("M100 52L122 36L143 48L121 58Z","var(--carbide)");
    path("M98 45L52 37l8 -3m-8 3l6 6","none","#008479",2);
    return svg;
  }
  path("M9 76L88 112L191 66V96L88 142L9 106Z","#8499a9");
  path("M9 76L88 112V142L9 106Z","var(--stock)");
  path("M9 76L112 30L191 66L88 112Z","var(--stock)");
  const drilling=spec.family===2;
  if(drilling){
    for(const [x,y] of [[54,74],[99,54],[99,92],[144,72]])
      path(`M${x-12} ${y}a12 6 0 1 0 24 0a12 6 0 1 0 -24 0`,"#43586b");
  } else if(spec.family===4 || spec.family===5){
    for(let i=0;i<7;i++)path(`M${25+i*10} ${76+i*4.5}q30 -38 54 -32t34 -8`,"none","#008479",1.6);
  } else {
    path("M38 76L112 43L162 66L88 99Z","#536978");
    path("M38 76L112 43V59L55 84Z","#738b9a");
    path("M55 84L112 59L145 74L88 99Z","var(--stock)");
    path("M66 84L112 64L122 69L76 89L86 94L132 74","none","#008479",2);
  }
  const x=drilling?99:102, y=drilling?54:73;
  path(`M${x-8} 27h16V${y}l-8 ${drilling?5:2}l-8 ${drilling?-5:-2}Z`,"var(--carbide)");
  for(let h=y;h>39;h-=10)path(`M${x-8} ${h}q11 -3 16 -10v-5q-5 7 -16 10Z`,"var(--steel)");
  path(`M${x-15} 9q15 -8 30 0v19l-6 6q-9 4 -18 0l-6 -6Z`,"var(--steel)");
  path(`M${x-15} 9q15 8 30 0M${x-15} 25q15 8 30 0`,"none");
  return svg;
}
function paramGuideSwitch(host,method,before) {
  const rows = [...host.querySelectorAll(".orca-row[data-guide]")].filter(r=>paramGuides[r.dataset.guide]);
  if (!rows.length) return;
  const bar=el("div",undefined,"param-modes"), overview=el("div",undefined,"param-iso");
  bar.setAttribute("role","radiogroup");
  bar.setAttribute("aria-label","參數圖示說明");
  bar.append(el("span","參數圖示說明","param-modes-label"));
  host.insertBefore(bar,before);
  host.insertBefore(overview,before);
  const spec=CAM_METHODS.methods[method], detail=el("div",undefined,"guide-detail");
  const picker=el("select");
  picker.setAttribute("aria-label","圖解參數");
  choices(picker,Object.fromEntries(rows.map(r=>[r.dataset.guide,r.dataset.title])),rows[0].dataset.guide);
  function syncOption(row) {
    const option = [...picker.options].find(o => o.value === row.dataset.guide);
    if (option) option.hidden = option.disabled = row.hidden;
  }
  const scene=methodScene(spec);
  overview.append(picker,scene,detail);
  let selected;
  function show(row) {
    selected?.classList.remove("hot");
    selected=row;
    const {guide:key,title}=row.dataset;
    const input=row.guideInput ?? row.querySelector("input,select,textarea");
    picker.value=key;
    const readout=input.getAttribute("aria-invalid")==="true"?"—":input.tagName==="SELECT"?input.selectedOptions[0]?.textContent:
      input.tagName==="TEXTAREA"?"":input.type==="checkbox"?(input.checked?"✓":"—"):
      input.value?input.value+" "+splitUnit(title)[1]:"—";
    if(paramGuideMode==="iso")row.classList.add("hot");
    detail.replaceChildren(paramGuide(key,title,input.value),uiVerbatim(el("strong",readout)));
    if(paramGuides[key][0])detail.append(el("p",paramGuides[key][0]));
  }
  picker.onchange=()=>show(rows.find(r=>r.dataset.guide===picker.value));
  for(const row of rows) {
    syncOption(row);
    const {guide:key,title}=row.dataset;
    const input=row.guideInput ?? row.querySelector("input,select,textarea");
    const thumb=el("span",undefined,"guide-thumb");
    thumb.setAttribute("role","button");
    thumb.title = uiText("圖解 · ")+uiText(title);
    thumb.tabIndex=0;
    thumb.append(paramGuide(key,title,input.value));
    row.prepend(thumb);
    function expand(e) {
      e.preventDefault();
      const dialog=el("dialog",undefined,"guide-dialog");
      const close=el("button","關閉");
      close.onclick=()=>dialog.close();
      dialog.onclose=()=>dialog.remove();
      show(row);
      dialog.append(el("h2",title),detail,close);
      dialog.addEventListener("close",()=>overview.append(detail));
      host.append(dialog);
      dialog.showModal();
    }
    thumb.onclick=expand;
    thumb.onkeydown=e=>{if(e.key==="Enter"||e.key===" ")expand(e);};
    if(paramGuides[key][0])row.querySelector(".orca-name").append(el("small",paramGuides[key][0],"guide-text"));
    if (row.guideInput) input.addEventListener("focus",()=>{if(paramGuideMode==="iso")show(row);});
    row.addEventListener("focusin",()=>{if(paramGuideMode==="iso")show(row);});
    input.addEventListener("input",()=>{
      if(key==="cut_direction" || key==="zigzag_retract" || sketchFields.has(key))thumb.replaceChildren(paramGuide(key,title,input.value));
      if(paramGuideMode==="iso")show(row);
    });
    input.addEventListener("guide-refresh",()=>{
      syncOption(row);
      if(selected===row)show(row.hidden ? rows.find(r=>!r.hidden) : row);
    });
  }
  function setMode(mode) {
    paramGuideMode=mode;
    overview.hidden=mode!=="iso";
    for(const r of rows)r.classList.toggle("with-guide",mode==="each");
    for(const b of bar.querySelectorAll("button"))b.setAttribute("aria-checked",String(b.value===mode));
    show(selected??rows[0]);
  }
  for(const [mode,title] of [["off","關閉圖解"],["each","逐項小圖"],["iso","等角總覽"]]){
    const b=el("button",title,"param-mode");
    b.type="button";b.value=mode;b.setAttribute("role","radio");
    b.onclick=()=>{setMode(mode);try{localStorage.setItem("open-jcam.param-guides",mode);}catch{}};
    bar.append(b);
  }
  setMode(paramGuideMode);
}
