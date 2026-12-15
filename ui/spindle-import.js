// Center the transverse bounds on the attachment axis. Clip intersecting
// triangles to each slab before computing its box. No interpolation between
// sparse cross-sections, so shoulders and narrow protrusions are included.
function spindleEnvelope(objects,direction){
  const axis="XYZ".indexOf(direction.at(-1)),sign=direction.startsWith("-")?-1:1;
  const pad=Math.max(0,...objects.map(o=>o.tolerance_mm||0));
  const lo=[0,1,2].map(k=>Math.min(...objects.map(o=>o.min_mm[k])));
  const hi=[0,1,2].map(k=>Math.max(...objects.map(o=>o.max_mm[k])));
  const u=(axis+1)%3,v=(axis+2)%3;
  const origin=sign===1?lo[axis]:hi[axis];
  const point=p=>[p[u]-(lo[u]+hi[u])/2,sign*(p[v]-(lo[v]+hi[v])/2),sign*(p[axis]-origin)];
  const length=hi[axis]-lo[axis];
  if(!Number.isFinite(length)||length<.01)throw Error(uiText("模型軸向長度不足。"));
  const count=Math.min(12,Math.max(1,Math.floor(length/2))),step=length/count;
  const slabs=Array.from({length:count},()=>[Infinity,Infinity,-Infinity,-Infinity]);
  function clip(poly,z,dir){
    const out=[];
    let a=poly.at(-1);
    for(const b of poly){
      const keep=dir*(b[2]-z)>=0;
      if(keep!==(dir*(a[2]-z)>=0)){
        const t=(z-a[2])/(b[2]-a[2]);
        out.push([a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t,z]);
      }
      if(keep)out.push(b);
      a=b;
    }
    return out;
  }
  for(const obj of objects)for(const tri of sceneFace(obj).triangles_mm){
    const pts=tri.map(point),zs=pts.map(p=>p[2]);
    const start=Math.max(0,Math.ceil((Math.min(...zs)-pad)/step)-1),end=Math.min(count-1,Math.floor((Math.max(...zs)+pad)/step));
    for(let i=start;i<=end;i++){
      const bounds=slabs[i];
      for(const [x,y] of clip(clip(pts,i*step-pad,1),(i+1)*step+pad,-1)){
        bounds[0]=Math.min(bounds[0],x);bounds[1]=Math.min(bounds[1],y);
        bounds[2]=Math.max(bounds[2],x);bounds[3]=Math.max(bounds[3],y);
      }
    }
  }
  const sections=[];
  for(const bounds of slabs){
    if(!Number.isFinite(bounds[0])){
      // The profile schema has no internal gaps. Fill with the full envelope.
      const a=(hi[u]-lo[u])/2,b=(hi[v]-lo[v])/2;
      bounds.splice(0,4,-a,-b,a,b);
    }
    const dims=[0,1].map(k=>Math.max(.01,bounds[k+2]-bounds[k]+2*pad));
    const offset=[0,1].map(k=>(bounds[k]+bounds[k+2])/2);
    const prev=sections.at(-1);
    if(prev && dims.every((d,k)=>Math.abs(d-prev.size_mm[k])<1e-9 && Math.abs(offset[k]-prev.offset_mm[k])<1e-9)){
      prev.length_mm+=step;
    }else sections.push({shape:"box",length_mm:step,size_mm:dims,offset_mm:offset});
  }
  if(sections.some(s=>[s.length_mm,...s.size_mm,...s.offset_mm].some(n=>!Number.isFinite(n)||Math.abs(n)>10000)))
    throw Error(uiText("模型超出尺寸範圍，請確認單位。"));
  return {sections,clearance_mm:pad};
}

const spindlePresets=[
  ["圓柱",[{shape:"round",length_mm:60,size_mm:[80,80]}]],
  ["階梯錐台",[{shape:"round",length_mm:22,size_mm:[54,54]},{shape:"round",length_mm:40,size_mm:[54,96]},{shape:"round",length_mm:55,size_mm:[96,96]}]],
  ["方形主軸箱",[{shape:"round",length_mm:28,size_mm:[66,66]},{shape:"box",length_mm:110,size_mm:[120,150]}]]
];
function spindleLibrary(host,action,spec,load,status,state){
  const list=el("select"),name=el("input"),file=el("input"),axis=el("select"),units=el("select");
  const row=el("div",undefined,"row"),importRow=el("div",undefined,"row");
  const storeKey="open-jcam.spindle.v1";
  let saved=[];
  try{const data=JSON.parse(localStorage.getItem(storeKey));if(Array.isArray(data))saved=data;}catch{}
  const fail=e=>status.textContent=e.message;
  const commit=items=>{
    try{localStorage.setItem(storeKey,JSON.stringify(items));saved=items;refresh();return true;}
    catch{status.textContent=uiText("無法儲存，請允許本機儲存空間。");return false;}
  };
  name.placeholder=uiText("外形名稱");name.setAttribute("aria-label",name.placeholder);name.maxLength=48;
  list.setAttribute("aria-label",uiText("主軸頭範本"));
  name.value=state.name??"";
  name.oninput=()=>state.name=name.value;
  row.append(list);
  action(row,"載入範本",()=>{
    const i=list.selectedIndex;
    const data=i<spindlePresets.length?{...spec,sections:spindlePresets[i][1]}:saved[i-spindlePresets.length][1];
    // Shape templates never transfer a machine-specific mount.
    const {sections,setback_mm=0,clearance_mm=0}=data;
    load({...spec,sections:structuredClone(sections),setback_mm,clearance_mm});
  });
  row.append(name);
  action(row,"另存",()=>{
    const id=name.value.trim();
    if(!id || saved.some(([n])=>n===id)){status.textContent=uiText("請輸入未使用的外形名稱。");return;}
    if(!host.closest("form").reportValidity())return;
    const {sections,setback_mm,clearance_mm}=spec;
    if(commit([...saved,[id,structuredClone({sections,setback_mm,clearance_mm})]])){list.selectedIndex=list.options.length-1;list.onchange();status.textContent="";}
  });
  const remove=action(row,"移除範本",()=>{
    const i=list.selectedIndex-spindlePresets.length;
    if(i>=0)commit(saved.filter((_,k)=>k!==i));
  });
  list.onchange=()=>{
    state.index=list.selectedIndex;
    remove.disabled=list.selectedIndex<spindlePresets.length;
  };
  function refresh(){
    list.replaceChildren();
    for(const [label] of spindlePresets)list.append(el("option",label));
    for(const [id] of saved)list.append(uiVerbatim(el("option",id)));
    list.selectedIndex=Math.min(state.index??0,list.options.length-1);
    list.onchange();
  }
  refresh();
  axis.setAttribute("aria-label",uiText("模型軸向"));
  choices(axis,{"+Z":"+Z","-Z":"−Z","+X":"+X","-X":"−X","+Y":"+Y","-Y":"−Y"},state.axis??"+Z");
  axis.onchange=()=>state.axis=axis.value;
  choices(units,{mm:"STL mm",inch:"STL inch"},state.units??"mm");
  units.onchange=()=>state.units=units.value;
  units.setAttribute("aria-label",uiText("STL 單位"));
  file.type="file";file.hidden=true;file.accept=".stp,.step,.stl";
  importRow.append(axis,units,file);
  action(importRow,"匯入 STEP / STL",()=>file.click());
  file.onchange=async()=>{
    if(!file.files.length)return;
    const model=file.files[0],direction=axis.value;
    file.value="";
    const form=host.closest("form");
    const buttons=[...form.querySelectorAll("button,input,select")].filter(b=>!b.disabled && b.type!=="file");
    buttons.forEach(b=>b.disabled=true);
    status.textContent=uiText("正在讀取模型…");
    try{
      const data=spindleEnvelope(await sceneFile(model,units.value),direction);
      if(!host.isConnected)return;
      load({...spec,...data,clearance_mm:Math.max(data.clearance_mm,spec.clearance_mm??0)});
      status.textContent=uiText("已轉為方形分段包絡，請確認軸心、方向與安裝面。");
    }catch(e){fail(e);}
    finally{buttons.forEach(b=>b.disabled=false);}
  };
  host.append(row,importRow,el("p","範本尺寸為示例。匯入時以外框中心對軸，沿所選方向從近端分段。STEP 需本機引擎。","editor-hint"));
}
