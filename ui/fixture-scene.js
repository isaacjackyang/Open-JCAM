// Scene geometry shares the workpiece model coordinate system. Normalized vertices
// and physical bounds define one shape for both drawing and conservative routing.
let sceneMode=false, sceneSelection=null, sceneCommand=null;
const sceneCameraByPart=new WeakMap();
const sceneViseByPart=new WeakMap();
function sceneFace(object){
  const lo=object.min_mm,hi=object.max_mm;
  return {id:object.id,surface:object.name,rgb:object.role==="fixture"?[230,153,77]:[133,149,178],
    triangles_mm:object.mesh.map(tri=>tri.map(p=>scenePoint(object,p.map((v,k)=>lo[k]+v*(hi[k]-lo[k])))))};
}
function packSceneObject(name,triangles,tolerance,bounds,edges){
  const min=bounds?[...bounds[0]]:[Infinity,Infinity,Infinity],max=bounds?[...bounds[1]]:[-Infinity,-Infinity,-Infinity];
  for(const tri of triangles)for(const p of tri)for(let k=0;k<3;k++){min[k]=Math.min(min[k],p[k]);max[k]=Math.max(max[k],p[k]);}
  if(!triangles.length||triangles.length>60000)throw Error("場景物件需要 1 至 60,000 個三角面。");
  return {id:"obj-"+crypto.getRandomValues(new Uint32Array(2)).join("-"),name:name.slice(0,128),role:"fixture",
    min_mm:min,max_mm:max,offset_mm:[0,0,0],tolerance_mm:tolerance,
    ...(edges?.length?{snap_points:cadSnapPoints(edges)}:{}),
    mesh:triangles.map(tri=>tri.map(p=>p.map((v,k)=>max[k]===min[k]?0:(v-min[k])/(max[k]-min[k]))))};
}
function componentEdges(cad,faceIds){
  const ids=new Set(faceIds),used=new Set();
  for(const face of cad.faces)if(ids.has(face.id))for(const edge of face.edges)used.add(edge);
  return cad.edges.filter(e=>used.has(e.id));
}
async function sceneFile(file,unit){
  if(/\.stl$/i.test(file.name))return [packSceneObject(file.name,readStl(await file.arrayBuffer(),unit),0)];
  const cad=await readWorkbenchCad(file);
  if(!CAM_VALIDATE_CAD(cad))throw Error("場景 CAD 格式無效。");
  const pending=new Set(cad.faces.map(f=>f.id)),byId=new Map(cad.faces.map(f=>[f.id,f])),result=[];
  for(const component of cad.components??[]){
    const mesh=[];
    for(const id of component.faces){
      if(!byId.has(id))throw Error("組立件缺少面 "+id);
      pending.delete(id);
      for(const tri of byId.get(id).triangles_mm)mesh.push(tri);
    }
    result.push(packSceneObject(file.name+" · "+component.id,mesh,cad.deflection_mm,component.bounds_mm,componentEdges(cad,component.faces)));
  }
  if(pending.size)result.push(packSceneObject(file.name,[...pending].flatMap(id=>byId.get(id).triangles_mm),cad.deflection_mm,result.length?undefined:cad.bounds_mm,componentEdges(cad,pending)));
  return result;
}
function fixtureScene(stage,inspector){
  const part=partDraft, staged=!!cadModel && cadModel!==part.cad;
  const cad=staged?cadModel:part.cad,objects=staged?[]:(part.scene_objects??[]);
  function ownScene(){
    part.tool_library_name??=(part.name+"刀庫").slice(0,100);
    part.project_post??=projectPost(part);
  }
  const add=el("input");add.type="file";add.multiple=true;add.accept=".stp,.step,.igs,.iges,.stl,.cad.json";add.hidden=true;add.setAttribute("aria-label","場景物件檔");
  const upload=projectButton(inspector,"加入治具或參考零件",()=>add.click());
  const unit=el("select"),unitLabel=el("label","STL 物件單位");
  choices(unit,{mm:"毫米",inch:"英吋"},"mm");unitLabel.append(unit);inspector.append(add,unitLabel);
  add.onchange=()=>loadFiles([...add.files]);
  stage.ondragover=e=>e.preventDefault();
  stage.ondrop=e=>{if(e.dataTransfer.files.length){e.preventDefault();e.stopPropagation();document.body.classList.remove("step-drag");loadFiles([...e.dataTransfer.files]);}};
  async function loadFiles(selected){
    if(!selected.length||upload.disabled)return;
    upload.disabled=true;
    try{
      const additions=[];
      for(const file of selected)additions.push(...await sceneFile(file,unit.value));
      if(!upload.isConnected || part!==partDraft)return;
      if(objects.length+additions.length>64)throw Error("每個工件最多 64 個場景物件。");
      ownScene();part.scene_objects=[...objects,...additions];sceneSelection=additions[0].id;
      partTicket++;render();note("已加入 "+additions.length+" 個物件，預設為治具。");
    }catch(e){if(upload.isConnected)note(e.message,true);}
    finally{upload.disabled=false;add.value="";}
  };
  const cfg=part.fixture_avoidance??{strategy:"lift",clearance_mm:2,safe_z_mm:5};
  const settings=el("form"),fields=el("div",undefined,"grid");
  function field(parent,title,input){const l=el("label",title);l.append(input);parent.append(l);return input;}
  function number(parent,title,v,lo,hi){const n=el("input");n.type="number";n.step="any";n.required=true;n.min=lo;n.max=hi;n.value=v;return field(parent,title,n);}
  settings.append(el("h3","自動避讓"),fields);
  const chuck=isLathe(part.machine.model);
  if(!staged&&!chuck&&CAM_VISES.length){
    // Keep the last choice across inspector redraws. The saved project owns
    // the actual positioned mesh, independent of the catalog or a local host.
    const last=sceneViseByPart.get(part);
    let preset=last?.preset??CAM_VISES[0];
    const box=el("section"),grid=el("div",undefined,"grid"),actions=el("div",undefined,"row");
    box.dataset.scene="vise";
    const model=field(grid,"虎鉗型號",el("select"));
    choices(model,Object.fromEntries(CAM_VISES.map(p=>[p.id,p.brand+" "+p.model])),preset.id);
    const opening=number(grid,"內鉗口開口 mm",last?.opening??preset.opening_mm,0,preset.mm.O);
    const info=el("small");
    function describe(){
      uiBind(info,"開口 0–{max} mm。STP 固定為 {gap} mm。鉗口中心線 X=0，固定面 Y=0，承靠面 Z={bed} mm，工作台 Z=0。",
        ()=>({max:preset.mm.O,gap:preset.opening_mm,bed:preset.mm.H}));
    }
    model.onchange=()=>{
      preset=CAM_VISES.find(p=>p.id===model.value);
      opening.max=preset.mm.O;opening.value=preset.opening_mm;
      describe();
    };
    describe();
    const insert=projectButton(actions,"加入虎鉗",async()=>{
      if(upload.disabled||!opening.reportValidity())return;
      if(objects.length+4>64)throw Error("每個工件最多 64 個場景物件。");
      const ticket=partTicket,gap=opening.valueAsNumber;
      upload.disabled=insert.disabled=model.disabled=opening.disabled=true;
      try{
        const parts=await viseSceneObjects(preset,gap);
        if(!insert.isConnected||part!==partDraft||ticket!==partTicket)return;
        if(parts.length!==4)throw Error("場景 CAD 格式無效。");
        // Each insertion gets its own group, even if two vises share a
        // model and opening. Stable object IDs survive renaming and reload.
        const group="vise-"+parts[0].id;
        parts.forEach((item,i)=>{item.id=group+"-"+i;});
        ownScene();part.scene_objects=[...objects,...parts];sceneSelection=parts[0].id;
        sceneViseByPart.set(part,{preset,opening:gap});
        partTicket++;render();note("已加入簡化虎鉗模型，請核對實際位置與避讓間隙。");
      }finally{upload.disabled=insert.disabled=model.disabled=opening.disabled=false;}
    });
    projectButton(actions,"下載虎鉗 STP",()=>downloadViseStep(preset));
    box.append(el("h3","虎鉗庫"),grid,info,actions);inspector.append(box);
  }
  const strategy=field(fields,"遇到治具時",el("select"));
  choices(strategy,chuck?{lift:"依裝夾方向沿 X 或 Z 退刀"}:{lift:"自動提刀越過",detour:"優先側繞，必要時提刀"},chuck?"lift":cfg.strategy);
  strategy.disabled=chuck;
  const margin=number(fields,"治具安全間距 mm",cfg.clearance_mm,0.01,1000),plane=number(fields,"避讓安全平面 Z（裝夾座標 mm）",cfg.safe_z_mm,-100000,100000);
  let recover;
  if (["xyza", "xyzac"].includes(part.machine.model)) {
    recover=el("input");recover.type="checkbox";recover.checked=cfg.recover_cuts===true;
    field(fields,"保留可安全重接的切削段",recover);
  }
  const apply=el("button","套用避讓設定");settings.append(apply);
  settings.onsubmit=e=>{
    e.preventDefault();
    part.fixture_avoidance={strategy:strategy.value,clearance_mm:+margin.value,safe_z_mm:+plane.value};
    if (recover?.checked) part.fixture_avoidance.recover_cuts=true;
    partTicket++;note("已套用工件的避讓設定。");
  };
  inspector.append(settings,settingGuide("fixture"),el("p",chuck
    ? "XYZC 車銑會檢查卡盤治具，依裝夾方向沿機床 +X 或 +Z 退刀重接。自動重接需要圓柱毛坯設定。"
    : "固定 XYZ 刀路可提刀或側繞。旋轉台沿機床 +Z 提刀，重接前需有明訂或匯入的毛坯。受治具遮住的切削會保留材料。"));
  if(staged)inspector.replaceChildren(el("p","目前是待套用的模型。定位後可返回加工幾何，建立工序或更新工件模型。"));
  const sceneFaces=objects.map(sceneFace);
  const solids=cad?.components??[],assembly=solids.length>1,facesById=new Map((cad?.faces??[]).map(f=>[f.id,f]));
  const solidMesh=s=>s.faces.flatMap(id=>facesById.get(id).triangles_mm);
  if(assembly){
    for(const solid of solids)sceneFaces.push({id:"primary-"+solid.id,surface:solid.id,triangles_mm:solidMesh(solid),rgb:[141,179,164]});
  }else if(cad)sceneFaces.unshift({id:"__workpiece",surface:cad.source,triangles_mm:cad.faces.flatMap(f=>f.triangles_mm),rgb:[141,179,164]});
  if(!sceneFaces.length){stage.append(el("p","加入 STEP、IGES、STL 或 .cad.json 物件，可一次選取多個檔案。"));return;}
  const combined={faces:sceneFaces,edges:[],deflection_mm:cad?.deflection_mm??0.05};
  if(!sceneFaces.some(f=>f.id===sceneSelection))sceneSelection=objects[0]?.id??sceneFaces[0].id;
  const viewer=el("section"),editor=el("section");stage.append(viewer);inspector.prepend(editor);
  let camera, pathControls, pathStatus, snap=null, editing=false;
  function place(kind, object, group=object?[object]:[]){
    const subject=sceneSelection,main=!object;
    const moving=f=>main?(assembly?f.id.startsWith("primary-"):f.id===subject):group.some(item=>item.id===f.id);
    const centre=assembly && main ? modelBounds(cad) : modelBounds({faces:sceneFaces.filter(moving)});
    const start=centre.lo.map((v,i)=>(v+centre.hi[i])/2);
    const originalFaces=sceneFaces.slice();
    editing=true;combined.edges=[];editor.replaceChildren();
    if(pathControls){pathControls.hidden=true;pathStatus.textContent="";}
    function restore(){
      snap=null;combined.faces=originalFaces;
    }
    function pointsFor(f,type){
      const item=objects.find(o=>o.id===f.id);
      if(type==="center")return meshSnapPoints(f,type);
      if(item?.snap_points)return item.snap_points[type].map(p=>scenePoint(item,p));
      if(!item && cad?.edges.length){
        const solid=solids.find(s=>"primary-"+s.id===f.id);
        return cadSnapPoints(solid?componentEdges(cad,solid.faces):cad.edges)[type];
      }
      return meshSnapPoints(f,type);
    }
    scenePlacementForm(editor,kind,start,{
      pick(request){
        restore();
        if(request){
          const faces=request.source?originalFaces.filter(moving):originalFaces;
          snap={points:uniqueScenePoints(faces.flatMap(f=>pointsFor(f,request.type))),pick:request.accept,
            construction:["circle","center"].includes(request.type)};
        }
        draw();return snap?.points.length??0;
      },
      preview(change){
        restore();
        combined.faces=originalFaces.map(f=>moving(f)
          ? {...f,triangles_mm:f.triangles_mm.map(t=>t.map(p=>scenePoint(change,p)))}:f);
        draw();
      },
      apply(change){
        if(main){
          const next=placedCad(cad,change);
          if(!CAM_VALIDATE_CAD(next))throw Error("定位超出 CAD 支援範圍。");
          if(!staged)part.cad=next;cadModel=next;cadRevision++;
        }else{
          const poses=group.map(item=>composeScenePose(change,item));
          if(poses.some(p=>p.offset_mm.some(n=>!Number.isFinite(n)||Math.abs(n)>100000)))throw Error("定位超出模型座標範圍。");
          group.forEach((item,i)=>Object.assign(item,poses[i]));
        }
        if(!staged){ownScene();partTicket++;}
        sceneCameraByPart.set(part,camera());render();note(staged?"已定位待套用模型。":"已套用定位，請重新檢查工序與治具避讓。");
      },
      cancel(){restore();editing=false;if(pathControls)pathControls.hidden=false;draw();properties();}
    });
    draw();
  }
  function properties(){
    editor.replaceChildren();const o=objects.find(x=>x.id===sceneSelection);
    const poseButtons=el("div",undefined,"row");editor.append(poseButtons);
    const prefix=o?.id.match(/^(vise-.+)-[0-3]$/)?.[1];
    if(prefix){
      const group=[0,1,2,3].map(i=>objects.find(item=>item.id===prefix+"-"+i));
      if(group.every(Boolean)){
        projectButton(poseButtons,"移動整組虎鉗",()=>place("move",o,group));
        projectButton(poseButtons,"旋轉整組虎鉗",()=>place("rotate",o,group));
      }
    }
    projectButton(poseButtons,assembly&&!o?"移動整個組立":"移動物件",()=>place("move",o));
    projectButton(poseButtons,assembly&&!o?"旋轉整個組立":"旋轉物件",()=>place("rotate",o));
    if(cad && !assembly && !o && !isLathe(part.machine.model))autoMachiningButton(poseButtons,cad);
    const index=solids.findIndex(s=>"primary-"+s.id===sceneSelection);
    if(assembly && index>=0 && !staged){
      editor.append(uiVerbatim(el("h3",cad.source+" · "+solids[index].id)));
      const split=projectButton(editor,"設為加工工件，其餘實體轉為治具",async()=>{
        if(!cad.exchange_base64)throw Error("請用本機工作台重新匯入原始組立檔。");
        if(objects.length+solids.length-1>64)throw Error("選取的組立超過 64 個治具上限。");
        const known=new Set(solids.flatMap(s=>s.faces));
        if(cad.faces.some(face=>!known.has(face.id)))throw Error("組立含獨立開放曲面，請分開匯入以保留其用途。");
        split.disabled=true;
        try{
          const bytes=Uint8Array.from(atob(cad.exchange_base64),c=>c.charCodeAt(0));
          const source=await readWorkbenchCad(new File([bytes],cad.source),index+1);
          if(!split.isConnected||partDraft!==part)return;
          const target=cad.exchange_placement?placedCad(source,cad.exchange_placement):source;
          const additions=solids.filter((_,i)=>i!==index).map(s=>packSceneObject(cad.source+" · "+s.id,solidMesh(s),cad.deflection_mm,s.bounds_mm,componentEdges(cad,s.faces)));
          ownScene();part.cad=target;cadModel=target;cadRevision++;part.scene_objects=[...objects,...additions];
          partTicket++;sceneSelection=additions[0].id;render();note("已獨立保存加工工件。其餘實體可逐一選取、調整治具或參考用途。");
        }finally{split.disabled=false;}
      });
      return;
    }
    if(!o){if(sceneSelection==="__workpiece")editor.append(el("h3","加工工件"),uiVerbatim(el("p",cad.source)));return;}
    const form=el("form"),grid=el("div",undefined,"grid");
    form.append(uiVerbatim(el("h3",o.name)),grid);editor.append(form);
    const name=field(grid,"物件名稱",el("input"));name.value=o.name;name.required=true;name.maxLength=128;
    const role=field(grid,"零件用途",el("select"));choices(role,{fixture:"治具 · 刀路自動避讓",reference:"參考零件 · 僅顯示"},o.role);
    const offset=o.offset_mm.map((v,k)=>number(grid,"模型 "+"XYZ"[k]+" 偏移 mm",v,-100000,100000));
    const apply=el("button","套用物件設定");form.append(apply);
    form.onsubmit=e=>{e.preventDefault();if(!name.value.trim())return;o.name=name.value.trim();o.role=role.value;o.offset_mm=offset.map(n=>+n.value);partTicket++;render();};
    projectButton(editor,"移除場景物件",()=>{part.scene_objects=objects.filter(x=>x!==o);partTicket++;render();});
  }
  function draw(){
    const orientation=camera?.()??sceneCameraByPart.get(part);viewer.replaceChildren();
    camera=cadPicker(viewer,combined,"objects",[sceneSelection],ids=>{if(!editing){sceneSelection=ids[0];properties();}},orientation,[],snap);
    if(editing)viewer.querySelector(".cad-records").disabled=true;
  }
  draw();properties();
  if(sceneCommand){const command=sceneCommand;sceneCommand=null;place(command,objects.find(o=>o.id===sceneSelection));}
  if(part.operations.length&&!staged){
    const controls=el("section"),op=field(controls,"預覽工序",el("select")),message=el("output");
    choices(op,Object.fromEntries(part.operations.map(o=>[o.id,o.id+" · "+CAM_METHODS.methods[o.job.method].label])),part.operations[0].id);
    const preview=projectButton(controls,"預覽治具避讓刀路",async()=>{
      const ticket=partTicket,id=op.value;preview.disabled=true;
      try{
        const report=await nativeCall("plan",part);
        if(ticket!==partTicket||editing||!preview.isConnected||id!==op.value)return;
        const r=report.operations.find(o=>o.id===id),setup=part.setups.find(s=>s.id===r.setup);
        const stats=r.plan.fixture_routing;
        const edges=[];
        function segment(a,b,link) {
          edges.push({id:"path-"+edges.length,curve:"line",rgb:link?[255,198,72]:[86,205,217],points_mm:[a,b]});
        }
        if(stats?.mode === "rotary_z" || stats?.mode === "chuck") {
          const trace=report.trace.filter(row=>row.op===id);
          const modelPoint=q=>setupToModel(setup,rotaryToolTipInSetup(part,setup,q));
          for(let i=1;i<trace.length;i++) {
            const a=trace[i-1].q,b=trace[i].q,link=trace[i].link_role==="fixture_avoidance";
            if(a.every((v,k)=>v===b[k]))continue;
            const count=Math.max(1,Math.ceil((Math.abs(a[3]-b[3])+Math.abs(a[4]-b[4]))/5));
            let last=modelPoint(a);
            for(let j=1;j<=count;j++) {
              const next=modelPoint(a.map((v,k)=>v+(b[k]-v)*j/count));
              segment(last,next,link);
              last=next;
            }
          }
          message.textContent=stats.mode === "chuck"
            ? uiText("黃色為卡盤治具避讓。X 退刀 {x} 段，Z 退刀 {z} 段，保留材料 {skipped} 個進給段。",
                {x:stats.radial_lifts,z:stats.axial_lifts,skipped:stats.skipped_cut_spans})
            : uiText("黃色為旋轉治具避讓。提刀 {lifts} 段，保留材料 {skipped} 個進給段。",{lifts:stats.lift_spans,skipped:stats.skipped_cut_spans});
          if (stats.recovered_cut_spans > 0)
            message.textContent += " " + uiText("已重接並保留 {count} 個進給段。",{count:stats.recovered_cut_spans});
        } else {
          if(r.plan.coordinates!=="XYZ")throw Error(uiText("這道工序沒有可預覽的治具避讓軌跡。"));
          const moves=r.plan.moves;
          for(let i=1;i<moves.length;i++)segment(setupToModel(setup,moves[i-1].xyz),setupToModel(setup,moves[i].xyz),moves[i].link_role==="fixture_avoidance");
          message.textContent=stats?"黃色為避讓段。提刀 "+stats.lift_spans+" 段，側繞 "+stats.detours+" 段，遮蔽切削 "+stats.skipped_cut_spans+" 段。":"目前工序未使用治具避讓。";
        }
        combined.edges=edges;
        draw();
      }catch(error){
        if(ticket===partTicket && preview.isConnected) message.textContent=uiText("無法預覽治具避讓：{error}",{error:error.message});
      }finally{preview.disabled=false;}
    });
    op.onchange=()=>{combined.edges=[];message.textContent="";draw();};
    pathControls=controls;pathStatus=message;controls.hidden=editing;
    controls.append(message);stage.insertBefore(controls,viewer);
    settings.addEventListener("submit",()=>{combined.edges=[];message.textContent="";draw();});
  }
}
