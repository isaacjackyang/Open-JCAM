// A drawing is editor metadata. Its sampled coordinates must always agree with
// the actual job. Older files and paths edited as JSON remain editable polylines.
function sketchPolyline(d) {
  const {points,closed}=sketchGeometry(d.shape,d.nodes,d.closed);
  return d.kind==="path" && closed ? [...points,points[0]] : points;
}
function isSketchMethod(key) { return key==="centerline" || key==="mesh_trace" || key==="wrap_a"; }
function sketchCoordinates(job){return job?.method==="wrap_a"?job.parameters.wrap:job?.parameters.path;}
function sketchMatches(d,job,region) {
  const sampled=d.kind==="region" ? region?.source==="sketch" && region.points_mm :
    isSketchMethod(job.method) && sketchCoordinates(job);
  if (!sampled) return false;
  try {
    // Trigonometric results can differ by a few ulps across browsers.
    const line=sketchPolyline(d);
    return sampled.length===line.length && line.every((p,i)=>
      p.every((n,j)=>Math.abs(n-sampled[i][j])<1e-9));
  }
  catch { return false; }
}
function syncSketchMetadata(op,drawings) {
  const wasStale=op.drawing?.some(d=>d.anchors?.some(a=>a.stale));
  const valid=(drawings??[]).filter(d=>sketchMatches(d,op.job,op.machining_region));
  if(valid.some(d=>d.anchors?.some(a=>a.stale)))op.geometry_rebind_required=true;
  else if(wasStale && !op.source_sha256)delete op.geometry_rebind_required;
  if(valid.length)op.drawing=structuredClone(valid);
  else delete op.drawing;
}
function sketchInitial(item,kind) {
  const region=item?.regionLimit;
  const saved=item?.drawing?.find(d=>d.kind===kind && sketchMatches(d,item.job,region));
  if(saved)return structuredClone(saved);
  const points=kind==="region" ? region?.source==="sketch" && region.points_mm :
    sketchCoordinates(item?.job);
  const nodes=points ? structuredClone(points) : [];
  if(kind==="region") {
    const line=region && ["left","right"].includes(region.side);
    return {kind,nodes,shape:line?"line":"polyline",closed:!line};
  }
  const closed=nodes.length>2 && nodes[0].every((v,k)=>v===nodes.at(-1)[k]);
  if(closed)nodes.pop();
  return {kind,shape:"polyline",nodes,closed};
}

// Leave a dashed guide in the normal editor. Selecting faces and navigating
// the model still work, and the guide is separate from the computed NC path.
function sketchGuides(item,op) {
  const guides=[];
  if(isSketchMethod(item.job.method) && item.job.method!=="wrap_a")guides.push({points:sketchCoordinates(item.job),color:"#ffba50"});
  const limit=item.regionLimit;
  if(limit?.source==="sketch" && supportsToolpathLimits(item,op))
    guides.push({points:limit.points_mm,closed:["inside","outside"].includes(limit.side),color:"#ffa177"});
  return guides.filter(g=>Array.isArray(g.points) && g.points.every(p=>Array.isArray(p) && p.length===2));
}

// Provide the same 3D canvas and snap targets on a virtual blank.
function sketchStock(part) {
  const setup=millStockSetup(part), {min_mm:lo,max_mm:hi}=millStockBox(part);
  const model=q=>setupToModel(setup,q);
  const solid=twinBox("stock",lo,hi,[125,166,176],model), edges=[];
  for(let k=0;k<3;k++) for(let i=0;i<4;i++){
    const a=lo.slice(), b=lo.slice();
    for(let j=1;j<=2;j++)if(i & j)a[(k+j)%3]=b[(k+j)%3]=hi[(k+j)%3];
    b[k]=hi[k];
    edges.push({id:"E"+edges.length,curve:"Line",points_mm:[model(a),model(b)]});
  }
  return {kind:"blank",deflection_mm:0,source:uiText("方料外框"),edges,faces:[solid]};
}

function sketchCommands(host,stage,inspector,current,matching) {
  const group=el("div",undefined,"sketch-commands");
  host.append(group);
  const base=partDraft;
  const ready=()=>base===partDraft && stage.isConnected;
  for(const [kind,label] of [["region","繪製加工範圍"],["path","繪製加工路徑"]]){
    const button=projectButton(group,label,()=>{
      if(!ready())return;
      const part=toolpathDestination(cadModel,matching);
      // Match the first-operation origin used when opening a loose CAD model.
      // Never move an existing project's setup to fit a drawing.
      if(part!==base){
        const {lo,hi}=modelBounds(part.cad);
        part.setups[0].model_origin_mm=[lo[0],lo[1],hi[2]];
      }
      if(kind==="region" && (part!==base || !current || !supportsToolpathLimits(current.item,current.op))){
        note(uiText("請先在特徵樹選取支援範圍限制的定軸銑削工序或草稿。"),true);
        return;
      }
      const edit=part===base && current && (kind==="region" || isSketchMethod(current.item.job.method)) ? current : null;
      if(edit && (edit.item.manual || edit.item.errors.size)){
        note(uiText("請先修正刀路設定。"),true);
        return;
      }
      const picks=current && part===base ? {...current.item,method:current.item.job.method} :
        part.cad && cadSelections.get(part.cad);
      sketchWorkbench({stage,inspector,part,edit,picks,kind});
    });
    button.dataset.sketch=kind;
    if(kind==="region" && (!current || !supportsToolpathLimits(current.item,current.op)))
      button.title="請先在特徵樹選取支援範圍限制的定軸銑削工序或草稿。";
  }
}

function sketchWorkbench({stage,inspector,part,edit,picks,kind}) {
  const base=partDraft, ticket=partTicket, revision=cadRevision, region=kind==="region";
  const cad=part.cad ?? sketchStock(part), layout=stage.parentElement;
  const original=edit?.item, existing=original?.regionLimit;
  const originVersion=toolpathEditVersions.get(original);
  const sessions=new Map();
  let drawing=sketchInitial(original,kind), selected=drawing.nodes.length-1, extra=[];
  let undo=[],redo=[],hover=null,gesture=null,projected=[],version=0,shown=false;
  let read, picking=false, controller, pathWarning="", previewTimer;
  const stash=cadCameras.get(cad)?.();
  const alive=()=>stage.isConnected && partDraft===base && ticket===partTicket && revision===cadRevision &&
    toolpathEditVersions.get(original)===originVersion;
  function fresh(key) {
    const opts=methodDraftSettings(part,key,picks);
    const item=newToolpathDraft(part,part.cad,null,key,{...opts,detached:true});
    item.origin="setup";
    if(original){
      // A projection changes the cutter and the strategy. Keep the operation,
      // setup, limits and draft ID when switching from an existing XY path.
      const before=structuredClone(original);
      for(const k of ["id","uid","method","title","safePlane","zTop","zBottom","zMode","cornerSlowdown",
        "links","regionLimit","drawing","manualCutting"])item[k]=before[k];
      for(const rate of methodRates)item.job[rate]=original.job[rate];
      item.job.parameters.safe=original.job.parameters.safe;
    }
    return item;
  }
  let item=original ? structuredClone(original) : fresh("centerline");
  sessions.set(item.job.method,item);
  let setup=part.setups.find(s=>s.id===item.setup);
  if(!setup)throw Error(uiText("請重新選取刀路裝夾。"));
  // The first operation can normally move the origin to fit its picked
  // geometry. Resolve that transformation *before* interpreting pointer XY.
  if (region && item.origin==="geometry" && treeGeometryMode(part.cad,item.job.method,item) &&
      (edit.op ? part.operations.length===1 : !part.operations.length)) {
    if(!item.ids.length)throw Error(uiText("請先在中央 3D 視圖選取加工幾何。"));
    setup=structuredClone(setup);
    prepareCadJob(cad,setup,item.job.method,structuredClone(item.job),item.ids,true);
  }
  const surface=()=>!region && item.job.method==="mesh_trace";
  const status=el("p",undefined,"sketch-status"), hint=el("p",undefined,"sketch-hint");
  const tools=el("div",undefined,"sketch-tools"), bar=el("div",undefined,"sketch-bar");
  const info=el("div",undefined,"sketch-info"), cursor=el("output"), total=el("span");
  const pick=el("section",undefined,"sketch-pick"), fields=el("section"), controls=el("section");
  const actions=el("div",undefined,"sketch-actions");
  layout.classList.add("sketch-active");
  layout.querySelector(".cam-tree").inert=true;
  layout.querySelector('[data-drawer="view"]')?.click();
  stage.classList.add("sketch-stage");
  stage.replaceChildren(bar,tools,pick,info,hint);
  inspector.className="cad-inspector sketch-inspector";
  inspector.replaceChildren();
  inspector.scrollTop=0;
  info.append(total,cursor);
  status.setAttribute("role","status");
  const title=region?"繪製加工範圍":"繪製加工路徑";
  bar.append(el("strong",title),uiVerbatim(el("span",item.id+" · "+setup.id+" / G"+setup.wcs+" · XY")));
  function report(msg,error=false){
    status.textContent=uiText(msg);
    status.classList.toggle("error",error);
  }
  function button(parent,label,fn){
    const b=projectButton(parent,label,async()=>{try{await fn();}catch(e){report(e.message,true);}});
    return b;
  }
  function label(parent,name,input){
    const l=el("label",name);
    input.setAttribute("aria-label",name);
    l.append(input);parent.append(l);
    return input;
  }
  function toggle(parent,name,checked){
    const input=el("input");input.type="checkbox";input.checked=checked;
    const l=el("label",name,"sketch-check");l.prepend(input);parent.append(l);
    return input;
  }
  function field(parent,name,value,min,max) {
    const input=el("input");
    input.type="number";input.step="any";input.required=true;
    if(min!=null)input.min=min;
    if(max!=null)input.max=max;
    input.value=value;
    return label(parent,name,input);
  }
  const snap=toggle(bar,"模型吸附",true);
  snap.onchange=()=>{hover=null;read.redraw();};
  const top=button(bar,"裝夾俯視",()=>read.sketchTop());
  const faceButton=button(bar,"選取投影面",()=>setPicking(!picking));
  const faceInfo=el("span");
  const shapeNames={polyline:region?"多邊形":"折線",line:"直線",rectangle:"矩形",circle:"圓形",arc:"圓弧",spline:"自由曲線",freehand:"徒手繪線"};
  const icons={polyline:"M3 15L8 4L14 12L21 6",line:"M3 16L21 4",rectangle:"M3 4H21V16H3Z",circle:"M19 10A7 7 0 1 1 5 10A7 7 0 1 1 19 10",arc:"M2 15Q9 -6 22 13",spline:"M2 15C6 -8 16 26 22 4",freehand:"M2 15Q13 -3 8 12T15 10Q17 7 22 9"};
  const shapeButtons=[];
  for(const [shape,name] of Object.entries(shapeNames)){
    const b=button(tools,name,()=>{
      if(shape===drawing.shape)return;
      checkpoint();
      drawing={kind,shape,nodes:[],closed:region && shape!=="line"};extra=[];
      selected=-1;
      refresh();
    });
    b.dataset.shape=shape;
    const svg=document.createElementNS("http://www.w3.org/2000/svg","svg"), path=document.createElementNS(svg.namespaceURI,"path");
    svg.setAttribute("viewBox","0 0 24 20");svg.setAttribute("aria-hidden","true");
    path.setAttribute("d",icons[shape]);svg.append(path);b.prepend(svg);
    shapeButtons.push(b);
  }
  const closed=toggle(tools,"閉合路徑",false);
  closed.parentElement.hidden=region;
  closed.onchange=()=>{checkpoint();drawing.closed=closed.checked;refresh();};
  const mode=el("select"), side=el("select"), reference=el("select");
  let clearance;
  const settings=el("section",undefined,"sketch-config");
  settings.append(el("h2",region?"加工側與間距":"加工方式"));
  if(region){
    label(settings,"保留加工側",side);
    label(settings,"限制對象",reference);
    choices(reference,{envelope:"整個刀徑",center:"刀具中心"},existing?.tool_reference??"envelope");
    clearance=field(settings,"邊界追加間距 mm",existing?.clearance_mm??0,0,1000);
    if(existing && existing.source!=="sketch")settings.append(el("p","套用後，草圖會取代原有的模型邊界。"));
    if(existing)button(settings,"移除加工限制",()=>apply(true));
  }else{
    label(settings,"路徑模式",mode);
    const canWrap=treeMethodChoices(part).some(([k])=>k==="wrap_a");
    choices(mode,{centerline:"平面刀心路徑",mesh_trace:"曲面投影",...(canWrap?{wrap_a:"四軸圓柱包覆"}:{})},item.job.method);
    mode.querySelector('[value="mesh_trace"]').disabled=!part.cad;
    if(!part.cad)settings.append(el("p","匯入模型後可將手繪線投影到曲面。"));
    mode.onchange=()=>{
      if(!sessions.has(mode.value))sessions.set(mode.value,fresh(mode.value));
      item=sessions.get(mode.value);
      setup=part.setups.find(s=>s.id===item.setup);
      pathFields();mount();
    };
    settings.append(fields);
  }
  inspector.append(settings,controls);
  const nodeHeader=el("div",undefined,"sketch-node-head"), index=el("select");
  nodeHeader.append(el("h2","草圖節點"),index);
  index.setAttribute("aria-label","選取節點");
  controls.append(nodeHeader);
  const coords=el("div",undefined,"sketch-coords");
  const x=field(coords,"節點 X (mm)","",-10000,10000), y=field(coords,"節點 Y (mm)","",-10000,10000);
  const nodeActions=el("div",undefined,"sketch-controls");
  const update=button(nodeActions,"更新節點",()=>editXY(false));
  const add=button(nodeActions,"加入座標點",()=>editXY(true));
  const remove=button(nodeActions,"刪除節點",deleteNode);
  const history=el("div",undefined,"sketch-controls");
  const back=button(history,"復原繪製",()=>restore(undo,redo));
  const forward=button(history,"重做繪製",()=>restore(redo,undo));
  const clear=button(history,"清除畫線",()=>{checkpoint();drawing={kind,shape:drawing.shape,closed:drawing.closed,nodes:[]};extra=[];selected=-1;refresh();});
  controls.append(coords,nodeActions,history);
  const syncEdits=sketchEditPanels({host:inspector,region,button,field,label,report,
    cad:part.cad,frame:()=>setup,faces:()=>surface()?item.ids:[],surface,
    trim5:treeMethodChoices(part).some(([k])=>k==="trim5")?fiveAxis:null,
    read:()=>({drawing,selected,extra}),
    change(next,id,others=extra){
      if(others.length>=128)throw Error("一次最多可建立 128 道草稿。");
      checkpoint();drawing=next;selected=id;extra=others;hover=null;
      refresh();
    }});
  const legend=el("div",undefined,"sketch-key");
  const showSketch=toggle(legend,"草圖",true),showProjection=toggle(legend,"曲面投影線",true);
  showSketch.onchange=showProjection.onchange=()=>{hover=null;read.redraw();};
  legend.append(el("span","切削刀路"));
  const preview=button(actions,"預覽刀路",previewPath);
  const applyButton=button(actions,"套用草圖",()=>apply(false));
  applyButton.className="primary";
  button(actions,"取消繪製",()=>{controller?.abort();render();});
  inspector.append(legend,status,actions);
  function pathFields(){
    fields.replaceChildren();
    const p=item.job.parameters;
    const tool=item.toolChoice ?? initialToolChoice(part,item.job,item.tool);
    const diameter=tool.mode==="auto"?part.tools.find(t=>t.id===tool.id)?.diameter_mm:tool.dia;
    fields.append(el("p",uiText("刀具 {type} · Ø{dia} mm",{type:uiText(treeToolRoles[tool.role]),dia:diameter})));
    if(surface()){
      fields.append(faceInfo,el("p","沿裝夾 −Z 投影至選面。藍線為顯示網格上的投影，實際刀路依球刀外形及留量計算。"));
    }
    if(item.job.method==="wrap_a")fields.append(el("p","展開座標 X 為軸向，Y 為圓周距離，A 軸角度由半徑換算。"));
    const params=surface()?[["allow","曲面留量 (mm)"],["surface_step","沿線取樣間距 (mm)"]]:
      item.job.method==="wrap_a"?[["radius","圓柱半徑 (mm)"],["depth","切深 (mm)"]]:[["depth","切深 (mm)"],["down","每層降深 (mm)"]];
    for(const [key,name] of params){
      const def=CAM_METHODS.fields[key];
      const f=field(fields,name,p[key],def.minimum??0,def.maximum);
      f.dataset.param=key;
      if(part.material_id && !item.manualCutting && key==="down"){
        f.disabled=true;f.value="";f.placeholder=uiText("依材料與實際刀具推算");
      }
    }
    if(item.job.method==="wrap_a"&&treeMethodChoices(part).some(([k])=>k==="rotary_a")){
      const cone=el("details",undefined,"sketch-edit");
      cone.append(el("summary","圓錐包覆"),el("p","上方半徑為 X0 截面半徑。沿 X 正向，正半角擴徑，負半角縮徑。Y 為各截面上的弧長。"));
      const angle=field(cone,"圓錐半角 (°)",5,-88,88);
      button(cone,"另建圓錐包覆草稿",()=>{
        if(extra.length)throw Error("請先切換至單一路徑。");
        const p=draft().job.parameters;
        const result=sketchConePath(p.wrap,p.radius,angle.valueAsNumber,p.depth);
        independent("rotary_a",result,"使用目前草圖建立獨立圓錐包覆草稿？目前尚未套用的草圖將不會另存。");
      });
      fields.append(cone);
    }
  }
  function invalidate(){
    version++;
    controller?.abort();
    preview.disabled=false;
    if(shown){read.setPaths([]);shown=false;}
    report("");
  }
  function mount(){
    const camera=read?.()??stash;
    pick.replaceChildren();
    cadActiveSetup=setup.id;
    read=cadPicker(pick,cad,surface()?"faces":"view",surface()?item.ids:[],ids=>{
      item.ids=ids;
      layout.dataset.sketchModified="true";
      refresh();
    },camera,(part.scene_objects??[]).map(sceneFace),null,
      {label:"G"+setup.wcs+" · "+setup.id,origin:setup.model_origin_mm,axes:setup.model_axes});
    if(part.cad)cadCameras.set(cad,read);
    stagePicker=read;
    pick.querySelector(".axis-canvas").setAttribute("aria-label","3D 草圖視窗");
    faceButton.hidden=!surface();
    showProjection.parentElement.hidden=!surface();
    setPicking(surface() && !item.ids.length);
  }
  function setPicking(next){
    hover=gesture=null;
    picking=next;
    faceButton.textContent=uiText(picking?"返回繪製":"選取投影面");
    top.disabled=picking;snap.disabled=picking;
    read.setSketch(picking?null:{setup,snap:()=>snap.checked,paint,down,move,up,cancel,leave(){
      hover=null;cursor.textContent="";
    }});
    tools.inert=picking;
    if(picking)pick.querySelector(".cad-records").setAttribute("aria-label","投影加工面");
    refresh();
  }
  function snapshot(){
    return {drawing:structuredClone(drawing),selected,side:side.value,extra};
  }
  function checkpoint(prev=snapshot()){
    layout.dataset.sketchModified="true";
    undo.push(prev);
    if(undo.length>80)undo.shift();
    redo=[];
  }
  function restore(stack,other){
    if(!stack.length)return;
    other.push(snapshot());
    const state=stack.pop();
    drawing=state.drawing;selected=state.selected;extra=state.extra;hover=null;
    refresh(state.side);
  }
  function cap(){return ({line:2,rectangle:2,circle:2,arc:3})[drawing.shape]??512;}
  function syncNode(){
    index.replaceChildren();
    for(let i=0;i<drawing.nodes.length;i++)index.add(new Option("#"+(i+1),String(i)));
    index.selectedIndex=selected;
    index.disabled=selected<0;
    const node=drawing.nodes[selected];
    x.value=node ? +node[0].toFixed(6) : "";
    y.value=node ? +node[1].toFixed(6) : "";
    update.disabled=remove.disabled=!node;
    add.disabled=drawing.nodes.length>=cap();
    clear.disabled=!drawing.nodes.length;
    syncEdits();
  }
  index.onchange=()=>{selected=index.selectedIndex;syncNode();read.redraw();};
  function editXY(append){
    if(!x.reportValidity()||!y.reportValidity())return;
    const q=[x.valueAsNumber,y.valueAsNumber];
    const d=structuredClone(drawing),i=append?d.nodes.length:selected;
    sketchSetAnchor(d,i);
    d.nodes[i]=q;sketchSolve(d);
    checkpoint();drawing=d;selected=i;
    refresh();
  }
  function deleteNode(){
    if(selected<0)return;
    checkpoint();sketchRemoveNode(drawing,selected);
    selected=Math.min(selected,drawing.nodes.length-1);refresh();
  }
  function refresh(wantSide){
    invalidate();clearTimeout(previewTimer);
    const {nodes,shape}=drawing;
    const line=shape==="line";
    if(region){
      const options=line ? {left:"有向直線左側",right:"有向直線右側"} : {inside:"閉合邊界內",outside:"避開閉合區域"};
      const want=wantSide || side.value || existing?.side;
      choices(side,options,options[want]?want:Object.keys(options)[0]);
    }
    for(const b of shapeButtons)b.setAttribute("aria-pressed",String(b.dataset.shape===shape));
    closed.disabled=["rectangle","circle","line"].includes(shape);
    closed.checked=closed.disabled?!line:drawing.closed;
    back.disabled=!undo.length;forward.disabled=!redo.length;
    faceInfo.textContent=uiText("已選 {count} 個投影面",{count:item.ids.length});
    total.textContent=uiText("{count} 個節點",{count:nodes.length});
    syncNode();
    const instructions={
      rectangle:"依序點選矩形的兩個對角。",
      circle:"先點圓心，再點圓周。",
      arc:"依序點選圓弧起點、經過點和終點。",
      line:region?"由第 1 點指向第 2 點，直線向兩側延伸。":"點選起點和終點。",
      freehand:"按住左鍵繪線，放開後可拖曳節點。",
      polyline:"點選加入節點，拖曳節點即可修改。",
      spline:"依序點選曲線要通過的節點。"
    };
    hint.textContent=picking ? uiText("點選投影面，可複選。完成後按「返回繪製」。") :
      uiText(instructions[shape])+" "+uiText("Shift 拖曳旋轉，Alt 暫停吸附，滾輪縮放。");
    projected=[];pathWarning="";
    let linePoints;
    try{
      linePoints=sketchPolyline(drawing);
      total.textContent+=" · "+uiText("{count} 個取樣點",{count:linePoints.length});
    }catch(e){if(nodes.length>=2)report(e.message,true);}
    if(surface() && !picking && linePoints && item.ids.length){
      previewTimer=setTimeout(()=>{
        if(!alive())return;
        try{
          projected=sketchProjection(cad,item.ids,setup,linePoints);
          if(!projected.length)pathWarning="顯示網格上沒有投影，請檢查手繪線與選面。";
        }catch(e){pathWarning=e.message;}
        if(pathWarning && !shown && !preview.disabled)report(pathWarning,true);
        read.redraw();
      },50);
    }
    read.redraw();
  }
  settings.addEventListener("input",e=>{
    layout.dataset.sketchModified="true";
    if(e.target===mode)return;
    invalidate();
    if(e.target.dataset.param && e.target.validity.valid)
      item.job.parameters[e.target.dataset.param]=e.target.valueAsNumber;
    read.redraw();
  });

  function nearest(hit){
    let best=-1, min=hit.event.pointerType==="touch"?15:9;
    drawing.nodes.forEach((node,i)=>{
      const q=hit.project(node), d=Math.hypot(q[0]-hit.screen[0],q[1]-hit.screen[1]);
      if(d<min){min=d;best=i;}
    });
    return best;
  }
  function down(hit){
    if(!showSketch.checked)showSketch.checked=true;
    if(!hit.xy){report("目前視角與草圖平面平行，請切換至裝夾俯視。",true);return;}
    const node=nearest(hit), before=snapshot();
    hover=hit;
    if(node>=0){
      selected=node;
      gesture={before,node,start:hit.screen,moved:false};
      syncNode();
    }else if(drawing.shape==="freehand"){
      gesture={before,free:true,start:hit.screen,last:hit.screen};
      drawing={kind,shape:"freehand",closed:drawing.closed,nodes:[hit.xy]};selected=0;clearTimeout(previewTimer);invalidate();projected=[];
    }else if(drawing.nodes.length<cap()){
      checkpoint(before);selected=drawing.nodes.push(hit.xy)-1;
      sketchSetAnchor(drawing,selected,hit,part.cad);refresh();
    }else report("圖形已完成，可拖曳節點或清除重畫。");
  }
  function move(hit){
    hover=hit;
    if(!hit.xy){cursor.textContent="";return;}
    const snapLabel={vertex:"頂點",edge:"邊線",center:"圓心"};
    cursor.textContent=(hit.snap?uiText(snapLabel[hit.snap])+" · ":"")+"X "+hit.xy[0].toFixed(3)+"  Y "+hit.xy[1].toFixed(3)+" mm";
    if(!gesture)return;
    const distance=q=>Math.hypot(hit.screen[0]-q[0],hit.screen[1]-q[1]);
    if(gesture.free){
      if(distance(gesture.last)>=2){
        if(drawing.nodes.length>=8192){gesture.overflow=true;return;}
        drawing.nodes.push(hit.rawXY);
        gesture.last=hit.screen;
      }
    }else if(gesture.moved || distance(gesture.start)>2){
      if(!gesture.moved){clearTimeout(previewTimer);invalidate();projected=[];}
      gesture.moved=true;
      const d=structuredClone(gesture.before.drawing);
      d.nodes[gesture.node]=hit.xy;sketchSetAnchor(d,gesture.node,hit,part.cad);
      try{
        sketchSolve(d);drawing=d;gesture.failed=null;
        x.value=+d.nodes[gesture.node][0].toFixed(6);y.value=+d.nodes[gesture.node][1].toFixed(6);
      }catch(e){gesture.failed=e.message;}
    }
  }
  function up(hit){
    if(!gesture)return;
    move(hit);
    const g=gesture;
    gesture=null;
    if(g.failed){drawing=g.before.drawing;refresh();report(g.failed,true);return;}
    if(g.free){
      const points=drawing.nodes;
      if(hit.xy && points.length>1)points[points.length-1]=hit.xy;
      try{
        // Store only editable, simplified samples, never the pointer event stream.
        if(g.overflow)throw Error("草圖取樣超過 8192 點，請分段繪製。");
        drawing.nodes=sketchGeometry("freehand",points,drawing.closed).points;
        selected=drawing.nodes.length-1;
      }catch(e){
        drawing=g.before.drawing;selected=g.before.selected;
        refresh();report(e.message,true);return;
      }
    }
    if(g.free||g.moved){checkpoint(g.before);refresh();}
  }
  function cancel(){
    if(gesture){
      drawing=gesture.before.drawing;selected=gesture.before.selected;
      gesture=null;hover=null;refresh();
    }
  }

  function paint(ctx,project){
    const {shape,nodes}=drawing;
    const orange="#ffba50", blue="#66ceff", ink="#142825";
    function stroke(points,color,close=false,dashed=false,fill=false){
      if(points.length<2)return;
      ctx.beginPath();ctx.moveTo(...project(points[0]));
      for(let i=1;i<points.length;i++)ctx.lineTo(...project(points[i]));
      if(close)ctx.closePath();
      if(fill){ctx.fillStyle="rgba(255,181,63,0.14)";ctx.fill("evenodd");}
      ctx.setLineDash(dashed?[5,5]:[]);
      // In a top view the source and projected lines coincide. Alternate
      // their dashes to keep both colours visible without moving either line.
      ctx.lineDashOffset=color===blue ? 5 : 0;
      ctx.lineWidth=dashed?1.5:4;ctx.strokeStyle="rgba(10,30,35,.65)";ctx.stroke();
      ctx.lineWidth=dashed?1.4:2;ctx.strokeStyle=color;ctx.stroke();ctx.setLineDash([]);
    }
    if(showProjection.checked)for(const line of projected){
      stroke(line,blue,false,shown);
      if(showSketch.checked && !shown)for(const p of [line[0],line.at(-1)])
        stroke([p.slice(0,2),p],blue,false,true);
    }
    if(!showSketch.checked)return;
    for(const d of extra)stroke(sketchPolyline(d),"#63ecd2",false,true);
    const ghost=!gesture && !shown && hover?.xy && nodes.length>0 && nodes.length<cap() &&
      shape!=="freehand" && nearest(hover)<0;
    let path=nodes,loop=false;
    try{
      const g=sketchGeometry(shape,nodes,drawing.closed);
      path=g.points;loop=g.closed;
    }catch{ /* A partial arc or polygon is shown as construction lines. */ }
    const filled=region && side.value==="inside";
    if(shape==="circle"||(shape==="spline" && gesture))stroke(nodes,orange,false,true);
    if(region && shape==="line" && nodes.length===2){
      const [a,b]=nodes,dx=b[0]-a[0],dy=b[1]-a[1];
      const m=(a[0]+b[0])/2,n=(a[1]+b[1])/2;
      const k=(side.value==="left"?1:-1)*.17;
      stroke([[a[0]-dx*6,a[1]-dy*6],[b[0]+dx*6,b[1]+dy*6]],orange,false,true);
      stroke([[m,n],[m-dy*k,n+dx*k]],orange);
    }
    stroke(path,orange,loop,shown || (showProjection.checked && !!projected.length),filled);
    if(ghost){
      try{
        const g=sketchGeometry(shape,[...nodes,hover.xy],drawing.closed);
        stroke(g.points,orange,g.closed,true);
      }catch{stroke([nodes.at(-1),hover.xy],orange,false,true);}
    }
    ctx.font="bold 12px system-ui";
    for(const rule of drawing.rules??[])if(rule.value!=null && nodes[rule.i] && nodes[rule.j]){
      const a=project(nodes[rule.i]),b=project(nodes[rule.j]);
      const label=({diameter:"Ø",radius:"R",dx:"ΔX ",dy:"ΔY "})[rule.type]??"";
      const text=label+Number(rule.value.toFixed(4))+(rule.type==="angle"?"°":"");
      const x=(a[0]+b[0])/2,y=(a[1]+b[1])/2-6;
      ctx.strokeStyle=ink;ctx.lineWidth=3;ctx.strokeText(text,x,y);
      ctx.fillStyle="#ffddaa";ctx.fillText(text,x,y);
    }
    for(let i=0;i<nodes.length;i++){
      const [u,v]=project(nodes[i]);
      ctx.beginPath();ctx.arc(u,v,i===selected?6:4,0,2*Math.PI);
      ctx.fillStyle=i===selected?"#fff":orange;ctx.fill();
      ctx.lineWidth=2;ctx.strokeStyle=ink;ctx.stroke();
      if(i===selected || i===0 || (shape==="line" && i===1)){
        ctx.lineWidth=3;ctx.strokeText(String(i+1),u+8,v-6);
        ctx.fillStyle="#fff";ctx.fillText(String(i+1),u+8,v-6);
      }
    }
    if(hover?.snap && snap.checked){
      const [u,v]=hover.snapScreen,[a,b]=project(hover.xy);
      ctx.strokeStyle="#57fff0";ctx.lineWidth=2;ctx.strokeRect(u-6,v-6,12,12);
      ctx.setLineDash([3,3]);ctx.beginPath();ctx.moveTo(u,v);ctx.lineTo(a,b);ctx.stroke();
    }
  }
  function draft(removeLimit=false,source=drawing){
    if(!alive())throw Error(uiText("專案已變更，請重新計算刀路。"));
    if(gesture)throw Error(uiText("請先放開滑鼠。"));
    const copy=structuredClone(item);
    copy.drawing=(copy.drawing??[]).filter(d=>d.kind!==kind);
    if(removeLimit){copy.regionLimit=null;return copy;}
    if(source.anchors?.some(a=>a.stale))throw Error("請拖曳失效的吸附點重新定位，或解除參照。");
    const points=sketchPolyline(source);
    for(const input of settings.querySelectorAll("input:enabled")){
      if(!input.reportValidity())throw Error(uiText("請檢查數值範圍"));
      if(input.dataset.param)copy.job.parameters[input.dataset.param]=input.valueAsNumber;
    }
    if(region){
      copy.regionLimit={source:"sketch",side:side.value,tool_reference:reference.value,
        clearance_mm:clearance.valueAsNumber,points_mm:points};
    }else{
      if(surface() && (!part.cad || !copy.ids.length))
        throw Error(uiText("請先選取要投影的曲面。"));
      if(surface())copy.geometry=true;
      copy.origin="setup";
      if(copy.job.method==="wrap_a")copy.job.parameters.wrap=points;
      else copy.job.parameters.path=points;
    }
    copy.drawing.push(structuredClone(source));
    return copy;
  }
  function fiveAxis(length){
    if(extra.length)throw Error("請先切換至單一路徑。");
    const curve=draft();
    const guides=sketchTrimGuides(cad,item.ids,setup,curve.job.parameters.path,length);
    independent("trim5",guides,"使用目前投影線建立獨立五軸草稿？目前尚未套用的草圖將不會另存。");
  }
  function independent(key,params,prompt){
    const opts=methodDraftSettings(part,key,{setup:item.setup});
    const next=newToolpathDraft(part,part.cad,null,key,{...opts,detached:true});
    next.origin="setup";
    Object.assign(next.job.parameters,params);
    if(!confirm(uiText(prompt)))return;
    if(part!==base && !replaceWorkpiece(part,"cad",undefined,false))return;
    controller?.abort();clearTimeout(previewTimer);
    partToolpathDrafts(part).push(next);
    revealToolpathDraft(part,next);
    note(uiText("已更新 {id} 的草稿，請確認刀具與參數後計算刀路。",{id:next.id}));
  }
  function batch(copy){
    const used=new Set([copy.id,...part.operations.map(o=>o.id),...partToolpathDrafts(part).map(d=>d.id)]);
    let n=part.operations.length+partToolpathDrafts(part).length+1;
    return extra.map(d=>{
      const next=draft(false,d);
      while(used.has("OP"+n))n++;
      next.uid=++toolpathSerial;next.id="OP"+n++;delete next.title;
      return next;
    });
  }
  async function previewPath(){
    if(picking)setPicking(false);
    const copy=draft(),others=batch(copy),rev=++version;
    const trial=structuredClone(part);
    const pending=new AbortController();
    controller=pending;
    const live=()=>alive() && version===rev && !pending.signal.aborted;
    preview.disabled=true;
    report("正在計算刀路…");
    try{
      const op=await applyToolpathEdit(trial,{...edit,kind:edit?.kind??"draft",item:copy},pending.signal);
      const ops=[op];
      for(const draft of others){
        if(!live())return;
        ops.push(await applyToolpathEdit(trial,{kind:"draft",item:draft},pending.signal));
      }
      if(!live())return;
      if(edit?.op && op.id!==edit.op.id){
        for(const o of trial.operations)if(o.stock_from===edit.op.id)o.stock_from=op.id;
      }
      if(new Set(trial.operations.map(o=>o.id)).size!==trial.operations.length)
        throw Error(uiText("刀路名稱已被使用。"));
      await refreshNativeMachineTravel(trial,true,pending.signal);
      if(!live())return;
      const plan=await nativeCall("plan",trial,undefined,pending.signal);
      if(!live())return;
      const paths=ops.flatMap(o=>{
        if(o.job.method!=="wrap_a")return operationPaths(trial,plan,o);
        const moves=toolpathTrace(plan,o.id).map(m=>({kind:m.kind,xyz:rotaryToolTipInSetup(trial,setup,m.q)}));
        return moves.length?[{points:moves.map(m=>setupToModel(setup,m.xyz)),categories:toolpathCategories(moves)}]:[];
      });
      if(!paths.length)throw Error(uiText("此刀路的座標無法疊加在模型上。"));
      const count=paths.reduce((n,p)=>n+p.categories.filter(k=>k==="cut" || k==="corner").length,0);
      shown=true;
      read.setPaths(paths);
      report(uiText("預覽完成 · {count} 段切削。套用後請在工序中計算刀路。",{count}));
    }catch(e){
      if(live())report(toolpathPlanMessage(e.message),true);
    }finally{
      if(live()){preview.disabled=false;controller=null;}
    }
  }
  function apply(removeLimit){
    const copy=draft(removeLimit),others=batch(copy);
    if(part!==base && !replaceWorkpiece(part,"cad",undefined,false))return;
    controller?.abort();clearTimeout(previewTimer);
    if(edit){
      partToolpathDrafts(part).push(...others);
      // Keep the editor identity, including the user's existing uncommitted settings.
      Object.assign(original,copy);
      toolpathEditVersions.set(original,(originVersion??0)+1);
      if(edit.op)toolpathDirty.add(edit.op);
      if(!region){
        methodVariants.delete(original);
        for(const key of ["path","allow","surface_step","depth","down","wrap","radius"])
          rawInputsFor(original).delete("field:"+copy.job.method+":"+key);
      }
      treeSelection=edit.op?{kind:"op",index:edit.index}:{kind:"draft",uid:original.uid};
      render();
    }else{
      partToolpathDrafts(part).push(copy,...others);
      revealToolpathDraft(part,copy);
    }
    note(uiText("已更新 {id} 的草稿，請確認刀具與參數後計算刀路。",{id:copy.id}));
  }
  layout.addEventListener("keydown",e=>{
    if(e.target.matches("input,textarea,select"))return;
    if((e.ctrlKey||e.metaKey) && ["z","y"].includes(e.key.toLowerCase())){
      const repeat=e.shiftKey||e.key.toLowerCase()==="y";
      restore(repeat?redo:undo,repeat?undo:redo);
    }else if(e.key==="Delete" || e.key==="Backspace")deleteNode();
    else if(e.key==="Escape" && gesture)cancel();
    else return;
    e.stopPropagation();e.preventDefault();
  });
  if(!region)pathFields();
  mount();
  bar.tabIndex=-1;bar.focus({preventScroll:true});
}

// A sketch is private until Apply. Do not silently exit the editor on a
// workflow click, or let project-level Undo consume its local edit history.
document.addEventListener("click",event=>{
  if(!event.target.closest("#workspace button, .project-head button, .pending-toolpaths button"))return;
  const layout=document.querySelector(".sketch-active[data-sketch-modified]");
  if(!layout)return;
  if(!confirm(uiText("草圖尚未套用。要放棄繪製並離開嗎？"))){
    event.stopImmediatePropagation();
    event.preventDefault();
  }
},true);
