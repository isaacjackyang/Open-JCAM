// Rendering consumes the exact same stock columns and tool bands used by
// factoryTwinRun. The workpiece frame stays stationary when the table moves.
function factoryTwinRows(run,step,visit){
  const {w,h,t,a,nx,ny,dx,dy}=run.grid,flip=step.side==="B";
  const {top,base}=factoryTwinStockAt(run,step.index-(step.hit?1:0));
  for(let j=0;j<ny;j++){
    const offset=(flip?ny-1-j:j)*nx;
    for(let i=0;i<nx;){
      const p=offset+i,lo=flip?-t-top[p]:base[p],hi=flip?-t-base[p]:top[p];
      let end=i+1;
      while(end<nx&&top[offset+end]===top[p]&&base[offset+end]===base[p])end++;
      if(hi-lo>1e-8)visit(Math.min(w+a,i*dx-a),j*dy-a,lo,end*dx-a,Math.min(h+a,(j+1)*dy-a),hi,hi<a-1e-6);
      i=end;
    }
  }
}
function factoryTwinScene(host,run){
  const T=CAM_VIEW.THREE,renderer=new T.WebGLRenderer({antialias:true}),scene=new T.Scene();
  const canvas=renderer.domElement;
  host.append(canvas);
  renderer.setPixelRatio(Math.min(1.75,window.devicePixelRatio||1));
  renderer.shadowMap.enabled=true;
  renderer.shadowMap.type=T.PCFSoftShadowMap;
  scene.background=new T.Color(0xe9f0f4);
  const {w,h,t,nx,ny}=run.grid,span=Math.max(w,h,t,12);
  const camera=new T.OrthographicCamera(-1,1,1,-1,.01,1e6);
  camera.up.set(0,0,1);
  const orbit=new CAM_VIEW.OrbitControls(camera,canvas);
  orbit.minZoom=.025;orbit.maxZoom=40;
  const key=new T.DirectionalLight(0xfff3e1,2.4);
  key.position.set(w/2-span,h/2-span,2*span);
  key.target.position.set(w/2,h/2,-t/2);
  key.castShadow=true;
  const reach=span*1.55;
  Object.assign(key.shadow.camera,{left:-reach,right:reach,top:reach,bottom:-reach,near:.1,far:span*8});
  key.shadow.mapSize.set(1024,1024);
  key.shadow.normalBias=span*.001;
  scene.add(key,key.target,new T.HemisphereLight(0xf1f7ff,0x8795ab,2));
  const fill=new T.DirectionalLight(0xe1f7ff,1.7);
  fill.position.set(200,175,60);scene.add(fill);
  const box=new T.BoxGeometry(1,1,1),cylinder=new T.CylinderGeometry(1,1,1,44);
  cylinder.rotateX(Math.PI/2);
  const materials=new Map(),owned=new Set([box,cylinder]);
  function material(color){
    if(!materials.has(color))materials.set(color,new T.MeshStandardMaterial({color,metalness:.16,roughness:.48}));
    return materials.get(color);
  }
  function mesh(geometry,color,parent){
    const m=new T.Mesh(geometry,material(color));
    m.castShadow=m.receiveShadow=true;parent.add(m);return m;
  }
  function dimensions(m,lo,hi){
    m.scale.set(...hi.map((v,i)=>v-lo[i]));
    m.position.set(...hi.map((v,i)=>(lo[i]+v)/2));
  }
  const parts=new T.Group(),tool=new T.Group();
  scene.add(parts,tool);
  const plate=new T.InstancedMesh(box,material(0xffffff),nx*ny);
  plate.castShadow=plate.receiveShadow=true;
  plate.frustumCulled=false;
  scene.add(plate);
  const matrix=new T.Matrix4(),raw=new T.Color(0xe8ad54),cut=new T.Color(0x45bfc5);
  const axes=new T.AxesHelper(span*.18);
  scene.add(axes);
  const markerGeom=new T.SphereGeometry(Math.max(.4,span*.017),22,14);
  owned.add(markerGeom);
  const alertMat=new T.MeshBasicMaterial({color:0xe72c36,depthTest:false,transparent:true,opacity:.95});
  const marker=new T.Mesh(markerGeom,alertMat);
  marker.renderOrder=10;scene.add(marker);
  const lineGeom=new T.BufferGeometry().setFromPoints([new T.Vector3(),new T.Vector3()]);
  const lineMat=new T.LineBasicMaterial({color:0x166fcc,depthTest:false,transparent:true});
  const line=new T.Line(lineGeom,lineMat);
  line.frustumCulled=false;line.renderOrder=8;scene.add(line);
  let mode="work",height=span*1.55,tip=[0,0,0],current=null,side=null,bodies=[];
  function render(){renderer.render(scene,camera);}
  function resize(){
    const width=Math.max(1,host.clientWidth),pixels=Math.max(1,host.clientHeight);
    const y=height/2,x=y*width/pixels;
    Object.assign(camera,{left:-x,right:x,top:y,bottom:-y});
    camera.updateProjectionMatrix();
    renderer.setSize(width,pixels,false);
    render();
  }
  function focus(selected){
    mode=selected;
    const center=new T.Vector3(w/2,h/2,-t/2);
    const size=span+Math.max(22,t*.6);
    height=size*1.32;
    if(mode==="whole"){
      const bounds=new T.Box3().setFromObject(parts).expandByObject(tool);
      bounds.expandByPoint(new T.Vector3(0,0,-t));bounds.expandByPoint(new T.Vector3(w,h,0));
      bounds.getCenter(center);
      height=bounds.getSize(new T.Vector3()).length()*1.12;
    }else if(mode==="focus"){
      center.set(...tip);height=Math.max(span*.42,current.bands[0].radius*6);
    }
    const shift=mode==="top"?new T.Vector3(0,-.00001,1):new T.Vector3(.67,-1.42,1.16);
    camera.zoom=1;
    camera.position.copy(center).addScaledVector(shift.normalize(),Math.max(height*4,span*4,400));
    orbit.target.copy(center);
    tool.visible=mode!=="top";
    for(const p of bodies)p.group.visible=mode!=="top"||!p.b.frame||p.b.frame==="table";
    orbit.update();resize();
  }
  function show(step){
    current=step;
    const hit=step.hit;
    tip=hit?.tip??step.to;
    if(side!==step.side){
      side=step.side;
      parts.clear();
      bodies=run.bodies[side].map(b=>{
        const group=new T.Group();parts.add(group);
        group.visible=mode!=="top"||!b.frame||b.frame==="table";
        const table=b.kind==="table"||b.frame==="table"&&/table|bed|platen/i.test(b.id);
        const color=table?0x7f92a4:b.kind==="parallel"?0xc6d6e2:b.kind==="jaw"?0x34638d:
          b.kind==="clamp"?0x9d6530:b.kind==="base"?0x22466c:b.kind==="rail"?0x425565:
          b.kind==="post"?0x9eb3c5:0x758593;
        const solid=mesh(box,color,group);
        dimensions(solid,b.min_mm,b.max_mm);
        if(table){
          const [x,y]=b.min_mm,[X,Y,Z]=b.max_mm;
          for(let k=1;k<8;k++){
            const yy=y+(Y-y)*k/8;
            dimensions(mesh(box,0x465565,group),[x,yy,Z],[X,yy+(Y-y)*.013,Z+.025]);
          }
        }
        return {group,solid,b,color};
      });
    }
    for(const {b,group,solid,color} of bodies){
      group.position.set(...factoryTwinOffset(b,tip,step.origin,run.machine));
      solid.material=material(hit&&(hit.body===b.id||hit.component===b.id)?0xe35842:color);
    }
    let count=0;
    factoryTwinRows(run,step,(x,y,z,X,Y,Z,machined)=>{
      matrix.makeScale(X-x,Y-y,Z-z);matrix.setPosition((X+x)/2,(Y+y)/2,(Z+z)/2);
      plate.setMatrixAt(count,matrix);
      plate.setColorAt(count++,machined?cut:raw);
    });
    plate.count=count;
    plate.instanceMatrix.needsUpdate=true;
    if(plate.instanceColor)plate.instanceColor.needsUpdate=true;
    tool.clear();
    for(const b of step.bands){
      const color=hit?.component===b.id?0xff4935:
        ({spindle:0x42617c,holder:0x213448,shank:0x8899a5,cutter:0xe2b539})[b.id];
      const piece=mesh(cylinder,color,tool);
      piece.scale.set(b.radius,b.radius,b.high-b.low);
      piece.position.z=(b.low+b.high)/2;
    }
    tool.position.set(...tip);
    marker.position.set(...tip);marker.visible=!!hit;
    const p=lineGeom.attributes.position;
    p.setXYZ(0,...step.from);p.setXYZ(1,...tip);p.needsUpdate=true;
    lineMat.color.set(hit?0xe72c36:step.motion==="cut"?0x036d71:0x166fcc);
    if(mode==="focus")focus("focus");else render();
  }
  show(run.steps[0]);focus("work");
  orbit.addEventListener("change",render);
  const observer=new ResizeObserver(resize);observer.observe(host);
  return {show,focus,dispose(){
    observer.disconnect();orbit.dispose();
    for(const g of owned)g.dispose();
    for(const m of materials.values())m.dispose();
    plate.dispose();axes.dispose();lineGeom.dispose();lineMat.dispose();alertMat.dispose();key.shadow.dispose();
    renderer.dispose();renderer.forceContextLoss();canvas.remove();
  }};
}

// The browser may disable WebGL. Preserve review and hold controls and give
// an explicit top-down fallback instead of displaying an empty viewport.
function factoryTwinMap(host,run){
  const canvas=document.createElement("canvas");
  canvas.width=1080;canvas.height=630;host.append(canvas);
  const ctx=canvas.getContext("2d"),{w,h,t,a}=run.grid;
  const s=Math.min(940/(w+2*a),480/(h+2*a));
  function show(step){
    ctx.setTransform(1,0,0,1,0,0);
    ctx.fillStyle="#e9f0f4";ctx.fillRect(0,0,1080,630);
    ctx.setTransform(s,0,0,-s,540-s*w/2,315+s*h/2);
    factoryTwinRows(run,step,(x,y,z,X,Y,Z,cut)=>{
      ctx.fillStyle=cut?"hsl(184 48% "+(27+30*(t+a+Z)/(t+2*a))+"%)":"#e8ad54";
      ctx.fillRect(x,y,X-x+.05/s,Y-y+.05/s);
    });
    const tip=step.hit?.tip??step.to;
    for(const b of run.bodies[step.side]){
      const [x,y]=factoryTwinOffset(b,tip,step.origin,run.machine);
      const {min_mm:l,max_mm:r}=b;
      ctx.strokeStyle=step.hit?.body===b.id?"#b42318":"#2e536e";ctx.lineWidth=2/s;
      ctx.strokeRect(l[0]+x,l[1]+y,r[0]-l[0],r[1]-l[1]);
    }
    ctx.strokeStyle=step.hit?"#d92635":"#124fab";ctx.lineWidth=3/s;
    ctx.beginPath();ctx.moveTo(...step.from.slice(0,2));ctx.lineTo(...tip.slice(0,2));ctx.stroke();
    for(const band of step.bands){
      ctx.beginPath();ctx.arc(tip[0],tip[1],band.radius,0,Math.PI*2);ctx.stroke();
    }
  }
  return {show,flat:true,dispose(){canvas.remove();}};
}

function factoryTwinReview(root,run,mode){
  const text=uiText;
  function add(parent,tag,title,style,hook){
    const el=document.createElement(tag);
    if(title)el.textContent=text(title);
    if(style)el.className="ft-"+style;
    if(hook)el.dataset.twin=hook;
    parent.append(el);return el;
  }
  function button(parent,action,title,fn){
    const el=add(parent,"button",title,null,action);el.type="button";el.onclick=fn;return el;
  }
  const layout=add(root,"div",null,"layout"),main=add(layout,"div",null,"main");
  const viewport=add(main,"div",null,"scene","scene");
  let scene;
  try{scene=factoryTwinScene(viewport,run);}
  catch{viewport.replaceChildren();scene=factoryTwinMap(viewport,run);}
  const views=add(viewport,"div",null,"views");
  if(scene.flat)add(views,"span","未啟用 WebGL，改用俯視圖");
  else for(const [id,name] of [["whole","整機"],["work","工件"],["top","俯視剩料"],["focus","跟隨刀尖"]])
    button(views,id,name,()=>scene.focus(id));
  const overlay=add(viewport,"div",null,"position","position");
  const legend=add(main,"div",null,"legend");
  add(legend,"span","原始素材","raw");add(legend,"span","去料面","cut");
  add(legend,"span","快速移動","rapid");add(legend,"span","風險位置","danger");
  const timeline=add(main,"div",null,"timeline"),seek=add(timeline,"input",null,null,"seek");
  seek.type="range";seek.min=0;seek.max=run.steps.length-1;seek.step=1;
  seek.setAttribute("aria-label",text("刀路進度"));
  const count=add(timeline,"output");
  const controls=add(main,"div",null,"row");
  const aside=add(layout,"aside",null,"aside");
  const summary=add(aside,"div",null,"summary","summary");
  const title=add(summary,"strong"),detail=add(summary,"div"),first=run.first;
  const issues={collision:"實體干涉",near:"間隙不足",rapidStock:"非切削移動碰到剩料",travel:"行程超限",
    rapid:"低位快移",retract:"斜向退刀過低",change:"換刀位置或機構風險"};
  const names={spindle:"主軸頭",arm:"換刀臂",limit:"行程界限",plane:"素材上方淨空",park:"換刀點",table:"工作台"};
  const name=id=>Object.hasOwn(names,id)?text(names[id]):factoryGuardName(id);
  const pair=hit=>name(hit.component)+" ↔ "+name(hit.body);
  const riskLabel=hit=>text(hit.envelope?"快移包絡待排除":hit.partial?"刀刃掠過剩料格邊界":issues[hit.kind]);
  if(first){
    summary.classList.add("is-risk");
    title.textContent=text("有風險的移動段數")+" · "+run.issueCount;
    detail.textContent="#"+(first.index+1)+" · "+riskLabel(first)+" · "+pair(first);
    button(summary,"first","定位第一個風險",()=>{go(first.index);scene.focus?.("focus");});
    button(summary,"risk","下一個風險",()=>go(run.steps.findIndex((s,k)=>k>index&&s.hit)));
  }else title.textContent=text(run.rapid.unknown?"快移方式待確認":"已建模範圍未見風險，仍須覆核");
  const hold=add(aside,"div",null,"hold","hold");
  hold.setAttribute("role","status");
  const motion={start:"開始",flip:"翻面",change:"換刀",link:"推估銜接",rapid:"快速移動",retract:"退刀",cut:"切削"};
  const stages={face:"修面",profile:"外形",rough:"粗加工",rest:"清角",finish:"精加工",drill:"鑽孔",chamfer:"倒角"};
  const operation=add(aside,"strong",null,"operation","operation");
  const metrics=add(aside,"div",null,"metrics");
  const metric=(label,hook)=>{
    const tile=add(metrics,"div");add(tile,"span",label);return add(tile,"b",null,null,hook);
  };
  const removed=metric("估計去料 cm³","removed"),remaining=metric("估計剩料 cm³","remaining");
  const grid=run.grid;
  add(aside,"small").textContent=text("剩料網格")+" · "+grid.dx.toFixed(3)+" × "+grid.dy.toFixed(3)+" mm";
  if(run.nc&&Number.isFinite(run.nc.pitch)){
    add(aside,"small").textContent=text("NC 防撞採用逐段三維剩料，最大格距")+" "+run.nc.pitch.toFixed(3)+" mm";
    add(aside,"small").textContent=text("圓弧弦差上限 0.01 mm")+" · "+text("圓弧段")+" "+(run.nc.arcs??0)+
      " · "+text("孔加工工序")+" "+(run.nc.cycles??0);
  }
  if(run.rapid.moves){
    const r=run.rapid;
    const profile={independent:"各軸獨立快移",coordinated:"各軸同步直線快移",unknown:"快移方式待確認"};
    add(aside,"small",null,null,"rapid").textContent=[text(profile[r.mode]),text("多軸快移段數")+" "+r.multi_axis,
      r.seconds!=null?text("快移模型估時")+" "+r.seconds.toFixed(2)+" s":null,
      run.nc?text("刀刃格邊待查段數")+" "+r.partial_cells:null].filter(Boolean).join(" · ");
    if(r.unknown)add(aside,"small","多軸快移方式未確認，已檢查可能經過的包絡，仍需核對控制器設定。","warning");
  }
  if(run.nearest){
    const n=run.nearest;
    const mm=(Math.floor(n.clearance_mm*1000)/1000).toFixed(3);
    add(aside,"small",null,null,"clearance").textContent=[text("刀組與機件或治具的間隙下界"),mm+" mm",pair(n),n.side,n.op,n.tool,
      n.line?"NC "+n.line:"#"+n.segment].join(" · ");
    button(aside,"nearest","定位最小間隙",()=>{go(n.segment-1);scene.focus?.("focus");});
  }
  const notes=add(aside,"details",null,"notes");
  add(notes,"summary","模型假設與缺項");
  const gaps={grid:"雙面高度網格，細節可能遺漏",threeAxis:"限三軸直線段",spindle:"主軸外形估算",
    limits:"未設定軸行程",machine:"缺少機身實體",boxes:"凸體改用包圍盒",round:"主軸採外接圓柱",
    changer:"未建換刀臂",origin:"原點採零偏移",fixture:"缺裝夾實體",table:"工作台尺寸估算",
    tool:"部分刀具尺寸估算",shape:"刃形採平底圓柱",park:"缺少換刀點",fine:"小刀可能小於網格",
    link:"工序間以直線銜接",assumed:"虎鉗為試算尺寸",partial:"部分特徵待覆核",envelope:"以零件外框估計初始素材",
    scene:"未計入外加場景模型",review:"原方案仍有待覆核項目",rapidEnvelope:"快移包絡待排除",
    rapidLine:"快移缺少對應的 NC 行號，請核對原始回讀。"};
  add(notes,"div").textContent=run.gaps.map(g=>text(gaps[g]??g)).join(" · ");
  if(mode==="demo")add(aside,"small","教學範例的 C1 壓板刻意伸入刀路。");
  add(aside,"small","紅點標示風險發生時的刀尖。停留時顯示該段開始前的剩料，往後查看僅供分析。");
  let index=0,timer=null;
  function stop(){
    clearInterval(timer);timer=null;
    play.textContent=text("播放");
  }
  function show(i){
    index=i;
    const step=run.steps[index],hit=step.hit,tip=hit?.tip??step.to;
    const volume=hit?step.before:step.removed;
    const coord=tip.map((v,k)=>"XYZ"[k]+" "+v.toFixed(2)).join("   ");
    overlay.textContent=step.side+" · "+step.tool+"   "+coord+" mm";
    operation.textContent=[step.id,text(stages[step.stage]??"NC"),text(motion[step.motion]),
      step.line?"NC "+step.line:null].filter(Boolean).join(" · ");
    removed.textContent=(volume/1000).toFixed(2);remaining.textContent=((run.initial-volume)/1000).toFixed(2);
    root.dataset.step=String(index+1);root.dataset.hold=hit?.kind??(step.pause?"flip":"");
    hold.hidden=!hit&&!step.pause;
    if(hit||step.pause)hold.textContent=[step.pause?text("翻面暫停，核對承靠面、原點與裝夾。"):null,
      hit?riskLabel(hit)+" · "+pair(hit):null,hit?text(hit.envelope?"快移可能經過干涉區，須核對控制器走法。畫面只標示該段起點。":
        hit.partial?"刀刃掃過剩料格邊界，無法排除局部干涉。請提高局部解析度後覆核。":factoryGuardAdvice(hit)):null].filter(Boolean).join(" ");
    else hold.textContent="";
    count.textContent=(index+1)+" / "+run.steps.length;seek.value=String(index);
    play.disabled=!!hit||!!step.pause;
    prev.disabled=index===0;next.disabled=index===run.steps.length-1;
    scene.show(step);
  }
  function go(i){stop();show(i<0?first?.index??0:i);}
  button(controls,"reset","回到起點",()=>go(0));
  const prev=button(controls,"prev","上一步",()=>go(index-1));
  const play=button(controls,"play","播放",()=>{
    if(timer)return stop();
    if(index===run.steps.length-1)go(0);
    if(run.steps[index].hit||run.steps[index].pause)return;
    play.textContent=text("暫停");
    timer=setInterval(()=>{
      if(!root.isConnected)return dispose();
      let i=index;
      for(let k=0;k<Number(speed.value)&&i<run.steps.length-1;k++){
        i++;
        if(run.steps[i].hit||run.steps[i].pause)break;
      }
      show(i);
      if(run.steps[i].hit||run.steps[i].pause||i===run.steps.length-1)stop();
    },80);
  });
  const next=button(controls,"next","下一步",()=>go(index+1));
  const speed=add(controls,"select",null,null,"speed");
  speed.setAttribute("aria-label",text("每次播放段數"));
  for(const v of [1,4,16,64])add(speed,"option",v+"×").value=v;
  speed.value="4";seek.oninput=()=>go(seek.valueAsNumber);
  const observer=new MutationObserver(()=>{if(!root.isConnected)dispose();});
  observer.observe(document.body,{childList:true,subtree:true});
  function dispose(){observer.disconnect();stop();scene.dispose();}
  show(0);
}

async function factoryTwinPanel(host,state){
  const wrapper=document.createElement("section");wrapper.className="ft-panel";
  const bar=document.createElement("div");bar.className="ft-row";
  const label=document.createElement("strong");bar.append(label);
  const warning=document.createElement("p");warning.className="ft-warning";
  warning.textContent=uiText("僅供虛擬覆核，無法放行或控制機床。未建模項目須另行核對。");
  const content=document.createElement("div");
  wrapper.append(bar,warning,content);host.replaceChildren(wrapper);
  const verified=state?.plans?.[state.choice]?.result?.verified;
  const available=!!state?.cad;
  const labels={nc:"整件 NC 回讀",trial:"特徵刀路試算",demo:"防撞教學範例"};
  for(const id of ["nc","trial","demo"]){
    if(id==="nc"&&!verified||id==="trial"&&!available)continue;
    const b=document.createElement("button");b.type="button";
    b.textContent=uiText(labels[id]);b.dataset.twin=id;b.onclick=()=>open(id);bar.append(b);
  }
  async function open(id){
    const body=document.createElement("div");
    content.replaceChildren(body);
    wrapper.dataset.source=id;
    for(const b of bar.querySelectorAll("button"))b.setAttribute("aria-pressed",String(b.dataset.twin===id));
    label.textContent=uiText("三軸數位雙生");
    body.textContent=uiText("正在檢查移動路徑與剩料…");
    try{
      const input=await factoryTwinInput(id==="demo"?factoryMachiningDemo():state,id);
      if(!body.isConnected)return;
      const run=factoryTwinRun(input);
      body.replaceChildren();factoryTwinReview(body,run,id);
    }catch(e){
      body.className="ft-hold";
      body.textContent=uiText(e.message==="simulation limit"?"超出預覽容量，請縮小加工範圍後重算。":
        "無法完整載入此刀路。請核對裝夾、刀具、機型及程式版本，再重新試算。");
    }
  }
  await open(verified?"nc":available?"trial":"demo");
}
