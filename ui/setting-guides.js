// Small engineering schematics embedded in the offline workbench. Coordinates
// are illustrative; dimensions and labels explain the associated form fields.
const settingGuides = {
  holder: [
    "刀具伸出量、兩段直徑與前端導角",
    "兩段刀柄的前段較細。前段長度含導角，從伸出量終點量到直角肩部；導角角度以刀軸為基準。",
    (g) => {
      g.body("M24 61H111V75H24Z");
      g.body("M111 60L120 51H211V33H310V103H211V85H120L111 76Z");
      for (const x of [33,45,57]) g.line("M"+x+" 74l8-13");
      g.cut("M111 60L120 51M111 76L120 85");
      g.leader("M116 55L91 28H56"); g.label(19,22,"前端導角");
      g.label(134,73,"前段小徑"); g.label(224,73,"後段大徑");
      g.line("M24 84V108M111 82V108M24 103H111M111 103H211M211 92V108");
      g.label(40,124,"伸出量"); g.label(131,124,"前段長度");
    },
  ],
  threadMill: [
    "螺紋銑刀切削剖面",
    "由刀尖沿軸量到每段的起點與終點，輸入兩端的切削直徑。軸向空白處表示無切削刃。",
    g => {
      g.line("M26 69H315",true);
      g.body("M37 61H96L150 36L204 61H290V77H204L150 102L96 77H37Z");
      g.cut("M96 61L150 36L204 61M96 77L150 102L204 77");
      g.line("M37 84V117M96 83V117M150 106V117M37 113H150");
      g.leader("M96 57L74 30H46M150 32L178 23H194");
      g.label(32,25,"起點直徑");
      g.label(198,27,"終點直徑");
      g.label(39,132,"距刀尖的軸向距離");
    },
  ],
  holeFinish: [
    "孔加工刀具切削剖面",
    "鉸孔、定徑精搪、平底沉座孔與擴孔依實測刃形做精確去料。從刀尖量起，輸入各段兩端的直徑。",
    g => {
      g.line("M25 69H310",true);
      g.body("M41 58L105 37H208V56H296V82H208V101H105L41 80Z");
      g.cut("M41 58L105 37H208M41 80L105 101H208");
      g.leader("M63 50L36 29H25M153 37V20H178");
      g.label(18,24,"導入斜面");
      g.label(183,24,"等徑切削段");
      g.line("M41 88V119M105 107V119M208 107V119M41 115H208");
      g.label(52,133,"距刀尖的軸向距離");
    },
  ],
  placement: [
    "基準點、目標點與旋轉中心",
    "將基準點對齊目標點，或以鎖點為中心旋轉。",
    g=>{
      g.body("M26 70h50v28H26z");g.line("M115 44h50v28h-50z",true);
      g.cut("M76 70l39-26m-10 1l10-1-4 10");g.dot(76,70);g.dot(115,44);
      g.label(18,119,"基準點");g.label(112,31,"目標點");
      g.line("M244 93h64M244 93V38",true);g.cut("M295 93a51 51 0 0 0-51-51m7-4l-7 4 7 4");g.dot(244,93);g.label(209,119,"旋轉中心");
    },
  ],
  fixture: [
    "治具、安全平面與保留材料",
    "橘線是提刀路徑。可側繞時刀尖在毛坯上方通過，安全間距同時計入刀具與刀柄外徑。",
    (g)=>{
      g.body("M30 94H313V110H30Z M143 55H191V94H143Z");
      g.line("M31 33H312",true);g.cut("M40 92H118V33H217V92H306");
      g.label(33,25,"安全平面");g.label(149,78,"治具");g.label(219,124,"加工工件");
      g.line("M119 68H142");g.label(43,64,"安全間距");
    },
  ],
  setup: [
    "裝夾原點與軸向",
    "把工件在夾具上的位置對應到裝夾座標，正向依右手定則。",
    (g) => {
      g.body(
        "M50 72L130 39L264 59L186 96Z M50 72V87L186 110V96 M186 110L264 75V59",
      );
      g.cut("M83 76V32M83 76L146 85M83 76L120 56");
      g.label(75, 26, "Z");
      g.label(150, 89, "X");
      g.label(124, 54, "Y");
      g.label(52, 127, "工件座標原點");
      g.leader("M79 111L83 76");
    },
  ],
  stock: [
    "毛坯與成品輪廓",
    "上、下界決定毛坯厚度。模擬把刀路掃過的材料逐步移除。",
    (g) => {
      g.body("M45 36H278V103H45Z");
      g.cut("M45 56H105V85H211V56H278");
      g.line("M285 36H308M285 103H308M301 36V103");
      g.label(48, 28, "素材頂面");
      g.label(115, 77, "待切除區");
      g.label(235, 124, "毛坯厚度");
    },
  ],
  region: [
    "加工邊界與保留區",
    "外框限制可加工範圍。島邊界可保留中央材料。",
    (g) => {
      g.body("M39 32H225V106H39Z");
      g.cut("M54 45H210V94H54Z");
      g.body("M108 56H150V82H108Z");
      g.leader("M208 44L241 26");
      g.label(245, 28, "外框");
      g.leader("M150 68H246");
      g.label(250, 72, "保留島");
    },
  ],
  allowance: [
    "側壁與底面留量",
    "側壁留量沿輪廓側向量測，底面留量沿深度方向量測。",
    (g) => {
      g.body("M31 35H78V91H228V35H268V109H31Z");
      g.cut("M92 35V78H214V35");
      g.line("M79 58H92M151 78V91", true);
      g.label(14, 23, "側壁留量");
      g.leader("M70 25L86 53");
      g.label(163, 22, "底面留量");
      g.leader("M194 28L151 84");
    },
  ],
  link: [
    "下刀、進刀與退刀",
    "圖示斜坡下刀與圓弧退刀。直線、圓弧及斜坡可依工法與方向分別設定。",
    (g) => {
      g.body("M27 94H315V110H27Z");
      g.line("M27 34H315", true);
      g.cut("M44 34V57L99 93H225Q254 93 254 66V34");
      g.label(32, 25, "安全高度");
      g.label(57, 78, "斜坡");
      g.label(171, 85, "切削");
      g.label(261, 67, "退刀");
    },
  ],
  machine: [
    "機台行程與停機點",
    "軸的最小值、最大值和停機點使用同一組機台座標。停機點必須落在允許行程內。",
    (g) => {
      g.body("M40 78H285V91H40Z M158 51H208V78H158Z");
      g.line("M40 46V98M285 46V98");
      g.cut("M64 65H146M139 59L146 65L139 71");
      g.label(24, 117, "最小行程");
      g.label(244, 117, "最大行程");
      g.label(155, 42, "停機位置");
    },
  ],
  rotary: [
    "旋轉中心與刀軸",
    "工件繞旋轉中心轉動。刀軸傾角會改變刀柄與工件、夾具的距離。",
    (g) => {
      g.body("M55 83L187 62L192 82L58 103Z");
      g.line("M111 59V114M84 88H140", true);
      g.cut("M125 71Q151 50 139 31M134 38L139 31L147 36");
      g.body("M209 17L229 27L201 79L190 73Z");
      g.label(208, 96, "刀軸");
      g.label(48, 128, "旋轉中心");
    },
  ],
  mcode: [
    "機台動作與完成信號",
    "工序送出指定的 M 碼，依設定等待控制器確認或輸入信號，再繼續下一步。",
    (g) => g.steps(["送出 M 碼", "機台動作", "完成確認"]),
  ],
  post: [
    "後處理與回讀",
    "依機台選擇控制器方言，再回讀輸出的 NC 文字比對運動。",
    (g) => g.steps(["工序刀路", "後處理", "NC 回讀"]),
  ],
  timing: [
    "機台動作時間",
    "換刀及主軸啟停各有自己的時間。量測值與切削時間合計為週期估計。",
    (g) => {
      g.body("M28 55H86V83H28Z M90 55H233V83H90Z M237 55H299V83H237Z");
      g.label(40, 74, "換刀");
      g.label(146, 74, "切削");
      g.label(249, 74, "停止");
      g.cut("M28 98H300M294 93L300 98L294 103");
      g.label(216, 121, "經過時間");
    },
  ],
  speed: [
    "轉速、齒數與進給",
    "主軸轉速 n、刀具齒數 z 和每齒進給 fz 共同決定切削進給，再受機台上限約束。",
    (g) => {
      g.body("M51 37H84V89H51Z");
      g.cut(
        "M39 45Q66 18 98 43M89 42L98 43L96 34 M105 79H201M193 72L201 79L193 86",
      );
      g.label(39, 111, "轉速 n");
      g.label(141, 67, "進給");
      g.label(128, 109, "F = n × z × fz");
    },
  ],
  surface: [
    "曲面道距與取樣",
    "道距控制相鄰刀路的間隔。沿刀路的取樣間距是同一道內相鄰刀位的距離。",
    (g) => {
      for (const y of [48, 68, 88])
        g.cut("M36 " + y + "Q112 " + (y - 39) + " 200 " + y + "T301 " + y);
      g.line("M84 32V52M79 32H89M79 52H89");
      g.label(41, 22, "道距");
      for (const x of [185, 200, 215]) g.dot(x, 88 + (x - 200) * 0.34);
      g.label(155, 126, "同一道上的取樣點");
    },
  ],
  cad: [
    "模型面與邊",
    "面用來指定加工曲面，邊可定義輪廓、邊界或孔位。可選類型由工法決定。",
    (g) => {
      g.body(
        "M35 57L119 30L234 54L156 84Z M35 57V83L156 113V84 M156 113L234 81V54",
      );
      g.cut("M156 84L234 54");
      g.label(112, 58, "面");
      g.leader("M195 69L260 42");
      g.label(265, 45, "邊");
    },
  ],
  turn: [
    "主軸與 C 軸交接",
    "車削使用主軸旋轉。進入分度加工時先完成停轉、定向與 C 軸接管，再進入動力刀工序。",
    (g) => g.steps(["車削", "定向／接管", "C 軸加工"]),
  ],
  workflow: [
    "零件、裝夾與工序",
    "同一零件可有多組裝夾。每道工序指定一組裝夾與一把刀，依工序樹的順序計算。",
    (g) => g.steps(["零件", "裝夾", "工序＋刀具"]),
  ],
  tolerance: [
    "曲面離散弦差",
    "弦差是原始曲線與離散線段之間的最大偏離。縮小允許值會讓彎曲處的線段變短，網格面數增加。",
    (g) => {
      g.line("M34 98Q162 -47 290 98");
      g.cut("M34 98L99 43L226 43L290 98");
      g.line("M163 27V43M158 27H168M158 43H168");
      g.leader("M166 35L205 18");
      g.label(209, 22, "弦差");
      g.label(50, 120, "曲線截面");
      g.label(196, 78, "離散線段");
    },
  ],
  rough: [
    "分層深度與步距",
    "每層切深沿刀軸量測，步距決定同層相鄰刀路的側向距離。",
    (g) => {
      g.body("M28 49H198V64H158V80H117V97H28Z");
      g.cut("M117 97H208 M158 80H251 M198 64H284");
      g.line(
        "M214 80V97M209 80H219M209 97H219 M158 29H198M158 24V35M198 24V35",
      );
      g.label(143, 20, "側向步距");
      g.label(222, 103, "每層切深");
    },
  ],
  drilling: [
    "孔深與分段下刀",
    "孔深從裝夾基準面量到刀尖。分段鑽孔會依每次下刀量逐步加深。",
    (g) => {
      g.body("M48 44H135V96L150 108L165 96V44H273V119H48Z");
      g.cut("M145 26V65M155 57V86");
      g.line("M165 43H219M150 108H219M211 43V108");
      g.label(217, 81, "孔深");
    },
  ],
};
function settingGuide(key) {
  const [title, description, paint] = settingGuides[key];
  const panel = el("details", undefined, "setting-guide");
  panel.append(el("summary", "圖解 · " + title));
  const ns = "http://www.w3.org/2000/svg",
    svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 340 138");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", title + "。" + description);
  guidePaint(svg);
  function node(tag, attrs, text) {
    const item = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) item.setAttribute(k, v);
    if (text) item.textContent = text;
    svg.append(item);
  }
  const g = {
    body: (d) => node("path", { d, class: "guide-body" }),
    cut: (d) => node("path", { d, class: "guide-cut" }),
    line: (d, dashed) =>
      node("path", {
        d,
        class: "guide-line",
        "stroke-dasharray": dashed ? "4 3" : "none",
      }),
    leader: (d) => node("path", { d, class: "guide-line" }),
    label: (x, y, t) => node("text", { x, y }, t),
    dot: (cx, cy) => node("circle", { cx, cy, r: 3, fill: "#263c42" }),
    steps: (items) =>
      items.forEach((s, i) => {
        const x = 8 + 112 * i;
        g.body("M" + x + " 45h92v40h-92Z");
        node("text", { x: x + 46, y: 70, "text-anchor": "middle" }, s);
        if (i < 2) g.cut("M" + (x + 95) + " 65h13l-5 -4m5 4l-5 4");
      }),
  };
  paint(g);
  panel.append(svg, el("p", description));
  return panel;
}
const pageGuideKeys = [
  "setup",
  "allowance",
  "holder",
  "mcode",
  "post",
  "stock",
  "rotary",
  "turn",
  "surface",
  "rotary",
  "workflow",
  "workflow",
  "cad",
  "machine",
];
