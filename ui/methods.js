// Standalone projects use the same catalog and Rust worker as the native CLI.
const methodDrafts = new Map();
let methodKey = 'poly_pocket';
function preferredForMethod(spec) {
  const p=preferredMachine();
  const mode={xyz:"mill",xyz_a:"index4",xyz_ac:"index5",sim_a:"sim4",sim_ac:"sim5",xyzc:"turn"}[spec.machine];
  return p && machines[p.architecture].modes.includes(mode) ? p : null;
}
function newMethod(key) {
  const spec = CAM_METHODS.methods[key], parameters = {};
  for (const name of spec.fields) parameters[name] = structuredClone(CAM_METHODS.fields[name].default);
  Object.assign(parameters, structuredClone(spec.defaults || {}));
  // New jobs start from the recommended entry ramp and stay-down links; saved jobs without them keep plunging.
  Object.assign(parameters, structuredClone(spec.recommended || {}));
  const profile = preferredForMethod(spec);
  const post = profile && spec.linear_nc ? profile.post : 'linuxcnc';
  const job = {version:1,method:key,post,parameters};
  for (const name of ['feed_mm_min','entry_feed_mm_min','spindle_rpm']) job[name] = CAM_METHODS.common[name].default;
  if (['XYZC','XYZA','XYZAC','tool_pose'].includes(spec.axes)) Object.assign(job,structuredClone(CAM_METHODS.rotary_example));
  return job;
}
// Climb, conventional or zigzag applies to 3-axis milling passes; the cores turn passes
// around after planning. Drilling, tapping, turning and load-controlled paths keep theirs.
function cutDirectionApplies(key) {
  const spec = CAM_METHODS.methods[key];
  return !!spec && spec.axes === "XYZ" && spec.family !== 2 && !CAM_METHODS.cut_direction.exempt.includes(key);
}
function cutDirectionSelect(job, changed) {
  const def = CAM_METHODS.cut_direction.schema, control = el("select");
  control.setAttribute("aria-label", "切削方向");
  choices(control, Object.fromEntries(def.enum.map(v => [v, def["x-labels"][v]])), job.cut_direction ?? "planned");
  control.onchange = () => {
    if (control.value === "planned") delete job.cut_direction; else job.cut_direction = control.value;
    changed();
  };
  return control;
}
function openMethod(key, imported) {
  methodKey=key;
  const job=imported || methodDrafts.get(key) || newMethod(key);
  methodDrafts.set(key,job);
  const s=CAM_METHODS.methods[key];
  const mode=({xyz:'mill',xyz_a:'index4',xyz_ac:'index5',sim_a:'sim4',sim_ac:'sim5'})[s.machine] ||
    (s.axes!=='XYZC'?'turn':['polar','wrap_c'].includes(key)?'live_interp':'live_index');
  activateContext({...config,machine:s.machine,operation:mode,post:job.post});
  page=10;render();
}
function methodPreview(host,moves,axes,project) {
  host.replaceChildren(el('h2','刀路預覽'));
  if (!moves.length) {host.append(el('p','此設定沒有需要切除的材料。'));return;}
  const canvas=el('canvas',undefined,'axis-canvas');canvas.width=840;canvas.height=320;
  const selection=el('select');selection.setAttribute('aria-label','刀路視圖');
  const params=project.parameters;
  let boundary=[],islands=[];
  const rect=(x,y,u,v)=>[[x,y],[u,y],[u,v],[x,v]];
  if(project.method==='poly_pocket'){boundary=params.boundary;islands=params.poly_islands;}
  if(project.method==='pocket'||project.method==='open_pocket'){
    boundary=rect(0,0,params.length,params.width);islands=params.islands.map(b=>rect(...b));
  }
  choices(selection,{iso:'等角投影',xy:'XY 平面',xz:'XZ 平面'},axes.startsWith('XZ')?'xz':boundary.length?'xy':'iso');
  const links=el('input');links.type='checkbox';links.checked=true;
  const linkLabel=el('label','顯示定位與退刀');linkLabel.prepend(links);
  const slider=el('input');slider.type='range';slider.min=0;slider.max=moves.length-1;slider.value=slider.max;
  slider.setAttribute('aria-label','工法刀位');
  const info=el('output'),row=el('div',undefined,'row');
  row.append(selection,linkLabel,slider,info);host.append(row,canvas,el('p','綠線為切削或入刀，虛線為定位或退刀。'+(['XYZA','XYZAC','XYZC'].includes(axes)?'圖示為機台直線軸位置，旋轉角顯示於刀位讀數。':boundary.length?'俯視圖的實線外框為加工範圍，填色區為保留島嶼。':'')));
  function draw(){
    const points=moves.map(({xyz:[x,y,z]})=>selection.value==='xy'?[x,y]:selection.value==='xz'?[z,x]:[(x-y)*.866,z+(x+y)*.45]);
    let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
    for(const [x,y] of selection.value==='xy'?points.concat(boundary):points){minX=Math.min(minX,x);minY=Math.min(minY,y);maxX=Math.max(maxX,x);maxY=Math.max(maxY,y);}
    const scale=Math.min(780/Math.max(maxX-minX,.01),270/Math.max(maxY-minY,.01));
    const px=p=>[420+(p[0]-(minX+maxX)/2)*scale,160-(p[1]-(minY+maxY)/2)*scale];
    const i=Number(slider.value),g=canvas.getContext('2d');g.clearRect(0,0,840,320);
    if(selection.value==='xy'){
      g.setLineDash([]);g.lineWidth=1.5;
      for(const [index,ring] of [boundary,...islands].entries()){
        if(!ring.length)continue;
        g.beginPath();g.moveTo(...px(ring[0]));for(const p of ring.slice(1))g.lineTo(...px(p));g.closePath();
        if(index){g.fillStyle='#495548';g.fill();}g.strokeStyle='#c3d1be';g.stroke();
      }
    }
    for(const rapid of [true,false]){
      if(rapid&&!links.checked)continue;
      g.beginPath();g.strokeStyle=rapid?'#ad9773':'#8edeaa';g.setLineDash(rapid?[4,5]:[]);g.lineWidth=rapid?1:1.8;
      for(let k=1;k<=i;k++){if(['rapid','retract'].includes(moves[k].kind)!==rapid)continue;g.moveTo(...px(points[k-1]));g.lineTo(...px(points[k]));}
      g.stroke();
    }
    const m=moves[i];g.beginPath();g.arc(...px(points[i]),4,0,2*Math.PI);g.fillStyle='#fff';g.fill();
    const extra=m.ac_deg?' · A/C '+m.ac_deg.map(v=>v.toFixed(1)).join('/')+'°':m.spindle_phase_deg!==undefined?' · 主軸相位 '+m.spindle_phase_deg.toFixed(1)+'°':'';
    info.textContent=(i+1)+' / '+moves.length+' · XYZ '+m.xyz.map(v=>v.toFixed(2)).join(' / ')+extra;
  }
  slider.oninput=selection.onchange=links.onchange=draw;draw();
}
function methodPanel(host) {
  const key=methodKey,spec=CAM_METHODS.methods[key],job=methodDrafts.get(key);
  if(partDraft.tool_library_name)host.append(uiBind(el('p'),'加入目的地 · {part} · {library}',()=>({part:partDraft.name,library:partDraft.tool_library_name})));
  const family=el('select'),method=el('select'),bar=el('div',undefined,'choice');
  family.setAttribute('aria-label','工法分類');method.setAttribute('aria-label','加工工法');
  choices(family,Object.fromEntries(CAM_METHODS.families.map((name,i)=>[i+1,name])),spec.family);
  const members=f=>Object.entries(CAM_METHODS.methods).filter(([k,s])=>s.family===f && (k!=="native_ball_uv" || key===k));
  choices(method,Object.fromEntries(members(spec.family).map(([k,s])=>[k,s.label])),key);
  family.onchange=()=>openMethod(members(Number(family.value))[0][0]);
  method.onchange=()=>openMethod(method.value);
  bar.append(family,method);host.append(bar,el('p',spec.scope));
  if(key==='mesh_rough'||key==='mesh_adaptive'){
    const pick=el('input');pick.type='file';pick.accept='.stl';pick.setAttribute('aria-label','開粗工件 STL');
    const units=el('select');units.setAttribute('aria-label','開粗模型長度單位');choices(units,{mm:'毫米',inch:'英吋'},'mm');
    const box=el('div',undefined,'row');box.append(el('label','匯入開粗工件 STL'),units,pick);host.append(box);
    pick.onchange=async()=>{
      try{
        const mesh=readStl(await pick.files[0].arrayBuffer(),units.value);
        const lo=[Infinity,Infinity,Infinity],hi=[-Infinity,-Infinity,-Infinity];
        for(const tri of mesh)for(const pt of tri)for(let i=0;i<3;i++){lo[i]=Math.min(lo[i],pt[i]);hi[i]=Math.max(hi[i],pt[i]);}
        const cell=Math.max(job.parameters.cell,(hi[0]-lo[0])/48,(hi[1]-lo[1])/48);
        const draft=structuredClone(job);
        Object.assign(draft.parameters,{mesh,mesh_origin:[lo[0],lo[1],hi[2]],cell,nx:Math.max(2,Math.min(48,Math.ceil((hi[0]-lo[0])/cell))),ny:Math.max(2,Math.min(48,Math.ceil((hi[1]-lo[1])/cell))),base:Math.min(-.001,lo[2]-hi[2])});
        await nativeCall('plan',draft);
        if(host.contains(box)){openMethod(key,draft);note('已依模型包圍盒設定毛坯原點與基底。');}
      }catch(e){note(e.message,true);}finally{pick.value='';}
    };
  }
  let drawPatch=null,seedEditor=null,cutSettings=null;
  if(['surface_equidistant','mesh_scallop'].includes(key)){
    drawPatch=surfaceBoundaryPanel(host,job,edges=>{
      seedEditor.value=JSON.stringify(edges);
      seedEditor.dispatchEvent(new Event('input'));
    });
    cutSettings=el('div',undefined,'grid');host.append(cutSettings);
  }
  const run=el('button','計算工法刀路','primary'),save=el('button','儲存工法專案'),loc=el('button','下載刀位'),post=el('button','回讀並匯出工法 NC');
  const gridStock=['mesh_rough','mesh_adaptive','zrough','semi','rest_rough','rest_flat'].includes(key),stock=el('button','計算工序剩料'),rest=el('button','用較小刀清除剩料');
  const actions=el('div',undefined,'row actions');actions.append(run,save,loc,post);if(gridStock)actions.append(stock,rest);
  if(partDraft.scene_objects?.some(o=>o.role==="fixture")){
    post.hidden=true;
    const output=projectButton(actions,"整件輸出含治具 NC",()=>switchProjectStage("nc"));
    output.disabled=!partDraft.operations.length;
  }
  const preview=el('div'),feedback=el('p');feedback.setAttribute('role','status');
  host.append(actions,feedback,preview);
  const details=el('details'),summary=el('summary','編輯加工參數與幾何'),grid=el('div',undefined,'grid');
  details.append(summary,settingGuide((["","region","drilling","rough","surface","rotary","turn"])[spec.family] || "workflow"),grid);host.append(details);
  let latest=null,report=null,ticket=0;
  const pendingErrors=new Map();
  function clear(){
    ticket++;latest=null;report=null;preview.replaceChildren();if(drawPatch)drawPatch();
    loc.disabled=post.disabled=stock.disabled=rest.disabled=true;
    add.disabled=save.disabled=run.disabled=pendingErrors.size>0;
    feedback.textContent=pendingErrors.size?[...pendingErrors.values()][0]:'參數已變更，請重新計算刀路。';
  }
  const inputs=new Map();
  function field(owner,name,def){
    const label=el('label',def.title||name),complex=[def.type].flat().some(t=>t==='array'||t==='object');
    const control=el(def.enum?'select':complex?'textarea':'input');
    if(def.enum)choices(control,Object.fromEntries(def.enum.map(v=>[v,def['x-labels']?.[v]??v])),owner[name]);
    else if(complex){control.rows=3;control.value=JSON.stringify(owner[name]);}
    else {control.type='number';control.step=def.type==='integer'?1:'any';control.value=owner[name]??def.default;if(def.minimum!==undefined)control.min=def.minimum;if(def.maximum!==undefined)control.max=def.maximum;}
    inputs.set(name,control);
    control.oninput=()=>{
      try{
        if(!complex&&!def.enum&&(!control.value||!control.validity.valid))throw Error('請檢查數值範圍');
        const val=complex?JSON.parse(control.value):def.enum?control.value:Number(control.value);
        owner[name]=val;pendingErrors.delete(name);
      }catch(e){pendingErrors.set(name,(def.title||name)+' · '+e.message);}
      control.setAttribute('aria-invalid',String(pendingErrors.has(name)));clear();
    };
    label.append(control);(cutSettings&&["surface_step","scallop","dia","allow"].includes(name)?cutSettings:grid).append(label);if(['mesh_scallop','surface_equidistant'].includes(key)&&name==="seed_edges")seedEditor=control;
  }
  if (key !== "native_ball_uv") for(const k of [...spec.fields,...(spec.options||[])])field(job.parameters,k,CAM_METHODS.fields[k]);
  for(const k of ['feed_mm_min','entry_feed_mm_min','spindle_rpm'])field(job,k,CAM_METHODS.common[k]);
  if(cutDirectionApplies(key)){const label=el('label','切削方向');label.append(cutDirectionSelect(job,clear));grid.append(label);}
  if(job.limits){
    field(job,'pivot_mm',{type:'array',title:'旋轉中心 XYZ (mm)'});
    field(job,'limits',{type:'object',title:'XYZ 行程 (mm) 與 A/C 角度 (°)'});
  }
  if(['XYZA','XYZAC'].includes(spec.axes)){
    field(job,'linear_mm_min',{title:'直線軸速限 (mm/min)',type:'number',minimum:1,maximum:100000,default:3000});
    field(job,'rotary_deg_min',{title:'旋轉軸速限 (°/min)',type:'number',minimum:1,maximum:100000,default:900});
  }
  methodCuttingPanel(host,job,spec,row=>{
    for(const [name,value] of Object.entries({...row.rates,...row.parameters})){
      const input=inputs.get(name);if(input){input.value=value;input.dispatchEvent(new Event('input'));}
    }
  });
  const download=(name,data)=>downloadText(name,JSON.stringify(data,null,2),'application/json');
  function action(button,fn){button.onclick=async()=>{
    const id=++ticket,active=()=>id===ticket&&host.contains(actions);
    try{await fn(active);}catch(e){if(active()){feedback.textContent=e.message;note(e.message,true);}}
  };}
  action(run,async active=>{
    latest=null;report=null;loc.disabled=post.disabled=stock.disabled=rest.disabled=true;preview.replaceChildren();
    feedback.textContent='計算中…';const result=await nativeCall('plan',job);if(!active())return;
    latest=result;loc.disabled=false;post.disabled=!result.moves.length||spec.axes==='XYZC'||(!spec.linear_nc&&job.post!=='linuxcnc');
    stock.disabled=false;feedback.textContent='已產生 '+result.moves.length+' 個刀位 · '+result.coordinates+(spec.axes==='XYZC'?' · 動力刀 NC 需要機台專屬交接設定':'');
    if(drawPatch){drawPatch(result.surface_passes);feedback.textContent+=' · '+result.surface_passes.length+' 條接觸線 · 球刀最大抬升 '+result.max_ball_lift_mm.toFixed(3)+' mm';}
    methodPreview(preview,result.moves,result.coordinates,job);note('工法刀路已更新。');
  });
  action(save,async active=>{await nativeCall('plan',job);if(active())download(key+'.method.json',job);});
  action(loc,async()=>download(key+'.moves.json',latest));
  action(post,async active=>{const result=await nativeCall('post',job);await nativeCall('verify',{project:job,nc:result.nc});if(active()){downloadText(key+'-'+job.post+'.'+result.extension,result.nc,'text/plain');note('工法 NC 草稿已回讀。');}});
  action(stock,async active=>{const result=await nativeCall('simulate',job);if(active()){report=result;rest.disabled=job.parameters.dia<=CAM_METHODS.fields.dia.minimum;feedback.textContent='取樣移除量 '+result.removed_mm3.toFixed(3)+' mm³ · 已計算每格剩料上界。';}});
  action(rest,async()=>{
    const next=newMethod('rest_rough');Object.assign(next,structuredClone(job),{method:'rest_rough'});
    next.parameters=Object.fromEntries(CAM_METHODS.methods.rest_rough.fields.filter(k=>k in job.parameters).map(k=>[k,structuredClone(job.parameters[k])]));
    next.parameters.top=structuredClone(latest.target_grid||job.parameters.top);
    next.parameters.stock_grid=structuredClone(report.stock_grid);
    next.parameters.dia=Math.max(CAM_METHODS.fields.dia.minimum,job.parameters.dia/2);
    next.parameters.step=Math.min(next.parameters.dia/2,job.parameters.step);
    openMethod('rest_rough',next);
  });
  const toolSelect=el("select");
  if(partDraft.tool_library_name){
    const label=el("label");label.append(uiBind(el("span"),"加入「{part}」使用的刀具",()=>({part:partDraft.name})));
    const tools=partDraft.tools.filter(t=>t.role===spec.tool_role);
    choices(toolSelect,{"":"依工法刀徑配對",...Object.fromEntries(tools.map(t=>[t.id,t.id+" · Ø"+t.diameter_mm+" mm"]))},"");
    label.append(toolSelect);actions.append(label);toolSelect.onchange=()=>ticket++;
    projectButton(actions,"返回目前工件",()=>switchProjectStage("operations"));
  }
  const add=el("button","加入零件工序");actions.append(add);
  action(add,active=>appendMethodToPart(job,toolSelect.value,active));
  clear();run.click();
}
