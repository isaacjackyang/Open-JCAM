// The observer owns its own modal, polling lifetime and storage revision.
// Closing it aborts all reads. Equipment and machine-control APIs are absent.
async function factoryMonitorDialog(state=null){
  const add=factoryMonitorElement,d=el("dialog",undefined,"fm-dialog"),demo=!!state?.demo;
  const native=!!document.querySelector('meta[name="axiscam-step"]');
  let data=demo?factoryMonitorEmpty():await factoryMonitorIO();
  let station=data.stations.at(-1),live=false,timeout,request,broken=false,epoch=0;
  let edits=Promise.resolve();
  const head=add(d,"header"),caption=add(head,"div");
  add(caption,"h2","機台監看");add(caption,"span","CNC × MES  /  READ ONLY");
  const badge=add(head,"strong");
  const main=add(d,"main");
  const actions=add(main,"div",undefined,"fm-actions");
  const status=add(main,"output");status.setAttribute("role","status");
  const config=add(main,"details",undefined,"fm-config");
  add(config,"summary","連線設定");
  const layout=add(config,"div",undefined,"fm-grid");
  const view=add(main,"div",undefined,"fm-view");
  const footer=add(d,"footer");
  add(footer,"small","唯讀監看 · 每 3 秒讀取 · 關閉即停止 · 不控制機台或放行");
  const tell=(msg,bad=false)=>{status.textContent=msg;status.classList.toggle("fm-error",bad);};
  function button(parent,title,fn,id){
    const b=add(parent,"button",title);b.type="button";b.dataset.monitor=id;
    b.onclick=async()=>{
      b.disabled=true;
      try{await fn();}catch(e){tell(e.message,true);}
      finally{b.disabled=false;}
    };
    return b;
  }
  function field(parent,title,key,value=""){
    const label=add(parent,"label");add(label,"span",title);
    const input=add(label,"input");input.type="text";input.dataset.feed=key;input.autocomplete="off";
    input.value=value;input.maxLength=128;return input;
  }
  const close=button(head,"關閉",()=>d.close(),"close");
  const settings={};
  for(const [key,title] of [["cnc","CNC · MTConnect /current"],["mes","MES · JSON"],["device","機台名稱或 UUID（選填）"],["path","通道 componentId（選填）"]]){
    settings[key]=field(layout,title,key);
    if(["cnc","mes"].includes(key)){settings[key].type="url";settings[key].maxLength=2048;}
  }
  const wrap=add(config,"label",undefined,"fm-check"),relay=add(wrap,"input");
  relay.type="checkbox";relay.dataset.feed="relay";relay.disabled=!native;
  add(wrap,"span","使用原生工作台設定的固定網址");
  relay.onchange=()=>{settings.cnc.disabled=settings.mes.disabled=relay.checked;};
  add(config,"p","單機單通道可留空選填欄位。網址只在此視窗使用，請勿填入密碼或權杖。");
  function serial(fn){
    const job=edits.then(fn);
    edits=job.catch(()=>{});
    return job;
  }
  async function commit(copy){
    data=demo?copy:await factoryMonitorIO(copy);
  }
  function download(name,object){
    downloadText(name,JSON.stringify(object,null,2),"application/json");
  }
  const choose=add(actions,"select");choose.setAttribute("aria-label",uiText("選擇監看紀錄"));
  const selected=()=>data.stations.find(s=>s.id===station?.id);
  function options(){
    choose.replaceChildren();
    for(const s of data.stations.slice().reverse()){
      const label=s.device+" · "+new Date(s.at).toLocaleString();
      uiVerbatim(add(choose,"option",label)).value=s.id;
    }
    choose.hidden=!choose.children.length||!!station?.demo;
    if(station)choose.value=station.id;
    choose.disabled=live;
  }
  choose.onchange=()=>{station=data.stations.find(s=>s.id===choose.value);draw();};
  function draw(){
    options();
    badge.textContent=station?.demo?uiText("模擬回放"):live?uiText("監看中"):uiText("未連線");
    badge.classList.toggle("online",live);
    if(!station?.demo)config.inert=live;
    factoryMonitorRender(view,station,(from,tag)=>{
      const id=station.id;
      serial(async()=>{
        const copy=structuredClone(data),record=station?.demo?station:copy.stations.find(s=>s.id===id);
        const section=record?.segments.find(s=>s.from===from&&s.state==="stop"&&!s.cause);
        if(!section)return;
        section.tag=tag;
        if(!record.demo){await commit(copy);station=data.stations.find(s=>s.id===id);}
        draw();
      }).catch(e=>tell(e.message,true));
    });
  }
  let fillDispatch,scheduled;
  if(state&&!demo){
    try{
      const ledger=await factoryScheduleIO();
      if(ledger.jobs.some(j=>j.source==="quote"&&j.job===state.report?.snapshot_sha256))
        scheduled=factoryScheduleDispatchHint(await factoryScheduleRead({data:ledger,monitor:data}),state);
    }catch{ /* A missing optional schedule must not disable the monitor. */ }
  }
  function stop(){
    live=false;epoch++;clearTimeout(timeout);request?.abort();
    start.textContent=uiText("開始監看");start.classList.remove("fm-halt");
    config.inert=false;registration&&(registration.inert=false);
    preview.disabled=false;reload.disabled=false;
    draw();
  }
  async function sample(generation,settings){
    if(!live||generation!==epoch)return;
    const current=()=>d.open&&live&&epoch===generation;
    const controller=new AbortController();request=controller;
    const limit=setTimeout(()=>controller.abort(),10500);
    try{
      const {frame,mes,issue}=await factoryMonitorPoll(settings,controller.signal);
      if(!current())return;
      await serial(async()=>{
        if(!current())return;
        const copy=structuredClone(data);
        let s=copy.stations.find(x=>x.id===station?.id);
        if(!s){s=factoryMonitorStation(frame);copy.stations.push(s);}
        let pair,warning=issue;
        if(mes!=null){
          try{pair=factoryMonitorPair(copy.plans,factoryMesOrders(mes),frame);}
          catch(e){warning=e.message;}
        }
        if(!factoryMonitorObserve(s,frame,pair,{broken}))return;
        broken=false;
        const b=s.batches.find(x=>x.id===s.last.batch);
        if(b?.finished&&pair?.plan&&!b.posted){
          try{
            b.posted=await factoryMonitorPost(pair,s);
            if(!b.posted)warning=uiText("MES 完工資料缺少占機時間、投入或良品數，暫不結案。");
          }catch(e){warning=e.message;}
        }
        try{await commit(copy);}
        catch(e){stop();tell(e.message,true);return;}
        if(!current())return;
        station=data.stations.find(x=>x.id===s.id);
        draw();
        view.classList.remove("fm-stale");
        const stamp=new Date(frame.at).toLocaleTimeString();
        const message=warning?uiText("待核對 · {message}",{message:warning}):
          b?.posted?uiText("已完成報工。"):b?.bound?uiText("符合已登錄工單及程式版本"):
          uiText("已配對 CNC 與 MES，尚未登錄本機估價。");
        tell(stamp+" · "+message+(frame.alarm?" · "+frame.alarm:""),!!warning||!!frame.alarm);
      });
    }catch(e){
      if(!current())return;
      broken=true;view.classList.add("fm-stale");
      tell(uiText("資料中斷，畫面保留上次讀值。{message}",{message:controller.signal.aborted?uiText("讀取逾時"):e.message}),true);
    }finally{
      clearTimeout(limit);
      if(current())timeout=setTimeout(()=>sample(generation,settings),3000);
    }
  }
  const start=button(actions,"開始監看",async()=>{
    if(live){stop();tell("已停止讀取，紀錄已保留。");fillDispatch?.();return;}
    const input=Object.fromEntries(Object.entries(settings).map(([k,n])=>[k,n.value.trim()]));
    input.relay=relay.checked;
    if(!input.relay&&(!input.cnc||!input.mes)){config.open=true;throw Error("請填寫 CNC 與 MES 網址，或使用原生轉接。");}
    await edits;
    if(!d.open)return;
    station=null;broken=false;live=true;config.open=false;
    if(registration){registration.open=false;registration.inert=true;}
    preview.disabled=true;reload.disabled=true;view.classList.remove("fm-stale");
    start.textContent=uiText("停止監看");start.classList.add("fm-halt");
    draw();tell("正在讀取 CNC 與 MES…");sample(++epoch,input);
  },"start");
  const preview=button(actions,"監看範例",()=>{
    station=factoryMonitorDemo();config.open=false;
    if(registration)registration.open=false;
    view.classList.remove("fm-stale");
    draw();tell("一小時模擬資料 · 時間為 UTC · 未連接現場，紀錄不寫入實績庫。");
  },"demo");
  const reload=button(actions,"重新讀取",async()=>{
    data=await factoryMonitorIO();station=data.stations.at(-1);
    view.classList.remove("fm-stale");draw();tell("已重新讀取監看紀錄。");
  },"reload");
  button(actions,"匯出紀錄",()=>{
    if(!station)throw Error("尚無監看紀錄。");
    download(station.demo?"Open-JCAM-monitor-demo.json":"Open-JCAM-monitor.json",station);
  },"export");
  const archive=button(footer,"移除已匯出的紀錄",async()=>{
    if(live||!selected())throw Error("請先停止監看並選擇紀錄。");
    if(archive.dataset.confirm!==station.id){
      download("Open-JCAM-monitor.json",station);archive.dataset.confirm=station.id;
      archive.textContent=uiText("確認移除這段紀錄");return;
    }
    const copy=structuredClone(data);
    copy.stations=copy.stations.filter(s=>s.id!==station.id);
    await commit(copy);station=data.stations.at(-1);delete archive.dataset.confirm;
    archive.textContent=uiText("移除已匯出的紀錄");draw();
  },"archive");
  let registration;
  if(state){
    registration=add(main,"details",undefined,"fm-config");
    main.insertBefore(registration,view);
    add(registration,"summary","登錄派工與下載 MES 範本");
    const grid=add(registration,"div",undefined,"fm-grid"),plan=state.plans[state.choice];
    const machine=field(grid,"MES 機台名稱或 UUID","machine",scheduled?.machine??station?.device??(demo?"VMC-01":""));
    const workOrder=field(grid,"工單號","workOrder",state.meta.drawing);
    const id=field(grid,"派工批號","id",scheduled?.id??factoryFeedbackId());
    const codes=plan.result.programs.map((p,i)=>field(grid,p.id+" · "+uiText("控制器程式代號"),"alias"+i,p.name));
    let edited=false;
    grid.addEventListener("input",()=>{edited=true;});
    fillDispatch=()=>{
      if(edited)return;
      const input=factoryMonitorPrefill(station,state);
      if(!input)return;
      scheduled=null;
      machine.value=input.machine;workOrder.value=input.workOrder;id.value=input.id;
      codes.forEach((code,i)=>{code.value=input.codes[i];});
      registration.open=true;
      tell("已帶入目前 MES 派工，請核對後登錄。");
    };
    add(registration,"p","核對現場代號。登錄只保存當批估價和版本識別碼，完工資料完整時才寫入實績。");
    button(registration,"登錄並下載派工範本",async()=>{
      const row=factoryMonitorPlan(state,{id:id.value.trim(),machine:machine.value.trim(),
        workOrder:workOrder.value.trim(),codes:codes.map(n=>n.value.trim())});
      const text=factoryMonitorTemplate(row);
      const existing=data.plans.find(p=>p.id===row.id);
      if(existing&&factoryMonitorTemplate(existing)!==text)throw Error("派工批號已登錄其他版本，請核對批號。");
      if(!existing){
        const copy=structuredClone(data);copy.plans.push(row);
        await commit(copy);
      }
      downloadText("Open-JCAM-mes.json",text,"application/json");
      tell(demo?"範例不寫入工廠實績庫。":"已登錄派工，請由 MES 提供該批累計資料。");
    },"register");
    registration.open=true;
  }
  if(demo){start.hidden=config.hidden=reload.hidden=archive.hidden=true;station=factoryMonitorDemo();}
  config.open=!state&&!station;
  draw();
  tell(demo?"一小時模擬資料 · 時間為 UTC · 未連接現場，紀錄不寫入實績庫。":
    "監看只記錄讀到的狀態。程式代號由 MES 對照，未比對控制器內完整程式內容。");
  fillDispatch?.();
  if(scheduled)tell(uiText("已帶入生產排程的批號與機台，請核對後登錄。"));
  document.body.append(d);
  await new Promise(resolve=>{
    d.onclose=()=>{live=false;epoch++;clearTimeout(timeout);request?.abort();d.remove();edits.finally(resolve);};
    d.showModal();close.focus();
  });
}
