// Work only on a copy. Geometry-changing operations produce independent
// sketches; no stale dimensions, topology or snap references survive.
function sketchModify(drawing,i,op,v=0,w=0,count=1) {
  const d=structuredClone(drawing);
  const fail=msg=>{throw Error(msg);};
  const add=(a,b,t=1)=>[a[0]+b[0]*t,a[1]+b[1]*t], sub=(a,b)=>add(a,b,-1);
  const len=a=>Math.hypot(...a), dist=(a,b)=>len(sub(a,b));
  const unit=d=>{if(len(d)<1e-6)fail("線段過短。");return d.map(x=>x/len(d));};
  const cross=(a,b)=>a[0]*b[1]-a[1]*b[0], normal=([x,y])=>[-y,x];
  const rotate=(p,r)=>add(p.map(x=>x*Math.cos(r)),normal(p),Math.sin(r));
  const valid=a=>{
    const g=sketchGeometry(a.shape,a.nodes,a.closed);
    if(a.kind==="region"&&a.shape!=="line"&&!g.closed)fail("加工範圍必須閉合。");
    return a;
  };
  const poly=(points,closed)=>valid({kind:d.kind,shape:"polyline",nodes:points,closed});
  const {points:p,closed}=sketchGeometry(d.shape,d.nodes,d.closed);
  const n=p.length, center=d.nodes[i];
  if(!center)fail("請選取節點。");
  const map=fn=>{
    if(d.shape==="rectangle" && ["rotate","polar"].includes(op))return poly(p.map(fn),true);
    return valid({kind:d.kind,shape:d.shape,nodes:d.nodes.map(fn),closed:d.closed});
  };
  if(op==="linear"||op==="polar"){
    if(!Number.isInteger(count)||count<2||count>64)fail("陣列數量需為 2 至 64。");
    if(op==="linear" ? Math.hypot(v,w)<1e-4 : Math.abs(v%360)<1e-6)fail("陣列間距或角度不可為零。");
    // Linear and polar copies include the original. Polar center = selected node.
    return [drawing,...Array.from({length:count-1},(_,k)=>map(q=>op==="linear"?add(q,[v,w],k+1):
      add(center,rotate(sub(q,center),v*Math.PI/180*(k+1)))))];
  }
  if(op==="move")return [map(q=>add(q,[v,w]))];
  if(op==="rotate")return [map(q=>add(center,rotate(sub(q,center),v*Math.PI/180)))];
  if(op==="mirrorX")return [map(([x,y])=>[x,2*center[1]-y])];
  if(op==="mirrorY")return [map(([x,y])=>[2*center[0]-x,y])];
  if(op==="scale"){
    if(!(v>0))fail("比例必須大於零。");
    return [map(q=>add(center,sub(q,center),v))];
  }
  if(op==="explode")return [poly(p,closed)];
  if(op==="reverse")return [poly(p.reverse(),closed)];
  if(op==="offset"){
    if(d.shape==="circle"){
      const [a,b]=d.nodes, r=dist(a,b)+v;
      if(r<=1e-4)fail("偏移後的半徑必須大於零。");
      return [map(q=>q===a?a:add(a,unit(sub(b,a)),r))];
    }
    if(closed&&p.reduce((s,a,j)=>s+cross(a,p[(j+1)%n]),0)>0)v=-v;
    const out=p.map((a,j)=>{
      const prev=p[(j+n-1)%n], next=p[(j+1)%n];
      const s=normal(unit(sub(a,prev))),t=normal(unit(sub(next,a)));
      if(!closed&&j===0)return add(a,t,v);
      if(!closed&&j===n-1)return add(a,s,v);
      const denom=1+s[0]*t[0]+s[1]*t[1];
      if(denom<.01)fail("偏移的尖角過小，請先倒角。");
      return add(a,add(s,t),v/denom);
    });
    // Refuse collapsed edges and self-intersections rather than emitting a
    // path that loops through the workpiece on a concave inside offset.
    for(let j=0;j<n-Number(!closed);j++){
      const a=out[j],b=out[(j+1)%n],u=sub(b,a),orig=sub(p[(j+1)%n],p[j]);
      if(u[0]*orig[0]+u[1]*orig[1]<1e-9)fail("偏移造成線段反轉或相交，請減少距離。");
      for(let k=j+2;k<n-Number(!closed);k++){
        if(j===0&&closed&&k===n-1)continue;
        const h=sub(out[k],a),z=sub(out[(k+1)%n],out[k]),det=cross(u,z);
        const s=cross(h,z)/det,t=cross(h,u)/det;
        if(s>=0&&s<=1&&t>=0&&t<=1)fail("偏移造成線段反轉或相交，請減少距離。");
      }
    }
    return [poly(out,closed)];
  }
  if(!["line","polyline"].includes(d.shape))fail("請先轉為折線，再選取節點。");
  if(op==="split"){
    if(closed)return [poly([...p.slice(i),...p.slice(0,i+1)],false)];
    if(i===0||i===n-1)fail("請選取中間節點。");
    return [poly(p.slice(0,i+1),false),poly(p.slice(i),false)];
  }
  if(op==="start"){
    if(!closed)fail("請先閉合輪廓。");
    return [poly([...p.slice(i),...p.slice(0,i)],true)];
  }
  if(!(v>0))fail("尺寸必須大於零。");
  if(op==="trim"||op==="extend"){
    if(closed||(i!==0&&i!==n-1))fail("請選取開放線的端點。");
    const next=i?n-2:1;
    if(op==="trim"&&v>=dist(p[i],p[next]))fail("修剪長度超過線段。");
    p[i]=add(p[i],unit(sub(p[next],p[i])),op==="trim"?v:-v);
    return [valid({kind:d.kind,shape:d.shape,nodes:p,closed})];
  }
  if(!closed&&(i===0||i===n-1))fail("請選取中間節點。");
  const a=p[(i+n-1)%n],b=p[i],c=p[(i+1)%n];
  const s=unit(sub(a,b)), t=unit(sub(c,b)), angle=Math.atan2(Math.abs(cross(s,t)),s[0]*t[0]+s[1]*t[1]);
  if(Math.abs(cross(s,t))<1e-7)fail("兩段線需形成夾角。");
  const setback=op==="fillet"?v/Math.tan(angle/2):v;
  if(setback>=Math.min(dist(a,b),dist(b,c))-1e-4)fail("尺寸超過相鄰線段。");
  const start=add(b,s,setback),end=add(b,t,setback);
  let corner=[start,end];
  if(op==="fillet"){
    const bisector=unit(add(s,t));
    const through=add(b,bisector,v*(1/Math.sin(angle/2)-1));
    corner=sketchGeometry("arc",[start,through,end]).points;
  }else if(op!=="chamfer")fail("不支援的編輯方式。");
  p.splice(i,1,...corner);
  return [poly(p,closed)];
}

// Chain unordered linework (including reversed CAD edges) at unique ends.
// Never bridge a gap outside tolerance or choose a branch at a junction.
function sketchJoin(paths,tolerance=.0001){
  const dist=(p,q)=>Math.hypot(q[0]-p[0],q[1]-p[1]);
  const src=paths.map(p=>p.map(q=>q.slice())), result=[];
  for(let n=0;n<src.length;n++){
    const path=src[n];
    if(!path)continue;
    for(let end=0;end<2;end++){
      path.reverse();
      while(dist(path[0],path.at(-1))>tolerance){
        const joins=[];
        for(let j=n+1;j<src.length;j++){
          const q=src[j];
          if(!q||dist(q[0],q.at(-1))<=tolerance)continue;
          if(dist(path.at(-1),q[0])<=tolerance)joins.push([j,false]);
          if(dist(path.at(-1),q.at(-1))<=tolerance)joins.push([j,true]);
        }
        if(joins.length!==1)break;
        const [id,flip]=joins[0], next=src[id];
        if(flip)next.reverse();
        if(path.length+next.length>8194)throw Error("路徑過長，請分段繪製。");
        path.push(...next.slice(1));src[id]=null;
      }
    }
    if(path.length>2&&dist(path[0],path.at(-1))<=tolerance)path[path.length-1]=path[0].slice();
    result.push(path);
  }
  return result;
}

function sketchSection(cad,setup,z,ids) {
  const wanted=new Set(ids),segments=new Map();
  let budget=250000;
  for(const f of cad.faces)if(!wanted.size||wanted.has(f.id)){
    for(const tri of f.triangles_mm){
      if(--budget<0)throw Error("剖面資料過多，請減少選取面。");
      const p=tri.map(a=>modelToSetup(setup,a)), hit=[];
      if(p.every(a=>Math.abs(a[2]-z)<1e-8))continue;
      for(let i=0;i<3;i++){
        const a=p[i],b=p[(i+1)%3];
        if(Math.abs(a[2]-z)<1e-8)hit.push(a.slice(0,2));
        else if((a[2]-z)*(b[2]-z)<0&&Math.abs(b[2]-z)>=1e-8)
          hit.push([0,1].map(k=>a[k]+(z-a[2])*(b[k]-a[k])/(b[2]-a[2])));
      }
      if(hit.length===2)segments.set(hit.map(a=>a.map(v=>v.toFixed(7)).join(",")).sort().join("/"),hit);
      if(segments.size>2500)throw Error("剖面資料過多，請減少選取面。");
    }
  }
  return sketchJoin([...segments.values()]);
}

function sketchEditPanels({host,region,button,field,label,read,change,cad,frame,faces,report,surface,trim5}){
  const panel=title=>{
    const details=el("details",undefined,"sketch-edit");
    details.append(el("summary",title));host.append(details);return details;
  };
  function select(parent,name,values,initial){
    const input=label(parent,name,el("select"));
    if(values)choices(input,values,initial??Object.keys(values)[0]);
    return input;
  }
  function numeric(f){
    if(!f.reportValidity())throw Error("請檢查數值範圍");
    return f.valueAsNumber;
  }
  const rules=panel("尺寸與約束"), summary=el("output"),list=el("div",undefined,"sketch-rule-list");
  rules.append(summary);
  const mode=select(rules,"約束類型",sketchRuleNames), refs={};
  refs.j=select(rules,"基準節點");
  refs.k=select(rules,"參考點 A");
  refs.l=select(rules,"參考點 B");
  const value=field(rules,"驅動尺寸",10,-30000,30000);
  const guide=el("p"),cmd=el("div",undefined,"sketch-controls");
  rules.append(guide,cmd,list);
  const bind=button(cmd,"加入約束",()=>{
    const {drawing,selected}=read();
    const d=structuredClone(drawing), type=mode.value, rule={type,i:selected};
    if(!d.nodes[selected])throw Error("請選取節點。");
    for(const key of sketchRuleRefs(type)){if(refs[key].value==="")throw Error("請選取節點。");rule[key]=Number(refs[key].value);}
    if(type==="fixed")rule.point=d.nodes[selected].slice();
    if(!value.parentElement.hidden)rule.value=numeric(value);
    const items=d.rules??=[];
    const existing=items.findIndex(r=>r.type===type&&r.i===selected&&r.j===rule.j&&r.k===rule.k&&r.l===rule.l);
    if(existing>=0)items[existing]=rule;else items.push(rule);
    sketchSolve(d);
    change(d,selected);
  });
  const free=button(cmd,"解除全部約束",()=>{
    const {drawing,selected}=read(),d=structuredClone(drawing);
    delete d.anchors;delete d.rules;
    change(d,selected);
  });
  function ruleUI(){
    const type=mode.value, fields=sketchRuleRefs(type);
    for(const [key,f] of Object.entries(refs))f.parentElement.hidden=!fields.includes(key);
    value.parentElement.hidden=!["distance","angle","radius","diameter","dx","dy"].includes(type);
    guide.textContent=uiText(type==="tangent"?"基準節點為切點，參考點 A 為圓心。":type==="midpoint"?"選取節點移至基準與參考點 A 的中點。":
      type==="symmetric"?"參考點 A、B 為對稱軸，將基準節點鏡射至選取節點。":
      "移動選取節點，基準點不動。距離以 mm、角度以度計。相同約束可再次套用以更新尺寸。");
  }
  mode.onchange=ruleUI;ruleUI();
  const mods=panel("編輯幾何"), operations={
    move:"平移",offset:"偏移",rotate:"旋轉",scale:"縮放",mirrorX:"水平軸鏡射",mirrorY:"垂直軸鏡射",
    reverse:"反向",start:"設為起點",explode:"轉為折線",fillet:"圓角",chamfer:"倒角",
    ...(!region?{trim:"修剪",extend:"延伸",split:"打斷",join:"合併端點",linear:"線性陣列",polar:"環形陣列"}:{})};
  const op=select(mods,"編輯方式",operations);
  const x=field(mods,"距離 (mm)",1,-20000,20000), y=field(mods,"ΔY (mm)",0,-20000,20000), n=field(mods,"總數量",3,2,64);
  const hint=el("p");mods.append(hint);
  function options(){
    const k=op.value;
    const labels={move:"ΔX (mm)",linear:"ΔX (mm)",rotate:"角度 (°)",polar:"角度 (°)",scale:"比例",fillet:"半徑 (mm)",join:"端點容差 (mm)"};
    const l=labels[k]??"距離 (mm)";
    x.parentElement.firstChild.textContent=uiText(l);x.setAttribute("aria-label",l);
    x.parentElement.hidden=["mirrorX","mirrorY","start","reverse","explode","split"].includes(k);
    y.parentElement.hidden=!["move","linear"].includes(k);
    n.parentElement.hidden=!["linear","polar"].includes(k);
    hint.textContent=uiText(k==="offset"?"閉合圖形正值向外，開放線正值向左。":
      k==="join"?"合併本次繪製中相接的路徑，最大容差 1 mm。":
      ["trim","extend"].includes(k)?"先選取開放折線的起點或終點。":
      ["fillet","chamfer","split","start"].includes(k)?"先轉為折線，再選擇要修改的節點。":
      "旋轉、鏡射及縮放以選取節點為中心。陣列各自建立草稿。");
  }
  op.onchange=()=>{x.value=({linear:10,rotate:90,polar:30,scale:2,join:.0001})[op.value]??1;options();};
  options();
  button(mods,"執行編輯",()=>{
    const {drawing,selected,extra}=read();
    if(drawing.rules?.length||drawing.anchors?.length)throw Error("請先解除全部約束，或復原後重新編輯。");
    const number=f=>f.parentElement.hidden?0:numeric(f);
    if(op.value==="join"){
      const tol=number(x);
      if(!(tol>=0&&tol<=1))throw Error("端點容差必須在 0 至 1 mm 內。");
      const paths=sketchJoin([drawing,...extra].map(sketchPolyline),tol);
      if(paths.length===extra.length+1)throw Error("沒有可合併的端點。");
      load(paths);return;
    }
    const [first,...rest]=sketchModify(drawing,selected,op.value,number(x),number(y),number(n));
    change(first,Math.min(first.nodes.length-1,selected),[...rest,...extra]);
  });
  const batch=el("div",undefined,"sketch-batch"), total=el("output");
  const pick=select(batch,"其他路徑");
  batch.prepend(total);
  button(batch,"切換編輯",()=>{
    const {drawing,extra}=read(), others=extra.slice(), index=+pick.value;
    others[index]=drawing;change(extra[index],0,others);
  });
  button(batch,"移除其他路徑",()=>{
    const {drawing,selected}=read();change(drawing,selected,[]);
  });
  if(!region)host.append(batch);
  function load(paths) {
    if(!paths.length)throw Error("沒有可用的線段。");
    if(region&&paths.length>1)throw Error("加工範圍只能使用一道閉合輪廓。");
    if(paths.length>128)throw Error("一次最多可建立 128 道草稿。");
    const all=paths.map(p=>{
      const closed=p.length>2&&Math.hypot(...p[0].map((v,i)=>v-p.at(-1)[i]))<1e-5;
      if(region&&!closed)throw Error("加工範圍必須閉合。");
      const nodes=sketchGeometry("freehand",closed?p.slice(0,-1):p,closed).points;
      return {kind:region?"region":"path",shape:"polyline",nodes,closed};
    });
    change(all[0],0,all.slice(1));
  }
  const source=panel(region?"擷取模型線":"擷取模型線與刻字");
  if(cad){
    const edges=select(source,"模型邊");
    edges.multiple=true;edges.size=4;
    for(const edge of cad.edges)edges.add(new Option(edge.id,edge.id));
    button(source,"擷取邊鏈",()=>{
      const keys=new Set([...edges.selectedOptions].map(o=>o.value));
      const items=cad.edges.filter(e=>keys.has(e.id));
      if(items.length>512)throw Error("請減少選取邊數。");
      load(sketchJoin(items.map(e=>e.points_mm.map(p=>modelToSetup(frame(),p).slice(0,2)))));
    });
    const z=field(source,"剖面 Z (mm)",0,-10000,10000);
    button(source,"擷取水平剖面",()=>load(sketchSection(cad,frame(),numeric(z),faces())));
  }
  if(!region)sketchEngravePanel({source,button,label,field,select,load,numeric,read,report,frame,cad,faces});
  else if(!cad)source.hidden=true;
  const projection=panel("進階投影與修邊");
  if(!region && cad){
    const method=select(projection,"投影轉換",{vector:"指定投影向量",normal:"曲面法線",nearest:"最近點",offset:"曲面側移"});
    const vector=["X","Y","Z"].map((name,i)=>field(projection,"投影 "+name,i===2?-1:0,-1000,1000));
    const z=field(projection,"原始 Z (mm)",0,-10000,10000);
    const width=field(projection,"曲面側移 (mm)",1,-1000,1000);
    const note=el("p");projection.append(note);
    function show(){
      const local=method.value==="vector";
      vector.forEach(f=>f.parentElement.hidden=!local);
      z.parentElement.hidden=local||method.value==="offset";
      width.parentElement.hidden=method.value!=="offset";
      note.textContent=uiText(local?"向量定義投影平面法向的反方向。平面通過裝夾原點，X 軸沿裝夾 X 投影，近乎平行時改用 Y。":
        method.value==="offset"?"按局部橫剖面的曲面弧長偏移，正值向左，負值向右。":"依原始 Z 每 0.25 mm 搜尋選面上的垂足或最近點。");
    }
    method.onchange=show;show();
    projection.append(el("p","轉換會取代目前單一草圖，可復原。刀軸仍為裝夾 Z，轉換後請檢查投影與刀路。"));
    button(projection,"轉換為投影折線",()=>{
      const {drawing,extra}=read();
      if(extra.length)throw Error("請先切換至單一路徑。");
      if(!faces().length)throw Error("請先選取要投影的曲面。");
      const path=sketchPolyline(drawing);
      const paths=method.value==="vector"?sketchVectorProject(cad,faces(),frame(),path,vector.map(numeric)):
        method.value==="offset"?sketchSurfaceOffset(cad,faces(),frame(),path,numeric(width)):
        sketchContactProject(cad,faces(),frame(),path,numeric(z),method.value==="normal");
      load(sketchAccessibleXY(cad,faces(),frame(),paths));
    });
    if(trim5){
      projection.append(el("p","依選面網格法線建立獨立的五軸平刀修邊草稿。請在工序檢查刀側、行程及干涉。"));
      const length=field(projection,"上下導線距離 (mm)",3,.01,1000);
      button(projection,"另建五軸修邊草稿",()=>trim5(numeric(length)));
    }
  }
  return function sync() {
    const {drawing:d,selected:i,extra}=read();
    projection.hidden=!surface();
    if(!region){
      batch.hidden=!extra.length;
      total.textContent=uiText("共 {count} 道草稿，青色虛線各自提刀。",{count:extra.length+1});
      pick.replaceChildren();
      extra.forEach((_,j)=>pick.add(new Option("#"+(j+2),String(j))));
    }
    for(const [k,f] of Object.entries(refs)){
      const cur=+f.value, reset=f.dataset.target!==String(i);
      f.dataset.target=String(i);f.replaceChildren();
      d.nodes.forEach((_,j)=>{if(i!==j)f.add(new Option("#"+(j+1),String(j)));});
      const prefer=k==="j"?(i>0?i-1:1):k==="k"?0:1;
      const want=reset?prefer:cur;
      if(want!==i&&d.nodes[want])f.value=String(want);
    }
    bind.disabled=i<0;
    free.disabled=!d.rules?.length&&!d.anchors?.length;
    try{
      const n=sketchSolve(structuredClone(d));
      summary.textContent=uiText("自由度 {count}",{count:n});
    }catch(e){summary.textContent=uiText(e.message);}
    list.replaceChildren();
    for(const key of ["anchors","rules"]){
      for(const [index,r] of (d[key]??[]).entries()){
        const row=el("div"), id=el("span");
        id.textContent="#"+(r.i+1)+" · "+(key==="anchors"?uiText(r.stale?"需重選":"模型吸附")+" "+r.edge:
          uiText(sketchRuleNames[r.type])+(r.value!=null?" "+r.value:"")+" "+sketchRuleRefs(r.type).map(k=>"#"+(r[k]+1)).join(" "));
        if(r.stale){rules.open=true;row.className="error";}
        row.append(uiVerbatim(id));
        actionRemove(row,key,index);
        list.append(row);
      }
    }
  };
  function actionRemove(row,key,index){
    button(row,"解除",()=>{
      const {drawing,selected}=read(),next=structuredClone(drawing);
      next[key].splice(index,1);
      if(!next[key].length)delete next[key];
      change(next,selected);
    });
  }
}
