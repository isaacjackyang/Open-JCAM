// A single watcher survives workpiece toolbar redraws. Only confirmed
// orders are counted. No external requests are made by the scheduler.
let factoryScheduleTimer=0,factoryScheduleScan=0;
function factoryScheduleWatch(immediate=false){
  clearTimeout(factoryScheduleTimer);
  const scan=++factoryScheduleScan;
  factoryScheduleTimer=setTimeout(async()=>{
    const btn=document.querySelector("[data-factory=schedule]");
    if(!btn)return;
    try{
      if(document.hidden||document.querySelector(".fs-dialog[open]"))return;
      const [data,monitor]=await Promise.all([factoryScheduleIO(),factoryMonitorIO()]);
      let count=0;
      if(data.jobs.length||monitor.plans.length){
        const src=await factoryScheduleRead({data,monitor}),model=factoryResourceModel(src);
        const plan=factoryScheduleRun({now:src.now,settings:data.settings,machines:model.machines,jobs:model.jobs,resources:model.resources}).base;
        const ids=new Set(model.issues.map(o=>o.id)),jobs=new Map(model.jobs.map(j=>[j.id,j]));
        for(const row of plan)if(row.reason||row.waits?.length||row.late!=null&&jobs.get(row.id).due-row.delivery<=3600000)ids.add(row.id);
        count=ids.size;
      }
      if(scan!==factoryScheduleScan)return;
      if(count)btn.dataset.alertCount=count;else delete btn.dataset.alertCount;
      btn.title=count?uiText("交期或排程待處理 {n} 筆",{n:count}):uiText("生產排程");
    }catch{
      if(scan===factoryScheduleScan){btn.dataset.alertCount="!";btn.title=uiText("排程讀寫失敗，請檢查資料格式與容量。");}
    }finally{if(scan===factoryScheduleScan)factoryScheduleTimer=setTimeout(()=>factoryScheduleWatch(true),60000);}
  },immediate?20:1100);
}
// Scheduling is a separate revisioned ledger. Reading the dashboard, editing
// a trial and switching to the sample never write to MES, CNC, or the ledger.
async function factoryScheduleRead(saved={}){
  async function fleet(){
    const key=document.querySelector('meta[name="axiscam-step"]')?.content;
    if(!key)return null;
    const r=await fetch("/factory-fleet",{headers:{"X-AxisCAM-Key":key},cache:"no-store",redirect:"error",
      signal:AbortSignal.timeout(12000)});
    if(!r.ok)throw Error("無法讀取背景採集狀態。");
    return r.json();
  }
  const [data,monitor,history,equipment,feed]=await Promise.all([
    saved.data??factoryScheduleIO(),saved.monitor??factoryMonitorIO(),factoryHistoryIO(),factoryLibraryIO(),fleet()]);
  return {data,monitor,history,equipment,fleet:feed,now:Math.ceil(Date.now()/60000)*60000};
}
function factoryScheduleDialog(quote=null){
  const add=factoryScheduleNode,button=factoryScheduleButton,local=factoryScheduleLocal;
  const d=el("dialog",undefined,"fs-dialog");
  const head=add(d,"div",undefined,"fs-head");
  add(head,"h2","生產排程");
  const badge=add(head,"span",undefined,"fs-badge"),clock=add(head,"small");
  const demoButton=button(head,"排程範例","demo",()=>load(true));
  const resourceDemo=button(head,"資源範例","resource-demo",()=>load("resources"));
  const live=button(head,"返回現場","live",()=>load(false));
  const reload=button(head,"重新讀取","refresh",()=>load(false));
  const configButton=button(head,"班別與費率","settings",()=>{resources.hidden=true;settings.hidden=!settings.hidden;});
  button(head,"全廠資源","resources",manageResources);
  button(head,"工廠營運","business",async()=>{
    await factoryBusinessDialog(demo?src:null);
    if(!demo&&d.open&&!draft)await load(false);
  });
  const close=button(head,"關閉","close",()=>d.close());
  const main=add(d,"div",undefined,"fs-main");
  const message=add(main,"output",undefined,"fs-notice");message.setAttribute("role","status");
  const settings=add(main,"section",undefined,"fs-settings");settings.hidden=true;
  const resources=add(main,"section",undefined,"fs-resources");resources.hidden=true;
  const area=add(main,"div",undefined,"fs-area");
  const side=add(area,"aside",undefined,"fs-side");
  const board=add(area,"div",undefined,"fs-board");
  const foot=add(d,"div",undefined,"fs-foot");
  add(foot,"span","金額為新臺幣 · 交貨含緩衝 · 時間依本機時區");
  add(foot,"span","產能試算，須核對刀具與夾治具。排程不會控制機台或放行。");
  let src,model,result,draft,editing,day,onlyIssues=false,demo=false,serial=0,writing=false,
    stale=false,reading=false,timer,drawTimer,commit,validation,remove,hold,activeQuote=quote;
  function tell(t="",bad=false){
    message.hidden=!t;message.textContent=uiText(t);message.classList.toggle("fs-warning",bad);
  }
  const field=(to,key,label,value,type="number")=>{
    const w=add(to,"label",undefined,"fs-field");add(w,"span",label);
    const n=add(w,"input");n.dataset.input=key;n.type=type;n.autocomplete="off";
    if(type==="number"){n.min="0";n.step="any";}
    if(type==="text")n.maxLength=180;
    n.value=value??"";return n;
  };
  const num=n=>n.value===""&&!n.validity.badInput?null:n.valueAsNumber;
  const date=n=>n.value?new Date(n.value).getTime():null;
  const timeOf=v=>String(Math.floor(v/60)).padStart(2,"0")+":"+String(v%60).padStart(2,"0");
  function manageResources(){
    if(!model)return;
    if(!resources.hidden){resources.hidden=true;return;}
    settings.hidden=true;resources.hidden=false;main.scrollTop=0;
    const list=model.queue.filter(j=>j.id!==editing);
    if(draft)list.push(draft);
    const jobs=list.map(j=>({...j,needs:model.demand(j)}));
    const balance=JSON.stringify(model.ledger.resources);
    factoryResourceSettings(resources,{data:model.ledger,jobs,
      cancel:()=>{resources.hidden=true;},
      save:inputs=>save(async()=>{
        await recheck();
        if(balance!==JSON.stringify(model.ledger.resources))throw Error("現場或交期估算已更新，請核對後再確認。");
        return {...model.ledger,...inputs};
      },true)});
  }
  function setup(){
    settings.replaceChildren();
    const s=src.data.settings;
    const left=add(settings,"div"),right=add(settings,"div");
    add(left,"h3","規劃機台與機時費");
    const line=add(left,"div",undefined,"fs-fields");
    const id=field(line,"machine","機台代號",null,"text");
    const rate=field(line,"rate","每小時費率",null);
    const list=add(left,"div",undefined,"fs-tags");
    for(const m of model.machines){
      const b=button(list,undefined,"pick-rate",()=>{id.value=m.id;rate.value=m.rate??"";});
      uiVerbatim(b).textContent=m.id+" · "+(m.rate??"—");
    }
    add(left,"small","點機台可調整費率。已串接看板時，請使用相同代號。");
    add(right,"h3","全廠工作日曆");
    const grid=add(right,"div",undefined,"fs-fields fs-calendar");
    const start=field(grid,"start","上班",timeOf(s.start),"time");
    const end=field(grid,"end","下班",timeOf(s.end%1440),"time");
    const week=field(grid,"week","週一起工作天數",s.week);week.min="5";week.max="7";week.step="1";
    const buffer=field(grid,"buffer","交貨緩衝 min",s.buffer);buffer.step="1";
    const penalty=field(grid,"default-penalty","新單違約金／日",s.penalty);
    const extra=add(right,"details");
    extra.open=!!s.shifts;
    add(extra,"summary","增加班別或午休");
    const times=add(extra,"div",undefined,"fs-fields");
    const shifts=[0,1].map((i)=>{
      const w=s.shifts?.[i];
      return [field(times,"start-"+i,i?"第三班上班":"第二班上班",w?timeOf(w.start):"","time"),
        field(times,"end-"+i,i?"第三班下班":"第二班下班",w?timeOf(w.end%1440):"","time")];
    });
    add(extra,"small","各班依序填寫。午休就分成早、午兩段，午夜下班填 00:00。");
    button(grid,"儲存設定","save-settings",()=>save(async()=>{
      const copy=structuredClone(model.ledger);
      const toMin=n=>n.valueAsNumber/60000;
      copy.settings={start:toMin(start),end:end.value==="00:00"?1440:toMin(end),week:num(week),
        buffer:num(buffer),penalty:num(penalty)};
      const later=shifts.filter(([a,b])=>a.value||b.value).map(([a,b])=>({start:toMin(a),end:b.value==="00:00"?1440:toMin(b)}));
      if(later.length)copy.settings.shifts=later;
      if(id.value.trim()||rate.value){
        const m={id:id.value.trim(),rate:num(rate)};
        if(!m.id||m.rate==null)throw Error("請填寫機台代號和每小時費率。");
        const existing=copy.machines.find(r=>r.id===m.id);
        if(existing)existing.rate=m.rate;else copy.machines.push(m);
      }
      factoryScheduleCheck(copy);
      return copy;
    },true),"fs-primary");
  }
  function fresh(){
    const {data}=src,penalty=data.settings.penalty;
    if(activeQuote){
      const b=activeQuote.batch;
      const m=activeQuote.aliases.map(k=>model.find(k)).find(Boolean);
      const j=factoryScheduleBatch(b,m?.id||"?",b.id,b.drawing||"",penalty);
      if(!j)throw Error("本批占機時間不完整。");
      if(!m)j.eligible=[];
      j.source="quote";j.assigned="";j.hints=factoryResourceHints(b);return j;
    }
    const eligible=model.machines.length===1?[model.machines[0].id]:[];
    return {id:factoryFeedbackId(),label:"",eligible,assigned:"",qty:1,minutes:null,
      setup:0,cost:null,revenue:null,penalty,due:null,ready:0,rush:false,source:"manual",job:""};
  }
  function begin(j=null,editId=null){
    editing=editId;draft=j?structuredClone(j):null;onlyIssues=false;day=null;
    if(editing&&model.registered.has(editing)){
      const locked=model.jobs.find(x=>x.id===editing);
      if(locked){draft.eligible=[locked.assigned];draft.assigned=locked.assigned;}
    }
    form();render();
  }
  function form(){
    side.replaceChildren();commit=null;remove=null;validation=null;hold=null;
    const title=add(side,"div",undefined,"fs-row");
    add(title,"h3",editing?"調整工單":draft?"接單試算":"排程總覽");
    if(!draft){
      button(side,"新增工單","new",()=>begin(fresh()),"fs-primary fs-wide");
      add(side,"p",model.resources?"已依資源供應自動調整開工順序。點選預警可核對缺口。":"目前僅排機台。開啟「全廠資源」帶入需求，儲存後啟用跨機台排程。");
      add(side,"h4","機台狀態");
      for(const m of model.machines){
        const line=add(side,"div",undefined,"fs-status");
        uiVerbatim(add(line,"b",m.id));
        const info=add(line,"span",m.blocked?factoryScheduleProblem(m.blocked):m.wip?"在製":m.live?"可排":"規劃值");
        info.dataset.tone=m.blocked?"red":"green";
      }
      if(!model.machines.length)add(side,"small","請先設定機台與費率。");
      return;
    }
    if(!activeQuote)button(title,"取消","cancel",()=>begin());
    const j=draft;
    const label=add(side,"label",undefined,"fs-priority");
    const rush=add(label,"input");rush.type="checkbox";rush.dataset.schedule="rush";rush.checked=j.rush;
    add(label,"strong","插單試排");add(label,"small","排在已確認急單之後");
    rush.disabled=!!editing;
    const id=field(side,"id","工單／批號",j.id,"text");id.readOnly=!!editing;
    const due=field(side,"due","約定交期",local(j.due),"datetime-local");
    const grid=add(side,"div",undefined,"fs-fields");
    const minutes=field(grid,"minutes","整批占機 min",j.minutes);
    const qty=field(grid,"qty","投料件數",j.qty);qty.step="1";qty.min="1";
    const revenue=field(grid,"revenue","整批收入",j.revenue);
    const cost=field(grid,"cost","非機時成本",j.cost);
    const penalty=field(grid,"penalty","違約金／日",j.penalty);
    const setup=field(grid,"setup","含架機 min",j.setup);
    for(const n of [minutes,qty,setup,cost])n.readOnly=j.source!=="manual";
    if(j.source!=="manual"){
      for(const n of [minutes,setup,cost])if(n.value)n.value=+n.valueAsNumber.toFixed(2);
    }
    const ready=field(side,"ready","最早開工（選填）",local(j.ready),"datetime-local");
    if(j.source!=="manual")add(side,"small","已帶入整批估價。未填客戶出價時以建議報價估算收入，請核對成交金額。");
    const legend=add(side,"div",undefined,"fs-row");add(legend,"h4","本單可用機台");
    const picks=add(side,"div",undefined,"fs-picks");
    const checks=[];
    const allowed=editing&&model.registered.has(editing)?j.eligible:null;
    for(const m of model.machines){
      const w=add(picks,"label"),ch=add(w,"input");ch.type="checkbox";
      ch.checked=j.eligible.includes(m.id);ch.dataset.eligible=m.id;
      ch.disabled=!!allowed;
      const span=uiVerbatim(add(w,"span",m.id));span.title=m.name;
      checks.push(ch);
    }
    if(!allowed&&checks.length>1)button(legend,"全選","all",()=>{
      for(const ch of checks)ch.checked=true;
      changed();
    });
    if(!checks.length)add(picks,"small","請先設定機台與費率。");
    if(editing&&!allowed){
      const lock=add(side,"label",undefined,"fs-row");
      const c=add(lock,"input");c.type="checkbox";c.checked=!!j.assigned;
      add(lock,"span","保留已指派的機台");
      c.onchange=()=>{j.assigned=c.checked?model.queue.find(x=>x.id===editing).assigned:"";changed();};
    }
    if(model.resources){
      factoryResourceNeeds(side,{job:j,resources:model.ledger.resources,defaults:model.demand(j),
        change:reset=>{if(reset){form();render();}else changed();}});
    }else button(side,"設定本批資源","configure-needs",manageResources,"fs-wide");
    validation=add(side,"output");validation.setAttribute("role","status");
    commit=button(side,editing?"儲存工單":"確認排入","commit",submit,"fs-primary fs-wide");
    if(model.resources&&!editing){
      hold=button(side,"加入待補清單","hold",park,"fs-wide");
      hold.hidden=true;
    }
    if(editing&&!model.registered.has(editing))remove=button(side,"移出排程","remove",()=>{
      if(!remove.dataset.confirm){
        remove.dataset.confirm="yes";remove.textContent=uiText("再次按下確認移出");return;
      }
      discard(editing,false);
    },"fs-wide");
    function changed(){
      if(j.source==="manual")Object.assign(j,{minutes:num(minutes),qty:num(qty),setup:num(setup),cost:num(cost)});
      Object.assign(j,{id:id.value.trim(),revenue:num(revenue),
        ready:date(ready)??0,due:date(due),penalty:num(penalty),rush:rush.checked,
        eligible:checks.filter(c=>c.checked).map(c=>c.dataset.eligible)});
      if(!j.eligible.includes(j.assigned))j.assigned="";
      if(remove){delete remove.dataset.confirm;remove.textContent=uiText("移出排程");}
      day=null;onlyIssues=false;
      if(model.resources&&model.jobs.length>=40){
        commit.disabled=true;if(hold)hold.hidden=true;
        clearTimeout(drawTimer);drawTimer=setTimeout(render,180);
      }else render();
    }
    for(const n of side.querySelectorAll("input:not([data-resource])"))n.oninput=changed;
  }
  function evaluate(){
    const input={now:src.now,settings:src.data.settings,machines:model.machines,jobs:model.jobs,resources:model.resources};
    let warning="",candidate=null;
    if(draft){
      try{
        if(!draft.eligible.length)throw Error("請勾選本單可用機台。");
        if(draft.source==="quote")factoryObservationId(draft.id);
        if(!(draft.minutes>0)||draft.setup==null||draft.setup>=draft.minutes)throw Error("請核對整批占機與架機分鐘。");
        if(!editing&&(model.queue.some(q=>q.id===draft.id)||model.completed.has(draft.id)||model.registered.has(draft.id)))
          throw Error("工單或批號重複，請換一個代號。");
        factoryScheduleCheck({...src.data,jobs:[draft]});
        if(editing){
          const current=input.jobs.find(j=>j.id===editing);
          if(model.inProgress.has(editing)||!current||
             model.registered.has(editing)&&(draft.assigned!==current.assigned||draft.eligible.length!==1))
            throw Error("工單狀態已變更，請重新讀取。");
          input.jobs=input.jobs.map(j=>j.id===editing?model.enrich(draft):j);
        }else candidate=model.enrich(draft);
      }catch(e){warning=e.message;}
    }
    const result=factoryScheduleRun({...input,candidate});
    const chosen=candidate?result.options[0]:editing?result.plan.find(r=>r.id===editing):null;
    if(!warning&&draft&&(!chosen||chosen.reason))
      warning=result.options.some(r=>r.reason==="displaced")?"插單將使原工單缺料或無法排入，請先補足資源。":
        chosen?.reason==="resource"||result.options.some(r=>r.reason==="resource")?"請先補足資源或填寫到貨時間。":"目前沒有可行的排程。";
    if(!warning&&draft&&!editing&&model.issues.some(x=>x.why==="unlinked"))
      warning="請先核對派工衝突或缺少的工時。";
    if(candidate?.rush)result.regular=factoryScheduleRun({...input,candidate:{...candidate,rush:false}}).options[0];
    if(!draft&&!model.issues.length)result.alternative=factoryScheduleAlternative({...input,base:result.base});
    const preview=input.jobs===model.jobs?model:{...model,jobs:input.jobs,
      queue:model.queue.map(j=>j.id===editing?draft:j)};
    return {result,candidate,warning,chosen,preview};
  }
  function render(){
    clearTimeout(drawTimer);
    if(!model)return;
    const trial=evaluate();result=trial.result;
    if(commit){
      commit.disabled=!!trial.warning||writing||stale;
      if(hold)hold.hidden=writing||stale||!canPark(trial);
      validation.textContent=uiText(trial.warning||"");
      validation.hidden=!trial.warning;
    }
    clock.textContent=local(src.now).replace("T"," ");
    const pos=board.scrollTop;
    factoryScheduleView(board,{model:trial.preview,result,now:src.now,candidate:trial.candidate,settings:src.data.settings,
      day,onlyIssues,reorder,manageResources,filter:()=>{onlyIssues=!onlyIssues;render();},
      edit:j=>begin(j,j.id),discard:id=>discard(id,true),go:t=>{day=t;render();},focus:id=>{
        const row=[...board.querySelectorAll("[data-order]")].find(x=>x.dataset.order===id);
        if(row){row.scrollIntoView({block:"nearest"});row.tabIndex=-1;row.focus({preventScroll:true});}
      }});
    board.scrollTop=pos;
  }
  function rebuild(){
    if(activeQuote&&!src.fleet?.configured&&!src.fleet?.machines.length&&!src.data.machines.length&&
      !src.equipment.profiles.length&&activeQuote.name&&Number.isFinite(activeQuote.batch.baseline.rate))
      src.data.machines.push({id:activeQuote.name,rate:activeQuote.batch.baseline.rate});
    model=factoryResourceModel({...src,quote:activeQuote});
    badge.textContent=uiText(demo?"模擬試排 · 不寫入現場":src.fleet?.running?"已連接全廠看板":"本機排程");
    demoButton.hidden=resourceDemo.hidden=demo||!!activeQuote;live.hidden=!demo||!!activeQuote;
    reload.hidden=demo;
  }
  async function recheck(){
    if(demo)return;
    const latest=await factoryScheduleRead();
    if(latest.data.revision!==src.data.revision)throw Error("排程已變更，請重新讀取。");
    src=latest;rebuild();
  }
  function discard(id,conflict){
    save(async()=>{
      await recheck();
      if(model.inProgress.has(id)||!src.data.jobs.some(j=>j.id===id)||
         (conflict?!model.conflicts.has(id):model.registered.has(id)))throw Error("工單狀態已變更，請重新讀取。");
      return {...model.ledger,jobs:model.ledger.jobs.filter(j=>j.id!==id)};
    });
  }
  // Validate again just before writing. Concurrent changes must be reviewed,
  // including a different winner, a new outage or changed dispatch evidence.
  async function save(make,setting=false){
    if(writing||stale)return;
    writing=true;serial++;main.inert=true;head.inert=true;
    try{
      const copy=await make();
      if(!copy||!d.open)return;
      const next=demo?factoryScheduleCheck(structuredClone(copy)):await factoryScheduleIO(copy);
      activeQuote=setting?activeQuote:null;
      src.data=next;rebuild();settings.hidden=resources.hidden=true;setup();
      if(setting&&draft){
        if(!draft.eligible.length&&model.machines.length===1)draft.eligible=[model.machines[0].id];
        form();render();
      }else begin();
      tell(demo?"僅更新模擬排程。":"已儲存本機排程。");
    }catch(e){tell(e.message,true);}
    finally{
      writing=false;reading=false;main.inert=false;head.inert=false;
      if(d.open){render();scheduleRefresh();}
    }
  }
  function reorder(){
    const snapshot=a=>JSON.stringify(a?.plan.map(r=>[r.id,r.machine,Math.ceil(r.delivery/60000),r.fee]));
    const before=snapshot(result.alternative);
    save(async()=>{
      await recheck();
      const alt=evaluate().result.alternative;
      const records=new Map(model.queue.map(j=>[j.id,j]));
      if(!alt||before!==snapshot(alt)||records.size!==alt.plan.length||
         alt.plan.some(r=>!records.has(r.id)))throw Error("現場或交期估算已更新，請核對後再確認。");
      // Only change sequence. Preserve each original quantity, machine,
      // urgency and full duration even for a partially completed batch.
      return {...model.ledger,jobs:alt.plan.map(r=>({...records.get(r.id),assigned:r.machine}))};
    });
  }
  function submit(){
    const snapshot=trial=>JSON.stringify([trial.chosen?.machine,Math.ceil((trial.chosen?.delivery||0)/60000),
      Math.ceil((trial.chosen?.start||0)/60000),Math.ceil((trial.chosen?.end||0)/60000),
      trial.chosen?.stages?.map(s=>[s.kind,s.id,Math.ceil(s.start/60000),Math.ceil(s.end/60000)]),
      trial.chosen?.delta?.toFixed(0),trial.chosen?.profit?.toFixed(0),!!trial.chosen?.late,
      trial.result.impact.map(x=>[x.id,Math.ceil(x.after.delivery/60000),x.loss])]);
    const before=snapshot(evaluate());
    save(async()=>{
      await recheck();
      const next=evaluate();
      if(next.warning)throw Error(next.warning);
      if(before!==snapshot(next))throw Error("現場或交期估算已更新，請核對後再確認。");
      const stored=new Map(next.result.plan.filter(r=>!r.reason).map(r=>[r.id,r.machine]));
      const jobs=model.queue.map(j=>{
        const row=j.id===editing?draft:j;
        return {...row,assigned:row.assigned||stored.get(j.id)||""};
      });
      if(!editing){
        const assigned=next.chosen.machine;
        const job={...draft,assigned};
        // Freeze a one-off quote's calibrated equivalent at the chosen
        // rate of utilization. Keep raw inputs for registered dispatches,
        // where the original signature can be matched again on reload.
        const factor=next.candidate.factors?.[assigned];
        if(job.source==="quote"&&factor){
          job.minutes=Math.max(job.minutes,next.chosen.minutes*model.find(assigned).efficiency);
          if(job.cost!=null)job.cost*=factor.cost;
        }
        jobs.push(job);
      }
      return {...model.ledger,jobs};
    });
  }
  // A known shortage can be tracked before supply is confirmed. An ordinary
  // waiting lot has no locked machine, promised delivery or rush privilege.
  function canPark(trial){
    return !!trial.candidate&&!trial.candidate.rush&&trial.chosen?.reason&&
      trial.result.options.some(r=>r.reason==="resource")&&
      !trial.result.options.some(r=>r.reason==="displaced")&&!model.issues.some(x=>x.why==="unlinked");
  }
  function park(){
    save(async()=>{
      await recheck();
      if(!canPark(evaluate()))throw Error("現場或交期估算已更新，請核對後再確認。");
      return {...model.ledger,jobs:[...model.queue,{...draft,assigned:"",rush:false}]};
    });
  }
  function scheduleRefresh(){
    clearTimeout(timer);
    if(!demo&&d.open)timer=setTimeout(refresh,30000);
  }
  async function refresh(){
    if(writing||reading||demo||!d.open)return;
    const ticket=++serial;
    reading=true;
    try{
      const next=await factoryScheduleRead();
      if(ticket!==serial||!d.open)return;
      if(src.data.revision!==next.data.revision){
        stale=true;tell("排程已變更，請重新讀取。",true);return;
      }
      src=next;rebuild();
      if(!draft)form();
      if(stale)tell();
      stale=false;
    }catch(e){if(ticket===serial){stale=true;tell(e.message,true);}}
    finally{if(ticket===serial&&d.open){reading=false;render();scheduleRefresh();}}
  }
  async function load(sample){
    const ticket=++serial;
    clearTimeout(timer);reading=false;stale=false;main.inert=true;tell("正在讀取");
    try{
      const quoteDemo=activeQuote?.demo;
      const value=sample==="resources"?factoryResourceDemo():sample?factoryScheduleDemo():quoteDemo?{data:factoryScheduleEmpty(),history:{batches:[]},
        equipment:{profiles:[]},monitor:{plans:[]},fleet:null,now:Math.ceil(Date.now()/60000)*60000}:await factoryScheduleRead();
      if(ticket!==serial||!d.open)return;
      demo=!!(sample||quoteDemo);src=value;
      rebuild();setup();settings.hidden=model.machines.length>0;resources.hidden=true;
      tell();begin(sample?src.candidate:activeQuote?fresh():null);scheduleRefresh();
    }catch(e){if(ticket===serial){stale=true;tell(e.message,true);}}
    finally{if(ticket===serial)main.inert=false;}
  }
  document.body.append(d);
  return new Promise(resolve=>{
    d.onclose=()=>{serial++;clearTimeout(timer);clearTimeout(drawTimer);d.remove();factoryScheduleWatch(true);resolve();};
    d.showModal();demoButton.hidden=resourceDemo.hidden=!!activeQuote;live.hidden=true;load(false);close.focus();
  });
}
