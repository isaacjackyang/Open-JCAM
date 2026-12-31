// The shop ledger has no release path. Only reviewed, similar batches can
// supply bounded economic factors, and every batch retains both estimates.
async function factoryFeedbackInit(state){
  const feedback={data:{revision:0,drafts:[],batches:[],decisions:[]},reviewer:"",url:""};
  if(!state.demo){
    try{feedback.data=await factoryHistoryIO();}
    catch(e){feedback.error=e.message;}
  }
  return feedback;
}
function factoryDecision(data,signature,demo){
  return data.decisions.findLast(d=>d.demo===!!demo&&factorySamplesMatch(signature,d.signature));
}
function factoryCalibration(state,route){
  const data=state.feedback?.data;
  if(!data||state.order.uncalibrated)return null;
  const signature=factorySampleSignature(state,route),d=factoryDecision(data,signature,state.demo);
  if(!d?.enabled||d.review?.approved!==true||!d.review.name?.trim?.()||
      !Number.isFinite(Date.parse(d.review.at))||!Array.isArray(d.samples)||d.samples.length<3)return null;
  // Recheck membership against this specific part. Similarity isn't transitive.
  const ids=new Set(d.samples);
  const fit=factoryLearning(signature,data.batches.filter(b=>ids.has(b.id)),!!state.demo);
  if(fit.count!==d.samples.length||!fit.factors.time||!fit.factors.yield)return null;
  return {...fit.factors,samples:fit.samples,reviewer:d.review.name,approved:true};
}
function factoryFeedbackId(){
  return "JC-"+Date.now().toString(36).toUpperCase()+"-"+crypto.randomUUID().slice(0,8);
}
function factoryBatchEstimate(cost,order){
  const q=cost?.quote??{},cal=cost?.calibration;
  return {qty:cal?.qty??order.qty,good:order.good_qty,
    minutes:cost?.total_s==null?null:cost.total_s/60,setup_min:order.setup_min,rate:order.rate,
    material:q.material_batch,machine:q.machine_batch,wear:q.wear_batch,fixture:q.fixture_batch,extra:q.extra_batch,
    total:cost?.total,unit:cost?.unit,price:order.price,offer:q.offer?.unit,
    tools:(q.tools??[]).map(({id,minutes,tool_price,life_min})=>({id,minutes,tool_price,life_min})),
    ...(cal?{adjustment:{time:cal.time,wear:cal.wear,yield:cal.yield,samples:cal.samples,reviewer:cal.reviewer}}:{})};
}
function factoryNewBatch(state,id,source){
  const {report,meta,order,source:project,demo,choice,plans}=state;
  const job=report?.snapshot_sha256,cost=report?.cost;
  const signature=factorySampleSignature(state,plans[choice]);
  if(!/^[0-9a-f]{64}$/.test(job)||!plans[choice]?.result?.verified||!cost?.quote)
    throw Error("請先完成方案與程式回讀。");
  const baseline=factoryBatchEstimate(cost,order),raw=factoryBatchEstimate(cost.calibration?.raw??cost,order);
  return {id:factoryObservationId(id),job,at:new Date().toISOString(),demo:!!demo,source,
    drawing:meta.drawing,revision:meta.revision,material:meta.material,machine:project.machine?.model??"",
    signature:signature??{},baseline,raw,actual:{},eligibility:!!(signature&&cost.quote.eligible&&
      report.strategies?.rows?.[choice]?.eligible&&meta.drawing.trim()&&meta.revision.trim()&&baseline.total>0)};
}
function factoryBatchElapsed(timer,now=Date.now()){
  return (timer?.elapsed_ms??0)+(timer?.since!=null?Math.max(0,now-timer.since):0);
}
function factoryBatchTimer(batch,running,now=Date.now()){
  const elapsed_ms=batch.timer?factoryBatchElapsed(batch.timer,now):(batch.actual.minutes??0)*60000;
  batch.timer={elapsed_ms,since:running?now:null};
  batch.actual.minutes=elapsed_ms/60000||null;
}
function factoryBatchDeviation({raw,baseline,actual}){
  if(!baseline?.adjustment||![raw?.unit,baseline.unit,actual?.unit].every(Number.isFinite)||
     Object.values(actual.sources??{}).includes("estimated"))return null;
  return {raw:Math.abs(actual.unit-raw.unit),adjusted:Math.abs(actual.unit-baseline.unit)};
}
function factoryBatchActual(base,observation,source){
  const {qty,good,minutes,tools}=observation;
  if(!Number.isInteger(qty)||qty<1||qty>1e7||!Number.isInteger(good)||good<0||good>qty||
      !Number.isFinite(minutes)||minutes<=0||minutes>1e12)
    throw Error("請核對本批占機分鐘、投入數與良品數。");
  const sources={},actual={qty,good,minutes,sources};
  const entered=observation.entered??[];
  if(entered.length)actual.entered=entered;
  const amount=n=>Number.isFinite(n)&&n>=0&&n<=1e12;
  const perBlank=k=>base.qty>0&&amount(base[k])?base[k]*qty/base.qty:null;
  const fallback={machine:amount(base.rate)?minutes*base.rate/60:null,material:perBlank("material"),
    wear:perBlank("wear"),fixture:base.fixture,extra:base.extra};
  if(tools?.length){
    actual.tools=tools;
    const rates=new Map(base.tools.map(t=>[t.id,t]));
    let time=0,wear=0,complete=tools.length===rates.size;
    for(const t of tools){
      const rate=rates.get(t.id);
      if(!amount(t.minutes))throw Error("分刀切削分鐘無效。");
      time+=t.minutes;
      if(!rate||!amount(rate.tool_price)||!amount(rate.life_min)||!rate.life_min)complete=false;
      else wear+=t.minutes*rate.tool_price/rate.life_min;
      rates.delete(t.id);
    }
    if(time>minutes*(1+1e-12))throw Error("分刀切削時間超過整批占機時間。");
    if(complete&&!rates.size&&amount(wear)){fallback.wear=wear;sources.wear="tools";}
  }
  for(const [k,value] of Object.entries(fallback)){
    if(observation[k]!=null){
      if(!amount(observation[k]))throw Error("請輸入有效的整批費用。");
      actual[k]=observation[k];sources[k]=source==="import"&&!entered.includes(k)?"import":"entered";
    }else{
      actual[k]=amount(value)?value:null;
      sources[k]=actual[k]==null?"missing":sources[k]??(k==="machine"?"rate":"estimated");
    }
  }
  actual.wear_source=sources.wear;
  const values=Object.keys(fallback).map(k=>actual[k]);
  actual.total=values.every(amount)?values.reduce((a,b)=>a+b,0):null;
  actual.unit=good&&actual.total!=null?actual.total/good:null;
  return actual;
}
function factoryBatchStore(data,batch,finish){
  if(data.batches.some(b=>b.id===batch.id))throw Error("已結案的批號不能重複報工。");
  if(data.drafts.some(b=>(b.job===batch.job)!==(b.id===batch.id)))
    throw Error("批號與進行中的工單不符。");
  const draft=data.drafts.find(b=>b.id===batch.id);
  if(draft){
    // The current order may have been repriced since the first observation.
    const {timer,actual}=batch;
    batch={...draft,actual};
    if(timer)batch.timer=timer;
    else delete batch.timer;
  }
  if(finish){
    if(batch.timer?.since!=null)factoryBatchTimer(batch,false);
    batch.actual={...factoryBatchActual(batch.baseline,batch.actual,batch.source),finished_at:new Date().toISOString()};
    data.batches.push(batch);
  }
  data.drafts=data.drafts.filter(b=>b.id!==batch.id);
  if(!finish)data.drafts.push(batch);
}
async function factoryFeedbackWrite(state,edit){
  const f=state.feedback,data=structuredClone(f.data);
  edit(data);
  if(state.demo){data.revision++;f.data=data;}
  else f.data=await factoryHistoryIO(data);
}
function factoryFeedbackDemo(state){
  for(let i=0;i<3;i++){
    const batch=factoryNewBatch(state,"DEMO-0"+(i+1),"import");
    batch.actual={qty:100,good:96-i,minutes:315+5*i,wear:145+5*i,material:3800,fixture:400,extra:500};
    batch.review={approved:true,name:"DEMO",at:batch.at};
    factoryBatchStore(state.feedback.data,batch,true);
  }
  state.feedback.reviewer="DEMO";
}
function factoryCalibrationNote(to,cost,{line,fmt}){
  const c=cost?.calibration;
  if(!c)return;
  const note=line(to,uiText("依 {n} 批校正 · 投料 {qty} 件 · 占機 {old} → {now} 分鐘 · 刀耗 ×{wear} · 整批 {a} → {b} 元",
    {n:c.samples,qty:c.qty,old:fmt(c.raw.total_s/60),now:fmt(cost.total_s/60),wear:fmt(c.wear),
      a:factoryMoney(c.raw.total),b:factoryMoney(cost.total)}),"fac-correction");
  note.dataset.calibrated=c.samples;
}
