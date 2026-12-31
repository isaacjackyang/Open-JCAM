function factoryMonitorDemo(){
  const original=factoryCncFrame(FACTORY_CNC_DEMO),orders=factoryMesOrders(FACTORY_MES_DEMO);
  const station=factoryMonitorStation(original,true);
  const start=Date.parse(original.at);
  // Exercise the live interval processor, including a missing three-minute
  // window, with simulated readings. No wall clock or shop writes.
  let active=0;
  for(let sec=0;sec<=3600;sec+=10){
    const min=sec/60;
    if(min>32&&min<35)continue;
    const wait=min>=12&&min<17,fault=min>=43&&min<50;
    const frame={...original,at:new Date(start+sec*1000).toISOString(),seq:113+sec,
      tool:min<17?"T1":min<50?"T2":"T3",execution:wait?"READY":fault?"INTERRUPTED":"ACTIVE",
      alarm:fault?"AL-204":null,qty:original.qty+Math.floor(active/150),good:original.good+Math.floor(active/150)};
    orders[0].reason=wait?uiText("等待材料"):null;
    orders[0].actual={qty:Math.floor(active/150),good:Math.max(0,Math.floor(active/150)-1)};
    factoryMonitorObserve(station,frame,factoryMonitorPair([],orders,frame),{now:Date.parse(frame.at)});
    if(!wait&&!fault&&(min<32||min>=35))active+=10;
  }
  return station;
}
function factoryMonitorElement(parent,tag,text,cls){
  const n=el(tag,text,cls);parent.append(n);return n;
}
function factoryMonitorClock(ms){
  const seconds=Math.floor(ms/1000);
  return [Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60].map(n=>String(n).padStart(2,"0")).join(":");
}
function factoryMonitorRender(parent,station,onCause){
  const add=factoryMonitorElement;
  parent.replaceChildren();
  if(!station?.last){
    const empty=add(parent,"section",undefined,"fm-empty");
    add(empty,"h3","等待機台資料");
    add(empty,"p","連線後會自動比對機台、工單與程式。也可以先看一小時的監看範例。");
    return;
  }
  const {last,stats,segments}=station,batch=station.batches.find(b=>b.id===last.batch);
  const {rate,coverage}=factoryMonitorRate(stats),pct=n=>Number.isFinite(n)?n.toFixed(1)+"%":"—";
  const number=n=>Number.isFinite(n)?n.toLocaleString("en-US"):"—";
  const clock=ms=>new Date(ms).toLocaleTimeString("en-GB",{hourCycle:"h23"});
  const time=ms=>station.demo?new Date(ms).toISOString().slice(11,19):clock(ms);
  const label=state=>uiText(({active:"運轉",stop:"停機",gap:"未知"})[state]);
  const item=(host,key,title,value,note)=>{
    const cell=add(host,"div");cell.dataset.metric=key;
    add(cell,"span",title);uiVerbatim(add(cell,"b",value||"—"));
    if(note)add(cell,"small",note);
    return cell;
  };
  const header=add(parent,"section",undefined,"fm-machine");
  const machine=add(header,"div");
  add(machine,"span",station.demo?"模擬機台":"機台");
  uiVerbatim(add(machine,"b",station.device));
  add(machine,"small",label(last.state)+" · "+last.execution,"fm-"+last.state);
  item(header,"order","目前工單",last.workOrder,last.batch||uiText("未歸批"));
  item(header,"code","加工程式",last.code,last.digest?last.digest.slice(0,12):uiText("待核對"));
  item(header,"tool","目前刀號",last.tool,last.mode??"—");
  item(header,"pieces","MES 良品／投入",number(batch?.good)+" / "+number(batch?.qty),
    !batch?uiText("尚無配對"):batch.posted?uiText("已完成報工。"):batch.finished?uiText("已回報完工"):batch.bound?uiText("已登錄派工"):uiText("僅監看 · 未登錄"));
  const overview=add(parent,"section",undefined,"fm-overview");
  const ring=add(overview,"div",undefined,"fm-ring");
  ring.style.setProperty("--rate",(rate??0)+"%");
  const inner=add(ring,"div");
  add(inner,"span","機台稼動率");add(inner,"b",pct(rate)).dataset.metric="rate";
  const totals=add(overview,"div",undefined,"fm-totals");
  item(totals,"active","運轉時間",factoryMonitorClock(stats.active),uiText("依 CNC 執行狀態"));
  item(totals,"stop","停機時間",factoryMonitorClock(stats.stop),uiText("不含缺訊"));
  item(totals,"gap","資料缺口",factoryMonitorClock(stats.gap),uiText("覆蓋率 {n}",{n:pct(coverage)}));
  item(totals,"changes","換刀次數",number(stats.changes),uiText("依刀號變更"));
  item(totals,"qty","CNC 產量增量",number(stats.qty),uiText("計數回退 {n} 次",{n:stats.resets}));
  item(totals,"batch","本批運轉",batch?factoryMonitorClock(batch.stats.active):"—",uiText("僅計已配對時段"));
  const timeline=add(parent,"section",undefined,"fm-timeline");
  const bar=add(timeline,"div",undefined,"fm-heading");
  add(bar,"h3","本段機台紀錄");
  for(const key of ["active","stop","gap"])add(bar,"span",label(key),"fm-key fm-"+key);
  const track=add(timeline,"div",undefined,"fm-track");
  const reason=s=>s.cause||s.tag||uiText("待補原因");
  for(const s of segments){
    const part=add(track,"i",undefined,"fm-"+s.state);
    part.style.flexGrow=String(s.to-s.from);
    part.title=[time(s.from)+" – "+time(s.to),label(s.state),s.state==="stop"?reason(s):s.tool].filter(Boolean).join(" · ");
  }
  const ends=add(timeline,"div",undefined,"fm-ends");
  add(ends,"span",time(Date.parse(station.at)));add(ends,"span","稼動率 ＝ 運轉 ÷（運轉 ＋ 停機）");add(ends,"span",time(last.at));
  const columns=add(parent,"div",undefined,"fm-columns"),reasons=add(columns,"section");
  add(reasons,"h3","停機原因");
  const stops=segments.filter(s=>s.state==="stop"),byCause=new Map();
  for(const s of stops)byCause.set(reason(s),(byCause.get(reason(s))??0)+s.to-s.from);
  for(const [name,duration] of [...byCause].sort((a,b)=>b[1]-a[1])){
    const line=add(reasons,"div",undefined,"fm-cause");
    uiVerbatim(add(line,"b",name));add(line,"span",factoryMonitorClock(duration));
    const progress=add(line,"progress");progress.max=stats.stop;progress.value=duration;
  }
  if(!stops.length)add(reasons,"p","尚未觀測到停機時段。");
  const missing=stops.filter(s=>!s.cause);
  for(const s of missing.slice().reverse()){
    const line=add(reasons,"label",undefined,"fm-tag");
    add(line,"span",time(s.from)+" · "+s.execution);
    const box=add(line,"select");
    for(const name of ["","等待材料","換線架機","量測檢查","換刀調整","保養維修","休息","其他"]){
      const option=add(box,"option",name||"選擇停機原因");option.value=name;
    }
    box.value=s.tag||"";box.onchange=()=>onCause(s.from,box.value);
  }
  const history=add(columns,"section");
  add(history,"h3","加工與換刀紀錄");
  const table=add(history,"table"),head=add(table,"thead"),title=add(head,"tr"),body=add(table,"tbody");
  for(const t of ["開始","工單／程式","狀態","刀號","持續時間","產量"])add(title,"th",t);
  for(const s of segments.slice(-150).reverse()){
    const tr=add(body,"tr");
    add(tr,"td",time(s.from));
    const job=add(tr,"td");uiVerbatim(add(job,"b",s.workOrder??"—"));uiVerbatim(add(job,"small",s.code||"—"));
    const status=add(tr,"td",label(s.state),"fm-"+s.state);
    if(s.state==="stop")uiVerbatim(add(status,"small",reason(s)));
    uiVerbatim(add(tr,"td",s.nextTool?s.tool+" → "+s.nextTool:s.tool??"—"));
    add(tr,"td",factoryMonitorClock(s.to-s.from));add(tr,"td",s.qty?"+"+s.qty:"—");
  }
  if(segments.length>150)add(history,"p","畫面顯示最近 150 段，完整紀錄可匯出。");
}
