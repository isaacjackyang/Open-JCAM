// Physical-hole identity stays in the model frame. Only a selected route
// changes entrance edges and coordinates, never the source CAD or its rules.
function factoryGroups(scan, rules=new Map()) {
  const groups=new Map();
  for(const s of scan.setups)for(const h of s.holes) {
    const rule=rules.get(h.id)??{kind:"review",entry:h.reverse?"either":s.id};
    const key=JSON.stringify([s.id,h.kind,h.dia,h.bore,h.step,h.top,h.bottom,h.through,h.web,!!h.reverse,rule]);
    if(!groups.has(key))groups.set(key,{side:s.id,holes:[],rule:structuredClone(rule)});
    groups.get(key).holes.push(h);
  }
  return [...groups.values()].sort((a,b)=>a.side.localeCompare(b.side)||b.holes[0].dia-a.holes[0].dia)
    .map((g,idx)=>({...g,no:"H"+(idx+1),idx}));
}
function factoryIssue(g) {
  const h=g.holes[0], r=g.rule;
  if(r.kind==="omit")return r.reason?.trim()&&r.reviewer?.trim()?null:"須記錄不加工的理由與覆核者";
  if(r.kind==="manual" || h.kind!=="hole" || Math.abs(h.top)>1e-5)return "交人工編程";
  if(!["drill","tap"].includes(r.kind))return "待核對加工要求";
  if(!(h.reverse?["A","B","either"]:[g.side]).includes(r.entry))return "進刀方向不符";
  if(r.kind==="tap" && (!["right","left"].includes(r.hand) ||
      ![r.nominal,r.pitch,r.pilot,r.threadDepth].every(v=>Number.isFinite(v)&&v>0) ||
      Math.abs(r.nominal-h.dia)>1e-5 || r.pilot>=r.nominal || r.pitch>=r.nominal ||
      r.threadDepth> -h.bottom || (!h.through && r.threadDepth>= -h.bottom)))
    return "請核對螺紋公稱徑、底孔、螺距、旋向與有效深度。";
  return null;
}
function factoryRoutes(scan,groups,blank) {
  const active=groups.filter(g=>!factoryIssue(g) && g.rule.kind!=="omit");
  const routes=[], rejected=[];
  const box=blank?.kind==="box";
  if(box)rejected.push("方料須翻面修除夾持餘料，不能只加工一面。");
  for(const target of ["A","B"]) {
    const steps=scan.setups.map(({id,model_axes,model_origin_mm})=>({id,model_axes,model_origin_mm,groups:[]}));
    const forced=[];
    for(const g of active){
      const side=g.rule.entry==="either"?target:g.rule.entry;
      if(side!==target)forced.push(g.no);
      const holes=side===g.side?g.holes:g.holes.map(h=>h.reverse);
      steps.find(s=>s.id===side).groups.push({...g,holes});
    }
    const setups=steps.filter(s=>box||s.groups.length);
    if(box){
      const {kind,allowance,grip,width,height,thickness,support,profile_gap_mm}=blank;
      steps[0].blank={kind,allowance,grip,width,height,thickness,support,profile_gap_mm};
    }
    if(!box&&forced.length)rejected.push(uiText("無法只做 {face} 面，{groups} 限定另一面進刀。",{face:target,groups:forced.join(", ")}));
    const key=JSON.stringify(setups.map(s=>[s.id,s.groups.map(g=>g.no)]));
    if(setups.length && !routes.some(r=>r.key===key))routes.push({key,setups});
  }
  return {routes,rejected};
}
function factorySnapshot(state,plan) {
  const {cad,scan,source,groups,meta}=state;
  const result=plan?.result, project=result?.project??source;
  const frames=plan?.setups??scan.setups;
  const machine=project.machine;
  const fixture=[...machine.bodies.filter(b=>b.frame==="table" || machine.fixture_clearance_bodies?.includes(b.id)),
    ...(project.scene_objects??[]).filter(b=>b.role==="fixture")];
  if(state.guard)fixture.push(...state.guard.clamps);
  if(state.blank.kind==="box"&&state.blank.support)
    fixture.push({kind:"vise",support:state.blank.support,jaw_type:state.guard?.jaw_type,
      jaw_depth_mm:state.guard?.jaw_depth_mm,base_thickness_mm:state.guard?.base_thickness_mm});
  const holes=groups.flatMap(g=>g.holes.map(h=>({
    id:h.id,x:h.x,y:h.y,top:h.top,bottom:h.bottom,dia:h.dia,through:h.through,
    kind:h.kind,bore:h.bore,step:h.step,side:g.side,web:h.web,rule:g.rule
  }))).sort((a,b)=>a.id.localeCompare(b.id));
  return {
    cad:cad.sha256,placement:cad.exchange_placement,drawing:meta.drawing,revision:meta.revision,
    material:meta.material,datum:meta.datum,stock:factoryStockRecord(state),
    machine,fixture,fixture_avoidance:project.fixture_avoidance,tools:project.tools,post:projectPost(project),holes,
    guard:state.guard,equipment:state.library?.active||null,
    unresolved:scan.unresolved,setups:frames.map((s,i)=>({
      id:s.id,model_axes:s.model_axes,model_origin_mm:s.model_origin_mm,
      origin_mm:result?.programs[i].origin_mm,wcs:result?.programs[i].wcs,nc:result?.programs[i].nc
    }))
  };
}
function factoryMotion(plan) {
  if(!plan?.result?.verified)return {};
  return {motion_s:plan.result.programs.reduce((n,p)=>n+p.seconds,0),flips:plan.setups.length-1};
}
function factoryAssessment(state) {
  const {plans,choice,checks,order,measurements,previous,issues}=state;
  const plan=plans[choice], result=plan?.result;
  const reviewed=Object.fromEntries(["orientation","revision","tools","fixture","zero"].map(key=>[
    key,!!result && plan.setups.every(s=>checks[s.id]?.[key]===true)
  ]));
  return {
    snapshot:factorySnapshot(state,plan),previous:previous?.snapshot,order,measurements,
    ...factoryMotion(plan),...factoryStrategyInput(state),
    blockers:[...issues,...(state.stockWarnings??[]),...(result?.blockers??[]),...(plan?.error?[plan.error]:[])],
    checks:reviewed,programs:result?.programs,
    ...(state.floor&&result?{floor:{index:state.floor.index,entries:state.entries}}:{})
  };
}
function factoryStockRecord({blank,source,cad}){
  if(blank.kind==="round")return {kind:"round",diameter:blank.diameter,allowance:blank.allowance,pitch:blank.pitch};
  if(blank.kind==="box"){
    const {kind,width,height,thickness,allowance,grip,support,profile_gap_mm}=blank;
    return {kind,width,height,thickness,allowance,grip,support,profile_gap_mm};
  }
  if(blank.kind==="current")return source.milling_stock??source.inspection_stock??{inferred:cad.bounds_mm};
  if(!blank.data)return null;
  return {kind:blank.kind,model:blank.data,offset:blank.offset,pitch:blank.pitch};
}
// A file carries no executable instructions for the machine. Re-scan the
// current model, compare reference snapshots and only copy matching intents.
function factoryRecoveredRules(state,comparison) {
  const candidates=new Map(comparison.candidates.map(c=>[c.id,c.rule]));
  const rules=new Map();
  for(const g of state.groups)for(const h of g.holes) {
    const saved=candidates.get(h.id);
    if(!saved || g.rule.kind!=="review"){rules.set(h.id,g.rule);continue;}
    const {kind,entry,nominal,pilot,pitch,threadDepth,hand}=saved;
    const rule={kind,entry,nominal,pilot,pitch,threadDepth,hand};
    if(!factoryIssue({...g,holes:[h],rule}))rules.set(h.id,rule);
  }
  return factoryGroups(state.scan,rules);
}
