// Project collision bodies into the same moving machine frames as the part audit.
function machinePreview(canvas,part,trace) {
  const machine=part.machine,tools=new Map(part.tools.map(t=>[t.id,t]));
  const radians=d=>d*Math.PI/180,uv=p=>[(p[0]-p[1])*.866,p[2]-(p[0]+p[1])*.5];
  function place(p,frame,q){
    const pivot=machine.pivot_mm,table=['table_ac','table_a','chuck_c'].includes(frame);
    let [x,y,z]=p;
    if(table){
      const c=radians(frame==='table_a'?0:q[4]),a=radians(frame==='chuck_c'?0:q[3]);
      const dx=x-pivot[0],dy=y-pivot[1],dz=z-pivot[2],u=dx*Math.cos(c)-dy*Math.sin(c),v=dx*Math.sin(c)+dy*Math.cos(c);
      x=pivot[0]+u;y=pivot[1]+v*Math.cos(a)-dz*Math.sin(a);z=pivot[2]+v*Math.sin(a)+dz*Math.cos(a);
    }
    if(machine.layout==='c_frame_table_xy'){
      if(['x_slide','xy_slide','table','table_a','table_ac'].includes(frame))x-=q[0];
      if(['xy_slide','table','table_a','table_ac'].includes(frame))y-=q[1];
      if(frame==='spindle')z+=q[2];
    }else{
      if(['spindle','x_slide','xy_slide'].includes(frame))x+=q[0];
      if(['spindle','xy_slide'].includes(frame))y+=q[1];
      if(frame==='spindle')z+=q[2];
    }
    return [x,y,z];
  }
  function shape(b){return b.convex_vertices_mm||Array.from({length:8},(_,i)=>[0,1,2].map(k=>(i&(1<<k)?b.max_mm:b.min_mm)[k]));}
  const fixtures=machine.bodies.map(b=>({id:b.id,frame:b.frame,points:shape(b)}));
  function objects(m){
    const tool=tools.get(m.tool),radial=tool.role==='live_radial'||tool.role==='turn';
    const box=(id,lo,hi,r)=>({id,frame:'spindle',points:shape({min_mm:radial?[lo,-r,-r]:[-r,-r,lo],max_mm:radial?[hi,r,r]:[r,r,hi]})});
    const base=tool.stickout_mm,r=tool.holder_diameter_mm/2,c=tool.holder_chamfer_mm??0;
    const holders=[];
    const front=(tool.holder_front_step?.diameter_mm??tool.holder_diameter_mm)/2;
    const shoulder=base+(tool.holder_front_step?.length_mm??tool.holder_length_mm);
    function section(start,end,lower,upper,depth){
      const b=box('holder',start,end,upper);
      if(tool.holder_front_step||depth>0){
        b.points=[[start,lower],[start+depth,upper],[end,upper]].flatMap(([z,radius])=>
          Array.from({length:24},(_,i)=>{const t=i*Math.PI/12,x=radius*Math.cos(t),y=radius*Math.sin(t);return radial?[z,x,y]:[x,y,z];}));
      }
      holders.push(b);
    }
    section(base,shoulder,front-c*Math.tan((tool.holder_chamfer_angle_deg??45)*Math.PI/180),front,c);
    if(tool.holder_front_step)section(shoulder,base+tool.holder_length_mm,r,r,0);
    if(tool.role==="t_slot")return [...fixtures,...holders,
      box('tool',0,tool.head_thickness_mm,tool.diameter_mm/2),
      box('neck',tool.head_thickness_mm,base,tool.neck_diameter_mm/2)];
    if(tool.role==="v" || tool.role==="bull"){
      const points=cutterProfile(tool).flatMap(([z,radius])=>Array.from({length:32},(_,i)=>{
        const a=i*Math.PI/16;return [radius*Math.cos(a),radius*Math.sin(a),z];
      }));
      return [...fixtures,...holders,{id:"tool",frame:"spindle",points}];
    }
    return [...fixtures,...holders,box('tool',0,base,tool.diameter_mm/2)];
  }
  function project(m){
    const result=[];
    for(const row of m.peer?[m,m.peer]:[m]){
      for(const body of objects(row)){
        if(row!==m && body.frame!=="spindle")continue;
        const points=body.points.map(p=>{
          const q=place(p,body.frame,row.q);
          return uv(row.front && body.frame!=="fixed"?place(q,"chuck_c",[0,0,0,0,180]):q);
        });
        result.push({...body,points});
      }
    }
    return result;
  }
  function outline(points){
    const sorted=points.slice().sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
    const half=pts=>{const h=[];for(const p of pts){while(h.length>1){const b=h[h.length-1],a=h[h.length-2];if((b[0]-a[0])*(p[1]-a[1])>(b[1]-a[1])*(p[0]-a[0]))break;h.pop();}h.push(p);}return h;};
    return half(sorted).slice(0,-1).concat(half(sorted.reverse()).slice(0,-1));
  }
  let xmin=Infinity,ymin=Infinity,xmax=-Infinity,ymax=-Infinity;
  const stride=Math.max(1,Math.ceil(trace.length/60));
  for(let i=0;i<trace.length;i+=stride){const m=trace[i];for(const b of project(m))for(const [x,y] of b.points){
    xmin=Math.min(xmin,x);xmax=Math.max(xmax,x);ymin=Math.min(ymin,y);ymax=Math.max(ymax,y);
  }}
  const scale=Math.min(650/Math.max(1,xmax-xmin),195/Math.max(1,ymax-ymin));
  return function paint(m,hits){
    uiRedraw.set(canvas,()=>paint(m,hits));
    const g=canvas.getContext('2d');g.clearRect(0,0,canvas.width,canvas.height);
    for(const b of project(m)){
      const pts=outline(b.points.map(([x,y])=>{return [420+(x-(xmax+xmin)/2)*scale,125-(y-(ymax+ymin)/2)*scale];}));
      if(!pts.length)continue;
      const color=hits.has(b.id)?'#ff7567':b.id==='holder'?'#a8afcb':b.id==='tool'?'#ecc783':'#73c4a4';
      g.fillStyle=color+'55';g.strokeStyle=color;g.beginPath();g.moveTo(...pts[0]);for(const p of pts.slice(1))g.lineTo(...p);g.closePath();g.fill();g.stroke();
      const text=b.id==='holder'?uiText('刀柄'):b.id==='tool'?uiText('刀具'):b.id;
      g.fillStyle=color;g.font='13px sans-serif';g.fillText(text,pts[0][0]+4,pts[0][1]-3);
    }
  };
}

let partDraft=structuredClone(CAM_PART),partSelected=0,partTicket=0;
function newMillPart(name) {
  const limits = CAM_MATERIALS.machine_presets.standard;
  const part = {
    kind: 'part', version: 1, name, material_id: '6061-T6',
    speed_level: config.options.speed_level ?? 'normal',
    machine: {
      ...structuredClone(CAM_PART.machine),
      max_spindle_rpm: limits.max_spindle_rpm,
      max_cutting_feed_mm_min: limits.max_cutting_feed_mm_min,
      bodies: [], collision_pairs: [], macros: [],
    },
    setups: [structuredClone(CAM_PART.setups[0])], tools: [], operations: [],
  };
  const profile=preferredMill();
  if(profile) assignMachine(part,profile);
  return part;
}
function defaultBoxStock() {
  return {min_mm: [-10, -15, -10], max_mm: [50, 15, 0], pitch_mm: 0.25};
}
function newStockPart() {
  const part = newMillPart('虛擬毛坯零件');
  part.inspection_stock = defaultBoxStock();
  const job = newMethod('slot');
  job.post=projectPost(part);
  job.parameters.channel = job.parameters.dia;
  const tool = availableTool(part, job);
  part.operations.push({id: 'OP1', tool: tool.id, setup: part.setups[0].id, job});
  replaceWorkpiece(part,"operations");
}
// Without a stage, a form applied on the setup or tool stage reopens that stage.
function openPart(project,index=0,stage=page===11&&(projectStage==="setup"||projectStage==="tools")?projectStage:"operations",select=null,model=project.cad){
  sceneMode=false;sceneSelection=null;projectStage=stage;
  if(select!==false)carryToolpathDrafts(partDraft,project);if(select)treeSelection=select;else if(stage!=="cad")treeSelection=null;
  partDraft=project;cadModel=model ?? null;if(cadModel)cadDeflection=cadModel.deflection_mm;cadRevision++;partSelected=Math.max(0,Math.min(index,project.operations.length-1));partTicket++;page=stage==="cad"?12:11;render();
}
async function appendMethodToPart(job,state,active,manualCutting=false){
  const ticket=partTicket,draft=structuredClone(partDraft),partPage=page;
  job=structuredClone(job);job.post=projectPost(draft);
  let n=draft.operations.length+1;while(draft.operations.some(o=>o.id==='OP'+n))n++;
  const operation={id:'OP'+n,setup:draft.setups[0].id,job};
  assignToolChoice(draft,operation,state);
  if(manualCutting)operation.manual_cutting=true;
  useInitialMillStock(draft);
  draft.operations.push(operation);
  await nativeCall("plan",draft);
  if(active() && ticket===partTicket && partPage===page)openPart(draft,draft.operations.length-1);
}
// Setup and tool stages: the project's machine, stock, setups and tools as forms beside the tree.
function projectSettings(host,part,kind){
  const msg=el("p");msg.setAttribute("role","status");
  function button(parent,label,fn,primary=false){
    const b=el("button",label,primary?"primary":undefined);parent.append(b);
    b.onclick=async()=>{try{await fn()}catch(e){if(b.isConnected){msg.textContent=e.message;note(e.message,true);}}};return b;
  }
  const pending=()=>{partTicket++;msg.textContent="表單有未套用的修改，請儲存或取消編輯。";};
  const next=el("div",undefined,"stage-next-row");
  if(kind==="setup"){
    host.append(el("h2","機台、毛坯與裝夾"),el("p","先確認機台與後處理，再設定毛坯與各裝夾的工件座標。","editor-hint"));
    const nameLabel=el("label","零件名稱"),title=el("input");title.value=part.name;nameLabel.append(title);host.append(nameLabel);
    title.oninput=()=>{part.name=title.value;const head=document.querySelector(".project-head h2");if(head)head.textContent=part.name;partTicket++;};
    const names={xyz:'XYZ 三軸銑床',xyza:'XYZ + A 四軸銑床',xyzac:'XYZ + A/C 雙轉台銑床',xz:'XZ 二軸車床',xzc:'XZC 三軸車銑複合機',xyzc:'XYZC 車銑複合機'};
    const machineBox=el("details");machineBox.open=true;machineBox.append(el("summary","零件機台與後處理"),settingGuide("machine"));host.append(machineBox);
    machineBox.append(uiVerbatim(el("p",(part.machine_profile_name?part.machine_profile_name+" · ":"")+uiText(names[part.machine.model]))));
    button(machineBox,"管理機台設定檔",()=>gotoPage(13));
    const postLabel=el("label","整件後處理");machineBox.append(postLabel);
    if(isLathe(part.machine.model)){
      const post=el("select");postLabel.append(post);choices(post,lathePosts(),projectPost(part));
      post.onchange=()=>{
        if(!applyPendingStock()){post.value=projectPost(part);return;}
        part.project_post=post.value;for(const o of part.operations)o.job.post=post.value;openPart(part,partSelected,"setup");
      };
    }else{
      postLabel.append(millPostSelector(part,"整件後處理",()=>openPart(part,partSelected,"setup")));
      millPostHint(machineBox,part);
    }
    projectSpindleButton(machineBox,part,"setup");
    timingSettings(machineBox,part,button);
    if(isLathe(part.machine.model))chuckStockForm(host,part,button,pending);
    else boxStockForm(host,part,()=>partTicket++,()=>{}).section.open=true;
    partForms(host,part,button,pending,machineBox,["setups","macros"]);
    button(next,"下一步：刀具",()=>switchProjectStage("tools"),true);
  }else{
    host.append(el("h2","專案刀庫"),el("p","刀具的實際尺寸、刀柄與壽命決定刀路、碰撞檢查與換刀。","editor-hint"));
    async function commitLibrary(tools){
      const ticket=partTicket, draft=structuredClone(part);
      if(part!==partDraft || host.querySelector('[aria-label="整件刀庫項目"]')?.disabled)
        throw Error("請先儲存或取消刀具編輯。");
      draft.tools=structuredClone(tools);
      checkToolLibrary(draft.tools);
      if(draft.tools.some(t=>t.slot+(t.occupied_slots??1)-1>toolCapacity(draft)))throw Error("所選刀庫的刀位超出這台機台的容量。");
      await validateWorkpiece(draft);
      if(part!==partDraft||ticket!==partTicket)throw Error("專案已變更，請重新檢查刀庫。");
      openPart(draft,partSelected,"tools");
    }
    toolExchangeControls(host,part,commitLibrary);
    const table=el("table",undefined,"project-tools"),head=el("tr");
    for(const t of ["刀具","刀位","刀具類型","刀徑 mm","伸出量 mm","可用壽命 min","工序",...(isLathe(part.machine.model)?["刀具安裝側","刀具方向"]:[])])head.append(el("th",t));table.append(head);
    for(const tool of part.tools){
      const row=el("tr"),uses=part.operations.filter(o=>o.tool===tool.id).map(o=>o.id).join(", ");
      row.append(uiVerbatim(el("td",tool.id)),el("td",String(tool.slot)),el("td",cutterName(tool)),el("td",String(tool.diameter_mm)),el("td",String(tool.stickout_mm??"")),el("td",tool.remaining_min===undefined?"—":String(tool.remaining_min)),uiVerbatim(el("td",uses||"—")));
      if(isLathe(part.machine.model)) {
        const dir=toolOrientation(tool);
        row.append(el("td",TOOL_MOUNTS[dir.mount_side]),el("td",TOOL_HANDS[dir.handedness]));
      }
      table.append(row);
    }
    host.append(table);
    const capacity=el("div");
    partForms(host,part,button,pending,capacity,["tools"]);
    host.append(capacity);
    const selector=host.querySelector('[aria-label="整件刀庫項目"]');
    selector.closest("details").open=true;
    if(typeof libraryActions==="function")libraryActions(host,table,part,selector,commitLibrary);
    button(next,"下一步：建立工序",()=>switchProjectStage("cad"),true);
  }
  host.append(msg,next);
}
// Reuse only an identical, completed inspection in this session. The twin's
// replay, external NC, precision previews and desktop mesh handles never qualify.
const exactInspections=new WeakMap();
async function inspectCurrentPart(part,progress,force=false){
  const inspect=()=>nativeCall("inspect-summary",{project:part,include_report:true},progress);
  if(usesMeshCache(part) || hasPendingToolpaths(part))return inspect();
  const ticket=partTicket, key=JSON.stringify(part), saved=exactInspections.get(part);
  if(!force && saved?.ticket===ticket && saved.key===key)return saved.result;
  const result=await inspect();
  if(ticket===partTicket && JSON.stringify(part)===key)exactInspections.set(part,{ticket,key,result});
  return result;
}
function partPanel(host){
  const part=partDraft;
  if(projectStage==="setup"||projectStage==="tools"){projectSettings(host,part,projectStage);return;}
  let op=part.operations[partSelected],report=null,twin=null;
  const title=el('input');title.value=part.name;title.setAttribute('aria-label','零件名稱');
  const bar=el('div',undefined,'row actions part-actions'),msg=el('p',undefined,'part-status');
  const names={xyz:'XYZ 三軸銑床',xyza:'XYZ + A 四軸銑床',xyzac:'XYZ + A/C 雙轉台銑床',xz:'XZ 二軸車床',xzc:'XZC 三軸車銑複合機',xyzc:'XYZC 車銑複合機'};
  const desc=el('p',(part.machine_profile_name?part.machine_profile_name+' · ':'')+names[part.machine.model]+' · '+part.setups.length+' 組裝夾 · '+part.tools.length+' 把刀');
  msg.setAttribute('role','status');host.append(title,desc,bar,msg);
  function button(parent,label,fn,primary=false){
    const b=el('button',label,primary?'primary':undefined);parent.append(b);
    b.onclick=async()=>{
      if(b.hasAttribute("aria-busy"))return;
      b.setAttribute("aria-busy","true");
      try{await fn();}
      catch(e){if(b.isConnected){msg.classList.add("error");msg.textContent=e.message;note(e.message,true);}}
      finally{b.removeAttribute("aria-busy");}
    };
    return b;
  }
  function rename(){
    part.name=title.value;
    document.querySelector(".project-head h2").textContent=part.name;
  }
  if(!op){
    title.oninput=()=>{rename();partTicket++;};
    const machineBox=el("details");machineBox.append(el("summary","零件機台與後處理"));host.append(machineBox);
    button(machineBox,"管理機台設定檔",()=>gotoPage(13));
    const stock=isLathe(part.machine.model)?null:boxStockForm(host,part,()=>partTicket++,()=>{});
    button(bar,"儲存零件專案",async()=>{stock?.applyEdits();await validateWorkpiece(part);saveWorkpieceFile(part);});
    button(bar,"從模型建立工序",()=>switchProjectStage("cad"));
    button(bar,"從工法庫加入工序",()=>openMethod(isLathe(part.machine.model)?"turn_face":"slot"));
    partForms(host,part,button,()=>{msg.textContent="請先套用表單修改。";},machineBox);
    return;
  }
  if(!part.tool_library_name)button(bar,'新建無模型零件',newStockPart);
  let autoInspect=false, inspectedTicket=null, summary=null;
  const run=button(bar,'驗證整件',async()=>{
    if(!applyPendingStock() || hasPendingToolpaths(part))return;
    const force=!autoInspect;
    autoInspect=false;
    const rev=force?++partTicket:partTicket;report=null;twin=null;plot.replaceChildren();post.disabled=mapButton.disabled=true;lineMap=null;
    note("");
    msg.classList.remove("error");
    msg.textContent='計算工序與構件掃掠中…';
    const {plan:planned,simulation:checked,inspection_summary:brief}=await inspectCurrentPart(part,undefined,force);
    if(rev!==partTicket||!run.isConnected||hasPendingToolpaths(part))return;
    report=planned;twin=checked;summary=brief;post.disabled=brief.events.count!==0 || (!isLathe(part.machine.model) && !!millPostProblem(part,projectPost(part)));
    inspectedTicket=rev;
    recordInspectionIssues(part,checked.issues);
    msg.textContent=part.operations.length+' 道工序 · '+planned.trace.length+' 個機台位置 · '+inspectionSummary(checked.issues,brief.events)+' · '+(checked.coverage.pairs.length?'已檢查 '+checked.coverage.pairs.length+' 組機件配對':'機件碰撞配對未配置');
    if(checked.coverage.near?.length)msg.textContent+=" · "+uiText("接近警示 {n} 筆",{n:checked.coverage.near.length});
    msg.classList.toggle("error",post.disabled);
    const blocked=planned.operations.reduce((n,r)=>n+(r.plan.fixture_routing?.skipped_cut_spans??0),0);
    if(blocked)msg.textContent+=" · 治具遮蔽 "+blocked+" 段切削，該處保留材料";
    showTrace();
  },true);
  const post=button(bar,part.dual_channels?'匯出雙通道虛擬程式':'回讀並匯出整件 NC',async()=>{
    if(!applyPendingStock() || !twin || summary.events.count || hasPendingToolpaths(part) || inspectedTicket!==partTicket)return;
    const rev=partTicket,result=await nativeCall('post',part);
    if(rev!==partTicket||!post.isConnected||hasPendingToolpaths(part))return;
    // The generated milling program has already passed readback in post.
    // Keep the independent channel and controller-motion checks.
    const read=part.dual_channels || isLathe(part.machine.model) ||
      (part.machine.tcp && part.machine.tcp!=="cam_axes") || !result.readback?.source_map
      ? await nativeCall('verify',{project:part,nc:result.nc}) : result.readback;
    if(rev!==partTicket||!post.isConnected||hasPendingToolpaths(part))return;
    const updated=await withCheckedNc(summary,result.nc,read.lines);
    if(rev!==partTicket||!post.isConnected||hasPendingToolpaths(part))return;
    plot.querySelector(".inspection-card")?.replaceWith(partInspectionCard(updated));
    if(part.dual_channels && result.channel_programs) dualChannelFiles(plot,part,result.channel_programs,rev);
    downloadText(part.name+'.'+result.extension,result.nc,'text/plain');
    msg.textContent=read.lines+' 行已回讀。';mapButton.disabled=false;lineMap=read.source_map;
  });
  const save=button(bar,'儲存零件專案',async()=>{
    stockForm?.applyEdits();
    const rev=partTicket;await validateWorkpieceFile(part);
    if(rev===partTicket&&save.isConnected)saveWorkpieceFile(part);
  });
  let lineMap=null;
  const mapButton=button(bar,'下載 NC 行號對照',()=>downloadText(part.name+'.lines.json',JSON.stringify(lineMap,null,2),'application/json'));
  post.disabled=mapButton.disabled=true;
  run.disabled=hasPendingToolpaths(part);
  const timing=el('section');timing.id='part-time';timing.setAttribute('aria-live','polite');host.append(timing);
  const timeButton=button(bar,'估算加工時間',async()=>{
    const rev=partTicket;timing.textContent='正在估算各工序時間…';
    try{const result=await nativeCall('estimate-time',part);if(rev===partTicket&&timing.isConnected)cycleTimeView(timing,result);}
    catch(e){if(rev===partTicket)timing.textContent='';throw e;}
  });
  const machineBox=el('details');machineBox.append(el('summary','零件機台與後處理'),settingGuide('machine'));host.append(machineBox);
  button(machineBox,'管理機台設定檔',()=>gotoPage(13));
  timingSettings(machineBox,part,button);
  const stockForm=isLathe(part.machine.model)?null:boxStockForm(host,part,invalidate,inspect);
  let materialView=null,materialRequest=0;
  const material=el('section');material.id='material-inspection';host.append(material);
  async function loadMaterial(precision=null){
    const request=++materialRequest,rev=partTicket;
    if(!precision){materialView?.dispose();materialView=null;material.textContent='計算逐刀材料移除中…';}
    try{
      const result=await precisionHistory(part,precision);
      if(rev!==partTicket||request!==materialRequest||!material.isConnected)return;
      materialView?.dispose();
      if(!precision)stockForm.showBounds(result.bounds_mm,part.inspection_stock?.pitch_mm ?? Math.max(...result.cell_mm));
      materialView=inspectStock(material,result,stockForm.open,part);liveView=materialView;
      const grid=replayGrid(result,null,null,result.frames.length);
      grid.limited=precision?.target.limited;
      material.prepend(precisionBar(grid,precision,loadMaterial));
      if (result.coarsePlayback) material.prepend(el('p','此零件的細分回放超過網格預算，逐條播放採用原始刀位。'));
    }catch(e){
      if(precision)throw e;
      if(material.isConnected&&request===materialRequest)material.textContent=e.message;
    }
  }
  const simMode=el('select'),simLabel=el('label','切削模擬模式');
  choices(simMode,{grid:'快速 · 上表面網格',exact:'精確 · 實體布林切除'},'grid');simMode.setAttribute('aria-label','切削模擬模式');simLabel.append(simMode);bar.append(simLabel);
  if(part.operations.some(op=>op.job.method==="t_slot")){
    simMode.value="exact";
    simMode.options[0].disabled=true;
    simLabel.append(el("small","T 形槽有底切，請用精確實體或三維體素回放。"));
  }
  function inspect(){stockForm.applyEdits();if(simMode.value==='grid')return loadMaterial();
    materialRequest++;materialView?.dispose();materialView=exactStockView(material,part);liveView=materialView;
  }
  simMode.onchange=()=>{materialRequest++;materialView?.dispose();materialView=null;material.replaceChildren();};
  const materialButton=button(bar,'逐刀去料與清角檢查',inspect);materialButton.id='inspect-stock';
  if(!stockForm){
    simLabel.remove();materialButton.remove();
    button(bar,"車削設定",()=>switchProjectStage("cad"));
  }
  const plot=el('section');
  if(projectStage==="stock" || projectStage==="nc"){
    const isSim=projectStage==="stock";
    host.replaceChildren(el("h2",isSim?"工件切削模擬":part.dual_channels?"雙通道虛擬程式":"整件 G code"),bar,msg);
    if(isSim){
      if(stockForm){
        bar.replaceChildren(simLabel,materialButton,run,save);
        host.append(stockForm.section,material,plot);
        materialButton.click();
      }else{
        bar.replaceChildren(run,save);
        button(bar,"圓棒與裝夾",()=>switchProjectStage("setup"));
        button(bar,"數位雙生模擬",()=>switchProjectStage("simulation"));
        host.append(plot);
        run.click();
      }
    }else{
      bar.replaceChildren(run,post,mapButton);
      if(machineMode(part.machine.model)==="combined")
        button(bar,"檢視車銑程式",()=>compoundProgram(host,part)).disabled=hasPendingToolpaths(part);
      if(part.dual_channels){
        host.append(el("p","雙通道僅供虛擬模擬與回讀，無法直接上機。"));
        dualChannelButton(bar,part);
      }else if(isLathe(part.machine.model)){
        const dialect=el("select");dialect.setAttribute("aria-label","虛擬後處理");choices(dialect,lathePosts(),op.job.post);
        dialect.onchange=()=>{part.project_post=dialect.value;for(const o of part.operations)o.job.post=dialect.value;partTicket++;render();};
        bar.prepend(dialect);
        if(machineMode(part.machine.model)==="combined" && part.machine.turn_blank)dualChannelButton(bar,part);
        host.append(el("p","僅供虛擬驗證。JCAM_WAIT 代表待整合的 PLC 訊號，請勿直接上機。"));
      }else{
        bar.prepend(millPostSelector(part,"虛擬後處理",()=>{partTicket++;render();}));
        millPostHint(host,part);
        host.append(el("p","僅供離線驗證。匯出前請核對機型、裝夾與刀補。","editor-hint"));
      }
      host.append(plot);
      if(run.disabled){
        plot.append(el("h3","輸出前待處理"),el("p","請從上方提示列選取刀路，完成重算、重選幾何或放棄修改。新增的草稿要先計算或刪除。"));
        const table=el("table",undefined,"project-tools"),head=el("tr");
        for(const label of ["工序","裝夾","刀具","刀路狀態"])head.append(el("th",label));
        table.append(head);
        for(const entry of [...part.operations,...partToolpathDrafts(part)]){
          const row=el("tr"),[state,label]=entry.uid?["draft","未計算"]:treeStatus(part,entry);
          for(const value of [entry.id,entry.setup,entry.tool])row.append(uiVerbatim(el("td",value || "—")));
          const status=el("td");status.append(el("span",label,"tree-badge "+state));row.append(status);table.append(row);
        }
        for(const draft of pendingTurningProfiles(part)){
          const row=el("tr");
          row.append(el("td",draft.id||"新輪廓"),el("td",part.setups[0].id),el("td",draft.values.tool??"—"),el("td","輪廓未套用"));
          table.append(row);
        }
        const count=part.operations.filter(op=>treeStatus(part,op)[0]!=="ok").length+partToolpathDrafts(part).length+pendingTurningProfiles(part).length;
        plot.append(el("p",uiText("尚有 {n} 道工序待處理，暫停驗證與輸出。",{n:count})),table);
      }else{autoInspect=true;run.click();}
    }
    return;
  }
  const table=el('table',undefined,'turn-log');host.append(table);
  const header=el('tr');for(const t of ['順序','工序','工法','裝夾','刀具'])header.append(el('th',t));table.append(header);
  function invalidate(){partTicket++;materialRequest++;materialView?.dispose();materialView=null;material.replaceChildren();timing.replaceChildren();report=twin=null;post.disabled=mapButton.disabled=true;plot.replaceChildren();msg.textContent='專案已變更，請重新驗證。';}
  title.oninput=()=>{rename();invalidate();};
  part.operations.forEach((o,i)=>{
    const row=el('tr');row.append(el('td',String(i+1)));const cell=el('td');
    const b=button(cell,o.id,()=>openPart(part,i));b.setAttribute('aria-pressed',String(i===partSelected));if(i===partSelected)b.className='primary';
    if(staleCad(o,part.cad)||staleCad(o.machining_region,part.cad)){const warning=el('span',' · 須重新選面／邊');warning.className='cad-stale';cell.append(warning);}
    const stage=autoStageName(o.id);
    row.append(cell,el('td',(stage?stage+" · ":"")+(CAM_METHODS.methods[o.job.method]?.label||o.job.method)),el('td',o.setup),el('td',o.tool));table.append(row);
  });
  const edits=el('div',undefined,'row actions');host.append(edits);
  button(edits,'加入工序',()=>openMethod(part.tool_library_name?(isLathe(part.machine.model)?'turn_face':'slot'):methodKey));
  methodBrowserButton(edits,part.cad,true);
  button(edits,'編輯工法',()=>selectTreeItem({kind:"op",index:partSelected}));
  function move(by){const i=partSelected,j=i+by;if(j<0||j>=part.operations.length||!canReorderOperation(part,i,j))return;[part.operations[i],part.operations[j]]=[part.operations[j],part.operations[i]];openPart(part,j);}
  button(edits,'工序上移',()=>move(-1)).disabled=partSelected===0;
  button(edits,'工序下移',()=>move(1)).disabled=partSelected===part.operations.length-1;
  button(edits,'移除選取工序',()=>{if(!canRemoveOperation(part,partSelected)||!confirm(uiText("刪除此刀路？")))return;part.operations.splice(partSelected,1);openPart(part,partSelected);}).disabled=part.operations.length<2 && !part.tool_library_name;
  const assigned=el('div',undefined,'row');host.append(assigned);
  function selector(name,options,val,fn,parent=assigned){
    const l=el('label',name),s=el('select');choices(s,options,val);l.append(s);parent.append(l);s.onchange=()=>{fn(s.value);openPart(part,partSelected)};return s;
  }
  if(isLathe(part.machine.model))selector("整件後處理",lathePosts(),op.job.post,v=>{part.project_post=v;for(const o of part.operations)o.job.post=v;},machineBox);
  else{
    const label=el("label","整件後處理");machineBox.append(label);
    label.append(millPostSelector(part,"整件後處理",()=>openPart(part,partSelected)));
    millPostHint(machineBox,part);
  }
  selector('使用裝夾',Object.fromEntries(part.setups.map(s=>[s.id,s.id+' · G'+s.wcs])),op.setup,v=>op.setup=v);
  if(op.job.method!=="native_ball_uv"){
    const choice=initialToolChoice(part,op.job,op.tool,op.manual_tool);
    const issues=new Map(),snapshot=structuredClone(op),index=partSelected;
    const section=el("div",undefined,"operation-tool");host.append(section);
    const buttons=el("div",undefined,"row");
    toolSelector(section,part,snapshot.job,choice,issues,()=>{
      pending();
      buttons.hidden=false;
      apply.disabled=!!issues.size;
    });
    section.append(buttons);
    buttons.hidden=true;
    const apply=button(buttons,"套用刀具",async()=>{
      const ticket=partTicket, project=structuredClone(part);
      const next=project.operations[index];
      if(part.machine.model==="xzc" && op.job.method.endsWith("_slot"))
        next.job.parameters.channel=snapshot.job.parameters.channel;
      assignToolChoice(project,next,choice);
      await nativeCall("plan",project);
      if(ticket===partTicket && section.isConnected)openPart(project,index);
    });
    button(buttons,"取消選刀",()=>openPart(part,index));
  }
  if (isRestGrid(op.job.method)) {
    selector('前刀剩料', stockSourceOptions(part, partSelected), op.stock_from || '', v => {
      if (v) op.stock_from = v;
      else { delete op.stock_from; delete op.stock_transfer; }
    });
    button(assigned, "設定剩料重建", () => {
      openPart(part, partSelected, "cad");
      selectTreeItem({kind:"op", index:partSelected});
    });
  }
  if(part.cad){
    cadActiveSetup=op.setup;
    const cad=part.cad,mode=cadModes[op.job.method];
    button(edits,part.cad.kind==='iges_topology'?'從 IGES 模型加入工序':'從 STEP 模型加入工序',()=>{treeSelection=null;cadModel=cad;switchProjectStage("cad");});
    if(op.job.method === "native_ball_uv") {
      button(edits, "到工作台重新準備原生面刀路", () => {
        openPart(part, partSelected, "cad");
        selectTreeItem({kind:"op", index:partSelected});
      });
    } else if(mode){
      const stale=staleCad(op,cad);
      const heading=uiBind(el('h2'),'{name} · 加工幾何',()=>({name:cad.source}));host.insertBefore(heading,bar);
      const warning=el('p','模型版本已變更，請重新選取這道工序的加工幾何。');if(op.source_sha256&&stale)host.append(warning);
      const picker=el('div');host.insertBefore(picker,bar);
      const groups=[stale?[]:cadIds(op,mode),...(op.island_edges||[]).map(g=>stale?[]:[...g])];
      if(stale&&op.island_edges?.length)host.append(el('p','外框與各島均須完成選取，才會採用新版邊界。'));
      let group=0;
      if(groups.length>1){const sel=el('select');sel.setAttribute('aria-label','編輯邊界組');choices(sel,Object.fromEntries(groups.map((_,i)=>[i,i?'島 '+i:'外框'])),'0');host.insertBefore(sel,picker);sel.onchange=()=>{group=+sel.value;paint();};}
      function paint(){picker.replaceChildren();cadPicker(picker,cad,mode,groups[group],list=>{
        groups[group]=list;invalidate();
        bindCad(op,mode,groups[0],cad);
        if(groups.length>1){
          if(groups.some(g=>!g.length))op.source_sha256='pending';
          else op.island_edges=groups.slice(1);
        }
        if(groups.every(g=>g.length)&&op.source_sha256===cad.sha256){warning.remove();table.rows[partSelected+1]?.querySelector('.cad-stale')?.remove();}
      });}paint();
    }else{
      const stage=el("section");host.insertBefore(stage,bar);stage.append(uiVerbatim(el("h2",cad.source)));
      cadPicker(stage,cad,"view",[],()=>{});
    }
  }
  machiningRegionPanel(host,part,op,button,pending);
  cuttingPanel(host,part,op,button,pending,machineBox);
  const settings=el('div');host.append(settings);
  const showSettings=row=>{
    const editOp=structuredClone(op);
    Object.assign(editOp.job,row.rates);Object.assign(editOp.job.parameters,row.parameters);
    linkSettings(settings,part,editOp,button,pending);
    operationSettings(settings,part,editOp,button,pending,row);
  };
  if(part.material_id&&!op.manual_cutting)nativeCall('cutting-data',part).then(r=>{
    if(settings.isConnected)showSettings(r.operations[part.operations.indexOf(op)]);
  }).catch(e=>{settings.textContent=e.message;});
  else showSettings({rates:{},parameters:{}});

  host.append(plot);
  function partInspectionCard(data,jumpSample){
    const card=inspectionCard(data,{revision:matchingProjectRevision(part),jumpSample});
    card.addEventListener("revision",()=>card.replaceWith(partInspectionCard(data,jumpSample)));
    return card;
  }
  function showTrace(){
    plot.replaceChildren(partInspectionCard(summary,sample=>{
      playing=false;play.textContent='播放軌跡';slider.value=sample;draw();slider.focus();
    }),el('h2','機台軌跡與檢查結果'));
    for(const r of report.operations){if(r.plan.indexed_ac)plot.append(el('p',r.id+' · 選用 A '+r.plan.indexed_ac[0]+'° / C '+r.plan.indexed_ac[1]+'°'));}
    for(const r of report.operations)if(r.requested_tool)plot.append(el('p',r.id+' · 指定 '+r.requested_tool+' → 使用 '+r.tool+' · 預估切削 '+r.cut_minutes.toFixed(2)+' min · 預計剩餘 '+r.remaining_after_min.toFixed(2)+' min'));
    const cov=twin.coverage;
    const scope=el('details');scope.open=true;scope.append(el('summary','碰撞檢查範圍'));
    scope.append(el('p','已建模構件：'+(cov.components.join('、')||'無')+'；已檢查配對：'+(cov.pairs.map(p=>p.join(' / ')).join('、')||'未配置')));
    if(cov.unpaired_components.length)scope.append(el('p','未列入配對：'+cov.unpaired_components.join('、')));
    for(const op of cov.operations)scope.append(el('div',op.op+' · 已檢查行程 · 工件幾何：'+(op.workpiece_envelopes.map(k=>({ball:'刀球',shank:'刀桿',holder:'刀柄'})[k]).join('、')||'未檢查刀具組件與工件干涉')));
    if(cov.machine_audit)machineAuditInfo(scope,cov.machine_audit);
    else scope.append(el('p','未涵蓋未列出的構件配對、換刀機構內部運動及伺服／PLC 動態。機型尚待實機校驗。'));
    plot.append(scope);
    const slider=el('input');slider.type='range';slider.min=0;slider.max=report.trace.length-1;slider.value=0;slider.setAttribute('aria-label','整件軌跡位置');
    const read=el('output');const canvas=el('canvas',undefined,'axis-canvas');canvas.width=840;canvas.height=250;
    const views=el('select');views.setAttribute('aria-label','整件模擬視圖');choices(views,{path:'刀路 XZ',machine:'機台構件等角圖'},'path');
    let playing=false,previous=0;
    const play=button(plot,'播放軌跡',()=>{playing=!playing;play.textContent=playing?'暫停播放':'播放軌跡';if(playing){if(+slider.value===+slider.max)slider.value=0;previous=0;requestAnimationFrame(tick);}});
    function tick(now){if(!playing||!slider.isConnected)return;if(now-previous>60){previous=now;slider.value=Math.min(+slider.max,+slider.value+1);draw();}if(+slider.value<+slider.max)requestAnimationFrame(tick);else{playing=false;play.textContent='播放軌跡';}}
    if(report.schedule)dualSummary(plot,report.schedule);
    plot.append(views,slider,read,canvas);
    const paintMachine=machinePreview(canvas,part,report.trace);
    const trace=report.trace;let left=Infinity,right=-Infinity,bottom=Infinity,top=-Infinity;
    const profile=trace.flatMap(row=>row.peer?[row,row.peer]:[row]).map(row=>row.front?[-row.q[0],...row.q.slice(1)]:row.q);
    for(const q of profile){left=Math.min(left,q[0]);right=Math.max(right,q[0]);bottom=Math.min(bottom,q[2]);top=Math.max(top,q[2]);}
    const s=Math.min(790/Math.max(1,right-left),210/Math.max(1,top-bottom)),pos=q=>[420+(q[0]-(left+right)/2)*s,125-(q[2]-(bottom+top)/2)*s];
    function draw(){const n=Number(slider.value),m=trace[n],g=canvas.getContext('2d');g.clearRect(0,0,840,250);
      const at=r=>pos(r.front?[-r.q[0],0,r.q[2]]:r.q);
      for(const second of report.schedule?[false,true]:[false]){
        const lane=r=>second?r.peer:r;
        for(let i=1;i<trace.length;i++){
          const a=lane(trace[i-1]),b=lane(trace[i]);
          if(!a||!b||a.op!==b.op)continue;
          g.strokeStyle=b.op===lane(m)?.op?(second?'#71bffa':b.kind==='cut'?'#82d6a6':'#bba27a'):'#52635d';
          g.beginPath();g.moveTo(...at(a));g.lineTo(...at(b));g.stroke();
        }
        if(lane(m)){g.beginPath();g.arc(...at(lane(m)),4,0,Math.PI*2);g.fillStyle=second?'#71bffa':'#fff';g.fill();}
      }
      read.textContent=m.op+' · '+m.kind+' · XYZAC '+m.q.map(v=>v.toFixed(2)).join(' / ');
      if(m.peer){
        read.textContent=[m,m.peer].map((r,i)=>"CH"+(i+1)+" · "+r.op+" · "+twinMotionName(r.kind)+" · XYZAC "+r.q.map(v=>v.toFixed(2)).join(" / ")).join("   ");
      }
      if(views.value==='machine'){
        const hits=new Set(twin.issues.filter(h=>h.sample===n).flatMap(h=>h.pair??[]));
        if(hits.has('shank')||hits.has('ball'))hits.add('tool');
        paintMachine(m,hits);
      }
    }slider.oninput=views.onchange=draw;draw();
    if(twin.issues.length)plot.append(el("h3",inspectionSummary(twin.issues,summary.events)));
    if(twin.issues.length>30)plot.append(el("p","僅列出前 30 筆，完整事件請查看模擬。"));
    for(const hit of twin.issues.slice(0,30)){
      const jump=button(plot,inspectionLocation(hit,report,part),()=>{playing=false;play.textContent='播放軌跡';slider.value=hit.sample;draw()});
      jump.disabled=!trace[hit.sample];
    }
    if(twin.chuck_stock)chuckStockSection(plot,twin.chuck_stock);
    for(const t of twin.turning){if(t.state==='sampled_chuck_voxels'){plot.append(el('p',t.id+' · 移除 '+t.removed_mm3.toFixed(2)+' mm³'));continue;}if(!t.occupied){plot.append(el('p',t.id+' · 已進入非軸對稱加工或重新裝夾。'));continue;}
      plot.append(el('p',t.id+' · 車削移除 '+t.removed_mm3.toFixed(2)+' mm³'));
      const c=el('canvas',undefined,'axis-canvas');c.width=t.occupied.length;c.height=t.occupied[0].length;const g=c.getContext('2d');g.fillStyle='#96c3ae';t.occupied.forEach((row,x)=>row.forEach((v,y)=>{if(v)g.fillRect(x,c.height-1-y,1,1)}));plot.append(c);}
  }
  function pending(){invalidate();materialButton.disabled=timeButton.disabled=run.disabled=save.disabled=true;msg.textContent='表單有未套用的修改，請儲存或取消編輯。';}
  partForms(host,part,button,pending,machineBox);
  function jsonEditor(parent,title,items,applyLabel) {
    const detail=el("details");detail.append(el("summary",title));parent.append(detail);
    const controls=items.map(([label,value,set])=>{
      const l=el("label",label),area=el("textarea");area.rows=5;area.value=JSON.stringify(value,null,2);
      l.append(area);detail.append(l);area.oninput=pending;return [area,set];
    });
    button(detail,applyLabel,async()=>{
      const draft=structuredClone(part);
      for(const [area,set] of controls)set(draft,JSON.parse(area.value));
      await nativeCall("plan",draft);openPart(draft,partSelected);
    });
  }
  jsonEditor(host,"進階工序、刀庫與裝夾參數",[
    ["選取工序 JSON",op,(p,v)=>p.operations[partSelected]=v],
    ["刀庫 JSON",part.tools,(p,v)=>p.tools=v],
    ["裝夾 JSON",part.setups,(p,v)=>p.setups=v],
  ],"套用專案參數");
  jsonEditor(machineBox,"進階零件機台參數",[["機型與 M 碼 JSON",part.machine,(p,v)=>p.machine=v]],"套用零件機台參數");
  if(part.machine.model==='xyzac'){
    const cal=el('details');cal.append(el('summary','用量測點校正 A/C 旋轉中心'),settingGuide('rotary'));machineBox.append(cal);
    const label=el('label','A、C 旋轉量測點 JSON'),file=el('input');file.type='file';file.accept='.json';label.append(file);cal.append(label);
    const out=el('output');cal.append(out);let fit=null;
    const apply=button(cal,'採用量測中心',()=>{if(fit){part.machine.pivot_mm=fit.pivot_mm;openPart(part,partSelected);}});apply.disabled=true;
    file.onchange=async()=>{const selected=file.files[0];fit=null;apply.disabled=true;if(!selected)return;
      try{const data=JSON.parse(await selected.text()),result=await nativeCall('calibrate',data);if(selected!==file.files[0])return;
        fit=result;out.textContent='中心 '+fit.pivot_mm.map(x=>x.toFixed(4)).join(' / ')+' mm · 最大殘差 '+fit.max_residual_mm.toFixed(4)+' mm';apply.disabled=false;
      }catch(e){out.textContent=e.message;}
    };
  }
  const examples=el('div',undefined,'row actions');host.append(examples);
  button(examples,'載入斜面定位板',()=>replaceWorkpiece(structuredClone(CAM_PART),"operations"));
  button(examples,'載入 3+1 分度鑽孔',()=>replaceWorkpiece(structuredClone(CAM_FOURTH),"operations"));
  button(examples,'載入 3+2 側壁',()=>replaceWorkpiece(indexedSideDemo(),"operations"));
  button(examples,'載入 XYZC 干涉試件',()=>replaceWorkpiece(structuredClone(CAM_COLLISION),"operations"));
  button(examples,'載入 XYZC 軸套',()=>replaceWorkpiece(structuredClone(CAM_SLEEVE),"operations"));
}

function chuckStockSection(host, stock, currentRow) {
  const [nx, ny, nz] = stock.shape;
  const slice = el("input"), canvas = el("canvas", undefined, "axis-canvas"), label = el("output");
  slice.type = "range"; slice.min = 0; slice.max = nz - 1; slice.value = 0;
  slice.setAttribute("aria-label", uiText("車銑剩料 Z 截面"));
  canvas.width = nx; canvas.height = ny;
  canvas.style.cssText = "width:240px;height:240px;image-rendering:pixelated";
  host.append(el("h3", currentRow ? "目前刀位的車銑截面" : "車銑後的工件截面"), slice, label, canvas);
  function draw() {
    const z = slice.valueAsNumber, ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, nx, ny);
    ctx.fillStyle = "#96c3ae";
    for (let y = 0; y < ny; y++) {
      const intervals = currentRow ? currentRow(z, y) : stock.rows[z * ny + y];
      for (let i = 0; i < intervals.length; i += 2)
        ctx.fillRect(intervals[i], ny - y - 1, intervals[i + 1] - intervals[i], 1);
    }
    label.textContent = "Z = " + (-(z + .5) * stock.z_pitch_mm).toFixed(3) + " mm";
  }
  slice.oninput = draw;
  draw();
  return draw;
}
