// Topology is evaluated only when a selection command is used. Group IDs
// are scoped to the CAD revision and face/edge domain, never reused by name.
function sketchSelectGroup(cad,rows,faces,selected,command,angle,up) {
  const ids=new Set(selected), seed=rows.find(r=>ids.has(r.id));
  if(command==="clear")return [];
  if(command==="invert")return rows.filter(r=>!ids.has(r.id)).map(r=>r.id);
  if(command==="all")return rows.map(r=>r.id);
  const cos=Math.cos(angle*Math.PI/180);
  const add=check=>rows.filter(check).map(r=>r.id);
  const normal=([a,b,c])=>mUnit(mCross(mSub(b,a),mSub(c,a)));
  const flat=f=>{
    const n=normal(f.triangles_mm[0]);
    return n&&f.triangles_mm.every(t=>Math.abs(mDot(normal(t)??[0,0,0],n))>.999999)?n:null;
  };
  if(["flat","wall","slope"].includes(command))return add(f=>{
    if(!f.triangles_mm.length)return false;
    const n=flat(f);
    if(!n)return false;
    const c=Math.abs(mDot(n,up)),v=Math.sin(angle*Math.PI/180);
    return command==="flat"?c>=cos:command==="wall"?c<=v:c<cos&&c>v;
  });
  if(!seed)throw Error("請先選取一個基準面或邊。");
  if(command==="similar"){
    const n=seed.triangles_mm.length&&flat(seed);
    if(!n)throw Error("請先選取平面。");
    return add(f=>f.triangles_mm.length&&Math.abs(mDot(n,flat(f)??[0,0,0]))>=cos);
  }
  if(command==="radius"){
    if(!seed.circle)throw Error("請先選取圓邊。");
    return add(e=>e.circle&&Math.abs(e.circle.radius_mm-seed.circle.radius_mm)<1e-5);
  }
  const edges=new Map(cad.edges.map(e=>[e.id,e]));
  const endpoints=e=>[e.points_mm[0],e.points_mm.at(-1)].map(p=>p.map(x=>Math.round(x*1e6)).join(","));
  const keys=r=>faces?r.edges??[]:endpoints(r);
  const incident=new Map();
  for(const r of rows)for(const key of keys(r)){
    if(!incident.has(key))incident.set(key,[]);
    incident.get(key).push(r);
  }
  function direction(r,key){
    if(!faces){
      const pts=r.points_mm;
      return mUnit(endpoints(r)[0]===key?mSub(pts[1],pts[0]):mSub(pts.at(-2),pts.at(-1)));
    }
    // Compare normals at the middle of the shared edge, not averaged
    // normals of the faces (a full cylindrical face can average to zero).
    const pts=edges.get(key)?.points_mm;
    if(!pts)return null;
    const i=Math.floor(pts.length/2), mid=mLerp(pts[i-1]??pts[i],pts[i],.5);
    let nearest=Infinity, n=null;
    for(const t of r.triangles_mm){
      const d=pointTriangle3(mid,...t);
      if(d<nearest){nearest=d;n=normal(t);}
    }
    return n;
  }
  const todo=rows.filter(r=>ids.has(r.id));
  let budget=1000000;
  for(let i=0;i<todo.length;i++){
    const r=todo[i];
    for(const key of keys(r)){
      const choices=incident.get(key);
      if(!faces&&choices.length>2)continue; // stop at ambiguous branches
      for(const neighbor of choices){
        if(--budget<0)throw Error("選取資料過多，請縮小範圍。");
        if(ids.has(neighbor.id))continue;
        if(command==="tangent"){
          budget-=faces?r.triangles_mm.length+neighbor.triangles_mm.length:0;
          if(budget<0)throw Error("選取資料過多，請縮小範圍。");
          const a=direction(r,key),b=direction(neighbor,key);
          if(!a||!b||Math.abs(mDot(a,b))<cos)continue;
        }
        ids.add(neighbor.id);todo.push(neighbor);
      }
    }
  }
  return [...ids];
}

function sketchSelectMenu(bar,cad,rows,faces,read,apply,up,visibility) {
  const open=projectButton(bar,"智慧選取",()=>{
    const box=el("dialog",undefined,"sketch-select-dialog");
    box.setAttribute("aria-label","智慧選取");
    const keys=new Set(rows.map(r=>r.id));
    const header=el("header"), group=el("div"), controls=el("div"), name=el("input"), saved=el("select");
    const angle=el("input"), angleLabel=el("label","角度容差 (°)"), text=el("p"), result=el("output");
    const message=(msg,error=false)=>{text.textContent=uiText(msg);text.classList.toggle("error",error);};
    const action=(parent,title,fn)=>projectButton(parent,title,()=>{
      try{fn();}catch(e){message(e.message,true);}
    });
    const key="open-jcam.groups."+cad.sha256+"."+cad.deflection_mm+"."+(faces?"faces":"edges");
    const groups=new Map();
    try{for(const [label,ids] of JSON.parse(localStorage.getItem(key)??"[]"))
      if(typeof label==="string"&&Array.isArray(ids)&&ids.length&&ids.every(id=>keys.has(id)))groups.set(label,ids);}catch{}
    const reload=()=>{
      saved.replaceChildren();
      for(const id of groups.keys())saved.add(new Option(id,id));
      saved.disabled=!groups.size;
    };
    const persist=()=>{localStorage.setItem(key,JSON.stringify([...groups]));reload();};
    const update=ids=>{apply(ids);box.close();};
    header.append(el("h2","智慧選取"),result);
    result.textContent=uiText("已選 {count} 項",{count:read().length});
    action(header,"關閉",()=>box.close());
    angle.type="number";angle.min="0";angle.max="45";angle.step="any";angle.value="5";angle.required=true;
    angleLabel.append(angle);
    box.append(header,el("p",faces?"從已選的面擴選，或依裝夾軸篩選平面。相切以共邊中段網格法向近似。":"從指定邊延伸至分岔點，或選取與基準圓同半徑的邊。"),angleLabel,group);
    const options={connected:faces?"相連面":"連續邊鏈",tangent:faces?"相切面":"相切邊鏈",
      ...(faces?{similar:"平行面",flat:"水平面",wall:"垂直面",slope:"斜面"}:{radius:"相同半徑"}),
      all:"全選",invert:"反選",clear:"清空選取"};
    for(const [cmd,label] of Object.entries(options))action(group,label,()=>{
      if(!angle.reportValidity())return;
      const ids=sketchSelectGroup(cad,rows,faces,read(),cmd,angle.valueAsNumber,up);
      if(!ids.length&&cmd!=="clear"&&cmd!=="invert")throw Error("找不到符合條件的幾何。");
      update(ids);
    });
    if(faces){
      for(const [cmd,label] of [["isolate","隔離選面"],["hide","隱藏選面"],["all","顯示全部面"]])
        action(controls,label,()=>{visibility(cmd);box.close();});
      box.append(controls);
    }
    const line=el("div"), manage=el("div");
    name.maxLength=48;name.placeholder=uiText("群組名稱");name.setAttribute("aria-label","群組名稱");
    saved.setAttribute("aria-label","選取群組");
    line.append(name);manage.append(saved);
    action(line,"儲存選取",()=>{
      const id=name.value.trim(),ids=read();
      if(!id||!ids.length)throw Error("請選取幾何並輸入群組名稱。");
      if(groups.has(id))throw Error("群組名稱已存在。");
      groups.set(id,ids);persist();saved.value=id;name.value="";message("已儲存至本機。");
    });
    action(manage,"載入選取",()=>{if(groups.has(saved.value))update(groups.get(saved.value));});
    action(manage,"刪除群組",()=>{if(groups.delete(saved.value)){persist();message("群組已刪除。");}});
    reload();
    box.append(el("h3","本機選取群組"),line,manage,text);
    box.onclose=()=>box.remove();
    document.body.append(box);box.showModal();
  });
  return open;
}
