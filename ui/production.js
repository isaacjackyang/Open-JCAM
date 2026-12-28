// Production orders remain separate from the master workpiece. Editing a
// process changes the part only after a fresh plan and a second ticket check.
function productionCenter(part) {
  if(!applyPendingStock())return;
  shopRequire(!hasPendingToolpaths(part),"請先套用或取消未完成的工序修改");
  const ticket=partTicket,dialog=el("dialog",undefined,"shop-center");
  dialog.setAttribute("aria-label","製造中心");
  const head=el("header"),title=el("div"),nav=el("nav"),body=el("div",undefined,"shop-body");
  const message=el("output");message.setAttribute("aria-live","polite");
  title.append(el("h2","製造中心"),uiVerbatim(el("span",part.name+"  /  "+part.machine.model.toUpperCase()+"  /  "+projectPost(part))));
  head.append(title);
  if(cadModel && !sameCadModel(cadModel,part.cad) && !isLathe(part.machine.model)){
    const model=cadModel;
    title.append(el("div","目前使用工件專案。畫面中的模型尚未套用。"));
    projectButton(head,"以畫面模型建立工件（頂面 Z0）",()=>{
      if(busy)return;
      try{
        active();
        const project=toolpathDestination(model,false),{lo,hi}=modelBounds(model);
        project.setups[0].model_origin_mm=[lo[0],lo[1],hi[2]];
        if(replaceWorkpiece(project,"cad",undefined,false)){
          dialog.close();productionCenter(project);
        }
      }catch(e){notify(e.message,true);}
    });
  }
  projectButton(head,"關閉",()=>dialog.close());
  dialog.append(head,nav,body,message);
  document.body.append(dialog);
  const panes=new Map(),tabs=new Map();
  let busy=false;
  function notify(text,bad=false){message.textContent=uiText(text);message.classList.toggle("error",bad);}
  function active(){
    shopRequire(dialog.open && partDraft===part && ticket===partTicket&&!hasPendingToolpaths(part),"專案已變更，請重新開啟製造中心");
  }
  function action(host,text,fn,primary=false){
    const b=projectButton(host,text,async()=>{
      if(busy)return;
      try{
        active();busy=true;body.inert=nav.inert=true;notify("處理中…");
        const state=await fn();
        if(dialog.open && message.textContent===uiText("處理中…"))notify(typeof state==="string"?state:"已完成");
      }catch(e){notify(e.message,true);}
      finally{busy=false;body.inert=nav.inert=false;}
    });
    if(primary)b.className="primary";
    return b;
  }
  function file(host,label,accept,fn,max=5e6){
    const f=el("input");f.type="file";f.hidden=true;f.accept=accept;f.setAttribute("aria-label",label);
    host.append(f);
    const invoke=action(host,"",async()=>{
      const item=f.files[0];
      try{shopRequire(item && item.size<=max,"檔案過大或無效");const raw=await item.text();active();return await fn(raw,item);}
      finally{f.value="";}
    });
    invoke.hidden=true;
    f.onchange=()=>{if(f.files?.length)invoke.click();};
    return projectButton(host,label,()=>f.click());
  }
  function save(name,obj){
    active();downloadText(part.name+"."+name+".json",JSON.stringify(obj,null,2),"application/json");
  }
  function section(host,name,desc){
    const card=el("section");card.append(el("h3",name));
    if(desc)card.append(el("p",desc));host.append(card);return card;
  }
  function block(host,style="shop-fields"){
    const n=el("div",undefined,style);host.append(n);return n;
  }
  function field(host,name,initial,type="number",options){
    const wrap=el("label"),ctl=el(type==="area"?"textarea":options?"select":"input");
    wrap.append(el("span",name),ctl);host.append(wrap);
    ctl.setAttribute("aria-label",name);
    if(options)choices(ctl,options,String(initial));
    else {
      if(type!=="area")ctl.type=type;
      if(type==="number")ctl.step="any";
      if(type==="checkbox")ctl.checked=!!initial;
      else ctl.value=initial??"";
    }
    return ctl;
  }
  function select(host,name,options,initial=Object.keys(options)[0]){
    return field(host,name,initial,"select",options);
  }
  function table(host,columns,rows){
    const box=block(host,"shop-table"),t=el("table"),tr=el("tr");
    for(const c of columns)tr.append(el("th",c));
    t.append(tr);
    for(const values of rows){
      const row=el("tr");
      for(const v of values)row.append(uiVerbatim(el("td",v==null?"—":String(v))));
      t.append(row);
    }
    box.append(t);return t;
  }
  function preview(host,project){
    const extra=project.operations.slice(part.operations.length);
    table(host,["工序","工法","刀具","裝夾"],(extra.length?extra:project.operations).map(o=>[o.id,uiText(CAM_METHODS.methods[o.job.method]?.label??o.job.method),o.tool,o.setup]));
  }
  async function apply(project,index=0){
    active();checkWorkpieceFile(project);await nativeCall("plan",project);
    active();dialog.close();openPart(project,index,"cad",{kind:"op",index});
  }
  async function verified(project){
    active();shopRequire(project.operations.length && !project.dual_channels,"請選用已有工序的單通道專案");
    if(!isLathe(project.machine.model)){
      const issue=millPostProblem(project,projectPost(project));
      if(issue)throw Error(issue);
    }
    const report=await inspectCurrentPart(project);
    active();shopRequire(!report.inspection_summary.events.count,"整件檢查有異常，請回到模擬檢視");
    const post=await nativeCall("post",project);
    const read=await nativeCall("verify",{project,nc:post.nc});
    active();return {post,read,report};
  }
  function printable(host,name){
    const doc=document.implementation.createHTMLDocument(part.name+" · "+name);
    const meta=doc.createElement("meta");meta.charset="utf-8";
    const style=doc.createElement("style");
    style.textContent="body{font:14px system-ui;color:#142f38;background:white;margin:24px}table{border-collapse:collapse;width:100%;margin-bottom:15px}tr,svg{break-inside:avoid} svg{max-width:100%} th,td{padding:6px;border:1px solid #c0ccce} th{background:#e8f6f6} pre{white-space:pre-wrap}";
    doc.head.prepend(meta);doc.head.append(style);
    const copy=host.cloneNode(true);
    copy.querySelectorAll("button,input,textarea,select").forEach(b=>b.remove());
    doc.body.append(copy);
    downloadText(part.name+"."+name+".html","<!doctype html>"+doc.documentElement.outerHTML,"text/html");
  }
  const ctx={part,dialog,active,action,file,save,section,block,field,select,table,preview,apply,verified,printable,notify};
  const entries=[
    ["sheet","架機與成本",shopSheetPane],["batch","多工件",shopBatchPane],["nest","板材排料",shopNestPane],["rules","工藝與範本",shopRulesPane],
    ["finish","刀路最佳化",shopFinishPane],["profile","特殊刀具",shopProfilesPane],
    ["probe","探測規劃",shopProbePane],["quality","品質分析",shopQualityPane],
    ["orders","工單排程",shopOrdersPane],["nc","NC 編修",shopNcPane],["commission","調機驗收",shopCommissionPane]
  ];
  const show=(key,build)=>{
    notify("");for(const [k,b] of tabs)b.setAttribute("aria-pressed",String(k===key));
    try{
      if(!panes.has(key)){
        const pane=el("div",undefined,"shop-pane");
        pane.dataset.pane=key;build(pane,ctx);panes.set(key,pane);
      }
      body.replaceChildren(panes.get(key));body.scrollTop=0;
    }catch(e){body.replaceChildren();notify(e.message,true);}
  };
  for(const [key,name,build] of entries){
    const tab=projectButton(nav,name,()=>show(key,build));
    tab.dataset.tab=key;tabs.set(key,tab);
  }
  dialog.onclose=()=>dialog.remove();
  dialog.showModal();show("sheet",shopSheetPane);
}

// Plan view uses the same coordinates as the setup table.
function shopPlot(host,boxes,paths=[],points=[]) {
  const svg=document.createElementNS("http://www.w3.org/2000/svg","svg");
  svg.setAttribute("viewBox","0 0 740 274");
  function add(tag,attrs,text){
    const node=document.createElementNS(svg.namespaceURI,tag);
    for(const [k,v] of Object.entries(attrs))node.setAttribute(k,v);
    if(text!=null)node.textContent=text;svg.append(node);return node;
  }
  let x0=Infinity,x1=-Infinity,y0=Infinity,y1=-Infinity;
  function extent([x,y]){x0=Math.min(x0,x);x1=Math.max(x1,x);y0=Math.min(y0,y);y1=Math.max(y1,y);}
  for(const b of boxes){extent(b.lo);extent(b.hi);if(b.origin)extent(b.origin);}
  for(const path of paths)for(const q of path)extent(q);
  for(const p of points)extent(p.xy);
  if(!Number.isFinite(x0))return;
  const scale=Math.min(642/Math.max(.01,x1-x0),205/Math.max(.01,y1-y0));
  const X=x=>+(370+(x-(x0+x1)/2)*scale).toFixed(2);
  const Y=y=>+(137-(y-(y0+y1)/2)*scale).toFixed(2);
  for(const b of boxes){
    add("rect",{x:X(b.lo[0]),y:Y(b.hi[1]),width:(b.hi[0]-b.lo[0])*scale,height:(b.hi[1]-b.lo[1])*scale,
      stroke:b.color??"#13776f",fill:b.color??"#10877d","fill-opacity":.1});
    add("text",{x:X((b.lo[0]+b.hi[0])/2),y:Y(b.hi[1])-6,"text-anchor":"middle",fill:"#18475a"},b.id);
    if(b.origin){
      const x=X(b.origin[0]),y=Y(b.origin[1]);
      add("path",{d:"M"+x+" "+(y-21)+"v21h21",stroke:"#be4627","stroke-width":2,fill:"none"});
      add("text",{x:x+5,y:y+14,fill:"#88411b"},"G"+b.wcs);
    }
  }
  for(const path of paths)add("polyline",{points:path.map(([x,y])=>X(x)+","+Y(y)).join(" "),fill:"none",stroke:"#086eab","stroke-width":1.35});
  for(const [i,p] of points.entries()){
    add("circle",{cx:X(p.xy[0]),cy:Y(p.xy[1]),r:4,fill:p.color??"#d97706"});
    if(points.length<41)add("text",{x:X(p.xy[0])+6,y:Y(p.xy[1])-6,fill:"#19353b"},p.name??i+1);
  }
  host.append(svg);
}
function shopSheetPane(root,c){
  const {part:p,action,block,field,section,table,printable}=c;
  const s=section(root,"架機單與報價","金額以同一幣別計算。空白機台延遲不列入小計。");
  const f=block(s),controls={};
  for(const [key,label,init,type] of [
    ["id","工單號碼",p.name,"text"],["rev","版次","01","text"],["qty","批量",1],
    ["rate","每小時機台費",0],["setup","架機工時 (min)",0],["material","每件材料費",0],["wear","每件刀耗費",0],
    ["operator","負責人","","text"],["note","裝夾說明","","text"]])
    controls[key]=field(f,label,init,type);
  const actions=block(s,"row"),view=block(root,"shop-report");
  f.oninput=()=>view.replaceChildren();
  action(actions,"產生架機單",async()=>{
    const order=Object.fromEntries(Object.entries(controls).map(([k,n])=>[k,n.value]));
    const time=p.operations.length?await nativeCall("estimate-time",p):null;
    c.active();view.replaceChildren();
    view.append(uiVerbatim(el("h2",order.id+"  /  "+order.rev+(order.id===p.name?"":"  ·  "+p.name))));
    view.append(uiVerbatim(el("p",[order.operator,order.note,p.machine_profile_name??p.machine.model,p.material_id,projectPost(p),p.cad?.sha256].filter(Boolean).join(" · "))));
    if(time&&!time.groups){
      const q=shopCosts(time,order);
      table(view,["批量","總工時 (min)","單件成本","整批成本","估時計算"],[[q.qty,q.minutes.toFixed(2),q.unit.toFixed(2),q.total.toFixed(2),uiText(q.partial?"已知時間小計":"含機台延遲")]]);
    }
    table(view,["裝夾","工作座標","機台零點 XYZ","模型原點 XYZ","退刀軸"],p.setups.map(t=>[t.id,"G"+t.wcs,t.origin_mm.join(", "),t.model_origin_mm.join(", "),t.escape]));
    if(!isLathe(p.machine.model)){
      const stock=millStockBox(p),setup=millStockSetup(p);
      const paths=[];
      for(const e of (p.cad?.edges??[]).slice(0,500))paths.push(e.points_mm.map(q=>modelToSetup(setup,q)));
      shopPlot(view,[{id:setup.id,lo:stock.min_mm,hi:stock.max_mm,origin:[0,0],wcs:setup.wcs}],paths);
      view.append(uiVerbatim(el("p",uiText("毛坯範圍")+"  "+stock.min_mm.join(", ")+" → "+stock.max_mm.join(", ")+" mm")));
    }
    if(p.scene_objects?.length)table(view,["場景物件","類型","位置"],p.scene_objects.map(o=>[o.name??o.id,o.role,JSON.stringify(o.offset_mm??o.placement)]));
    table(view,["刀號","刀具","刀徑","刃長","伸出量","刀柄直徑","壽命 (min)"],p.tools.map(t=>["T"+t.slot,t.id+" · "+cutterName(t),t.diameter_mm,t.flute_mm,t.stickout_mm,t.holder_diameter_mm,t.remaining_min]));
    const reports=new Map((time?.operations??[]).map(o=>[o.op,o]));
    table(view,["工序","裝夾","刀具","工法","rpm","mm/min","切削 (s)"],p.operations.map(o=>[o.id,o.setup,o.tool,uiText(CAM_METHODS.methods[o.job.method]?.label??o.job.method),o.job.spindle_rpm,o.job.feed_mm_min,reports.get(o.id)?.cutting_s?.toFixed(1)]));
    view.append(el("p","表列為工序設定值，實際刀速進給及安全性須核對整件 NC 與裝夾。"));
    action(view,"下載可列印 HTML",()=>printable(view,"setup"));
  },true);
}

function shopBatchPane(root,c){
  const {part:p,action,block,section,field,select,table}=c;
  const card=section(root,"一夾多件","使用 G54–G59。保留原工序相依順序與換座標停機。預覽包含刀柄對其他毛坯的包絡檢查。");
  if(p.machine.model!=="xyz"){card.append(el("p","多工位需 XYZ 機台與可切換工件座標的後處理"));return;}
  const grid=block(card),mode=select(grid,"排列方式",{grid:"矩形陣列",ring:"環形陣列",custom:"自訂工位"});
  const order=select(grid,"加工順序",{tool:"同刀優先",part:"逐件加工"}),gap=field(grid,"最小間距 (mm)",2);
  const stock=millStockBox(p),inputs={},fields=block(card),manual=block(card);
  const right=(p.machine.bodies??[]).filter(b=>b.frame==="table"&&b.max_mm)
    .reduce((x,b)=>Math.max(x,b.max_mm[0]-p.setups[0].origin_mm[0]),stock.max_mm[0]);
  for(const [k,label,init] of [["nx","X 件數",2],["ny","Y 件數",1],["dx","X 間距",shopRound(right-stock.min_mm[0]+25)],
    ["dy","Y 間距",stock.max_mm[1]-stock.min_mm[1]+25],["count","件數",4],["radius","陣列半徑",80],["angle","起始角度",0]])
    inputs[k]=field(fields,label,init);
  const custom=field(manual,"各工位相對原點 X,Y,Z (mm)","0,0,0\n80,0,0","area");
  function visibility(){
    manual.hidden=mode.value!=="custom";fields.hidden=!manual.hidden;
    for(const [k,n] of Object.entries(inputs))n.parentElement.hidden=(mode.value==="ring")!==["count","radius","angle"].includes(k);
  }
  visibility();mode.onchange=visibility;
  const actions=block(card,"row"),list=block(card,"row"),view=block(root,"shop-report"),extras=[];
  let expected=null;
  const reset=()=>{view.replaceChildren();list.textContent=extras.map((v,i)=>"P"+(i+2)+" · "+v.name).join(" / ");};
  card.oninput=reset;
  c.file(actions,"載入混合工件",".part.json,.json",raw=>{
    const item=JSON.parse(raw);checkWorkpieceFile(item);
    shopRequire(extras.length<5,"最多六個工作座標");extras.push(item);reset();
  });
  action(actions,"清空混合工件",()=>{extras.length=0;expected=null;mode.value="grid";visibility();reset();});
  c.file(actions,"開啟工位表",".json",raw=>{
    const data=JSON.parse(raw);
    shopRequire(data.kind==="work-order"&&data.version===1&&data.points.length<=6&&Array.isArray(data.parts)&&data.parts.length,"工位表格式錯誤");
    expected=data.parts;
    mode.value="custom";custom.value=data.points.map(q=>q.join(",")).join("\n");
    order.value=data.order;gap.value=data.gap_mm;
    extras.length=0;visibility();reset();
    return "已載入位置，混合工件請重新選取";
  });
  action(actions,"預覽工位",async()=>{
    reset();
    if(expected)shopRequire(JSON.stringify(expected)===JSON.stringify(await shopPartManifest(p,extras)),
      "工位表的工件版本或數量不符，請依序載入原工件");
    const points=shopLayout({mode:mode.value,custom:custom.value,...Object.fromEntries(Object.entries(inputs).map(([k,v])=>[k,v.value]))});
    const batch=shopBatch(p,points,order.value,gap.value,stock,extras);
    const project=batch.project;
    checkWorkpieceFile(project);
    await shopBatchEdits(batch,p,extras);
    shopPlot(view,batch.boxes.map((box,i)=>({...box,origin:project.setups[i].origin_mm})));
    table(view,["工位","工件","工作座標","機台零點 XYZ"],batch.boxes.map((b,i)=>[b.id,b.name,"G"+b.wcs,project.setups[i].origin_mm.join(", ")]));
    table(view,["工序","刀具","裝夾"],project.operations.map(o=>[o.id,o.tool,o.setup]));
    action(view,"驗證批次與回讀 NC",async()=>{
      const {post,read,report}=await c.verified(project);
      shopCheckNeighbors(batch,report.plan.trace);
      const result=block(view,"shop-report");
      result.append(el("p",uiText("已回讀 {n} 行。批次僅供離線驗證，去料模擬請按單件檢視。",{n:read.lines})));
      action(result,"下載批次 NC",()=>downloadText(p.name+".batch."+post.extension,post.nc,"text/plain"));
      action(result,"下載工位表",()=>c.printable(view,"stations"));
      action(result,"儲存批次設定",async()=>c.save("batch",{kind:"work-order",version:1,points,order:order.value,gap_mm:+gap.value,parts:await shopPartManifest(p,extras),stock,operations:project.operations.map(o=>o.id),setups:project.setups,boxes:batch.boxes}));
    },true);
  },true);
}
function shopOrdersPane(root,c){
  const {part:p,section,table,field,block,action}=c;
  const panel=section(root,"工單排程","按列順序安排同一機台，不同機台可平行生產。每列填工單號、機台、件數、單件秒數、架機分鐘。");
  const time=new Date();time.setMinutes(time.getMinutes()-time.getTimezoneOffset());
  const first=field(block(panel),"開始時間",time.toISOString().slice(0,16),"datetime-local");
  const rows=field(block(panel),"工單 CSV","","area");
  const view=block(root,"shop-report");
  panel.oninput=()=>view.replaceChildren();
  action(panel,"帶入目前工件估時",async()=>{
    const time=await nativeCall("estimate-time",p);
    shopRequire(time.known_total_s>0,"目前沒有可用的加工時間");
    rows.value+=(rows.value.trim()?"\n":"")+[p.name.replace(/[,，;\t\n]/g,"-"),p.machine_profile_name??p.machine.model,1,time.estimated_cycle_s??time.known_total_s,0].join(",");
    view.replaceChildren();if(time.estimated_cycle_s==null)return "僅含已知時間，請核對機台延遲";
  });
  c.file(panel,"匯入工單 CSV",".csv,.txt",raw=>{view.replaceChildren();rows.value=raw;});
  action(panel,"計算排程",()=>{
    view.replaceChildren();const jobs=shopSchedule(shopRows(rows.value,5,1000),first.value);
    table(view,["工單號碼","機台","件數","開始時間","預計結束"],jobs.map(o=>[o.id,o.machine,o.qty,new Date(o.start).toLocaleString(),new Date(o.end).toLocaleString()]));
    action(view,"匯出排程 JSON",()=>c.save("schedule",{version:1,kind:"schedule",jobs}));
    action(view,"下載可列印 HTML",()=>c.printable(view,"orders"));
  },true);
}

function shopRulesPane(root,c){
  const {part:p,section,action,field,select,table,block}=c;
  if(p.operations.length){
    const s=section(root,"工序範本","按相同工法順序套用切深、步距與切削參數。目標幾何、裝夾和刀具會保留。");
    const row=block(s),start=select(row,"起始工序",Object.fromEntries(p.operations.map((o,i)=>[i,o.id])));
    const length=field(row,"儲存道數",p.operations.length);
    const view=block(s,"shop-report");row.oninput=()=>view.replaceChildren();
    action(row,"儲存工序範本",()=>c.save("process",shopTemplate(p,p.operations.slice(+start.value,+start.value+shopInteger(length.value,1,p.operations.length-Number(start.value))))));
    c.file(row,"預覽套用範本",".json",async raw=>{
      view.replaceChildren();
      const project=shopApplyTemplate(p,JSON.parse(raw),+start.value);
      await nativeCall("plan",project);c.active();
      table(view,["工序","工法","新設定","rpm","mm/min","下刀進給","手動"],project.operations.slice(+start.value,+start.value+JSON.parse(raw).steps.length)
        .map(o=>[o.id,o.job.method,JSON.stringify(shopTemplate(project,[o]).steps[0].values),
          o.job.spindle_rpm,o.job.feed_mm_min,o.job.entry_feed_mm_min,o.manual_cutting?"✓":"—"]));
      action(view,"套用至工序",()=>c.apply(project,+start.value),true);
    });
  }
  const panel=section(root,"孔加工規則","偵測裝夾 Z0 的直孔。選取孔組，再指定圖面要求。使用具名刀庫時須有對應刀型和直徑。");
  if(!p.cad||isLathe(p.machine.model)){panel.append(el("p","請先載入銑削模型"));return;}
  const pick=block(panel),frame=select(pick,"裝夾",Object.fromEntries(p.setups.map((s,i)=>[i,s.id])));
  const box=block(panel,"shop-report");
  frame.onchange=()=>box.replaceChildren();
  action(pick,"辨識直孔",()=>{
    box.replaceChildren();const setup=p.setups[+frame.value];
    const groups=featureProposals(recognizeCadFeatures(p.cad,setup)).filter(g=>g.holes?.[0].kind==="hole"&&Math.abs(g.holes[0].top)<1e-5);
    shopRequire(groups.length,"未辨識到 Z0 直孔");
    const group=select(block(box),"孔組",Object.fromEntries(groups.map((g,i)=>[i,g.label.split("→")[0]])));
    const inputs=block(box),kind=select(inputs,"加工要求",{drill:"一般直孔",peck:"深孔啄鑽",ream:"精密鉸孔",bore:"精搪孔",tap:"攻牙"});
    const controls={kind};
    for(const [k,l,v,type] of [["spot","先點鑽",true,"checkbox"],["ratio","深孔深徑比",4],["peck","啄鑽深度",1],
      ["safe","淨空距離",4],["pilot","底孔直徑",""],["pitch","螺距",1],["threadDepth","螺紋深度",""]])
      controls[k]=field(inputs,l,v,type);
    controls.hand=select(inputs,"螺紋方向",{right:"右旋",left:"左旋"});
    const actions=block(box,"row"),view=block(box,"shop-report");
    const show=()=>{
      const h=groups[+group.value].holes[0];
      for(const key of ["pitch","threadDepth","hand"])controls[key].parentElement.hidden=kind.value!=="tap";
      controls.pilot.parentElement.hidden=!["tap","ream","bore"].includes(kind.value);
      controls.peck.value=Math.min(1,-h.bottom);
      controls.threadDepth.value=h.through?-h.bottom:"";
      controls.pilot.value="";
      view.replaceChildren();
    };
    group.onchange=kind.onchange=show;show();
    inputs.oninput=()=>view.replaceChildren();
    const rule=()=>Object.fromEntries(Object.entries(controls).map(([k,v])=>[k,v.type==="checkbox"?v.checked:v.value]));
    const load=data=>{
      kind.value=data.kind;show();
      for(const [k,v] of Object.entries(controls))if(k==="spot")v.checked=data[k]===true;else v.value=data[k];
    };
    shopRuleLibrary(box,c,()=>groups[+group.value].holes[0],rule,load);
    action(actions,"儲存加工規則",()=>c.save("rule",{kind:"hole-policy",material:p.material_id,dia:groups[+group.value].holes[0].dia,rule:rule()}));
    c.file(actions,"載入加工規則",".json",raw=>{
      const data=JSON.parse(raw);
      shopRequire(data.kind==="hole-policy"&&data.material===p.material_id&&Math.abs(data.dia-groups[+group.value].holes[0].dia)<1e-6,"孔徑或材料不符合加工規則");
      load(data.rule);
    });
    c.file(actions,"讀取 STEP 註記",".stp,.step",raw=>{
      const notes=shopPmiNotes(raw);view.replaceChildren();
      shopRequire(notes.length,"未找到可讀的 STEP 尺寸註記");
      view.append(el("p","以下為文字與公差參照。請核對孔組，選取註記後再填寫底孔尺寸。"));
      const note=select(block(view),"STEP 註記",Object.fromEntries(notes.map((n,i)=>[i,n.id+" · "+n.value])));
      action(view,"從註記帶入加工要求",()=>{
        const n=notes[+note.value];
        shopRequire(n.pitch||n.fit,"僅能帶入 H6、H7 或公制螺距註記");
        if(n.pitch)shopRequire(Math.abs(n.diameter-groups[+group.value].holes[0].dia)<1e-5,"螺紋公稱直徑不符");
        kind.value=n.pitch?"tap":"ream";show();if(n.pitch)controls.pitch.value=n.pitch;
      });
    },64*1024*1024);
    action(actions,"試算工序",async()=>{
      view.replaceChildren();
      const project=shopHoleProcess(p,setup,groups[+group.value].holes,rule());
      checkWorkpieceFile(project);await nativeCall("plan",project);c.active();c.preview(view,project);
      action(view,"加入工序",()=>c.apply(project,p.operations.length),true);
    },true);
  },true);
}

function shopRuleLibrary(host,c,group,current,load) {
  const key="open-jcam.hole-policies.v1";
  const material=c.part.material_id??"";
  const panel=el("details");panel.append(el("summary","材料、公差與粗糙度規則庫"));host.append(panel);
  const wrap=c.block(panel),width=c.field(wrap,"圖面公差帶寬 (mm)",""),ra=c.field(wrap,"表面 Ra (µm)","");
  const list=c.block(panel,"shop-report"),fields=c.block(panel);
  const name=c.field(fields,"規則名稱","","text"),values={};
  for(const [k,label,initial] of [["minDepth","最小孔深",0],["maxDepth","最大孔深",100],
    ["minWidth","最小帶寬 (mm)",0],["maxWidth","最大帶寬 (mm)",1],["minRa","最小 Ra",0],["maxRa","最大 Ra",25]])
    values[k]=c.field(fields,label,initial);
  let rules=[];
  try{const raw=localStorage.getItem(key);if(raw)rules=shopReadPolicies(raw);}catch{ /* Rules can also travel as JSON on opaque file origins. */ }
  const pack=rules=>({kind:"hole-policy-library",version:1,rules});
  function update(next){
    rules=shopReadPolicies(JSON.stringify(pack(next)));
    list.replaceChildren();
    if(rules.length){
      c.table(list,["規則名稱","材料","Ø","孔深","公差帶寬","Ra","工法"],rules.map(r=>[r.name,r.material,r.dia,
        r.minDepth+"–"+r.maxDepth,r.minWidth+"–"+r.maxWidth,r.minRa+"–"+r.maxRa,r.rule.kind]));
      const row=c.block(list,"row"),drop=c.select(row,"已存規則",Object.fromEntries(rules.map((r,i)=>[i,r.name])));
      c.action(row,"刪除規則",()=>{update(rules.filter((_,i)=>i!==+drop.value));});
    }
    try{localStorage.setItem(key,JSON.stringify(pack(rules)));}catch{list.append(el("p","瀏覽器未保存規則，請匯出檔案。"));}
  }
  if(rules.length)update(rules);
  c.action(wrap,"比對規則",()=>{
    const r=shopChooseRule(rules,material,group(),{width:width.value,ra:ra.value});
    load(r.rule);return r.name+" · "+r.rule.kind;
  },true);
  c.action(panel,"加入目前規則",()=>{
    const row={material,name:name.value.trim(),dia:group().dia,rule:current()};
    shopRequire(material,"請先指定工件材料");
    shopHoleRecipe(group(),row.rule);
    for(const [k,v] of Object.entries(values))row[k]=shopNumber(v.value,0);
    update([...rules,row]);
  });
  c.action(panel,"匯出規則庫",()=>c.save("policies",pack(rules)));
  c.file(panel,"合併規則庫",".json",raw=>update([...rules,...shopReadPolicies(raw)]));
}
