function isLathe(model) { return ["xz","xzc","xyzc"].includes(model); }

// A CAD generatrix must remain on the same ray in the spindle plane.
// Preserve edge order and continuity instead of sorting arbitrary samples by Z.
function latheProfile(cad, setup, ids) {
  const edges = ids.map(id => cad.edges.find(e => e.id === id).points_mm.map(p => modelToSetup(setup,p)));
  const points = [], eps = 1e-5;
  let ray;
  for (const edge of edges) {
    if (edge.at(-1)[2] > edge[0][2]) edge.reverse();
    if (points.length && Math.hypot(...edge[0].map((v,i)=>v-points.at(-1)[i])) > eps)
      throw Error("請從端面開始，依序選取相連的母線。");
    for (const p of edge) {
      const [x,y,z] = p, radius = Math.hypot(x,y);
      ray ??= [x/radius,y/radius];
      if (radius < eps || Math.hypot(x-ray[0]*radius,y-ray[1]*radius)>eps)
        throw Error("請選取同一軸向剖面上的母線。");
      if (points.length && Math.hypot(...p.map((v,i)=>v-points.at(-1)[i])) < eps) continue;
      if (!points.length ? Math.abs(z)>eps : z>=points.at(-1)[2]-eps)
        throw Error("輪廓須從 Z0 開始，沿負 Z 方向前進。");
      points.push(p);
    }
  }
  if (points.length<2 || points.length>512) throw Error("請選取含 2 至 512 個點的輪廓。");
  return points.map(([x,y,z],i)=>[i?+(-z).toFixed(6):0,+Math.hypot(x,y).toFixed(6)]);
}

function latheWorkspace(stage, inspector, cad) {
  const part=partDraft, machine=part.machine, blank=machine.turn_blank??CAM_SLEEVE.machine.turn_blank;
  const base=part.setups[0], ticket=partTicket;
  const frame=el("div",undefined,"lathe"), heading=el("div",undefined,"row"),
    canvas=el("canvas"), info=el("output"), rows=el("div",undefined,"lathe-rows"),
    status=el("p",undefined,"error"), actions=el("div",undefined,"row");
  status.setAttribute("role","alert");
  canvas.width=960;canvas.height=428;canvas.setAttribute("aria-label","車削輪廓剖面");
  stage.append(frame);
  const method=el("select"), source=el("select");
  choices(method,{turn_od:"外徑車削",turn_id:"內孔搪削"},"turn_od");
  method.setAttribute("aria-label","輪廓工法");
  source.setAttribute("aria-label","輪廓來源");
  const profiles=part.operations.filter(o=>o.setup===base.id&&["turn_od","turn_id"].includes(o.job.method));
  choices(source,Object.fromEntries([["","新輪廓"],...profiles.map(o=>[o.id,o.id])]),"");
  heading.append(el("h2","車削輪廓剖面"),el("strong",machine.model.toUpperCase()),source,method);
  frame.append(heading,canvas,info,actions,status,el("p","點選剖面上的節點可定位尺寸。深度從端面起算，沿負 Z 遞增。"),rows);
  inspector.classList.add("lathe-settings");
  function section(title) {
    const g=el("div",undefined,"lathe-fields");inspector.append(el("h2",title),g);return g;
  }
  function field(host,title,value,min=0) {
    const label=el("label",title),input=el("input");
    input.type="number";input.step="any";input.min=min;input.value=value;input.required=true;
    input.oninput=draw;label.append(input);host.append(label);return input;
  }
  const stock=section("圓棒毛坯 · mm"), od=field(stock,"外徑 Ø",2*blank.radius_mm,0.02),
    bore=field(stock,"預孔 Ø",2*blank.bore_mm), length=field(stock,"總長",blank.length_mm,0.01),
    grip=field(stock,"夾持長度",blank.grip_mm??(part.operations.length?0:Math.min(8,blank.length_mm/5)));
  const fixture=section("裝夾與端面"), wcs=field(fixture,"工件座標 G",base.wcs,54),
    face=field(fixture,"端面 Z",base.origin_mm[2],-10000);
  wcs.max=59;wcs.step=1;
  const origin=cad?base.model_origin_mm.map((v,i)=>field(fixture,"CAD "+"XYZ"[i],v,-10000)):[];
  const setup=()=>{
    const s=structuredClone(base);s.wcs=wcs.valueAsNumber;s.origin_mm[2]=face.valueAsNumber;
    if(origin.length)s.model_origin_mm=origin.map(f=>f.valueAsNumber);
    return s;
  };
  const controller=el("select"), postLabel=el("label","虛擬後處理");
  choices(controller,lathePosts(),projectPost(part));
  postLabel.append(controller);fixture.append(postLabel);
  const turret=section("刀塔與切削"), tool=el("select"), label=el("label","車刀");
  const inserts=part.tools.filter(t=>t.role==="turn");
  choices(tool,Object.fromEntries(inserts.map(t=>[t.id,t.id])),inserts[0]?.id);
  label.append(tool);turret.append(label);
  const slot=field(turret,"刀塔工位",inserts[0]?.slot??1,1);slot.step=1;
  tool.onchange=()=>{slot.value=inserts.find(t=>t.id===tool.value)?.slot??1;};
  const example=CAM_SLEEVE.operations[0].job;
  const down=field(turret,"每刀切深",example.parameters.down,0.001),safe=field(turret,"退刀距離",example.parameters.safe,0.001),
    feed=field(turret,"進給 mm/min",example.feed_mm_min,0.01),rpm=field(turret,"主軸 rpm",example.spindle_rpm,1);
  rpm.step=1;
  let points=structuredClone(example.parameters.profile),selected=0,screen=[];
  function draw() {
    const ctx=canvas.getContext("2d"),r=+od.value/2,b=+bore.value/2,L=+length.value,g=+grip.value;
    const scale=Math.min(770/Math.max(L,1,...points.map(p=>p[0])),156/Math.max(r,1,...points.map(p=>p[1])));
    const right=480+Math.max(L,...points.map(p=>p[0]))*scale/2;
    const x=d=>right-d*scale,y=a=>212-a*scale;
    ctx.fillStyle="#112738";ctx.fillRect(0,0,960,428);
    function line(list,color,width=1,dash=[]) {
      ctx.beginPath();ctx.setLineDash(dash);ctx.strokeStyle=color;ctx.lineWidth=width;
      for(const p of list)ctx.lineTo(...p);ctx.stroke();ctx.setLineDash([]);
    }
    for(let i=10;i<960;i+=40)line([[i,0],[i,428]],"#1c3749");
    for(let i=12;i<428;i+=40)line([[0,i],[960,i]],"#1c3749");
    for(const sign of [1,-1]){
      ctx.fillStyle="#526d81";ctx.fillRect(x(L),y(sign*b),scale*L,-sign*scale*(r-b));
      ctx.fillStyle="#d8984d";ctx.fillRect(x(L),y(sign*r),g*scale,-sign*25);
      line([[x(L-g),y(sign*r)],[x(L-g),y(sign*b)]],"#ffc478",2,[5,4]);
      line(points.map(([d,a])=>[x(d),y(sign*a)]),sign>0?"#6ef2d4":"#41a699",4);
    }
    line([[30,212],[923,212]],"#a9c4d2",1.5,[12,6,2,6]);
    line([[right,28],[right,390]],"#bddce6",1,[5,5]);
    ctx.fillStyle="#d6e7ed";ctx.font="19px monospace";ctx.fillText("Z−",24,200);ctx.fillText("X+",right+14,40);ctx.fillText("Z0",right+14,406);
    ctx.fillText("−"+L,Math.max(10,x(L)-12),406);
    screen=points.map(([d,a],i)=>{
      const p=[x(d),y(a)];ctx.beginPath();ctx.arc(...p,i===selected?9:6,0,2*Math.PI);ctx.fillStyle=i===selected?"#ffd38e":"#86ffe4";ctx.fill();
      return p;
    });
    info.textContent=uiText("伸出 {length} mm · 夾持 {grip} mm · 毛坯 Ø{diameter}",{length:+(L-g).toFixed(4),grip:g,diameter:2*r});
  }
  function selectPoint(i){
    selected=i;
    [...rows.children].forEach((row,j)=>row.classList.toggle("active",j===i));draw();
  }
  canvas.onclick=e=>{
    const rect=canvas.getBoundingClientRect(),dist=screen.map(([x,y])=>Math.hypot(x-(e.clientX-rect.left)*960/rect.width,y-(e.clientY-rect.top)*428/rect.height));
    const i=dist.indexOf(Math.min(...dist));
    if(dist[i]<26)rows.children[i].querySelectorAll("input")[1].focus();
  };
  function table(){
    rows.replaceChildren();
    points.forEach((p,i)=>{
      const row=el("div",undefined,"lathe-point");
      row.append(el("strong",String(i+1)));
      const d=field(row,"深度",p[0]),dia=field(row,"直徑 Ø",+(2*p[1]).toFixed(6),0.000001);
      d.disabled=!i;
      for(const f of [d,dia]){
        f.onfocus=()=>selectPoint(i);
        f.oninput=()=>{points[i]=[+d.value,+dia.value/2];selectPoint(i);};
      }
      projectButton(row,"移除",()=>{points.splice(i,1);table();}).disabled=!i||points.length<=2;
      rows.append(row);
    });
    selectPoint(Math.min(selected,points.length-1));
  }
  source.onchange=()=>{
    const op=profiles.find(o=>o.id===source.value),j=op?.job??example;
    points=structuredClone(j.parameters.profile);method.value=j.method;selected=0;
    down.value=j.parameters.down;safe.value=j.parameters.safe;feed.value=j.feed_mm_min;rpm.value=j.spindle_rpm;
    if(op){tool.value=op.tool;tool.onchange();}
    apply.textContent=op?"更新輪廓工序":"加入輪廓工序";table();
  };
  projectButton(actions,"新增節點",()=>{
    if(points.length>=512)return;
    const [d,a]=points.at(-1);points.push([d+1,a]);selected=points.length-1;table();
    rows.lastElementChild.querySelector("input").focus();
  });
  if(cad?.edges.length)projectButton(actions,"選取模型母線",()=>{
    const dialog=el("dialog",undefined,"lathe-pick"),pick=el("div"),msg=el("p",undefined,"error");
    let ids=[];
    dialog.append(el("h2","請從端面開始，依序選取相連的母線。"),pick,msg);
    stage.append(dialog);dialog.onclose=()=>dialog.remove();dialog.showModal();
    cadPicker(pick,cad,"edges",[],v=>{ids=v;},cadCameras.get(cad)?.());
    projectButton(dialog,"套用母線",()=>{
      try{points=latheProfile(cad,setup(),ids);selected=0;table();dialog.close();}
      catch(e){msg.textContent=e.message;}
    });
    projectButton(dialog,"取消",()=>dialog.close());
  });
  async function commit(add){
    status.textContent="";
    const fields=[...inspector.querySelectorAll("input"),...rows.querySelectorAll("input")];
    if(!fields.every(f=>f.reportValidity()))return;
    const draft=structuredClone(part),r=+od.value/2,b=+bore.value/2,L=+length.value,g=+grip.value;
    if(b>=r || g>=L)throw Error("預孔須小於外徑，夾持長度須小於總長。");
    draft.machine.turn_blank={...blank,radius_mm:r,bore_mm:b,length_mm:L,grip_mm:g};
    draft.setups[0]=setup();
    draft.project_post=controller.value;
    for(const op of draft.operations)op.job.post=controller.value;
    virtualLatheBodies(draft);
    const insert=draft.tools.find(t=>t.id===tool.value);
    if(insert)insert.slot=+slot.value;
    checkToolLibrary(draft.tools);
    let index=partSelected;
    if(add){
      if(!insert)throw Error("請先在刀庫加入車刀。");
      const outer=method.value==="turn_od";
      if(!outer&&!b)throw Error("內孔搪削需要預孔。");
      if(points.some(([d,a],i)=>d>=L-g||a<b||a>r||(i&&d<=points[i-1][0])))
        throw Error("深度須遞增且小於伸出長度，直徑須介於預孔與外徑之間。");
      const op=draft.operations.find(o=>o.id===source.value);
      const job=op?.job.method===method.value?op.job:newMethod(method.value);
      job.post=projectPost(draft);job.spindle_rpm=+rpm.value;job.feed_mm_min=+feed.value;
      Object.assign(job.parameters,{profile:structuredClone(points),down:+down.value,safe:+safe.value,[outer?"stock_r":"bore_r"]:outer?r:b});
      if(op){Object.assign(op,{tool:insert.id,job});index=draft.operations.indexOf(op);}
      else{
        let n=draft.operations.length+1;while(draft.operations.some(o=>o.id==="OP"+n))n++;
        index=draft.operations.push({id:"OP"+n,tool:insert.id,setup:base.id,job})-1;
      }
    }
    frame.inert=inspector.inert=true;
    try{await validateWorkpiece(draft);}
    finally{frame.inert=inspector.inert=false;}
    if(ticket!==partTicket||!frame.isConnected)return;
    openPart(draft,index,"cad");
    note(add?"輪廓工序已通過規劃。":"已更新車床設定。");
  }
  const run=async add=>{
    save.disabled=apply.disabled=true;
    try{await commit(add);}catch(e){status.textContent=e.message;}
    finally{save.disabled=apply.disabled=false;}
  };
  const save=projectButton(actions,"套用裝夾與刀位",()=>run(false)),apply=projectButton(actions,"加入輪廓工序",()=>run(true));
  apply.classList.add("primary");
  inspector.append(el("p","僅供虛擬驗證。JCAM_WAIT 代表待整合的 PLC 訊號，請勿直接上機。"));
  const active=part.operations[partSelected];
  if(profiles.includes(active)){source.value=active.id;source.onchange();}else table();
}

function lathePosts(){
  return Object.fromEntries(Object.entries(posts).filter(([k])=>["linuxcnc","fanuc","mitsubishi","siemens"].includes(k)));
}

// Only update our generated bodies. Imported collision models keep their own geometry.
function latheJaws(part) {
  const {radius_mm:r,length_mm:L,grip_mm:g}=part.machine.turn_blank;
  const [x,y,z]=part.setups[0].origin_mm;
  return [0,1,2].map(k=>{
    const angle=2*Math.PI*k/3,c=Math.cos(angle),s=Math.sin(angle),v=[];
    for(const a of [r,r+Math.max(7,r*.8)])for(const b of [-r*.28,r*.28])for(const d of [-L,-L+g])
      v.push([x+a*c-b*s,y+a*s+b*c,z+d]);
    const bounds=fn=>[0,1,2].map(i=>fn(...v.map(p=>p[i])));
    return {id:"jcamJaw"+(k+1),frame:"chuck_c",min_mm:bounds(Math.min),max_mm:bounds(Math.max),convex_vertices_mm:v};
  });
}
function virtualLatheBodies(part,create=false){
  const m=part.machine, generated=["jcamJaw1","jcamJaw2","jcamJaw3","jcamTurret"];
  if(!create&&!m.bodies.some(b=>b.id==="jcamTurret"))return;
  if(create&&m.bodies.length)return;
  m.bodies=m.bodies.filter(b=>!generated.includes(b.id));
  m.collision_pairs=m.collision_pairs.filter(pair=>!pair.some(id=>generated.includes(id)));
  m.bodies.push({id:"jcamTurret",frame:"spindle",min_mm:[12,-10,24],max_mm:[36,10,44]});
  if(!m.turn_blank.grip_mm)return;
  for(const jaw of latheJaws(part)){
    m.bodies.push(jaw);
    for(const id of ["shank","holder","jcamTurret"])m.collision_pairs.push([id,jaw.id]);
  }
}

// Reference solids supplement the collision bodies. All dimensions are in machine space.
function latheAssembly(part,work,axes) {
  const m=part.machine,b=m.turn_blank,items=[];
  if(!b)return items;
  const at=[...work.origin_mm];at[2]-=b.length_mm;
  const r=b.radius_mm,R=Math.max(16,r*2),dark=[64,87,110],steel=[155,179,196],gold=[233,162,64];
  const solid=(face,frame="chuck_c")=>items.push({...face,kind:"machine",frame});
  const ring=(id,z1,z2,r1,r2,rgb)=>solid(twinRevolve(id,at,axes,[[z1,r1],[z1,r2],[z2,r2],[z2,r1],[z1,r1]],rgb,48,false));
  ring("spindle",-1.24*R,-.5*R,r*.92,R*.75,dark);
  ring("collar",-R*.74,-R*.62,r*.93,R*.81,steel);
  ring("chuck",-R*.54,-R*.06,r*.93,R,steel);
  ring("rim",-R*.43,-R*.32,R*.99,R*1.01,dark);
  ring("faceplate",-R*.06,0,r*.94,R*.93,[88,107,127]);
  ring("lip",0,R*.012,R*.81,R*.84,gold);
  if(!m.bodies.some(b=>b.id.toLowerCase().includes("jaw"))){
    for(const jaw of latheJaws({machine:{turn_blank:{...b,grip_mm:b.grip_mm??b.length_mm*.18}},setups:[work]}))
      if(jaw.max_mm[2]>jaw.min_mm[2])solid(latheJawFace(jaw));
  }
  const t=m.bodies.find(b=>b.frame==="spindle"&&/turret/i.test(b.id));
  const center=t?t.min_mm.map((v,k)=>(v+t.max_mm[k])/2):[24,0,34];
  const a=t?(t.max_mm[0]-t.min_mm[0])/2:12;
  solid(twinRevolve("turret-drum",center,axes,[[-a*.91,a],[-a*.8,a*1.12],[a*.7,a*1.12],[a*.85,a]],dark,12),"spindle");
  solid(twinRevolve("turret-cap",center,axes,[[-a,a*.58],[a,a*.58]],steel,24),"spindle");
  const stations=Math.min(24,m.magazine_capacity??Math.max(12,...part.tools.map(t=>t.slot)));
  for(let i=0;i<stations;i++){
    const angle=i*2*Math.PI/stations;
    const p=[center[0]-a*.88*Math.cos(angle),center[1]+a*.88*Math.sin(angle),center[2]];
    const marker=twinRevolve("station"+i,p,axes,[[-a*.95,a*.105],[a*.88,a*.105]],steel,8);
    solid({...marker,station:i+1},"spindle");
  }
  return items;
}
function latheJawFace(body){
  const v=body.convex_vertices_mm;
  return twinBox(body.id,[0,0,0],[1,1,1],[179,196,205],p=>v[p[0]*4+p[1]*2+p[2]]);
}

function latheDefaults(part,item){
  const blank=part.machine.turn_blank;
  if(!blank)return;
  const {method,parameters:p}=item.job,tool=part.tools.find(t=>t.id===item.tool);
  const r=blank.radius_mm,free=blank.length_mm-(blank.grip_mm??0);
  if(method==="turn_thread"){
    const m=part.machine,feed=Math.min(m.linear_rate,m.max_cutting_feed_mm_min??Infinity);
    item.job.spindle_rpm=Math.min(item.job.spindle_rpm,m.max_spindle_rpm??Infinity,Math.floor(feed/(p.pitch*p.starts)));
  }
  if("stock_r" in p)p.stock_r=r;
  if("radius" in p)p.radius=r;
  if("bore_r" in p && blank.bore_mm)p.bore_r=blank.bore_mm;
  if("dia" in p && tool){
    p.dia=tool.diameter_mm;
    p.step=Math.min(p.step,p.dia);
    if("channel" in p && part.machine.model==="xzc")p.channel=p.dia;
    if(method.startsWith("live_face")){
      p.length=Math.min(p.length,1.2*r);
      if("width" in p)p.width=Math.min(p.width,r);
      if("islands" in p)p.islands=[];
    }else if(method.startsWith("live_radial")){
      p.station=Math.min(p.station,free*.25);
      p.length=Math.min(p.length,(free-p.station)*.7);
      if("width" in p)p.width=Math.min(p.width,r);
    }
  }
}
