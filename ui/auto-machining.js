// Build on a detached project. The only commit point is the preview's Apply button.
const autoStages = {R:"等高降層",M:"投影",C:"中刀清角",S:"小刀等高降層",F:"小刀投影",G:"小刀沿面等距",
  D:"特徵鑽孔",B:"沉座孔",P:"特徵口袋",W:"分度側壁",V:"原生面換姿精修",
  A:"粗後清角",UR:"粗加工",UA:"粗後清角",UM:"中加工",UB:"中後清角",UF:"精加工",UG:"沿面等距精加工"};
function autoStageName(id) {
  const match = /^AUTO\d+-(U[RAMBFG]|[RAMCSFGDBPWV])(\d*)$/.exec(id);
  return match ? uiText(autoStages[match[1]]) + (match[2] ? " "+match[2] : "") : "";
}
function autoEnvelope(cad, setup) {
  const lo = [Infinity, Infinity, Infinity], hi = lo.map(() => -Infinity);
  const mesh=[], visible=[];
  for (const face of cad.faces) for (const tri of face.triangles_mm) {
    mesh.push(tri.map(point => setup.model_axes.map((axis,i) => {
      const v = axis.reduce((sum,n,j) => sum + n * (point[j] - setup.model_origin_mm[j]),0);
      lo[i] = Math.min(lo[i],v);
      hi[i] = Math.max(hi[i],v);
      return v;
    })));
  }
  if (mesh.length > CAM_METHODS.fields.surface_mesh.maxItems)
    throw Error(uiText("模型超出曲面刀路的三角面上限，請調整匯入弦差。"));
  // Estimate depth from the first hit along the setup axis. A thick base or
  // the reverse side of a closed STL must not trigger deep-pocket machining.
  const n=32, bins=Array.from({length:n*n},()=>[]), projected=[];
  const slot=(v,i)=>Math.max(0,Math.min(n-1,Math.floor(n*(v-lo[i])/(hi[i]-lo[i]))));
  for (const [index,[a,b,c]] of mesh.entries()) {
    const u=b.map((v,i)=>v-a[i]), v=c.map((x,i)=>x-a[i]), det=u[0]*v[1]-u[1]*v[0];
    if (Math.abs(det)<1e-10) continue;
    const record={index,a,u,v,det};
    projected.push(record);
    const x=[a,b,c].map(p=>slot(p[0],0)), y=[a,b,c].map(p=>slot(p[1],1));
    for(let j=Math.min(...y);j<=Math.max(...y);j++)
      for(let i=Math.min(...x);i<=Math.max(...x);i++)bins[j*n+i].push(record);
  }
  if (!projected.length) throw Error(uiText("目前刀軸方向沒有可加工的投影面，請旋轉工件。"));
  let lowest=hi[2];
  function sample(x,y) {
    let z=-Infinity;
    for(const {a,u,v,det} of bins[slot(y,1)*n+slot(x,0)]) {
      const s=((x-a[0])*v[1]-(y-a[1])*v[0])/det, t=(u[0]*(y-a[1])-u[1]*(x-a[0]))/det;
      if(s>=-1e-9 && t>=-1e-9 && s+t<=1+1e-9)z=Math.max(z,a[2]+s*u[2]+t*v[2]);
    }
    if(Number.isFinite(z))lowest=Math.min(lowest,z);
    return z;
  }
  for(let i=0;i<n;i++)for(let j=0;j<n;j++)
    sample(lo[0]+(i+0.5)*(hi[0]-lo[0])/n,lo[1]+(j+0.5)*(hi[1]-lo[1])/n);
  for(const {index,a,u,v} of projected) {
    const [x,y,z]=a.map((w,i)=>w+(u[i]+v[i])/3);
    if(Math.abs(sample(x,y)-z)<1e-7) {
      visible.push(index);
      for(const p of mesh[index])sample(p[0],p[1]);
    }
  }
  return {lo,hi,count:mesh.length,mesh,visible,lowest};
}

// Each geodesic solve needs one connected open patch and a boundary seed.
// Retain original triangle indices so re-planning uses the same CAD geometry.
function autoSurfacePatches({mesh,visible}) {
  const edges=new Map(), links=new Map(visible.map(i=>[i,[]]));
  for(const i of visible) {
    const tri=mesh[i].map(p=>JSON.stringify(p));
    for(let j=0;j<3;j++) {
      const key=[tri[j],tri[(j+1)%3]].sort().join("/");
      if(edges.has(key)) {
        const other=edges.get(key);
        links.get(other).push(i);
        links.get(i).push(other);
      } else edges.set(key,i);
    }
  }
  const seen=new Set(), patches=[];
  for(const i of visible) {
    if(seen.has(i))continue;
    const indices=[i];
    seen.add(i);
    for(const k of indices)for(const neighbour of links.get(k))if(!seen.has(neighbour)){
      indices.push(neighbour);
      seen.add(neighbour);
    }
    const triangles=indices.sort((a,b)=>a-b).map(k=>mesh[k]);
    let seed=null,length=0,peak=-Infinity;
    for(const tri of triangles)for(const p of tri)peak=Math.max(peak,p[2]);
    for(const e of patchEdges(triangles))if(e.count===1) {
      const d=Math.hypot(...e.a.map((x,j)=>x-e.b[j]));
      if(d>length){seed=[e.face,e.side];length=d;}
    }
    if(!seed)throw Error(uiText("找不到開放曲面的起始邊，請改用小刀投影。"));
    patches.push({indices,seed,peak});
  }
  if(!patches.length)throw Error(uiText("找不到開放曲面的起始邊，請改用小刀投影。"));
  return patches.sort((a,b)=>b.peak-a.peak);
}

function autoMachiningProject(base, cad) {
  if (cad.components?.length > 1) throw Error(uiText("請先在場景中指定加工工件，其餘實體轉為治具。"));
  const fresh = !sameCadModel(base.cad,cad);
  if (fresh && base.tool_library_name) throw Error(uiText("請先以此版本更新目前零件模型，再新增刀路。"));
  const part = fresh ? newMillPart(cad.source.replace(/\.(step|stp|igs|iges|stl|cad\.json)$/i,"")) : structuredClone(base);
  if (fresh) {
    part.cad = structuredClone(cad);
    if (base.tools?.length) part.tools = structuredClone(base.tools);
  }
  if (!part.tools.length && !part.tool_library_name) {
    part.tools = structuredClone(CAM_PART.tools);
    part.tool_library_name = uiText("標準銑削刀庫");
  }
  if (isLathe(part.machine.model)) throw Error(uiText("這是定軸銑削零件，請在機台庫選擇銑床。"));
  if (part.milling_stock) throw Error(uiText("已匯入剩料，請使用剩料加工，避免重新開粗。"));
  if (cadRebindPending(part)) throw Error(uiText("請先修正失效的 CAD 參照。"));
  return {part,fresh};
}

// undefined keeps the individual tool presets, null explicitly disables all.
function autoCornerPolicy(host,part,change) {
  if(!part.tools.some(t=>toolPresetFor(t,part.material_id)?.corner_slowdown))return null;
  const label=el("label","未勾選時"),policy=el("select");
  choices(policy,{tool:"沿用各刀具配方",off:"本批全部停用"},"tool");
  label.className="auto-corner-policy";
  label.append(policy);
  host.append(label);
  policy.onchange=()=>change(policy.value==="off"?null:undefined);
  return policy;
}
function setAutoCornerFeed(op,setting) {
  if(setting===null)delete op.corner_slowdown;
  if(setting && supportsCornerSlowdown(op.job.method,op))
    op.corner_slowdown={...setting};
}
function autoCornerSummary(ops,reports) {
  let count=0,corners=0,segments=0;
  for(const op of ops)if(op.corner_slowdown) {
    const row=reports.find(r=>r.id===op.id)?.plan.corner_slowdown;
    if(!row)throw Error(uiText("工序 {id} 未回報轉角減速，請更新工作台後再試。",{id:op.id}));
    count++;
    corners+=row.corners;
    segments+=row.slowed_segments;
  }
  return count ? uiText("本批 {count} 道平滑負載 · {corners} 處轉角 · {segments} 段減速",{count,corners,segments}) : "";
}
async function automaticToolpaths(part, setup, retract, options={}, signal) {
  const cad = part.cad, envelope=autoEnvelope(cad,setup), {lo,hi,count}=envelope;
  const stock = part.inspection_stock ?? {};
  const inferred = !stock.min_mm && !stock.max_mm;
  const reference = part.setups.find(s=>s.id===part.operations[0]?.setup) ?? part.setups[0];
  if ((!inferred || part.operations.length) && setup !== reference)
    throw Error(uiText("已指定方料，請使用方料所屬的第一個裝夾。"));
  // The blank is in setup coordinates. Never move the WCS to fit the grid.
  const min = inferred ? [lo[0],lo[1],Math.min(lo[2],hi[2]-1)] : stock.min_mm;
  const max = inferred ? [hi[0],hi[1],hi[2]+1] : stock.max_mm;
  if (!min || !max || lo.some((n,i)=>n < min[i]-1e-7 || hi[i] > max[i]+1e-7))
    throw Error(uiText("工件超出設定的方料，請檢查定位與毛坯尺寸。"));
  const sx = max[0]-min[0], sy = max[1]-min[1], span = Math.min(sx,sy);
  const top = Math.max(hi[2],max[2]);
  if (inferred) {
    const pitch = Math.max(0.05,Math.max(sx,sy,top-min[2])/100);
    part.inspection_stock = {min_mm:min,max_mm:max,pitch_mm:stock.pitch_mm ?? pitch};
  }
  const depth=top-envelope.lowest;
  function candidates(role,methods) {
    const list=rankedCutters(part,methods,depth,t=>
      (t.role===role || (role==="flat" && t.role==="bull")) && t.diameter_mm<span);
    // One suitable assembly per diameter. The full inspection is still
    // needed, since a nominal reach does not predict all collisions.
    if(!list.length)return [];
    const reach=autoToolReach(list[0],depth);
    return list.filter((t,i)=>autoToolReach(t,depth)===reach &&
      (!i || t.diameter_mm!==list[i-1].diameter_mm));
  }
  const roughOnly=options.goal==="rough", fineFinish=options.goal==="fine";
  const balls=candidates("ball",["mesh_steep_shallow"]);
  const leadMethods=["mesh_rough"];
  if(!roughOnly && options.afterRough)leadMethods.push("rest_flat");
  const flats=candidates("flat",leadMethods), flat=flats[0];
  // With one family available use the single-tool strategy. Prefer a tool
  // reaching the visible depth over forcing an unsuitable second tool.
  const suggested=options.mode==="auto";
  const canReach=t=>t && t.flute_mm>=depth;
  const preferSingle=!flat || !balls.length || (!roughOnly && canReach(flat)!==canReach(balls[0]));
  const singleMode=options.mode==="single" || (suggested && preferSingle);
  const allFlat=singleMode && !roughOnly && suggested
    ? candidates("flat",["mesh_rough","rest_rough","rest_flat"])[0] : flat;
  const single=singleMode && (suggested
    ? [allFlat,balls[0]].find(canReach) ?? allFlat ?? balls[0]
    : part.tools.find(t=>t.id===options.toolId));
  if(singleMode && (!single || !autoMillTool(part,single) || single.diameter_mm>=span))
    throw Error(uiText("找不到可用的平刀、圓鼻刀或球刀。請檢查刀型、刀位、剩餘壽命與毛坯短邊。"));
  const ball=singleMode ? (single.role==="ball" ? single : null) : balls[0];
  const lead=single||flat;
  const projection=!roughOnly && (singleMode ? !!ball : options.projection??true);
  const ballFinish=options.singleFinish==="geodesic" ? "geodesic" : "projection";
  const finish=roughOnly ? "none" : singleMode ? (ball ? ballFinish : "grid") : options.finish??"projection";
  if (!singleMode && (!flat || (!ball && (projection || finish!=="none"))))
    throw Error(uiText("粗加工需平刀或圓鼻刀，曲面投影需球刀。請檢查刀徑、刃長和刀號。"));
  const deep=depth>=1.25*lead.diameter_mm;
  const corner=!roughOnly && !singleMode && (options.corner??deep);
  const small=!roughOnly && !singleMode && (options.small??deep);
  const afterRough=!roughOnly && !!options.afterRough, afterMiddle=!roughOnly && singleMode && !!options.afterMiddle;
  const settings={projection,corner,small,finish,afterRough,afterMiddle,singleMode,roughOnly,fineFinish};
  const area = (hi[0]-lo[0])*(hi[1]-lo[1]);
  const minStep = Math.sqrt(area/4800);
  const fine=singleMode ? ball : balls.filter(t=>t.diameter_mm>=minStep*4).at(-1)??ball;
  const smaller=singleMode ? [] : candidates("flat",["rest_rough","rest_flat"])
    .filter(t=>t.diameter_mm<flat.diameter_mm && t.flute_mm>=depth);
  const midBall=!singleMode && projection && balls.find(t=>t.diameter_mm<ball.diameter_mm-0.002 && t.diameter_mm>=minStep*4);
  const cell = Math.max(0.01,Math.max(sx,sy)/(singleMode && !ball ? 40 : 32));
  const round = n => Math.round(n*10000)/10000;
  const recommendedLeave = round(Math.min(0.4,lead.diameter_mm*0.08,depth*0.25));
  const leave = round(options.leave ?? recommendedLeave);
  if (recommendedLeave < 0.003) throw Error(uiText("毛坯沒有足夠的加工餘量，請核對毛坯頂面。"));
  if (!Number.isFinite(leave) || leave<0.003 || leave>=depth)
    throw Error(uiText("粗加工留量至少 0.003 mm，且須小於估計切深 {depth} mm。",{depth:round(depth)}));
  const clearance = Math.max(4,lead.diameter_mm);
  const density = Math.sqrt(count/38400);
  const standardStep = fine && Math.max(0.01, fine.diameter_mm*Math.max(0.1,density), minStep);
  const finishStep = fine && Math.max(0.01,standardStep*(fineFinish?0.65:1));
  // Keep rough and semi-finish paths unchanged when refining the finish.
  const mediumStep = ball && Math.max(ball.diameter_mm*Math.max(0.22,density),standardStep*1.5);
  if ((fine && finish!=="none" && finishStep>fine.diameter_mm) || (projection && mediumStep>ball.diameter_mm))
    throw Error(uiText("刀徑相對於加工範圍過小，請在刀庫加入較大的球刀。"));
  let n=1;
  const taken=part.operations.map(o=>o.id).concat(options.reserved??[]);
  while (taken.some(id=>id.startsWith("AUTO"+n+"-"))) n++;
  const faces = cad.faces.filter(f=>f.triangles_mm.length).map(f=>f.id);
  const ops=[], tools=[], notes=[],presetOps=new Set();
  function add(code,method,tool,params,parent=null) {
    if(ops.length>=128)throw Error(uiText("工序超過 128 道，請減少工序或改用小刀投影。"));
    if(!cutterFitsMethod(tool,method))
      throw Error(uiText("T{slot} 無法完成 {method}，請換刀或改用多刀模式。",{slot:tool.slot,method}));
    const job=newMethod(method);
    // The automatic stages specify their own entry, linking and XY projection rules.
    for(const option of CAM_METHODS.methods[method].options ?? [])delete job.parameters[option];
    Object.assign(job,{post:projectPost(part),cut_direction:"zigzag",zigzag_retract:retract});
    const op={id:"AUTO"+n+"-"+(singleMode?"U":"")+code,setup:setup.id,job};
    assignToolChoice(part,op,{mode:"auto",id:tool.id});
    Object.assign(job.parameters,params);
    if(parent)op.stock_from=parent.id;
    else bindCad(op,"faces",faces,cad);
    ops.push(op);
    tools.push(tool);
    return op;
  }
  const layers=(tool,allow)=>({cell,layer_only:true,side:allow,floor:allow,
    step:round(tool.diameter_mm*0.4),down:Math.min(tool.flute_mm,tool.diameter_mm/2),safe:clearance});
  const safe=clearance+top-hi[2];
  const midLeave=round(leave*(corner||small?0.6:1/3));
  function cleanup(code,parent,prior,next) {
    const allow=round((prior+next)/2);
    if(lead.role==="flat" || lead.role==="bull") {
      // The first reachable scanline can be a full stepover beyond
      // the wall clearance. Keep it inside the corner neighbourhood.
      const step=round(lead.diameter_mm*(code==="A"?0.30:0.18));
      const band=lead.diameter_mm/2+allow+cell/2+step;
      return add(code,"rest_flat",lead,{...layers(lead,allow),corner_band_mm:band,step},parent);
    }
    return add(code,"mesh_rest_corner",lead,{previous_dia:lead.diameter_mm,previous_allow:prior,
      allow,rest_mode:"multi",rest_min:Math.max(0.001,Math.min(0.02,round((prior-allow)/3))),
      surface_step:round(Math.max(minStep,lead.diameter_mm*(code==="A"?0.18:0.12))),safe});
  }
  let grid;
  if(singleMode && ball) {
    const roughStep=Math.max(ball.diameter_mm*0.35,mediumStep*1.4);
    if(roughStep>ball.diameter_mm)throw Error(uiText("刀徑相對於加工範圍過小，請在刀庫加入較大的球刀。"));
    add("R","mesh_steep_shallow",ball,{allow:leave,surface_step:round(roughStep),split_angle:45,
      down:Math.min(ball.flute_mm,ball.diameter_mm*0.35),stock_top_mm:top,safe:clearance});
    if(afterRough)cleanup("A",null,leave,midLeave);
  } else {
    grid=add("R","mesh_rough",lead,{...layers(lead,leave),
      nx:Math.max(2,Math.ceil(sx/cell)),ny:Math.max(2,Math.ceil(sy/cell)),
      grid_origin_mm:[min[0],min[1],top],base:min[2]-top});
    if(afterRough)grid=cleanup("A",grid,leave,midLeave);
    if(singleMode && !roughOnly) {
      let middle=add("M","rest_rough",lead,{...layers(lead,midLeave),
        step:round(lead.diameter_mm*0.24)},grid);
      if(afterMiddle)middle=cleanup("B",middle,midLeave,0);
      add("F","rest_flat",lead,{...layers(lead,0),step:round(lead.diameter_mm*0.12),follow_grid:true},middle);
      notes.push(uiText("依高度格分層精修，曲面可能留下階差。"));
    }
  }
  if(projection)add("M","mesh_steep_shallow",ball,{allow:midLeave,
    surface_step:round(mediumStep),safe,split_angle:45});
  if(afterMiddle && ball)cleanup("B",null,midLeave,0);
  if(corner) {
    if(midBall) {
      add("C","mesh_rest_corner",midBall,{previous_dia:ball.diameter_mm,rest_mode:"multi",
        allow:round(leave*0.35),surface_step:round(Math.max(midBall.diameter_mm*0.18,minStep)),safe});
    } else if(smaller.length) {
      grid=add("C","rest_flat",smaller[0],{...layers(smaller[0],round(leave*0.35)),
        corner_band_mm:flat.diameter_mm/2+cell},grid);
    } else notes.push(uiText("缺少較小刀徑，略過中刀清角。"));
  }
  if(small) {
    if(smaller.length)add("S","rest_rough",smaller.at(-1),layers(smaller.at(-1),round(leave*0.15)),grid);
    else notes.push(uiText("缺少較小的平刀或圓鼻刀，略過小刀等高降層。"));
  }
  if(finish!=="none" && finish!=="grid") {
    if(!singleMode && projection && fine.diameter_mm===ball.diameter_mm)notes.push(uiText("投影與精加工共用同徑球刀。"));
    const params={allow:0,surface_step:round(finishStep),safe};
    if(finish==="geodesic") {
      for(const [i,{indices,seed}] of autoSurfacePatches(envelope).entries()) {
        const op=add(i?"G"+(i+1):"G","surface_equidistant",fine,{...params,
          seed_edges:[seed],subdivisions:Math.min(5,Math.floor(Math.sqrt(60000/indices.length)))});
        if(indices.length!==count)op.job.parameters.drive_facets=indices;
      }
    } else add("F","mesh_steep_shallow",fine,{...params,split_angle:45});
  }
  part.operations.push(...ops);
  if (part.material_id) {
    const data = await nativeCall("cutting-data",part,undefined,signal);
    for (const [i,row] of data.operations.slice(-ops.length).entries()) {
      const op=ops[i];
      Object.assign(op.job,row.rates);
      if(singleMode) {
        // Preserve stage-specific spacing while respecting material limits.
        const p=op.job.parameters;
        if(row.parameters.down)p.down=Math.min(p.down,row.parameters.down);
        if(!ball && row.parameters.step) {
          const factor={R:1,A:0.8,M:0.65,B:0.5,F:0.35}[op.id.at(-1)];
          p.step=Math.max(0.01,Math.min(p.step,round(row.parameters.step*factor)));
        }
        op.manual_cutting=true;
      } else if (tools[i].role==="flat" || tools[i].role==="bull") Object.assign(op.job.parameters,row.parameters);
      else op.manual_cutting=true;
    }
  }
  if(singleMode && !ball && fineFinish) {
    const p=ops.at(-1).job.parameters;
    p.step=Math.max(0.01,round(p.step*0.65));
  }
  // The operator's explicit corner choice takes precedence over a preset.
  // Apply both before testing whether an existing stage can be reused.
  for (const [i,op] of ops.entries()) {
    if(applyToolPreset(part,op,tools[i]))presetOps.add(op);
    setAutoCornerFeed(op,options.corner_slowdown);
  }
  if(suggested && singleMode)
    notes.push(uiText("依刀徑、刃長與刀庫選用 T{slot} 單刀流程。",{slot:single.slot}));
  if(roughOnly)notes.push(uiText("本次只開粗，保留 {leave} mm 供後續加工。",{leave}));
  const reused=autoReuseStages(part,ops);
  if(part.operations.length>128)throw Error(uiText("工序超過 128 道，請減少工序或改用小刀投影。"));
  return {ops,tools,inferred,min,max,settings,depth,deep,notes,reused,recommendedLeave,presetOps};
}

// Reuse only exact auto operations on this same setup and CAD. Database
// round trips can reorder keys. A rest pass must refer to the actual parent
// in the final part before it can itself be recognized as a duplicate.
function operationSignature({id,...op}) {
  return JSON.stringify(op,(_,v)=>v && typeof v==="object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v);
}
function autoReuseStages(part,ops,reused=new Set()) {
  const previous=part.operations.slice(0,part.operations.length-ops.length+reused.size);
  if(!previous.length)return reused;
  const matches=previous.map(o=>autoStageName(o.id) ? operationSignature(o) : null);
  let last=-1;
  for(const [i,op] of ops.entries()) {
    if(reused.has(op)){ last=previous.indexOf(op);continue; }
    last=matches.indexOf(operationSignature(op),last+1);
    // Only a prefix can be reused. Never move a new roughing pass behind
    // an existing finish and silently count that old finish as the last cut.
    if(last===-1)break;
    const prior=previous[last];
    for(const child of ops)if(child.stock_from===op.id)child.stock_from=prior.id;
    part.operations.splice(part.operations.indexOf(op),1);
    ops[i]=prior;
    reused.add(prior);
  }
  return reused;
}

async function autoPlanBatch(part,{ops,tools,notes,settings,reused},inspect) {
  // Drop empty optional passes before recalculating the stock chain and trace.
  function omit(i) {
    const [op]=ops.splice(i,1);
    tools.splice(i,1);
    part.operations.splice(part.operations.indexOf(op),1);
    for(const child of ops)if(child.stock_from===op.id)child.stock_from=op.stock_from;
    notes.push(uiText("{stage}沒有可切削的殘料，已略過。",{stage:autoStageName(op.id)}));
  }
  for(;;) {
    let checked;
    try { checked=await inspect(); }
    catch(e) {
      const emptyRest=error=>String(error).includes("no rest material above the minimum thickness");
      if(!emptyRest(e))throw e;
      const corners=ops.filter(o=>!reused.has(o) && o.job.method==="mesh_rest_corner");
      if(!corners.length)throw e;
      // The engine error does not include an operation ID. Inspect the
      // prefix if both rough and intermediate cleanups were requested.
      let missing=corners.at(-1);
      for(const corner of corners.slice(0,-1)) {
        try { await inspect(part.operations.slice(0,part.operations.indexOf(corner)+1)); }
        catch(error) {
          if(!emptyRest(error))throw error;
          missing=corner;
          break;
        }
      }
      omit(ops.indexOf(missing));
      autoReuseStages(part,ops,reused);
      continue;
    }
    const result=checked.plan, reports=ops.map(op=>result.operations.find(r=>r.id===op.id));
    const empty=[];
    for(const [i,r] of reports.entries()) {
      const op=ops[i];
      // A straight drill cuts on entry. It has no separate feed traverse.
      const drilling=["drill","counterbore"].includes(op.job.method);
      if(r.plan.moves.some(m=>m.kind==="cut" || (drilling && m.kind==="entry" && m.xyz?.[2]<0)))continue;
      if(!reused.has(op) && (op.job.method==="mesh_rest_corner" || op.job.parameters.corner_band_mm ||
         (!settings.singleMode && op.stock_from)))empty.push(i);
      else throw Error(uiText("{stage}沒有可切削區域，請檢查毛坯餘量或刀徑。",{stage:autoStageName(op.id)}));
    }
    if(!empty.length)return {result,reports,checked};
    // Removing one stock source can change which later stages have work.
    omit(empty[0]);
    autoReuseStages(part,ops,reused);
  }
}

function autoMachiningButton(host,cad) {
  const button = projectButton(host,"自動加工",()=>autoMachiningDialog(cad));
  button.classList.add("primary");
  button.title=uiText("依目前定位產生粗加工、中加工與精加工刀路");
}

// A table rotates C around Z first, then A around X. Candidate attitudes
// only suggest an approach. choose_index in the engine checks the whole
// workpiece, the tool assembly, machine travel and configured pairs.
function autoWallAngles(normal,machine) {
  const [x,y,z]=normal, degrees=180/Math.PI, options=[];
  const a=Math.atan2(Math.hypot(x,y),z)*degrees,c=Math.atan2(x,y)*degrees;
  const [al,cl]=machine.limits.slice(3,5);
  const round=n=>Math.round(n*1e6)/1e6;
  for(const delta of [0,-12,12])for(const sign of [1,-1]) {
    const tilt=round((a+delta)*sign);
    if(tilt<al[0] || tilt>al[1])continue;
    const spin=round(((c+(sign<0?180:0)+540)%360)-180);
    for(const turn of [spin,spin+360,spin-360,spin+720,spin-720]) {
      if(machine.model==="xyza" && turn!==0)continue;
      if(Math.abs(turn)>720 || (cl && (turn<cl[0] || turn>cl[1])))continue;
      options.push([tilt,turn]);
      break;
    }
  }
  return options;
}

function autoSideTools(part,method) {
  return rankedCutters(part,[method],0,t=>t.role==="ball" &&
    (method!=="native_ball_uv" || t.flute_mm>=t.diameter_mm));
}

function autoFeatureProposals(part,setup) {
  const cad=part.cad, frame=featureFrame(setup);
  if(cad.mesh && !cad.mesh.exact_faces)
    throw Error(uiText("請先調整弦差，讓整件保留完整三角面後再辨識特徵。"));
  const found=recognizeCadFeatures(cad,setup), proposals=featureProposals(found);
  const openings=new Set(found.holes.map(h=>h.opening));
  for(const p of proposals) {
    if(p.holes?.some(h=>h.top>featureTol))
      p.blocked=uiText("孔口高於裝夾 Z0，請先調整裝夾原點。");
  }
  // Keep lateral faces separate even on a solid with an open step.
  // A downward-sloping facet is a candidate, not proof of accessibility.
  for(const face of cad.faces) {
    if(face.edges?.some(id=>openings.has(id)))continue;
    let normal, wall=false, undercut=false, planar=true;
    for(const tri of face.triangles_mm) {
      const [o,b,c]=tri.map(frame.point);
      const u=b.map((v,k)=>v-o[k]),v=c.map((n,k)=>n-o[k]);
      const cross=[u[1]*v[2]-u[2]*v[1],u[2]*v[0]-u[0]*v[2],u[0]*v[1]-u[1]*v[0]];
      const length=Math.hypot(...cross);
      if(length<1e-12)continue;
      const dir=cross.map(n=>n/length);
      normal??=dir;
      if(dir.some((value,k)=>Math.abs(value-normal[k])>1e-5))planar=false;
      wall ||= Math.abs(dir[2])<=0.02;
      undercut ||= dir[2]<-0.02 && Math.hypot(dir[0],dir[1])>1e-5;
    }
    if(!wall && !undercut)continue;
    const kind=undercut?"undercut":"wall", machine=part.machine;
    const p={kind,face:face.id,label:uiText(undercut?"倒扣候選 · {face}":"側壁候選 · {face}",{face:face.id})};
    if(!["xyza","xyzac"].includes(machine.model) || setup.escape!=="Z")
      p.blocked=uiText("需要旋轉工作台和 Z 軸退避。");
    else if(planar) {
      p.angles=autoWallAngles(normal,machine);
      if(!p.angles.length)p.blocked=uiText("此面的分度方向超出旋轉軸行程。");
    } else if(machine.model!=="xyzac" || !canPrepareNativeFace(cad)) {
      p.blocked=uiText("曲面換姿需桌面版、原始 STEP／IGES 與 A／C 五軸機。");
    }
    if(!p.blocked) {
      const method=p.angles?"surface_equidistant":"native_ball_uv";
      if(!autoSideTools(part,method).length)
        p.blocked=uiText("請先加入可用球刀。");
    }
    proposals.push(p);
  }
  return proposals;
}

async function autoSideOperation(part,setup,proposal,signal) {
  const method=proposal.angles?"surface_equidistant":"native_ball_uv";
  const tools=autoSideTools(part,method);
  let failure;
  for(const tool of tools) {
    signal.throwIfAborted();
    const job=newMethod(method), op={setup:setup.id,job};
    job.post=projectPost(part);
    const ids=[proposal.face];
    prepareCadJob(part.cad,setup,method,job,ids,false);
    assignToolChoice(part,op,{mode:"auto",id:tool.id});
    bindCad(op,"faces",ids,part.cad);
    const p=job.parameters;
    p.allow=0;
    if(proposal.angles) {
      p.surface_step=Math.max(0.01,tool.diameter_mm/4);
      op.indexed_ac_options=proposal.angles;
    } else {
      p.native_step_mm=Math.min(p.native_step_mm,tool.diameter_mm);
      p.native_source.axis_search=true;
      if(part.scene_objects?.some(obj=>obj.role==="fixture"))p.native_source.fixture_bounds_mm=[];
      try { await prepareNativeFace(part.cad,setup,ids,job,tool,part,false,signal); }
      catch(error) {
        signal.throwIfAborted();
        failure=error;
        continue;
      }
    }
    const preset=applyToolPreset(part,op,tool);
    return {op,preset};
  }
  throw failure??Error(uiText("請先加入可用球刀。"));
}

// Keep feature generation on the same detached project as the surface
// proposal. A failed tool selection or collision never applies a prefix.
async function appendAutoFeatures(part,setup,chosen,batch,reserved,corner,signal) {
  let n=1;
  const taken=new Set([...reserved,...part.operations.map(op=>op.id)]);
  while([...taken].some(id=>id.startsWith("AUTO"+n+"-")))n++;
  const codes={drill:"D",counterbore:"B",poly_pocket:"P",surface_equidistant:"W",native_ball_uv:"V"};
  const counts={}, first=part.operations.length;
  batch.features=new Map();
  for(const p of chosen) {
    signal.throwIfAborted();
    try {
      if(p.blocked)throw Error(p.blocked);
      let created;
      if(p.face) {
        const {op,preset}=await autoSideOperation(part,setup,p,signal);
        if(part.operations.some(old=>operationSignature(old)===operationSignature(op)))created=[];
        else {
          part.operations.push(op);
          created=[op];
          if(preset)batch.presetOps.add(op);
        }
      } else {
        created=await featureOperations(part.cad,part,setup,[p],!!part.tool_library_name,false,
          corner,batch.presetOps,{signal,reserved,strictReach:true});
      }
      if(!created.length)batch.notes.push(uiText("已略過重複特徵 · {name}",{name:p.label}));
      for(const op of created) {
        const code=codes[op.job.method];
        counts[code]=(counts[code]??0)+1;
        op.id="AUTO"+n+"-"+code+counts[code];
        batch.ops.push(op);
        batch.tools.push(part.tools.find(t=>t.id===op.tool));
        batch.features.set(op,p.label);
      }
    } catch(error) {
      signal.throwIfAborted();
      throw Error(p.label+" · "+error.message);
    }
  }
  if(part.operations.length>128)throw Error(uiText("工序超過 128 道，請減少工序或改用小刀投影。"));
  if(first===part.operations.length && !batch.ops.length)
    throw Error(uiText("工件已有相同刀路，未重複加入。請調整目標或編輯既有工序。"));
}

function autoStageReason(op,settings) {
  const p=op.job.parameters;
  if(p.corner_band_mm || op.job.method==="mesh_rest_corner")
    return uiText("只清理上一階段留在角落的材料。");
  if(p.layer_only && !op.stock_from)
    return uiText(settings.singleMode?"以指定刀具分層開粗，保留後續加工餘量。":"優先以較大且刃長足夠的平刀或圓鼻刀開粗。");
  if(op.job.method==="rest_rough")
    return uiText("依前一道工序的剩料高度補切。");
  if(p.allow>0)return uiText(p.stock_top_mm!==undefined?"以球刀分層開粗並預留餘量。":"用球刀投影去除餘量，依斜率區分陡面與緩面。");
  if(op.job.method==="surface_equidistant")return uiText("從開放邊界沿曲面等距精修。");
  if(p.follow_grid)return uiText("依剩料高度格精修，斜面可能留下階差。");
  return uiText(settings.fineFinish?"縮小精加工道距，加密曲面刀路。":"以球刀精修目前刀軸可達的表面。");
}

function autoMillTool(part,t) {
  return ["ball","flat","bull"].includes(t.role) && t.remaining_min!==0 &&
    t.slot+(t.occupied_slots??1)-1<=toolCapacity(part) && t.flute_mm<=t.stickout_mm &&
    cutterFitsMethod(t,t.role==="ball"?"mesh_steep_shallow":"mesh_rough");
}
function autoMachiningDialog(cad) {
  const base = partDraft, ticket = partTicket, revision = cadRevision;
  const initial = autoMachiningProject(base,cad);
  const dialog=el("dialog",undefined,"auto-machining"), header=el("div",undefined,"row"),
    content=el("div",undefined,"auto-layout"), viewer=el("section",undefined,"cad-stage"), panel=el("section"),
    controls=el("div",undefined,"row"), setup=el("select"), turn=el("select"),
    rows=el("div",undefined,"auto-rows"), summary=el("p"), status=el("p"),
    progressHost=el("div"), actions=el("div",undefined,"row actions");
  dialog.setAttribute("aria-label","自動加工");
  header.append(el("h2","自動加工"),uiVerbatim(el("strong",cad.source)));
  dialog.append(header,content,actions);
  content.append(viewer,panel);
  const intent=el("div",undefined,"row auto-goal"), goal=el("select"), leave=el("input");
  const goalLabel=el("label","加工目標"), leaveLabel=el("label","粗加工留量 mm");
  choices(goal,{standard:"建議流程",rough:"只做粗加工",fine:"精細曲面",features:"只做指定特徵"},"standard");
  leave.type="number";leave.min="0.003";leave.step="any";
  leave.placeholder=uiText("自動");
  goalLabel.append(goal);leaveLabel.append(leave);
  intent.append(goalLabel,leaveLabel);
  const setupLabel=el("label","裝夾"), turnLabel=el("label","折返方式");
  setupLabel.append(setup); turnLabel.append(turn);
  const setups=initial.part.setups;
  const current=initial.part.operations[0]?.setup ?? cadSelections.get(cad)?.setup ?? cadActiveSetup;
  choices(setup,Object.fromEntries(setups.map(s=>[s.id,s.id+" · G"+s.wcs])),setups.find(s=>s.id===current)?.id??setups[0].id);
  choices(turn,{stay:"不提刀",retract:"提刀"},"stay");
  controls.append(setupLabel,turnLabel);
  const toolRow=el("div",undefined,"row auto-tool-row"), mode=el("select"), cutter=el("select");
  const modeLabel=el("label","刀具模式"), cutterLabel=el("label","全程刀具");
  mode.setAttribute("aria-label","刀具模式");
  cutter.setAttribute("aria-label","全程刀具");
  const library=initial.part.tools.filter(t=>autoMillTool(initial.part,t))
    .sort((a,b)=>a.slot-b.slot);
  choices(mode,{auto:"依工件建議",multi:"多刀模式",single:"單刀模式"},"auto");
  for(const t of library) {
    const slot="T"+t.slot;
    const entry=el("option",slot+" · "+cutterName(t)+" Ø"+t.diameter_mm+
      (t.id===slot?"":" · "+t.id));
    entry.value=t.id;
    cutter.append(entry);
  }
  cutter.value=(library.find(t=>t.role==="ball")??library[0])?.id??"";
  modeLabel.append(mode);
  cutterLabel.append(cutter);
  toolRow.append(modeLabel,cutterLabel);
  const stages=el("div",undefined,"auto-options"), finish=el("select"), finishLabel=el("label","精加工");
  const options={}, inputs={};
  const featureBox=el("details",undefined,"auto-features");
  const featureList=el("div",undefined,"auto-options"),featureNote=el("p",undefined,"editor-hint");
  const featureTitle=el("summary","孔、口袋、側壁與倒扣");
  featureBox.append(featureTitle,featureNote,featureList);
  let findings=null;
  function scanFeatures() {
    if(findings)return;
    featureList.replaceChildren();
    try {
      const s=setups.find(s=>s.id===setup.value);
      findings=autoFeatureProposals(initial.part,s);
      featureNote.textContent=uiText(findings.length
        ?"勾選後依序排入口袋、孔與側面精修，再檢查整件。候選面須通過刀軸與間隙檢查。"
        :"未辨識到孔、口袋、側壁或倒扣。");
      if(findings.some(p=>!p.blocked)) {
        const actions=el("div",undefined,"row");
        for(const [text,checked] of [["全選候選特徵",true],["清除特徵選取",false]]) {
          const button=el("button",text);
          button.type="button";
          button.onclick=()=>{
            for(const box of featureList.querySelectorAll("input:enabled"))box.checked=checked;
            calculate();
          };
          actions.append(button);
        }
        featureList.append(actions);
      }
      for(const [i,p] of findings.entries()) {
        const label=el("label"), box=el("input");
        box.type="checkbox";box.value=i;box.dataset.kind=p.kind;
        box.disabled=!!p.blocked;
        label.append(box,el("span",p.label+(p.blocked?" · "+p.blocked:"")));
        featureList.append(label);
      }
    } catch(error) {
      featureNote.textContent=error.message;
    }
  }
  featureBox.ontoggle=()=>{if(featureBox.open)scanFeatures();};
  featureList.onchange=calculate;
  for(const [key,title] of [["afterRough","粗後清角"],["projection","投影"],["corner","中刀清角"],
    ["afterMiddle","中後清角"],["small","小刀等高降層"]]) {
    const label=el("label"), box=el("input");
    box.type="checkbox";
    box.checked=key==="projection";
    inputs[key]=box;
    box.onchange=()=>{options[key]=box.checked;calculate();};
    label.append(box,el("span",title));
    stages.append(label);
  }
  finish.setAttribute("aria-label","精加工");
  finishLabel.append(finish);
  function updateMode(single=mode.value==="single") {
    options.mode=mode.value;
    options.toolId=cutter.value;
    cutterLabel.hidden=mode.value!=="single";
    const only=goal.value==="features";
    stages.hidden=goal.value==="rough" || only;
    toolRow.hidden=turnLabel.hidden=leaveLabel.hidden=only;
    featureBox.hidden=!only && (mode.value==="single" || goal.value==="rough");
    if(only){featureBox.open=true;scanFeatures();}
    for(const key of ["projection","corner","small"])inputs[key].parentElement.hidden=single;
    inputs.afterMiddle.parentElement.hidden=!single;
    finishLabel.hidden=stages.hidden || (single && library.find(t=>t.id===cutter.value)?.role!=="ball");
    if(single)choices(finish,{projection:"投影",geodesic:"沿面等距"},options.singleFinish??"projection");
    else choices(finish,{projection:"小刀投影",geodesic:"小刀沿面等距",none:"不精加工"},options.finish??"projection");
    for(const [key,box] of Object.entries(inputs))box.checked=options[key]??(key==="projection");
  }
  updateMode();
  mode.onchange=cutter.onchange=()=>{updateMode();calculate();};
  let effectiveSingle=false;
  finish.onchange=()=>{options[effectiveSingle?"singleFinish":"finish"]=finish.value;calculate();};
  const cornerBox=el("div",undefined,"auto-corner");
  let cornerDelay,cornerError;
  const corners=cornerFeedControls(cornerBox,undefined,(value,error)=>{
    if(policy)policy.parentElement.hidden=!!value;
    options.corner_slowdown=value??(policy?.value==="off"?null:undefined);
    cornerError=error;
    // The corner controls stay editable while planning. An interrupted
    // preview must not retain an enabled Apply button or a stale result.
    invalidate();
    for(const field of fields)field.disabled=false;
    if(error) {
      status.className="error";
      status.textContent=error;
      return;
    }
    status.textContent=uiText("正在更新轉角減速預覽…");
    cornerDelay=setTimeout(()=>{if(valid())calculate();},320);
  });
  const policy=autoCornerPolicy(cornerBox,initial.part,value=>{
    options.corner_slowdown=value;calculate();
  });
  const restore=projectButton(intent,"重設建議",()=>{
    for(const key of Object.keys(options))delete options[key];
    corners.reset();
    if(policy){policy.value="tool";policy.parentElement.hidden=false;}
    cornerError=null;
    leave.value="";mode.value="auto";turn.value="stay";goal.value="standard";
    featureBox.open=false;findings=null;featureList.replaceChildren();
    updateMode();calculate();
  });
  const fields=[setup,turn,mode,cutter,finish,goal,leave,restore,...Object.values(inputs)];
  status.setAttribute("role","status");
  const stageInfo=el("div",undefined,"auto-stage-info"),stats=el("div",undefined,"auto-stats");
  const review=el("label",undefined,"auto-repeat"),repeat=el("input");
  repeat.type="checkbox";review.hidden=true;
  review.append(repeat,el("span","此裝夾已有其他自動刀路。我已核對加工順序與剩料，仍要接續加工。"));
  stageInfo.setAttribute("aria-live","polite");
  summary.className="auto-stock";
  panel.append(intent,controls,toolRow,summary,stages,finishLabel,featureBox,cornerBox,stats,rows);
  const caption=el("span",initial.fresh?"套用後建立新工件專案。":"套用後追加工序，保留原有刀路。");
  actions.append(caption);
  const preview=projectButton(actions,"查看刀路",()=>viewer.scrollIntoView({block:"start"}));
  preview.className="auto-peek";
  const back=projectButton(viewer,"返回設定",()=>panel.scrollIntoView({block:"start"}));
  back.className="auto-peek";
  projectButton(actions,"取消",()=>{request?.abort();dialog.close();});
  const apply=el("button","套用工序","primary");
  apply.disabled=true;
  actions.append(apply);
  byId("content").append(dialog);
  dialog.showModal();
  const view=cadPicker(viewer,cad,"view",[],()=>{},cadCameras.get(cad)?.(),(initial.part.scene_objects??[]).map(sceneFace));
  viewer.append(stageInfo,el("p","預設加工上表面。可另外勾選特徵，或選「只做指定特徵」。","editor-hint"));
  const outcome=el("div",undefined,"auto-outcome");
  outcome.append(progressHost,status,review);
  actions.before(outcome);
  const valid=()=>dialog.open && dialog.isConnected && ticket===partTicket && revision===cadRevision && base===partDraft;
  const mm=n=>Number(n.toFixed(4));
  let progress,request;
  dialog.onclose=()=>{clearTimeout(cornerDelay);request?.abort();progress?.fail();dialog.remove();};
  function invalidate() {
    clearTimeout(cornerDelay);
    request?.abort();progress?.fail();
    apply.disabled=true;apply.onclick=null;repeat.onchange=null;
    apply.textContent=uiText("套用工序");
    repeat.checked=false;review.hidden=true;
    rows.replaceChildren();view.setPaths([]);
    progressHost.replaceChildren();
    stageInfo.textContent=stats.textContent=status.textContent=summary.textContent="";
    status.className="editor-hint";
  }
  async function calculate() {
    invalidate();
    request=new AbortController();
    const {signal}=request;
    const current=()=>valid() && !signal.aborted;
    for(const field of fields)field.disabled=true;
    featureList.inert=true;
    progress=progressPanel(progressHost);
    progress.step("準備加工幾何",0,2);
    try {
      if(cornerError)throw Error(cornerError);
      const only=goal.value==="features";
      if(!only && leave.validity.badInput)throw Error(uiText("請輸入有效的粗加工留量。"));
      const {part,fresh}=autoMachiningProject(base,cad);
      const selected=part.setups.find(s=>s.id===setup.value);
      const reserved=fresh ? [] : [...partToolpathDrafts(base),...base.operations.filter(o=>toolpathDirty.has(o)).map(o=>toolpathEdits.get(o))]
        .map(item=>item?.id).filter(Boolean);
      const chosen=featureBox.hidden?[]:[...featureList.querySelectorAll("input:checked")].map(box=>findings[+box.value]);
      if(only && !chosen.length)throw Error(uiText("請至少勾選一項。"));
      const batch=only
        ? {ops:[],tools:[],settings:{},notes:[],reused:new Set(),presetOps:new Set()}
        : await automaticToolpaths(part,selected,turn.value==="retract",
          {...options,reserved,goal:goal.value,leave:leave.value?leave.valueAsNumber:undefined},signal);
      if(chosen.length) {
        const prior=part.tools.length;
        await appendAutoFeatures(part,selected,chosen,batch,reserved,options.corner_slowdown,signal);
        if(part.tools.length>prior)batch.notes.push(uiText("新建虛擬刀具會依加工深度估算刃長與伸出量，請核對實際刀具。"));
      }
      if(!current())return;
      const {ops,tools,inferred,min,max,settings,depth,deep,notes,reused}=batch;
      effectiveSingle=!!settings.singleMode;
      if(mode.value==="auto" && effectiveSingle)cutter.value=tools[0].id;
      updateMode(effectiveSingle);
      if(!only) {
        leave.placeholder=uiText("自動 {n}",{n:batch.recommendedLeave});
        for(const [key,box] of Object.entries(inputs))box.checked=settings[key];
        summary.textContent=uiText(inferred?"推算方料 {size} mm · 頂面加料 1 mm":"指定方料 {size} mm",
          {size:max.map((v,i)=>mm(v-min[i])).join(" × ")});
        summary.append(el("span",uiText(deep?"深件，估計切深 {depth} mm":"估計切深 {depth} mm",{depth:mm(depth)}),"auto-depth"));
      }
      // Use the same full-precision report for the drawn paths and verdict.
      // Any optional pass removed by autoPlanBatch causes a fresh inspection.
      const {result,reports,checked}=await autoPlanBatch(part,batch,(operations)=>{
        signal.throwIfAborted();
        progress.step("計算刀路並檢查整件",1,2);
        const project=operations ? {...part,operations} : part;
        return nativeCall("inspect-summary",{project,include_report:true},p=>progress.core(p),signal);
      });
      if(!current())return;
      const short=[...new Set(tools.filter((t,i)=>!batch.features?.has(ops[i]) && t.flute_mm<depth).map(t=>"T"+t.slot))];
      if(short.length)notes.push(uiText("{tools} 刃長小於估計切深，請核對刀桿與刀柄間隙。",{tools:short.join("、")}));
      const added=ops.filter(op=>!reused.has(op));
      const positions=reports.reduce((sum,r,i)=>sum+(reused.has(ops[i])?0:r.plan.moves.length),0);
      stats.append(el("strong",uiText("新增 {count} 道",{count:added.length})));
      if(reused.size)stats.append(el("span",uiText("沿用 {count} 道",{count:reused.size})));
      if(positions)stats.append(el("span",uiText("{count} 個刀位",{count:positions})));
      const cornerSummary=autoCornerSummary(ops,reports);
      if(cornerSummary)stats.append(el("span",cornerSummary,"auto-corner-summary"));
      const buttons=ops.map((op,i)=>{
        const report=reports[i], p=report.job.parameters, tool=part.tools.find(t=>t.id===report.tool)??tools[i];
        const button=projectButton(rows,autoStageName(op.id),()=>{
          buttons.forEach((b,k)=>b.setAttribute("aria-pressed",String(k===i)));
          view.setPaths(operationPaths(part,result,op));
          const why=batch.features?.get(op)??autoStageReason(op,settings);
          const from=op.stock_from ? uiText("剩料來源 {id}",{id:op.stock_from}) : uiText("依裝夾模型計算");
          stageInfo.replaceChildren(uiVerbatim(el("strong",op.id)),el("span",why),
            el("small",[from,uiText("刃長 {n} mm",{n:tool.flute_mm}),
              uiText("{count} 個刀位",{count:report.plan.moves.length})].join(" · ")));
          const reason=autoCutterDetails(tool,op,report,batch.presetOps.has(op));
          stageInfo.append(uiVerbatim(el("small",reason,"auto-tool-data")));
          if(op.corner_slowdown)cornerFeedReport(stageInfo,report.plan.corner_slowdown);
        });
        button.dataset.op=op.id;
        button.dataset.reused=String(reused.has(op));
        const spacing=p.surface_step??p.step??p.native_step_mm;
        const dimensions=report.plan.indexed_ac
          ? "A"+mm(report.plan.indexed_ac[0])+"° · C"+mm(report.plan.indexed_ac[1])+"°"
          : spacing==null ? uiText("深度 {depth} mm",{depth:mm(p.depth)})
          : uiText("留量 {allow} mm · 道距 {step} mm",{allow:mm(p.allow??p.floor??0),step:mm(spacing)});
        button.replaceChildren(el("strong",(reused.has(op)?uiText("沿用")+" · ":"")+autoStageName(op.id)),el("span","T"+tool.slot+" · "+cutterName(tool)+" Ø"+tool.diameter_mm),
          el("small",dimensions),
          el("small",p.down?uiText("降深 {down} mm",{down:mm(p.down)}):uiText("{count} 個刀位",{count:report.plan.moves.length})));
        return button;
      });
      const {events,scope}=checked.inspection_summary;
      const first=ops.findIndex(op=>op.id===events.first?.op);
      buttons[first>=0?first:Math.max(0,ops.indexOf(added[0]))].click();
      if(events.count)throw Error([inspectionCounts(events),
        events.first && inspectionLocation(events.first,result,part)].filter(Boolean).join(" · "));
      progress.done("刀路已計算");
      progressHost.replaceChildren();
      status.className="editor-hint";
      status.textContent=uiText(scope.pairs?.length?"已檢查設定的機件配對。":"機件碰撞配對未配置。");
      if(scope.not_checked.length)notes.push(uiText("未檢查項目包含 {items}",{items:scope.not_checked.map(k=>uiText(inspectionGaps[k]??k)).join(", ")}));
      if(reports.some(r=>r.plan.fixture_routing?.skipped_cut_spans))status.textContent+=" "+uiText("治具遮蔽處仍有剩料。");
      if(!fresh && hasToolpathEdits(base))notes.push(uiText("將保留草稿與未套用修改，本次檢查只包含已套用工序及新刀路。"));
      if(!added.length)notes.unshift(uiText("工件已有相同刀路，未重複加入。請調整目標或編輯既有工序。"));
      status.textContent+=" "+notes.join(" ");
      if(!added.length)return;
      const existing=part.operations.slice(0,-added.length).filter(op=>op.setup===selected.id && autoStageName(op.id));
      review.hidden=!existing.length || reused.has(existing.at(-1));
      apply.textContent=uiText("套用 {count} 道工序",{count:added.length});
      apply.disabled=!review.hidden;
      repeat.onchange=()=>{apply.disabled=!repeat.checked;};
      apply.onclick=()=>{
        if(!current()){dialog.close();return;}
        if(!review.hidden && !repeat.checked)return;
        const index=part.operations.length-added.length;
        toolpathPlans.set(part,{ticket:ticket+1,result});
        treeCollapsed.delete("setup:"+selected.id);
        if(fresh) {
          if(!replaceWorkpiece(part,"cad",undefined,false,{kind:"op",index}))return;
        } else {
          treeSelection={kind:"op",index};
          cadTwinMode=false;openPart(part,index,"cad");
        }
        dialog.close();
        note(uiText("已加入 {count} 道工序。請模擬並核對剩料。",{count:added.length}));
      };
    } catch(e) {
      if(!current())return;
      progress.fail();
      status.className="error";
      status.textContent=e.message;
    } finally {
      if(current()) {
        for(const field of fields)field.disabled=false;
        featureList.inert=false;
      }
    }
  }
  turn.onchange=calculate;
  setup.onchange=()=>{
    findings=null;featureList.replaceChildren();
    if(featureBox.open)scanFeatures();
    calculate();
  };
  goal.onchange=()=>{updateMode(effectiveSingle);calculate();};
  leave.oninput=()=>{invalidate();status.textContent=uiText("按 Enter 或移出欄位以重新計算。");};
  leave.onchange=calculate;
  leave.onblur=()=>{if(valid() && request?.signal.aborted)calculate();};
  leave.onkeydown=e=>{if(e.key==="Enter"){e.preventDefault();leave.blur();}};
  calculate();
}
