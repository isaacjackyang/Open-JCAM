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
  safe: ["刀具在工件頂面上方多高開始下刀，也是快速移動的高度。", g => { g.body("M8 40H112V56H8Z"); g.tool(60, 8, 22); g.dim("M86 22V40"); g.text(90, 33, "淨空"); }],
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
  dia: ["實際切削直徑。指定刀庫刀具時會自動帶入刀具直徑。", g => { g.tool(60, 6, 34, 14); g.dim("M46 50H74"); g.text(48, 58, "Ø"); }],
  depth: ["從頂面（Z0）往下量到加工底部的深度。", g => { g.body("M8 14H40V52H80V14H112V56H8Z"); g.dim("M92 14V52"); g.line("M80 52H96", true); g.text(96, 36, "深度"); }],
  down: ["每一層最多往下切多深；總深度會自動分成幾層。", g => { g.body("M8 14H112V56H8Z"); for (const y of [24, 34, 44]) g.cut("M24 " + y + "H96"); g.dim("M104 24V34"); g.text(104, 20, "層深"); }],
  step: ["相鄰兩道刀路的水平間距。越小表面越平順，但加工越久。", g => { g.body("M8 8H112V52H8Z"); for (const y of [16, 26, 36, 46]) g.cut("M16 " + y + "H104"); g.dim("M110 26V36"); }],
  length: ["加工範圍沿 X 方向的長度。", g => { g.body("M18 16H102V44H18Z"); g.dim("M18 52H102"); g.text(56, 60, "X"); }],
  width: ["加工範圍沿 Y 方向的寬度。", g => { g.body("M18 10H102V46H18Z"); g.dim("M110 10V46"); g.text(112, 30, "Y"); }],
  floor: ["底面先保留的厚度，留給後續精加工。", g => { g.body("M8 12H30V48H90V12H112V56H8Z"); g.hatch("M30 42H90V48H30Z"); g.cut("M30 42H90"); g.text(44, 38, "底留量"); }],
  side: ["側壁先保留的厚度，留給後續精加工。", g => { g.body("M8 12H36V56H8Z M84 12H112V56H84Z M8 48H112V56H8Z"); g.hatch("M36 12H42V48H36Z M78 12H84V48H78Z"); g.cut("M42 12V48M78 12V48"); g.text(46, 30, "側留量"); }],
  radius: ["圓柱或球面的半徑。", g => { g.body("M20 56A40 40 0 0 1 100 56Z"); g.dim("M60 56L86 26"); g.text(76, 44, "R"); }],
  chord: ["曲線用直線段逼近時允許的最大偏差。越小越精細、刀位越多。", g => { g.line("M10 50Q60 0 110 50"); g.cut("M10 50L35 27L60 20L85 27L110 50"); g.dim("M60 20V25"); }],
  allow: ["沿曲面法向保留的材料厚度。0 表示加工到曲面。", g => { g.body("M8 56V40Q60 14 112 40V56Z"); g.line("M8 34Q60 8 112 34", true); g.text(52, 14, "留量"); }],
  angle: ["刀具刀尖的夾角，例如 90° 倒角刀或 118° 鑽頭。", g => { g.cut("M42 10H78V30L60 52L42 30Z"); g.line("M60 52L48 38M60 52L72 38"); g.arc("M52 44A10 10 0 0 0 68 44"); }],
  hole_dia: ["加工完成後的孔徑。", g => { g.body("M8 8H112V52H8Z"); g.hole(60, 30, 16); g.dim("M44 30H76"); }],
  pilot: ["已經存在的底孔直徑，會從這個尺寸開始擴大。", g => { g.body("M8 8H112V52H8Z"); g.hole(60, 30, 18); g.line("M60 30m-8 0a8 8 0 1 0 16 0a8 8 0 1 0 -16 0", true); }],
  c_deg: ["C 軸（繞 Z）分度角度。", g => { g.line("M60 52V8", true); g.arc("M40 40A22 10 0 1 0 80 40"); g.cut("M80 40l-6-5m6 5l-7 2"); g.text(86, 24, "C"); }],
  a_deg: ["A 軸（繞 X）分度角度。", g => { g.line("M8 30H112", true); g.arc("M52 12A10 20 0 1 0 52 48"); g.cut("M52 48l6-4m-6 4l2-7"); g.text(30, 16, "A"); }],
  station: ["車削位置距離端面的 Z 距離。", g => { g.body("M14 18H96V44H14Z"); g.line("M96 10V52"); g.dim("M66 52H96"); g.cut("M62 8V18"); }],
  channel: ["槽的寬度。", g => { g.body("M8 12H44V56H8Z M76 12H112V56H76Z M8 46H112V56H8Z"); g.dim("M44 24H76"); }],
  pitch: ["螺紋螺距，或螺旋下刀每圈下降的深度。", g => { g.cut("M30 10L90 18L30 26L90 34L30 42L90 50"); g.dim("M98 18V34"); }],
  cell: ["高度格的網格邊長。越小越貼合曲面，但計算越久。", g => { g.grid(14, 10, 92, 42, 6, 4); g.hatch("M44 20.5H59.3V31H44Z"); }],
  cap: ["球冠加工範圍的截止極角，從頂點量起。", g => { g.body("M14 50A46 46 0 0 1 106 50Z"); g.line("M60 50V6", true); g.line("M60 50L92 18", true); g.arc("M60 22A28 28 0 0 1 80 30"); }],
  stock_r: ["車削毛坯的半徑。", g => { g.body("M14 14H100V46H14Z"); g.line("M8 30H112", true); g.dim("M106 30V14"); }],
  hand: ["螺紋旋向：右旋或左旋。", g => { g.cut("M30 44C30 10 90 50 90 16"); g.cut("M90 16l-6 2m6-2l-1 6"); g.text(54, 58, "R / L"); }],
  tool_width: ["切槽刀的刃寬。", g => { g.body("M8 34H112V56H8Z"); g.cut("M50 6H70V34H50Z"); g.dim("M50 40H70"); }],
  groove_width: ["要切出的槽寬，可大於刀寬，會分多刀完成。", g => { g.body("M8 30H40V56H8Z M80 30H112V56H80Z M8 48H112V56H8Z"); g.dim("M40 24H80"); }],
  surface_step: ["沿曲面量的相鄰刀路間距。", g => { g.body("M8 56V40Q60 14 112 40V56Z"); for (const x of [22, 42, 62, 82, 100]) g.cut("M" + x + " " + (40 - Math.sin((x - 8) / 104 * Math.PI) * 13) + "v-6"); }],
  scallop: ["相鄰兩道球刀刀路之間允許留下的殘脊高度。", g => { g.body("M8 56V40A16 16 0 0 0 40 40A16 16 0 0 0 72 40A16 16 0 0 0 104 40V56Z"); g.dim("M40 40V30"); g.text(44, 30, "殘脊"); }],
  peck: ["分段鑽孔時每次下刀的深度，之後會退刀排屑。", g => { g.body("M8 14H50V56H8Z M70 14H112V56H70Z"); g.cut("M60 4V22M60 22V18M60 18V36"); g.dim("M86 14V26"); }],
  offset: ["輪廓加工在線的內側或外側。", g => { g.line("M30 14H90V46H30Z"); g.cut("M24 8H96V52H24Z"); g.line("M36 20H84V40H36Z", true); }],
  bevel: ["倒角的寬度。", g => { g.body("M8 20H90L104 34V56H8Z"); g.cut("M90 20L104 34"); g.dim("M90 14H104"); }],
  flute: ["刀具可切削的刃長，用來檢查切深是否超過。", g => { g.tool(60, 6, 44, 10); g.hatch("M50 30H70V50H50Z"); g.dim("M78 30V50"); }],
  engagement: ["刀具與材料接觸的最大角度，越小刀具負荷越穩定。", g => { g.body("M8 8H112V52H8Z"); g.hole(60, 30, 14); g.arc("M60 16A14 14 0 0 1 74 30"); g.line("M60 30L60 16M60 30L74 30"); }],
  split: ["淺陡分區的分界角：比這個角度陡的區域另外加工。", g => { g.body("M8 56V44H50L80 14H112V56Z"); g.arc("M62 44A12 12 0 0 0 58 36"); g.text(66, 40, "θ"); }],
  split_angle: ["淺陡分區的分界角：比這個角度陡的區域另外加工。", g => { g.body("M8 56V44H50L80 14H112V56Z"); g.arc("M62 44A12 12 0 0 0 58 36"); g.text(66, 40, "θ"); }],
  previous_dia: ["前一把刀的球徑。比它小的角落會留下殘料，本工序只清這些地方。", g => { g.body("M8 12L60 54L112 12V58H8Z"); g.line("M60 22m-14 0a14 14 0 1 0 28 0a14 14 0 1 0 -28 0", true); g.cut("M60 40m-6 0a6 6 0 1 0 12 0a6 6 0 1 0 -12 0"); g.text(80, 20, "前刀"); }],
  rest_mode: ["一刀清角沿角落走一刀；多刀清角在殘料帶內來回多道。", g => { g.body("M8 12L60 54L112 12V58H8Z"); g.cut("M60 50V44"); for (const x of [44, 52, 68, 76]) g.line("M" + x + " " + (12 + (x < 60 ? x - 8 : 112 - x) * 42 / 52) + "v-5", true); g.text(66, 30, "一刀"); }],
  rest_min: ["殘料比這個薄就不加工，避免在已經乾淨的地方空跑。", g => { g.body("M8 12L60 54L112 12V58H8Z"); g.hatch("M50 46L60 54L70 46Q60 38 50 46Z"); g.dim("M86 42V50"); g.text(90, 40, "最小"); }],
  cut_direction: ["主軸正轉時，順銑的材料在刀具前進方向右側，切屑由厚到薄、表面較好；逆銑相反；來回每道交替方向，空跑最少。", g => { g.body("M8 36H112V56H8Z"); g.line("M40 26m-10 0a10 10 0 1 0 20 0a10 10 0 1 0 -20 0"); g.arc("M31 21A10 10 0 0 1 49 21"); g.cut("M58 14H104m-6-4l6 4l-6 4"); g.text(70, 30, "順銑"); }],
  subdivisions: ["每條三角形邊再細分的次數，越多越貼合曲面。", g => { g.line("M20 52L60 8L100 52Z"); g.line("M40 30L80 30L60 52L40 30", true); }],
  count: ["沿圓周平均分布的孔數。", g => { g.line("M60 30m-22 0a22 22 0 1 0 44 0a22 22 0 1 0 -44 0", true); for (const a of [0, 1.57, 3.14, 4.71]) g.hole(60 + 22 * Math.cos(a), 30 + 22 * Math.sin(a), 4); }],
  bolt: ["孔位所在節圓的半徑。", g => { g.line("M60 30m-22 0a22 22 0 1 0 44 0a22 22 0 1 0 -44 0", true); g.hole(82, 30, 4); g.dim("M60 30H78"); }],
  lift: ["斷屑鑽每次回提的距離。", g => { g.body("M8 14H50V56H8Z M70 14H112V56H70Z"); g.cut("M60 4V36M60 36V30"); g.dim("M86 30V36"); }],
  feed_mm_min: ["切削時的進給速度。", g => { g.body("M8 40H112V56H8Z"); g.tool(40, 12, 28); g.cut("M54 34H100m-6-4l6 4l-6 4"); }],
  entry_feed_mm_min: ["下刀與切入時的進給速度，通常比切削進給低。", g => { g.body("M8 40H112V56H8Z"); g.tool(60, 4, 22); g.cut("M84 10V36m-4-6l4 6l4-6"); }],
  spindle_rpm: ["主軸每分鐘轉速。", g => { g.tool(60, 8, 40, 12); g.arc("M42 22A18 6 0 1 0 78 22"); g.cut("M78 22l-6-3m6 3l-5 4"); }],
  safePlane: ["所有連接移動走這個高度，避免快速移動撞到工件或治具。", g => { g.body("M8 40H112V56H8Z M70 30H90V40H70Z"); g.line("M4 12H116", true); g.cut("M24 40V12H100V40"); g.text(6, 9, "安全平面"); }],
  zTop: ["高於這個高度的切削不加工。", g => { g.body("M8 20H112V56H8Z"); g.line("M4 30H116", true); g.hatch("M8 20H112V30H8Z"); g.text(84, 27, "上限"); }],
  zBottom: ["低於這個高度的切削依「下限處理」修剪或壓平。", g => { g.body("M8 12H112V56H8Z"); g.line("M4 40H116", true); g.hatch("M8 40H112V56H8Z"); g.text(84, 52, "下限"); }],
};
const paramGuideUnits = {"mm": "↔", "°": "∠"};
function paramGuide(key, title) {
  const entry = paramGuides[key];
  const box = el("span", undefined, "param-guide");
  const ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 120 60");
  svg.setAttribute("aria-hidden", "true");
  const node = (tag, attrs, text) => { const n = document.createElementNS(ns, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); if (text) n.textContent = uiText(text); svg.append(n); };
  const g = {
    body: d => node("path", {d, class: "pg-body"}),
    hatch: d => node("path", {d, class: "pg-hatch"}),
    cut: d => node("path", {d, class: "pg-cut"}),
    line: (d, dashed) => node("path", {d, class: "pg-line", "stroke-dasharray": dashed ? "3 2" : "none"}),
    arc: d => node("path", {d, class: "pg-cut"}),
    dim: d => { node("path", {d, class: "pg-dim", "marker-start": "url(#pg-arrow)", "marker-end": "url(#pg-arrow)"}); },
    text: (x, y, t) => node("text", {x, y}, t),
    hole: (x, y, r) => node("circle", {cx: x, cy: y, r, class: "pg-hole"}),
    tool: (x, top, len, r = 7) => { node("path", {d: "M" + (x - 4) + " " + (top - 6) + "H" + (x + 4) + "V" + top, class: "pg-line"}); node("path", {d: "M" + (x - r) + " " + top + "H" + (x + r) + "V" + (top + len) + "H" + (x - r) + "Z", class: "pg-tool"}); },
    grid: (x, y, w, h, nx, ny) => { for (let i = 0; i <= nx; i++) node("path", {d: "M" + (x + w * i / nx) + " " + y + "V" + (y + h), class: "pg-line"}); for (let j = 0; j <= ny; j++) node("path", {d: "M" + x + " " + (y + h * j / ny) + "H" + (x + w), class: "pg-line"}); },
  };
  node("defs", {});
  svg.lastChild.innerHTML = '<marker id="pg-arrow" viewBox="0 0 6 6" refX="3" refY="3" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M0 0L6 3L0 6Z" fill="#4f6b74"/></marker>';
  if (entry) entry[1](g);
  else {
    const unit = /\(([^)]+)\)\s*$/.exec(title || "")?.[1];
    node("text", {x: 60, y: 38, class: "pg-icon"}, paramGuideUnits[unit] ?? "#");
  }
  box.append(svg);
  return {box, text: entry?.[0] ?? ""};
}
// Mode selector shown at the top of the editor's parameter sections.
function paramGuideSwitch(host) {
  const bar = el("div", undefined, "param-modes");
  bar.setAttribute("role", "radiogroup");
  bar.setAttribute("aria-label", "參數圖示說明");
  bar.append(el("span", "參數圖示說明", "param-modes-label"));
  for (const [mode, title] of [["off", "關閉"], ["each", "逐項小圖"], ["iso", "等角總覽"]]) {
    const b = el("button", title, "param-mode");
    b.type = "button";
    b.setAttribute("role", "radio");
    b.setAttribute("aria-checked", String(paramGuideMode === mode));
    b.onclick = () => {
      paramGuideMode = mode;
      try { localStorage.setItem("open-jcam.param-guides", mode); } catch { /* Session preference still applies. */ }
      render();
    };
    bar.append(b);
  }
  host.append(bar);
}

// One isometric scene of a pocketed block, tool, passes and planes. Each parameter of
// the current method is labelled where it applies; hovering a row lights its label.
const paramIsoMarks = {
  safe: ["dim", [[66, 30, 0], [66, 30, 10]], [92, 30, 14]],
  dia: ["dim", [[44, 30, 22], [56, 30, 22]], [50, 30, 30]],
  depth: ["dim", [[25, 60, 0], [25, 60, -20]], [0, 84, -20]],
  down: ["dim", [[75, 18, -7], [75, 18, -14]], [110, 30, -24]],
  step: ["dim", [[40, 22, -20], [40, 30, -20]], [-4, 30, -26]],
  side: ["dim", [[25, 40, -10], [28, 40, -10]], [-10, 60, -8]],
  floor: ["dim", [[60, 50, -20], [60, 50, -17]], [86, 84, -30]],
  length: ["dim", [[25, 12, 0], [75, 12, 0]], [50, 2, 2]],
  width: ["dim", [[78, 15, 0], [78, 55, 0]], [90, 38, 2]],
  safePlane: ["plane", 26, [104, 0, 26]],
  zTop: ["plane", -5, [104, 0, -5]],
  zBottom: ["plane", -15, [116, 4, -21]],
  feed_mm_min: ["arrow", [[35, 46, -20], [62, 46, -20]], [20, 92, -30]],
  entry_feed_mm_min: ["arrow", [[50, 30, 10], [50, 30, 2]], [30, 10, 18]],
  spindle_rpm: ["spin", [50, 30, 36], [30, 14, 50]],
  angle: ["point", [92, 62, 0], [100, 66, 4]],
  hole_dia: ["dim", [[86, 58, 0], [98, 58, 0]], [92, 70, 2]],
  pilot: ["point", [92, 58, -6], [104, 58, -6]],
  peck: ["dim", [[100, 58, 0], [100, 58, -8]], [108, 58, -4]],
  pitch: ["point", [92, 58, -14], [106, 54, -16]],
  cell: ["point", [10, 50, 0], [-20, 40, 8]],
  chord: ["point", [70, 46, -20], [80, 50, -24]],
  allow: ["point", [55, 38, -18], [64, 40, -27]],
  surface_step: ["dim", [[60, 22, -20], [60, 30, -20]], [70, 22, -25]],
  scallop: ["point", [44, 26, -20], [36, 18, -27]],
  flute: ["dim", [[58, 30, 10], [58, 30, 18]], [64, 30, 14]],
};
function paramIsoOverview(host, keys, titles) {
  const ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 390 270");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", uiText("等角總覽") + "：" + keys.map(k => uiText(titles[k] ?? k)).join("、"));
  const P = ([x, y, z]) => [150 + (x - y) * 1.35, 84 + (x + y) * 0.68 - z * 1.6];
  const pts = list => list.map(P).map(p => p.map(v => v.toFixed(1)).join(" ")).join(" L");
  const node = (tag, attrs, text) => { const n = document.createElementNS(ns, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); if (text !== undefined) n.textContent = text; svg.append(n); return n; };
  const face = (list, cls) => node("path", {d: "M" + pts(list) + "Z", class: cls});
  node("defs", {}).innerHTML = '<marker id="pi-arrow" viewBox="0 0 6 6" refX="3" refY="3" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0L6 3L0 6Z" fill="#2f4a53"/></marker>';
  // Stock with a pocket (25..75 × 15..55, 20 deep) and a drilled hole near a corner.
  face([[0, 0, -30], [100, 0, -30], [100, 0, 0], [0, 0, 0]], "pi-side");
  face([[100, 0, -30], [100, 70, -30], [100, 70, 0], [100, 0, 0]], "pi-side2");
  face([[0, 0, 0], [100, 0, 0], [100, 70, 0], [0, 70, 0]], "pi-top");
  face([[25, 15, -20], [75, 15, -20], [75, 55, -20], [25, 55, -20]], "pi-floor");
  face([[25, 15, 0], [25, 55, 0], [25, 55, -20], [25, 15, -20]], "pi-wall");
  face([[25, 15, 0], [75, 15, 0], [75, 15, -20], [25, 15, -20]], "pi-wall2");
  for (const z of [-7, -14]) node("path", {d: "M" + pts([[25, 55, z], [25, 15, z], [75, 15, z]]), class: "pi-layer"});
  node("path", {d: "M" + pts([[28, 18, -17], [72, 18, -17], [72, 52, -17], [28, 52, -17], [28, 18, -17]]), class: "pi-stock"});
  for (const y of [22, 30, 38, 46]) node("path", {d: "M" + pts([[32, y, -20], [68, y, -20]]), class: "pi-pass"});
  const hole = P([92, 58, 0]);
  node("ellipse", {cx: hole[0], cy: hole[1], rx: 9, ry: 5, class: "pi-hole"});
  // Tool and holder above the pocket.
  const t0 = P([50, 30, 10]), t1 = P([50, 30, 28]), h1 = P([50, 30, 40]);
  node("path", {d: `M${t0[0] - 9} ${t0[1]}V${t1[1]}H${t0[0] + 9}V${t0[1]}Z`, class: "pi-tool"});
  node("path", {d: `M${t1[0] - 16} ${t1[1]}V${h1[1]}H${t1[0] + 16}V${t1[1]}Z`, class: "pi-holder"});
  const labels = {}, missing = [];
  for (const key of keys) {
    const mark = paramIsoMarks[key];
    if (!mark) { missing.push(key); continue; }
    const [kind, geom, at] = mark, group = document.createElementNS(ns, "g");
    group.setAttribute("class", "pi-mark");
    group.dataset.key = key;
    svg.append(group);
    const add = (tag, attrs, text) => { const n = document.createElementNS(ns, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); if (text !== undefined) n.textContent = text; group.append(n); return n; };
    if (kind === "dim" || kind === "arrow") add("path", {d: "M" + pts(geom), class: "pi-dim", "marker-end": "url(#pi-arrow)", ...(kind === "dim" ? {"marker-start": "url(#pi-arrow)"} : {})});
    if (kind === "plane") {
      add("path", {d: "M" + pts([[-6, -6, geom], [106, -6, geom], [106, 76, geom], [-6, 76, geom]]) + "Z", class: "pi-plane"});
    }
    if (kind === "spin") { const c = P(geom); add("path", {d: `M${c[0] - 18} ${c[1]}a18 6 0 1 0 36 0`, class: "pi-dim", "marker-end": "url(#pi-arrow)"}); }
    const anchor = kind === "plane" ? P(at) : kind === "point" || kind === "spin" ? P(geom) : P(geom[0]).map((v, i) => (v + P(geom[geom.length - 1])[i]) / 2);
    const spot = P(at);
    if (kind === "point") add("circle", {cx: anchor[0], cy: anchor[1], r: 2.5, class: "pi-dot"});
    if (kind !== "plane") add("path", {d: `M${anchor[0]} ${anchor[1]}L${spot[0]} ${spot[1]}`, class: "pi-leader"});
    const text = uiText(splitUnit(titles[key] ?? key)[0]);
    const label = add("text", {x: spot[0] + (kind === "plane" ? 4 : 3), y: spot[1] - 3, class: "pi-label"}, text);
    labels[key] = group;
  }
  const box = el("div", undefined, "param-iso");
  box.append(svg);
  if (missing.length) box.append(el("p", uiText("圖中未標示：") + missing.map(k => uiText(splitUnit(titles[k] ?? k)[0])).join("、"), "editor-hint"));
  host.append(box);
  return labels;
}
// Hovering or focusing a parameter row lights its label in the overview, and back.
function linkIsoLabels(container, labels) {
  for (const row of container.querySelectorAll(".orca-row[data-guide]")) {
    const group = labels[row.dataset.guide];
    if (!group) continue;
    const on = () => { group.classList.add("hot"); row.classList.add("hot"); };
    const off = () => { group.classList.remove("hot"); row.classList.remove("hot"); };
    row.addEventListener("mouseenter", on); row.addEventListener("mouseleave", off);
    row.addEventListener("focusin", on); row.addEventListener("focusout", off);
    group.addEventListener("mouseenter", on); group.addEventListener("mouseleave", off);
    group.addEventListener("click", () => row.querySelector("input,select")?.focus());
  }
}
