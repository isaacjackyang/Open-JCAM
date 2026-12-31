// A batch starts explicitly or from a shop event, never from a rehearsal.
function factoryFeedbackPanel(panel,state,h){
  const {add,row,card,line,button,field,fileButton,fields,show,assess,fmt,current,tell}=h;
  const {report,demo,feedback:f,plans,choice}=state,job=report?.snapshot_sha256,data=f.data;
  if(f.error){
    const failure=card(panel,"實績庫暫時無法使用");
    line(failure,f.error,"fac-alert");
    button(failure,"重新讀取",async()=>{state.feedback=await factoryFeedbackInit(state);await assess();show(5);});
    return;
  }
  const top=card(panel);
  top.classList.add("fac-batch");
  const bar=row(top);
  add(bar,"strong","本批報工");
  if(demo)add(bar,"small","模擬資料 · 不寫入工廠實績庫");
  const download=(name,text)=>downloadText(name,text,"application/json");
  button(bar,"匯出實績庫",()=>download(demo?"Open-JCAM-demo.json":"Open-JCAM-history.json",JSON.stringify(data,null,2)));
  if(!demo)button(bar,"重新讀取",async()=>{f.data=await factoryHistoryIO();delete f.edits;await assess();show(5);});
  if(!plans[choice]?.result?.verified||!job||!report.cost?.quote){
    line(top,"請先完成方案與程式回讀。","fac-alert");
    return;
  }
  button(bar,"登錄派工與監看",async()=>{
    f.cleanup?.();
    await factoryMonitorDialog(state);
    if(!current())return;
    if(!demo)f.data=await factoryHistoryIO();
    show(5);
  }).dataset.batch="monitor";
  const active=data.drafts.find(b=>b.job===job);
  const candidate=factoryNewBatch(state,active?.id??factoryFeedbackId(),"manual");
  const signature=candidate.signature;
  if(active&&(!active.actual||!active.baseline||!active.raw)){
    line(top,"實績庫資料格式無效。","fac-alert");return;
  }
  const batch=active?structuredClone(active):candidate;
  if(active&&f.edits?.id===active.id&&f.edits.job===job){
    batch.actual=f.edits.actual;
    if(!f.edits.timer)delete batch.timer;
  }
  const a=batch.actual,local=batch.source==="manual",running=batch.timer?.since!=null;
  const redraw=async()=>{await assess();if(current())show(5);};
  let tick,timeout,controller;
  f.cleanup=()=>{
    clearInterval(tick);clearTimeout(timeout);controller?.abort();
    delete f.cleanup;
  };
  const controls=row(top);
  const persist=async(finish=false)=>{
    const copy=structuredClone(batch);
    // Validate typed values with the same rules as a machine record.
    if([...top.querySelectorAll('input[type="number"]')].some(el=>el.validity.badInput))throw Error("請核對數字格式。");
    const {entered,...actual}=copy.actual;
    factoryObservation(JSON.stringify({id:copy.id,job,finished:false,actual}),job);
    await factoryFeedbackWrite(state,d=>factoryBatchStore(d,copy,finish));
    delete f.edits;
    if(finish)f.selected=batch.id;
    show(5);
  };
  if(!active){
    button(controls,"開始計時",()=>{factoryBatchTimer(batch,true);return persist();},"primary").dataset.batch="start";
    button(controls,"手動補登",()=>{
      if(state.order.actual_min>0&&!data.batches.some(b=>b.job===job))a.minutes=state.order.actual_min;
      return persist();
    }).dataset.batch="new";
  }else{
    uiVerbatim(add(controls,"strong",batch.id));
    if(local){
      const clock=add(controls,"b");
      const display=()=>{clock.textContent=fmt(running?factoryBatchElapsed(batch.timer)/60000:a.minutes)+" min";};
      display();if(running)tick=setInterval(display,1000);
      button(controls,running?"暫停計時":"繼續計時",()=>{
        factoryBatchTimer(batch,!running);return persist();
      }).dataset.batch="timer";
    }else add(controls,"span","工廠累計讀數");
    const entry=fields(top,a,[["minutes","實際占機 min"],["qty","實際投入"],["good","良品數"]]);
    const minutes=entry.querySelector('[data-field="minutes"]');
    minutes.disabled=running;
    minutes.addEventListener("input",()=>{delete batch.timer;displayMinutes();});
    const displayMinutes=()=>{if(local)controls.querySelector("b").textContent=fmt(a.minutes)+" min";};
    const counts=row(top);
    for(const [label,good] of [["+1 良品",1],["+1 報廢",0]])
      button(counts,label,()=>{a.qty=(a.qty??0)+1;a.good=(a.good??0)+good;edit("qty","good");return persist();});
    if(batch.baseline.qty>0)button(counts,"全數合格",()=>{a.good=a.qty=a.qty??batch.baseline.qty;edit("qty","good");return persist();});
    const expenses=add(top,"details");
    add(expenses,"summary","整批費用選填 · 留白按開批資料換算");
    fields(expenses,a,[["wear","刀耗金額"],["material","材料金額"],["machine","加工金額"],["fixture","治具金額"],["extra","其他費用"]]);
    function edit(...keys){
      if(!local)a.entered=[...new Set([...(a.entered??[]),...keys])];
      f.edits=batch;
    }
    for(const grid of [entry,expenses])grid.addEventListener("input",e=>edit(e.target.dataset.field));
    if(a.tools?.length)uiVerbatim(line(expenses,a.tools.map(t=>t.id+" · "+fmt(t.minutes)+" min").join(" / ")));
    const actions=row(top);
    button(actions,"完成本批",()=>persist(true),"primary").dataset.batch="finish";
    button(actions,"保存進度",()=>persist());
    const cancel=add(top,"details");
    add(cancel,"summary","放棄未完成批次");
    button(cancel,"確認刪除本批草稿",async()=>{
      await factoryFeedbackWrite(state,d=>{d.drafts=d.drafts.filter(b=>b.id!==batch.id);});
      delete f.edits;show(5);
    });
  }
  if(!batch.eligibility)line(top,"估價或工法待補，這批僅供記錄，不納入校正。","fac-alert");
  const connect=add(top,"details");
  add(connect,"summary","工廠自動讀取與 JSON／CSV 匯入");
  uiVerbatim(line(connect,job));
  const inputs=row(connect);
  if(active&&(local||active.actual.entered?.length)){
    line(connect,"本批正在手動報工，請先結案或放棄草稿。");
  }else{
    connect.open=!!active;
    button(inputs,active?"下載實績範本":"開批並下載範本",async()=>{
      const template=factoryObservationExample(job,batch.id);
      if(!active){
        await factoryFeedbackWrite(state,d=>factoryBatchStore(d,{...batch,source:"import"},false));
        show(5);
      }
      download("Open-JCAM-batch.json",template);
    });
    const importRecord=async record=>{
      const next=active?structuredClone(active):{...batch,id:record.id,source:"import"};
      if(next.id!==record.id)throw Error("批號與進行中的工單不符。");
      next.actual=record.actual;
      const {minutes,qty,good}=next.actual;
      const finish=record.finished&&minutes>0&&qty>0&&good!=null;
      await factoryFeedbackWrite(state,d=>factoryBatchStore(d,next,finish));
      if(finish)f.selected=next.id;
      return finish;
    };
    const changed=()=>active&&JSON.stringify(active.actual)!==JSON.stringify(a);
    const checkEdits=()=>{
      if(changed())throw Error("本批有未保存的修改，請先保存進度或完成本批。");
    };
    fileButton(inputs,"匯入實績",".json,.csv",async file=>{
      checkEdits();
      if(file.size>factoryObservationLimit)throw Error("單一實績檔案上限為 2 MB。");
      const text=new TextDecoder("utf-8",{fatal:true}).decode(await file.arrayBuffer());
      const done=await importRecord(factoryObservation(text,job));
      show(5);
      return done?"已完成報工。":"已保存進度，請核對缺項。";
    }).dataset.batch="import";
    const url=field(connect,"工廠唯讀 JSON 網址",f,"url","url");
    url.autocomplete="off";url.maxLength=2048;
    line(connect,"每 5 秒讀取一次累計值，會取代本批匯入草稿。離開此頁即停止。");
    const stream=add(top,"div",undefined,"fac-stream");
    const read=button(connect,"開始自動讀取",()=>{
      checkEdits();
      for(const child of [...panel.children])child.inert=child!==top;
      for(const child of [...top.children])child.inert=child!==stream;
      const status=line(stream,"正在讀取工廠實績…");
      const stop=button(stream,"停止讀取",()=>show(5));
      let id=active?.id;
      const readNext=async()=>{
        if(!current()||!stream.isConnected)return;
        controller=new AbortController();
        const timer=setTimeout(()=>controller.abort(),15000);
        try{
          const record=await factoryObservationFetch(f.url,job,controller.signal);
          if(!current()||!stream.isConnected)return;
          if(id&&id!==record.id)throw Error("批號與進行中的工單不符。");
          id=record.id;stop.disabled=true;
          const done=await importRecord(record);
          if(!current()||!stream.isConnected)return;
          stop.disabled=false;
          if(record.finished){show(5);tell(done?"已完成報工。":"已保存進度，請核對缺項。");return;}
          const x=record.actual;
          status.textContent=id+" · "+fmt(x.minutes)+" min · "+uiText("良品 {g}／投入 {q}",{g:fmt(x.good),q:fmt(x.qty)});
          timeout=setTimeout(readNext,5000);
        }catch(e){
          if(stream.isConnected){
            const reason=controller.signal.aborted?"讀取工廠實績逾時。":e.message;
            show(5);tell(reason,true);
          }
        }finally{clearTimeout(timer);}
      };
      readNext();
      return "正在讀取工廠實績…";
    });
    read.dataset.batch="poll";
  }
  const list=data.batches.filter(b=>b.baseline&&b.actual?.sources&&
    (b.job===job||factorySamplesMatch(signature,b.signature))).reverse();
  const selected=list.find(b=>b.id===f.selected)??list.find(b=>b.job===job)??list[0];
  if(selected)factoryFeedbackComparison(panel,state,list,selected,h,redraw);
  const fit=factoryLearning(signature,data.batches,!!demo),decision=factoryDecision(data,signature,demo);
  const learn=card(panel),header=row(learn);
  learn.classList.add("fac-learn");
  add(header,"strong","相似零件校正");
  add(header,"span",uiText("可用 {n} 批 · 排除 {x} 批",{n:fit.count,x:fit.excluded}));
  if(!factorySampleValid(signature))line(learn,"缺少機台、材料或工法特徵，無法配對。","fac-alert");
  const pct=n=>Number.isFinite(n)?fmt(n*100)+"%":"—",factor=n=>n?"× "+fmt(n):"—";
  const support=(label,key)=>uiText(label)+" · "+uiText("{n} 批",{n:fit.support[key]});
  h.metrics(learn,[[support("每件變動工時","time"),factor(fit.factors.time)],
    [support("每件刀耗","wear"),factor(fit.factors.wear)],[support("預期良率","yield"),pct(fit.factors.yield)]]);
  if(fit.count){
    const error=n=>Number.isFinite(n)?(n>0?"+":"")+fmt(n)+"%":"—";
    line(learn,uiText("歷史中位差 · 每件占機 {t} · 刀耗 {w} · 良率 {y} 個百分點 · 合格件成本 {c}",
      {t:error(fit.errors.time),w:error(fit.errors.wear),y:fmt(fit.errors.yield),c:error(fit.errors.cost)}));
  }
  if(fit.excluded)line(learn,Object.entries(fit.reasons).map(([key,n])=>uiText(factoryLearningReason(key))+" × "+n).join(" · "));
  line(learn,"每項至少 3 批具名覆核後才能校正。只調整估算，不更改刀路、防撞或放行。");
  const actions=row(learn);
  field(actions,"覆核者",f,"reviewer","text");
  const decide=async enabled=>{
    const review=factoryFeedbackReview(f,true);
    await factoryFeedbackWrite(state,d=>d.decisions.push({
      id:factoryFeedbackId(),at:review.at,job,demo:!!demo,signature,enabled,review,
      samples:enabled?fit.samples:[],factors:enabled?fit.factors:{}}));
    await redraw();
  };
  const applied=report.cost.calibration;
  button(actions,"核准校正",()=>decide(true),"primary").disabled=!candidate.eligibility||fit.count<3||
    !!(applied&&JSON.stringify(decision.samples)===JSON.stringify(fit.samples));
  if(decision?.enabled)button(actions,"還原原始估算",()=>decide(false));
  button(actions,"查看批量估價",()=>show(2));
  if(applied){
    factoryCalibrationNote(learn,report.cost,h);
    line(learn,uiText("建議未稅單價 {a} → {b} 元 · 交貨 {q} 件",
      {a:factoryMoney(applied.raw.quote.offer?.unit),b:factoryMoney(report.cost.quote.offer?.unit),q:fmt(applied.good)}),"fac-ok");
  }else if(decision?.enabled)line(learn,"本單未套用校正，請核對樣本、估價範圍及本單設定。","fac-alert");
  if(decision?.review)uiVerbatim(line(learn,[decision.review.name,decision.at,decision.samples?.join(" · ")].join("  ")));
}
function factoryFeedbackReview(feedback,approved){
  const name=feedback.reviewer.trim();
  if(!name)throw Error("請填寫實績覆核者。");
  return {approved,name,at:new Date().toISOString()};
}
function factoryFeedbackComparison(panel,state,list,batch,h,redraw){
  const {card,row,add,button,line,fmt}=h,{feedback:f}=state;
  const {actual:a,baseline:b,review}=batch,box=card(panel),bar=row(box);
  box.classList.add("fac-compare");
  add(bar,"strong","開批預估與實績");
  const select=uiVerbatim(add(bar,"select"));
  select.setAttribute("aria-label",uiText("選擇批次"));
  for(const x of list)add(select,"option",x.drawing+" · "+x.id).value=x.id;
  select.value=batch.id;
  select.onchange=()=>{f.selected=select.value;h.show(5);};
  add(bar,"span",review?.approved?"已覆核":review?"已排除":"待覆核");
  const table=add(box,"table"),head=add(table,"thead"),headRow=add(head,"tr");
  for(const title of ["項目","開批預估","本批結果","差異","資料來源"])add(headRow,"th",title);
  const body=add(table,"tbody");
  const labels={rate:"按費率",estimated:"沿用估值",tools:"分刀換算",entered:"現場填寫",import:"工廠匯入",missing:"待補",timer:"本機計時"};
  const rate=x=>x.qty?100*x.good/x.qty:null;
  const estimated=Object.values(a.sources).includes("estimated");
  for(const [key,label] of [["minutes","占機 min"],["wear","刀耗"],["yield","良率"],["unit","合格件成本"],["total","整批成本"],
    ["material","材料"],["machine","加工"],["fixture","治具"],["extra","其他費用"]]){
    const tr=add(body,"tr"),percent=key==="yield",before=percent?rate(b):b[key],now=percent?rate(a):a[key];
    const money=key!=="minutes"&&!percent;
    const render=n=>Number.isFinite(n)?(money?factoryMoney(n):fmt(n)+(percent?"%":"")):"—";
    const delta=Number.isFinite(before)&&Number.isFinite(now)?now-before:null;
    add(tr,"td",label);add(tr,"td",render(before));add(tr,"td",render(now));
    const diff=add(tr,"td",delta==null?"—":(delta>0?"+":"")+(percent?uiText("{n} 個百分點",{n:fmt(delta)}):render(delta)));
    if(delta)diff.className=(percent?delta<0:delta>0)?"bad":"favorable";
    const edited=key==="yield"?["qty","good"].some(k=>a.entered?.includes(k)):a.entered?.includes(key);
    const source=a.sources[key]??(money?(now==null?"missing":estimated?"estimated":null):batch.source==="import"&&!edited?"import":"entered");
    add(tr,"td",key==="minutes"&&batch.timer?labels.timer:source?labels[source]:uiText("換算"));
  }
  const foot=row(box);
  add(foot,"span",uiText("良品 {g}／投入 {q}",{g:a.good,q:a.qty}));
  if(review?.at)uiVerbatim(add(foot,"span",review.name+" · "+String(review.at).slice(0,10)));
  button(foot,review?.approved?"排除此批":"覆核此批",async()=>{
    const decision=factoryFeedbackReview(f,!review?.approved);
    await factoryFeedbackWrite(state,d=>{d.batches.find(x=>x.id===batch.id).review=decision;});
    await redraw();
  }).disabled=!batch.eligibility;
  const deviation=factoryBatchDeviation(batch);
  if(deviation)line(box,uiText("合格件成本絕對誤差 · 原估 {a} 元 · 校正後 {b} 元",{
    a:factoryMoney(deviation.raw),b:factoryMoney(deviation.adjusted)}),deviation.adjusted<=deviation.raw?"fac-ok":"fac-alert");
  const details=add(box,"details");
  add(details,"summary","材料、加工、治具及其他費用");
  const rows=[...body.children].slice(5);
  const detail=add(details,"table");
  detail.append(head.cloneNode(true),...rows);
  if(a.wear_source==="estimated")line(details,"缺少完整分刀時間或刀價壽命，沿用估值的刀耗不參與校正。","fac-alert");
  if(Array.isArray(a.tools)&&a.tools.length){
    add(details,"h4","分刀切削與刀耗換算");
    line(details,"按實際投入量比較。已填整批刀耗時，分刀金額僅供核對。");
    const table=add(details,"table"),header=add(table,"tr");
    for(const title of ["刀具","預估 min","切削 min","差異 min","換算金額"])add(header,"th",title);
    const tools=new Map((b.tools??[]).map(t=>[t.id,t]));
    for(const t of a.tools){
      const rate=tools.get(t.id),tr=add(table,"tr");
      const before=Number.isFinite(rate?.minutes)?rate.minutes*a.qty:null;
      const amount=Number.isFinite(rate?.tool_price)&&rate.life_min>0?t.minutes*rate.tool_price/rate.life_min:null;
      uiVerbatim(add(tr,"td",t.id));add(tr,"td",fmt(before));add(tr,"td",fmt(t.minutes));
      add(tr,"td",before==null?"—":fmt(t.minutes-before));add(tr,"td",factoryMoney(amount));
    }
  }
  uiVerbatim(line(details,[batch.drawing,batch.revision,batch.material,batch.machine,batch.at,a.finished_at].join(" · ")));
}
