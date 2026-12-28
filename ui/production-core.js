// Production copy planning is deliberately separate from the editable master. The
// engine interprets setups as re-fixturing ONE workpiece during stock replay.
function shopRequire(condition,message) {
  if(!condition)throw Error(uiText(message));
}
function shopNumber(v,min=-10000,max=10000) {
  const n=typeof v==="number"?v:typeof v==="string"&&v.trim()?Number(v):NaN;
  shopRequire(Number.isFinite(n)&&n>=min&&n<=max,"數值空白或超出範圍");
  return n;
}
function shopInteger(v,min,max) {
  const n=shopNumber(v,min,max);
  shopRequire(Number.isInteger(n),"請輸入整數");
  return n;
}
function shopRound(n){return +n.toFixed(6);}
function shopRows(value,columns,max=10000) {
  const lines=value.trim().split(/\r?\n/);
  shopRequire(lines.length<=max && lines.length>0,"列數超過上限");
  return lines.map((line,i)=>{
    const row=line.trim().split(/[,，;\t]/).map(s=>s.trim());
    if(row.length!==columns || row.some(x=>!x))throw Error(uiText("第 {n} 列格式錯誤",{n:i+1}));
    return row;
  });
}
function shopLayout({mode,nx,ny,dx,dy,count,radius,angle,custom}) {
  const points=[];
  if(mode==="custom")return shopRows(custom,3,6).map(row=>row.map(v=>shopNumber(v)));
  if(mode==="ring"){
    const n=shopInteger(count,2,6),r=shopNumber(radius,.001),a=shopNumber(angle)*Math.PI/180;
    for(let i=0;i<n;i++){
      const t=a+2*Math.PI*i/n;
      points.push([shopRound(r*(Math.cos(t)-Math.cos(a))),shopRound(r*(Math.sin(t)-Math.sin(a))),0]);
    }
  }else{
    const cols=shopInteger(nx,1,6),rows=shopInteger(ny,1,6);
    shopRequire(cols*rows<=6,"最多六個工作座標");
    for(let y=0;y<rows;y++)for(let x=0;x<cols;x++)
      points.push([shopRound(x*shopNumber(dx)),shopRound(y*shopNumber(dy)),0]);
  }
  return points;
}
function shopBoxesOverlap(a,b,gap=0) {
  return a.lo.every((v,k)=>v<b.hi[k]+gap-1e-8 && a.hi[k]+gap>b.lo[k]+1e-8);
}
function shopBatch(source,points,order,gap,stock,extras=[]) {
  const base=source.setups[0], p=structuredClone(source);
  const parts=points.map((_,i)=>extras[i-1]??source);
  shopRequire(points.length>=2 && points.length<=6 && extras.length<points.length,"需指定二至六個工位，並容納匯入的工件");
  shopRequire(source.machine.model==="xyz" && projectPost(source)!=="grbl","多工位需 XYZ 機台與可切換工件座標的後處理");
  const frames=[base.wcs,...[54,55,56,57,58,59].filter(x=>x!==base.wcs)];
  gap=shopNumber(gap,0);
  const boxes=[], queues=[],used=new Map();
  p.setups=[];p.operations=[];p.tools=[];
  for(const [i,part] of parts.entries()){
    const offset=points[i],s=part.setups[0];
    shopRequire(part.cad || (part.inspection_stock?.min_mm && part.inspection_stock?.max_mm),
      "無模型工件請先設定方料尺寸，再建立批次");
    shopRequire(part.setups.length===1 && part.operations.length && s.escape==="Z" &&
      !part.dual_channels && !part.milling_stock && !part.scene_objects?.length &&
      !part.operations.some(o=>o.voxel_rest||o.stock_transfer||o.before?.length||o.after?.length||o.job.method==="native_ball_uv"),
      "批次限單裝夾、無場景物件及跨裝夾剩料的定軸工件");
    shopRequire(part.operations.every(o=>o.setup===s.id&&o.job.post===projectPost(source)) &&
      JSON.stringify(part.machine)===JSON.stringify(source.machine) && part.material_id===source.material_id &&
      part.speed_level===source.speed_level,"機台、後處理、材料與速度等級必須相同");
    // No geometry binding from another product is allowed to resolve on the first model.
    if(part!==source)shopRequire(!part.cad && !source.cad &&
      !part.operations.some(o=>o.source_sha256 || o.machining_region?.source_sha256),
      "混合工件目前只接受無模型的座標工序");
    const origin=base.origin_mm.map((v,k)=>shopNumber(v+shopNumber(offset[k])));
    const id="P"+(i+1);
    p.setups.push({...structuredClone(s),id,wcs:frames[i],origin_mm:origin});
    const bounds=part===source?stock:millStockBox(part);
    const place=q=>q.map((v,k)=>shopNumber(v)+origin[k]);
    const box={lo:place(bounds.min_mm),hi:place(bounds.max_mm),id,name:part.name,wcs:frames[i]};
    shopRequire(box.lo.every((v,k)=>box.hi[k]>v) && !boxes.some(b=>shopBoxesOverlap(b,box,gap)),
      "毛坯相交或工位間距不足");
    for(const body of source.machine.bodies??[])if(body.frame==="table" && body.min_mm && body.max_mm)
      shopRequire(!shopBoxesOverlap(box,{lo:body.min_mm,hi:body.max_mm}),"工位與工作台治具相交");
    boxes.push(box);
    const queue=[];
    for(const op of part.operations){
      const t=part.tools.find(t=>t.id===op.tool);
      shopRequire(t && (!used.has(t.id)||JSON.stringify(used.get(t.id))===JSON.stringify(t)),"刀具識別碼或刀位衝突");
      used.set(t.id,t);
      const copy=structuredClone(op);
      copy.id=id+"-"+op.id;copy.setup=id;
      if(copy.stock_from)copy.stock_from=id+"-"+copy.stock_from;
      queue.push(copy);
    }
    queues.push(queue);
  }
  p.tools=Array.from(used.values(),t=>structuredClone(t));
  checkToolLibrary(p.tools);
  // Only take the next ready operation of a part. Never reorder its dependencies.
  while(queues.some(q=>q.length)){
    const first=queues.find(q=>q.length);
    const same=order==="tool" && queues.find(q=>q.length && q[0].tool===p.operations.at(-1)?.tool);
    p.operations.push((same||first).shift());
  }
  shopRequire(p.operations.length<=128,"工序數超過 128");
  return {project:p,boxes};
}
// A copied edit may receive a new stamp only if its entire unmodified local
// segment list is identical and its original source is still current.
async function shopBatchEdits(batch,source,extras) {
  const project=batch.project,originals=new Map();
  for(const [i,o] of project.operations.entries()){
    if(!o.path_edits?.actions?.length)continue;
    const station=project.setups.findIndex(s=>s.id===o.setup);
    const master=extras[station-1]??source;
    const index=master.operations.findIndex(op=>o.id===o.setup+"-"+op.id);
    shopRequire(index>=0,"找不到原始工序");
    const key=master.operations[index];
    if(!originals.has(key))originals.set(key,await pathEditSource(master,index));
    const before=originals.get(key),after=await pathEditSource(project,i);
    shopRequire(before.source===o.path_edits.source&&JSON.stringify(before.segments)===JSON.stringify(after.segments),
      "刀段來源不同，請重新編修");
    o.path_edits.source=after.source;
  }
}
// A saved layout is not allowed to silently replace a different part. A
// new manifest is needed whenever a project changes or an extra is removed.
async function shopPartManifest(master,extras){
  const result=[];
  for(const part of [master,...extras]){
    const bytes=new TextEncoder().encode(JSON.stringify(part));
    shopRequire(globalThis.crypto?.subtle,"請從本機工作台儲存工位表");
    const hash=await crypto.subtle.digest("SHA-256",bytes);
    result.push({name:part.name,sha256:Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,"0")).join("")});
  }
  return result;
}
// Conservatively sweep each tool assembly against every OTHER billet, in
// machine coordinates. The trace includes park and setup transitions.
function shopCheckNeighbors(batch,trace) {
  const ops=new Map(batch.project.operations.map(o=>[o.id,o]));
  const tools=new Map(batch.project.tools.map(t=>[t.id,t]));
  shopRequire(trace?.length>=2,"沒有可核對的機台軌跡");
  for(let i=1;i<trace.length;i++){
    const a=trace[i-1],b=trace[i],op=ops.get(b.op),tool=tools.get(b.tool);
    shopRequire(op && tool && b.q.slice(0,3).every(Number.isFinite),"無法核對跨工位移動");
    const r=Math.max(tool.diameter_mm,tool.shank_diameter_mm??0,tool.holder_diameter_mm,
      tool.holder_front_step?.diameter_mm??0)/2+(b.arc_tolerance_mm??0);
    const reach=tool.stickout_mm+tool.holder_length_mm;
    const lo=[0,1,2].map(k=>Math.min(a.q[k],b.q[k])-(k===2?0:r));
    const hi=[0,1,2].map(k=>Math.max(a.q[k],b.q[k])+(k===2?reach:r));
    for(const box of batch.boxes)if(box.id!==op.setup && shopBoxesOverlap({lo,hi},box,1e-6))
      throw Error(uiText("{op} 的刀具包絡接近工位 {id}",{op:b.op,id:box.id}));
  }
}
function shopTemplate(part,ops) {
  // Templates intentionally exclude CAD, machine code and cutter snapshots.
  // They can be applied only to matching methods on the destination workpiece.
  return {kind:"process-template",version:1,steps:ops.map(op=>{
    const p=op.job.parameters;
    const values={};
    for(const k of ["safe","depth","step","down","surface_step","allow","peck","stock","wall","floor"])
      if(Number.isFinite(p[k]))values[k]=p[k];
    return {method:op.job.method,values,manual:!!op.manual_cutting,
      rates:Object.fromEntries(["spindle_rpm","feed_mm_min","entry_feed_mm_min"].map(k=>[k,op.job[k]]))};
  })};
}
function shopApplyTemplate(part,template,start) {
  const result=structuredClone(part);
  shopRequire(template?.kind==="process-template" && template.version===1 && Array.isArray(template.steps) &&
    template.steps.length>0 && start>=0 && start+template.steps.length<=part.operations.length,"範本與目標工序不符");
  for(const [i,step] of template.steps.entries()){
    const op=result.operations[start+i];
    shopRequire(op.job.method===step.method && !op.path_edits,"工法順序不符或刀路已有局部編修");
    const spec=shopTemplate(part,[op]).steps[0];
    for(const k of Object.keys(spec.values))if(Object.hasOwn(step.values,k))op.job.parameters[k]=shopNumber(step.values[k]);
    for(const k of Object.keys(spec.rates))if(Object.hasOwn(step.rates,k))op.job[k]=shopNumber(step.rates[k],.001,1e7);
    if(step.manual===true)op.manual_cutting=true;else delete op.manual_cutting;
  }
  return result;
}
function shopCosts(time,order) {
  const qty=shopInteger(order.qty,1,10000000);
  const duration=shopNumber(time.estimated_cycle_s??time.known_total_s,0,1e10);
  const setup=shopNumber(order.setup,0,1e6),rate=shopNumber(order.rate,0,1e9);
  const variable=shopNumber(order.material,0,1e8)+shopNumber(order.wear,0,1e8)+rate*duration/3600;
  return {qty,partial:time.estimated_cycle_s==null,minutes:setup+qty*duration/60,
    total:variable*qty+rate*setup/60,unit:variable+rate*setup/60/qty};
}

// Extract readable STEP callouts only. Never assume that a text annotation
// is bound to a particular face. Explicitly map it to a detected hole group.
function shopPmiNotes(text) {
  shopRequire(typeof text==="string"&&text.length<64*1024*1024,"STEP 註記檔過大");
  const notes=[];
  for(const m of text.matchAll(/#(\d+)\s*=\s*(TEXT_LITERAL(?:_WITH_EXTENT)?|DESCRIPTIVE_REPRESENTATION_ITEM|DRAUGHTING_CALLOUT|DIMENSIONAL_SIZE|PLUS_MINUS_TOLERANCE|GEOMETRIC_TOLERANCE)\s*\(([^;]{1,4096})\)\s*;/gi)){
    const literals=[...m[3].matchAll(/'((?:[^']|'')*)'/g)].map(x=>x[1].replaceAll("''","'").replace(/\\X2\\([a-fA-F0-9]+)\\X0\\/g,(_,s)=>s.replace(/.{4}/g,h=>String.fromCharCode(parseInt(h,16))))).filter(Boolean);
    const value=literals.join(" · ")||m[3].trim();
    const fit=/\bH[67]\b/i.test(value)||/\dH[67]\b/i.test(value);
    const thread=/\bM(\d+(?:\.\d+)?)\s*[x×]\s*(\d+(?:\.\d+)?)/i.exec(value);
    notes.push({id:"#"+m[1],type:m[2],value,fit,pitch:thread?+thread[2]:null,diameter:thread?+thread[1]:null});
    shopRequire(notes.length<=2000,"註記超過 2000 筆");
  }
  return notes;
}
function shopHoleRecipe(h,rule) {
  const d=shopNumber(h.dia,.001,1000), depth=shopNumber(-h.bottom,.01,10000);
  shopRequire(Math.abs(h.top)<=1e-5 && h.kind==="hole","僅支援孔口在裝夾 Z0 的單一直孔");
  const stages=[];
  const pilot=rule.kind==="tap"||rule.kind==="ream"||rule.kind==="bore"?shopNumber(rule.pilot,.001,d-.0001):d;
  const drill={...h,dia:pilot};
  if(rule.spot)stages.push({key:"spot",dia:pilot,parameters:{angle:90,depth:Math.min(.5,depth/4,pilot/6),dia:pilot}});
  const deep=rule.kind==="peck"||depth/pilot>=shopNumber(rule.ratio,1,100);
  const parameters={dia:pilot,depth:throughDepth(drill),angle:118};
  if(deep)parameters.peck=shopNumber(rule.peck,.001,depth);
  stages.push({key:deep?"peck":"drill",dia:pilot,parameters});
  if(rule.kind==="tap"){
    const pitch=shopNumber(rule.pitch,.001,d);
    const threadDepth=shopNumber(rule.threadDepth,.01,depth);
    shopRequire(h.through||threadDepth<depth,"盲孔螺紋深度須小於底孔深度");
    stages.push({key:"tap",dia:d,parameters:{depth:threadDepth,pitch,hand:rule.hand==="left"?"left":"right"}});
  }else if(["ream","bore"].includes(rule.kind)){
    stages.push({key:rule.kind,dia:d,parameters:{depth,hole_dia:d,pilot}});
  }else shopRequire(["peck","drill"].includes(rule.kind),"未知的孔加工規則");
  return stages;
}
function shopHoleProcess(source,setup,holes,rule) {
  const part=structuredClone(source),positions=holes.map(h=>[h.x,h.y]);
  shopRequire(holes.length>0 && holes.every(h=>h.kind==="hole"&&h.opening&&Math.abs(h.top)<1e-5&&
    Math.abs(h.dia-holes[0].dia)<1e-5&&Math.abs(h.bottom-holes[0].bottom)<1e-5&&h.through===holes[0].through),
    "孔組尺寸或深度不一致");
  const stages=shopHoleRecipe(holes[0],rule);
  for(const stage of stages){
    const {key,dia,parameters}=stage;
    const job=newMethod(key);
    job.post=projectPost(part);
    Object.assign(job.parameters,parameters,{holes:positions,safe:shopNumber(rule.safe,.01,1000)});
    const type={spot:"spot_drill",peck:"twist_drill",drill:"twist_drill",ream:"reamer",bore:"boring_bar",tap:"tap"}[key];
    const find=t=>Math.abs(t.diameter_mm-dia)<1e-6 && t.cutter_type===type &&
      (key!=="tap" || Math.abs(t.special.pitch_mm-parameters.pitch)<1e-7);
    let tool=rankedCutters(part,[key],parameters.depth,find)[0];
    if(!tool){
      shopRequire(!part.tool_library_name,uiText("刀庫缺少 {type} Ø{d}",{type,d:dia}));
      let slot=1;
      while(slot<=toolCapacity(part)&&occupiedTool(part,slot))slot++;
      shopRequire(slot<=toolCapacity(part),"沒有空刀位可建立虛擬刀具。");
      tool=newProjectTool(part,"drill",dia,slot);
      tool.cutter_type=type;
      if(key==="tap")tool.special={pitch_mm:parameters.pitch};
      if(key==="drill"||key==="peck")tool.point_angle_deg=118;
      tool.flute_mm=Math.max(8,Math.ceil(parameters.depth+dia/2+1));
      tool.stickout_mm=Math.max(18,tool.flute_mm+1,Math.ceil(parameters.depth+tool.holder_diameter_mm/2+1));
      part.tools.push(tool);
    }
    if(key==="drill"||key==="peck"){
      job.parameters.angle=tool.point_angle_deg??118;
      job.parameters.depth=throughDepth({...holes[0],dia},job.parameters.angle);
    }
    shopRequire(tool.flute_mm>=job.parameters.depth,"有效刃長不足");
    let i=1;
    while(part.operations.some(o=>o.id==="KB"+i))i++;
    const op={id:"KB"+i,tool:tool.id,setup:setup.id,job};
    if(cadDrillSized.has(key)&&dia<holes[0].dia)op.pilot_dia_mm=dia;
    bindCad(op,"hole_edges",holes.map(h=>h.opening),part.cad);
    applyToolPreset(part,op,tool);
    shopRequire(!part.operations.some(o=>o.setup===op.setup && o.job.method===key &&
      (o.hole_edges?.some(id=>op.hole_edges.includes(id))||o.job.parameters.holes?.some(q=>positions.some(p=>Math.hypot(q[0]-p[0],q[1]-p[1])<1e-6)))),
      "已有重疊的同類孔加工工序");
    part.operations.push(op);
  }
  return part;
}
function shopSchedule(rows,calendarStart) {
  const until=new Map(),start=new Date(calendarStart).getTime();
  shopRequire(Number.isFinite(start),"請輸入排程開始時間");
  const seen=new Set();
  return rows.map(([id,machine,qty,seconds,setup])=>{
    shopRequire(!seen.has(id),"工單編號重複");seen.add(id);
    const t=until.get(machine)??start;
    const end=t+shopInteger(qty,1,1e6)*shopNumber(seconds,.001,1e8)*1000+shopNumber(setup,0,1e6)*60000;
    shopRequire(end<8.64e15,"工時超出可排程範圍");
    until.set(machine,end);
    return {id,machine,qty:+qty,start:new Date(t).toISOString(),end:new Date(end).toISOString()};
  });
}

// A process rule applies to a single material, diameter, fit band and depth
// range. Require a unique match, since a different pilot can scrap a part.
function shopChooseRule(rules,material,hole,spec) {
  const tolerance=shopNumber(spec.width,0,1000),ra=shopNumber(spec.ra,0,1000);
  const candidates=rules.filter(r=>r.material===material && Math.abs(r.dia-hole.dia)<1e-6 &&
    -hole.bottom>=r.minDepth && -hole.bottom<=r.maxDepth &&
    tolerance>=r.minWidth && tolerance<=r.maxWidth && ra>=r.minRa && ra<=r.maxRa);
  shopRequire(candidates.length===1,candidates.length?"多條規則相符，請調整條件":"沒有相符的加工規則");
  return candidates[0];
}
function shopReadPolicies(raw) {
  const data=JSON.parse(raw);
  shopRequire(data.kind==="hole-policy-library"&&data.version===1&&Array.isArray(data.rules)&&data.rules.length<=100,"加工規則庫格式錯誤");
  const names=new Set();
  for(const r of data.rules){
    shopRequire(typeof r.name==="string"&&r.name.trim()&&!names.has(r.name)&&typeof r.material==="string"&&
      typeof r.rule==="object"&&r.rule&&["ream","bore","drill","peck","tap"].includes(r.rule.kind),"加工規則庫格式錯誤");
    names.add(r.name);
    for(const k of ["dia","minDepth","maxDepth","minWidth","maxWidth","minRa","maxRa"])r[k]=shopNumber(r[k],0,10000);
    shopRequire(r.minDepth<=r.maxDepth&&r.minWidth<=r.maxWidth&&r.minRa<=r.maxRa,"加工規則庫格式錯誤");
  }
  return data.rules;
}
