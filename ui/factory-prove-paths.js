// Additional, independent XYZ geometry trials. These are alternatives to
// individual operations, never a replacement NC stream or a release input.
function factoryProvePaths(state){
  const jobs=[],issues=[];
  const issue=msg=>{if(!issues.includes(msg))issues.push(msg);};
  const source=state?.source,machine=source?.machine;
  if(machine?.model!=="xyz"||source.dual_channels||!state.scan?.setups?.length||
    !["box","current"].includes(state.blank?.kind)||state.library?.pending){
    issue("請先載入完整三軸裝夾、素材與刀庫資料。");return {jobs,issues};
  }
  const plan=factoryMachiningPlan(state),{features,paths,bounds,material}=plan;
  const {allowance:a,width:w,height:h,thickness:t}=bounds;
  if(!features.length||!material||![w,h,t].every(x=>x>0&&Number.isFinite(x))||!Number.isFinite(a)||a<0){
    issue("模型、材料或特徵不足，無法試排補充工序。");return {jobs,issues};
  }
  const stock=source.tools??[],library=typeof CAM_MATERIALS==="undefined"?null:CAM_MATERIALS;
  const available=stock.filter(tool=>!stock.some(s=>s!==tool&&(s.id===tool.id||
    s.slot<tool.slot+(tool.occupied_slots??1)&&tool.slot<s.slot+(s.occupied_slots??1))));
  const cutters=available.map(raw=>factoryMachiningTool(raw,source,material,library)).filter(Boolean)
    .sort((x,y)=>Number(y.preset)-Number(x.preset)||y.diameter-x.diameter||x.slot-y.slot);
  const safe=a+5;
  const reach=(c,depth)=>c.flute>=depth&&c.stickout>depth+1;
  const select=(c,d)=>Math.abs(c.diameter-d)<1e-5;
  function add(f,tool,method,parameters,stage,dependsOn=null){
    if(jobs.length>=128){issue("補充試算超過 128 道，請先縮小加工範圍。");return;}
    const job={version:1,method,parameters:{...parameters,safe},post:source.project_post??"linuxcnc",
      feed_mm_min:tool.feed,entry_feed_mm_min:tool.entry,spindle_rpm:tool.rpm};
    const id="P"+(jobs.length+1);
    jobs.push({id,side:f.side,feature:f.id,method,tool:tool.id,job,stage,dependsOn,
      diameter:tool.diameter,remaining:tool.remaining_min??null,verified:false});
    return id;
  }
  function boreTool(f,z){
    for(const raw of available){
      if(raw.role!=="drill"||raw.cutter_type!=="counterbore"||!raw.id||
        Math.abs(raw.diameter_mm-f.bore)>1e-5||!(raw.flute_mm>=z&&raw.stickout_mm>z+1&&raw.flute_mm<=raw.stickout_mm)||
        ![raw.diameter_mm,raw.holder_diameter_mm,raw.holder_length_mm].every(n=>n>0&&Number.isFinite(n))||
        !Number.isInteger(raw.slot)||raw.slot<1||raw.slot+(raw.occupied_slots??1)-1>(machine.magazine_capacity??999)||
        raw.remaining_min!=null&&!(raw.remaining_min>0))continue;
      // A dedicated counterbore must have its own measured recipe.
      const recipe=raw.presets?.find(p=>p.material_id===material&&p.speed_mode==="rpm"&&p.feed_mode==="minute");
      if(!recipe||!Number.isInteger(recipe.speed)||recipe.speed<1||recipe.speed>100000||
        !(recipe.speed<=machine.max_spindle_rpm)||!(recipe.feed>0&&recipe.feed<=machine.max_cutting_feed_mm_min))continue;
      const entry=recipe.entry_feed_mm_min??recipe.feed;
      if(!(entry>0&&entry<=machine.max_cutting_feed_mm_min))continue;
      return {id:raw.id,diameter:raw.diameter_mm,rpm:recipe.speed,feed:recipe.feed,entry,remaining_min:raw.remaining_min};
    }
  }
  function hole(f){
    const stepped=f.kind==="counterbore";
    if(["omit","tap","manual"].includes(f.intent))return;
    if(f.intent!=="drill"&&!(stepped&&f.intent==="review"))return;
    const r=(stepped?f.bore:f.dia)/2,z=-f.step;
    if(!f.through||!Number.isFinite(f.depth)||Math.abs(f.depth-t)>1e-5||!Number.isFinite(f.top)||Math.abs(f.top)>1e-5||
      !(f.dia>0&&f.x>=r&&f.x<=w-r&&f.y>=r&&f.y<=h-r)||
      stepped&&!(f.bore>f.dia&&z>0&&z<f.depth)){
      issue("盲孔、孔口或沉座深度未確認，請核對剖面。");return;
    }
    const depth=c=>f.depth+(f.side==="A"?a:0)+f.dia/2/Math.tan(c.point_angle_deg*Math.PI/360)+.5;
    const drill=cutters.find(c=>c.role==="drill"&&select(c,f.dia)&&c.point_angle_deg>0&&
      c.point_angle_deg<180&&reach(c,depth(c)));
    const deep=f.depth>=3*f.dia;
    if(!deep&&!stepped)return;
    if(!drill){issue("底孔缺少刀徑、鑽尖角度或伸出量合適的實刀。");return;}
    const holes=[[f.x,f.y]],pilot={holes,depth:depth(drill),dia:drill.diameter,angle:drill.point_angle_deg};
    if(deep)pilot.peck=Math.min(drill.down,f.dia/2);
    if(deep&&Math.ceil(pilot.depth/pilot.peck)>30000){
      issue("超出預覽容量，請縮小加工範圍後重算。");return;
    }
    let face,method,params;
    if(stepped){
      face=boreTool(f,z);
      params={holes,depth:z,pilot:f.dia,hole_dia:f.bore};
      if(face)method="counterbore";
      else{
        face=cutters.find(c=>c.role==="flat"&&c.diameter<f.bore-.1&&f.bore<=2*c.diameter&&reach(c,z));
        if(!face){issue("沉座缺少專用刀或合適的螺旋銑刀，暫不拆分底孔。");return;}
        method="helix_bore";
        Object.assign(params,{dia:face.diameter,pitch:Math.min(face.down,face.diameter*.15,z),chord:.01});
      }
      if(jobs.length>126){issue("補充試算超過 128 道，請先縮小加工範圍。");return;}
      issue("沉座僅依幾何試排，須先核對圖面孔徑、公差、底孔及加工順序。");
    }
    const id=add(f,drill,deep?"peck":"drill",pilot,stepped?"pilot":"deep");
    if(stepped&&id)add(f,face,method,params,"shoulder",id);
  }
  // Check that a full cutter fits in each gap between the outer wall and
  // the islands. factoryMachiningRegion has already ruled out crossings.
  function room(rings,d){
    const close=([x,y],[a,b],[u,v])=>{
      const dx=u-a,dy=v-b,m=dx*dx+dy*dy;
      if(!m)return true;
      const t=Math.min(1,Math.max(0,((x-a)*dx+(y-b)*dy)/m));
      return Math.hypot(x-a-t*dx,y-b-t*dy)<d+.001;
    };
    if(rings.reduce((n,r)=>n+r.length,0)>1024)return false;
    return rings.every((r,i)=>rings.every((s,k)=>i===k||
      r.every(p=>s.every((q,j)=>!close(p,q,s[(j+1)%s.length])))));
  }
  for(const f of features){
    if(!["A","B"].includes(f.side))continue;
    if(["hole","counterbore"].includes(f.kind))hole(f);
    if(!["slot","pocket"].includes(f.kind)||!f.closed)continue;
    const parent=paths.find(p=>p.stage==="finish"&&p.side===f.side&&p.feature===f.id);
    const tool=cutters.find(c=>c.id===parent?.tool&&c.role==="flat"&&reach(c,f.depth));
    if(!tool||!factoryMachiningRegion(f,bounds)||!room([f.boundary,...f.islands],tool.diameter)){
      issue("封閉輪廓的前序、島距或刀具不足，請確認清角範圍。");continue;
    }
    const contour=(ring,offset,stage)=>add(f,tool,"poly_profile",{
      boundary:ring.map(p=>p.slice()),offset,depth:f.depth,down:Math.min(tool.down,f.depth),
      dia:tool.diameter,side:0,floor:0},stage);
    contour(f.boundary,"inside","wall");
    for(const ring of f.islands)contour(ring,"outside","island");
  }
  if(state.scan.unresolved?.length||state.scan.warnings?.length)issue("仍有未判定的特徵，請先覆核原掃描結果。");
  if(!jobs.length)issue("沒有可補充的深孔、沉座或封閉輪廓。");
  return {jobs,issues};
}

async function factoryProvePathTrial(row,call=engineCall){
  const moves=await factoryMachiningTrial(row,call);
  const p=row.job.parameters;
  const fail=()=>{throw Error("原生刀路與試算的深度、孔位或進退刀不一致。");};
  if(moves.length<2||!moves[0].rapid||Math.abs(moves[0].z-p.safe)>1e-5||
    !moves.at(-1).rapid||Math.abs(moves.at(-1).z-p.safe)>1e-5)fail();
  let minutes=0,length=0,min=Infinity,cut=false;
  const hole=p.holes?.[0];
  const pecks=row.method==="peck"?Math.ceil(p.depth/p.peck):0;
  if(pecks&&moves.length!==3*pecks)fail();
  let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
  for(const [i,m] of moves.entries()){
    if(m.z>p.safe+1e-5||m.z< -p.depth-1e-5)fail();
    if(hole){
      const radius=row.method==="helix_bore"?(p.hole_dia-p.dia)/2:0;
      if(Math.abs(Math.hypot(m.x-hole[0],m.y-hole[1])-radius)>1e-5)fail();
    }
    if(pecks){
      // Each depth must be followed by a full return to the clearance
      // plane. The next rapid approach stays above the previous bottom.
      const n=Math.floor(i/3),depth=-Math.min(p.depth,(n+1)*p.peck);
      if(i%3===1&&(m.rapid||Math.abs(m.z-depth)>1e-5))fail();
      if(i%3===2&&(!m.rapid||Math.abs(m.z-p.safe)>1e-5))fail();
      if(i&&i%3===0&&(!m.rapid||m.z<=-n*p.peck))fail();
    }
    minX=Math.min(minX,m.x);maxX=Math.max(maxX,m.x);
    minY=Math.min(minY,m.y);maxY=Math.max(maxY,m.y);
    if(!i)continue;
    const last=moves[i-1],mm=Math.hypot(m.x-last.x,m.y-last.y,m.z-last.z);
    if(!m.rapid){
      length+=mm;min=Math.min(min,m.z);cut=true;
      minutes+=mm/(m.z<last.z?row.job.entry_feed_mm_min:row.job.feed_mm_min);
    }
  }
  if(["poly_profile","helix_bore"].includes(row.method)&&(maxX-minX<1e-6||maxY-minY<1e-6))fail();
  if(!cut||!Number.isFinite(minutes)||!(length>0)||Math.abs(min+p.depth)>1e-5)fail();
  if(row.remaining!=null&&minutes>row.remaining)
    throw Object.assign(Error("剩餘刀具壽命不足，請重新選刀。"),{code:"life"});
  return {moves,minutes,length,verified:false};
}

// A supplemental batch is an ordered list of geometry trials, distinct
// from the posted program and the verified whole-part tool reservation.
async function factoryProvePathsRun(jobs,{call=engineCall,progress=()=>{},active=()=>true}={}){
  if(!Array.isArray(jobs)||!jobs.length||jobs.length>128)throw Error("補充試算範圍無效。");
  const work=structuredClone(jobs),seen=new Map(),usage=new Map(),rows=[];
  const duplicate=new Set(work.filter((r,i)=>work.findIndex(j=>j.id===r.id)!==i).map(r=>r.id));
  let minutes=0,length=0,completed=0;
  for(const j of work){
    if(!active())break;
    const row={id:j.id,tool:j.tool,dependsOn:j.dependsOn??null,status:"blocked",reason:"",
      minutes:null,length:null,positions:null};
    const dependency=seen.get(j.dependsOn);
    const validPilot=()=>{
      const prior=dependency?.job;
      if(!prior||prior.stage!=="pilot"||prior.feature!==j.feature||prior.side!==j.side)return false;
      const p=prior.job?.parameters,s=j.job?.parameters;
      return p?.dia>0&&p.dia===s?.pilot&&p.depth>s.depth&&p.holes?.length===1&&s.holes?.length===1&&
        [0,1].every(k=>Number.isFinite(p.holes[0]?.[k])&&p.holes[0][k]===s.holes[0]?.[k]);
    };
    let trial=null;
    if(!j.id||duplicate.has(j.id)||!j.tool||!j.job||j.method!==j.job.method||
       j.remaining!=null&&(!Number.isFinite(j.remaining)||j.remaining<0))
      row.reason="工序代號、刀具或試算資料不完整。";
    else if(j.dependsOn&&dependency?.row.status!=="ok"||j.stage==="shoulder"&&!validPilot())
      row.reason="前序未完成或底孔條件不符，暫停本工序。";
    else{
      let tool=usage.get(j.tool);
      if(!tool){
        tool={id:j.tool,minutes:0,available:j.remaining??null,left:j.remaining??null,operations:0,short:false};
        usage.set(j.tool,tool);
      }
      if(tool.short)row.reason="本批累計刀具壽命不足，請換刀後重算。";
      else if(tool.available!==(j.remaining??null))row.reason="同刀號剩餘壽命資料不一致。";
      else try{
        trial=await factoryProvePathTrial(j,call);
        if(!active())break;
        row.minutes=trial.minutes;row.length=trial.length;row.positions=trial.moves.length;
        if(tool.available!=null&&tool.minutes+trial.minutes>tool.available){
          tool.short=true;
          row.status="failed";row.reason="本批累計刀具壽命不足，請換刀後重算。";
          trial=null;
        }else{
          row.status="ok";tool.operations++;tool.minutes+=trial.minutes;
          tool.left=tool.available==null?null:tool.available-tool.minutes;
          completed++;minutes+=trial.minutes;length+=trial.length;
        }
      }catch(e){
        if(!active())break;
        if(e?.code==="life")tool.short=true;
        row.status="failed";row.reason=String(e?.message||"原生工法試算失敗。").slice(0,300);
      }
    }
    seen.set(j.id,{job:j,row});rows.push(row);
    progress(row,trial,rows.length);
  }
  const done=completed===work.length;
  return {verified:false,status:rows.length<work.length?"cancelled":done?"completed":"partial",
    rows,tools:[...usage.values()],completed,subtotal:minutes,totalMinutes:done?minutes:null,
    totalLength:done?length:null};
}

function factoryProvePathPlot(host,row,moves){
  host.replaceChildren();
  const svg=(parent,tag,attrs)=>{
    const el=document.createElementNS("http://www.w3.org/2000/svg",tag);
    for(const [k,v] of Object.entries(attrs))el.setAttribute(k,v);
    parent.append(el);return el;
  };
  const view=svg(host,"svg",{viewBox:"0 0 650 310",role:"img","aria-label":uiText("原生軌跡與逐段加工深度")});
  const label=(x,y,value)=>svg(view,"text",{x,y,fill:"#2d5469","font-size":13}).textContent=value;
  const p=row.job.parameters,ring=p.boundary??[];
  let xmin=Infinity,ymin=Infinity,xmax=-Infinity,ymax=-Infinity;
  function extend(x,y){
    xmin=Math.min(xmin,x);xmax=Math.max(xmax,x);ymin=Math.min(ymin,y);ymax=Math.max(ymax,y);
  }
  for(const v of moves)extend(v.x,v.y);
  for(const q of ring)extend(...q);
  const hole=p.holes?.[0],r=(p.hole_dia??p.dia)/2;
  if(hole){extend(hole[0]-r,hole[1]-r);extend(hole[0]+r,hole[1]+r);}
  const scale=Math.min(566/Math.max(.01,xmax-xmin),128/Math.max(.01,ymax-ymin));
  const xy=(x,y)=>[325+(x-(xmin+xmax)/2)*scale,94-(y-(ymin+ymax)/2)*scale];
  label(18,22,"XY · mm");label(18,190,uiText("刀尖深度")+" · Z mm");
  if(hole){
    const [cx,cy]=xy(...hole);
    svg(view,"circle",{cx,cy,r:r*scale,class:"active"});
    if(p.pilot)svg(view,"circle",{cx,cy,r:p.pilot*scale/2,class:"island"});
  }else svg(view,"polygon",{points:ring.map(q=>xy(...q).join(",")).join(" "),class:"part"});
  const z=y=>207+(p.safe-y)*86/(p.safe+p.depth);
  for(const y of [p.safe,0,-p.depth]){
    label(12,z(y)+4,String(+y.toFixed(2)));
    svg(view,"line",{x1:62,y1:z(y),x2:630,y2:z(y),stroke:"#bfced4","stroke-dasharray":"3 3"});
  }
  const lines=["",""];
  for(let i=1;i<moves.length;i++){
    const last=moves[i-1],m=moves[i],channel=Number(m.rapid);
    const u=62+568*(i-1)/(moves.length-1),v=62+568*i/(moves.length-1);
    lines[channel]+="M"+u+" "+z(last.z)+"L"+v+" "+z(m.z);
    if(last.x!==m.x||last.y!==m.y)lines[channel]+="M"+xy(last.x,last.y).join(" ")+"L"+xy(m.x,m.y).join(" ");
  }
  if(lines[1])svg(view,"path",{d:lines[1],class:"rapid"});
  if(lines[0])svg(view,"path",{d:lines[0],class:"feed"});
  const [cx,cy]=xy(moves[0].x,moves[0].y);
  svg(view,"circle",{cx,cy,r:4,class:"start"});
}
async function factoryProvePathsPanel(host,state){
  const result=factoryProvePaths(state),{jobs,issues}=result;
  const add=(parent,tag,value,cls,hook)=>{
    const n=el(tag,value,cls);
    if(hook)n.dataset.provePaths=hook;
    parent.append(n);return n;
  };
  const root=add(host,"div",undefined,"fmc");
  const warning=add(root,"div",undefined,"fmc-notice");
  add(warning,"strong","補充工序僅供試算，不能直接上機。");
  add(warning,"span","不會自動加入原程式。刀具壽命、切削條件與避空須整件重驗。");
  if(issues.length){
    const details=add(warning,"details");
    add(details,"summary",uiText("待核對 {n} 項",{n:issues.length}));
    for(const msg of issues)add(details,"p",msg);
    details.open=!jobs.length;
  }
  if(!jobs.length)return result;
  const labels={deep:"全退排屑鑽",pilot:"沉座底孔",shoulder:"沉座加工",wall:"內壁精修",island:"島外精修"};
  const actions=add(root,"div",undefined,"fmc-row");
  const all=add(actions,"button","依序試算全部",null,"run-all");all.type="button";
  const total=add(actions,"output",undefined,null,"total");total.setAttribute("role","status");
  const usage=add(root,"div",undefined,"fmc-legend","usage");usage.hidden=true;
  const split=add(root,"div",undefined,"fmc-split");
  const left=add(split,"section"),right=add(split,"section");
  add(left,"h3","補充工法");
  const list=add(left,"div",undefined,"fmc-features");
  const top=add(right,"div",undefined,"fmc-row");
  const title=add(top,"h3"),run=add(top,"button","重新試算",null,"run");
  run.type="button";
  const preview=add(right,"div",undefined,"fmc-preview","preview");
  const legend=add(right,"div",undefined,"fmc-legend");
  add(legend,"span","進給");add(legend,"span","快速移動","rapid");add(legend,"span","底孔","island");
  const info=add(right,"div",undefined,"fmc-row fmc-info"),bottom=add(right,"div",undefined,"fmc-row");
  const status=add(bottom,"output",undefined,null,"result");
  status.setAttribute("role","status");
  const buttons=new Map(),cache=new Map(),states=new Map(),batch=new Map();
  let ticket=0,current,busy=false,cancel=false;
  const mark=(id,state,msg)=>{
    const span=states.get(id);
    span.dataset.status=state;span.textContent=msg;
    if(["failed","blocked"].includes(state))span.classList.add("fp-warning");
    else span.classList.remove("fp-warning");
  };
  function resetBatch(){
    cache.clear();batch.clear();usage.replaceChildren();usage.hidden=true;
    total.textContent="";total.dataset.status="idle";
    for(const {id} of jobs)mark(id,"pending",uiText("待試算"));
  }
  async function pick(row,force=false){
    if(busy)return;
    if(force||batch.get(row.id)?.status==="ok"&&!cache.has(row.id))resetBatch();
    const version=++ticket;
    current=row;run.disabled=true;all.disabled=true;
    for(const [id,b] of buttons)b.setAttribute("aria-pressed",String(id===row.id));
    preview.replaceChildren();info.replaceChildren();
    title.textContent=row.side+" · "+uiText(labels[row.stage])+" · "+row.method;
    status.textContent=uiText("正在計算刀路…");
    const p=row.job.parameters;
    for(const value of [row.tool,"Ø "+row.diameter+" mm","Z −"+(+p.depth.toFixed(3))+" mm",
      row.job.spindle_rpm+" rpm","F "+(+row.job.feed_mm_min.toFixed(2))+" mm/min",
      p.peck?"Q "+(+p.peck.toFixed(3))+" mm":null,p.pitch?"P "+(+p.pitch.toFixed(3))+" mm":null,
      row.dependsOn?uiText("先完成底孔")+" "+row.dependsOn:null])
      if(value)uiVerbatim(add(info,"span",value));
    try{
      const recorded=batch.get(row.id);
      if(recorded&&recorded.status!=="ok"){
        status.textContent=uiText(recorded.reason);return;
      }
      if(!recorded)for(const item of [row.dependsOn&&jobs.find(j=>j.id===row.dependsOn),row].filter(Boolean)){
        if(force||!cache.has(item.id)){
          const trial=await factoryProvePathTrial(item);
          if(version!==ticket||!root.isConnected)return;
          cache.set(item.id,trial);
          mark(item.id,"single",uiText("單道試算")+" · "+trial.minutes.toFixed(2)+" min");
        }
      }
      const {moves,minutes,length}=cache.get(row.id);
      factoryProvePathPlot(preview,row,moves);
      status.textContent=uiText("原生幾何試算")+" · "+moves.length+" "+uiText("刀位")+" · "+
        uiText("進給")+" "+length.toFixed(2)+" mm · "+minutes.toFixed(2)+" min";
    }catch(e){if(version===ticket){
      status.textContent=uiText(e.message);mark(row.id,"failed",uiText("試算失敗"));
    }}
    finally{if(version===ticket){run.disabled=false;all.disabled=false;}}
  }
  for(const row of jobs){
    const b=add(list,"button",undefined,null,"select");b.type="button";b.dataset.id=row.id;
    const text=add(b,"span",uiText(labels[row.stage])+(row.dependsOn?" · "+uiText("先完成底孔")+" "+row.dependsOn:""));
    uiVerbatim(add(text,"small",row.side+" · "+row.feature));
    states.set(row.id,add(text,"small","待試算",null,"state"));
    uiVerbatim(add(b,"span",row.tool));add(b,"span",row.id);
    b.onclick=()=>pick(row);
    buttons.set(row.id,b);
  }
  run.onclick=()=>pick(current,true);
  all.onclick=async()=>{
    if(busy){cancel=true;all.disabled=true;return;}
    const version=++ticket;
    resetBatch();busy=true;cancel=false;run.disabled=true;
    preview.replaceChildren();status.textContent="";
    all.textContent=uiText("停止後續試算");
    for(const b of buttons.values())b.disabled=true;
    const alive=()=>root.isConnected&&ticket===version;
    const progress=(r,trial,count)=>{
      if(!alive())return;
      batch.set(r.id,r);
      if(trial&&cachedMoves+trial.moves.length<=400000){
        cache.set(r.id,trial);cachedMoves+=trial.moves.length;
      }
      const msg=r.status==="ok"?uiText("已試算")+" · "+r.minutes.toFixed(2)+" min":
        uiText(r.status==="failed"?"試算失敗":"前序或資料待查")+" · "+uiText(r.reason);
      mark(r.id,r.status,msg);
      total.textContent=uiText("正在計算刀路…")+" "+count+" / "+jobs.length;
    };
    let cachedMoves=0;
    total.dataset.status="running";total.textContent=uiText("正在計算刀路…")+" 0 / "+jobs.length;
    try{
      const report=await factoryProvePathsRun(jobs,{progress,active:()=>alive()&&!cancel});
      if(!alive())return;
      const complete=report.status==="completed";
      total.dataset.status=report.status;
      total.textContent=uiText(complete?"補充工序進給合計":cancel?"已停止，僅列已完成小計":"部分未完成，僅列已完成小計")+
        " · "+report.completed+" / "+jobs.length+" · "+report.subtotal.toFixed(2)+" min"+
        (complete?" · "+report.totalLength.toFixed(2)+" mm":"");
      usage.hidden=!report.tools.length;
      for(const tool of report.tools){
        const el=add(usage,"small");
        uiVerbatim(el).textContent=tool.id+" · "+tool.minutes.toFixed(2)+" min · "+
          (tool.short?uiText("累計壽命不足"):tool.left==null?uiText("壽命未填"):uiText("預估剩餘")+" "+tool.left.toFixed(2)+" min");
      }
    }catch(e){
      total.dataset.status="partial";total.textContent=uiText(e.message);
    }finally{
      busy=false;run.disabled=false;all.disabled=false;
      for(const b of buttons.values())b.disabled=false;
      all.textContent=uiText("依序試算全部");
    }
    if(!alive())return;
    const selected=jobs.find(j=>batch.has(j.id)&&batch.get(j.id).status!=="ok")??
      (cache.has(current.id)?current:jobs.find(j=>cache.has(j.id)));
    if(selected)await pick(selected);
  };
  await pick(jobs[0]);
  return result;
}
