// The engine returns coordinates in the active setup frame. Keep render data
// separate from the machining request and never accept saved UI verdicts.
function factoryGuardName(id){
  const names={"vise-base":"虎鉗底座","vise-cover":"虎鉗後護罩","jaw-low":"鉗口 −Y","jaw-high":"鉗口 +Y",
    "parallel-low":"墊塊 −Y","parallel-high":"墊塊 +Y",stock:"毛坯",holder:"刀柄",shank:"刀桿",cutter:"刀刃"};
  return Object.hasOwn(names,id)?uiText(names[id]):String(id??"—");
}
function factoryGuardLabel(status){
  return uiText(({collision:"干涉或保留間隙不足",near:"近接待覆核",clear:"已檢範圍未見干涉"})[status]??"檢查不完整");
}
function factoryGuardGap(event){
  const mm=event?.clearance_mm;
  if(!Number.isFinite(mm))return "—";
  return (mm>0&&mm<.001?"< 0.001":mm.toFixed(3))+" mm";
}
function factoryGuardDetail(event){
  const xyz=event?.tip_mm?.map(v=>+v.toFixed(3)).join(", ");
  return [event?.side,event?.op,event?.tool,event?.nc_line?"NC "+event.nc_line:uiText("規劃軌跡"),xyz&&"XYZ ("+xyz+")"].filter(Boolean).join(" · ");
}
function factoryGuardPair(event){
  return factoryGuardName(event?.component)+" ↔ "+factoryGuardName(event?.body);
}
function factoryGuardAdvice(event){
  if(!event)return "請檢查刀具與治具設定後重算。";
  if(event.component==="holder"||event.component==="shank")
    return "核對實際伸出量、刀桿與刀柄外形，重新選刀或調整裝夾。";
  if(event.body?.startsWith("parallel-"))return "確認墊塊位置及孔底穿出空間，改選合適的墊塊後重算。";
  if(event.body==="vise-base")return "核對毛坯厚度、墊高及穿出深度。";
  if(event.body==="vise-cover")return "請核對後護罩、增壓機構與退刀路徑。";
  if(event.body?.startsWith("jaw-"))return "核對夾持高度、鉗口尺寸與外形加工深度。";
  if(event.body==="stock")return "核對毛坯位置、刀具伸出量及退刀路徑。";
  return "核對壓板與機件的位置，調整裝夾後重新回讀。";
}
function factoryGuardRoute(route){
  if(!route?.result)return route?.diagnostic?.guard?.status??"unknown";
  const reports=route.result.programs.map(p=>p.guard);
  if(reports.some(r=>r?.status==="collision"))return "collision";
  if(route.result.programs.some(p=>p.machine_near))return "near";
  if(reports.some(r=>r?.status==="near"))return "near";
  if(route.result.strategy?.issues?.length||route.result.programs.some(p=>
    !p.verified||p.guard?.shank_assumed!==false||p.scope?.not_checked?.length!==0))return "unknown";
  return reports.length&&reports.every(r=>r?.status==="clear")?"clear":"unknown";
}
function factoryGuardEvent(guard,event){
  if(!event)return null;
  const severity=event.status??guard.status;
  return {...event,severity};
}
function factoryGuardFocus(route,side){
  const program=route?.result?.programs.find(p=>p.id===side);
  const guard=program?.guard??route?.diagnostic?.guard;
  if(!guard||guard.closest?.side&&guard.closest.side!==side)return null;
  return {guard,event:factoryGuardEvent(guard,guard.first??guard.closest),tools:route.result?.project.tools??route.diagnostic?.tools};
}
// This compact list is independent of the geometry budget of the 3D pane.
// A missing model or event must leave an explicit warning, not a green badge.
function factoryGuardCard(parent,guard,tools,helpers){
  const {add,row,line,button,locate}=helpers;
  const status=guard?.status??"unknown";
  const box=add(parent,"div",undefined,"fac-guard");
  box.dataset.guard=status;
  const header=row(box);
  add(header,"strong",factoryGuardLabel(status));
  const event=guard?.first??guard?.closest;
  if(event)add(header,"b",factoryGuardGap(event));
  if(!guard){
    line(box,"缺少防撞報告，請重新計算。");
    return;
  }
  if(guard.segments!=null)line(box,uiText("檢查 {n} 段軌跡 · 近接門檻 {mm} mm",{n:guard.segments,mm:guard.warning_mm}));
  const jump=(target,e,label)=>{
    const b=button(target,label,()=>locate({guard,event:factoryGuardEvent(guard,e),tools}),"fac-locate");
    b.dataset.locate=e.op??"event";
  };
  if(event){
    const r=row(box);
    add(r,"b",factoryGuardPair(event));
    if(event.tip_mm)jump(r,event,"定位到 3D");
    line(box,factoryGuardDetail(event));
    if(event.reason==="rapid_into_stock")line(box,"快移段切入剩料，XYZ 為該段終點。");
    if(status!=="clear")line(box,factoryGuardAdvice(event));
  }
  if(guard.shank_assumed)line(box,"刀桿暫用刃徑，請核對實刀。");
  if(helpers.scope?.operations?.some(o=>o.envelope_source==="factory_stock_box"))
    line(box,"非切削刀段依毛坯外框掃掠檢查。");
  const gaps=helpers.scope?.not_checked;
  if(gaps?.length)line(box,uiText("未檢查 · {items}",{items:gaps.map(k=>uiText(inspectionGaps[k]??k)).join("、")}));
  if(guard.events?.length>1){
    const details=add(box,"details");
    add(details,"summary","查看各工序最小間隙");
    for(const event of guard.events){
      const r=row(details,"fac-position");
      add(r,"span",factoryGuardDetail(event));
      add(r,"span",factoryGuardPair(event));
      if(event.tip_mm)jump(r,event,factoryGuardGap(event));
    }
  }
  return box;
}
