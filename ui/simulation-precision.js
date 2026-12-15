// All pitches are in mm. A choice belongs to a playback, never to the CAM
// project, the imported rest stock, or the NC program.
const precisionModes = {auto:"自動",fast:"快速",standard:"標準",high:"高精度",ultra:"極高精度",custom:"自訂"};
const precisionRatio = {fast:.06,standard:.25,high:.58,ultra:1};
const gridProduct = shape => shape.reduce((a,b)=>a*b,1);

function replayGrid(stock, voxels, chuck, steps) {
  if (voxels) {
    const span=voxels.hi.map((v,i)=>v-voxels.lo[i]);
    if(chuck)span.splice(0,3,2*chuck.radius_mm,2*chuck.radius_mm,chuck.length_mm);
    return {kind:chuck?"chuck":"volume",span,shape:voxels.size,cell:voxels.cell,steps};
  }
  if (!stock) return null;
  const [lo,hi]=stock.bounds_mm;
  return {kind:"surface",span:[hi[0]-lo[0],hi[1]-lo[1]],shape:[stock.nx,stock.ny],cell:stock.cell_mm,steps,
    changesPerCell:stock.frames.reduce((n,f)=>n+f[2].length/2,0)/(stock.nx*stock.ny)};
}

function latheGrid(job,result) {
  const playback=result.simulation.playback;
  return {kind:"lathe",span:[job.stock.length_mm,job.stock.od_mm/2],
    shape:[playback.initial.length],cell:[playback.pitch_mm],steps:result.operations.reduce((n,o)=>n+o.moves.length,0)};
}

// Search on integer grid counts, including the partial cell at each edge.
// A chuck uses two radial half-grids and an independent axial subdivision.
function precisionGrid(source,mode,custom) {
  const {kind,span}=source;
  const level=precisionRatio[mode]??1;
  const length=Math.max(...span);
  if(kind==="lathe"){
    const min=Math.max(.001,length/12000);
    const requested=mode==="custom"?custom:length/({fast:640,standard:1600,high:4000,ultra:10000}[mode]);
    const pitch=Math.max(min,Math.min(1,requested));
    return {...source,pitch,shape:[Math.ceil(span[0]/pitch)+2],cell:[pitch],limited:pitch!==requested};
  }
  const chuck=kind==="chuck";
  const limit=Math.floor((kind==="surface"?250000:1500000)*level);
  const grid=p=>{
    if(!chuck)return span.map(d=>Math.ceil(d/p));
    const r=Math.max(2,Math.ceil(span[0]/(2*p)));
    return [2*r,2*r,Math.max(2,Math.ceil(span[2]/p))];
  };
  const fits=p=>{
    const s=grid(p);
    return gridProduct(s)<=limit && (!chuck || (s[0]<=512 && s[2]<=256));
  };
  const requested=mode==="custom"?custom:.001;
  let pitch=requested;
  if(!fits(pitch)){
    let low=pitch,high=Math.max(length,pitch);
    for(let i=0;i<48;i++){
      const mid=(low+high)/2;
      if(fits(mid))high=mid;else low=mid;
    }
    pitch=high*(1+1e-12);
  }
  const shape=grid(pitch),cell=shape.map((n,i)=>span[i]/n);
  return {...source,shape,cell,pitch,limited:mode==="custom" && pitch>requested,
    grid:chuck?[shape[0]/2,shape[2]]:undefined};
}

// Approximate working buffers, not process RSS. Include CPU/GPU copies of
// the mesh, cell owners and replay data. Surface complexity varies by part.
function precisionCost({kind,shape,steps,changesPerCell}) {
  const [x,y,z]=shape,n=gridProduct(shape);
  let bytes,ratio;
  if(kind==="lathe"){
    // The lathe merges straight spans. Allow one 128-segment band per
    // eight stations for the two vertex/index buffers and the section.
    bytes=n*(320+2*128*(2*9*4+6*4)/8);
    ratio=n/12000;
  }else if(kind==="surface"){
    bytes=n*(2*(9*6*4+24*4)+96+changesPerCell*16);
    ratio=Math.max(n/250000,n*changesPerCell/1800000);
  }else{
    bytes=n*32+2*(x*y+y*z+z*x)*2*(4*9*4+6*2);
    ratio=n/1500000;
  }
  const weight=ratio*Math.max(1,Math.sqrt(steps/300));
  return {mb:Math.max(.1,bytes/1048576).toFixed(1),
    load:weight<.15?"低":weight<.5?"中":weight<.85?"高":"極高"};
}

function precisionBar(current,setting,onApply,locked=false) {
  const bar=el("div",undefined,"precision-bar");
  const label=el("label","模擬精度"),mode=el("select");
  mode.setAttribute("aria-label","模擬精度");
  const active=setting?.mode??"auto";
  choices(mode,precisionModes,active);
  label.append(mode);
  const field=el("label"),pitch=el("input");
  Object.assign(pitch,{type:"number",min:"0.001",max:current.kind==="lathe"?"1":"100",step:"any",
    required:true,value:String(setting?.custom??.01)});
  pitch.setAttribute("aria-label","自訂格距 mm");
  field.append(pitch," mm");
  const actual=el("span"),estimate=el("output"),apply=el("button","套用精度");
  const warning=el("span",undefined,"precision-note");
  apply.type="button";
  estimate.setAttribute("aria-live","polite");
  estimate.title="依網格、顯示緩衝區與刀位數估算，實際資源需求依工件形狀而異。";
  const format=g=>g.cell.map(v=>Number(v.toFixed(5))).join(" × ")+" mm";
  actual.textContent=uiText("實際格距 {cell}",{cell:format(current)});
  actual.title=current.shape.join(" × ");
  bar.append(label,field,apply,actual,estimate,warning);
  const auto=setting?.auto??current;
  let selected;
  function refresh() {
    const custom=mode.value==="custom";
    field.hidden=!custom;
    const changed=mode.value!==active || (custom && pitch.valueAsNumber!==setting?.custom);
    const invalid=custom && !pitch.validity.valid;
    mode.disabled=locked;
    apply.disabled=locked||invalid||!changed;
    if(invalid){
      estimate.textContent="";
      warning.textContent=uiText("請輸入 {min} 至 {max} mm",{min:pitch.min,max:pitch.max});
      return;
    }
    selected=!changed?current:mode.value==="auto"?auto:precisionGrid(current,mode.value,pitch.valueAsNumber);
    const {mb,load}=precisionCost(selected);
    const target=changed?uiText("預計格距 {cell}",{cell:format(selected)})+" · ":"";
    estimate.textContent=target+uiText("預估記憶體 {mb} MB · 運算負荷 {level}",{mb,level:uiText(load)});
    estimate.dataset.level=load;
    warning.textContent=locked?uiText("匯入剩料固定格距"):selected.limited?uiText("已依網格上限調整"):"";
  }
  mode.onchange=pitch.oninput=refresh;
  apply.onclick=async()=>{
    if(apply.disabled)return;
    mode.disabled=pitch.disabled=apply.disabled=true;
    warning.textContent=uiText("重新計算中…");
    const choice={mode:mode.value,custom:pitch.valueAsNumber||.01,auto,target:selected};
    try{await onApply(choice);}
    catch(e){
      pitch.disabled=false;
      refresh();
      warning.textContent=/budget|workload|excessive loop|increase grid pitch/.test(e.message)
        ?uiText("超出運算上限，請調低精度。已保留原模擬。"):e.message;
    }
  };
  refresh();
  return bar;
}

function precisionRequest(choice) {
  if(!choice || choice.mode==="auto")return {};
  const {grid,pitch}=choice.target;
  return grid?{preview_grid:grid}:{preview_pitch_mm:pitch};
}

async function precisionHistory(part,choice,onProgress) {
  const request={project:part,...precisionRequest(choice)};
  try{return await nativeCall("stock-history",{...request,playback:true},onProgress);}
  catch(e){
    if(!/budget|workload|excessive loop/.test(e.message))throw e;
    const stock=await nativeCall("stock-history",request,onProgress);
    stock.coarsePlayback=true;
    return stock;
  }
}
