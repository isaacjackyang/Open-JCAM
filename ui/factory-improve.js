// Shop-improvement desk. All trial plans are disposable. Neither the
// comparison nor local observations are inputs to any release check.
function factoryImproveOptions(state){
  const rows=[];
  for(const [index,route] of (state.plans??[]).entries()){
    if(index!==state.choice&&route.key&&route.result?.verified)
      rows.push({kind:"route",index,route,action:{routeKey:route.key}});
  }
  if(state.blank?.kind==="box"){
    const current=factoryVisePreset(state.vise,state.guard);
    const kits=factorySetupOptions(state).options.filter(r=>r.preset&&!r.rotated&&!r.issue&&r.support&&r.preset.id!==current?.id);
    for(const kit of kits.slice(0,3))rows.push({kind:"vise",kit,action:{vise:kit.preset,routeKey:state.plans?.[state.choice]?.key}});
  }
  return rows;
}

// Same cutter geometry only. Availability and a narrower envelope are filters,
// not proof of reach or clearance. Keep aliases and other slots out of trials.
function factoryImproveTools(state,ctx){
  const tools=state.source?.tools??[],route=state.plans?.[state.choice];
  const used=new Set(route?.result?.programs?.flatMap(p=>p.ops?.map(o=>o.tool)??[])??[]);
  const geometry=["cutter_type","diameter_mm","corner_radius_mm","point_angle_deg","handedness"];
  const dimensions=["diameter_mm","flute_mm","stickout_mm","holder_diameter_mm","holder_length_mm","shank_diameter_mm"];
  const fits=t=>dimensions.every(k=>Number.isFinite(t[k])&&t[k]>0)&&t.flute_mm<=t.stickout_mm;
  const out=[];
  for(const id of used){
    const tool=tools.find(t=>t.id===id),need=ctx.tools?.find(t=>t.id===id)?.usage;
    if(!tool?.cutter_type||!fits(tool)||tools.some(t=>t!==tool&&(t.id===id||t.slot===tool.slot)))continue;
    if(tool.cutter_type==="tap"&&(!["left","right"].includes(tool.handedness)||
       !Number.isFinite(tool.special?.pitch_mm)||tool.special.pitch_mm<=0))continue;
    for(const t of tools){
      if(!t.id||!Number.isInteger(t.slot)||used.has(t.id)||!fits(t)||!geometry.every(k=>t[k]===tool[k])||
         t.special?.pitch_mm!==tool.special?.pitch_mm||t.flute_mm<tool.flute_mm||
         t.stickout_mm<tool.stickout_mm||t.shank_diameter_mm>tool.shank_diameter_mm||
         t.holder_diameter_mm>tool.holder_diameter_mm||!Number.isFinite(need)||need<=0||
         !Number.isFinite(t.remaining_min)||t.remaining_min<need||
         tools.some(v=>v!==t&&(v.slot===t.slot||v.id===t.id)))continue;
      out.push({kind:"tool",old:tool,spare:t,need});
    }
  }
  return out.sort((a,b)=>Number(b.old.id===ctx.collision?.first?.tool)-Number(a.old.id===ctx.collision?.first?.tool)||
    a.spare.holder_diameter_mm-b.spare.holder_diameter_mm||a.spare.stickout_mm-b.spare.stickout_mm).slice(0,3);
}

function factoryImproveEconomics(row,base,changedHardware=false){
  const n=v=>Number.isFinite(v)&&v>=0?v:null;
  const diff=(a,b)=>a!=null&&b!=null?a-b:null;
  const seconds=n(row?.cycle_s),cost=changedHardware?null:n(row?.cost?.total);
  return {seconds,cost,delta_s:diff(seconds,n(base?.cycle_s)),delta_cost:diff(cost,n(base?.cost?.total))};
}
function factoryImproveRank(rows){
  const grade=r=>r.status==="review"?0:r.status==="unknown"?1:2;
  return [...rows].sort((a,b)=>grade(a)-grade(b)||
    Number(!!b.action)-Number(!!a.action)||(a.cost??Infinity)-(b.cost??Infinity)||
    (a.seconds??Infinity)-(b.seconds??Infinity)||(b.clearance??-Infinity)-(a.clearance??-Infinity));
}
async function factoryImproveTrial(state,option){
  const base=state.plans?.[state.choice],row={option,route:option.route,status:"unknown",reasons:[]};
  try{
    if(!base||state.library?.pending)throw Error("請先完成方案並儲存設備修改。");
    const trial={...state,report:null,choice:0,quoteScopeConfirmed:false};
    let route=option.route;
    if(option.kind!=="route"){
      const b=trial.blank=structuredClone(state.blank);
      trial.vise=structuredClone(state.vise);trial.guard=structuredClone(state.guard);
      if(option.kind==="vise"){
        factorySelectVise(trial.vise,trial.guard,option.kit.preset);
        trial.selectedPair="";
        const {issue,support}=trial.holding=factoryHolding(b,trial.scan,trial.vise,"",trial.guard);
        if(issue||!support)throw Error(issue||"請核對墊塊。");
        b.support=support;b.grip=support.grip;
        const gap=Math.max(1,(trial.guard.warning_mm??1)+.5);
        b.profile_gap_mm=((!trial.demo||trial.demo==="floor")&&b.thickness+b.allowance>2*b.grip+2*gap+.2)?gap:1;
      }
      const source=factoryStockSource(trial);
      if(!trial.meta?.material?.trim())throw Error("加工範圍或工序尚待核對。");
      source.material_id=trial.meta.material;
      if(option.kind==="tool"){
        source.tools=[option.spare,...source.tools.filter(t=>t.id!==option.old.id&&t.id!==option.spare.id)];
      }
      const routes=factoryRoutes(trial.scan,trial.groups,b).routes;
      route=routes.find(r=>r.key===base.key.replace(/-spot$/,""));
      if(!route)throw Error("替代方案與原工序不符。");
      route.grouped=!!base.grouped;route.key=base.key;
      route.result=await factoryProgram(source,trial.cad,route.setups,trial.guard,true,
        {grouped:route.grouped,sample:trial.profitDemo&&!trial.library?.manual});
      if(option.kind==="tool"&&!route.result.programs.some(p=>p.ops.some(o=>o.tool===option.spare.id)))
        throw Error("重新規劃未採用備刀。");
    }
    trial.plans=[route];row.route=route;
    const guard=factoryGuardRoute(route);
    const clearances=route.result.programs.map(p=>p.guard?.closest?.clearance_mm);
    if(clearances.length&&clearances.every(Number.isFinite))row.clearance=Math.min(...clearances);
    const collision=row.collision=await factoryProveCollision(trial);
    row.reasons.push(...collision.reasons);
    if(["collision","near"].includes(guard)||collision.status==="blocked"){
      row.status="blocked";row.reasons.push("仍有干涉或近接。");
    }else if(guard!=="clear"||collision.status!=="review"||!route.result.verified||
        route.result.virtual_tools?.length||route.result.inferred_setups?.length||route.result.inferred_stock)
      row.reasons.push("幾何、實刀或回讀範圍未完整。");
    else if(option.kind==="vise"&&!trial.blank.support?.stock)
      row.reasons.push("墊塊為理論尺寸，請先確認庫存。");
    else row.status="review";
    const input=factoryStrategyInput(trial);
    const report=await engineCall("factory-order",{order:trial.order,...input});
    const stats=report.strategies?.rows?.[0];
    Object.assign(row,factoryImproveEconomics(stats,state.report?.strategies?.rows?.[state.choice],option.kind!=="route"));
    if(!stats?.eligible||input.complete_intent===false){
      if(row.status==="review")row.status="unknown";
      row.reasons.push("加工範圍或工序尚待核對。");
    }
    if(row.status==="review"&&option.action)row.action=option.action;
  }catch(e){
    if(e.diagnostic?.guard?.status==="collision")row.status="blocked";
    else if(row.status==="review")row.status="unknown";
    row.reasons.push(e.message);
  }
  return row;
}

const factoryImproveKey="open-jcam.factory.improve.v1";
const factoryImproveCommon=["type","environment","lot","drawing","revision","material","machine","date"];
const factoryImproveMeasure=["hardware","controller","firmware","station_post","fixture","program","point","gauge","low_mm","high_mm","piece","value_mm"];
const factoryImprovePart=["machine_key","post","stock","width","height","thickness","qty","features","process","setups","good","minutes","cost"];
const factoryImproveNumbers=["low_mm","high_mm","piece","value_mm","width","height","thickness","qty","good","minutes","cost"];
const factoryImproveCols=[...factoryImproveCommon,...factoryImproveMeasure,...factoryImprovePart];

function factoryImproveSignature(r){
  return {v:1,machine:r.machine_key,material:r.material,post:r.post,stock:r.stock,
    dimensions:[r.width,r.height,r.thickness],qty:r.qty,process:r.process,setups:r.setups,
    features:r.features==="none"?[]:r.features.split("/").map(Number)};
}
function factoryImproveNormalize(record,demo){
  const fail=()=>{throw Error("請核對資料來源、識別欄、量測上下限及實績數值。");};
  if(!record||!["part","measure"].includes(record.type)||record.environment!==(demo?"demo":"shop"))fail();
  const keys=factoryImproveCommon.concat(record.type==="part"?factoryImprovePart:factoryImproveMeasure),r={};
  if(Object.keys(record).length!==keys.length)fail();
  for(const k of keys){
    if(!Object.hasOwn(record,k))fail();
    const v=r[k]=record[k];
    if(factoryImproveNumbers.includes(k)){
      if(!Number.isFinite(v)||v<0||v>(k==="cost"?1e12:1e7))fail();
    }else if(typeof v!=="string"||!v||v.length>320||v.trim()!==v||
      /^[=+\-@＝＋－＠]|[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u.test(v))fail();
  }
  if(!/^\d{4}-\d{2}-\d{2}$/.test(r.date)||!Number.isFinite(Date.parse(r.date))||
    new Date(r.date).toISOString().slice(0,10)!==r.date)fail();
  if(r.type==="part"){
    if(!Number.isInteger(r.good)||r.good>r.qty||r.minutes<=0||r.cost<=0||
       !/^(?:none|[1-9]\d*(?:\/[1-9]\d*)*)$/.test(r.features)||!factorySampleValid(factoryImproveSignature(r)))fail();
  }else if(![r.hardware,r.program].every(v=>/^[0-9a-f]{64}$/.test(v))||
    !r.station_post.includes("@")||r.station_post.endsWith("@")||!Number.isInteger(r.piece)||r.piece<1||
    r.low_mm>=r.high_mm)fail();
  return r;
}
function factoryImproveMerge(before,extra,demo){
  if(!Array.isArray(before)||!Array.isArray(extra)||before.length>2048||extra.length>2048)
    throw Error("請分批整理，每個資料庫最多 2048 筆。");
  const unique=new Map();
  for(const record of [...before,...extra]){
    const r=factoryImproveNormalize(record,demo);
    const key=JSON.stringify([r.type,r.machine,r.lot,r.point,r.piece]);
    const old=unique.get(key);
    if(old&&JSON.stringify(old)!==JSON.stringify(r))throw Error("同機同批的件號、測點或實績已有不同紀錄，整批未寫入。");
    unique.set(key,r);
  }
  const rows=[...unique.values()];
  if(rows.length>2048||new Blob([JSON.stringify(rows)]).size>2097152||new Blob([factoryImproveCSV(rows)]).size>2097152)
    throw Error("資料庫上限為 2048 筆及 2 MB，請先匯出備份。");
  return rows;
}
function factoryImproveCSV(rows){
  const cell=v=>{
    if(v==null)return "";
    if(typeof v==="number")return String(v);
    if(/^[=+\-@＝＋－＠]|[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u.test(v.trimStart()))
      throw Error("CSV 欄名、引號或數值有誤，請沿用匯出格式。");
    return '"'+v.replaceAll('"','""')+'"';
  };
  return [factoryImproveCols.join(","),...rows.map(r=>factoryImproveCols.map(k=>cell(r[k])).join(","))].join("\r\n");
}
function factoryImproveTemplate(state,ctx,points){
  const scope=factoryImproveScope(state,ctx);
  return factoryImproveCSV(points.filter(p=>p.kind!=="thread").map(p=>({...scope,
    type:"measure",date:new Date().toISOString().slice(0,10),lot:ctx.lot,point:p.id,
    low_mm:p.source?p.min:null,high_mm:p.source?p.max:null,piece:1})));
}
function factoryImproveRead(text,json,demo){
  if(typeof text!=="string"||new Blob([text]).size>2097152)throw Error("檔案上限 2 MB。");
  const src=text.replace(/^\ufeff/,"").replace(/\r?\n$/,"");
  let rows;
  if(json){
    try{rows=JSON.parse(src);}catch{throw Error("JSON 格式無效。");}
  }else{
    const bad=()=>{throw Error("CSV 欄名、引號或數值有誤，請沿用匯出格式。");};
    const lines=src.split(/\r?\n/);
    if(lines.shift()!==factoryImproveCols.join(",")||lines.length>2048)bad();
    rows=lines.map(line=>{
      const r={},pattern=/(?:"((?:""|[^"])*)"|([^",]*)),/gy;
      const input=line+",";
      for(const k of factoryImproveCols){
        const match=pattern.exec(input);
        if(!match)bad();
        const value=match[1]===undefined?match[2]:match[1].replaceAll('""','"');
        if(!value)continue;
        if(factoryImproveNumbers.includes(k)){
          if(!/^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?$/.test(value))bad();
          r[k]=Number(value);
        }else r[k]=value;
      }
      if(pattern.lastIndex!==input.length)bad();
      return r;
    });
  }
  if(!Array.isArray(rows)||!rows.length)throw Error("請提供非空白的量測或實績陣列。");
  return factoryImproveMerge([],rows,demo);
}
function factoryImproveLedger(ctx,store){
  const demo=!!ctx.demo,load=()=>demo?ctx.improveData??null:(store??localStorage).getItem(factoryImproveKey);
  const original=load();
  const rows=original===null?[]:factoryImproveRead(original,true,demo);
  return {rows,save(incoming){
    const merged=factoryImproveMerge(rows,incoming,demo);
    if(load()!==original)throw Error("資料已由其他視窗更新，請重新開啟再匯入。");
    const text=JSON.stringify(merged);
    if(demo)ctx.improveData=text;
    else (store??localStorage).setItem(factoryImproveKey,text);
    return merged.length-rows.length;
  }};
}

// Descriptive only. Estimate overall sample spread from individual readings,
// not a within-subgroup sigma. Never infer zero risk from zero variance.
function factoryImproveCapability(rows,scope){
  const groups=new Map();
  for(const r of rows){
    if(r.type!=="measure")continue;
    const key=JSON.stringify(["environment","machine","hardware","controller","firmware","station_post","fixture",
      "material","drawing","revision","program","point","gauge","low_mm","high_mm"].map(k=>r[k]));
    let g=groups.get(key);
    if(!g){
      const current=!!scope&&Object.keys(scope).every(k=>scope[k]===r[k]);
      g={sample:r,current,search:[],count:0,lots:new Set(),mean:0,m2:0,min:Infinity,max:-Infinity,failed:0,sigma:null,pp:null,ppk:null};
      groups.set(key,g);
    }
    const x=r.value_mm,delta=x-g.mean;
    g.search.push(r);g.lots.add(r.lot);g.count++;g.mean+=delta/g.count;g.m2+=delta*(x-g.mean);
    g.min=Math.min(g.min,x);g.max=Math.max(g.max,x);
    if(x<r.low_mm||x>r.high_mm)g.failed++;
  }
  for(const g of groups.values()){
    const {low_mm,high_mm}=g.sample;
    g.lots=g.lots.size;
    if(g.count>=2)g.sigma=Math.sqrt(Math.max(0,g.m2)/(g.count-1));
    if(g.count>=30&&g.sigma>Number.EPSILON*Math.max(1,Math.abs(g.mean))){
      g.pp=(high_mm-low_mm)/(6*g.sigma);
      g.ppk=Math.min(high_mm-g.mean,g.mean-low_mm)/(3*g.sigma);
    }
  }
  return [...groups.values()].sort((a,b)=>Number(b.current)-Number(a.current)||b.failed-a.failed||b.count-a.count);
}
function factoryImproveScope(state,ctx){
  const p=ctx.profile??{},meta=state.meta??{};
  return {environment:ctx.demo?"demo":"shop",machine:p.machine,hardware:p.hardware,controller:p.controller,
    firmware:p.firmware,station_post:p.post,fixture:p.fixture,program:ctx.plan,
    drawing:meta.drawing,revision:meta.revision,material:meta.material};
}
function factoryImproveSimilarity(a,b){
  if(!factorySamplesMatch(a,b))return null;
  const ratio=(x,y)=>Math.min(x,y)/Math.max(x,y);
  const avg=values=>values.reduce((s,n)=>s+n,0)/values.length;
  const dims=avg(a.dimensions.map((n,i)=>ratio(n,b.dimensions[i])));
  const groups=a.features.length?avg(a.features.map((n,i)=>ratio(n,b.features[i]))):1;
  return 100*avg([dims,groups,ratio(a.qty,b.qty)]);
}
function factoryImproveHistory(state,rows){
  const signature=factorySampleSignature(state,state.plans?.[state.choice]);
  const batches=(state.feedback?.data?.batches??[]).filter(b=>b?.demo===!!state.demo);
  const fit=factoryLearning(signature,batches,!!state.demo);
  const ids=new Set(fit.samples),counts=new Map(),records=[];
  for(const b of batches)counts.set(b.id,(counts.get(b.id)??0)+1);
  function push(id,machine,drawing,revision,date,s,actual,origin){
    const score=factoryImproveSimilarity(signature,s);
    const valid=Number.isInteger(actual?.qty)&&actual.qty>0&&Number.isInteger(actual.good)&&actual.good>=0&&actual.good<=actual.qty;
    const minutes=valid&&Number.isFinite(actual.minutes)&&actual.minutes>0?actual.minutes/actual.qty:null;
    const cost=valid&&actual.good>0&&Number.isFinite(actual.total)&&actual.total>0?actual.total/actual.good:null;
    records.push({id,machine,drawing,revision,date,signature:s,score,origin,minutes,cost,yieldPct:valid?100*actual.good/actual.qty:null});
  }
  for(const b of batches){
    if(!factorySampleValid(b.signature))continue;
    const accepted=counts.get(b.id)===1&&ids.has(b.id)&&b.eligibility===true&&b.review?.approved===true&&factorySampleComplete(b);
    push(b.id,b.machine,b.drawing,b.revision,b.at?.slice(0,10),b.signature,b.actual,accepted?"reviewed":"batch");
  }
  for(const r of rows)if(r.type==="part"){
    push(r.lot,r.machine,r.drawing,r.revision,r.date,factoryImproveSignature(r),
      {qty:r.qty,good:r.good,total:r.cost,minutes:r.minutes},"local");
  }
  records.sort((a,b)=>(b.score??-1)-(a.score??-1)||String(b.date).localeCompare(String(a.date)));
  return {signature,records,fit};
}
function factoryImproveSummary(state,ctx){
  let rows=[],alternatives=0,error=false;
  try{rows=factoryImproveLedger(ctx).rows;}catch{error=true;}
  try{alternatives=factoryImproveOptions(state).length+factoryImproveTools(state,ctx).length;}catch{error=true;}
  const groups=factoryImproveCapability(rows,factoryImproveScope(state,ctx));
  const {records}=factoryImproveHistory(state,rows);
  return {alternatives,measurements:rows.filter(r=>r.type==="measure").length,
    capable:groups.filter(g=>g.current&&g.ppk!=null).length,
    matches:records.filter(r=>r.score!=null).length,history:records.length,error};
}

// Fictional readings for the isolated shop tutorial. Never populate an
// operator's ledger, never feed simulated costs back to the estimator.
function factoryImproveTraining(state,ctx){
  if(!ctx.demo||state.demo!=="floor")throw Error("範例資料僅保留至關閉核對視窗。");
  const s=factorySampleSignature(state,state.plans[state.choice]),scope=factoryImproveScope(state,ctx);
  if(!s)throw Error("尚未產生完整分面回讀。");
  const rows=[];
  for(let b=0;b<3;b++){
    const lot="TRAIN-"+(801+b),date="2026-01-0"+(b+1);
    for(let j=1;j<=12;j++)rows.push({...scope,type:"measure",lot,date,gauge:"TRAIN-Q1",point:"X",
      low_mm:s.dimensions[0]-.02,high_mm:s.dimensions[0]+.02,piece:j,
      value_mm:+(s.dimensions[0]+(b===1&&j===4?.023:((j*3+b)%11-5)*.002)).toFixed(5)});
    rows.push({type:"part",environment:"demo",lot,date,machine:scope.machine,drawing:scope.drawing,revision:scope.revision,
      material:s.material,machine_key:s.machine,post:s.post,stock:s.stock,width:s.dimensions[0],height:s.dimensions[1],
      thickness:s.dimensions[2],qty:s.qty,features:s.features.join("/")||"none",process:s.process,setups:s.setups,
      good:s.qty-(b===1?1:0),minutes:s.qty*(6.5+b*.25),cost:s.qty*(175+b*4)});
  }
  return rows;
}
function factoryImprovePanel(host,state,ctx){
  const {section,table,button,add}=ctx.view;
  const bar=p=>add(p,"div",undefined,"fp-line"),fields=p=>add(p,"div",undefined,"fp-fields");
  const raw=(p,v)=>uiVerbatim(add(p,"p",v));
  const fmt=(n,k=3)=>Number.isFinite(n)?String(+n.toFixed(k)):"—";
  const signed=n=>Number.isFinite(n)?(n>0?"+":"")+fmt(n):"—";
  function field(p,title,key,value="",numeric=false){
    const label=add(p,"label");
    add(label,"span",title);
    const input=add(label,"input");input.dataset.proveField="improve-"+key;
    input.type=numeric?"number":"text";if(numeric)input.step="any";
    input.value=value??"";return input;
  }
  const plan=state.plans?.[state.choice],report=state.report,base=report?.strategies?.rows?.[state.choice];
  const alt=section(host,"避撞替代方案");
  const hit=ctx.collision?.first;
  if(hit)raw(alt,[hit.side,hit.op,hit.tool,"#"+hit.segment,hit.component+" ↔ "+hit.body].join(" · "));
  if(ctx.collision?.reasons?.length)add(alt,"p",ctx.collision.reasons[0],"fp-warning");
  let choices=[];
  try{choices=[...factoryImproveOptions(state),...factoryImproveTools(state,ctx)];}
  catch(e){raw(alt,e.message);}
  function name(o){
    if(o.kind==="tool")return [o.old.id+" → "+o.spare.id,
      uiText("刀把")+" Ø"+o.spare.holder_diameter_mm,uiText("伸出")+" "+o.spare.stickout_mm+" mm",
      fmt(o.need)+"/"+fmt(o.spare.remaining_min)+" min"].join(" · ");
    if(o.kind==="vise"){
      const pair=o.kit.support;
      return [o.kit.preset.id,uiText("墊塊")+" "+[pair.length,pair.width,pair.height].join("×")+" mm"].join(" · ");
    }
    return (o.route.grouped?uiText("集中點鑽")+" · ":"")+o.route.setups.map(s=>s.id+" ["+s.groups.map(g=>g.no).join(",")+"]").join(" → ");
  }
  if(!choices.length)add(alt,"p","目前無其他分面、同向虎鉗或可試算的同規格備刀。請核對庫存、可進刀面與機台幾何。");
  else{
    add(alt,"p","先排除干涉與缺項，再按可帶回、整批成本、單件秒數及餘隙排序。差額為候選減原案。換治具或備刀的追加費用未知，整批成本留白。");
    add(alt,"p","帶回只會重算規劃。虎鉗需另核夾持力與實際位置。備刀僅供試算，須在刀庫另行確認。","fp-warning");
    const run=bar(alt),progress=add(run,"output"),grid=add(alt,"div");
    progress.dataset.prove="improve-progress";
    const same=()=>host.isConnected&&state.report===report&&state.plans?.[state.choice]===plan;
    function draw(rows){
      grid.replaceChildren();
      const verb={review:"待廠內覆核",blocked:"待排除",unknown:"待核對"};
      const data=[[uiText("原方案"),plan?.result?.revision?.slice(0,12),uiText(verb[ctx.collision?.status]||"待核對"),base?.minimum_mm,
        base?.cycle_s,"—",base?.cost?.total,"—","—"]];
      for(const [i,r] of rows.entries()){
        const status=verb[r.status]||"尚未試算";
        const first=r.collision?.first;
        const reason=[uiText(status),first?"#"+first.segment+" "+first.component+" ↔ "+first.body:"",
          ...r.reasons?.map(s=>uiText(s))??[]].filter(Boolean).join(" · ");
        data.push([name(r.option),r.route?.result?.revision?.slice(0,12),reason,r.clearance,r.seconds,signed(r.delta_s),r.cost,signed(r.delta_cost),
          r.action&&ctx.suggest?td=>button(td,"帶回重算","improve-apply-"+i,()=>{
            if(!same())throw Error("規劃已變更，請重新試算。");
            return ctx.suggest(r.action);
          }):"—"]);
      }
      table(grid,"improve-ranking",["裝夾或刀具","程式版次","核對結果","餘隙 mm","秒／件","Δ 秒／件","整批成本","Δ 整批","規劃"],data);
    }
    draw(choices.map(option=>({option})));
    button(run,"一鍵回讀並比較","improve-run",async()=>{
      const trials=[];
      for(const option of choices){
        if(!same())return;
        progress.textContent=(trials.length+1)+" / "+choices.length+" · "+name(option);
        trials.push(await factoryImproveTrial({...state,rapid:ctx.watch?.config?.rapid},option));
      }
      if(!same())return;
      progress.textContent=uiText("已完成試算")+" · "+trials.length;
      draw(factoryImproveRank(trials));
    },"fp-primary");
  }
  const data=section(host,"本機量測與歷史實績");
  add(data,"p",ctx.demo?"範例資料僅保留至關閉核對視窗。":"資料僅存於此裝置的應用程式儲存空間。請定期匯出，匯入紀錄不作為核准或校正依據。");
  let ledger;
  try{ledger=factoryImproveLedger(ctx);}catch(e){
    add(data,"p","無法讀取本機資料庫，未覆寫原資料。","fp-warning");raw(data,e.message);return;
  }
  const controls=bar(data),output=add(data,"output"),staging=add(data,"div");
  if(ctx.demo&&state.demo==="floor")button(controls,"帶入三批模擬實績","improve-demo",()=>{
    ledger.save(factoryImproveTraining(state,ctx));ledger=factoryImproveLedger(ctx);render();
  });
  const scope=factoryImproveScope(state,ctx);
  const label=add(data,"div"),entry=add(data,"div");
  const cap=section(host,"實際加工能力"),history=section(host,"相似零件實績");
  const filter=field(controls,"搜尋機台、圖號、測點或批號","find");
  const only=add(controls,"label"),checkbox=add(only,"input");checkbox.type="checkbox";checkbox.checked=true;
  checkbox.dataset.prove="improve-current";add(only,"span","只看同條件或相似零件");
  const upload=add(controls,"input");upload.type="file";upload.accept=".csv,.json";upload.hidden=true;upload.dataset.prove="improve-file";
  button(controls,"匯入 CSV / JSON","improve-import",()=>upload.click());
  for(const ext of ["csv","json"])button(controls,"↓ "+ext.toUpperCase(),"improve-"+ext,()=>{
    const json=ext==="json";
    downloadText("improve-"+scope.environment+"."+ext,json?JSON.stringify(ledger.rows):factoryImproveCSV(ledger.rows),json?"application/json":"text/csv");
  });
  function save(incoming){
    const count=ledger.save(incoming);
    ledger=factoryImproveLedger(ctx);
    output.textContent=uiText("新增紀錄")+" · "+count;
    staging.replaceChildren();render();ctx.changed?.();
  }
  let loadId=0;
  upload.onchange=async()=>{
    const ticket=++loadId,file=upload.files[0];upload.value="";staging.replaceChildren();
    if(!file)return;
    try{
      if(file.size>2097152)throw Error("檔案上限 2 MB。");
      const rows=factoryImproveRead(await file.text(),/\.json$/i.test(file.name),!!ctx.demo);
      if(!host.isConnected||ticket!==loadId)return;
      const delta=factoryImproveMerge(ledger.rows,rows,!!ctx.demo).length-ledger.rows.length;
      raw(staging,[file.name,uiText("新增紀錄")+" "+delta+" / "+rows.length].join(" · "));
      table(staging,"improve-preview",["機台","圖號","批號","測點","實測 mm","分鐘"],rows.slice(0,5).map(r=>[r.machine,r.drawing,r.lot,r.point,r.value_mm,r.minutes]));
      button(staging,"確認匯入","improve-confirm",()=>save(rows)).disabled=!delta;
      button(staging,"取消","improve-cancel",()=>staging.replaceChildren());
    }catch(e){output.textContent=e.message;}
  };
  let inspection;
  try{inspection=factoryProveInspection(state,ctx);}catch{}
  if(inspection?.rows.some(p=>p.kind!=="thread"))
    button(controls,"下載量測範本","improve-template",()=>downloadText("improve-"+scope.environment+"-template.csv",
      factoryImproveTemplate(state,ctx,inspection.rows),"text/csv"));
  const measured=inspection?.active&&!inspection.stale?inspection.rows.filter(p=>p.kind!=="thread"&&p.source&&p.series.length):[];
  const observed=add(entry,"details");
  add(observed,"summary","從現場首件帶入量測");
  if(measured.length){
    const gauges=fields(observed),inputs=measured.map(p=>field(gauges,p.id+" · "+uiText("量具編號"),"gauge-"+p.id));
    button(observed,"儲存全部尺寸含超差值","improve-capture",()=>{
      const check=factoryProveInspection(state,ctx);
      if(!check.active||check.stale||check.draft!==inspection.draft||ctx.plan!==state.report?.snapshot_sha256)
        throw Error("現場量測已變更，請重新讀取。");
      save(measured.flatMap((p,i)=>p.series.map(s=>({...scope,type:"measure",lot:ctx.lot,date:new Date().toISOString().slice(0,10),
        gauge:inputs[i].value.trim(),point:p.id,low_mm:p.min,high_mm:p.max,piece:s.piece,value_mm:s.value}))));
    });
  }else add(observed,"p","完成工單核對並輸入具上下限的尺寸後可直接帶入。螺紋通止規不列入尺寸分析。");
  const sig=factorySampleSignature(state,plan);
  if(sig){
    const manual=add(entry,"details");add(manual,"summary","記錄本批實績供比對");
    const form=fields(manual),lot=field(form,"批號","lot",ctx.lot),
      good=field(form,"合格件數","good","",true),mins=field(form,"實際總分鐘","minutes","",true),cost=field(form,"實際整批成本","cost","",true);
    raw(manual,[scope.machine,scope.drawing,scope.revision,sig.material,sig.dimensions.join("×")+" mm",sig.qty+" pcs"].join(" · "));
    button(manual,"儲存歷史實績","improve-store",()=>{
      save([{type:"part",environment:scope.environment,lot:lot.value.trim(),date:new Date().toISOString().slice(0,10),
        drawing:scope.drawing,revision:scope.revision,machine:scope.machine,material:sig.material,machine_key:sig.machine,post:sig.post,
        stock:sig.stock,width:sig.dimensions[0],height:sig.dimensions[1],thickness:sig.dimensions[2],qty:sig.qty,
        features:sig.features.join("/")||"none",process:sig.process,setups:sig.setups,good:good.valueAsNumber,
        minutes:mins.valueAsNumber,cost:cost.valueAsNumber}]);
    });
  }
  filter.oninput=checkbox.onchange=render;
  render();
  function render(){
    label.replaceChildren();cap.querySelectorAll(":scope > :not(h3)").forEach(n=>n.remove());
    history.querySelectorAll(":scope > :not(h3)").forEach(n=>n.remove());
    const text=filter.value.trim().toLowerCase(),matches=v=>JSON.stringify(v).toLowerCase().includes(text);
    const groups=factoryImproveCapability(ledger.rows,scope),h=factoryImproveHistory(state,ledger.rows);
    const shown=groups.filter(g=>(!checkbox.checked||g.current)&&(!text||g.search.some(matches)));
    const similar=h.records.filter(r=>(!checkbox.checked||r.score!=null)&&matches(r));
    raw(label,[uiText("本機紀錄")+" "+ledger.rows.length+" / 2048",uiText("量測分組")+" "+shown.length+" / "+groups.length,
      uiText("歷史批次")+" "+similar.length+" / "+h.records.length].join(" · "));
    add(cap,"p","同機、版本、治具、工單規劃、圖面、材料、測點、量具及上下限分組。整體樣本標準差大於零且至少 30 筆才顯示 Pp、Ppk。仍須核對穩定性與量測系統。");
    table(cap,"improve-capability",["機台／圖號","測點／量具","下限～上限 mm","批數／筆數","超差","平均 mm","最小～最大 mm","σ mm","Pp","Ppk","追溯"],shown.slice(0,100).map(g=>{
      const r=g.sample;
      return [[r.machine,r.drawing,r.revision].join(" · "),r.point+" / "+r.gauge,r.low_mm+" ~ "+r.high_mm,g.lots+" / "+g.count,
        g.failed,fmt(g.mean,6),g.min+" ~ "+g.max,fmt(g.sigma,6),g.pp,g.ppk,td=>{
          const more=add(td,"details");add(more,"summary",r.material);
          raw(more,[r.controller,r.firmware,r.station_post,r.fixture,r.hardware,r.program].join(" · "));
          raw(more,g.search.map(s=>s.date+" · "+s.lot+" #"+s.piece+" = "+s.value_mm).join(" / "));
        }];
    }));
    add(history,"p",sig?"機台設定、材料、後處理、毛坯、製程及分面須相同。數值為外框、特徵數和批量比值的平均相似度。須另核對孔位、公差、實機與幣別。":"缺完整回讀或特徵，無法比對。可取消篩選檢視其他紀錄。");
    if(state.feedback?.error)add(history,"p","無法載入實績回饋資料。","fp-warning");
    table(history,"improve-history",["相似度 %","批號／日期","圖號／版次","機台／材料","外框 mm","分面／特徵數","批量","分鐘／件","良率 %","成本／良品","資料來源"],similar.slice(0,100).map(r=>{
      const s=r.signature;
      return [fmt(r.score,1),[r.id,r.date].join(" · "),[r.drawing,r.revision].join(" · "),[r.machine,s.material].join(" · "),
        s.dimensions.join("×"),s.setups+" / "+(s.features.join("/")||"—"),s.qty,r.minutes,r.yieldPct,r.cost,
        uiText(({local:"本機參考",reviewed:"同類已覆核",batch:"實績回饋"})[r.origin])];
    }));
    if(shown.length>100||similar.length>100)add(label,"p","各表只顯示前 100 筆，請縮小搜尋範圍。");
  }
}
