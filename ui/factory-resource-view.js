// Resource waits can overlap. Report each cause and its longest wait,
// never a sum of waiting times under unrelated constraints.
function factoryResourceBoard({model,result,focus,manageResources,candidate},ui){
  const {card,table,cells,add,button,raw,number,stamp}=ui;
  const kindName=factoryResourceName;
  const plan=result.plan;
  const box=card("資源預警與瓶頸");
  box.classList.add("fr-overview");
  button(box.querySelector("h3"),"調整供應","adjust-supply",manageResources);
  const rows=plan.flatMap(r=>(r.waits??[]).map(w=>({...w,job:r.displaced||r.id})));
  const demands=new Map(model.jobs.map(j=>[j.id,j.needs??[]]));
  if(candidate)demands.set(candidate.id,candidate.needs??[]);
  const tiles=add(box,"div",undefined,"fr-tiles"),notes=add(box,"div",undefined,"fr-notes");
  const detail=add(box,"div",undefined,"fr-detail");
  detail.hidden=true;
  function amount(n){
    return uiText("缺 {n} {unit}",{n:number(n.missing),unit:factoryResourceFormUI.unit(n.kind)});
  }
  function display(kind){
    const selected=tiles.querySelector("[aria-pressed=true]");
    if(selected)selected.setAttribute("aria-pressed","false");
    if(selected?.dataset.kind===kind){detail.hidden=true;return;}
    tiles.querySelector('[data-kind="'+kind+'"]').setAttribute("aria-pressed","true");
    detail.replaceChildren();detail.hidden=false;
    const body=table(detail,["工單","資源代號","需求量","占用工單","缺口或等待","可用時間"]);
    for(const [job,needs] of demands){
      const row=plan.find(r=>r.id===job);
      for(const n of needs.filter(n=>n.kind===kind)){
        const wait=rows.find(r=>r.kind===kind&&r.id===n.id&&r.job===job);
        const booking=row?.bookings?.find(b=>b.kind===kind&&b.id===n.id);
        const status=wait?.missing?amount(wait):wait?uiText("{n} 分",{n:Math.ceil(wait.minutes)}):booking?uiText("已預留"):"—";
        const qty=n.qty||model.queue.find(j=>j.id===job)?.qty||candidate?.qty;
        const tr=cells(body,[job,n.id,number(qty),wait?.blocker||"—",status,stamp(wait?wait.until:booking?.start)]);
        if(wait)tr.children[4].dataset.tone=wait.missing?"red":"amber";
        tr.dataset.resourceJob=job;
      }
    }
    if(!body.children.length)add(detail,"p","目前沒有這類需求。");
  }
  for(const kind of ["material","tool","fixture","operator","heat","inspect"]){
    const list=rows.filter(w=>w.kind===kind).sort((a,b)=>b.missing-a.missing||b.minutes-a.minutes);
    const first=list[0],used=plan.some(r=>r.bookings?.some(b=>b.kind===kind));
    const b=button(tiles,undefined,"resource-detail",()=>display(kind),"fr-tile");
    b.dataset.kind=kind;b.setAttribute("aria-pressed","false");
    b.dataset.level=first?.missing?"short":first?"wait":used?"ok":"idle";
    add(b,"small",kindName(kind));
    add(b,"strong",first?.missing?amount(first):first?uiText("最久 {n} 分",{n:number(Math.ceil(first.minutes))}):
      used?"已預留":"無預約");
    const extra=first?first.id+" · "+first.job:uiText("查看需求");
    raw(b,"small",extra).title=extra;
  }
  for(const row of plan){
    const shortages=row.waits?.filter(w=>w.missing>0)??[];
    if(!shortages.length&&!row.fillsGap)continue;
    const line=add(notes,"div",undefined,"fr-line");
    const find=button(line,undefined,"resource-locate",()=>focus(row.displaced||row.id));
    uiVerbatim(find).textContent=row.displaced||row.id;
    if(shortages.length){
      const text=shortages.map(w=>kindName(w.kind)+" "+w.id+" "+amount(w)).join("　");
      raw(line,"span",text).dataset.tone="red";
      line.dataset.shortage=row.displaced||row.id;
    }
    if(row.fillsGap){
      const text=uiText("自動填補 {before} 的空檔 · {machine} {start} – {end}",{
        before:row.fillsGap,machine:row.machine,start:stamp(row.start),end:stamp(row.end)});
      raw(line,"span",text).dataset.tone="green";
      line.dataset.gap=row.id;
    }
  }
  if(model.retired)add(box,"p",uiText("已扣除 {n} 筆結案工單的計畫用料，下次儲存時一併更新。",{n:model.retired}));
  const empty=[...demands].filter(([,needs])=>!needs.length);
  if(empty.length)add(box,"p",uiText("有 {n} 筆未列資源需求，僅按機台試排。",{n:empty.length})).dataset.tone="amber";
  return ()=>{
    const schedule=card("加工與後段工序");
    const tb=table(schedule,["工單","加工完成","外包熱處理","檢驗","可交貨","主要等待"]);
    const range=s=>s.id+" · "+stamp(s.start)+" – "+(stamp(s.start).split(" ")[0]===stamp(s.end).split(" ")[0]?
      stamp(s.end).split(" ").at(-1):stamp(s.end));
    for(const r of plan){
      const stages=kind=>(r.stages??[]).filter(s=>s.kind===kind).map(range).join(" / ")||"—";
      const top=(r.waits??[]).slice().sort((a,b)=>b.missing-a.missing||b.minutes-a.minutes)[0];
      const reason=top?kindName(top.kind)+" · "+(top.missing?amount(top):uiText("{n} 分",{n:Math.ceil(top.minutes)})):"—";
      const tr=cells(tb,[r.id,stamp(r.end),stages("heat"),stages("inspect"),stamp(r.delivery),reason]);
      tr.dataset.stages=r.id;
      if(r.late||r.reason)tr.children[4].dataset.tone="red";
      if(r.reason)tr.children[4].textContent=factoryScheduleProblem(r.reason);
    }
    add(schedule,"p","點上方資源查看占用與缺口。等待可能重疊，熱處理按連續時間、檢驗按班表，最後加一次交貨緩衝。");
  };
}
