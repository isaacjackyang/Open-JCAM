// Only a geometry trial. No NC, controller command or modified workpiece
// can leave this preview. Native pocket plans can include additional layers.
async function factoryMachiningTrial(path,call=nativeCall){
  if(!path?.job)throw Error("清角採用前刀掃掠差集，無獨立的原生工法。");
  const result=await call("plan",structuredClone(path.job));
  if(result?.coordinates!=="XYZ"||result.method!==path.job.method||result.machine!=="xyz"||
     !Array.isArray(result.moves)||!result.moves.length||result.moves.length>100000||
     result.moves.some(m=>!Array.isArray(m.xyz)||m.xyz.length!==3||!m.xyz.every(Number.isFinite)||
       !["rapid","entry","cut","retract"].includes(m.kind)))throw Error("核心未回傳完整的三軸軌跡。");
  return result.moves.map(({xyz:[x,y,z],kind})=>({x,y,z,rapid:kind==="rapid"||kind==="retract"}));
}

function factoryMachiningPanel(host,state){
  const plan=factoryMachiningPlan(state),{features,paths,tools,bounds,issues}=plan;
  const add=(parent,tag,value,cls)=>{const n=el(tag,value,cls);parent.append(n);return n;};
  const raw=(parent,tag,value,cls)=>uiVerbatim(add(parent,tag,value,cls));
  const button=(parent,name,id,fn)=>{
    const b=add(parent,"button",name);b.type="button";b.dataset.machining=id;b.onclick=fn;return b;
  };
  const names={contour:"外輪廓",pocket:"口袋",slot:"長槽",step:"台階",island:"保留島",radius:"圓弧",
    hole:"直孔",counterbore:"沉孔",chamfer:"倒角候選",slope:"斜面",face:"面銑",profile:"修外型",
    rough:"粗銑",rest:"清角",finish:"精銑",drill:"鑽孔"};
  const name=k=>uiText(names[k]??"待核對"),num=v=>Number.isFinite(v)?String(+v.toFixed(2)):"—";
  const root=add(host,"div",undefined,"fmc");
  const summary=add(root,"div",undefined,"fmc-summary");
  for(const [k,label,value] of [["material","材料",plan.material||"—"],["features","已辨識特徵",features.length],
    ["tools","選用刀具",tools.length],["paths","試排工序",paths.length],
    ["time","切削與切入 min",num(paths.reduce((n,p)=>n+p.minutes,0))]]){
    const box=add(summary,"div");add(box,"small",label);raw(box,"b",value).dataset.machiningMetric=k;
  }
  const warning=add(root,"div",undefined,"fmc-notice");
  add(warning,"strong","僅供工法試算，禁止直接上機。");
  add(warning,"span","切削時間不含快移、換刀及翻面。刀柄、夾具、過切及整體程式仍需驗證。");
  if(issues.length){
    const details=add(warning,"details");add(details,"summary",uiText("待核對 {n} 項",{n:issues.length}));
    for(const msg of issues)add(details,"p",msg);
    details.open=!paths.length;
  }
  if(!features.length)return plan;
  const split=add(root,"div",undefined,"fmc-split"),left=add(split,"section"),right=add(split,"section");
  add(left,"h3","特徵與加工深度");
  const list=add(left,"div",undefined,"fmc-features");
  const head=add(right,"div",undefined,"fmc-row");
  const caption=add(head,"h3");
  const select=add(head,"select");select.setAttribute("aria-label",uiText("試排工序"));
  select.dataset.machining="path";
  const canvas=add(right,"div",undefined,"fmc-preview");
  const info=add(right,"div",undefined,"fmc-row fmc-info");
  const controls=add(right,"div",undefined,"fmc-row");
  const result=add(controls,"output");result.setAttribute("role","status");
  const buttons=new Map(),cache=new Map();
  let current,chosen,request=0;
  const native=button(controls,"核心試算","native",async()=>{
    const path=chosen,ticket=++request;
    native.disabled=true;result.textContent=uiText("正在計算刀路…");
    try{
      const moves=await factoryMachiningTrial(path);
      if(ticket!==request||!root.isConnected)return;
      cache.set(path.id,moves);preview(path,true);
    }catch(e){if(ticket===request){result.textContent=e.message;native.disabled=false;}}
  });
  const reset=button(controls,"返回試排","reset",()=>preview(chosen,false));
  function draw(f,moves,side){
    canvas.replaceChildren();
    const svg=(host,tag,attrs)=>{
      const n=document.createElementNS("http://www.w3.org/2000/svg",tag);
      for(const [k,v] of Object.entries(attrs))n.setAttribute(k,v);
      host.append(n);return n;
    };
    const {width:w,height:h,allowance:a}=bounds;
    let x0=-a,y0=-a,x1=w+a,y1=h+a;
    for(const m of moves){
      x0=Math.min(x0,m.x);x1=Math.max(x1,m.x);y0=Math.min(y0,m.y);y1=Math.max(y1,m.y);
    }
    const pad=Math.max(w,h)*.07;
    const view=svg(canvas,"svg",{viewBox:[x0-pad,-y1-pad,x1-x0+2*pad,y1-y0+2*pad].join(" "),
      role:"img","aria-label":uiText("刀路俯視圖")});
    const plane=svg(view,"g",{transform:"scale(1,-1)"});
    const rect=(x,y,width,height,cls)=>svg(plane,"rect",{x,y,width,height,class:cls});
    rect(-a,-a,w+2*a,h+2*a,"stock");rect(0,0,w,h,"part");
    const line=points=>points.map(([x,y])=>x+","+y).join(" ");
    for(const item of features.filter(t=>t.side===side)){
      const active=item.id===f.id,cls=item.kind+" "+(active?"active":"");
      if(item.dia)svg(plane,"circle",{cx:item.x,cy:item.y,r:item.dia/2,class:cls});
      else if(item.boundary?.length)svg(plane,item.kind==="radius"?"polyline":"polygon",
        {points:line(item.boundary),class:cls});
    }
    let feed="",rapid="";
    for(let i=1;i<moves.length;i++){
      const p=moves[i-1],q=moves[i];
      if(p.x===q.x&&p.y===q.y)continue;
      const seg="M"+p.x+" "+p.y+"L"+q.x+" "+q.y;
      if(q.rapid)rapid+=seg;else feed+=seg;
    }
    if(rapid)svg(plane,"path",{d:rapid,class:"rapid"});
    if(feed)svg(plane,"path",{d:feed,class:"feed"});
    if(moves.length)svg(plane,"circle",{cx:moves[0].x,cy:moves[0].y,r:pad*.19,class:"start"});
  }
  function preview(path,useNative=false){
    ++request;chosen=path;
    const moves=useNative?cache.get(path.id):path?.moves??[];
    const side=path?.side??current.side;
    caption.textContent=side+" · "+name(current.kind);
    draw(current,moves,side);
    info.replaceChildren();native.hidden=!path?.job||useNative;native.disabled=false;reset.hidden=!useNative;
    if(path){
      select.value=path.id;
      const t=tools.find(t=>t.id===path.tool);
      raw(info,"strong",t.name+" · Ø"+num(t.diameter));
      raw(info,"span","S"+t.rpm+" · F"+num(t.feed));
      raw(info,"span","ap "+num(t.down)+" · ae "+num(t.step)+" mm");
      add(info,"span",t.preset?"刀具專用配方":"材料資料庫");
      result.textContent=uiText(useNative?"原生單道工法 · {n} 個位置":"試排刀路 · {n} 個位置",{n:moves.length});
    }else result.textContent=uiText(current.kind==="island"?"保留區已從刀路扣除。":"此特徵需人工編程或核對。");
  }
  function focus(f){
    current=f;
    for(const [item,b] of buttons)b.setAttribute("aria-pressed",String(item===f));
    const ops=paths.filter(p=>p.feature===f.id);select.replaceChildren();select.hidden=!ops.length;
    for(const p of ops){
      const op=add(select,"option",p.id+" · "+p.side+" · "+name(p.stage));op.value=p.id;
    }
    preview(ops[0]);
  }
  for(const f of features){
    const b=button(list,undefined,"feature",()=>focus(f));buttons.set(f,b);b.dataset.featureId=f.id;
    const line=add(b,"span");add(line,"strong",name(f.kind));raw(line,"small",f.side+" · "+f.id);
    raw(b,"span",f.radius?"R"+num(f.radius):f.dia?"Ø"+num(f.dia):f.size?.map(num).join(" × ")??"—");
    raw(b,"b",f.depth?"Z−"+num(f.depth):"");
  }
  select.onchange=()=>preview(paths.find(p=>p.id===select.value));
  const legend=add(left,"div",undefined,"fmc-legend");
  for(const [cls,title] of [["cut","切削"],["rapid","快移"],["island","保留島"]])add(legend,"span",title,cls);
  const tableBox=add(root,"div",undefined,"fmc-table");
  const table=add(tableBox,"table"),thead=add(add(table,"thead"),"tr");
  for(const h of ["工序","面","特徵","工法","刀具","刀徑 mm","轉速 rpm","進給 mm/min","切入 mm/min","切削 min"])add(thead,"th",h);
  const tbody=add(table,"tbody");
  for(const p of paths){
    const row=add(tbody,"tr"),tool=tools.find(t=>t.id===p.tool);
    const b=button(add(row,"td"),p.id,"operation",()=>{
      focus(features.find(f=>f.id===p.feature));preview(p);caption.scrollIntoView({block:"nearest"});
    });
    b.dataset.op=p.id;
    for(const text of [p.side,p.feature,name(p.stage),tool.name,num(tool.diameter),p.rpm,num(p.feed),num(p.entry),num(p.minutes)])
      raw(row,"td",text);
  }
  tableBox.hidden=!paths.length;
  focus(features.find(f=>f.kind==="pocket"&&paths.some(p=>p.feature===f.id))??features[0]);
  return plan;
}
