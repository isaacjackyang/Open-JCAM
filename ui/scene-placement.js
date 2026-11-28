// A placement maps original model coordinates to the scene in millimetres.
const sceneIdentity = [[1,0,0],[0,1,0],[0,0,1]];
function sceneVector(rotation, p) {
  return rotation.map(row => row[0]*p[0] + row[1]*p[1] + row[2]*p[2]);
}
function scenePoint(pose, p) {
  return sceneVector(pose.rotation ?? sceneIdentity,p).map((v,i)=>v+pose.offset_mm[i]);
}
function composeScenePose(change, pose) {
  const old = pose.rotation ?? sceneIdentity;
  return {
    rotation: change.rotation.map(row => [0,1,2].map(k => row.reduce((s,v,i)=>s+v*old[i][k],0))),
    offset_mm: scenePoint(change,pose.offset_mm)
  };
}
function sceneRotation(axis, degrees, pivot) {
  const a = degrees*Math.PI/180, c=Math.cos(a), s=Math.sin(a);
  const rotation = {X:[[1,0,0],[0,c,-s],[0,s,c]],Y:[[c,0,s],[0,1,0],[-s,0,c]],Z:[[c,-s,0],[s,c,0],[0,0,1]]}[axis];
  const spun=sceneVector(rotation,pivot);
  return {rotation,offset_mm:pivot.map((v,k)=>v-spun[k])};
}
function placedBounds(bounds,change) {
  const corners=Array.from({length:8},(_,i)=>scenePoint(change,[0,1,2].map(k=>bounds[(i>>k)&1][k])));
  return [Math.min,Math.max].map(extreme=>[0,1,2].map(k=>extreme(...corners.map(p=>p[k]))));
}
function placedCad(cad, change) {
  const point=p=>scenePoint(change,p);
  const result={...cad,exchange_placement:composeScenePose(change,cad.exchange_placement??{offset_mm:[0,0,0]}),
    faces:cad.faces.map(f=>({...f,triangles_mm:f.triangles_mm.map(tri=>tri.map(point))})),
    edges:cad.edges.map(e=>({...e,points_mm:e.points_mm.map(point),...(e.circle?{circle:{...e.circle,
      center_mm:point(e.circle.center_mm),axis:sceneVector(change.rotation,e.circle.axis)}}:{})}))};
  function boundsFor(record) {
    if(!record.bounds_mm)return {};
    const original=record.exchange_bounds_mm ?? record.bounds_mm;
    return {exchange_bounds_mm:original,bounds_mm:placedBounds(original,result.exchange_placement)};
  }
  Object.assign(result,boundsFor(cad));
  if(cad.components)result.components=cad.components.map(c=>({...c,...boundsFor(c)}));
  return result;
}
function uniqueScenePoints(points) {
  return [...new Map(points.map(p=>[p.join(","),p])).values()];
}
function cadSnapPoints(edges) {
  const vertices=[], midpoints=[], centers=[];
  for(const e of edges){
    const p=e.points_mm;
    if(e.circle){centers.push(e.circle.center_mm);continue;}
    vertices.push(p[0],p[p.length-1]);
    if(p.length<2)continue;
    const lengths=p.slice(1).map((b,i)=>Math.hypot(...b.map((v,k)=>v-p[i][k])));
    let half=lengths.reduce((a,b)=>a+b,0)/2;
    for(let i=0;i<lengths.length;i++){
      if(lengths[i]>0 && half<=lengths[i]){
        midpoints.push(p[i].map((v,k)=>v+(p[i+1][k]-v)*half/lengths[i]));break;
      }
      half-=lengths[i];
    }
  }
  return {vertex:uniqueScenePoints(vertices),midpoint:uniqueScenePoints(midpoints),circle:uniqueScenePoints(centers)};
}
function meshSnapPoints(face, type) {
  if(type==="origin")return [[0,0,0]];
  if(type==="center"){
    const {lo,hi}=modelBounds({faces:[face]});return [lo.map((v,k)=>(v+hi[k])/2)];
  }
  if(type==="circle")return [];
  const points=new Map();
  for(const tri of face.triangles_mm)for(let i=0;i<3;i++){
    const p=type==="vertex"?tri[i]:tri[i].map((v,k)=>(v+tri[(i+1)%3][k])/2);
    points.set(p.join(","),p);
  }
  return [...points.values()];
}

// Edit a rigid change in model coordinates. Preview and point picking are transient.
function scenePlacementForm(host, kind, centre, {pick, preview, apply, cancel}) {
  const form=el("form"),grid=el("div",undefined,"grid"),status=el("p");
  const move=kind==="move";
  status.setAttribute("role","status");
  host.append(form);form.append(el("h3",move?"移動物件":"旋轉物件"),settingGuide("placement"),grid,status);
  function select(label,options,value){
    const l=el("label",label),input=el("select");choices(input,options,value);l.append(input);grid.append(l);return input;
  }
  const method=move?select("移動方式",{delta:"輸入 XYZ 位移",points:"基準點對齊目標點"},"delta"):null;
  const axis=move?null:select("旋轉軸",{X:"模型 X 軸",Y:"模型 Y 軸",Z:"模型 Z 軸"},"Z");
  const snapType=select("鎖點類型",{vertex:"端點／網格頂點",midpoint:"邊中點",circle:"圓心",center:"物件中心",origin:"模型原點"},"vertex");
  const fields=el("div");form.append(fields);
  function numeric(label,value,parent){
    const l=el("label",label),n=el("input");n.type="number";n.step="any";n.required=true;n.value=value;l.append(n);parent.append(l);return n;
  }
  function coords(title,initial,point){
    const box=el("fieldset"),row=el("div",undefined,"grid");box.append(el("legend",title),row);fields.append(box);
    const inputs=initial.map((v,i)=>numeric(title+" "+"XYZ"[i]+" mm",v,row));
    const c={box,inputs,title,point,read:()=>inputs.map(n=>n.valueAsNumber),set:p=>inputs.forEach((n,i)=>{n.value=p[i];})};
    if(point)uiBind(projectButton(box,"",()=>startPick(c)),"點選{point}",()=>({point:uiText(title)}));
    return c;
  }
  const base=move?coords("基準點",centre,"source"):null;
  const dest=move?coords("目標點",centre,"target"):null;
  const delta=move?coords("位移",[0,0,0]):null;
  const pivot=move?null:coords("旋轉中心",centre,"pivot");
  const angle=move?null:numeric("旋轉角度 °",90,grid);
  if(angle)fields.append(el("p","正角度遵循右手定則。"));
  let active=null;
  function stopPick(){
    active=null;pick(null);status.textContent="";
  }
  function startPick(field){
    active=field;
    if(snapType.value==="origin"){accept([0,0,0]);return;}
    const count=pick({type:snapType.value,source:field.point==="source",accept});
    status.textContent=count?"請在模型上點選"+field.title+"。":"此幾何沒有這類鎖點，請改選其他類型或輸入座標。";
  }
  function accept(p){
    const field=active;field.set(p);
    if(field===base && snapType.value!=="origin"){startPick(dest);return;}
    stopPick();status.textContent=field.title+"已鎖定。";
  }
  snapType.onchange=()=>{if(active)startPick(active);};
  function showFields(){
    if(!move)return;
    const points=method.value==="points";
    for(const [f,show] of [[delta,!points],[base,points],[dest,points]]){
      f.box.hidden=!show;f.box.disabled=!show;
    }
    snapType.parentElement.hidden=!points;
  }
  if(method)method.onchange=()=>{stopPick();showFields();if(method.value==="points")startPick(base);};
  showFields();
  function change(){
    if(move){
      const a=base.read();
      return {rotation:sceneIdentity,offset_mm:method.value==="points"?dest.read().map((v,i)=>v-a[i]):delta.read()};
    }
    return sceneRotation(axis.value,angle.valueAsNumber,pivot.read());
  }
  const actions=el("div",undefined,"row");form.append(actions);
  projectButton(actions,"預覽定位",()=>{if(form.reportValidity()){active=null;preview(change());status.textContent="定位預覽";}});
  const commit=el("button","套用定位","primary");commit.type="submit";actions.append(commit);
  form.onsubmit=e=>{e.preventDefault();try{apply(change());}catch(error){status.textContent=error.message;}};
  projectButton(actions,"取消定位",cancel);
  form.oninput=e=>{if(e.target.type==="number"){stopPick();}};
}
