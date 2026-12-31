// P9 post-plan review. No program writes, machine commands, or release decisions.
// Keep triangles and preview pixels out of JSON evidence and report exports.
const factoryQualityGraphics=new WeakMap();
function factoryQualityGrid(cad,stock){
  const fail=()=>{throw Error("模型或 NC 剩料網格不足，無法比對。");};
  const v=a=>Array.isArray(a)&&a.length===3&&a.every(n=>Number.isFinite(n)&&Math.abs(n)<=1e6);
  if(!cad?.faces?.length||!stock||!v(stock.shape)||!stock.shape.every(n=>Number.isInteger(n)&&n>0)||
    !v(stock.model_origin_mm)||!Array.isArray(stock.model_axes)||stock.model_axes.length!==3||
    !stock.model_axes.every(v)||!Array.isArray(stock.bounds_mm)||stock.bounds_mm.length!==2||
    !stock.bounds_mm.every(v)||!Array.isArray(stock.occupied)||stock.occupied.length%2)fail();
  const [nx,ny,nz]=stock.shape,n=nx*ny*nz,[lo,hi]=stock.bounds_mm,d=lo.map((x,i)=>(hi[i]-x)/stock.shape[i]);
  if(n>1500000||nx*ny>200000||nx>4096||ny>4096||d.some(x=>x<1e-7))fail();
  const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
  const axes=stock.model_axes;
  if(axes.some((a,i)=>axes.some((b,j)=>Math.abs(dot(a,b)-Number(i===j))>1e-7)))fail();
  const [a,b,z]=axes;
  if(dot(z,[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]])<.999999)fail();
  const cells=new Uint8Array(n),rays=new Map(),pixels=new Uint8Array(nx*ny);
  let count=0,prev=0,triangles=0,visits=0,outside=false;
  for(let i=0;i<stock.occupied.length;i+=2){
    const l=stock.occupied[i],h=stock.occupied[i+1];
    if(!Number.isInteger(l)||!Number.isInteger(h)||l<prev||h<=l||h>n)fail();
    cells.fill(1,l,h);count+=h-l;prev=h;
  }
  // Project the target triangles into the material frame. Intersect a ray
  // through each XY column centre and retain every interval, including islands.
  function local(p){
    if(!v(p))fail();
    const offset=p.map((x,i)=>x-stock.model_origin_mm[i]);
    return axes.map((axis,k)=>{
      const q=dot(axis,offset);
      if(q<lo[k]-1e-6||q>hi[k]+1e-6)outside=true;
      return (q-lo[k])/d[k];
    });
  }
  for(const f of cad.faces){
    if(!Array.isArray(f.triangles_mm)||!f.triangles_mm.length||
      f.triangle_count!=null&&f.triangle_count!==f.triangles_mm.length)fail();
    for(const t of f.triangles_mm){
      if(++triangles>180000||!Array.isArray(t)||t.length!==3)fail();
      const [A,B,C]=t.map(local),u=B[0]-A[0],w=C[0]-A[0],p=B[1]-A[1],q=C[1]-A[1],det=u*q-w*p;
      if(Math.abs(det)<1e-12)continue;
      const start=k=>Math.max(0,Math.floor(Math.min(A[k],B[k],C[k])));
      const end=(k,m)=>Math.min(m-1,Math.floor(Math.max(A[k],B[k],C[k])));
      const x0=start(0),y0=start(1),x1=end(0,nx),y1=end(1,ny);
      visits+=Math.max(0,x1-x0+1)*Math.max(0,y1-y0+1);
      if(visits>6000000)fail();
      for(let y=y0;y<=y1;y++)for(let x=x0;x<=x1;x++){
        const X=x+.5-A[0],Y=y+.5-A[1],i=(q*X-w*Y)/det,j=(u*Y-p*X)/det;
        if(i< -1e-10||j< -1e-10||i+j>1+1e-10)continue;
        const id=y*nx+x;
        if(!rays.has(id))rays.set(id,[]);
        const row=rays.get(id);
        if(row.length>512)fail();
        row.push(A[2]+i*(B[2]-A[2])+j*(C[2]-A[2]));
      }
    }
  }
  let missing=0,excess=0,unverified=0,target=0,first=null;
  for(let i=0;i<pixels.length;i++){
    const heights=(rays.get(i)??[]).sort((x,y)=>x-y).filter((x,k,l)=>k===0||x-l[k-1]>1e-8);
    if(heights.length%2){pixels[i]=4;unverified+=nz;continue;}
    let j=0;
    for(let k=0;k<nz;k++){
      const z=k+.5;
      while(j<heights.length&&heights[j]<z-1e-8)j++;
      if(j<heights.length&&Math.abs(heights[j]-z)<=1e-8){unverified++;if(!pixels[i])pixels[i]=4;continue;}
      const exists=cells[i+k*pixels.length],inside=j%2;
      target+=inside;
      if(exists===inside){if(exists&&!pixels[i])pixels[i]=1;continue;}
      if(inside){missing++;pixels[i]=3;}
      else{excess++;if(pixels[i]!==3)pixels[i]=2;}
      if(!first)first=[i%nx,Math.floor(i/nx),k].map((x,l)=>lo[l]+(x+.5)*d[l]);
    }
  }
  if(!target)fail();
  const cell=d[0]*d[1]*d[2];
  const summary={shape:[nx,ny,nz],pitch_mm:d,count,volume_mm3:count*cell,target,unverified,outside,
    missing,excess,missing_mm3:missing*cell,excess_mm3:excess*cell,first_mm:first};
  factoryQualityGraphics.set(summary,{pixels,nx,ny});
  return summary;
}

function factoryQualityCoverage(state,plan,project,programs){
  const rows=[],seen=new Set(),ops=new Map(),jobs=plan.jobs??[],features=[];
  function add(side,id,label,required,matched,missing){
    rows.push({side,id,label,required,ops:matched.map(o=>o.id),missing});
  }
  const sets=state.scan?.setups??[];
  for(const s of sets){
    for(const h of s.holes??[]){
      const g=state.groups?.find(g=>g.holes?.some(q=>q.id===h.id));
      const selected=plan.route?.setups?.find(r=>r.groups?.some(x=>x.holes?.some(q=>q.id===h.id)));
      const side=selected?.id??(["A","B"].includes(g?.rule?.entry)?g.rule.entry:s.id);
      const selectedHole=selected?.groups?.flatMap(g=>g.holes??[]).find(q=>q.id===h.id);
      features.push({side,id:h.id,label:"孔",group:g,h:selectedHole??(side!==s.id&&h.reverse?h.reverse:h)});
    }
    for(const p of s.pockets??[])features.push({side:s.id,id:s.id+"-"+p.face,label:"區域",p});
  }
  for(const p of programs)for(const o of p.ops??[])ops.set(o.id,{...o,side:p.id});
  for(const p of project?.setups??[]){
    if(state.blank?.kind!=="box"||!["A","B"].includes(p.id))continue;
    const list=[...ops.values()].filter(o=>o.side===p.id);
    const required=["face","rect_profile"];
    add(p.id,p.id+"-stock","方料",required,list.filter(o=>required.includes(o.method)),required.filter(m=>!list.some(o=>o.method===m)));
  }
  for(const f of features){
    if(seen.has(f.id))continue;
    seen.add(f.id);
    const stages=jobs.filter(j=>j.feature===f.id&&j.side===f.side);
    const matches=[...ops.values()].filter(o=>{
      if(o.side!==f.side)return false;
      if(stages.some(j=>j.id===o.id&&j.tool===o.tool&&j.method===o.method))return true;
      if(!f.h||!f.group?.no||f.group.no!==o.group)return false;
      // Group labels can be shared. Check this exact opening or its
      // physical position in the selected setup, never just the label.
      const op=project.operations.find(v=>v.id===o.id&&v.setup===f.side);
      if(op?.hole_edges?.length&&f.h.opening)return op.hole_edges.includes(f.h.opening);
      return op?.job?.parameters?.holes?.some(p=>Math.hypot(p[0]-f.h.x,p[1]-f.h.y)<1e-5);
    });
    const has=m=>matches.some(o=>o.method===m||stages.some(j=>j.id===o.id&&j.stage===m));
    let required;
    if(f.p)required=["rough","floor","wall",...(f.p.islands?.length?["island"]:[])];
    else if(f.h.kind!=="hole")required=["pilot","shoulder"];
    else if(f.group?.rule?.kind==="tap")required=["drill","tap"];
    else if(f.group?.rule?.kind==="drill")required=[!f.h.through&&has("blind")?"blind":"drill"];
    else required=["intent"];
    const missing=required.filter(m=>!(has(m)||m==="drill"&&["peck","chip_break"].some(has)));
    add(f.side,f.id,f.label,required,matches,missing);
  }
  for(const j of jobs){
    const actual=ops.get(j.id),ok=!!actual&&actual.side===j.side&&actual.tool===j.tool&&actual.method===j.method;
    add(j.side,j.feature,"補充工序",[j.stage],ok?[actual]:[],ok?[]:[j.stage]);
  }
  for(const f of state.scan?.unresolved??[])add(f.side??"—",String(f.id??f.face??"—"),"未定位",[],[],["intent"]);
  return rows;
}

// Screening ratios are flags for engineering review, never shop limits.
function factoryQualityWalls(state){
  const rows=[],b=state.blank??{},dims=state.cad?.bounds_mm;
  const [w,h,t]=dims?.length===2?dims[1].map((v,k)=>v-dims[0][k]):[b.width,b.height,b.thickness];
  if(![w,h,t].every(v=>Number.isFinite(v)&&v>0))return rows;
  function mark(side,id,kind,gap,depth){
    if(!Number.isFinite(gap)||!Number.isFinite(depth)||gap<=1e-7||depth<=0||gap>=1&&depth/gap<6)return;
    rows.push({side,id,kind,mm:gap,ratio:depth/gap});
  }
  for(const side of state.scan?.setups??[]){
    const holes=side.holes??[];
    if(holes.length>1200)throw Error("特徵過多，請縮小分批覆核範圍。");
    for(const [i,hole] of holes.entries()){
      const {id,x,y,top,bottom}=hole,r=hole.dia/2,depth=top-bottom;
      mark(side.id,id,"孔至邊緣",Math.min(x,y,w-x,h-y)-r,depth);
      if(!hole.through)mark(side.id,id,"盲孔底厚",t+bottom,hole.dia);
      for(let j=0;j<i;j++){
        const other=holes[j],overlap=Math.min(other.top,top)-Math.max(other.bottom,bottom);
        if(overlap>0)mark(side.id,id+" / "+other.id,"孔間薄壁",Math.hypot(other.x-x,other.y-y)-r-other.dia/2,overlap);
        if(rows.length>512)throw Error("特徵過多，請縮小分批覆核範圍。");
      }
    }
    for(const p of side.pockets??[]){
      if(!p.boundary?.length)continue;
      let left=Infinity,right=-Infinity,low=Infinity,high=-Infinity;
      for(const [x,y] of p.boundary){
        left=Math.min(x,left);right=Math.max(x,right);low=Math.min(y,low);high=Math.max(y,high);
      }
      const span=Math.min(right-left,high-low);
      if(p.closed)mark(side.id,p.face,"腔壁",Math.min(left,w-right,low,h-high),p.depth);
      mark(side.id,p.face,"腔底厚度",t-p.depth,Math.max(right-left,high-low));
      if(span>0&&p.depth/span>=2)rows.push({side:side.id,id:p.face,kind:"深腔",mm:span,ratio:p.depth/span});
    }
  }
  return rows;
}

function factoryQualityLoads(project){
  const result=[],m=project?.machine??{},tools=new Map((project?.tools??[]).map(t=>[t.id,t]));
  const pos=x=>Number.isFinite(x)&&x>0;
  for(const op of project?.operations??[]){
    const t=tools.get(op.tool)??{},job=op.job??{},p=job.parameters??{},d=t.diameter_mm;
    const rpm=job.spindle_rpm,feed=job.feed_mm_min,mmPerRev=pos(rpm)&&pos(feed)?feed/rpm:null;
    const chip=mmPerRev&&Number.isInteger(t.flutes)&&t.flutes>0?mmPerRev/t.flutes:null;
    const reach=pos(t.stickout_mm)&&pos(d)?t.stickout_mm/d:null;
    const preset=t.presets?.find(x=>x.material_id===project.material_id);
    const reference=preset?.speed_mode==="rpm"?preset.speed:null;
    const refRev=preset?.feed_mode==="minute"&&pos(reference)?preset.feed/reference:
      preset?.feed_mode==="tooth"?preset.feed*t.flutes:preset?.feed_mode==="rev"?preset.feed:null;
    const flags=[],stops=[];
    if(!t.id||!pos(d)||!pos(t.flute_mm)||!reach||t.flute_mm>t.stickout_mm)flags.push("刀具幾何待補");
    if(reach>=4)flags.push("長伸出比");
    if(pos(p.depth)&&p.depth/d>4)flags.push("深度徑比偏高");
    if(pos(p.depth)&&pos(t.stickout_mm)&&p.depth>=t.stickout_mm)stops.push("刀具伸出不足");
    if(pos(p.down)&&pos(t.flute_mm)&&p.down>t.flute_mm)stops.push("每層切深超過刃長");
    if(!pos(m.max_spindle_rpm)||!pos(m.max_cutting_feed_mm_min))flags.push("機台速限待補");
    if(pos(m.max_spindle_rpm)&&rpm>m.max_spindle_rpm||pos(m.max_cutting_feed_mm_min)&&
       [feed,job.entry_feed_mm_min].some(x=>x>m.max_cutting_feed_mm_min))stops.push("超過機台速限");
    const ratio=pos(refRev)&&pos(mmPerRev)?mmPerRev/refRev:null;
    if(!chip||!ratio)flags.push("缺少每齒進給或同材質基準");
    if(ratio>1+1e-6||pos(reference)&&rpm>reference||pos(preset?.step_mm)&&p.step>preset.step_mm||
        pos(preset?.down_mm)&&p.down>preset.down_mm)flags.push("超出既有刀具配方");
    const removal=pos(feed)&&pos(p.down)&&pos(p.step)&&["face","pocket","pocket_islands","rect_pocket","adaptive"].includes(job.method)?
      feed*p.down*p.step/1000:null;
    result.push({side:op.setup,id:op.id,tool:op.tool,rpm,feed,chip,reach,ratio,removal,flags,stops});
  }
  return result;
}
async function factoryQualitySolid(command,input){
  const bridge=typeof document==="undefined"?null:document.querySelector('meta[name="axiscam-step"]');
  if(!bridge||command!=="exact-stock")throw Error("缺少桌面實體比對服務。");
  const res=await streamFetch("/exact-stock",{method:"POST",headers:{"X-AxisCAM-Key":bridge.content,
    "Content-Type":"application/json"},body:JSON.stringify(input)},"核對實體殘料與缺料");
  if(!res.ok)throw Error("實體比對未完成。");
  return res.json();
}
async function factoryQuality(state,plan={},options={}){
  const out={version:1,virtual_only:true,allowed:false,status:"review",issues:[],remedies:[],coverage:[],
    loads:[],walls:[],exact:{status:"unknown"},grid:null,collision:null,checked:0,total:0};
  const warn=(why,fix,blocked=false)=>{
    if(why&&!out.issues.includes(why))out.issues.push(why);
    if(fix&&!out.remedies.includes(fix))out.remedies.push(fix);
    if(blocked||out.status!=="blocked")out.status=blocked?"blocked":"unknown";
  };
  const route=plan.route??state.plans?.[state.choice],r=route?.result;
  const project=plan.project??r?.project,programs=plan.programs??r?.programs??[],jobs=plan.jobs??[];
  const same=(a,b)=>a===b||!!a&&!!b&&typeof a==="object"&&typeof b==="object"&&
    Array.isArray(a)===Array.isArray(b)&&Object.keys(a).length===Object.keys(b).length&&
    Object.keys(a).every(k=>Object.hasOwn(b,k)&&same(a[k],b[k]));
  const fix="請按工序重新產生分面程式，重讀最終 NC 並核對前後面剩料。";
  if(!Array.isArray(programs)||!Array.isArray(jobs)||!project||!Array.isArray(project.operations)||
     jobs.length>512||project.operations.length>1024||programs.length>32){
    warn("缺少可逐道核對的完整工單。",fix);return out;
  }
  const cad=state.cad,revision=r?.revision,stamp=JSON.stringify([revision,project,programs,jobs,options.rapid]);
  const current=()=>revision===r?.revision&&cad===state.cad&&same(project,r?.project??project)&&
    same(programs,r?.programs)&&stamp===JSON.stringify([r?.revision,plan.project??r?.project,plan.programs??r?.programs,plan.jobs??[],options.rapid]);
  out.revision=revision;out.drawing=cad?.sha256;
  const addIssues=items=>{for(const i of items??[])if(typeof i==="string"&&i)warn(i);};
  addIssues(plan.issues);addIssues(r?.blockers);
  if(!state.scan?.setups?.length||state.scan.unresolved?.length||state.scan.warnings?.length)
    warn("有未定位或未完整辨識的加工區。","核對圖面標註、特徵方向與未辨識面。");
  const asPlan={...plan,route};
  out.coverage=factoryQualityCoverage(state,asPlan,project,programs);
  out.total=out.coverage.length;out.checked=out.coverage.filter(f=>!f.missing.length).length;
  if(!out.total||out.checked!==out.total)warn("特徵仍缺指定工序或回讀對應。","從下表核對漏排的面、孔群、底面與側壁。");
  try{out.walls=factoryQualityWalls(state);}catch{warn("特徵過多，請縮小分批覆核範圍。");}
  if(out.walls.length)warn("薄壁、薄底或深腔有待覆核。","核對最薄處、兩側支撐、夾持變形及刀具可達性。");
  out.loads=factoryQualityLoads(project);
  if(out.loads.some(o=>o.stops.length))warn("刀具可達性或機台上限不符。","另選合適實刀與製程，重新核對刀柄和刀桿間隙。",true);
  if(out.loads.some(o=>o.flags.length))warn("有長刀、配方差異或缺少負荷基準。","對照實刀、材料與已核准配方，另核主軸負荷及振動。");
  if(!programs.length||!r?.verified||!revision||!current()||
    !cad?.sha256||cad.sha256!==project.cad?.sha256||!same(cad.exchange_placement,project.cad?.exchange_placement)){
    warn("CAD、分面程式或工單版本不完整。",fix,!!r?.verified);return out;
  }
  const flat=programs.flatMap(p=>(p.ops??[]).map(o=>({...o,side:p.id})));
  const ordered=new Map(flat.map((o,i)=>[o.id,i]));
  if(!flat.length||flat.length!==project.operations.length||flat.length!==ordered.size||
    programs.length!==project.setups?.length||programs.some((p,i)=>!p.verified||!p.ops?.length||!p.nc||!p.nc_sha256||
      !p.revision||!p.stock?.after_sha256||!p.stock?.before_sha256||p.id!==project.setups[i].id||
      i&&(p.depends_on!==programs[i-1].revision||p.stock.before_sha256!==programs[i-1].stock.after_sha256))||
    flat.some((o,i)=>{
      const q=project.operations[i];
      return o.id!==q.id||o.tool!==q.tool||o.side!==q.setup||o.method!==q.job?.method;
    })||jobs.some(j=>{
      const rank=ordered.get(j.id),o=flat[rank],deps=Array.isArray(j.dependsOn)?j.dependsOn:j.dependsOn?[j.dependsOn]:[];
      return !o||o.side!==j.side||o.tool!==j.tool||o.method!==j.method||!same(project.operations[rank].job,j.job)||
        deps.some(id=>!(ordered.get(id)<rank));
    }))warn("工序、刀號、前置條件或剩料鏈不符。",fix,true);
  const review=options.collision??(typeof factoryProveCollision==="function"?factoryProveCollision:null);
  try{
    if(typeof review!=="function")throw Error();
    out.collision=await review({...state,rapid:options.rapid??state.rapid,choice:0,
      plans:[{...route,result:{...r,project,programs}}]});
    const c=out.collision;
    if(c?.status!=="review"||!c.virtualOnly||c.programs!==programs.length||!(c.segments>0)||c.issues!==0)
      warn("最終 NC 逐段回讀或防撞範圍未完整通過。","按首個風險的面別、刀號和 NC 行號定位後重算。",c?.status==="blocked");
  }catch{warn("最終 NC 尚未獨立回讀。",fix);}
  try{
    const call=options.call??engineCall;
    const grid=factoryQualityGrid(cad,r.stock);
    const probe=await call("stock-probe",{stock:r.stock,points:[]});
    if(probe.cells!==grid.count||!Number.isFinite(probe.volume_mm3)||
       Math.abs(grid.volume_mm3-probe.volume_mm3)>1e-6*Math.max(1,grid.volume_mm3)||
       !Number.isFinite(programs.at(-1).stock.remaining_mm3)||
       Math.abs(programs.at(-1).stock.remaining_mm3-probe.volume_mm3)>1e-6*Math.max(1,grid.volume_mm3))
      warn("最終剩料量和原生網格不同。",fix,true);
    out.grid=grid;
    if(grid.outside||grid.unverified)warn("模型超出素材或有射線無法判讀。","確認模型為封閉實體、原點與素材範圍一致。");
    if(grid.missing||grid.excess)warn("剩料網格與成品模型有差異。","核對色圖、格距與原始實體差集，再判斷實際過切或殘料。");
  }catch{warn("模型或 NC 剩料網格不足，無法比對。",fix);}
  if(options.exact===false)warn("尚未完成原始 CAD 實體差集。");
  else try{
    const exact=typeof options.exact==="function"?options.exact:factoryQualitySolid;
    if(!project.cad.exchange_base64&&!project.cad.exchange_asset_sha256)throw Error();
    const s=await exact("exact-stock",{project,display_mm:.05});
    if(s.target_status!=="solid"||!Number.isFinite(s.step)||s.step!==s.last_step||s.step<=0||
      !Array.isArray(s.positioning_contact_steps)||s.rotary_sweep||
      ![s.residual_mm3,s.missing_mm3,s.gouge_mm3].every(v=>Number.isFinite(v)&&v>=0))throw Error();
    out.exact={status:"review",missing_mm3:s.missing_mm3,excess_mm3:s.residual_mm3,
      gouge_mm3:s.gouge_mm3,contacts:s.positioning_contact_steps.length,source:s.bounds_source};
    if(s.bounds_source!=="explicit")warn("實體差集未採用明確素材外框。","核對實體比較與回讀採用同一毛坯。");
    if(s.gouge_mm3>0||s.missing_mm3>0||s.residual_mm3>0||s.positioning_contact_steps.length){
      out.exact.status="blocked";
      warn("實體差集有缺料、過切、殘料或非切削接觸。","核對設計留量、原始缺料、工序深度與回退路徑。",true);
    }
    if(Array.isArray(s.missing_triangles)&&Array.isArray(s.residual_triangles)&&
      s.missing_triangles.length+s.residual_triangles.length<=200000)
      factoryQualityGraphics.set(out.exact,{missing:s.missing_triangles,excess:s.residual_triangles});
  }catch{warn("原始 CAD 實體比對未完成。","請在桌面工作台載入同版 STEP 或 IGES 實體，核對支援的工法。");}
  if(!current()){
    out.exact={status:"unknown"};out.grid=null;out.collision=null;
    warn("比對期間工單已變更。",fix,true);
  }
  return out;
}

function factoryQualityPanel(host,state,ctx){
  const {section,add,button,table}=ctx.view,q=ctx.quality;
  const root=add(host,"div",undefined,"fq-review");
  root.dataset.quality="panel";
  if(!q){add(root,"p","尚未建立加工完成度報告。");return;}
  const text=s=>uiText(s),fmt=x=>Number.isFinite(x)?+x.toFixed(5):"—";
  const intro=section(root,"整件加工完成度");
  intro.dataset.status=q.status;
  const head=add(intro,"div",undefined,"fp-line");
  add(head,"strong",q.status==="blocked"?"有風險，停止沿用":q.status==="unknown"?"資料或工序待補":"已檢範圍待覆核",q.status==="review"?"":"fp-warning");
  add(head,"b",text("有回讀對應的檢查項")+" "+q.checked+" / "+q.total);
  if(typeof ctx.resolve==="function")button(head,"試算改善方案並重驗","resolve-quality",()=>ctx.resolve(),"fp-primary");
  if(ctx.plan&&typeof ctx.plan==="object"&&q.exact.status==="unknown"){
    button(head,"原始 CAD 實體差集","quality-solid",async()=>{
      const plan=ctx.plan;
      const result=await factoryQuality(state,plan,{rapid:ctx.watch?.config?.rapid??state.rapid});
      if(!root.isConnected||ctx.plan!==plan||ctx.quality!==q)return;
      ctx.quality=result;
      host.replaceChildren();factoryQualityPanel(host,state,ctx);
      await ctx.qualityChanged?.(result);
    });
  }
  add(intro,"p","完成度只統計工序對應，不能證明公差、表面品質或實機安全。");
  const line=add(intro,"div",undefined,"fq-twin");
  const notices=section(line,"未完成與風險");
  for(const msg of q.issues.slice(0,5))add(notices,"p",msg,"fp-warning");
  if(q.issues.length>5){
    const more=add(notices,"details");add(more,"summary","其餘待核對項目");
    for(const msg of q.issues.slice(5))add(more,"p",msg);
  }
  const fixes=section(line,"建議處理順序");
  for(const msg of q.remedies)add(fixes,"p",msg);
  const visual=section(root,"成品與最終剩料差異");
  const grid=q.grid,g=factoryQualityGraphics.get(grid),mesh=factoryQualityGraphics.get(q.exact);
  if(g){
    const card=add(visual,"div",undefined,"fq-twin");
    const canvas=add(card,"canvas",undefined,"fq-map");
    canvas.setAttribute("aria-label",text("剩料網格俯視圖"));canvas.dataset.quality="map";
    canvas.width=g.nx;canvas.height=g.ny;
    const draw=canvas.getContext("2d"),image=draw.createImageData(g.nx,g.ny);
    const colors=[[243,247,250,255],[58,126,139,255],[233,157,33,255],[199,54,66,255],[119,87,158,255]];
    for(let i=0;i<g.pixels.length;i++){
      const dst=((g.ny-1-Math.floor(i/g.nx))*g.nx+i%g.nx)*4;
      image.data.set(colors[g.pixels[i]],dst);
    }
    draw.putImageData(image,0,0);
    canvas.style.aspectRatio=(g.nx*grid.pitch_mm[0])+" / "+(g.ny*grid.pitch_mm[1]);
    const labels=add(card,"div");
    add(labels,"strong","材料座標俯視投影");
    add(labels,"p","青色相符，紅色疑似缺料，橙色疑似殘料，紫色未判定。同一欄優先標出缺料。");
    add(labels,"p",text("格距 mm")+" "+grid.pitch_mm.map(fmt).join(" × "));
    if(grid.first_mm)add(labels,"p",text("首個差異格中心 mm")+" "+grid.first_mm.map(fmt).join(", "));
    add(labels,"p",text("未判定格數")+" "+grid.unverified);
  }else add(visual,"p","模型或 NC 剩料網格不足，無法比對。","fp-warning");
  const exact=q.exact;
  const rows=[];
  if(grid)rows.push([text("NC 剩料格中心"),fmt(grid.missing_mm3),fmt(grid.excess_mm3),"—","—"]);
  if(exact.status!=="unknown")rows.push([text("原始 CAD 實體差集"),fmt(exact.missing_mm3),fmt(exact.excess_mm3),fmt(exact.gouge_mm3),exact.contacts]);
  table(visual,"quality-stock",["來源","缺料 mm³","殘料 mm³","過切 mm³","非切削接觸段"],rows);
  add(visual,"p","網格只比對格中心。實體差集由原始 CAD 與計畫刀路另算。缺料包含原料不足，不可全部當成過切。");
  if(mesh&&(mesh.missing.length||mesh.excess.length)&&typeof cadPicker==="function"){
    const show=add(visual,"details");
    add(show,"summary","展開 3D 差集，紅色缺料、橙色殘料");
    show.ontoggle=()=>{
      if(!show.open||show.querySelector(".fq-solid"))return;
      const box=add(show,"div",undefined,"fq-solid");
      const faces=[{id:text("缺料"),surface:"missing",rgb:[199,54,66],triangles_mm:mesh.missing},
        {id:text("殘料"),surface:"excess",rgb:[233,157,33],triangles_mm:mesh.excess}].filter(f=>f.triangles_mm.length);
      try{cadPicker(box,{kind:"exact_stock",faces,edges:[],deflection_mm:.05},"faces",[],()=>{});}
      catch{add(box,"p","無法顯示 3D 差集，請查閱體積表。");}
    };
  }
  const ops=section(root,"特徵與工序覆蓋");
  table(ops,"quality-coverage",["面","特徵","項目","需求","回讀工序","缺項"],q.coverage.map(o=>[
    o.side,o.id,text(o.label),o.required.join(" → "),o.ops.join(", ")||"—",o.missing.join(", ")||"—"]));
  const risk=section(root,"薄壁與加工穩定性");
  if(q.walls.length)table(risk,"quality-walls",["面","特徵","薄弱位置","尺寸 mm","幾何比值"],q.walls.map(w=>[
    w.side,w.id,text(w.kind),fmt(w.mm),fmt(w.ratio)]));
  add(risk,"p","幾何比值與進給配方僅供篩查。夾緊力、材料變形、實際切削力與振動仍須驗證。");
  table(risk,"quality-loads",["面","工序","刀號","伸出／刀徑","每齒 mm","每轉進給／基準","估計 cm³/min","待核對"],q.loads.map(o=>[
    o.side,o.id,o.tool,fmt(o.reach),fmt(o.chip),fmt(o.ratio),fmt(o.removal),[...o.stops,...o.flags].map(text).join(" · ")||"—"]));
  const nc=section(root,"最終 NC 獨立回讀");
  const c=q.collision;
  if(c){
    table(nc,"quality-replay",["分面","移動段數","風險","首個面別","工序","刀號","NC 行號"],[
      [c.programs,c.segments,c.issues,c.first?.side,c.first?.op,c.first?.tool,c.first?.line]]);
    for(const msg of c.reasons??[])add(nc,"p",msg);
  }else add(nc,"p","最終 NC 尚未獨立回讀。","fp-warning");
}
