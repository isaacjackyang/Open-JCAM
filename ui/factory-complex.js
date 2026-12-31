// Geometry proposals for the whole-part planner. Each stage owns a normal
// native method job. Only the caller can assemble and replay the final part.
function factoryComplexRest(f,rough,moves,tool,safe){
  const lo=[0,1].map(k=>Math.min(...f.boundary.map(v=>v[k])));
  const hi=[0,1].map(k=>Math.max(...f.boundary.map(v=>v[k])));
  const cell=Math.max(.02,Math.max(...hi.map((v,k)=>v-lo[k]))/45);
  const [nx,ny]=hi.map((v,k)=>Math.ceil((v-lo[k])/cell)+2);
  if(Math.max(nx,ny)>48||Math.min(nx,ny)*cell<=tool.diameter)return null;
  const [x0,y0]=lo.map(v=>v-cell),margin=cell*Math.SQRT1_2;
  const rings=[f.boundary,...f.islands];
  const distance=(x,y,[a,b],[c,d])=>{
    const u=c-a,v=d-b;
    const t=Math.max(0,Math.min(1,((x-a)*u+(y-b)*v)/(u*u+v*v||1)));
    return Math.hypot(x-a-u*t,y-b-v*t);
  };
  const inside=(x,y,r)=>r.reduce((inRing,p,i)=>{
    const q=r[(i+1)%r.length];
    return (p[1]>y)!==(q[1]>y)&&x<(q[0]-p[0])*(y-p[1])/(q[1]-p[1])+p[0]?!inRing:inRing;
  },false);
  // Mark cells touching the wall or an island as protected. A coarse grid
  // can leave an uncut band, never expand the requested pocket.
  const top=Array.from({length:ny},(_,j)=>Array.from({length:nx},(_,i)=>{
    const x=x0+(i+.5)*cell,y=y0+(j+.5)*cell;
    if(!inside(x,y,f.boundary)||f.islands.some(r=>inside(x,y,r)))return 0;
    if(rings.some(r=>r.some((p,k)=>distance(x,y,p,r[(k+1)%r.length])<=margin)))return 0;
    return -f.depth;
  }));
  const stock_grid=top.map(row=>row.map(()=>0)),radius=rough.diameter/2;
  if(radius<=margin)return null;
  const bounds=(x,y,origin,n)=>[Math.max(0,Math.floor((Math.min(x,y)-radius-origin)/cell)),
    Math.min(n-1,Math.floor((Math.max(x,y)+radius-origin)/cell))];
  let checks=0;
  for(let k=1;k<moves.length;k++){
    const q=moves[k],p=moves[k-1];
    if(!["cut","entry"].includes(q.kind))continue;
    const a=p.xyz,b=q.xyz,z=Math.max(a[2],b[2]);
    if(z>=0)continue;
    const [i0,i1]=bounds(a[0],b[0],x0,nx),[j0,j1]=bounds(a[1],b[1],y0,ny);
    // A conservative cell height requires the entire cell to be swept by
    // the same flat-end segment. For a ramp take its shallower endpoint.
    for(let j=j0;j<=j1;j++)for(let i=i0;i<=i1;i++){
      if(++checks>7000000)return null;
      if(top[j][i]===0||stock_grid[j][i]<=z)continue;
      if(distance(x0+(i+.5)*cell,y0+(j+.5)*cell,a,b)+margin<radius-1e-7)
        stock_grid[j][i]=Math.max(top[j][i],z);
    }
  }
  const floor=rough.floor,depth=f.depth-floor;
  const residual=top.flat().filter((v,i)=>v<0&&stock_grid[Math.floor(i/nx)][i%nx]>-depth+1e-6).length;
  if(!residual||!stock_grid.some(row=>row.some(v=>v<0)))return null;
  return {residual,cell,parameters:{grid_origin_mm:[x0,y0,0],top,stock_grid,cell,dia:tool.diameter,
    step:Math.min(tool.step,tool.diameter*.4),down:Math.min(tool.down,depth),side:rough.side,floor,safe}};
}

function factoryComplexFrames(cad){
  const [lo,hi]=cad.bounds_mm;
  const [x,y,z]=lo,[X,Y]=hi;
  // Right-handed faces of the finished envelope. A setup is only a
  // geometric suggestion until the shop measures its fixture and WCS.
  return [
    ["XP",[X,y,z],[[0,1,0],[0,0,1],[1,0,0]]],
    ["XN",[x,Y,z],[[0,-1,0],[0,0,1],[-1,0,0]]],
    ["YP",[X,Y,z],[[-1,0,0],[0,0,1],[0,1,0]]],
    ["YN",[x,y,z],[[1,0,0],[0,0,1],[0,-1,0]]]
  ].map(([id,model_origin_mm,model_axes],i)=>({id,model_origin_mm,model_axes,escape:"Z",wcs:i+56,origin_mm:[0,0,0]}));
}

function factoryComplexIndex(state,issue){
  const result=[],cad=state.cad;
  const sides=(cad.edges??[]).filter(e=>e.circle?.axis&&Math.abs(e.circle.axis[2])<.999999);
  if(!sides.length)return result;
  if(sides.some(e=>!e.circle.axis.slice(0,2).some(v=>Math.abs(Math.abs(v)-1)<1e-7)))
    issue("斜孔需另排分度角、刀軸與夾持位置。");
  if(typeof recognizeCadFeatures!=="function"||!cad.faces.some(f=>f.surface==="Part::GeomCylinder")||
    cad.mesh?.exact_faces===false||cad.mesh?.edges_truncated){
    issue("側孔缺少圓柱拓樸，請補齊實體後重算。");return result;
  }
  const keys=new Set();
  for(const frame of factoryComplexFrames(cad)){
    const axis=frame.model_axes[2],k=axis[0]?0:1;
    if(!sides.some(e=>Math.abs(Math.abs(e.circle.axis[k])-1)<1e-7))continue;
    let read;
    try{read=recognizeCadFeatures(cad,frame);}catch{issue("側孔辨識失敗，請核對分面幾何。");continue;}
    if(read.unresolved.length)issue("側面有未判定的孔，請核對孔底與軸向。");
    const holes=[];
    const length=cad.bounds_mm[1][k]-cad.bounds_mm[0][k];
    for(const h of read.holes){
      if(!Number.isFinite(h.top)||Math.abs(h.top)>1e-5||h.kind!=="hole"||!h.through||
        !Number.isFinite(h.bottom)||Math.abs(-h.bottom-length)>1e-5||
        ![h.x,h.y,h.dia].every(Number.isFinite)||h.dia<=0){
        issue("側面僅自動試排完整直通孔，盲孔與沉座待核對。");continue;
      }
      const point=frame.model_origin_mm.map((v,i)=>v+h.x*frame.model_axes[0][i]+h.y*frame.model_axes[1][i]);
      const key=[k,...point.filter((_,i)=>i!==k).map(v=>v.toFixed(4)),h.dia.toFixed(4)].join("/");
      if(keys.has(key))continue;
      keys.add(key);holes.push(h);
    }
    if(holes.length)result.push({frame,holes});
  }
  if(!result.length)issue("側面沒有可確認的通孔，需人工安排裝夾。");
  return result;
}

function factoryComplexRecipe(t,machine,material){
  const p=t.presets?.find(r=>r.material_id===material);
  if(!p||p.speed_mode!=="rpm"||p.feed_mode!=="minute"||!Number.isInteger(p.speed)||
    ![p.speed,p.feed,p.entry_feed_mm_min??p.feed,t.flute_mm,t.stickout_mm,t.diameter_mm,t.holder_length_mm,
      t.holder_diameter_mm].every(n=>Number.isFinite(n)&&n>0)||t.stickout_mm<t.flute_mm||
    !Number.isInteger(t.slot)||t.slot<1||t.slot+(t.occupied_slots??1)-1>(machine.magazine_capacity??999)||
    t.remaining_min!=null&&!(t.remaining_min>0)||!(p.speed<=machine.max_spindle_rpm)||
    !(Math.max(p.feed,p.entry_feed_mm_min??p.feed)<=machine.max_cutting_feed_mm_min))return null;
  return {id:t.id,rpm:p.speed,feed:p.feed,entry:p.entry_feed_mm_min??p.feed,diameter:t.diameter_mm,
    flute:t.flute_mm,stickout:t.stickout_mm,raw:t};
}
async function factoryComplexRough(f,row,call,adaptive,notes){
  const p=row.job.parameters;
  const fail="原生粗加工回傳的刀路、深度或刀具資料不符。";
  const check=async job=>{
    const result=await call("plan",structuredClone(job));
    const m=result?.moves,depth=p.depth-p.floor;
    if(result?.method!==job.method||result.machine!=="xyz"||result.coordinates!=="XYZ"||
      !Array.isArray(m)||m.length<3||m.length>100000||m.some(r=>!["rapid","entry","cut","retract"].includes(r.kind)||
        !Array.isArray(r.xyz)||r.xyz.length!==3||!r.xyz.every(Number.isFinite)||r.xyz[2]<-depth-1e-5||r.xyz[2]>p.safe+1e-5)||
      !m.some(r=>r.kind==="cut"&&Math.abs(r.xyz[2]+depth)<1e-5)||
      Math.abs(m[0].xyz[2]-p.safe)>1e-5||Math.abs(m.at(-1).xyz[2]-p.safe)>1e-5)throw Error(fail);
    return m;
  };
  if(adaptive){
    const req={boundary:f.boundary,islands:f.islands,diameter_mm:p.dia,radial_step_mm:Math.min(p.step,p.dia*.27),
      depth_mm:p.depth-p.floor,side_mm:p.side,stepdown_mm:p.down,tolerance_mm:Math.min(.06,p.side/2,p.dia/80),
      clearance_mm:p.safe,post:row.job.post,feed_mm_min:row.job.feed_mm_min,entry_feed_mm_min:row.job.entry_feed_mm_min,
      spindle_rpm:row.job.spindle_rpm};
    try{
      const {project,report}=await call("prepare-adaptive",structuredClone(req));
      const q=project?.parameters;
      if(project?.method!=="adaptive_pocket"||q?.prepared?.diameter!==p.dia||!q.prepared.regions?.length||
        q.depth!==req.depth_mm||q.down!==req.stepdown_mm||q.safe!==p.safe||
        ["post","spindle_rpm","feed_mm_min","entry_feed_mm_min"].some(k=>project[k]!==row.job[k]))throw Error(fail);
      return {job:project,moves:await check(project),adaptive:{request:req,report}};
    }catch(e){
      if(e?.name==="AbortError")throw e;
      notes.push(f.id+" · "+uiText("自適應未成立，改用保留餘量的多邊形粗銑。")+" "+e.message);
    }
  }
  return {job:row.job,moves:await check(row.job)};
}

async function factoryComplexPlan(state,route={},options={}){
  const call=options.call??engineCall;
  const jobs=[],issues=[],notes=[],setups=[],indexing=[],coverage=[];
  const result={jobs,issues,notes,setups,indexing,coverage,verified:false};
  const issue=m=>{if(!issues.includes(m))issues.push(m);};
  const {source,meta,cad,blank}=state;
  if(!cad?.bounds_mm||source?.machine?.model!=="xyz"||source.dual_channels||!state.scan?.setups?.length||
     state.library?.pending||!meta?.material||!["box","current"].includes(blank?.kind)||
     cad.mesh?.exact_faces===false||cad.mesh?.edges_truncated){
    issue("複合工序需完整三軸模型、材料、工裝與已對位方料。");return result;
  }
  const plan=factoryMachiningPlan(state),{bounds,features,paths}=plan;
  if(!features.length&&!cad.faces?.length){plan.issues.forEach(issue);return result;}
  const {allowance:a,width,height,thickness}=bounds,safe=a+5;
  if(![width,height,thickness].every(n=>Number.isFinite(n)&&n>0)||!Number.isFinite(a)||a<0){
    issue("毛坯與模型座標無效。");return result;
  }
  const raw=(source.tools??[]).filter(t=>!source.tools.some(s=>s!==t&&(s.id===t.id||
    s.slot<t.slot+(t.occupied_slots??1)&&t.slot<s.slot+(s.occupied_slots??1))));
  const tools=raw.map(t=>factoryMachiningTool(t,source,meta.material,typeof CAM_MATERIALS==="undefined"?null:CAM_MATERIALS))
    .filter(Boolean).sort((x,y)=>y.diameter-x.diameter||x.slot-y.slot);
  const recipe=raw.map(t=>factoryComplexRecipe(t,source.machine,meta.material)).filter(Boolean);
  const jobFor=(method,t,p)=>({version:1,method,parameters:{...p,safe},post:source.project_post??"linuxcnc",
    feed_mm_min:t.feed,entry_feed_mm_min:t.entry,spindle_rpm:t.rpm});
  const add=(feature,stage,tool,job,dependsOn=[],extra={})=>{
    if(jobs.length>=128){issue("複合工序超過 128 道，請分批規劃。");return null;}
    if(dependsOn.some(id=>!id||!jobs.some(j=>j.id===id))){issue("缺少前序工法，已停止相依工序。");return null;}
    const id="P9-"+String(jobs.length+1).padStart(3,"0");
    const row={id,side:feature.side,feature:feature.id,stage,tool,method:job.method,job:structuredClone(job),
      dependsOn:[...dependsOn],verified:false,...extra};
    jobs.push(row);return id;
  };
  const trial=factoryProvePaths(state);
  const pockets=features.filter(f=>["slot","pocket","step"].includes(f.kind)).sort((x,y)=>x.depth-y.depth);
  const byFeature=new Map();
  let adaptiveBudget=3;
  for(const f of pockets){
    if(jobs.length>=128){issue("複合工序超過 128 道，請分批規劃。");break;}
    const hold=m=>issue(f.id+" · "+uiText(m));
    if(!factoryMachiningRegion(f,bounds)){hold("口袋邊界或島嶼拓樸無效。");continue;}
    const rows=paths.filter(p=>p.feature===f.id&&p.side===f.side);
    const rough=rows.find(r=>r.stage==="rough"),floor=rows.find(r=>r.stage==="finish");
    if(!rough?.job||!floor?.job){hold("口袋缺可用的開粗或精加工刀具。");continue;}
    const p=rough.job.parameters;
    const eligible=options.adaptive!==false&&f.closed&&f.kind!=="slot"&&adaptiveBudget>0&&
      f.size[0]*f.size[1]/(p.dia*p.dia)<180&&f.boundary.length+f.islands.flat().length<=120;
    if(eligible)adaptiveBudget--;
    let path;
    try{path=await factoryComplexRough(f,rough,call,eligible,notes);}
    catch(e){if(e?.name==="AbortError")throw e;hold(e.message);continue;}
    const earlier=pockets.filter(s=>s.side===f.side&&s.depth<f.depth&&byFeature.has(s.id));
    const prev=earlier.length?[byFeature.get(earlier.at(-1).id)]:[];
    let tail=add(f,"rough",rough.tool,path.job,prev,path.adaptive?{adaptive:path.adaptive}:{});
    const t=tools.find(t=>t.id===floor.tool);
    if(!tail||!t)continue;
    if(p.dia>t.diameter){
      const rest=factoryComplexRest(f,{...p,diameter:p.dia},path.moves,t,safe);
      if(rest){
        const job=jobFor("rest_flat",t,rest.parameters);
        try{
          const check=await call("plan",structuredClone(job));
          if(check?.method==="rest_flat"&&check.machine==="xyz"&&check.moves?.some(m=>m.kind==="cut"))
            tail=add(f,"rest",t.id,job,[tail],{stockSource:tail,residualCells:rest.residual});
          else hold("殘料格沒有可切削路徑，請核對內角。");
        }catch(e){if(e?.name==="AbortError")throw e;hold("殘料格沒有可切削路徑，請核對內角。");}
      }else notes.push(f.id+" · "+uiText("無獨立清角格，保留全區精銑。"));
    }
    const finish=structuredClone(floor.job);
    finish.parameters.side=f.closed?Math.min(p.side,.05):0;
    tail=add(f,"floor",floor.tool,finish,[tail]);
    const walls=trial.jobs.filter(j=>j.feature===f.id&&j.side===f.side&&["wall","island"].includes(j.stage));
    for(const wall of walls)tail=add(f,wall.stage,wall.tool,wall.job,[tail]);
    if(!f.closed)hold("開放台階僅安排區域銑削，進退刀與側壁待核對。");
    else if(walls.length!==1+f.islands.length)hold("內壁或島嶼輪廓未完整排入。");
    if(tail)byFeature.set(f.id,tail);
  }

  // Never add a second drill for a hole already bound to the base program.
  const baseOps=route?.result?.project?.operations??[];
  const routed=new Set();
  if(baseOps.length)for(const setup of route.setups??[])for(const group of setup.groups??[])
    for(const h of group.holes??[])if(baseOps.some(o=>o.setup===setup.id&&
      ["drill","peck","chip_break"].includes(o.job?.method)&&
      (o.hole_edges?.includes(h.opening)||o.job.parameters.holes?.some(([x,y])=>Math.hypot(x-h.x,y-h.y)<1e-5))))
      routed.add(h.id);
  const reach=(t,z)=>t.flute>=z&&t.stickout>z+1;
  const drill=(f,allowance=0)=>{
    const angle=t=>t.point_angle_deg;
    const deep=t=>f.depth+allowance+f.dia/2/Math.tan(angle(t)*Math.PI/360)+.5;
    const t=tools.find(t=>t.role==="drill"&&Math.abs(t.diameter-f.dia)<1e-5&&angle(t)>0&&angle(t)<180&&reach(t,deep(t)));
    if(!t||!f.through||Math.abs(f.top)>1e-5||!(f.depth>0)){
      issue(f.id+" · "+uiText("直通孔缺可用的鑽頭、鑽尖角或完整深度。"));return;
    }
    const p={holes:[[f.x,f.y]],dia:t.diameter,angle:angle(t),depth:deep(t)};
    if(f.depth>=3*f.dia)p.peck=Math.min(t.down,f.dia/2);
    return add(f,"drill",t.id,jobFor(p.peck?"peck":"drill",t,p));
  };
  for(const f of features.filter(f=>["hole","counterbore","stepped"].includes(f.kind))){
    if(["tap","omit","manual"].includes(f.intent))continue;
    if(f.kind==="counterbore"){
      const parts=trial.jobs.filter(j=>j.feature===f.id&&j.side===f.side);
      const pilot=parts.find(j=>j.stage==="pilot"),shoulder=parts.find(j=>j.stage==="shoulder");
      if(!pilot||!shoulder||shoulder.dependsOn!==pilot.id||routed.has(f.id)){
        issue(f.id+" · "+uiText("沉座孔缺可追溯的底孔與孔肩工序。"));continue;
      }
      const id=add(f,"pilot",pilot.tool,pilot.job);
      add(f,"shoulder",shoulder.tool,shoulder.job,[id]);
      if(f.intent!=="drill")issue(f.id+" · "+uiText("沉座依實體試排，須覆核圖面公差與加工意圖。"));
    }else if(f.kind!=="hole"||f.intent!=="drill"){
      issue(f.id+" · "+uiText("複合孔或孔加工意圖待核對。"));
    }else if(!f.through){
      const t=tools.find(t=>t.role==="flat"&&t.diameter<f.dia-.1&&t.diameter*2>f.dia+.05&&reach(t,f.depth));
      if(!t||Math.abs(f.top)>1e-5||!(f.depth>0&&f.depth<thickness)){
        issue(f.id+" · "+uiText("盲孔缺少可全徑到深的螺旋銑刀。"));continue;
      }
      add(f,"blind",t.id,jobFor("helix_bore",t,{holes:[[f.x,f.y]],dia:t.diameter,hole_dia:f.dia,
        depth:f.depth,pitch:Math.min(t.down,t.diameter*.12),chord:.01}));
      issue(f.id+" · "+uiText("請確認盲孔平底要求與刀具中心切削能力。"));
    }else if(!routed.has(f.id))drill(f,f.side==="A"?a:0);
  }

  const edgeSeen=new Set();
  for(const spec of options.edges??state.edgeIntents??[]){
    const f=features.find(r=>r.id===spec?.feature),m=spec?.method,w=spec?.width,angle=spec?.angle;
    if(!f||edgeSeen.has(f.id)||!["chamfer","deburr"].includes(m)||
      !(f.kind==="contour"&&f.rectangle||f.closed&&byFeature.has(f.id))||
      !Number.isFinite(w)||w<.01||w>=Math.min(...f.size)/2||!Number.isFinite(angle)||angle<1||angle>179||
      !(w/Math.tan(angle*Math.PI/360)<f.depth)||f.boundary.length>511){
      issue("倒角與去毛邊需指定不重複的已加工邊、寬度及刀具夾角。");continue;
    }
    edgeSeen.add(f.id);
    const tool=recipe.find(t=>t.raw.role==="v"&&t.raw.v_angle_deg===angle&&t.raw.tip_radius_mm===0&&
      t.diameter>2*w&&reach(t,w/Math.tan(angle*Math.PI/360)));
    if(!tool){issue(f.id+" · "+uiText("缺同夾角的尖端 V 刀或材料切削參數。"));continue;}
    const ring=f.boundary.map(v=>v.slice());
    const ccw=ring.reduce((s,[x,y],i)=>s+x*ring[(i+1)%ring.length][1]-y*ring[(i+1)%ring.length][0],0)>0;
    const air_side=ccw===(f.kind==="contour")?"right":"left";
    const job=jobFor(m,tool,{path:[...ring,ring[0]],angle,air_side,bevel:w,tip_radius_mm:0,v_diameter_mm:tool.diameter});
    add(f,m,tool.id,job,byFeature.has(f.id)?[byFeature.get(f.id)]:[]);
  }

  const faces=cad.faces??[];
  const complex=faces.some(f=>/BSpline|Bezier|Sphere|Torus|SurfaceOfRevolution/.test(f.surface))||
    features.some(f=>f.kind==="slope");
  if(complex||options.surface===true){
    if(typeof autoEnvelope!=="function")issue("缺少曲面投影引擎，無法建立三軸曲面工序。");
    else for(const frame of state.scan.setups){
      if(!["A","B"].includes(frame.id))continue;
      try{
        const env=autoEnvelope(cad,frame),{mesh,lo,hi,visible}=env;
        if(!visible.some(k=>{
          const z=mesh[k].map(p=>p[2]);
          return Math.max(...z)-Math.min(...z)>.001;
        }))continue;
        const depth=hi[2]-env.lowest;
        const primary=tools.find(t=>t.role==="flat"&&t.diameter<Math.min(width,height)&&reach(t,depth));
        const ball=recipe.filter(t=>t.raw.role==="ball"&&reach(t,depth)&&t.diameter<Math.min(width,height))
          .sort((x,y)=>x.diameter-y.diameter)[0];
        if(!primary||!ball||depth<=.01||Math.abs(hi[2])>1e-6||Math.abs(lo[0])+Math.abs(lo[1])>1e-5)
          throw Error("曲面需有效投影、完整平刀與球刀及材料參數。");
        const feature={id:frame.id+"-surface",side:frame.id},cell=Math.max(.01,Math.max(width,height)/40);
        const leave=Math.min(.3,depth*.15);
        const first=add(feature,"surface-rough",primary.id,jobFor("mesh_rough",primary,{
          mesh,mesh_origin:[0,0,0],grid_origin_mm:[0,0,0],nx:Math.ceil(width/cell),ny:Math.ceil(height/cell),base:lo[2],
          cell,dia:primary.diameter,down:Math.min(primary.down,depth),step:primary.step,side:leave,floor:leave}));
        add(feature,"surface",ball.id,jobFor("mesh_steep_shallow",ball,{
          surface_mesh:mesh,dia:ball.diameter,allow:0,surface_step:Math.min(ball.raw.presets.find(p=>p.material_id===meta.material).step_mm??ball.diameter*.1,ball.diameter*.2),
          split_angle:45}),[first]);
        issue("曲面為三軸可視投影，需檢查背切、夾持、球刀伸出及區域重疊。");
      }catch(e){issue(frame.id+" · "+e.message);}
    }
  }
  for(const {frame,holes} of factoryComplexIndex(state,issue)){
    const before=jobs.length;
    if(source.setups?.some(s=>(s.id===frame.id||s.wcs===frame.wcs)&&
      (JSON.stringify(s.model_axes)!==JSON.stringify(frame.model_axes)||
       JSON.stringify(s.model_origin_mm)!==JSON.stringify(frame.model_origin_mm)))){
      issue(frame.id+" · "+uiText("側面裝夾與既有工件座標衝突。"));continue;
    }
    for(const h of holes)drill({...h,side:frame.id,id:frame.id+"-"+h.opening,depth:-h.bottom});
    const count=jobs.length-before;
    if(count)setups.push(frame);
    indexing.push({side:frame.id,holes:holes.length,jobs:count,inferred:true});
    issue(frame.id+" · "+uiText("側面為推定重夾，請核對孔用途、穿出量、基準、夾具及實測座標。"));
  }
  for(const key of new Set(jobs.map(j=>j.feature))){
    const group=jobs.filter(j=>j.feature===key);
    coverage.push({feature:key,side:group[0].side,operations:group.map(j=>j.id),stages:group.map(j=>j.stage)});
  }
  if(state.scan.unresolved?.length)issue("仍有未判定的加工特徵。");
  return result;
}
