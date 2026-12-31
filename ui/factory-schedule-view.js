function factoryScheduleNode(parent,tag,text,cls){
  const n=el(tag,text,cls);parent.append(n);return n;
}
function factoryScheduleButton(parent,title,key,fn,cls){
  const b=factoryScheduleNode(parent,"button",title,cls);
  b.type="button";b.dataset.schedule=key;b.onclick=fn;return b;
}
function factoryScheduleLocal(t){
  if(!Number.isFinite(t)||!t)return "";
  const d=new Date(t),pad=n=>String(n).padStart(2,"0");
  return d.getFullYear()+"-"+pad(d.getMonth()+1)+"-"+pad(d.getDate())+"T"+pad(d.getHours())+":"+pad(d.getMinutes());
}
function factoryScheduleProblem(key){
  const names={resource:"資源不足",displaced:"原工單將無法排入",alarm:"未解除的警報或長停",offline:"離線",stale:"採集停止或資料過期",syncing:"回補中",busy:"運轉中，無法辨識剩餘工時",
    hold:"等待復機",gap:"資料覆蓋率不足",unlinked:"機台未對應",ambiguous:"機台代號不唯一",missing:"派工缺少工時",
    conflict:"批號、版本或機台不符",overrun:"已超出預估工時",capacity:"超出排程範圍",invalid:"工單資料無效",unavailable:"沒有可用機台"};
  return uiText(names[key]||"待核對");
}
function factoryScheduleView(host,state){
  const {model,result,now,candidate,settings,edit,day,go,focus,onlyIssues,filter}=state;
  const {options,plan,impact}=result,add=factoryScheduleNode,button=factoryScheduleButton;
  const raw=(p,t,v,cls)=>uiVerbatim(add(p,t,v,cls));
  const pad=n=>String(n).padStart(2,"0");
  const number=v=>Number.isFinite(v)?v.toLocaleString("en-US",{maximumFractionDigits:2}):"—";
  const money=v=>Number.isFinite(v)?number(v):uiText("待核對");
  const stamp=t=>{
    if(!t)return "—";
    const s=factoryScheduleLocal(Math.ceil(t/60000)*60000);
    return (new Date(t).getFullYear()===new Date(now).getFullYear()?s.slice(5):s).replace("T"," ").replaceAll("-","/");
  };
  const byId=new Map(model.queue.map(j=>[j.id,j]));
  if(candidate)byId.set(candidate.id,candidate);
  const machines=new Map(model.machines.map(m=>[m.id,m]));
  const alert=r=>r.reason?"hold":r.late>0?"late":r.late==null?"unset":byId.get(r.id).due-r.delivery<=3600000?"risk":"ok";
  const issues=plan.filter(r=>r.waits?.length||["late","risk","hold"].includes(alert(r)));
  const late=plan.filter(r=>r.late>0);
  const winner=options[0],best=winner&&!winner.reason?winner:null;
  const old=host.querySelector("[data-order]")?.closest(".fs-scroll")?.scrollTop||0;
  host.replaceChildren();
  const summary=add(host,"div",undefined,"fs-summary");
  function metric(key,name,value,hint,mode=""){
    const n=add(summary,"div",undefined,"fs-metric");
    n.dataset.tone=mode;add(n,"small",name);raw(n,"b",value).dataset.result=key;add(n,"small",hint);
  }
  if(candidate){
    metric("machine","建議機台",best?.machine??uiText("暫不接單"),best?
      uiText("預計開工 {date}",{date:stamp(best.start)}):uiText("請核對可用機台"),best?"green":"red");
    metric("delivery","預計可交貨",stamp(best?.delivery),!best?uiText("目前沒有可行的排程。"):best.late==null?uiText("尚未指定交期"):
      best.late?uiText("預計逾期 {n} 分",{n:number(Math.ceil(best.late))}):uiText("可如期交貨"),best?.late?"red":"");
    metric("delta","全廠淨增利潤",money(best?.delta),uiText("新單利潤 {n}",{n:money(best?.profit)}),best?.delta==null?"":best.delta<0?"red":"green");
    metric("loss","舊單新增違約金",money(best?.loss),uiText("延後 {n} 筆 · 新逾期 {m} 筆",{n:best?.affected??"—",m:best?.newLate??"—"}),best?.newLate?"red":"");
  }else{
    const active=plan.filter(r=>!r.reason);
    metric("scheduled","已排工單",active.length+" / "+model.queue.length,uiText("加工中 {n} 筆",{n:model.inProgress.size}));
    metric("available","可排機台",model.machines.filter(m=>!m.blocked).length+" / "+model.machines.length,uiText("機台台數"));
    metric("finish","最後可交貨",stamp(active.length?Math.max(...active.map(r=>r.delivery)):0),uiText("含交貨緩衝"));
    const margin=active.length&&active.every(r=>r.profit!=null&&!model.inProgress.has(r.id))?
      active.reduce((sum,r)=>sum+r.profit,0):null;
    metric("profit","已排工單利潤",money(margin),uiText("已扣預估違約金"),margin<0?"red":"green");
  }
  const warnings=add(host,"div",undefined,"fs-strip");
  const urgent=add(warnings,"strong",uiText("預計逾期 {n} 筆",{n:late.length}));
  urgent.dataset.tone=late.length?"red":"green";
  add(warnings,"span",uiText("交期餘裕 ≤ 60 分 · {n} 筆",{n:plan.filter(r=>alert(r)==="risk").length}));
  const waiting=model.queue.length+(candidate?1:0)-plan.filter(r=>!r.reason).length;
  add(warnings,"span",uiText("未排入 {n} 筆 · 缺交期 {m} 筆",{n:waiting,m:plan.filter(r=>alert(r)==="unset").length}));
  if(model.issues.length){
    const notes=add(host,"div",undefined,"fs-warning");
    for(const o of model.issues){
      const line=add(notes,"div",undefined,"fs-row");
      raw(line,"span",o.id+" · "+factoryScheduleProblem(o.why));
      if(model.conflicts.has(o.id)&&!model.inProgress.has(o.id)){
        const reset=button(line,"移除本機排程紀錄","discard",()=>{
          if(reset.dataset.confirm)state.discard(o.id);
          else{reset.dataset.confirm="yes";reset.textContent=uiText("再次按下確認移出");}
        });
      }
    }
  }
  const card=name=>{const box=add(host,"section",undefined,"fs-card");add(box,"h3",name);return box;};
  function table(container,head){
    const wrap=add(container,"div",undefined,"fs-scroll");
    const t=add(wrap,"table"),tr=add(add(t,"thead"),"tr");
    for(const h of head)add(tr,"th",h);
    return add(t,"tbody");
  }
  function cells(t,values){
    const row=add(t,"tr");
    for(const v of values)raw(row,"td",v);
    return row;
  }
  if(!model.machines.length&&!plan.length){
    const box=card("從現有資料開始");
    add(box,"p","已登錄的派工會自動帶入。請先加入機台與費率，或開啟排程範例試算插單。");
    return;
  }
  const stages=model.resources&&plan.length?factoryResourceBoard(state,{card,table,cells,add,button,raw,number,stamp}):null;
  const alt=result.alternative;
  if(alt){
    const box=card("交期改善建議");
    button(box.querySelector("h3"),"套用建議順序","reorder",state.reorder,"fs-primary");
    add(box,"p",uiText("保留機台、在製與急單。逾期 {before} → {after} 筆，預計省下 {fee} 元違約金，總逾期時間變化 {minutes} 分。",{
      before:alt.lateBefore,after:alt.lateAfter,fee:money(alt.feeSaved),
      minutes:(alt.minutesSaved<0?"+":"")+number(-alt.minutesSaved)}));
    const tb=table(box,["工單","機台","原可交貨","建議可交貨","約定交期","違約金變化"]);
    for(const {id,before,after} of alt.changes){
      const tr=cells(tb,[id,after.machine,stamp(before.delivery),stamp(after.delivery),stamp(byId.get(id).due),money(after.fee-before.fee)]);
      tr.dataset.change=id;
      if(after.late)tr.children[3].dataset.tone="red";
    }
  }
  const timeline=card("機台日程");
  const title=timeline.querySelector("h3"),date=add(title,"span",undefined,"fs-row");
  const origin=new Date(day||plan.find(r=>r.start)?.start||now);
  const move=n=>{const t=new Date(origin);go(t.setDate(t.getDate()+n));};
  button(date,"‹","prev",()=>move(-1)).setAttribute("aria-label",uiText("前一天"));
  const calendar=add(date,"input");calendar.type="date";calendar.value=factoryScheduleLocal(+origin).slice(0,10);
  calendar.onchange=()=>{if(calendar.value)go(new Date(calendar.value+"T12:00").getTime());};
  button(date,"›","next",()=>move(1)).setAttribute("aria-label",uiText("後一天"));
  const windows=[settings,...settings.shifts??[]],endDay=windows.at(-1).end;
  const first=new Date(origin).setHours(0,settings.start,0,0),last=new Date(origin).setHours(0,endDay,0,0);
  const open=(origin.getDay()+6)%7<settings.week;
  const tracks=add(timeline,"div",undefined,"fs-tracks");
  const axis=add(tracks,"div",undefined,"fs-axis");
  for(let i=0;i<=6;i++){
    const minute=Math.round(settings.start+(endDay-settings.start)*i/6);
    const tick=add(axis,"span",pad(Math.floor(minute/60))+":"+pad(minute%60));
    tick.style.left=(100*i/6)+"%";
  }
  for(const m of model.machines){
    const line=add(tracks,"div",undefined,"fs-machine");
    const name=raw(line,"strong",m.name);name.title=m.id;
    const lane=add(line,"div",undefined,"fs-lane");
    if(!open||m.blocked)add(lane,"small",open?factoryScheduleProblem(m.blocked):"非工作日");
    else for(const r of plan)for(const w of windows){
      if(r.machine!==m.id||!r.start||r.start>=last||r.end<=first)continue;
      const a=Math.max(new Date(origin).setHours(0,w.start,0,0),r.start),b=Math.min(new Date(origin).setHours(0,w.end,0,0),r.end);
      if(a>=b)continue;
      const bar=button(lane,undefined,"locate",()=>focus(r.id),"fs-bar");
      uiVerbatim(bar).textContent=r.id;bar.dataset.job=r.id;
      bar.title=r.id+" · "+stamp(r.start)+" – "+stamp(r.end);
      bar.style.left=((a-first)/(last-first)*100)+"%";
      bar.style.width=((b-a)/(last-first)*100)+"%";
      bar.dataset.state=r.id===candidate?.id?"new":r.late?"late":model.inProgress.has(r.id)?"wip":"booked";
    }
    const factor=add(line,"small",m.unmeasured?uiText("暫估"):m.origin==="fleet"?number(m.efficiency*100)+"%":uiText("規劃值"));
    factor.title=uiText("稼動率 · 機時費 {n}／時",{n:money(m.rate)});
  }
  const legend=add(timeline,"div",undefined,"fs-legend");
  for(const [k,v] of [["booked","原工單"],["new","試排新單"],["late","預計延誤"],["wip","在製"]])add(legend,"span",v).dataset.state=k;
  if(candidate){
    const box=card("接單方案比較");
    const normal=result.regular;
    if(normal&&!normal.reason&&best){
      const change=best.delta==null||normal.delta==null?null:best.delta-normal.delta;
      const comparison=add(box,"p",uiText("一般排尾可於 {time} 交貨，淨增 {normal} 元。改插單的利潤差額 {delta} 元。",{
        time:stamp(normal.delivery),normal:money(normal.delta),delta:(change>0?"+":"")+money(change)}));
      comparison.dataset.result="compare";
      comparison.dataset.tone=change<0?"red":"";
    }
    const tb=table(box,["機台","占機 min","預計完工","可交貨","舊單違約金增量","淨增利潤","判斷"]);
    for(const r of options){
      const m=machines.get(r.machine),f=candidate.factors?.[r.machine];
      const message=r.reason?factoryScheduleProblem(m?.blocked||r.reason):r.late?uiText("預計逾期 {n} 分",{n:Math.ceil(r.late)}):
        r.late==null?uiText("缺交期"):uiText("可如期交貨");
      const tr=cells(tb,[r.machine,number(r.minutes),stamp(r.end),stamp(r.delivery),money(r.loss),money(r.delta),message]);
      tr.dataset.option=r.machine;
      if(r===best)tr.dataset.best="true";
      if(r.reason||r.late)tr.lastChild.dataset.tone="red";
      if(f?.count)add(tr.firstChild,"small",uiText("實績 {n} 批",{n:f.count}));
    }
    if(impact.length){
      const effects=card("受影響的原工單");
      const rows=table(effects,["工單","原可交貨","插單後可交貨","延後 min","預計逾期","新增違約金"]);
      for(const x of impact){
        const tr=cells(rows,[x.id,stamp(x.before.delivery),stamp(x.after.delivery),number(Math.ceil(x.delay)),
          x.after.late==null?"—":uiText("{n} 分",{n:Math.ceil(x.after.late)}),money(x.loss)]);
        tr.dataset.impact=x.id;
        if(x.after.late)tr.children[4].dataset.tone="red";
      }
    }else if(best)add(box,"p","其他已排工單的交期不變。");
    if(best?.delta<0)add(box,"p","預計降低全廠利潤，請先調整接單條件。","fs-warning");
  }
  stages?.();
  const board=card("工單與交期"),header=board.querySelector("h3");
  button(header,onlyIssues?"顯示全部":"只看預警","issues",filter);
  const rows=table(board,["工單／批號","機台","預計開工","可交貨","約定交期","狀態","操作"]);
  for(const r of onlyIssues?issues:plan){
    const job=byId.get(r.id),inWork=model.inProgress.has(r.id);
    const label=r.reason?factoryScheduleProblem(machines.get(job.assigned)?.blocked||r.reason):
      r.late?uiText("預計逾期 {n} 分",{n:Math.ceil(r.late)}):r.late==null?uiText("缺交期"):
      alert(r)==="risk"?uiText("餘裕偏低"):uiText("如期");
    const tr=cells(rows,[job.label||r.id,r.machine||job.assigned||"—",stamp(r.start),stamp(r.delivery),stamp(job.due),label]);
    tr.dataset.order=r.id;
    if(job.label&&job.label!==job.id)raw(tr.firstChild,"small",r.id);
    const tag=add(tr,"td");
    if(inWork)add(tag,"span","在製");
    else if(r.id===candidate?.id)add(tag,"span","試排");
    else button(tag,"編輯","edit",()=>edit(job));
    if(r.late||r.reason)tr.children[5].dataset.tone="red";
    else if(alert(r)==="risk")tr.children[5].dataset.tone="amber";
  }
  if(!rows.children.length)add(board,"p",onlyIssues?"目前沒有交期預警。":"尚無待排工單。");
  rows.parentElement.parentElement.scrollTop=old;
  const details=add(host,"details",undefined,"fs-card");
  add(details,"summary","工時、成本與停機依據");
  const basis=table(details,["機台","來源","費率／時","運轉 min","停機 min","資料覆蓋率","採用稼動率"]);
  for(const m of model.machines)cells(basis,[m.id,uiText(({fleet:"全廠看板",dispatch:"派工",profile:"設備庫",manual:"手動設定"})[m.origin]),
    money(m.rate),m.live?number(m.live.active_ms/60000):"—",m.live?number(m.live.stop_ms/60000):"—",
    m.coverage==null?"—":number(m.coverage*100)+"%",number(m.efficiency*100)+"%"]);
  add(details,"p","未接機或有效資料不足 30 分鐘時先以名目工時估算。實績占機時間和稼動率調整取較長者，避免重算停機。");
  add(details,"p","淨增利潤＝新單收入－批次成本－新單違約金－舊單新增違約金。未設違約金時以零計，缺費率、成本或收入時不估利潤。");
}
