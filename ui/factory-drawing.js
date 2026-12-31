// The review follows the current workpiece in memory only. Do not write
// markups to the workpiece, reported order, NC, or release evidence.
const factoryDrawingSessions=new WeakMap();
function factoryDrawingPanel(host,state){
  let session=factoryDrawingSessions.get(state);
  if(!session||session.cad!==state.cad){
    session={cad:state.cad,unit:"auto",doc:null,name:"",manual:"",applied:"",ticket:0};
    factoryDrawingSessions.set(state,session);
  }
  function add(to,tag,text,cls){
    const n=el(tag,text,cls);
    to.append(n);
    return n;
  }
  function raw(to,tag,text,cls){
    const n=uiVerbatim(add(to,tag,undefined,cls));
    n.textContent=text;
    return n;
  }
  function action(to,key,title,fn){
    const b=add(to,"button",title);
    b.type="button";b.dataset.drawing=key;b.onclick=fn;
    return b;
  }
  const root=add(host,"section",undefined,"fd-review");
  add(root,"h3","圖面與 3D 比對");
  add(root,"p","讀取 PDF 文字、DXF 標註或貼上圖面註記。只比對名目幾何，不能證明加工合格或取代圖面覆核。");
  const bar=add(root,"div",undefined,"fd-tools");
  const file=add(bar,"input");
  file.type="file";file.accept=".pdf,.dxf,.txt";file.hidden=true;file.dataset.drawing="file";
  action(bar,"open","開啟圖面",()=>file.click());
  action(bar,"demo","圖面範例",()=>{
    reset();
    const engineering=state.demo==="machining";
    session.doc=factoryDrawingText(engineering?
      "UNITS mm\nX = 120 ±0.1\nY = 81 ±0.1\nZ = 20 +0.1/-0.2\n2X Ø6 ±0.05 THRU\nRa 1.6\nM6×1-6H\nDWG MC-120\nREV A\nMATERIAL 6061-T6":
      "UNITS mm\nDWG JC-008\nREV A\nX = 100 ±0.1\nY = 65 ±0.1\nZ = 12 +0.1/-0.2\n4X Ø8 ±0.05 THRU\n2X Ø6 THRU\n2X Ø10 DEPTH 5\nM6×1-6H\nRa 1.6");
    session.doc.format="DEMO";session.name=engineering?"MC-120":"JC-008";
    show();
  });
  const selector=add(bar,"label","圖面單位");
  const units=add(selector,"select");units.dataset.drawing="unit";
  for(const [key,name] of [["auto","依圖面"],["mm","mm"],["inch","inch"]])add(units,"option",name).value=key;
  units.value=session.unit;
  units.onchange=()=>{session.unit=units.value;show();};
  action(bar,"clear","清除比對",()=>{reset();show();});
  const info=add(root,"output");info.setAttribute("role","status");
  const manual=add(root,"details",undefined,"fd-manual");
  add(manual,"summary","掃描圖、人工輸入或貼上 OCR 文字");
  add(manual,"p","請先逐項對照原圖，手動標明方向與單位。每行一筆。此處不會自動辨識掃描影像。");
  const input=add(manual,"textarea");input.rows=5;input.maxLength=180000;
  input.placeholder="UNITS mm\nX = 100 ±0.1\nY = 64\nZ = 12\n4X Ø8 THRU\nØ10 DEPTH 5\nRa 1.6";
  input.dataset.drawing="manual";input.value=session.manual;
  input.setAttribute("aria-label","待覆核的圖面文字");
  input.oninput=()=>{
    session.manual=input.value;
    if(session.applied){session.applied="";show();}
    info.textContent=uiText("文字已變更，請重新比對。");
  };
  action(manual,"review","比對輸入文字",()=>{session.applied=input.value;show();});
  const output=add(root,"div");output.dataset.drawing="results";
  function reset(){
    session.ticket++;
    Object.assign(session,{doc:null,name:"",manual:"",applied:"",unit:"auto",error:"",reading:false});
    input.value="";units.value="auto";manual.open=false;
  }
  const kinds={x:"X 外形",y:"Y 外形",z:"Z 厚度",hole:"孔徑與數量",roughness:"表面粗糙度",
    thread:"螺紋",drawing:"圖號",revision:"版次",material:"材料",radius:"半徑",linear:"未定位尺寸",
    circle:"圓形輪廓",tolerance:"公差註記",unsupported:"其他標註"};
  const reasons={
    metadata:"與工單欄位比對",units:"單位未明，請核對",annotation:"公差、配合或引線待核對",
    override:"標註值與 DXF 量測值不同",geometry:"缺少可用的模型外形",envelope:"依模型座標外形",
    partial:"孔辨識不完整",stepped:"階梯孔需核對剖面",count:"依孔徑、孔型及已標示深度篩選",
    subset:"同尺寸孔多於標示，請核對孔位",roughness:"幾何無法驗證粗糙度",thread:"請核對底孔、牙距與有效深度",
    tolerance:"請核對基準與公差範圍",circle:"圓形輪廓不一定是孔",linear:"請依引線確認方向與基準",
    radius:"請核對圓弧所在面",unsupported:"請對照原圖"
  };
  const statuses={mismatch:"差異",unknown:"待核對",candidate:"數值可對應"};
  const fmt=n=>Number.isFinite(n)?String(+n.toFixed(6)):"—";
  function table(doc,title){
    const parsed=factoryDrawingParse(doc,session.unit);
    const report=factoryDrawingCompare(parsed,state);
    const top=add(output,"div",undefined,"fd-top");
    raw(top,"b",title);
    raw(top,"span",[doc.format,parsed.unit==="inch"?"inch":parsed.unit==="mm"?"mm":"—"].join(" · "));
    if(doc.format==="DEMO")add(output,"p","模擬註記含一項刻意設定的外形差異。比對對象仍是目前載入的零件。","fd-note");
    if(doc.empty.length||!doc.lines.length){
      add(output,"p",uiText("無可讀標註，請人工覆核或貼上 OCR 文字。頁次 {pages}",{pages:doc.empty.join(", ")||"—"}),"fd-note");
      manual.open=true;
    }
    if(doc.omitted)add(output,"p",uiText("未展開的 DXF 圖元 {n} 項，請核對原圖。",{n:doc.omitted}),"fd-note");
    if(parsed.mixed||!["mm","inch"].includes(parsed.unit))
      add(output,"p","圖面單位缺漏或不一致。請核對單位，混用單位時分開比對。","fd-note");
    if(!report.rows.length&&doc.lines.length){
      add(output,"p","未找到支援的標註，請核對擷取文字。","fd-note");manual.open=true;
    }
    if(report.rows.length){
      const stats=add(output,"div",undefined,"fd-stats");
      for(const key of ["mismatch","unknown","candidate"]){
        const badge=add(stats,"span",uiText(statuses[key])+" "+report[key]);badge.dataset.status=key;
      }
      const wrap=add(output,"div",undefined,"fd-scroll");
      const t=add(wrap,"table"),head=add(add(t,"thead"),"tr");
      for(const text of ["來源與標註","比對項目","模型或紀錄","判讀"])add(head,"th",text);
      const tbody=add(t,"tbody");
      for(const r of report.rows){
        const e=r.entry,line=e.line,tr=add(tbody,"tr");
        tr.dataset.result=r.status;
        const source=add(tr,"td");
        raw(source,"small",(line.entity||doc.format)+" · "+line.page);
        raw(source,"div",line.text);
        const target=add(tr,"td",kinds[e.kind]);
        if(e.scale&&e.min!==undefined&&e.max!==e.min&&!e.ambiguous)
          raw(target,"small",fmt(e.min*e.scale)+" – "+fmt(e.max*e.scale)+" mm");
        const actual=add(tr,"td");
        if(r.count!=null){
          add(actual,"span",uiText("找到 {n} 孔",{n:r.count}));
          if(r.ids.length)raw(actual,"small",r.ids.slice(0,6).join(" · ")+(r.ids.length>6?" …":""));
        }else raw(actual,"span",r.recorded??(r.actual==null?"—":fmt(r.actual)+" mm"));
        const verdict=add(tr,"td");
        const badge=add(verdict,"b",statuses[r.status]);badge.dataset.status=r.status;
        add(verdict,"small",reasons[r.reason]);
      }
    }
    const rawText=add(output,"details");
    add(rawText,"summary",uiText("擷取文字 {n} 筆",{n:doc.lines.length}));
    raw(rawText,"pre",doc.lines.map(x=>x.page+"   "+x.text).join("\n"));
  }
  function show(){
    output.replaceChildren();info.textContent="";
    if(session.reading){info.textContent=uiText("正在本機讀取圖面…");return;}
    if(session.error){info.textContent=session.error;manual.open=true;}
    try{
      if(session.doc)table(session.doc,session.name);
      if(session.applied.trim())table(factoryDrawingText(session.applied),uiText("人工輸入／OCR，需對照原圖"));
      if(!session.doc&&!session.applied.trim()&&!session.error)
        info.textContent=uiText("每檔上限 12 MB。檔案只在此工作階段使用，不改寫模型、NC 或放行紀錄。");
    }catch(e){info.textContent=uiText(e.message);manual.open=true;}
  }
  session.show=show;
  file.onchange=async()=>{
    const f=file.files[0];file.value="";
    if(!f)return;
    reset();
    const ticket=session.ticket;
    session.name=f.name;session.reading=true;show();
    try{
      const doc=await factoryDrawingRead(f);
      if(ticket===session.ticket)session.doc=doc;
    }catch(e){
      if(ticket===session.ticket)session.error=/\p{Script=Han}/u.test(e.message)?uiText(e.message):
        uiText("無法讀取檔案，請核對加密、編碼或檔案格式，亦可貼上文字。");
    }finally{
      if(ticket===session.ticket){session.reading=false;session.show();}
    }
  };
  manual.open=!!session.manual;
  show();
}
