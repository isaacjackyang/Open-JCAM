// A viewport mesh never replaces the source of CAM geometry or saved selections.
// Share the current mesh across picker rebuilds for this particular placement.
const cadDisplayStates=new WeakMap();
// Geometry is immutable for one CAD placement. Share topology and bounds
// between the selection, feature and measurement views without retaining it.
const cadDisplayGeometry=new WeakMap();
function cadDisplayData(model){
  let data=cadDisplayGeometry.get(model);
  if(data)return data;
  const lo=[Infinity,Infinity,Infinity],hi=[-Infinity,-Infinity,-Infinity];
  const neighbors=new Map();
  let count=0;
  for(const [i,f] of model.faces.entries()){
    for(const edge of f.edges??[]){
      if(!neighbors.has(edge))neighbors.set(edge,new Set());
      neighbors.get(edge).add(i);
    }
    count+=f.triangles_mm.length;
    for(const tri of f.triangles_mm)for(const pt of tri)for(let k=0;k<3;k++){
      lo[k]=Math.min(lo[k],pt[k]);hi[k]=Math.max(hi[k],pt[k]);
    }
  }
  data={lo,hi,count,neighbors};
  cadDisplayGeometry.set(model,data);
  return data;
}
const cadDetailLevels={
  auto:{scale:1},fast:{scale:.8,tolerance:.2},standard:{scale:1,tolerance:.05},
  high:{scale:1.5,tolerance:.01},ultra:{scale:2.5,tolerance:.002}
};
const cadTriangleCount=model=>model.faces.reduce((n,f)=>n+f.triangles_mm.length,0);

async function readDisplayMesh(cad,tolerance){
  const asset=cad.exchange_asset_sha256;
  const bytes=asset?[]:[Uint8Array.from(atob(cad.exchange_base64),c=>c.charCodeAt(0))];
  const file=new File(bytes,cad.kind==="iges_topology"?"view.igs":"view.step");
  const result=await readWorkbenchCad(file,0,asset,tolerance,true);
  // Index buffers are decoded against the original face/edge tables. Reject
  // a changed topology instead of guessing at an entity correspondence.
  if(result.sha256!==cad.sha256 || result.kind!==cad.kind ||
    result.faces.length!==cad.faces.length || result.edges.length!==cad.edges.length ||
    result.faces.some((f,i)=>f.id!==cad.faces[i].id || f.surface!==cad.faces[i].surface ||
      JSON.stringify(f.edges)!==JSON.stringify(cad.faces[i].edges)) ||
    result.edges.some((e,i)=>e.id!==cad.edges[i].id || e.curve!==cad.edges[i].curve))
    throw Error(uiText("顯示網格與原模型的面或邊不符，已保留原畫面。"));
  const mesh=cad.exchange_placement?placedCad(result,cad.exchange_placement):result;
  return {faces:mesh.faces,edges:mesh.edges,deflection_mm:mesh.deflection_mm,mesh:mesh.mesh};
}

// Uniform backing scale keeps the projected model, dimension lines and hit
// buffers aligned even on very wide displays. Cap total sampled pixels.
function cadDisplaySize(width,height,scale){
  const k=Math.min(scale,Math.sqrt(3200000/(width*height)),4096/width,4096/height);
  return [Math.max(1,Math.round(width*k)),Math.max(1,Math.round(height*k))];
}

function cadDetailBar(cad,viewport,onApply){
  const native=!!((cad.exchange_base64||cad.exchange_asset_sha256) &&
    document.querySelector('meta[name="axiscam-step"]') && !meshCad(cad));
  const state=cadDisplayStates.get(cad)??{mode:"auto",custom:native ? .01 : 2,model:cad,cache:new Map()};
  cadDisplayStates.set(cad,state);
  const bar=el("div",undefined,"precision-bar cad-detail");
  const label=el("label","顯示精細度"),mode=el("select");
  mode.setAttribute("aria-label","CAD 顯示精細度");
  choices(mode,precisionModes,state.mode);
  label.append(mode);
  const custom=el("input"),field=el("label",native?"弦差":"取樣");
  Object.assign(custom,{type:"number",step:"any",min:native?"0.001":"0.5",max:native?"1000":"3",value:String(state.custom),required:true});
  custom.setAttribute("aria-label",native?"顯示弦差 mm":"顯示取樣倍率");
  field.append(custom,native?" mm":" ×");
  const apply=el("button","套用"),status=el("output"),warning=el("span",undefined,"precision-note");
  apply.type="button";
  apply.setAttribute("aria-label","套用顯示精細度");
  status.setAttribute("aria-live","polite");
  status.title=native?"僅調整顯示網格，不更動加工用弦差與已選幾何。拖曳時暫用快速預覽。":
    "固定網格僅調整畫面取樣倍率，原始三角面維持不變。";
  bar.append(label,field,apply,status,warning);
  const tolerance=()=>mode.value==="custom"?custom.valueAsNumber:
    cadDetailLevels[mode.value].tolerance??cad.deflection_mm;
  const multiplier=(key,n)=>{
    if(key==="custom")return native?Math.max(1,Math.min(2.5,1.5*Math.sqrt(.01/n))):n;
    if(key==="auto")return Math.max(1,Math.min(devicePixelRatio||1,1.5));
    return cadDetailLevels[key].scale;
  };
  let busy=false,count=cadTriangleCount(state.model);
  function refresh(){
    const changed=mode.value!==state.mode || (mode.value==="custom" && custom.valueAsNumber!==state.custom);
    field.hidden=mode.value!=="custom";
    const invalid=!field.hidden&&!custom.validity.valid;
    mode.disabled=custom.disabled=busy;
    apply.disabled=busy||!changed||invalid;
    if(invalid){
      warning.textContent=uiText("數值範圍 {min} 至 {max}",{min:custom.min,max:custom.max});
      status.textContent="";
      return;
    }
    const tol=native?tolerance():null;
    const scale=multiplier(mode.value,custom.valueAsNumber);
    const w=viewport.clientWidth,h=viewport.clientHeight;
    const [nx,ny]=cadDisplaySize(w||800,h||510,scale);
    const info=[native?uiText("顯示弦差 {v} mm",{v:tol}):uiText("固定網格"),
      uiText("取樣 {k}×",{k:Number((ny/(h||510)).toFixed(2))}),
      uiText("緩衝區約 {mb} MB",{mb:(nx*ny*32/1048576).toFixed(1)})];
    if(!native || tol===state.model.deflection_mm){
      info.splice(1,0,uiText("{n} 個三角面",{n:count.toLocaleString()}));
      if(state.model.mesh?.triangles>count)info.push(uiText("簡化預覽"));
    }
    status.textContent=(changed?uiText("預計")+" · ":"")+info.join(" · ");
    warning.textContent=busy?uiText("重新計算中…"):"";
  }
  mode.onchange=custom.oninput=refresh;
  apply.onclick=async()=>{
    if(apply.disabled)return;
    busy=true;refresh();
    let error="";
    try{
      const tol=native?tolerance():cad.deflection_mm;
      let model=cad;
      if(native && tol!==cad.deflection_mm){
        model=state.cache.get(tol)??await readDisplayMesh(cad,tol);
        if(!bar.isConnected)return;
        // Keep at most two alternate meshes, one for very dense models.
        state.cache.delete(tol);
        const last=Array.from(state.cache.values()).pop();
        if(last && cadTriangleCount(last)+cadTriangleCount(model)>120000)state.cache.clear();
        state.cache.set(tol,model);
        if(state.cache.size>2)state.cache.delete(state.cache.keys().next().value);
      }
      state.mode=mode.value;
      if(mode.value==="custom")state.custom=custom.valueAsNumber;
      state.model=model;
      count=cadTriangleCount(model);
      onApply();
    }catch(e){error=e.message;}
    finally{busy=false;refresh();if(error)warning.textContent=error;}
  };
  refresh();
  function motionMesh(){
    let light=state.model,smallest=count;
    for(const model of [cad,...state.cache.values()]){
      const n=cadDisplayData(model).count;
      if(n<smallest){light=model;smallest=n;}
    }
    return light;
  }
  return {bar,state,refresh,motionMesh,scale:()=>multiplier(state.mode,state.custom)};
}
