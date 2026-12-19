// Milling capabilities are constrained by both physical axes and the assigned profile.
// Unprofiled projects retain the original CAM-axis mode for legacy programs.
function millSupports(part, spec) {
  const arch=part.machine_profile_architecture;
  if(!arch)return true;
  if(spec.machine==="sim_ac")return arch==="sim_ac" && !!part.machine.tcp && part.machine.tcp!=="cam_axes";
  if(spec.machine==="sim_a")return arch==="sim_a" || arch==="sim_ac";
  return true;
}

function millPostProblem(part, dialect) {
  if(dialect==="grbl" && (part.machine.model!=="xyz" || new Set(part.operations.map(o=>o.tool)).size>1))
    return "GRBL 限 XYZ 單刀工件。";
  if(dialect!=="linuxcnc" && part.operations.some(o=>o.job.method==="tap" || o.before?.length || o.after?.length))
    return "同步攻牙或工序前後 M 碼需要 LinuxCNC。";
  if(dialect==="fanuc" && millUsesTcp(part)){
    const missing=part.operations.map(o=>o.tool).filter(id=>!part.tools.some(t=>t.id===id && t.gauge_length_mm>0));
    if(missing.length)return uiText("FANUC RTCP 需要量測刀長，請在刀具頁補齊 {tools}。",{tools:[...new Set(missing)].join(", ")});
  }
  return "";
}
function millUsesTcp(part) {
  return part.machine.model==="xyzac" && (part.machine_profile_architecture==="sim_ac" ||
    (part.machine.tcp && part.machine.tcp!=="cam_axes"));
}
function millPostSelector(part, caption, changed){
  const select=el("select"), current=projectPost(part);
  select.setAttribute("aria-label",caption);
  const supported=Object.entries(posts).filter(([k])=>k===current || !millPostProblem(part,k));
  choices(select,Object.fromEntries(supported),current);
  select.onchange=()=>{
    if(!applyPendingStock()) {select.value=current;return;}
    const key=select.value,problem=millPostProblem(part,key);
    if(problem){select.value=current;note(problem,true);return;}
    if(millUsesTcp(part))part.machine.tcp=tcpProfiles[key];
    part.project_post=key;
    for(const op of part.operations)op.job.post=key;
    changed();
  };
  return select;
}
function millPostHint(host,part){
  const active=projectPost(part), problem=millPostProblem(part,active);
  const hint=el("div",undefined,"mill-post-hint");
  const tcp=millUsesTcp(part);
  if(tcp)hint.append(el("strong","RTCP · "+part.machine.tcp));
  const reason=problem || millPostProblem(part,"siemens") || (tcp?millPostProblem(part,"fanuc"):millPostProblem(part,"grbl"));
  if(reason)hint.append(el("span",reason,problem?"error":"editor-hint"));
  if(hint.childElementCount)host.append(hint);
}
function millMachineLabel(part){
  const key=part.machine_profile_architecture ?? part.machine.model;
  return machines[key]?.name ?? part.machine.model.toUpperCase();
}

function preferredMill(){
  const profile=preferredMachine();
  return profile && !isLathe(profile.machine.model) ? profile : null;
}

function indexedSideDemo(){
  const part=structuredClone(CAM_INDEXED);
  // The comparison fixture is already flush on Y+. Leave 1 mm for the side pass.
  part.inspection_stock={min_mm:[0,0,-9],max_mm:[32,25,-1],pitch_mm:0.5};
  return part;
}

// Commit the same default box shown in the mill workspace with the first manual operation.
function useInitialMillStock(part) {
  if (!isLathe(part.machine.model) && !part.operations.length && !part.cad &&
      !part.milling_stock && !part.inspection_stock?.min_mm) part.inspection_stock=millStockBox(part);
}

// Plan view for a blank without a model. The first setup owns the box, even when
// later operations use other WCSs. Keep unsubmitted points local to the part.
const millSketches=new WeakMap();
function millWorkspace(stage,inspector,part,sample) {
  const imports=el("details");
  imports.append(el("summary","模型匯入設定"),...inspector.children);
  imports.querySelector("h2")?.remove();
  const setup=millStockSetup(part), box=millStockBox(part);
  const panel=el("section",undefined,"mill-workbench");
  const header=el("header"), title=el("div"), size=el("strong");
  title.append(el("h2","銑削工作區"),uiVerbatim(el("span",millMachineLabel(part)+" · "+setup.id+" / G"+setup.wcs)));
  header.append(title,size);
  const view=el("div",undefined,"mill-plan"), canvas=el("canvas");
  canvas.setAttribute("aria-label","方料俯視圖");
  const readout=el("output"), noteBar=el("div",undefined,"mill-readout");
  view.append(canvas);
  const tip=el("span");
  noteBar.append(tip,readout);
  const shortcuts=el("footer");
  shortcuts.append(sample);
  projectButton(shortcuts,"從工法庫建立工序",()=>browseMethods(part,null,null));
  for(const [key,spec] of treeMethodChoices(part)) {
    if(["index4","index5","wrap_a","trim5"].includes(key))
      projectButton(shortcuts,spec.label,()=>addToolpath(null,true,key));
  }
  panel.append(header,view,noteBar,shortcuts);
  stage.append(panel);
  if(part.milling_stock){
    inspector.append(el("h2","承接三維剩料"),el("p","使用已匯入的三維剩料。要改用方料，請先在模擬頁移除剩料。"),imports);
    projectButton(inspector,"數位雙生模擬",()=>switchProjectStage("simulation"));
    view.replaceChildren(el("p","承接三維剩料"));
    return;
  }
  const data=millSketches.get(part) ?? {key:"drill",depth:3,points:[]};
  millSketches.set(part,data);
  const mode=el("select"), tool=el("select"), depth=el("input"), slot=el("input");
  const controls=el("div",undefined,"mill-fields"), list=el("div",undefined,"mill-points");
  const row=el("div",undefined,"mill-xy"), holes=el("div"), message=el("p",undefined,"editor-hint");
  message.setAttribute("role","status");
  inspector.append(el("h2","方料加工"),controls,holes,message);
  const field=(host,name,input)=>{
    const label=el("label",name);
    label.append(input);host.append(label);
    return label;
  };
  const number=(input,value,min=0.01)=>{
    input.type="number";input.required=true;input.min=min;input.max=10000;input.step="any";input.value=value;
    return input;
  };
  const keys=["drill","peck","chip_break","face","slot"];
  choices(mode,Object.fromEntries(keys.map(k=>[k,treeMethodSpec(k).label])),data.key);
  field(controls,"銑削工法",mode);
  field(controls,"銑削刀具",tool);
  field(controls,"切深 mm",number(depth,data.depth));
  const lengthRow=field(controls,"槽中心線長 mm",number(slot,data.length ?? 32));
  holes.append(el("h3","孔中心 XY"),row,list);
  const x=number(el("input"),0,-10000),y=number(el("input"),0,-10000);
  field(row,"X mm",x);field(row,"Y mm",y);
  projectButton(row,"加入孔位",()=>{if(x.reportValidity() && y.reportValidity()) addPoint(x.valueAsNumber,y.valueAsNumber);});
  const actions=el("div",undefined,"mill-actions");holes.append(actions);
  const undo=projectButton(actions,"移除末點",()=>{data.points.pop();refresh();});
  const clear=projectButton(actions,"清空孔位",()=>{data.points=[];refresh();});
  const create=projectButton(inspector,"建立銑削草稿",()=>{
    if(!applyPendingStock() || !depth.reportValidity() || (data.key==="slot" && !slot.reportValidity()))return;
    const toolRef=cutter();
    if(!toolRef || problem())return;
    const draft=newToolpathDraft(part,null,null,data.key,{setup:setup.id,tool:toolRef.id});
    const p=draft.job.parameters;
    p.dia=toolRef.diameter_mm;
    p.depth=depth.valueAsNumber;
    if(isDrill())p.holes=structuredClone(data.points);
    else {
      p.down=Math.min(p.down,p.depth);
      p.step=Math.min(p.step,p.dia/2);
      if(data.key==="slot"){p.channel=p.dia;p.length=slot.valueAsNumber;}
      else Object.assign(p,{face_origin:box.min_mm.slice(0,2),length:span(0),width:span(1),floor:0});
    }
    revealToolpathDraft(part,draft);
  });
  create.className="primary mill-create";
  const manage=projectButton(inspector,"前往刀具頁",()=>switchProjectStage("tools"));
  const stock=boxStockForm(inspector,part,()=>{
    partTicket++;
    Object.assign(box,millStockBox(part));
    refresh();
  },()=>refresh());
  stock.section.open=false;
  const stockLabel=stock.section.querySelector("summary");
  if(!part.inspection_stock?.min_mm)stockLabel.textContent="方料尺寸與原點";
  inspector.append(imports);
  function span(i){return box.max_mm[i]-box.min_mm[i];}
  function isDrill(){return cadDrillSized.has(data.key);}
  function cutter(){return part.tools.find(t=>t.id===tool.value);}
  function addPoint(a,b) {
    if(data.points.length>=CAM_METHODS.fields.holes.maxItems){message.textContent="已達孔位數量上限。";return;}
    if(data.points.some(p=>p[0]===a && p[1]===b)){message.textContent="此孔位已加入。";return;}
    data.points.push([a,b]);
    refresh();
    list.scrollTop=list.scrollHeight;
  }
  function problem(){
    if(!cutter())return "請先在刀具頁加入相容刀具。";
    if(box.max_mm[2]!==0)return "方料加工以 Z0 為頂面，請調整方料頂面或改用工法庫。";
    if(!depth.checkValidity() || depth.valueAsNumber>span(2))return "切深須大於零且不超過方料厚度。";
    if(isDrill() && !data.points.length)return "請點選方料或輸入 XY 座標。";
    if(data.key==="slot" && !slot.checkValidity())return "請輸入有效的槽長。";
    if(data.key!=="face"){
      const r=cutter().diameter_mm/2;
      if(points().some(q=>q.some((v,i)=>v-r<box.min_mm[i]-1e-8 || v+r>box.max_mm[i]+1e-8)))
        return "刀具超出方料邊界，請檢查位置或刀徑。";
    }
    return "";
  }
  function points(){return isDrill()?data.points:data.key==="slot"?[[0,0],[slot.valueAsNumber || 0,0]]:[];}
  function setMethod(){
    data.key=mode.value;
    const tools=methodToolsFor(part,data.key);
    const current=tools.find(t=>t.id===data.tool) ?? tools[0];
    choices(tool,Object.fromEntries(tools.map(t=>[t.id,t.id+" · Ø"+t.diameter_mm+" mm"])),current?.id);
    for(const o of tool.options)uiVerbatim(o);
    tool.disabled=!tools.length;
    holes.hidden=!isDrill();
    lengthRow.hidden=data.key!=="slot";
    canvas.style.cursor=isDrill()?"crosshair":"default";
    refresh();
  }
  mode.onchange=setMethod;
  tool.onchange=()=>{data.tool=tool.value;refresh();};
  depth.oninput=()=>{data.depth=depth.value;refresh();};
  slot.oninput=()=>{data.length=slot.value;refresh();};
  function refresh(){
    size.textContent=[0,1,2].map(i=>+span(i).toFixed(4)).join(" × ")+" mm";
    const error=problem();
    create.disabled=!!error;
    manage.hidden=!!cutter();
    message.textContent=error || "草稿可再調整進退刀與切削參數，計算後才會加入工序。";
    message.classList.toggle("error",!!error && !(isDrill() && !data.points.length && cutter()));
    tip.textContent=isDrill()?"俯視 XY · 點選方料加入孔位":data.key==="slot"?"槽中心線從原點沿 +X 延伸":"面銑範圍依方料外框設定";
    undo.disabled=clear.disabled=!data.points.length;
    list.replaceChildren();
    if(isDrill())data.points.forEach(([a,b],i)=>{
      const btn=projectButton(list,(i+1)+"    X "+a+"    Y "+b+"    ×",()=>{data.points.splice(i,1);refresh();});
      btn.setAttribute("aria-label",uiText("移除孔位 {n}",{n:i+1}));
    });
    draw();
  }
  let locate;
  function draw(){
    locate=drawMillStock(canvas,box,points(),data.key,cutter()?.diameter_mm ?? 0);
  }
  canvas.onpointermove=e=>{
    const q=locate?.(e);
    readout.textContent=q?"X "+q[0]+"   Y "+q[1]+" mm":"";
  };
  canvas.onpointerleave=()=>{readout.textContent="";};
  canvas.onclick=e=>{const q=locate?.(e);if(q && isDrill())addPoint(...q);};
  const observer=new ResizeObserver(draw);
  observer.observe(view);
  liveView={dispose:()=>observer.disconnect()};
  setMethod();
}

// Keep the blank drawing visible during parameter editing. Other setups have a
// different coordinate frame and are shown in the twin after planning.
function millDraftPlan(stage,part,item){
  const key=item.job.method,setup=millStockSetup(part);
  if(part.milling_stock || setup.id!==item.setup ||
      !(cadDrillSized.has(key) || key==="slot" || key==="face"))return null;
  const box=millStockBox(part),panel=el("section",undefined,"mill-workbench");
  const view=el("div",undefined,"mill-plan"),canvas=el("canvas");
  canvas.setAttribute("aria-label","方料俯視圖");
  const head=el("header"),readout=el("div",undefined,"mill-readout");
  head.append(el("h2","參數式刀路"),uiVerbatim(el("strong",setup.id+" · G"+setup.wcs)));
  view.append(canvas);
  readout.append(el("span","方料俯視圖"),el("span",treeMethodSpec(key).label));
  panel.append(head,view,readout);stage.append(panel);
  function draw(){
    const p=item.job.parameters;
    const points=key==="slot" ? [[0,0],[p.length,0]] : p.holes ?? [];
    if(!Array.isArray(points) || points.some(q=>!Array.isArray(q) || q.length!==2 || !q.every(Number.isFinite))){
      canvas.width=0;
      return;
    }
    drawMillStock(canvas,box,points,key,key==="slot"?p.channel:p.dia,p);
  }
  const observer=new ResizeObserver(draw);
  observer.observe(view);
  liveView={dispose:()=>observer.disconnect()};
  return draw;
}

// Dimensioned drawing only. The NC and material views use the planned trace.
function drawMillStock(canvas,box,points,key,dia,parameters) {
  const w=canvas.clientWidth,h=canvas.clientHeight;
  if(w<90 || h<90)return;
  const dpr=window.devicePixelRatio || 1;
  canvas.width=w*dpr;canvas.height=h*dpr;
  const ctx=canvas.getContext("2d");
  ctx.scale(dpr,dpr);
  const lo=box.min_mm,hi=box.max_mm,dx=hi[0]-lo[0],dy=hi[1]-lo[1];
  const scale=Math.min((w-82)/dx,(h-88)/dy),sx=scale*dx,sy=scale*dy;
  const x=(w-sx)/2+9,y=(h-sy)/2+6,px=a=>x+(a-lo[0])*scale,py=b=>y+(hi[1]-b)*scale;
  const teal="#08796e",ink="#36556b";
  function line(x0,y0,x1,y1,color,width=1) {
    ctx.beginPath();ctx.moveTo(x0,y0);ctx.lineTo(x1,y1);
    ctx.strokeStyle=color;ctx.lineWidth=width;ctx.stroke();
  }
  function label(text,a,b,color=ink){
    ctx.font="600 12px ui-monospace, monospace";ctx.fillStyle=color;
    ctx.textAlign="center";ctx.textBaseline="middle";ctx.fillText(text,a,b);
  }
  ctx.fillStyle="#dfedeF";ctx.fillRect(x,y,sx,sy);
  // Keep grid indices representable even on a microscopic blank far from zero.
  const inc=Math.max(1e-9,10**Math.ceil(Math.log10(15/scale)));
  for(let a=Math.ceil(lo[0]/inc);a<=Math.floor(hi[0]/inc);a++)line(px(a*inc),y,px(a*inc),y+sy,"#c4dadd");
  for(let b=Math.ceil(lo[1]/inc);b<=Math.floor(hi[1]/inc);b++)line(x,py(b*inc),x+sx,py(b*inc),"#c4dadd");
  ctx.strokeStyle=ink;ctx.lineWidth=1.5;ctx.strokeRect(x,y,sx,sy);
  line(x,y-13,x+sx,y-13,ink);
  for(const a of [x,x+sx])line(a,y-18,a,y-7,ink);
  line(x-13,y,x-13,y+sy,ink);
  for(const b of [y,y+sy])line(x-18,b,x-7,b,ink);
  label(+dx.toFixed(4)+" mm",x+sx/2,y-26);
  ctx.save();ctx.translate(x-28,y+sy/2);ctx.rotate(-Math.PI/2);label(+dy.toFixed(4)+" mm",0,0);ctx.restore();
  if(lo[0]<=0 && hi[0]>=0 && lo[1]<=0 && hi[1]>=0){
    const a=px(0),b=py(0);
    line(a,b,a+28,b,"#bd4637",2);label("X",a+35,b,"#bd4637");
    line(a,b,a,b-28,teal,2);label("Y",a,b-36,teal);
    ctx.fillStyle=ink;ctx.fillRect(a-2,b-2,4,4);
  }
  ctx.fillStyle="#08796e33";
  if(key==="face"){
    if(!parameters)ctx.fillRect(x,y,sx,sy);
    else{
      const [a,b]=parameters.face_origin ?? [0,0];
      ctx.fillRect(px(a),py(b),parameters.length*scale,-parameters.width*scale);
    }
  }
  else if(key==="slot"){
    ctx.lineCap="round";
    line(px(0),py(0),px(points[1][0]),py(0),"#08796e80",Math.max(1,dia*scale));
    line(px(0),py(0),px(points[1][0]),py(0),teal);
  }else{
    const r=Math.max(2,dia*scale/2);
    // Paint the holes first so a label's fill style cannot leak into the next hole.
    ctx.fillStyle="#08675e";
    for(const [a,b] of points){
      ctx.beginPath();ctx.arc(px(a),py(b),r,0,Math.PI*2);ctx.fill();
    }
    ctx.font="bold 13px ui-monospace, monospace";
    ctx.textAlign="center";ctx.textBaseline="middle";
    ctx.strokeStyle="#fff";ctx.lineWidth=3;ctx.lineJoin="round";
    points.forEach(([a,b],i)=>{
      const n=String(i+1),x=px(a);
      const inside=r>=10 && ctx.measureText(n).width+6<=2*r;
      const y=py(b)-(inside?0:r+9);
      if(!inside)ctx.strokeText(n,x,y);
      ctx.fillStyle=inside?"#fff":"#073f39";
      ctx.fillText(n,x,y);
    });
  }
  return e=>{
    const rect=canvas.getBoundingClientRect();
    const a=e.clientX-rect.left-x,b=e.clientY-rect.top-y;
    if(a>=0 && b>=0 && a<=sx && b<=sy)
      return [+(lo[0]+a/scale).toFixed(2),+(hi[1]-b/scale).toFixed(2)];
  };
}
