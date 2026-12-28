// The design stays an immutable exchange reference. Only the confirmed STEP
// roundtrip can replace the workpiece, using the same rebind as a CAD revision.
const modelFeatureLabels={
  box:"長方體", cylinder:"圓柱", cone:"圓錐或截錐", sphere:"球體",
  extrude:"草圖拉伸", revolve:"草圖旋轉成形", loft:"雙截面放樣", sweep:"沿路徑掃掠", boolean:"外部實體布林",
  defeature:"封孔或移除特徵", move_face:"推拉平面", fillet:"邊線圓角", chamfer:"邊線倒角",
  shell:"移除面並抽殼", split:"以平面分割面", unify:"合併同域面與邊", heal:"修復幾何",
  plane:"草圖建立平面", extract:"擷取並縫合選面", extend:"延伸單一曲面", patch:"邊界補面並縫合",
  sew:"曲面縫合", thicken:"單面加厚成實體", offset:"整體偏移", original:"還原設計原件"
};
const modelCombinations={new:"新建實體",add:"聯集",subtract:"差集切除",intersect:"交集",edit:"修改製造模型",restore:"還原設計原件"};
function modelSketchLines(text,dimensions){
  const points=text.trim().split(/\n|;/).filter(line=>line.trim()).map(line=>{
    const values=line.trim().split(/[\s,，]+/).map(Number);
    if(values.length!==dimensions || values.some(n=>!Number.isFinite(n)||Math.abs(n)>10000))
      throw Error(uiText("每行請輸入 {n} 個有效座標。",{n:dimensions}));
    return values;
  });
  if(points.length>512||points.length<2)throw Error(uiText("每組輪廓或路徑需要 2 到 512 個點。"));
  return points;
}
function manufacturingModelButton(host,part){
  const bridge=document.querySelector('meta[name="axiscam-step"]');
  const button=projectButton(host,"製造模型",()=>{
    if(part!==partDraft || !bridge)return;
    if(hasToolpathEdits(part))throw Error(uiText("請先套用或放棄尚未完成的刀路修改。"));
    manufacturingModelDialog(part,bridge.content);
  });
  button.dataset.manufacturingModel="open";
  button.disabled=!bridge;
  if(!bridge)button.title=uiText("建立製造模型需要以 START_UI.cmd 或 open-jcam serve 開啟本機工作台。");
  const cad=cadModel??part.cad;
  if(cad)projectButton(host,"工程圖",()=>manufacturingDrawingDialog(cad,part));
}

function manufacturingModelDialog(project,key){
  const ticket=partTicket, revision=cadRevision;
  const model=cadModel??project.cad;
  const loose=!!model && !sameCadModel(model,project.cad);
  const source=model && canPrepareNativeFace(model) ? model:null;
  const standalone=loose || (!!model && !source);
  const part=standalone ? newMillPart(source?.source.replace(/\.[^.]+$/,"")||uiText("製造模型")):project;
  if(standalone){
    const library=standardLibrary(part.machine.model);
    part.tools=structuredClone(library.tools);part.tool_library_name=library.name;
    if(source)part.cad=source;
  }
  const meta=part.manufacturing_model;
  const modal=el("dialog",undefined,"manufacturing-dialog");
  const title=el("header"), titleText=el("h2","製造模型");
  modal.setAttribute("aria-label",uiText("製造模型"));
  const layout=el("div",undefined,"model-columns"), form=el("form"), left=el("div"), view=el("div",undefined,"model-preview");
  const summary=el("div",undefined,"model-summary"), history=el("details");
  const fields=el("section"), status=el("div",undefined,"model-status"), actions=el("footer");
  status.setAttribute("role","status");
  const original=meta?.original;
  let read, ids=[], preview=null, serial=0, active, inputs;
  const valid=()=>modal.open && project===partDraft && ticket===partTicket && revision===cadRevision;
  const tag=(parent,label,input)=>{
    const box=el("label",label);
    input.setAttribute("aria-label",uiText(label));box.append(input);parent.append(box);return input;
  };
  function menu(parent,label,options,value){
    const select=tag(parent,label,el("select"));
    choices(select,options,value);return select;
  }
  function number(parent,label,value,min=-10000,max=10000){
    const input=tag(parent,label,el("input"));
    Object.assign(input,{type:"number",min,max,required:true,step:"any",value});return input;
  }
  function grid(){
    const row=el("div",undefined,"model-grid");fields.append(row);return row;
  }
  const message=(label,bad=false)=>{
    status.textContent=label;status.classList.toggle("error",bad);
  };
  function action(parent,label,fn){
    return projectButton(parent,label,async()=>{try{await fn();}catch(e){message(e.message,true);}});
  }
  const close=()=>modal.close();
  title.append(titleText,uiVerbatim(el("span",source?.source??uiText("新建實體"))));
  action(title,"關閉",close);
  modal.addEventListener("close",()=>{active?.abort();modal.remove();},{once:true});
  modal.append(title,layout,actions);layout.append(left,form);left.append(view,summary,history);
  form.onsubmit=e=>e.preventDefault();
  if(standalone)form.append(el("p",source?"套用時將從目前顯示的模型建立新工件。":"目前模型沒有原始 STEP 或 IGES。套用時將建立新工件。"));
  const parametric=["box","cylinder","cone","sphere","extrude","revolve","loft","sweep","plane"];
  const visible=Object.fromEntries(Object.entries(modelFeatureLabels).filter(([op])=>
    op==="original" ? !!original : !!source||parametric.includes(op)));
  const operation=menu(form,"建模特徵",visible,source?"defeature":"box");
  operation.dataset.modelFeature="op";
  form.append(fields);
  const calculate=action(actions,"預覽製造模型",build);
  const apply=action(actions,standalone?"建立製造工件":"套用製造模型",commit);
  const save=action(actions,"匯出 STEP",()=>{
    const candidate=preview?.cad??source;
    if(!candidate?.exchange_base64 || candidate.kind!=="step_topology")return;
    downloadText("manufacturing.step",Uint8Array.from(atob(candidate.exchange_base64),x=>x.charCodeAt(0)),"model/step");
  });
  const drawing=action(actions,"工程圖",()=>manufacturingDrawingDialog(preview?.cad??source,part));
  actions.prepend(status);
  apply.classList.add("primary");
  const back=action(actions,"返回選取",()=>invalidate(true));
  const submitState=busy=>{
    form.inert=busy;calculate.disabled=busy;
    apply.disabled=busy || !preview;
    const candidate=preview?.cad??source;
    save.disabled=busy || !candidate?.exchange_base64 || candidate.kind!=="step_topology" || !!candidate.exchange_placement;
    drawing.disabled=busy || !candidate;
    back.hidden=!preview;back.disabled=busy;
  };
  history.append(el("summary",uiText("製造模型履歷 · {n} 筆",{n:meta?.history.length??0})));
  if(meta?.history.length){
    const entries=el("ol");
    for(const rev of meta.history){
      const row=el("li");
      row.append(el("span",uiText(modelFeatureLabels[rev.op]??rev.op)+" · "+uiText(modelCombinations[rev.mode])),
        uiVerbatim(el("code",rev.result.slice(0,10))));
      entries.append(row);
    }
    history.append(entries);
  }else history.hidden=true;
  document.body.append(modal);modal.showModal();
  function draw(){
    const camera=read?.();
    const cad=preview?.cad??source;
    view.replaceChildren();summary.replaceChildren();
    if(!cad){
      read=null;
      view.append(el("p","輸入尺寸後按「預覽製造模型」，可在這裡旋轉並檢查實體。"));
      return;
    }
    const kind=preview?"view":inputs.pick;
    read=cadPicker(view,cad,kind,preview?[]:ids,chosen=>{
      if(preview)return;
      ids=chosen;
      selectionCount();
    },camera);
    const dims=modelBounds(cad), span=dims.hi.map((n,i)=>Number((n-dims.lo[i]).toFixed(4)));
    summary.append(el("strong",preview?"預覽結果":"目前模型"),
      uiVerbatim(el("span",span.join(" × ")+" mm")));
    if(preview?.report)summary.append(uiVerbatim(el("span",Number(preview.report.volume_mm3.toFixed(4))+" mm³")));
    selectionCount();
  }
  function selectionCount(){
    if(!inputs.picks)return;
    inputs.picks.textContent=uiText("已選 {n} 個幾何項目",{n:ids.length});
  }
  function invalidate(redraw=false){
    const changed=!!preview;
    serial++;active?.abort();active=null;
    preview=null;message("");submitState(false);
    if(changed||redraw)draw();
  }
  function configure(){
    fields.replaceChildren();ids=[];
    const op=operation.value;
    const feature=parametric.includes(op) || op==="boolean";
    const edge=["fillet","chamfer","patch"].includes(op);
    const face=["defeature","move_face","thicken","shell","split","extend","extract"].includes(op);
    const profile=["extrude","revolve","loft","sweep","plane"].includes(op);
    inputs={pick:edge?"edges":face?"faces":"view"};
    if(feature && source && op!=="plane"){
      const allowed={...modelCombinations};delete allowed.edit;delete allowed.restore;
      if(op==="boolean")delete allowed.new;
      inputs.mode=menu(fields,"實體運算",allowed,"subtract");
    }
    if(op==="boolean"){
      const file=tag(fields,"布林工具實體",el("input"));
      file.type="file";file.accept=".step,.stp,.igs,.iges";file.required=true;
      inputs.tool=file;
      fields.append(el("p","工具檔使用模型座標，保留檔案內的原始定位。"));
    }
    if((feature && op!=="boolean") || op==="split"){
      const options={xy:"模型 XY",xz:"模型 XZ",yz:"模型 YZ"};
      for(const s of part.setups)options["setup:"+s.id]="G"+s.wcs+" · "+s.id;
      inputs.plane=menu(fields,"工作平面",options,"xy");
      const row=grid();
      inputs.origin=["原點 X mm","原點 Y mm","原點 Z mm"].map((label,i)=>number(row,label,op==="box"&&i===2&&!source?-10:0));
    }
    if(op==="box"){
      const row=grid();
      inputs.size=[number(row,"長度 X mm",40,.001),number(row,"寬度 Y mm",25,.001),number(row,"高度 Z mm",10,.001)];
    }else if(["sphere","cylinder","cone"].includes(op)){
      const row=grid();
      inputs.size=[number(row,"底半徑 mm",5,op==="cone"?0:.001),
        op==="cone"?number(row,"頂半徑 mm",2,0):null,op==="sphere"?null:number(row,"高度 Z mm",10,.001)];
    }
    if(profile){
      const profiles=[];
      for(const item of part.operations){
        for(const drawing of item.drawing??[]){
          if(!drawing.closed&&!["rectangle","circle"].includes(drawing.shape))continue;
          const setup=part.setups.find(s=>s.id===item.setup);
          if(setup)profiles.push({id:item.id,kind:drawing.kind,setup,points:sketchGeometry(drawing.shape,drawing.nodes,true).points});
        }
      }
      if(profiles.length){
        const options={free:"自行輸入輪廓"};
        profiles.forEach((p,i)=>options["p"+i]=p.id+" · "+uiText(p.kind==="region"?"加工範圍":"加工路徑"));
        const pick=menu(fields,"載入封閉草圖",options,"free");
        pick.onchange=()=>{
          if(pick.value==="free")return;
          const profile=profiles[+pick.value.slice(1)];
          inputs.profile.value=profile.points.map(p=>p.join(", ")).join("\n");
          inputs.plane.value="setup:"+profile.setup.id;
          inputs.origin.forEach(input=>input.value=0);
        };
      }
      inputs.profile=tag(fields,"封閉輪廓 XY，每行一點",el("textarea"));
      inputs.profile.rows=4;inputs.profile.required=true;
      inputs.profile.value=op==="revolve"?"4,0\n10,0\n10,12\n4,12":"0,0\n20,0\n20,12\n0,12";
      if(op==="loft"||op==="sweep"){
        inputs.second=tag(fields,op==="loft"?"第二截面 XYZ，每行一點":"掃掠路徑 XYZ，每行一點",el("textarea"));
        inputs.second.rows=4;inputs.second.required=true;
        inputs.second.value=op==="loft"?"3,3,12\n17,3,12\n17,9,12\n3,9,12":"0,0,0\n0,0,20\n4,0,36";
      }
    }
    const amounts={
      fillet:["圓角半徑 mm",1,.001],chamfer:["倒角距離 mm",1,.001],move_face:["推拉距離 mm",1],
      shell:["壁厚 mm，負值向內",-1],offset:["偏移距離 mm",1],thicken:["單面厚度 mm",1],
      extrude:["拉伸高度 mm",5],revolve:["繞局部 Y 軸旋轉 °",360,-360,360],extend:["延伸距離 mm",1,.001]
    };
    if(amounts[op])inputs.amount=number(fields,...amounts[op]);
    const tips={
      defeature:"選取完整孔壁、口袋側壁與底面，或整組圓角面。核心會延伸鄰面以補實。",
      move_face:"選取一個平面。正值沿外法線增加材料，負值切除。",
      split:"工作平面將切分選取的面。留空會切分所有相交面。",
      shell:"點選抽殼時要移除的面。", patch:"選取開口的一圈邊線，補面後嘗試縫合。",
      thicken:"只取一個面，產生獨立的加厚實體。",
      extend:"擷取單面參數範圍並往四邊延伸，產生獨立曲面，不保留孔洞。",
      extract:"只保留選取的面，產生獨立曲面。",
      plane:"由封閉草圖產生獨立平面。",
      original:"從專案保留的首次設計檔重新載入並比對加工參照。",
      revolve:"輪廓須位於局部 Y 軸的同一側。",sweep:"掃掠路徑須從局部原點 0,0,0 開始。"
    };
    if(tips[op])fields.append(el("p",tips[op]));
    if(face||edge){
      inputs.picks=el("output");fields.append(inputs.picks);
      if(op==="defeature")action(fields,"加入盲孔底面",()=>{
        const borders=new Set(source.faces.filter(f=>ids.includes(f.id)&&f.surface==="Part::GeomCylinder").flatMap(f=>f.edges));
        const floors=source.faces.filter(f=>f.surface==="Part::GeomPlane" && f.edges.length===1 && borders.has(f.edges[0]));
        ids=Array.from(new Set([...ids,...floors.map(f=>f.id)]));
        invalidate(true);
      });
      action(fields,"清除選面與選邊",()=>{ids=[];invalidate(true);});
    }
    invalidate(true);
  }
  function parameters(){
    const op=operation.value;
    if(op==="original")return {op,cad:original,deflection_mm:original.deflection_mm};
    const mode=inputs.mode?.value??(parametric.includes(op)?"new":"edit");
    const req={op,mode,deflection_mm:source?.deflection_mm??.05};
    if(mode!=="new")req.cad=cadEntityPayload(source);
    if(inputs.origin){
      const point=inputs.origin.map(n=>n.valueAsNumber);
      const preset=inputs.plane.value;
      const setup=part.setups.find(s=>"setup:"+s.id===preset);
      req.axes=setup?.model_axes??({
        xy:[[1,0,0],[0,1,0],[0,0,1]],xz:[[1,0,0],[0,0,1],[0,-1,0]],yz:[[0,1,0],[0,0,1],[1,0,0]]
      })[preset];
      req.origin_mm=setup?setupToModel(setup,point):point;
    }
    if(inputs.size)req.size_mm=inputs.size.map(n=>n?.valueAsNumber??0);
    if(inputs.amount)req.amount=inputs.amount.valueAsNumber;
    if(inputs.picks)req.selection=ids.slice();
    if(inputs.profile)req.profile_mm=modelSketchLines(inputs.profile.value,2);
    if(inputs.second)req.second_mm=modelSketchLines(inputs.second.value,3);
    return req;
  }
  async function build(){
    if(!form.reportValidity())return;
    invalidate();
    const request=parameters(), version=serial;
    const current=()=>valid()&&version===serial;
    active=new AbortController();submitState(true);
    message(uiText("正在建立實體並回讀 STEP…"));
    try{
      if(inputs.tool){
        const tool=await readWorkbenchCad(inputs.tool.files[0]);
        if(!current())return;
        request.tool=cadEntityPayload(tool);
      }
      const response=await streamFetch("/manufacturing-model",{method:"POST",signal:active.signal,
        headers:{"X-AxisCAM-Key":key,"Content-Type":"application/json"},body:JSON.stringify(request)},"建立製造模型");
      const data=await response.json();
      if(!current())return;
      if(!response.ok)throw Error(data.error||uiText("建立製造模型失敗。"));
      let cad=data.cad;
      if(request.op==="original"){
        cad.source=original.source;
        if(original.exchange_placement)cad=placedCad(cad,original.exchange_placement);
      }
      if(!CAM_VALIDATE_CAD(cad))throw Error(uiText("製造模型超出工件專案規格。"));
      preview={cad,op:request.op,mode:request.mode??"restore",report:data.report};
      draw();
      message(uiText("預覽完成。請檢查尺寸、位置與加工面，再套用。"));
    }catch(e){
      if(current()){preview=null;message(e.message,true);}
    }finally{if(current())submitState(false);}
  }
  async function commit(){
    if(!preview || !valid())return;
    const result=preview,version=serial;
    submitState(true);
    try{
      const update=await rebindCadRevision(part,result.cad);
      if(!valid() || version!==serial)return;
      if(standalone){
        const {lo,hi}=modelBounds(result.cad);
        update.part.setups[0].model_origin_mm=[lo[0],lo[1],hi[2]];
      }
      const data=structuredClone(meta??{history:[]});
      if(!data.original && source)data.original={...cadEntityPayload(source),source:source.source,deflection_mm:source.deflection_mm};
      const entry={op:result.op,mode:result.mode,result:result.cad.sha256};
      if(result.report)entry.volume_mm3=result.report.volume_mm3;
      if(source)entry.source=source.sha256;
      data.history.push(entry);
      update.part.manufacturing_model=data;
      checkWorkpieceFile(update.part);
      if(standalone){
        if(!replaceWorkpiece(update.part,"cad",undefined,false))return;
      }else openPart(update.part,partSelected,"cad");
      close();note(cadRebindSummary(update));
    }finally{if(valid())submitState(false);}
  }
  operation.onchange=configure;
  fields.oninput=()=>invalidate();
  fields.onchange=()=>invalidate();
  configure();
}

// Reference drawings use the same placed CAD tessellation as the viewport.
// The depth buffer only classifies the strokes. The sheet itself is vector SVG.
function modelProjection(cad,triangles,project,span){
  const pixels=560/Math.max(...span,1e-6);
  const depth=new Float64Array(562*562).fill(-Infinity);
  const silhouettes=new Map();
  function add(a,b){
    const p=a.join(","),q=b.join(","),k=p<q?p+"|"+q:q+"|"+p;
    if(silhouettes.has(k))silhouettes.delete(k);
    else silhouettes.set(k,[a,b]);
  }
  const at=v=>Math.min(561,Math.max(0,Math.round(v*pixels)));
  for(const triangle of triangles){
    const [a,b,c]=triangle.map(project);
    const ux=b[0]-a[0],uy=b[1]-a[1],vx=c[0]-a[0],vy=c[1]-a[1],det=ux*vy-uy*vx;
    if(Math.abs(det)<1e-12)continue;
    if(det>0){add(a,b);add(b,c);add(c,a);}
    const x0=at(Math.min(a[0],b[0],c[0])),x1=at(Math.max(a[0],b[0],c[0]));
    const y0=at(Math.min(a[1],b[1],c[1])),y1=at(Math.max(a[1],b[1],c[1]));
    for(let y=y0;y<=y1;y++)for(let x=x0;x<=x1;x++){
      const dx=x/pixels-a[0],dy=y/pixels-a[1],s=(dx*vy-dy*vx)/det,t=(dy*ux-dx*uy)/det;
      if(s<0||t<0||s+t>1)continue;
      const index=y*562+x;
      depth[index]=Math.max(depth[index],a[2]+s*(b[2]-a[2])+t*(c[2]-a[2]));
    }
  }
  const shown=[],hidden=[];
  let budget=1500000;
  function segment(a,b){
    const length=Math.hypot(a[0]-b[0],a[1]-b[1]);
    if(length<1e-7)return;
    const count=Math.ceil(length*pixels/2);
    budget-=count;
    if(budget<0)throw Error(uiText("模型過於複雜，請改用較粗的顯示網格或選取單一實體。"));
    const point=t=>a.map((v,i)=>v+t*(b[i]-v));
    let previous,from=a;
    for(let i=0;i<count;i++){
      const p=point((i+.5)/count);
      const list=depth[at(p[1])*562+at(p[0])]>p[2]+1.5/pixels?hidden:shown;
      if(previous && previous!==list){
        const q=point(i/count);previous.push([from,q]);from=q;
      }
      previous=list;
    }
    previous.push([from,b]);
  }
  for(const [a,b] of silhouettes.values())segment(a,b);
  for(const edge of cad.edges){
    const pts=edge.points_mm;
    for(let i=1;i<pts.length;i++)segment(project(pts[i-1]),project(pts[i]));
  }
  return {shown,hidden};
}

// Intersect a horizontal plane with triangle interiors. Hatch only closed,
// unambiguous cycles. Open surfaces still contribute their section outlines.
function modelSection(triangles,z){
  const lines=[],adj=new Map(),key=p=>p.slice(0,2).map(v=>Math.round(v*1e6)).join(",");
  function connect(a,b,id){
    const k=key(a);
    if(!adj.has(k))adj.set(k,[]);
    adj.get(k).push({id,next:b});
  }
  for(const tri of triangles){
    const pts=[];
    for(let i=0;i<3;i++){
      const a=tri[i],b=tri[(i+1)%3];
      if((a[2]>z)===(b[2]>z))continue;
      const t=(z-a[2])/(b[2]-a[2]);
      pts.push([a[0]+t*(b[0]-a[0]),a[1]+t*(b[1]-a[1])]);
    }
    if(pts.length!==2||key(pts[0])===key(pts[1]))continue;
    const id=lines.length;lines.push(pts);
    connect(pts[0],pts[1],id);connect(pts[1],pts[0],id);
  }
  const loops=[],visited=new Set();
  for(const [id,[start,b]] of lines.entries()){
    if(visited.has(id))continue;
    const points=[start,b];visited.add(id);
    while(key(points.at(-1))!==key(start)){
      const edges=adj.get(key(points.at(-1)));
      const candidate=edges.length===2&&edges.find(item=>!visited.has(item.id));
      if(!candidate)break;
      visited.add(candidate.id);points.push(candidate.next);
    }
    if(points.length>=4&&key(points.at(-1))===key(start))loops.push(points);
  }
  return {lines,loops};
}

function manufacturingDrawingSvg(cad,{name,number,revision,note,section,hidden=true}){
  const {lo,hi}=modelBounds(cad),sizes=hi.map((n,i)=>n-lo[i]);
  const [dx,dy,dz]=sizes;
  const maxScale=Math.min(196/Math.max(.01,dx),103/Math.max(.01,dy),87/Math.max(.01,dz));
  const scale=[100,50,20,10,5,2,1,.5,.25,.2,.1,.05,.02,.01,.005,.002,.001].find(n=>n<=maxScale)??maxScale;
  const triangles=cad.faces.flatMap(f=>f.triangles_mm);
  if(triangles.length>120000 || cad.edges.reduce((n,e)=>n+e.points_mm.length,0)>100000)
    throw Error(uiText("模型過於複雜，請改用較粗的顯示網格或選取單一實體。"));
  const esc=value=>String(value).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&apos;"})[c]);
  const fmt=n=>String(Number(n.toFixed(3)));
  const pt=p=>fmt(p[0])+" "+fmt(p[1]);
  const out=['<svg xmlns="http://www.w3.org/2000/svg" width="420mm" height="297mm" viewBox="0 0 420 297">',
    '<defs><pattern id="hatch" width="2.5" height="2.5" patternUnits="userSpaceOnUse"><path d="M0 2.5L2.5 0" stroke="#647888" stroke-width=".18"/></pattern>',
    '<marker id="arrow" orient="auto-start-reverse" refX="4" refY="1" markerWidth="4" markerHeight="2" markerUnits="userSpaceOnUse"><path d="M0 0L4 1L0 2Z" fill="#174f65"/></marker></defs>',
    '<rect width="420" height="297" fill="white"/>',
    '<g fill="none" stroke="#162835" stroke-width=".32" stroke-linejoin="round">',
    '<rect x="8" y="8" width="404" height="281"/>'];
  const path=(d,attrs="")=>{if(d)out.push('<path d="'+d+'" '+attrs+'/>');};
  const label=(x,y,txt,size=3.1,align="middle",attrs="")=>out.push(
    '<text x="'+fmt(x)+'" y="'+fmt(y)+'" font-family="Arial, Noto Sans TC, sans-serif" font-size="'+size+'" text-anchor="'+align+'" fill="#162835" stroke="none" '+attrs+'>'+esc(txt)+'</text>');
  const stroke=(a,b)=>"M"+pt(a)+"L"+pt(b);
  const fine='stroke="#174f65" stroke-width=".17"';
  const dim=fine+' marker-start="url(#arrow)" marker-end="url(#arrow)"';
  function view(title,u,v,w,sign,cx,cy,dimensionX,dimensionY){
    const x0=cx-scale*sizes[u]/2,x1=cx+scale*sizes[u]/2,y0=cy-scale*sizes[v]/2,y1=cy+scale*sizes[v]/2;
    const proj=p=>[p[u]-lo[u],p[v]-lo[v],p[w]*sign];
    const sheet=p=>[x0+p[0]*scale,y1-p[1]*scale];
    const vectors=modelProjection(cad,triangles,proj,sizes);
    const strokes=lines=>lines.map(([a,b])=>stroke(sheet(a),sheet(b))).join("");
    if(hidden)path(strokes(vectors.hidden),'stroke="#808d94" stroke-width=".18" stroke-dasharray="2 1"');
    path(strokes(vectors.shown));
    label(cx,cy-54,title,3.5);
    const seen=new Set();
    for(const e of cad.edges)if(e.circle && Math.abs(e.circle.axis[w])>.999999){
      const [x,y]=sheet(proj(e.circle.center_mm)),r=e.circle.radius_mm*scale;
      const key=pt([x,y])+" "+fmt(r);
      if(seen.has(key))continue;
      seen.add(key);
      path(stroke([x-r-2,y],[x+r+2,y])+stroke([x,y-r-2],[x,y+r+2]),fine+' stroke-dasharray="3 1 .5 1"');
    }
    if(dimensionX && x1-x0>1){
      path(stroke([x0,y1+1],[x0,y1+10])+stroke([x1,y1+1],[x1,y1+10]),fine);
      path(stroke([x0,y1+8],[x1,y1+8]),dim);
      label(cx,y1+6.5,fmt(sizes[u]));
    }
    if(dimensionY && y1-y0>1){
      path(stroke([x0-1,y0],[x0-10,y0])+stroke([x0-1,y1],[x0-10,y1]),fine);
      path(stroke([x0-8,y0],[x0-8,y1]),dim);
      label(x0-9.5,cy,fmt(sizes[v]),3.1,"middle",'transform="rotate(-90 '+pt([x0-9.5,cy])+')"');
    }
    if(w===1 && section>lo[2]&&section<hi[2]){
      const y=y1-(section-lo[2])*scale;
      path(stroke([x0-4,y],[x1+4,y]),fine+' stroke-dasharray="5 1 1 1"');
      label(x0-4,y-2,"A");label(x1+4,y-2,"A");
    }
  }
  view(uiText("俯視圖"),0,1,2,1,137,70,false,true);
  view(uiText("前視圖"),0,2,1,-1,137,193,true,true);
  view(uiText("右視圖"),1,2,0,1,332,193,false,false);
  if(section>lo[2]&&section<hi[2]){
    label(332,16,"A–A  ·  Z = "+fmt(section)+" mm",3.5);
    const sectionScale=Math.min(scale,121/Math.max(.01,dx),103/Math.max(.01,dy));
    const xy=p=>[332+(p[0]-(lo[0]+hi[0])/2)*sectionScale,70-(p[1]-(lo[1]+hi[1])/2)*sectionScale];
    const {lines,loops}=modelSection(triangles,section);
    path(loops.map(points=>"M"+points.map(p=>pt(xy(p))).join("L")+"Z").join(""),'stroke="none" fill="url(#hatch)" fill-rule="evenodd"');
    path(lines.map(([a,b])=>stroke(xy(a),xy(b))).join(""));
    if(sectionScale!==scale)label(332,128,uiText("剖面比例")+" "+fmt(sectionScale)+" : 1");
    if(!lines.length)label(332,70,uiText("剖面無交線"));
  }
  path("M8 254H412M8 271H412M203 254V289M309 254V289M357 254V289");
  const clip=(txt,n)=>Array.from(String(txt??"")).slice(0,n).join("");
  label(13,264,clip(name,38),4.2,"start");
  label(13,281,clip(note,55),3.2,"start");
  label(208,264,uiText("圖號")+"  "+clip(number,22),3.3,"start");
  label(208,281,"SHA-256   "+String(cad.sha256??"").slice(0,16),3.2,"start");
  label(333,264,uiText("版次")+"  "+clip(revision,7));
  label(333,281,uiText("第三角法"));
  label(384,264,(scale>=1?fmt(scale)+" : 1":"1 : "+fmt(1/scale))+"  ·  mm");
  label(384,281,"A3  ·  Open-JCAM");
  label(13,251,uiText("投影及剖面依顯示網格產生，尺寸僅供參考。"),2.8,"start");
  return out.join("")+"</g></svg>";
}

function manufacturingDrawingDialog(cad,part){
  const dialog=el("dialog",undefined,"model-drawing");
  const controls=el("div",undefined,"row"),sheet=el("img"),footer=el("footer"),status=el("span");
  const bounds=modelBounds(cad);
  dialog.setAttribute("aria-label",uiText("工程圖"));
  sheet.alt=uiText("三視圖與水平剖面");
  const field=(label,value,type="text")=>{
    const root=el("label",label),input=el("input");
    input.type=type;input.value=value;input.maxLength=64;root.append(input);controls.append(root);return input;
  };
  const name=field("品名",cad.source||part.name),number=field("圖號",""),revision=field("版次",String(part.manufacturing_model?.history.length??0));
  const note=field("圖面備註","");
  const z=field("水平剖面 Z mm",Number(((bounds.lo[2]+bounds.hi[2])/2).toFixed(5)),"number");
  z.step="any";z.min=bounds.lo[2];z.max=bounds.hi[2];
  const hidden=field("顯示隱藏線","","checkbox");hidden.checked=true;
  let svg="",url=null;
  const clear=()=>{
    if(url)URL.revokeObjectURL(url);
    url=null;svg="";sheet.removeAttribute("src");
  };
  function update(){
    clear();save.disabled=true;print.disabled=true;
    try{
      if(!z.reportValidity())return;
      svg=manufacturingDrawingSvg(cad,{name:name.value,number:number.value,revision:revision.value,
        note:note.value,section:z.valueAsNumber,hidden:hidden.checked});
      url=URL.createObjectURL(new Blob([svg],{type:"image/svg+xml"}));
      sheet.src=url;
      status.textContent=uiText("投影及剖面依顯示網格產生，尺寸僅供參考。");
    }catch(e){status.textContent=e.message;}
  }
  footer.append(status);
  projectButton(footer,"更新圖面",update);
  const save=projectButton(footer,"下載 SVG",()=>downloadText("drawing.svg",svg,"image/svg+xml"));
  const print=projectButton(footer,"列印或儲存 PDF",()=>window.print());
  projectButton(footer,"關閉",()=>dialog.close());
  dialog.append(controls,sheet,footer);
  sheet.onload=()=>{if(url&&sheet.src===url)save.disabled=print.disabled=false;};
  sheet.onerror=()=>{if(url)status.textContent=uiText("無法顯示圖面。");};
  controls.oninput=()=>{save.disabled=print.disabled=true;status.textContent=uiText("欄位已更新，請按「更新圖面」。");};
  dialog.addEventListener("close",()=>{clear();dialog.remove();},{once:true});
  document.body.append(dialog);dialog.showModal();update();
}
