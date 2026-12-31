// Compact, stable grouping keys only. These aren't evidence of NC or machine
// verification. Neither machine bodies nor individual part coordinates leave here.
function factorySampleKey(data){
  const s=JSON.stringify(data,(_,v)=>v&&typeof v==="object"&&!Array.isArray(v)
    ?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
  let a=2166136261,b=5381;
  for(let i=0;i<s.length;i++){
    a=Math.imul(a^s.charCodeAt(i),16777619);
    b=Math.imul(b,33)^s.charCodeAt(i);
  }
  return [a,b].map(n=>(n>>>0).toString(16).padStart(8,"0")).join("");
}
function factorySampleSignature(state,route){
  const {source,library,meta,blank,order}=state??{}, {result,setups}=route??{};
  const project=result?.project, machine=source?.machine;
  if(result?.verified!==true||!machine?.model||!Array.isArray(setups)||!setups.length||
      !Array.isArray(result.programs)||setups.length!==result.programs.length||
      typeof meta?.material!=="string"||!blank)return null;
  const tools=new Map();
  if(project?.tools!=null){
    if(!Array.isArray(project.tools))return null;
    for(const tool of project.tools){
      if(!tool?.id||tools.has(tool.id))return null;
      tools.set(tool.id,tool);
    }
  }
  const features=[],process=[];
  for(const [i,setup] of setups.entries()){
    const p=result.programs[i];
    if(!setup||!Array.isArray(setup.groups)||p?.verified!==true||p.id!==setup.id||
        !Array.isArray(p.ops)||!p.ops.length)return null;
    const groups=[],ops=[];
    for(const g of setup.groups){
      const r=g?.rule,h=g?.holes?.[0];
      if(!h||!Array.isArray(g.holes)||!["drill","tap"].includes(r?.kind))return null;
      features.push(g.holes.length);
      groups.push([g.no,g.side,h.kind,h.dia,h.through,h.through?null:h.bottom,r.kind,r.entry,
        r.kind==="tap"?[r.nominal,r.pilot,r.pitch,r.threadDepth,r.hand]:null]);
    }
    for(const op of p.ops){
      if(!op?.method||!op.tool||!op.cutter||!Number.isFinite(op.diameter)||op.diameter<=0)return null;
      const t=tools.get(op.tool);
      if(project?.tools&&!t)return null;
      ops.push([op.method,op.group,op.tool,op.slot,op.cutter,op.diameter,
        t?.cutter_type,t?.diameter_mm,t?.flute_mm,t?.stickout_mm,t?.shank_diameter_mm,
        t?.holder_diameter_mm,t?.holder_length_mm,t?.corner_radius_mm,t?.point_angle_deg,t?.handedness]);
    }
    process.push([setup.id,groups,ops]);
  }
  const signature={
    v:1,machine:factorySampleKey([library?.id||"",source.machine_profile_name||"",machine]),
    material:meta.material.trim(),post:project?.project_post??source.project_post,
    stock:blank.kind,dimensions:[blank.width,blank.height,blank.thickness],
    qty:order?.qty,features,process:factorySampleKey([blank.kind==="box"?blank.allowance:blank.kind==="round"?[blank.diameter,blank.allowance]:null,process]),
    setups:setups.map(s=>s.id).join("")
  };
  return factorySampleValid(signature)?signature:null;
}
function factorySampleValid(s){
  const count=n=>Number.isInteger(n)&&n>0&&n<=1e7;
  const text=v=>typeof v==="string"&&v.trim().length>0;
  const key=v=>typeof v==="string"&&/^[0-9a-f]{16}$/.test(v);
  return s?.v===1&&text(s.material)&&text(s.post)&&key(s.machine)&&key(s.process)&&
    ["box","round","casting","forging","precut","current","other"].includes(s.stock)&&["AB","BA","A","B"].includes(s.setups)&&
    Array.isArray(s.dimensions)&&s.dimensions.length===3&&[...s.dimensions].every(n=>Number.isFinite(n)&&n>0)&&
    count(s.qty)&&Array.isArray(s.features)&&[...s.features].every(count);
}
function factorySamplesMatch(a,b){
  // Symmetric limits, independent of which part was quoted first.
  const near=(x,y,ratio)=>Math.max(x,y)<=Math.min(x,y)*ratio;
  return factorySampleValid(a)&&factorySampleValid(b)&&
    ["machine","material","post","stock","process","setups"].every(k=>a[k]===b[k])&&
    near(a.qty,b.qty,2)&&a.dimensions.every((n,i)=>near(n,b.dimensions[i],1.2))&&
    a.features.length===b.features.length&&a.features.every((n,i)=>near(n,b.features[i],1.25));
}

function factoryLearningReason(key){
  return ({duplicate:"批號重複",unapproved:"尚未具名覆核",ineligible:"未符合校正條件",
    incomplete:"批次資料不完整或不一致",outlier:"實績超出校正範圍或偏離同類批次"})[key];
}
function factorySampleComplete(b){
  const {actual,raw,baseline}=b;
  if(typeof b.id!=="string"||!b.id.trim()||b.id.trim()!==b.id||[...b.id].length>180||
     typeof b.job!=="string"||!b.job.trim()||
     typeof b.at!=="string"||!Number.isFinite(Date.parse(b.at))||raw?.qty!==b.signature.qty)return false;
  const amount=n=>Number.isFinite(n)&&n>=0&&n<=1e12;
  for(const x of [raw,baseline,actual]){
    if(!Number.isInteger(x?.qty)||x.qty<1||x.qty>1e7||!Number.isInteger(x.good)||x.good<1||x.good>x.qty||
       !amount(x.minutes)||x.minutes<=0||!amount(x.total)||x.total<=0)return false;
    const parts=[x.material,x.machine,x.wear,x.fixture,x.extra];
    if(!parts.every(amount)||Math.abs(parts.reduce((a,b)=>a+b,0)-x.total)>Math.max(.03,x.total*1e-12))return false;
  }
  return [raw,baseline].every(x=>amount(x.setup_min)&&x.minutes>x.setup_min);
}
function factorySampleValues({raw,baseline,actual}){
  // Refit to the unadjusted quote each time. Errors compare to the estimate
  // that was actually shown, including its setup, yield and past corrections.
  const measured=["entered","tools","import"].includes(actual.wear_source);
  const error=(metric,per="qty")=>100*((actual[metric]/actual[per])/(baseline[metric]/baseline[per])-1);
  return {
    time:((actual.minutes-raw.setup_min)/actual.qty)/((raw.minutes-raw.setup_min)/raw.qty),
    wear:measured&&raw.wear>0?(actual.wear/actual.qty)/(raw.wear/raw.qty):undefined,
    yield:actual.good/actual.qty,
    errors:{time:error("minutes"),wear:measured&&baseline.wear>0?error("wear"):undefined,
      yield:100*(actual.good/actual.qty-baseline.good/baseline.qty),cost:error("total","good")}
  };
}
function factoryLearning(signature,batches,demo=false){
  const reasons={},factors={},errors={},support={time:0,wear:0,yield:0};
  const rows=[],seen=new Set();
  const reject=(k,n=1)=>{reasons[k]=(reasons[k]??0)+n;};
  for(const b of Array.isArray(batches)?batches:[]){
    if(b?.demo!==!!demo||!factorySamplesMatch(signature,b.signature))continue;
    const review=b.review;
    if(b.eligibility!==true){reject("ineligible");continue;}
    if(review?.approved!==true||typeof review.name!=="string"||!review.name.trim()||
       typeof review.at!=="string"||!Number.isFinite(Date.parse(review.at))){reject("unapproved");continue;}
    if(!factorySampleComplete(b)){reject("incomplete");continue;}
    if(seen.has(b.id)){reject("duplicate");continue;}
    seen.add(b.id);
    const row=factorySampleValues(b);
    if(Object.keys(support).some(k=>row[k]!==undefined&&(!Number.isFinite(row[k])||row[k]<.5||row[k]>2))||
       Object.values(row.errors).some(v=>v!==undefined&&!Number.isFinite(v))){reject("outlier");continue;}
    rows.push({...row,id:b.id});
  }
  function median(list){
    list.sort((a,b)=>a-b);
    const i=Math.floor(list.length/2);
    return list.length%2?list[i]:(list[i-1]+list[i])/2;
  }
  // Removing one outlier can expose another. Stop when replaying just the
  // proposed sample IDs would keep them all, before offering approval.
  let kept=rows;
  while(kept.length>=3){
    const checks=[];
    for(const k of Object.keys(support)){
      const values=kept.map(r=>r[k]).filter(Number.isFinite);
      if(values.length<3)continue;
      const center=median(values),mad=median(values.map(x=>Math.abs(x-center)));
      const limit=Math.max(3.5*mad,k==="yield"?0.10:0.25*center);
      checks.push(row=>row[k]!==undefined&&Math.abs(row[k]-center)>limit+1e-12);
    }
    const next=kept.filter(row=>!checks.some(check=>check(row)));
    if(next.length===kept.length)break;
    reject("outlier",kept.length-next.length);
    kept=next;
  }
  const samples=kept.map(row=>row.id);
  for(const k of Object.keys(support)){
    const values=kept.map(r=>r[k]).filter(Number.isFinite);
    support[k]=values.length;
    if(values.length>=3)factors[k]=median(values);
  }
  for(const k of ["time","wear","yield","cost"]){
    const values=kept.map(r=>r.errors[k]).filter(Number.isFinite);
    if(values.length)errors[k]=median(values);
  }
  return {count:samples.length,excluded:Object.values(reasons).reduce((a,b)=>a+b,0),
    samples,factors,errors,support,reasons};
}
