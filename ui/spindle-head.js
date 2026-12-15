// Dimensions are local to the attachment face. size_mm is either the two
// diameters of a frustum or the transverse width and depth of a box.
const spindleEnabled=spec=>!!spec && spec.enabled!==false;
function spindleSections(spec, base=0) {
  if(!spindleEnabled(spec))return [];
  let z=base+(spec?.setback_mm??0);
  return (spec?.sections??[]).map((s,i)=>{
    const [x,y]=s.offset_mm??[0,0], [a,b]=s.size_mm;
    const lo=z;
    z+=s.length_mm;
    return {lo,hi:z,x,y,a:a/2,b:b/2,round:s.shape==="round",index:i};
  });
}
const spindleSteel=[111,149,172], spindleRed=[238,69,52];
function spindleFaces(spec,base,tip,axes,id="spindle_head",hit=false){
  const color=hit?spindleRed:spindleSteel;
  return spindleSections(spec,base).map(({lo,hi,x,y,a,b,round})=>{
    const at=([u,v,z])=>tip.map((t,i)=>t+(x+u)*axes[0][i]+(y+v)*axes[1][i]+z*axes[2][i]);
    return round?twinRevolve(id,at([0,0,0]),axes,[[lo,a],[hi,b]],color)
      :twinBox(id,[-a,-b,lo],[a,b,hi],color,at);
  });
}
const millingHeads={live_axial_head:"端面銑削主軸",live_radial_head:"徑向銑削主軸"};
const spindleTitles={spindle_head:"刀具側主軸頭",headstock:"夾頭側主軸箱",...millingHeads};
const hasMillingSpindle=m=>["xzc","xyzc"].includes(m.model);
function toolHeadKey(machine,tool){
  const key=tool?.role+"_head";
  return hasMillingSpindle(machine)&&Object.hasOwn(millingHeads,key)&&spindleEnabled(machine[key])?key:"spindle_head";
}
const stationAxes=[[1,0,0],[0,1,0],[0,0,1]];
function stationToolAxes(tool){
  return ["turn","live_radial"].includes(tool.role)?[stationAxes[1],stationAxes[2],stationAxes[0]]:stationAxes;
}
const mapHeadVector=(axes,v)=>axes[0].map((_,i)=>axes[0][i]*v[0]+axes[1][i]*v[1]+axes[2][i]*v[2]);
// Machine station axes rotate with a front mount. Apply X, Y, Z rotations
// in station space, then express the result in the tool mesh's own basis.
function toolHeadPose(spec,tool,tip,axes){
  const radial=tool.role==="live_radial"||tool.role==="turn";
  const direction=spec?.axis??(radial?"+X":"+Z");
  const k="XYZ".indexOf(direction[1]);
  const orient=v=>{
    const q=v.slice();
    for(const [i,angle] of (spec?.rotation_deg??[]).entries()){
      const a=angle*Math.PI/180,c=Math.cos(a),s=Math.sin(a),u=(i+1)%3,w=(i+2)%3;
      [q[u],q[w]]=[q[u]*c-q[w]*s,q[u]*s+q[w]*c];
    }
    return q;
  };
  const toWorld=v=>mapHeadVector(axes,radial?[v[1],v[2],v[0]]:v);
  const basis=[1,2,3].map(j=>toWorld(orient(stationAxes[(k+j)%3].map(n=>j!==1 && direction[0]==="-"?-n:n))));
  const distance=spec?.reference==="tip"?0:tool.stickout_mm+tool.holder_length_mm;
  const origin=toWorld(spec?.position_mm??[0,0,0]).map((x,i)=>tip[i]+x+distance*axes[2][i]);
  return {origin,basis};
}
function toolHeadFaces(machine,tool,tip,axes,hits){
  const id=toolHeadKey(machine,tool),spec=machine[id];
  if(!spindleEnabled(spec))return [];
  const pose=toolHeadPose(spec,tool,tip,axes);
  return spindleFaces(spec,0,pose.origin,pose.basis,id,hits?.has(id));
}
function toolHeadFocus(spec,tool,index){
  const section=spindleSections(spec)[index];
  if(!section)return null;
  const pose=toolHeadPose(spec,tool,[0,0,0],stationAxes);
  const local=[section.x,section.y,(section.lo+section.hi)/2];
  const center=mapHeadVector(pose.basis,local).map((v,i)=>v+pose.origin[i]);
  return {...section,center};
}
function projectSpindleButton(host,part,stage){
  if(hasMillingSpindle(part.machine)||part.dual_channels)dualChannelButton(host,part);
  spindleButton(host,part.machine,updated=>{
    if(!CAM_VALIDATE_MACHINE(updated))throw Error(uiText("機台參數格式錯誤 ")+CAM_VALIDATE_MACHINE.errors[0].instancePath);
    const next={...part,machine:updated};
    const state=twinState.get(part);
    if(state?.ticket===partTicket)twinState.set(next,{...state,ticket:partTicket+1});
    if(stage==="cad")cadTwinMode=true;
    openPart(next,partSelected,stage);
  },false,part);
}
function spindleButton(host,machine,save,standalone=false,part=null){
  const button=el("button","主軸頭形狀");
  button.type="button";
  button.onclick=()=>{
    const state=twinState.get(part);
    state?.stop?.();
    spindleEditor(machine,save,standalone,part?.tools.find(t=>t.id===state?.tool)??part?.tools[0],part?.tools);
  };
  host.append(button);
}
function spindleEditor(machine,save,standalone,tool,tools=[]){
  const draft=structuredClone(machine), dialog=el("dialog",undefined,"spindle-editor");
  const form=el("form"), tabs=el("div",undefined,"row"), fields=el("div"), caption=el("p",undefined,"editor-hint");
  const title=el("h2","主軸頭形狀"), canvas=el("canvas"), controls=el("div",undefined,"row");
  const layout=el("div",undefined,"spindle-layout"), preview=el("div"), status=el("p",undefined,"error");
  canvas.width=760;canvas.height=520;
  canvas.setAttribute("aria-label",uiText("主軸頭尺寸預覽"));
  dialog.setAttribute("aria-label",uiText("主軸頭形狀"));
  status.setAttribute("role","alert");
  const model=el("div",undefined,"spindle-model"),legend=el("p",undefined,"editor-hint");
  model.setAttribute("aria-label",uiText("主軸頭立體預覽"));
  preview.append(model,legend,canvas,caption,el("p","依實機量測值設定。隱藏外形仍會檢查干涉。","editor-hint"));
  layout.append(preview,fields);
  form.append(title,tabs,layout,status,controls);dialog.append(form);
  let viewer=null;
  const libraryState={};
  let key=standalone?"headstock":"spindle_head", selected=0;
  function action(host,text,fn){
    const b=el("button",text);b.type="button";b.onclick=fn;host.append(b);return b;
  }
  function show(){
    status.textContent="";
    fields.replaceChildren();
    const saved=draft[key],spec=spindleEnabled(saved)?saved:null, fixed=key==="headstock";
    const milling=Object.hasOwn(millingHeads,key),role=key.slice(0,-5);
    const active=milling?(tool?.role===role?tool:tools.find(t=>t.role===role)):tool;
    const t=active??{role:milling?role:"flat",diameter_mm:10,stickout_mm:35,flute_mm:22,holder_diameter_mm:32,holder_length_mm:45};
    const axis=role==="live_radial"?"+X":"+Z";
    const poseText=el("output",undefined,"spindle-coordinates");
    for(const b of tabs.children)b.setAttribute("aria-pressed",String(b.value===key));
    const toggle=el("label",undefined,"row"), enable=el("input");
    enable.type="checkbox";enable.checked=!!spec;
    toggle.append(enable,el("strong",milling?"使用獨立銑削主軸":"啟用外形與干涉檢查"));fields.append(toggle);
    enable.onchange=()=>{
      if(!saved){
        const initial=milling && draft.spindle_head?structuredClone(draft.spindle_head):{setback_mm:0,sections:[{shape:"round",length_mm:30,size_mm:[50,50]}]};
        draft[key]=milling?{...initial,enabled:true,axis}:initial;
      }
      else saved.enabled=enable.checked;
      selected=0;show();
    };
    const paint=()=>{
      const profile=spec??(saved?{...saved,enabled:true}:null);
      const origin=[0,0,0],axes=milling?stationToolAxes(t):stationAxes;
      const pose=toolHeadPose(profile,t,origin,axes);
      if(milling){
        const xyz=v=>v.map(n=>Number(n.toFixed(3))).join(" / ");
        poseText.textContent=uiText("安裝基準相對刀尖")+" XYZ  "+xyz(pose.origin)+" mm\n"+uiText("主軸方向")+" XYZ  "+xyz(pose.basis[2]);
      }
      drawSpindleProfile(canvas,profile,selected);
      model.hidden=!viewer||!profile;
      legend.hidden=model.hidden;
      if(!model.hidden){
        const faces=spindleFaces(profile,0,fixed?origin:pose.origin,fixed?axes:pose.basis).map((face,index)=>({...face,index}));
        if(!fixed)faces.push(twinCutter(t,origin,axes,[224,178,89]),twinRevolve("holder",origin,axes,holderProfile(t),[159,174,187]));
        viewer.update(faces,selected,milling?{...pose,length:spindleSections(profile).at(-1).hi}:null);
        legend.textContent=(fixed?"":(active?active.id:uiText("示意刀具"))+" · ")+uiText("拖曳旋轉，滾輪縮放，點選外形段編輯。");
      }
    };
    caption.textContent=uiText(milling?"以刀位座標設定，外側安裝時 X、Y 隨刀座反向。姿態只影響外殼與干涉檢查，刀尖、刀柄與 NC 不變。":fixed?"從毛坯後端沿主軸負 Z 方向排列。":"從刀柄後端沿刀軸向機台排列，換刀時自動跟隨刀柄。");
    paint();
    if(!spec){
      if(milling){
        fields.append(el("p",spindleEnabled(draft.spindle_head)?"目前沿用刀具側主軸頭。啟用後可獨立設定軸向、位置和外形。":"目前未檢查此銑削主軸。啟用後可獨立設定軸向、位置和外形。","editor-hint"));
        return;
      }
      fields.append(el("p",saved?"已停用並保留尺寸。重新啟用後可編輯。":"啟用後可設定尺寸、套用範本或匯入 STEP / STL。","editor-hint"));
      return;
    }
    const sections=spec.sections, s=sections[selected];
    function numeric(parent,label,value,set,min=0.01){
      const wrap=el("label",label), input=el("input");
      input.type="number";input.min=min;input.max=10000;input.step="any";input.required=true;
      input.value=value;input.oninput=()=>{if(input.validity.valid){set(input.valueAsNumber);paint();}};
      wrap.append(input);parent.append(wrap);return input;
    }
    function valid(){return form.reportValidity();}
    if(milling){
      const config=el("div",undefined,"spindle-install"), row=el("div",undefined,"row");
      const reference=el("select"),direction=el("select");
      choices(reference,{holder:"刀柄後端",tip:"刀尖"},spec.reference??"holder");
      choices(direction,{"+X":"+X","-X":"−X","+Y":"+Y","-Y":"−Y","+Z":"+Z","-Z":"−Z"},spec.axis??axis);
      const refLabel=el("label","定位基準"),dirLabel=el("label","主軸軸向");
      refLabel.append(reference);dirLabel.append(direction);row.append(refLabel,dirLabel);
      reference.onchange=()=>{spec.reference=reference.value;paint();};
      direction.onchange=()=>{spec.axis=direction.value;paint();};
      action(row,"重設位置與角度",()=>{
        delete spec.reference;delete spec.position_mm;delete spec.rotation_deg;spec.axis=axis;show();
      });
      const grid=el("div",undefined,"grid");
      for(const [field,labels,max] of [["position_mm",["X 偏移 mm","Y 偏移 mm","Z 偏移 mm"],10000],["rotation_deg",["繞 X 旋轉 °","繞 Y 旋轉 °","繞 Z 旋轉 °"],360]]){
        labels.forEach((label,i)=>numeric(grid,label,spec[field]?.[i]??0,v=>(spec[field]??=[0,0,0])[i]=v,-max).max=max);
      }
      config.append(row,grid,poseText);
      fields.append(config);
    }
    const mount=el("div",undefined,"grid");
    fields.append(mount);
    numeric(mount,"起始退距 mm",spec.setback_mm??0,v=>spec.setback_mm=v,0);
    numeric(mount,"安全間距 mm",spec.clearance_mm??0,v=>spec.clearance_mm=v,0).max=1000;
    const list=el("div",undefined,"row spindle-steps");
    fields.append(list);
    sections.forEach((_,i)=>{
      const b=action(list,String(i+1),()=>{if(valid()){selected=i;show();}});
      b.setAttribute("aria-pressed",String(selected===i));
    });
    action(list,"新增段",()=>{
      if(!valid())return;
      sections.splice(selected+1,0,structuredClone(s));selected++;show();
    }).disabled=sections.length>=12;
    action(list,"刪除此段",()=>{sections.splice(selected,1);selected=Math.min(selected,sections.length-1);show();}).disabled=sections.length===1;
    const grid=el("div",undefined,"grid"), shape=el("select"), type=el("label","截面形狀");
    fields.append(grid);
    choices(shape,{round:"圓柱／錐台",box:"方形"},s.shape);
    type.append(shape);grid.append(type);
    shape.onchange=()=>{if(!valid()){shape.value=s.shape;return;}s.shape=shape.value;show();};
    numeric(grid,"段長 mm",s.length_mm,v=>s.length_mm=v);
    numeric(grid,s.shape==="round"?"前端直徑 mm":"寬度 mm",s.size_mm[0],v=>s.size_mm[0]=v);
    numeric(grid,s.shape==="round"?"後端直徑 mm":"厚度 mm",s.size_mm[1],v=>s.size_mm[1]=v);
    for(const [i,label] of ["橫向偏移 mm","縱向偏移 mm"].entries())
      numeric(grid,label,s.offset_mm?.[i]??0,v=>(s.offset_mm??=[0,0])[i]=v,-10000);
    const lib=el("div",undefined,"spindle-library");
    fields.append(lib);
    spindleLibrary(lib,action,spec,data=>{draft[key]=data;selected=0;show();},status,libraryState[key]??={});
  }
  function tab(id,text){
    const b=action(tabs,text,()=>{if(form.reportValidity()){key=id;selected=0;show();}});b.value=id;
  }
  if(!standalone)tab("spindle_head","刀具側主軸頭");
  if(!standalone && hasMillingSpindle(machine))for(const [id,title] of Object.entries(millingHeads))tab(id,title);
  if(standalone || isLathe(machine.model))tab("headstock","夾頭側主軸箱");
  action(controls,"取消",()=>dialog.close());
  const apply=el("button","套用主軸頭","primary");apply.type="submit";controls.append(apply);
  form.onsubmit=async ev=>{
    ev.preventDefault();
    try{await save(draft);dialog.close();}
    catch(e){status.textContent=e.message;}
  };
  dialog.onclose=()=>{viewer?.dispose();dialog.remove();};
  document.body.append(dialog);dialog.showModal();
  const choose=i=>{
    if(spindleEnabled(draft[key]) && form.reportValidity()){selected=i;show();}
  };
  canvas.onclick=e=>{
    const r=canvas.getBoundingClientRect(),x=(e.clientX-r.left)*380/r.width;
    const i=canvas.ranges?.findIndex(([a,b])=>x>=a&&x<=b);
    if(i>=0)choose(i);
  };
  try{viewer=CAM_VIEW.spindlePreview(model,choose,mountCoordinateAxes);}catch{model.hidden=true;}
  show();
}

// Matched side and end elevations share a scale and centerline.
function drawSpindleProfile(canvas,spec,selected){
  const g=canvas.getContext("2d"), rows=spindleSections(spec);
  g.setTransform(2,0,0,2,0,0);
  g.fillStyle="#182931";g.fillRect(0,0,380,260);
  g.font="13px system-ui";g.textAlign="center";g.fillStyle="#bbd0d7";
  canvas.ranges=[];
  if(!rows.length){g.fillText(uiText("尚未定義主軸頭"),190,134);return;}
  const length=rows.at(-1).hi;
  const radius=Math.max(...rows.map(s=>Math.max(Math.abs(s.x)+(s.round?Math.max(s.a,s.b):s.a),Math.abs(s.y)+(s.round?Math.max(s.a,s.b):s.b))));
  const k=Math.min(207/length,60/radius);
  g.fillText(uiText("側視"),123,27);g.fillText(uiText("端視"),302,27);
  for(const s of rows){
    const x=18+s.lo*k,w=(s.hi-s.lo)*k,cy=126-s.y*k;
    const a=(s.round?s.a:s.b)*k,b=s.b*k,r=Math.max(a,b);
    const gradient=g.createLinearGradient(0,cy-r,0,cy+r);
    canvas.ranges.push([x,x+w]);
    const active=s.index===selected;
    gradient.addColorStop(0,active?"#358b90":"#486572");gradient.addColorStop(.32,active?"#b8fff2":"#d8e4ea");
    gradient.addColorStop(1,active?"#28747b":"#314654");
    g.strokeStyle=active?"#6affde":"#8aa2b1";g.fillStyle=gradient;
    g.beginPath();g.moveTo(x,cy-a);g.lineTo(x+w,cy-b);g.lineTo(x+w,cy+b);g.lineTo(x,cy+a);g.closePath();g.fill();g.stroke();
    g.beginPath();
    if(s.round)g.arc(302+s.x*k,cy,r,0,2*Math.PI);
    else g.rect(302+(s.x-s.a)*k,cy-b,2*s.a*k,2*b);
    g.stroke();
  }
  g.strokeStyle="#fabb66";g.setLineDash([6,4]);g.beginPath();g.moveTo(8,126);g.lineTo(372,126);g.moveTo(302,55);g.lineTo(302,198);g.stroke();g.setLineDash([]);
  const s=rows[selected],[a,b]=canvas.ranges[selected];
  const fmt=n=>Number(n.toFixed(3));
  g.strokeStyle="#68edcd";g.fillStyle="#a3f4e5";
  g.beginPath();g.moveTo(a,192);g.lineTo(a,204);g.moveTo(a,198);g.lineTo(b,198);g.moveTo(b,192);g.lineTo(b,204);g.stroke();
  g.fillText(fmt(s.hi-s.lo)+" mm",Math.min(202,Math.max(38,(a+b)/2)),216);
  g.fillText((s.round?"Ø":"")+fmt(s.a*2)+(s.round?" → Ø":" × ")+fmt(s.b*2),302,216);
  g.fillStyle="#ffcf8c";g.textAlign="left";g.fillText("0 →",12,54);g.textAlign="center";
  g.fillStyle="#f0f5f8";g.fillText(uiText("總長 {n} mm",{n:Number(length.toFixed(3))}),123,233);
  g.fillText(uiText("第 {n} 段",{n:selected+1}),302,233);
}
