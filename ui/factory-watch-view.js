// P8 preflight, common display for the read-only station and training cases.
function factoryWatchOverview(p,state,ctx){
  const {add,button,show}=ctx.view,w=ctx.watch;
  const top=add(p,"div",undefined,"fw-links");
  const history=factoryImproveSummary(state,ctx);
  const quick=[
    ["watch","現場防護",ctx.demo?(w.practiceBlocked?"演練異常":"四種異常演練"):factoryWatchFresh(ctx)?"資料待覆核":"現場資料待查"],
    ["cam","進階特徵",String(ctx.cam.recognition?.features?.length??0)+" "+uiText("項")],
    ["twin","快移與殘料",String(ctx.collision?.rapid?.moves??"—")+" "+uiText("段")],
    ["improve","改善方案",uiText("相似工件 {n} 件",{n:history.matches})]];
  for(const [key,title,value] of quick){
    const b=button(top,"","p8-"+key,()=>show(key));
    add(b,"strong",title);add(b,"span",value);
  }
}
function factoryWatchPanel(host,state,ctx){
  const {section,table,add,raw,bar,button,upload,show}=ctx.view;
  const w=ctx.watch,demo=ctx.demo,r=w.report,active=demo||w.sample===ctx.actual;
  const obs=active?w.observation:null,policy=w.policy??w.config?.policy;
  const ok=demo?r?.status==="review":factoryWatchFresh(ctx);
  const issues=demo?(r?.issues??[]).map(e=>e.message):factoryWatchIssues(ctx);
  const first=section(host,demo?"現場異常演練":"目前選中的程式與裝夾");
  if(demo){
    add(first,"p","使用獨立的模擬快照練習攔截錯誤。相符情境不會解除原工單的刀補差異。");
    const buttons=bar(first);
    for(const [k,t] of [["wrong","錯程式與補正"],["fixture","裝反與墊塊錯誤"],["break","斷刀與負荷過高"],["restart","中斷後重啟"],["clear","相符狀態"]])
      button(buttons,t,"watch-"+k,()=>ctx.practice(k),k==="clear"?"fp-primary":"");
  }else{
    add(first,"p","從設備、工單和實刀帶入條件範本。由工程端填入核准的上限、補正號和各面防呆特徵，現場只讀取回傳資料。");
    const line=bar(first);
    button(line,"下載條件範本","watch-template",()=>{
      factoryProveCheckProfile(ctx.profile,ctx.base);
      if(!ctx.plan||!ctx.expected.programs.length)throw Error("尚未產生完整分面回讀。");
      downloadText("station-policy.json",JSON.stringify(factoryWatchTemplate(state,ctx),null,2),"application/json");
    });
    upload(line,"匯入核准條件","watch-policy",text=>ctx.configure(JSON.parse(text)));
    upload(line,"匯入現場狀態","watch-file",text=>ctx.readWatch(JSON.parse(text)));
    button(line,"讀取現場狀態","watch-read",()=>ctx.readWatch(),"fp-primary");
    button(line,"程式比對","watch-compare",()=>show("verify"));
    if(policy)raw(first,"p",[policy.machine,policy.revision,policy.controller,policy.firmware,policy.fixture].join("  /  "));
  }
  const status=add(first,"div",undefined,"fw-result");status.dataset.prove="watch-result";
  status.dataset.status=ok?"review":issues.length?"blocked":"pending";
  add(status,"strong",ok?"本次比對相符，仍須廠內覆核":issues.length?"停止引導，請排除以下問題":"選擇一個情境查看差異");
  for(const issue of issues)add(status,"div",issue);
  if(!demo&&ctx.stationError)add(status,"div",ctx.stationError);
  if(obs&&r){
    const p=ctx.expected.programs.find(p=>p.id===r.side),op=p?.ops.find(o=>o.id===obs.op);
    const t=policy.tools.find(t=>t.id===op?.tool),s=policy.sides.find(s=>s.id===r.side);
    const planned=ctx.expected.tools.find(t=>t.id===op?.tool);
    const text=v=>v==null?"—":Array.isArray(v)?v.join(" × "):v;
    const grid=add(host,"div",undefined,"fp-grid");
    const left=section(grid,"程式、主軸與刀具");
    const time=new Date(r.cursor.at).toLocaleTimeString();
    raw(left,"p",[r.side,obs.op,obs.mode,time,"#"+r.cursor.sequence].join("   /   "));
    table(left,"watch-tools",["核對項目","計畫","現場"],[
      [uiText("程式"),p?.name,obs.program],[uiText("刀號"),op?.tool,obs.tool],
      ["H / D",t?.h+" / "+t?.d,obs.h+" / "+obs.d],["WCS","G"+p?.wcs,"G"+obs.wcs],
      [uiText("原點 mm"),text(p?.origin_mm),text(obs.origin_mm)],
      [uiText("總長 mm"),planned?.length_mm,obs.measured_length_mm],
      [uiText("峰值負荷 %"),t?.max_load_pct,obs.peak_load_pct]]);
    const meter=add(left,"div",undefined,"fw-meter"),fill=add(meter,"i");
    fill.style.width=Math.max(0,Math.min(100,100*obs.peak_load_pct/(r.limit_pct||100)))+"%";
    if(obs.peak_load_pct>r.limit_pct)fill.classList.add("over");
    const right=section(grid,"方向、墊塊與承靠");
    const q=obs.probe;
    table(right,"watch-dimensions",["核對項目","計畫","現場"],[
      [uiText("素材 mm"),text(s?.stock_mm),text(q.stock_mm)],
      [uiText("防呆點 mm"),text(s?.mark_mm),text(q.mark_mm)],
      [uiText("左墊塊 mm"),text(s?.supports_mm[0]),text(q.supports_mm[0])],
      [uiText("右墊塊 mm"),text(s?.supports_mm[1]),text(q.supports_mm[1])],
      [uiText("角度上限 °"),s?.max_angle_deg,q.angle_deg],[uiText("間隙上限 mm"),s?.max_gap_mm,q.gap_mm],
      [uiText("貼合"),uiText("是"),uiText(q.seated?"是":"否")]]);
    add(right,"p","中斷、負荷超限或斷刀須由授權人員獨立覆核。工作台不會啟動設備或推算續跑行號。");
    button(bar(right),"查看防撞範圍","watch-coverage",()=>show("twin"));
  }
  const log=section(host,"近期核對紀錄");
  add(log,"p","僅保留本次視窗最近 60 筆。狀態比對無法取代機台防護，未接收的變化無法判斷。");
  table(log,"watch-events",["時間","序號","面","工序","狀態","差異"],w.events.map(e=>[
    new Date(e.at).toLocaleTimeString(),e.sequence,e.side,e.op,e.hold?uiText("暫停"):e.status,e.issues.join(" · ")]));
}
