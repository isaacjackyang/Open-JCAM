// A separate in-memory snapshot keeps every demo action local, including
// alert acknowledgement. Never put a demo ID onto the native request path.
function factoryFleetDemo(){
  const now=new Date();now.setHours(14,30,0,0);
  const at=now.getTime(),ago=seconds=>at-seconds*1000;
  const event=(seconds,kind,detail)=>({at:ago(seconds),kind,detail});
  const machines=[
    ["VMC-01","running",2401,"O1001","T3",112,110,25,3,2,192,18,0,0],
    ["VMC-02","stopped",2402,"O2050","T7",76,75,17,6,3,156,54,0,0],
    ["VMC-03","running",2403,"O1033","T5",125,124,35,4,2,185,23,2,82],
    ["VMC-04","running",2404,"O1041","T2",98,98,22,2,1,188,22,0,0],
    ["VMC-05","offline",2405,"O3020","T8",43,43,19,5,3,136,68,6,0],
    ["VMC-06","syncing",2406,"O3011","T4",84,82,23,3,1,161,44,5,37]
  ].map(([id,status,order,code,tool,qty,good,changes,stops,short_stops,run,stop,gap,backfilled],i)=>{
    const alarm=i===1?"AL-204":null;
    const events=[event(512,"resume","ACTIVE"),event(515,"stop","FEED_HOLD"),
      event(632,"tool","T1 → "+tool),event(810,"program",code),event(815,"order","WO-"+order)];
    if(i===1)events.unshift(event(174,"alarm",alarm),event(174,"stop","INTERRUPTED"));
    else if(i===4)events.unshift(event(360,"offline",uiText("等待自動重連")));
    else if(i===5)events.unshift(event(2,"reconnect",uiText("回補中")),event(300,"offline",uiText("連線中斷")));
    else events.unshift(event(28+i,"output","+1"));
    return {id,name:id,device:id,status,at:ago(i===4?360:1),work_order:"WO-"+order,batch:"LOT-"+order+"-01",
      code,tool,qty,good,changes,stops,short_stops,alarm,reason:alarm,mes:i===4?"unavailable":"matched",
      active_ms:run*60000,stop_ms:stop*60000,gap_ms:gap*60000,backfilled,events};
  });
  const alerts=[
    {id:4,machine:"VMC-02",kind:"fault",at:ago(174),detail:"AL-204 · "+uiText("冷卻液液位過低"),ack:false,resolved:null},
    {id:3,machine:"VMC-05",kind:"offline",at:ago(360),detail:uiText("機台未回應，等待自動重連。"),ack:false,resolved:null},
    {id:2,machine:"VMC-06",kind:"gap",at:ago(300),detail:uiText("序號中斷，正在補讀。"),ack:true,resolved:null},
    {id:1,machine:"VMC-03",kind:"offline",at:ago(1210),detail:uiText("連線已恢復"),ack:true,resolved:ago(1090)}
  ];
  return {running:true,configured:true,started:ago(12600),heartbeat:at,machines,alerts};
}

// A local download only. The browser cannot install endpoints, probe the
// network, or pass these values to the native collector via the control API.
function factoryFleetConfig(lines,mes,notify){
  function endpoint(text,cnc){
    if(text.length>3500||!/^https?:\/\/[^/]+/.test(text)||/[^\x21-\x7e]|[?#"\\]/.test(text))return null;
    try{
      const url=new URL(text);
      if(!url.hostname||url.username||url.password||text.split("/")[2].includes("@"))return null;
      if(cnc&&!url.pathname.endsWith("/current"))return null;
      return url.href;
    }catch{return null;}
  }
  const cfg={machines:[],notify},ids=new Set(),seen=new Set();
  for(const [i,line] of lines.split(/\r?\n/).entries()){
    if(!line.trim())continue;
    const fields=line.trim().split(/\s+/),current=endpoint(fields.pop(),true);
    const id=fields.length?fields.shift():"MC-"+String(cfg.machines.length+1).padStart(2,"0");
    if(fields.length||!current||!/^[A-Za-z0-9_-]{1,48}$/.test(id)||ids.has(id)||seen.has(current))
      throw Error(uiText("請檢查第 {n} 行的代號與 /current 網址，兩者都不能重複。",{n:i+1}));
    ids.add(id);seen.add(current);cfg.machines.push({id,current});
  }
  if(!cfg.machines.length||cfg.machines.length>32)throw Error(uiText("請貼上 1 至 32 台機器的網址。"));
  if(mes.trim()){
    cfg.mes=endpoint(mes.trim(),false);
    if(!cfg.mes)throw Error(uiText("請核對 MES 網址，勿填入帳號、密碼或查詢參數。"));
  }
  return cfg;
}
function factoryFleetDialog(){
  const bridge=document.querySelector('meta[name="axiscam-step"]');
  const d=el("dialog",undefined,"ff-dialog");
  const add=(parent,tag,text,cls)=>{const n=el(tag,text,cls);parent.append(n);return n;};
  const raw=(parent,tag,text,cls)=>uiVerbatim(add(parent,tag,text??"—",cls));
  const button=(parent,name,id,fn,cls)=>{
    const n=add(parent,"button",name,cls);n.type="button";n.dataset.fleet=id;n.onclick=fn;return n;
  };
  const fmt=n=>Number.isFinite(n)?n.toLocaleString("en-US"):"—";
  const pct=n=>Number.isFinite(n)?n.toFixed(1)+"%":"—";
  const dateFmt=new Intl.DateTimeFormat("sv-SE"),clockFmt=new Intl.DateTimeFormat("en-GB",{timeStyle:"medium"});
  const time=ms=>{
    if(!Number.isFinite(ms)||ms<=0)return "—";
    const date=new Date(ms),today=new Date();
    const prefix=date.toDateString()===today.toDateString()?"":dateFmt.format(date)+" ";
    return prefix+clockFmt.format(date);
  };
  const duration=ms=>{
    if(!Number.isFinite(ms))return "—";
    const s=Math.floor(ms/1000);
    const hms=[Math.floor(s/3600),Math.floor(s/60)%60,s%60].map(x=>String(x).padStart(2,"0")).join(":");
    return ms<60000&&ms%1000?hms+"."+String(ms%1000).padStart(3,"0"):hms;
  };
  const states={running:"運轉",stopped:"停機",syncing:"回補中",offline:"離線",unknown:"未知",fault:"機台警報"};
  const alerts={fault:"機台警報",offline:"連線中斷",stopped:"長時間停機",gap:"資料缺口",signal:"機台狀態未知",mes:"派工待核對"};
  const events={tool:"換刀",stop:"停機",resume:"恢復運轉",alarm:"機台警報",gap:"資料缺口",reconnect:"重新連線",
    output:"產量",order:"工單",program:"加工程式",reset:"計數重設",offline:"連線中斷",start:"開始"};
  const label=(map,key)=>Object.hasOwn(map,key)?uiText(map[key]):key;
  const alarmTitle=a=>label(alerts,a.kind);
  const visual=m=>m.alarm&&["running","stopped"].includes(m.status)?"fault":
    Object.hasOwn(states,m.status)?m.status:"unknown";
  const ratio=m=>m.active_ms+m.stop_ms?100*m.active_ms/(m.active_ms+m.stop_ms):null;
  const empty=()=>({running:false,configured:false,machines:[],alerts:[]});
  let data=empty(),demo=false,selected=null,filter="all",stale=false,ready=false,notify=false;
  let timer,request,writing=false,confirmStop=false,seen=new Set();
  const head=add(d,"div",undefined,"ff-head");
  const title=add(head,"h2","全廠看板");title.id="ff-title";d.setAttribute("aria-labelledby",title.id);
  const state=add(head,"span",undefined,"ff-state");
  const heartbeat=add(head,"small");
  const schedule=button(head,"生產排程","schedule",()=>factoryScheduleDialog());
  const preview=button(head,"看板範例","demo",()=>switchMode(true));
  const live=button(head,bridge?"返回現場":"離開範例","live",()=>switchMode(false));
  const close=button(head,"關閉","close",()=>d.close());
  const main=add(d,"div",undefined,"ff-main");
  const tools=add(main,"div",undefined,"ff-tools");
  const start=button(tools,"啟動背景採集","start",()=>sync({action:"start"}),"ff-primary");
  const stop=button(tools,"停止背景採集","stop",()=>{confirmStop=true;controls();});
  const refresh=button(tools,"重新讀取","refresh",()=>sync());
  const notifyButton=button(tools,"開啟桌面通知","notify",async()=>{
    if(notify){notify=false;controls();return;}
    if(!("Notification" in window))return;
    try{
      const permission=await Notification.requestPermission();
      if(!d.open||demo)return;
      if(permission!=="granted"){tell("桌面通知未獲允許，仍可在看板查看異常。");return;}
      seen=new Set(data.alerts.map(a=>a.id));notify=true;controls();
    }catch{tell("此瀏覽器無法顯示桌面通知。");}
  });
  const note=add(tools,"span");
  const confirmation=add(main,"div",undefined,"ff-confirm");
  add(confirmation,"span","停止後，全廠將暫停採集。只離開看板請按「關閉」。");
  button(confirmation,"取消","cancel",()=>{confirmStop=false;controls();});
  button(confirmation,"確認停止採集","stop-confirm",()=>sync({action:"stop"}),"ff-danger");
  const message=add(main,"output",undefined,"ff-message");message.setAttribute("role","status");message.hidden=true;
  function tell(text){
    message.textContent=text||"";message.hidden=!text;
  }
  const summary=add(main,"div",undefined,"ff-summary");
  const area=add(main,"div",undefined,"ff-area"),floor=add(area,"div",undefined,"ff-floor");
  const nav=add(floor,"div",undefined,"ff-filters");
  add(nav,"h3","機台狀態");
  const tabs=[];
  for(const [key,name] of [["all","全部"],["issues","需處理"],["running","運轉"]]){
    const tab=button(nav,name,"filter-"+key,()=>{filter=key;render();});
    tabs.push([tab,key]);
  }
  const search=add(nav,"input");search.type="search";search.placeholder=uiText("搜尋機台、工單或程式");
  search.setAttribute("aria-label",search.placeholder);search.oninput=()=>render();
  const machines=add(floor,"div",undefined,"ff-machines");
  const notices=add(area,"section",undefined,"ff-notices");
  const alertHeader=add(notices,"div",undefined,"ff-row");
  add(alertHeader,"h3","異常通知");
  const unresolved=add(alertHeader,"span",undefined,"ff-badge");
  const inbox=add(notices,"div",undefined,"ff-inbox");
  const detail=add(main,"section",undefined,"ff-detail");
  // Keep the fields outside the polling render tree so a refresh cannot
  // erase pasted addresses or move the operator's cursor.
  const setup=add(main,"section",undefined,"ff-setup");
  add(setup,"h3","首次設定");
  const cnc=add(setup,"label","每行貼一個 /current 網址，自動編號 MC-01、MC-02。也可在網址前加機台代號。");
  const urls=add(cnc,"textarea");urls.rows=3;urls.dataset.fleet="urls";
  urls.placeholder="https://cnc01.example.invalid/current\nMC-02 https://cnc02.example.invalid/current";
  const dispatch=add(setup,"label","MES 派工網址（選填）");
  const mes=add(dispatch,"input");mes.type="url";mes.dataset.fleet="mes";mes.placeholder="https://mes.example.invalid/dispatch";
  for(const field of [urls,mes]){field.spellcheck=false;field.autocomplete="off";}
  const options=add(setup,"div",undefined,"ff-row");
  const opt=add(options,"label",undefined,"ff-row");
  const background=add(opt,"input");background.type="checkbox";
  add(opt,"span","Windows 背景桌面通知");
  button(options,"下載機台設定檔","download",()=>{
    try{
      const config=factoryFleetConfig(urls.value,mes.value,background.checked);
      downloadText("factory-fleet.json",JSON.stringify(config,null,2),"application/json");
      status.textContent=uiText("已產生 {n} 台設定。把 factory-fleet.json 放在執行檔旁，再開啟背景採集。",{n:config.machines.length});
      status.dataset.error="false";
    }catch(e){status.textContent=e.message;status.dataset.error="true";}
  },"ff-primary");
  const status=add(setup,"output");status.dataset.fleet="config-status";status.setAttribute("role","status");
  setup.oninput=()=>{status.textContent="";};
  const foot=add(d,"div",undefined,"ff-foot");
  add(foot,"span","稼動率 ＝ 運轉 ÷（運轉 ＋ 停機）");
  add(foot,"span","唯讀監看 · 不控制機台或放行");
  function controls(){
    const offline=!bridge,blocked=!ready||writing||stale;
    preview.hidden=demo;live.hidden=!demo;
    schedule.hidden=demo;
    setup.hidden=demo||(!offline&&(!ready||data.configured||data.running));
    preview.disabled=writing;
    tools.hidden=demo||offline;
    start.hidden=data.running;start.disabled=blocked||!data.configured;
    stop.hidden=!data.running||confirmStop;stop.disabled=blocked;
    refresh.disabled=!!request;
    notifyButton.hidden=!("Notification" in window);
    notifyButton.textContent=uiText(notify?"關閉桌面通知":"開啟桌面通知");
    confirmation.hidden=!confirmStop||!data.running||demo;
    confirmation.querySelector('[data-fleet="stop-confirm"]').disabled=blocked;
    note.textContent=uiText(!data.running&&data.machines.length?"採集已停止 · 顯示最後紀錄":
      notify?"桌面通知僅於看板開啟時顯示":"關閉看板不會停止背景採集");
    state.textContent=uiText(demo?"模擬資料 · 與現場隔離":offline?"離線工作台":stale?"資料未更新":!ready?"正在讀取":
      data.running?"背景採集中":"採集已停止");
    state.dataset.mode=demo?"demo":!stale&&data.running?"active":"idle";
    heartbeat.textContent=data.heartbeat?uiText("最近心跳 {time}",{time:time(data.heartbeat)}):"";
    d.classList.toggle("ff-paused",!demo&&(stale||!data.running));
    for(const b of inbox.querySelectorAll('[data-fleet="ack"]'))b.disabled=!demo&&blocked;
  }
  function metric(key,name,value,hint){
    const item=add(summary,"div",undefined,"ff-metric");
    add(item,"span",name);raw(item,"b",value).dataset.metric=key;add(item,"small",hint);
    return item;
  }
  function totals(list,count){
    summary.replaceChildren();summary.hidden=!list.length;
    if(!list.length)return;
    const sum=key=>list.reduce((n,m)=>n+(Number.isFinite(m[key])?m[key]:0),0);
    const known=sum("active_ms")+sum("stop_ms"),total=known+sum("gap_ms");
    const running=list.filter(m=>m.status==="running").length;
    const measured=list.filter(m=>Number.isFinite(m.qty)).length;
    metric("running","運轉機台",running+" / "+list.length,uiText("離線 {n} 台",{n:list.filter(m=>m.status==="offline").length}));
    const rate=metric("rate","全廠稼動率",pct(known?100*sum("active_ms")/known:null),
      uiText("覆蓋率 {n}",{n:pct(total?100*known/total:null)}));
    const meter=add(rate,"div",undefined,"ff-ring");
    meter.style.setProperty("--rate",(known?100*sum("active_ms")/known:0)+"%");
    metric("qty","CNC 產量增量",measured?fmt(sum("qty")):"—",uiText("有計數 {n} 台",{n:measured}));
    metric("short","短停次數",fmt(sum("short_stops")),uiText("未滿 60 秒"));
    metric("changes","換刀次數",fmt(sum("changes")),uiText("回補 {n} 筆",{n:fmt(sum("backfilled"))}));
    metric("alerts","待確認異常",fmt(count),uiText("尚未恢復 {n} 筆",{n:data.alerts.filter(a=>!a.resolved).length}));
  }
  function select(id){
    selected=id;
    for(const b of machines.querySelectorAll("[data-machine]"))b.setAttribute("aria-pressed",String(b.dataset.machine===id));
    showDetail();
  }
  function machineCard(m){
    const kind=visual(m),name=m.name||m.id;
    const card=button(machines,undefined,"machine",()=>select(m.id),"ff-machine");
    card.dataset.machine=m.id;card.dataset.status=kind;
    card.setAttribute("aria-pressed",String(m.id===selected));
    const top=add(card,"span",undefined,"ff-row");
    raw(top,"strong",name);add(top,"span",label(states,kind),"ff-pill");
    const job=add(card,"span",undefined,"ff-job");
    raw(job,"b",m.work_order);raw(job,"span",[m.code,m.tool].filter(Boolean).join(" · ")||"—");
    const progress=add(card,"span",undefined,"ff-bar");
    const total=m.active_ms+m.stop_ms+m.gap_ms;
    if(total)for(const [key,cls] of [["active_ms","run"],["stop_ms","stop"],["gap_ms","gap"]]){
      if(m[key]>0)add(progress,"i",undefined,"ff-"+cls).style.flexGrow=String(m[key]);
    }
    const count=add(card,"span",undefined,"ff-row ff-count");
    add(count,"span",uiText("稼動率 {rate}",{rate:pct(ratio(m))}));
    add(count,"span",uiText("產量 {n}",{n:fmt(m.qty)}));
    add(count,"span",uiText("換刀 {n}",{n:fmt(m.changes)}));
  }
  function alertRow(a){
    const row=add(inbox,"div",undefined,"ff-alert");
    row.dataset.alert=a.id;
    row.dataset.level=a.resolved?"ok":a.ack?"seen":a.kind==="fault"?"danger":"attention";
    const line=add(row,"div",undefined,"ff-row");
    const machine=data.machines.find(m=>m.id===a.machine||m.name===a.machine);
    const jump=button(line,undefined,"show-alert",()=>{
      if(!machine)return;
      filter="all";search.value="";selected=machine.id;render();
      const target=[...machines.children].find(n=>n.dataset.machine===selected);
      target?.scrollIntoView({block:"nearest"});target?.focus({preventScroll:true});
    },"ff-link");
    uiVerbatim(jump).textContent=machine?.name||a.machine;jump.disabled=!machine;
    raw(line,"small",time(a.at));
    add(row,"strong",alarmTitle(a));
    if(a.detail)raw(row,"p",a.detail);
    const footer=add(row,"div",undefined,"ff-row");
    if(a.resolved)add(footer,"small",uiText("已恢復 {time}",{time:time(a.resolved)}));
    else if(a.ack)add(footer,"small","已知悉 · 尚未恢復");
    else{
      add(footer,"small","待確認");
      button(footer,"知悉","ack",()=>{
        if(demo){a.ack=true;render();}
        else sync({action:"ack",id:a.id});
      });
    }
  }
  function showDetail(){
    const m=data.machines.find(m=>m.id===selected);
    const oldScroll=detail.querySelector(".ff-events")?.scrollTop||0,previous=detail.dataset.selected;
    detail.replaceChildren();detail.hidden=!m;
    if(!m)return;
    detail.dataset.selected=m.id;
    const left=add(detail,"div",undefined,"ff-facts");
    const top=add(left,"div",undefined,"ff-row");
    raw(top,"h3",m.name||m.id);
    add(top,"small",uiText("最後讀值 {time}",{time:time(m.at)}));
    const text={matched:"MES 已配對",ambiguous:"派工待核對",unavailable:"MES 連線中斷",none:"未歸批"};
    const intro=add(left,"p");add(intro,"span",label(text,m.mes));
    raw(intro,"b",m.batch);
    if(m.reason||m.alarm)raw(left,"p",[...new Set([m.alarm,m.reason].filter(Boolean))].join(" · "),"ff-reason");
    const facts=add(left,"div",undefined,"ff-values");
    for(const [name,value] of [["運轉時間",duration(m.active_ms)],["停機時間",duration(m.stop_ms)],["資料缺口",duration(m.gap_ms)],
      ["停機／短停",fmt(m.stops)+" / "+fmt(m.short_stops)],["良品增量",fmt(m.good)],["回補筆數",fmt(m.backfilled)]]){
      const item=add(facts,"div");add(item,"small",name);raw(item,"b",value);
    }
    const log=add(detail,"div",undefined,"ff-log");add(log,"h3","近期事件");
    const eventsList=add(log,"div",undefined,"ff-events");
    if(!m.events?.length)add(eventsList,"p","尚無事件。");
    for(const e of m.events??[]){
      const entry=add(eventsList,"div");entry.dataset.event=e.kind;
      raw(entry,"time",time(e.at));add(entry,"span",label(events,e.kind));raw(entry,"b",e.detail);
    }
    if(previous===m.id)eventsList.scrollTop=oldScroll;
  }
  function render(){
    const list=data.machines,open=data.alerts.filter(a=>!a.resolved&&!a.ack);
    const focused=document.activeElement,scope=focused?.closest("[data-machine],[data-alert]");
    const focusedId=scope?.dataset.machine??scope?.dataset.alert,role=focused?.dataset.fleet;
    const oldScroll=machines.scrollTop,alertScroll=inbox.scrollTop;
    totals(list,open.length);
    unresolved.textContent=uiText("{n} 筆待確認",{n:open.length});
    const rank=a=>a.resolved?2:a.ack?1:0;
    inbox.replaceChildren();
    for(const a of data.alerts.slice().sort((a,b)=>rank(a)-rank(b)))alertRow(a);
    if(!data.alerts.length)add(inbox,"p","目前沒有異常通知。");
    inbox.scrollTop=alertScroll;
    const q=search.value.trim().toLowerCase();
    const matches=list.filter(m=>{
      if(filter==="issues"&&!open.some(a=>a.machine===m.id||a.machine===m.name)&&
        !["fault","offline","stopped","unknown"].includes(visual(m))&&m.mes!=="ambiguous")return false;
      if(filter==="running"&&m.status!=="running")return false;
      return !q||[m.id,m.name,m.device,m.work_order,m.batch,m.code,m.tool].some(v=>String(v??"").toLowerCase().includes(q));
    });
    nav.hidden=!list.length;notices.hidden=!list.length&&!data.alerts.length;
    area.classList.toggle("ff-empty",!list.length&&!data.alerts.length);
    if(!matches.some(m=>m.id===selected))selected=matches[0]?.id;
    for(const [tab,key] of tabs)tab.setAttribute("aria-pressed",String(key===filter));
    machines.replaceChildren();
    for(const m of matches)machineCard(m);
    machines.scrollTop=oldScroll;
    if(!matches.length){
      const blank=add(machines,"div",undefined,"ff-blank");
      if(list.length)add(blank,"p","沒有符合條件的機台。");
      else if(!bridge){
        add(blank,"h3","離線預覽");add(blank,"p","按「看板範例」查看六台模擬機台。現場採集請啟動原生工作台。");
      }else if(ready&&!data.configured){
        add(blank,"h3","尚未設定機台");
        add(blank,"p","請先設定 factory-fleet.json，再啟動背景採集。");
      }else if(!stale)add(blank,"p",data.running||!ready?"等待機台資料":"按「啟動背景採集」開始監看。");
    }
    showDetail();controls();
    if(scope){
      const restored=[...area.querySelectorAll("[data-machine],[data-alert]")].find(n=>
        (n.dataset.machine??n.dataset.alert)===focusedId&&n.hasAttribute("data-machine")===scope.hasAttribute("data-machine"));
      const target=role==="machine"?restored:[...(restored?.querySelectorAll("button")??[])].find(n=>n.dataset.fleet===role);
      target?.focus({preventScroll:true});
    }
  }
  function switchMode(on){
    clearTimeout(timer);request?.abort();request=null;
    demo=on;writing=false;confirmStop=false;filter="all";search.value="";selected=null;
    ready=on;stale=false;notify=false;seen.clear();tell();
    data=on?factoryFleetDemo():empty();render();
    if(!on&&bridge)sync();
  }
  async function sync(change){
    if(!bridge||demo||!d.open||writing||(!change&&request))return;
    // A deliberate user action takes priority over a background poll.
    clearTimeout(timer);request?.abort();writing=!!change;
    const controller=new AbortController();request=controller;
    const deadline=setTimeout(()=>controller.abort(),12000);
    if(change)controls();
    try{
      const res=await fetch("/factory-fleet",{method:change?"POST":"GET",cache:"no-store",redirect:"error",
        headers:{"X-AxisCAM-Key":bridge.content,"Content-Type":"application/json"},signal:controller.signal,
        body:change?JSON.stringify(change):undefined});
      const next=await res.json();
      if(request!==controller||!d.open||demo)return;
      if(!res.ok||!Array.isArray(next?.machines)||!Array.isArray(next?.alerts))throw Error(next?.error||uiText("無法讀取背景採集狀態。"));
      data=next;ready=true;stale=false;
      if(change||!data.running)confirmStop=false;
      if(notify){
        for(const a of data.alerts){
          if(seen.has(a.id)||a.ack||a.resolved)continue;
          seen.add(a.id);
          try{new Notification(a.machine+" · "+alarmTitle(a),{body:a.detail,tag:"jcam-fleet-"+a.id});}
          catch{notify=false;break;}
        }
      }
      tell();render();
    }catch(e){
      if(request!==controller||!d.open||demo)return;
      stale=true;controls();
      tell(uiText("看板未更新，將自動重試。{message}",{message:controller.signal.aborted?uiText("讀取逾時"):e.message}));
    }finally{
      clearTimeout(deadline);
      if(request===controller&&d.open&&!demo){
        request=null;writing=false;controls();
        timer=setTimeout(()=>sync(),3000);
      }
    }
  }
  document.body.append(d);
  return new Promise(resolve=>{
    d.onclose=()=>{clearTimeout(timer);request?.abort();d.remove();resolve();};
    d.showModal();switchMode(false);close.focus();
  });
}
