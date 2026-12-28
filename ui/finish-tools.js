// Reduce feed only. The material estimate starts with a full box and samples
// swept flat-end segments on a pitch grid. No stock from other setups is credited.
function shopFeedPlan(source,dia,stock,{maxMrr,minPct,angle,cornerPct,pitch}) {
  const limit=shopNumber(maxMrr,0,1e9);
  const nominal=source.nominal_feed_mm_min,cell=limit?shopNumber(pitch,.001,dia/2):1;
  const radius=dia/2,lo=stock.min_mm,hi=stock.max_mm;
  const nx=Math.ceil((hi[0]-lo[0])/cell),ny=Math.ceil((hi[1]-lo[1])/cell);
  shopRequire(!limit||(nx>0&&ny>0&&nx*ny<=2e6),"格點超過上限，請加大格距");
  const height=new Float64Array(limit?nx*ny:0).fill(hi[2]);
  const pct=shopNumber(cornerPct,1,100)/100;
  const floor=shopNumber(minPct,1,100)*nominal/100;
  const threshold=shopNumber(angle,0,180);
  const records=[],actions=[];
  let visits=0,last=null,volume=0;
  for(const [i,[pass,x,y,z,u,v,w]] of source.segments.entries()){
    const dx=u-x,dy=v-y,dz=w-z,len=Math.hypot(dx,dy,dz);
    if(len<1e-9)continue;
    let amount=0;
    if(limit){
      const firstX=Math.max(0,Math.floor((Math.min(x,u)-radius-lo[0])/cell)),firstY=Math.max(0,Math.floor((Math.min(y,v)-radius-lo[1])/cell));
      const lastX=Math.min(nx-1,Math.floor((Math.max(x,u)+radius-lo[0])/cell)),lastY=Math.min(ny-1,Math.floor((Math.max(y,v)+radius-lo[1])/cell));
      visits+=Math.max(0,lastX-firstX+1)*Math.max(0,lastY-firstY+1);
      shopRequire(visits<=3e7,"取樣過多，請加大格距或縮短路徑");
      const d2=dx*dx+dy*dy;
      for(let iy=firstY;iy<=lastY;iy++)for(let ix=firstX;ix<=lastX;ix++){
        const a=lo[0]+(ix+.5)*cell-x,b=lo[1]+(iy+.5)*cell-y;
        const t=d2?(a*dx+b*dy)/d2:0;
        const reach=radius**2-(a-t*dx)**2-(b-t*dy)**2;
        if(reach<0)continue;
        const h=d2?Math.sqrt(reach/d2):1;
        if(t+h<0||t-h>1)continue;
        const bottom=Math.max(lo[2],z+dz*(dz<0?Math.min(1,t+h):Math.max(0,t-h))),index=iy*nx+ix;
        if(height[index]>bottom){
          amount+=(height[index]-bottom)*cell*cell;
          height[index]=bottom;
        }
      }
    }
    const q={id:i+1,pass,unit:[dx/len,dy/len,dz/len],angle:0,length:len,volume:amount,
      feed:amount?Math.min(nominal,limit*len/amount):nominal};
    if(last&&pass===last.pass){
      const cos=last.unit.reduce((s,k,j)=>s+k*q.unit[j],0);
      q.angle=Math.acos(Math.min(1,Math.max(-1,cos)))*180/Math.PI;
      if(q.angle>=threshold){
        q.feed=Math.min(q.feed,pct*nominal);last.feed=Math.min(last.feed,pct*nominal);
      }
    }
    volume+=amount;records.push(q);last=q;
  }
  let below=0;
  for(const q of records){
    if(q.feed<floor)below++;
    q.feed=Math.max(.001,Math.floor(Math.max(floor,q.feed)*1000)/1000);
    if(q.feed>=nominal-1e-6)continue;
    const previous=actions.at(-1);
    if(previous?.feed_mm_min===q.feed && previous.last===q.id-1)previous.last=q.id;
    else actions.push({kind:"feed",first:q.id,last:q.id,feed_mm_min:q.feed});
  }
  return {volume,actions,below,records};
}
function shopSortHoles(op){
  const pts=op.job.parameters.holes;
  shopRequire(pts?.length>1&&pts.length<=2048&&!op.path_edits&&(!op.hole_edges||op.hole_edges.length===pts.length),"需有至少兩個孔且無局部刀路編修");
  const order=pts.map((_,i)=>i),seq=[order.shift()];
  const dist=(i,j)=>Math.hypot(pts[i][0]-pts[j][0],pts[i][1]-pts[j][1]);
  const length=a=>a.slice(1).reduce((s,v,i)=>s+dist(v,a[i]),0);
  const before=length([0,...order]);
  while(order.length){
    let index=0;
    for(let j=1;j<order.length;j++)if(dist(seq.at(-1),order[j])<dist(seq.at(-1),order[index]))index=j;
    seq.push(order.splice(index,1)[0]);
  }
  const after=length(seq);
  if(after<before-1e-8){
    op.job.parameters.holes=seq.map(i=>pts[i]);
    if(op.hole_edges)op.hole_edges=seq.map(i=>op.hole_edges[i]);
  }
  return {before,after:Math.min(before,after)};
}
function shopFinishPane(root,c){
  const {part:p,section,block,field,select,action,table}=c;
  const panel=section(root,"局部進給最佳化","依轉角與平刀掃過方料的估算移除量降低進給。移除量設為 0 時僅考慮轉角。估算不扣除前刀剩料，亦不預測主軸負載。");
  if(!p.operations.length){panel.append(el("p","請先計算工序"));return;}
  const inputs=block(panel),op=select(inputs,"工序",Object.fromEntries(p.operations.map((o,i)=>[i,o.id+" · "+o.job.method])));
  const attrs={};
  for(const [k,l,v] of [["maxMrr","目標移除率 (mm³/min)",0],["pitch","格距 (mm)",.25],["angle","轉角門檻 (°)",45],
    ["cornerPct","轉角進給 (%)",70],["minPct","最低進給 (%)",20]])attrs[k]=field(inputs,l,v);
  const row=block(panel,"row"),view=block(root,"shop-report");
  inputs.oninput=()=>view.replaceChildren();
  action(row,"試算局部降速",async()=>{
    view.replaceChildren();
    const i=+op.value,o=p.operations[i],t=p.tools.find(t=>t.id===o.tool);
    shopRequire(!o.path_edits && !o.voxel_rest && !p.dual_channels&&!o.indexed_ac_options,"請先選取未編修的定軸工序");
    const config=Object.fromEntries(Object.entries(attrs).map(([k,v])=>[k,v.value]));
    shopRequire(+config.maxMrr===0 || (t.role==="flat"&&!t.corner_radius_mm && p.setups.length===1 && p.machine.model==="xyz"&&!p.milling_stock),"移除量估算限單裝夾 XYZ 平刀方料");
    const source=await pathEditSource(p,i);
    const plan=shopFeedPlan(source,t.diameter_mm,millStockBox(p),config);
    const project=structuredClone(p);
    shopRequire(plan.actions.length<=4096,"限速段過多，請分段加工");
    view.append(el("p",uiText("估算去料 {v} mm³ · {n} 組限速 · {m} 段受最低進給限制",{v:plan.volume.toFixed(2),n:plan.actions.length,m:plan.below})));
    table(view,["段號","長度","轉角","去料 mm³","進給上限"],plan.records.slice(0,100).map(q=>[q.id,q.length.toFixed(3),q.angle.toFixed(1),q.volume.toFixed(3),q.feed]));
    action(view,"下載完整分析",()=>c.save("feed",{op:o.id,source:source.source,config,plan}));
    if(plan.actions.length){
      project.operations[i].path_edits={source:source.source,actions:plan.actions};
      await nativeCall("plan",project);
      action(view,"套用局部限速",()=>c.apply(project,i),true);
    }
  },true);
  action(row,"最短鄰孔排序",async()=>{
    view.replaceChildren();const project=structuredClone(p),i=+op.value;
    const result=shopSortHoles(project.operations[i]);
    await nativeCall("plan",project);
    table(view,["原孔間移動 (mm)","新孔間移動 (mm)"],[[result.before.toFixed(2),result.after.toFixed(2)]]);
    if(result.after<result.before)action(view,"套用至工序",()=>c.apply(project,i),true);
  });
}

function shopProfilesPane(root,c){
  const {part:p,field,select,section,block,action,table}=c;
  const panel=section(root,"特殊刀具接觸計算","沿手繪路徑計算定軸刀位。採用顯示網格與圓柱外包絡，未產生連接與機台 NC。");
  const paths=p.operations.map((o,i)=>[String(i),o]).filter(([,o])=>["centerline","mesh_trace"].includes(o.job.method));
  if(!p.cad||!paths.length){panel.append(el("p","請先在有模型的專案計算手繪加工路徑"));return;}
  const fields=block(panel),op=select(fields,"來源草圖",Object.fromEntries(paths.map(([i,o])=>[i,o.id])));
  const types=["barrel","lens","tapered_mill","tapered_ball","corner_round"];
  const named=p.tools.filter(t=>types.includes(t.cutter_type)||t.cutting_sections?.length);
  const tool=select(fields,"輪廓刀具",Object.fromEntries([...named.map((t,i)=>["t"+i,t.id+" · "+cutterName(t)]),
    ...types.map(k=>[k,CAM_CUTTERS[k].title]),["custom","自訂旋轉刀形"]]));
  const diameter=field(fields,"刀徑 (mm)",8),flute=field(fields,"刃長 (mm)",12),r=field(fields,"輪廓半徑 (mm)",25),
    angle=field(fields,"單側錐角 (°)",3),reach=field(fields,"伸出量 (mm)",25),holder=field(fields,"刀柄直徑 (mm)",20);
  const profile=field(fields,"刀形軸向高度,半徑 (mm)","0,0\n0.1,1\n0.5,2\n1,4\n12,4","area");
  const step=field(fields,"取樣間距 (mm)",.5),allow=field(fields,"曲面留量 (mm)",0);
  const view=block(root,"shop-report");
  const refresh=()=>{
    const lib=/^t\d/.test(tool.value),custom=tool.value==="custom";
    for(const n of [diameter,flute])n.parentElement.hidden=lib||custom;
    for(const n of [reach,holder])n.parentElement.hidden=lib;
    profile.parentElement.hidden=!custom;
    angle.parentElement.hidden=!tool.value.startsWith("tapered");
    r.parentElement.hidden=!["barrel","lens","corner_round"].includes(tool.value);
    if(tool.value==="corner_round")r.value=1;
    else if(tool.value==="barrel"||tool.value==="lens")r.value=25;
  };
  tool.onchange=refresh;refresh();fields.oninput=()=>view.replaceChildren();
  action(panel,"計算刀位",async()=>{
    view.replaceChildren();
    const o=p.operations[+op.value],s=p.setups.find(s=>s.id===o.setup);
    shopRequire(!o.path_edits&&!o.machining_region&&!o.z_range,"請使用無裁切與局部修改的原始草圖");
    const ids=o.job.method==="mesh_trace"?o.faces:p.cad.faces.map(f=>f.id);
    const strokes=sketchProjection(p.cad,ids,s,o.job.parameters.path).map(path=>path.map(q=>q.slice(0,2)));
    shopRequire(strokes.length,"路徑未通過選取面");
    let cut,clearance,t;
    if(tool.value==="custom"){
      cut=shopRows(profile.value,2,512).map(a=>a.map(v=>shopNumber(v,0,1000)));
      clearance=[[cut.at(-1)[0],Math.max(...cut.map(a=>a[1]))],[shopNumber(reach.value,cut.at(-1)[0]),shopNumber(holder.value,.01)/2]];
    }else{
      t=named[Number(tool.value.slice(1))];
      if(!t){
        const d=shopNumber(diameter.value,.01),h=shopNumber(flute.value,.01);
        const special=tool.value.startsWith("tapered")?{taper_deg:shopNumber(angle.value,.01,75)}:{profile_radius_mm:shopNumber(r.value,.01)};
        t={...newProjectTool(p,CAM_CUTTERS[tool.value].role,d,1),cutter_type:tool.value,special,
          flute_mm:h,stickout_mm:shopNumber(reach.value,h),holder_diameter_mm:shopNumber(holder.value,.01)};
        checkLibraryTool(t);
      }
      const a=assemblyProfiles(t);cut=a.cut;
      const cylinder=arr=>[Math.min(...arr.map(q=>q[0])),Math.max(...arr.map(q=>q[1]))];
      clearance=[a.shank,a.collet,a.holder].filter(a=>a.length).map(cylinder);
    }
    const triangles=p.cad.faces.flatMap(f=>f.triangles_mm.map(t=>t.map(q=>modelToSetup(s,q))));
    shopRequire(triangles.length<=250000,"網格超過 250000 面");
    const input={triangles,strokes,profile:cut,clearance,step_mm:shopNumber(step.value,.001,1000),allowance_mm:shopNumber(allow.value,0,100)};
    const result=await nativeCall("profile-pass",input);
    const data={...result,op:o.id,tool:t,setup:s,sha256:p.cad.sha256,profile:cut,clearance,allowance_mm:input.allowance_mm,step_mm:input.step_mm};
    table(view,["切削段","獨立路徑","最小軸向間隙 (mm)"],[[result.spans,result.strokes.length,result.min_axial_clearance_mm?.toFixed(4)]]);
    view.append(el("h3","刀位高度圖 · 沿線距離 / Z"));
    let length=0;
    shopPlot(view,[],result.strokes.map(line=>line.map(([x,y,z],i)=>{
      if(i)length+=Math.hypot(x-line[i-1][0],y-line[i-1][1]);
      return [length,z];
    })));
    action(view,"下載刀位資料 CL",()=>c.save("profile-cl",data));
  },true);
}
