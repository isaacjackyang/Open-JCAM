// Each queue entry owns its inputs. Never mutate the open work order or carry
// NC, approval, measurements or a fixture confirmation between revisions.
function factoryAutoFiles(input){
  const byName=new Map(),warnings=[],entries=[];
  for(const file of input){
    const m=/^(.+)\.(cad\.json|step|stp|dxf|pdf|txt)$/i.exec(file.name);
    if(!m){warnings.push(file.name+" · "+uiText("檔案格式不支援"));continue;}
    const id=m[1].normalize("NFC").toLowerCase();
    if(!byName.has(id))byName.set(id,{models:[],docs:[]});
    byName.get(id)[/^(stp|step|cad\.json)$/i.test(m[2])?"models":"docs"].push(file);
  }
  for(const [id,{models,docs}] of byName){
    if(models.length!==1){
      warnings.push(id+" · "+uiText("找不到唯一同名模型，已略過。"));continue;
    }
    entries.push({name:models[0].name,file:models[0],docs});
  }
  return {entries,warnings};
}
function factoryAutoCopy(state){
  const {cad,scan,source,linked,demo,profitDemo}=state;
  const next={cad,scan,source,linked,demo,profitDemo,choice:0,plans:[],edgeIntents:[],docs:[],cache:new Map()};
  for(const k of ["guard","vise","selectedPair","blank","meta","groups","reviewer","order","notes",
    "measurements","quoteScopeConfirmed"])next[k]=structuredClone(state[k]);
  next.library={pending:state.library?.pending,manual:state.library?.manual,id:state.library?.id,active:state.library?.active};
  const drawing=factoryDrawingSessions.get(state);
  if(drawing)factoryDrawingSessions.set(next,{...drawing,show:null});
  return next;
}
function factoryAutoDrawing(state){
  const first=factoryProveDrawing(state),notes=first.notes.slice(),rows=first.rows.slice();
  for(const {doc,error} of state.docs??[]){
    if(error){notes.push(error);continue;}
    const part={...state};
    factoryDrawingSessions.set(part,{cad:part.cad,doc,unit:"auto",applied:"",manual:""});
    const extra=factoryProveDrawing(part);rows.push(...extra.rows);notes.push(...extra.notes);
  }
  return {rows,notes:[...new Set(notes)]};
}
function factoryAutoHolding(state){
  const {guard,vise,blank:b}=state;
  if(state.library?.pending)throw Error("請先儲存或取消設備修改。");
  const guardIssue=factoryGuardIssue(guard,b.kind==="box"?vise:null);
  if(guardIssue)throw Error(guardIssue);
  if(b.kind==="box"){
    const {support,issue}=factoryHolding(b,state.scan,vise,state.selectedPair,guard);
    state.holdingIssue=issue;b.support=support??null;b.grip=support?.grip??null;
    const gap=Math.max(1,(guard.warning_mm??1)+.5);
    b.profile_gap_mm=support&&b.thickness+b.allowance>2*b.grip+2*gap+.2?gap:1;
  }
}
function factoryAutoJoin(draft,complex,guard){
  const {project,inferred_setups}=draft;
  const originals=project.operations;
  const supplemental=complex.setups.map(s=>structuredClone(s));
  for(const s of supplemental){
    if(project.setups.some(t=>t.id===s.id||t.wcs===s.wcs))throw Error("側面裝夾與既有工件座標衝突。");
    project.setups.push(s);inferred_setups.push(s.id);
  }
  const extensions=[],ops=[],seen=new Set(originals.map(o=>o.id));
  for(const s of project.setups){
    ops.push(...originals.filter(o=>o.setup===s.id));
    for(const row of complex.jobs.filter(j=>j.side===s.id)){
      const {id,side,stage,feature,method,job,tool,dependsOn}=row;
      if(seen.has(id)||job?.method!==method||!project.tools.some(t=>t.id===tool)||
         !dependsOn.every(d=>extensions.some(e=>e.id===d&&e.side===side)))throw Error("補充工序或相依順序不符。");
      seen.add(id);extensions.push({id,side,stage,feature,method,tool,dependsOn});
      ops.push({id,setup:side,tool,job});
    }
  }
  if(extensions.length!==complex.jobs.length||ops.length!==originals.length+extensions.length)
    throw Error("補充工序缺少裝夾。");
  project.operations=ops;
  project.setups=project.setups.filter(s=>ops.some(o=>o.setup===s.id));
  draft.inferred_setups=inferred_setups.filter(id=>project.setups.some(s=>s.id===id));
  if(!ops.length)throw Error("沒有可預覽的裝夾與孔組。");
  return {...draft,guard,extensions};
}
function factoryAutoCheck(result,project){
  if(!result?.verified||result.virtual_only!==true||result.allowed!==false||!result.revision||
    result.programs?.length!==project.setups.length||!result.programs.length||
    result.programs.some((p,i)=>!p.verified||!p.nc||!p.revision||!p.nc_sha256||p.id!==project.setups[i].id||
      p.guard?.status==="collision"||i>0&&p.depends_on!==result.programs[i-1].revision)||
    result.programs.at(-1).revision!==result.revision){
    const e=Error(result?.message||uiText("分面程式未通過防撞檢查。"));
    e.diagnostic=result?.guard;throw e;
  }
  return result;
}
// Cache only deterministic, single-job geometry. A different input, cutter,
// datum, fixture, workpiece or stock misses. Post, replay and coverage never hit.
function factoryAutoCache(state,call,stats){
  const memo=state.cache;
  const scope=JSON.stringify([state.cad.sha256,state.cad.exchange_placement,state.meta.material,
    state.source.machine,state.source.tools,state.source.setups,state.guard,state.blank,state.meta.datum,state.vise]);
  if(state.scope!==scope){memo.clear();state.scope=scope;}
  return async (cmd,data)=>{
    if(!["plan","prepare-adaptive"].includes(cmd))return call(cmd,data);
    const key=JSON.stringify([cmd,data]);
    if(memo.has(key)){stats.reused++;return structuredClone(memo.get(key));}
    const out=await call(cmd,data);
    stats.computed++;
    if(scope===state.scope&&key.length<200000&&JSON.stringify(out).length<500000){
      if(memo.size>=32)memo.delete(memo.keys().next().value);
      memo.set(key,structuredClone(out));
    }
    return out;
  };
}
function factoryAutoCompare(plans){
  const risk=p=>p.blocked||!p.route.result?.verified||p.quality?.status==="blocked"||p.quality?.collision?.status==="blocked"?4:
    p.quality?.collision?.status!=="review"||!p.programs.length||p.programs.some(o=>o.guard?.status!=="clear"||o.machine_near>0)?3:
    p.quality?.status!=="review"||p.issues.length||!p.eligible?2:0;
  const pool=plans.filter(p=>risk(p)===0);
  const basis=pool.length&&pool.every(p=>Number.isFinite(p.cost?.total))?"cost":"seconds";
  const score=p=>(basis==="cost"?p.cost?.total:p.seconds)??Infinity;
  const sorted=plans.slice().sort((a,b)=>risk(a)-risk(b)||
    (b.quality?.checked??0)-(a.quality?.checked??0)||
    (a.quality?.issues.length??Infinity)-(b.quality?.issues.length??Infinity)||
    score(a)-score(b)||(a.changes??Infinity)-(b.changes??Infinity));
  return {index:plans.indexOf(sorted[0]),basis,recommended:!!pool.length&&Number.isFinite(score(sorted[0]))};
}
// Trial only. Preserve cutter, feed, work offset, target depth, dimensions,
// tapping synchronization and fixture warning limits. Check machine travel
// again after raising a clearance plane. Never edit posted text.
function factoryAutoRelief(project){
  const changes=[];
  for(const op of project.operations){
    const {method,parameters:q}=op.job;
    if(!["face","rect_profile","spot","drill","peck"].includes(method)||!q)continue;
    const tool=project.tools.find(t=>t.id===op.tool);
    const limit=tool?.presets?.find(p=>p.material_id===project.material_id);
    const fields={};
    if(["face","rect_profile"].includes(method)&&q.down>.1)
      fields.down=Math.min(q.down*.7,limit?.down_mm??Infinity);
    if(method==="face"&&q.step>.1)fields.step=Math.min(q.step*.8,limit?.step_mm??Infinity);
    if(q.safe>0&&q.safe<=95)fields.safe=q.safe+2;
    for(const [k,n] of Object.entries(fields)){
      if(!Number.isFinite(n)||n<=0||n===q[k])continue;
      changes.push({id:op.id,field:k,before:q[k],after:n});q[k]=n;
    }
  }
  return changes;
}
async function factoryAutoPlan(state,options={}){
  const call=options.call??engineCall,stats={computed:0,reused:0},tick=options.tick??(()=>{});
  state.plans=[];state.choice=0;
  factoryAutoHolding(state);
  const source=factoryStockSource(state),drawing=factoryAutoDrawing(state);
  const intent=factoryProveIntent(state,drawing);
  source.material_id=state.meta.material||"6061-T6";
  const issues=[...drawing.notes,...state.stockWarnings,...(state.scan.warnings??[])];
  if(!state.meta.material)issues.push("材料待確認，暫用 6061-T6 試算。");
  if(!state.meta.revision||!state.meta.drawing)issues.push("圖號或版次待確認");
  if(!state.meta.datum)issues.push("靠邊與夾持方式待核對");
  for(const r of intent.unknown)issues.push(uiText("圖面待核對")+" · "+r);
  // Unconfirmed ordinary holes are drafts. Never infer a thread, tolerance
  // or drill when a drawing is present but does not uniquely support it.
  const noDrawing=!state.docs.length&&!drawing.rows.length&&!drawing.notes.length&&!state.notes?.length;
  const groups=state.groups.map(g=>{
    if(!factoryIssue(g))return g;
    const h=g.holes[0],suggested=intent.proposals.includes(g.no);
    if(g.rule.kind==="review"&&h.kind==="hole"&&Math.abs(h.top)<1e-5&&(suggested||noDrawing)){
      issues.push(g.no+" · "+uiText(suggested?"待確認直孔":"暫按直孔試算，孔底與用途待確認。"));
      return {...g,rule:{kind:"drill",entry:g.rule.entry}};
    }
    issues.push(g.no+" · "+uiText(factoryIssue(g)));return g;
  });
  const {routes}=factoryRoutes(state.scan,groups,state.blank);
  if(!routes.length)routes.push({key:"complex",setups:[]});
  if(options.improve){
    const target=routes.find(r=>r.key===options.improve.replace(/-(spot|pocket|relief)$/,""))??routes[0];
    routes.push({...target,key:target.key+"-relief",relief:true});
  }
  const plans=[],memo=factoryAutoCache(state,call,stats);
  const hasFeatures=state.scan.setups.some(s=>s.pockets?.length)||state.scan.unresolved?.length||
    groups.some(g=>g.holes[0].kind!=="hole")||state.edgeIntents.length;
  for(const route of routes){
    tick(route.key,plans.length);
    const plan={key:route.key,route,issues:issues.slice(),programs:[],jobs:[],virtual_only:true,blocked:true};
    plans.push(plan);
    try{
      if(!route.setups.length||state.blank.kind==="current"&&hasFeatures)
        route.setups=state.scan.setups.map(({id,model_origin_mm,model_axes})=>route.setups.find(s=>s.id===id)??
          {id,model_origin_mm,model_axes,groups:[]});
      const draft=factoryProgramDraft(source,state.cad,route.setups,{complex:true,grouped:route.grouped,
        sample:state.profitDemo&&!state.library?.manual});
      if(route.relief){
        plan.changesMade=factoryAutoRelief(draft.project);
        if(!plan.changesMade.length)throw Error("未找到風險更低且已重驗的替代方案。");
      }
      if(draft.canGroup&&!route.grouped&&!route.baseline&&!route.relief)routes.push({key:route.key+"-spot",setups:route.setups,grouped:true});
      // A library job can only use that library. For the virtual trial we
      // can size a second flat cutter for the pocket independently of the
      // box cutter, but never invent a long drill, V cutter or ball recipe.
      if(!source.tool_library_name&&!source.tools.length&&state.scan.setups.some(s=>s.pockets?.length)){
        const part=draft.project;
        let slot=1;
        while(slot<=toolCapacity(part)&&occupiedTool(part,slot))slot++;
        if(slot<=toolCapacity(part)){
          const depth=Math.max(...state.scan.setups.flatMap(s=>s.pockets.map(p=>p.depth)));
          const tool=newProjectTool(part,"flat",4,slot);
          Object.assign(tool,{cutter_type:"end_mill",flute_mm:Math.max(8,Math.ceil(depth+1)),
            stickout_mm:Math.max(18,Math.ceil(depth+10))});
          draft.virtual_tools.push(tool.id);part.tools.push(tool);
        }
      }
      const tools=draft.project.tools.map(t=>draft.virtual_tools.includes(t.id)&&["flat","drill"].includes(t.role)?
        {...t,substrate:"carbide",flutes:t.role==="flat"?3:2}:t);
      const trial={...state,source:{...source,tools},groups:groups.map(g=>
        factoryIssue(g)&&g.holes[0].kind==="hole"?{...g,rule:{kind:"manual"}}:g),
        meta:{...state.meta,material:source.material_id}};
      const extra=await factoryComplexPlan(trial,{...route,result:draft},{call:memo,adaptive:!route.baseline,edges:state.edgeIntents});
      if(!route.grouped&&!route.baseline&&!route.relief&&extra.jobs.some(j=>j.method==="adaptive_pocket"))
        routes.push({key:route.key+"-pocket",setups:route.setups,baseline:true});
      plan.jobs=extra.jobs;plan.issues.push(...extra.issues);plan.notes=extra.notes;
      const stockFrame=draft.project.setups[0];
      const input=factoryAutoJoin(draft,extra,state.guard),project=plan.project=input.project;
      if(!project.milling_stock&&project.setups[0]!==stockFrame){
        // An empty leading setup may have been removed. Its local box must
        // move with the material, never with the new work coordinate system.
        const from={...project,setups:[stockFrame],operations:[]};
        factoryProgramBlank(from,project);
      }
      route.setups=project.setups.map(s=>route.setups.find(t=>t.id===s.id)??{...s,groups:[]});
      checkWorkpieceFile(project);
      const reason=millPostProblem(project,project.project_post);if(reason)throw Error(reason);
      const result=factoryAutoCheck(await call("factory-compose",{...input,diagnostics:true}),project);
      route.result={...input,...result};plan.programs=result.programs;
      plan.seconds=plan.programs.every(p=>Number.isFinite(p.estimated_cycle_s))?
        plan.programs.reduce((n,p)=>n+p.estimated_cycle_s,0):null;
      plan.quality=await factoryQuality(state,plan,{call,exact:!!options.exact});
      plan.blocked=plan.quality.status==="blocked";
    }catch(e){
      if(e.name==="AbortError")throw e;
      route.error=e.message;plan.issues.push(e.message);plan.diagnostic=e.diagnostic;
      delete route.result;plan.programs=[];
      plan.quality={status:"blocked",issues:plan.issues,checked:0,total:0};
    }
  }
  state.plans=plans.map(p=>p.route);
  const priced=plans.filter(p=>p.programs.length&&p.programs.length<=2);
  if(priced.length)try{
    const selection={...state,groups,plans:priced.map(p=>p.route),choice:0};
    const rank=await call("factory-order",{order:state.order,...factoryStrategyInput(selection)});
    priced.forEach((p,i)=>{
      const row=rank.strategies?.rows?.[i];if(!row)return;
      p.cost=row.cost;p.eligible=row.eligible;p.changes=row.changes;p.flips=row.flips;
      if(Number.isFinite(row.cycle_s))p.seconds=row.cycle_s;
    });
  }catch(e){if(e.name==="AbortError")throw e;for(const p of priced)p.issues.push(e.message);}
  const comparison=factoryAutoCompare(plans);
  state.choice=comparison.index;
  return {plans,comparison,stats,drawing,intent};
}
