// Recipe library. Persist only explicit feature intent and matching context.
// Applying a suggestion always returns a new rule map to the planner.
const factoryReuseKey="open-jcam.factory.methods.v1",factoryReuseDemos=new WeakMap();
function factoryReuseLabel(s){
  return typeof s==="string"&&s.length>0&&s.length<=160&&s===s.trim()&&
    !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(s);
}
function factoryReuseValidate(data,demo){
  const invalid=()=>{throw Error("工法庫格式、欄位或來源不符。");};
  const keys=(v,list)=>v&&typeof v==="object"&&!Array.isArray(v)&&
    Object.keys(v).length===list.length&&list.every(k=>Object.hasOwn(v,k));
  const number=v=>Number.isFinite(v)&&Math.abs(v)<=1e7;
  const array=(v,n)=>Array.isArray(v)&&v.length===n&&v.every(number);
  const id=factoryReuseLabel;
  if(!keys(data,["kind","version","revision","demo","recipes"])||data.kind!=="factory_methods"||
     data.version!==1||data.demo!==!!demo||!Number.isSafeInteger(data.revision)||data.revision<0||
     data.revision>=Number.MAX_SAFE_INTEGER||!Array.isArray(data.recipes)||data.recipes.length>128)invalid();
  const seen=new Set();
  for(const r of data.recipes){
    if(!keys(r,["id","at","by","family","drawing","revision","model","context","holes","origin"])||
       !id(r.id)||seen.has(r.id)||!Number.isSafeInteger(r.at)||r.at<=0||r.at>8640000000000000||!id(r.by)||
       !["local","import"].includes(r.origin)||typeof r.family!=="boolean"||
       !id(r.drawing)||!id(r.revision)||typeof r.model!=="string"||!/^[a-f0-9]{64}$/.test(r.model)||
       !Array.isArray(r.holes)||!r.holes.length||r.holes.length>1000)invalid();
    seen.add(r.id);
    const c=r.context;
    if(!keys(c,["material","stock","box","placement","datum","equipment","post","tooling","vise"])||
       ![c.material,c.datum,c.equipment,c.post,c.tooling].every(id)||!["box","round"].includes(c.stock)||
       !array(c.box,6)||!c.box.slice(0,3).every(v=>v>0)||!c.box.slice(3).every(v=>v>=0)||
       !(c.placement===null||array(c.placement,12))||!array(c.vise,7)||!c.vise.every(v=>v>=0))invalid();
    const ids=new Set();
    for(const h of r.holes){
      if(!keys(h,["id","side","x","y","dia","top","bottom","through","reverse","web","rule"])||
         !id(h.id)||ids.has(h.id)||!["A","B"].includes(h.side)||![h.x,h.y,h.dia,h.top,h.bottom].every(number)||
         Math.abs(h.top)>1e-5||h.bottom>=h.top||h.dia<=0||typeof h.through!=="boolean"||
         typeof h.reverse!=="boolean"||h.reverse&&!h.through||!(h.web===null||number(h.web)&&h.web>0))invalid();
      ids.add(h.id);
      const rule=h.rule,tap=rule?.kind==="tap";
      if(!keys(rule,tap?["kind","entry","nominal","pitch","pilot","threadDepth","hand"]:["kind","entry"])||
         !["drill","tap"].includes(rule.kind)||tap&&![rule.nominal,rule.pitch,rule.pilot,rule.threadDepth].every(number)||
         factoryIssue({side:h.side,holes:[{...h,kind:"hole"}],rule}))invalid();
    }
  }
  if(new TextEncoder().encode(JSON.stringify(data)).length>2097152)throw Error("工法庫上限 2 MB，請先匯出並整理。");
  return data;
}
function factoryReuseRead(state){
  const demo=!!state.demo;
  let raw;
  try{raw=demo?factoryReuseDemos.get(state):localStorage.getItem(factoryReuseKey);}
  catch{throw Error("無法讀寫本機工法庫。");}
  const empty={kind:"factory_methods",version:1,demo,revision:0,recipes:[]};
  return factoryReuseValidate(raw==null?empty:JSON.parse(raw),demo);
}
async function factoryReuseWrite(state,before,recipes){
  const data={...before,revision:before.revision+1,recipes};
  const body=JSON.stringify(factoryReuseValidate(data,state.demo));
  const update=()=>{
    if(JSON.stringify(factoryReuseRead(state))!==JSON.stringify(before))throw Error("工法庫已變更，請重新比對。");
    try{
      if(state.demo)factoryReuseDemos.set(state,body);
      else localStorage.setItem(factoryReuseKey,body);
    }catch{throw Error("無法讀寫本機工法庫。");}
    return data;
  };
  return !state.demo&&globalThis.navigator?.locks?navigator.locks.request(factoryReuseKey,update):update();
}
function factoryReuseCurrent(state){
  const {meta,cad,source,blank:b,vise:v={},guard={},library:l={}}=state;
  const placement=cad.exchange_placement;
  const context={
    material:meta.material,stock:b.kind,box:[b.width,b.height,b.thickness,b.allowance,b.grip??0,b.diameter??0],
    placement:placement?[...placement.rotation.flat(),...placement.offset_mm]:null,
    datum:meta.datum,equipment:l.id||l.active||source.machine_profile_name||source.machine?.model,
    post:projectPost(source),tooling:source.tool_library_name||"@project",
    vise:[v.jawWidth,v.jawHeight,v.opening,guard.jaw_depth_mm??0,b.support?.width??0,b.support?.length??0,b.support?.height??0]
  };
  const holes=[];
  for(const g of state.groups)for(const h of g.holes){
    const {kind,entry,nominal,pitch,pilot,threadDepth,hand}=g.rule;
    const rule=kind==="tap"?{kind,entry,nominal,pitch,pilot,threadDepth,hand}:{kind,entry};
    holes.push({id:h.id,side:g.side,x:h.x,y:h.y,dia:h.dia,top:h.top,bottom:h.bottom,
      through:h.through,reverse:!!h.reverse,web:h.web??null,rule});
  }
  return {drawing:meta.drawing,revision:meta.revision,model:cad.sha256,context,holes};
}
function factoryReuseProblems(state,drawing){
  const issues=[];
  if(![state.meta.drawing,state.meta.material,state.meta.revision,state.meta.datum].every(factoryReuseLabel)||
     !/^[a-f0-9]{64}$/.test(state.cad.sha256??""))
    issues.push("先確認圖號、版次、材料及定位基準。");
  if(state.library?.pending||!["box","round"].includes(state.blank.kind)||state.scan?.unresolved?.length||
    state.scan?.setups?.some(s=>s.pockets?.length)||state.groups.some(g=>g.holes.some(h=>h.kind!=="hole"||Math.abs(h.top)>1e-5)))
    issues.push("僅支援設備已確認且孔位完整的方料或圓料直孔件。");
  if(drawing.notes.length||drawing.rows.some(r=>r.status!=="candidate"))
    issues.push("圖面仍有差異或未定位要求，暫停套用工法。");
  if(!state.groups.length||new Set(state.groups.flatMap(g=>g.holes.map(h=>h.id))).size!==state.groups.reduce((n,g)=>n+g.holes.length,0))
    issues.push("沒有可核對的唯一孔位。");
  return issues;
}
function factoryReuseDrawing(state){
  return state.docs?.length&&typeof factoryAutoDrawing==="function"?factoryAutoDrawing(state):factoryProveDrawing(state);
}
function factoryReuseLearn(state,by,family=false){
  const shape=factoryReuseCurrent(state),drawing=factoryReuseDrawing(state);
  const issues=factoryReuseProblems(state,drawing);
  if(issues.length)throw Error(issues[0]);
  const result=state.plans?.[state.choice]?.result;
  if(!factoryReuseLabel(by)||!result?.verified||!result.programs?.length||
    !result.programs.every(p=>p.verified===true)||state.groups.some(g=>factoryIssue(g)||!["tap","drill"].includes(g.rule.kind)))
    throw Error("請由覆核者確認完整孔群工法與分面回讀後再收錄。");
  const recipe={...shape,id:crypto.randomUUID(),at:Date.now(),by,family,origin:"local"};
  factoryReuseValidate({kind:"factory_methods",version:1,demo:!!state.demo,revision:0,recipes:[recipe]},state.demo);
  return recipe;
}
// Stable physical identity is independent of STEP edge numbering. A moved
// hole appears as removed + new. A geometric analogue needs current drawing
// support, and is never allowed to supply a tap or a blind-hole rule.
function factoryReuseShape(h){
  return JSON.stringify([h.side,h.dia,h.top,h.bottom,h.through,h.reverse,h.web]);
}
function factoryReuseRuleKey(r){
  return JSON.stringify([r.kind,r.entry,r.nominal,r.pitch,r.pilot,r.threadDepth,r.hand]);
}
function factoryReuseDelta(state,current,r,explicit){
  const eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  const sameDrawing=current.drawing===r.drawing;
  const match=!sameDrawing?"similar":current.revision===r.revision&&current.model===r.model?"exact":"revision";
  const issues=[],changes=[],affected=new Set(),proposals=[];
  const labels={material:"材料",stock:"素材",box:"外框與餘量",placement:"模型擺放",datum:"定位基準",
    equipment:"設備",post:"後處理",tooling:"刀庫",vise:"虎鉗與墊塊"};
  const diff=Object.keys(labels).filter(k=>!eq(current.context[k],r.context[k]));
  if(diff.length){
    issues.push(uiText("條件變更")+" · "+diff.map(k=>uiText(labels[k])).join(" / "));
    affected.add("A");affected.add("B");
  }
  if(match!=="exact"&&!r.family)issues.push("這筆工法僅適用同圖同版。");
  const old=new Map(r.holes.map(h=>[h.id,h])),shapes=new Map(),groups=new Map();
  for(const g of state.groups)for(const h of g.holes)groups.set(h.id,g);
  for(const h of r.holes){
    const key=factoryReuseShape(h);
    if(!shapes.has(key))shapes.set(key,new Map());
    shapes.get(key).set(factoryReuseRuleKey(h.rule),h);
  }
  let identical=0;
  for(const h of current.holes){
    const previous=old.get(h.id),g=groups.get(h.id);
    old.delete(h.id);
    const key=factoryReuseShape(h),choices=shapes.get(key);
    const unchanged=previous&&previous.x===h.x&&previous.y===h.y&&factoryReuseShape(previous)===key;
    const chosen=h.rule.kind!=="review",different=chosen&&unchanged&&factoryReuseRuleKey(h.rule)!==factoryReuseRuleKey(previous.rule);
    const status=!previous?"new":!unchanged?"geometry":different?"method":"same";
    if(status==="same")identical++;
    else{
      changes.push({id:h.id,side:h.side,status,old:previous?.dia??null,now:h.dia});
      affected.add(h.side);if(h.reverse||previous?.reverse)affected.add("A");
    }
    if(chosen||issues.length)continue;
    let source;
    if(match==="exact"&&unchanged)source=previous;
    else if(match!=="exact"&&r.family&&explicit.has(g.no)&&choices?.size===1&&h.through&&(!previous||unchanged)){
      const item=choices.values().next().value;
      if(item.rule.kind==="drill")source=item;
    }
    if(source&&!factoryIssue({...g,holes:g.holes.filter(q=>q.id===h.id),rule:source.rule}))
      proposals.push({id:h.id,group:g.no,rule:structuredClone(source.rule),sourceId:source.id});
  }
  for(const h of old.values()){
    changes.push({id:h.id,side:h.side,status:"removed",old:h.dia,now:null});
    affected.add(h.side);if(h.reverse)affected.add("A");
  }
  if(match==="exact"&&changes.some(c=>c.status!=="method")){
    issues.push("同版模型的孔位資料不一致。");proposals.length=0;
  }
  if(match!=="exact"&&!changes.length)affected.add("A");
  if(affected.has("A"))affected.add("B");
  return {id:r.id,title:r.drawing+" · "+r.revision,source:r,match,identical,changes,affected:[...affected].sort(),issues,proposals};
}

function factoryReuseMatch(state){
  const result={count:0,best:null,candidates:[],issues:[],habits:[],revision:null};
  try{
    const data=factoryReuseRead(state),current=factoryReuseCurrent(state),drawing=factoryReuseDrawing(state);
    const explicit=new Set(factoryProveIntent(state,drawing).proposals);
    result.count=data.recipes.length;result.revision=data.revision;
    result.issues=factoryReuseProblems(state,drawing);
    const rank={exact:0,revision:1,similar:2},votes=new Map(),practices=new Map();
    for(const r of data.recipes){
      const row=factoryReuseDelta(state,current,r,explicit);
      if(row.match==="similar"&&(!r.family||row.issues.length||!row.proposals.length))continue;
      if(result.issues.length)row.proposals=[];
      // Threaded jobs require the original local review and exactly the
      // same model/revision. Never override a present-day drawing callout.
      row.proposals=row.proposals.filter(p=>p.rule.kind!=="tap"||
        r.origin==="local"&&!drawing.rows.some(d=>d.ids?.includes(p.id)));
      for(const p of row.proposals){
        const v=votes.get(p.id),priority=rank[row.match];
        if(!v||priority<v.priority)votes.set(p.id,{priority,keys:new Set([factoryReuseRuleKey(p.rule)])});
        else if(v.priority===priority)v.keys.add(factoryReuseRuleKey(p.rule));
      }
      if(!row.issues.length&&r.origin==="local"&&r.family)for(const h of r.holes){
        if(h.rule.kind!=="drill"||!h.through)continue;
        const key=factoryReuseShape(h);
        if(!practices.has(key))practices.set(key,{diameter:h.dia,depth:h.top-h.bottom,side:h.side,by:new Map()});
        const by=practices.get(key).by;
        if(!by.has(h.rule.entry))by.set(h.rule.entry,new Set());
        by.get(h.rule.entry).add(r.drawing);
      }
      result.candidates.push(row);
    }
    for(const row of result.candidates){
      const eligible=row.proposals.filter(p=>{
        const v=votes.get(p.id);
        return v.priority===rank[row.match]&&v.keys.size===1;
      });
      if(eligible.length<row.proposals.length)row.issues.push("同一孔位有衝突或更相符的工法，已排除此孔。");
      row.proposals=eligible;
    }
    for(const {by,...profile} of practices.values())for(const [entry,jobs] of by)
      result.habits.push({...profile,entry,count:jobs.size,conflict:by.size>1});
    result.candidates.sort((a,b)=>Number(!a.proposals.length)-Number(!b.proposals.length)||
      rank[a.match]-rank[b.match]||b.proposals.length-a.proposals.length||b.identical-a.identical||b.source.at-a.source.at);
    result.best=result.candidates.find(c=>c.proposals.length)??null;
    const currentKey=JSON.stringify([current,drawing]);
    for(const c of result.candidates){c.revision=data.revision;c.currentKey=currentKey;}
    result.current=current;
  }catch(e){
    result.issues=[e.message];result.best=null;result.candidates=[];
  }
  return result;
}
function factoryReuseRules(state,candidate){
  const r=factoryReuseMatch(state),fresh=r.candidates.find(c=>c.id===candidate?.id);
  if(!fresh?.proposals.length||r.issues.length||r.revision!==candidate.revision||
     JSON.stringify(fresh)!==JSON.stringify(candidate))throw Error("工單或工法已變更，請重新比對。");
  const rules=new Map();
  for(const g of state.groups)for(const h of g.holes)rules.set(h.id,structuredClone(g.rule));
  for(const p of fresh.proposals)if(rules.get(p.id)?.kind==="review")rules.set(p.id,structuredClone(p.rule));
  return rules;
}
function factoryReuseMerge(before,payload){
  const data=factoryReuseValidate(payload,before.demo),all=new Map(before.recipes.map(r=>[r.id,r]));
  for(const r of data.recipes){
    const imported={...r,origin:"import"},prev=all.get(r.id);
    if(prev){
      if(JSON.stringify({...prev,origin:"import"})!==JSON.stringify(imported))
        throw Error("同一工法代號的內容不同，未匯入。");
    }else all.set(r.id,imported);
  }
  return factoryReuseValidate({...before,recipes:[...all.values()]},before.demo).recipes;
}
function factoryReusePanel(host,state,ctx){
  const {add,table,button,section,raw,bar,upload}=ctx.view;
  const labels={exact:"同圖同版",revision:"客戶改版",similar:"相似件",new:"新增",removed:"移除",geometry:"孔型或位置改變",method:"工法改變"};
  const describe=r=>r.kind==="tap"?"M"+r.nominal+" × "+r.pitch+" / Ø"+r.pilot+" / "+r.threadDepth+" mm · "+r.hand:uiText("鑽孔");
  function render(selected){
    const data=factoryReuseRead(state),result=factoryReuseMatch(state);
    host.replaceChildren();
    const intro=section(host,"智慧工法庫");
    add(intro,"p","只帶入待確認孔位的工法。量測、公差、刀補、程式與簽核不沿用，套用後重新計算與回讀。");
    add(intro,"p",state.demo?"範例工法只存在本次演練。":"工法庫儲存在目前瀏覽器來源。更換工作站或連線位址前請先匯出。");
    const controls=bar(intro),reviewer=add(controls,"input");
    reviewer.dataset.reuse="by";reviewer.placeholder=uiText("工法覆核者");reviewer.maxLength=160;
    reviewer.value=state.reviewer?.name??"";
    const label=add(controls,"label"),family=add(label,"input");
    family.type="checkbox";family.dataset.reuse="family";
    add(label,"span","提供同條件的改版與相似件參考");
    button(controls,"覆核並收錄本單工法","reuse-save",async()=>{
      const recipe=factoryReuseLearn(state,reviewer.value.trim(),family.checked);
      await factoryReuseWrite(state,data,[recipe,...data.recipes]);render(recipe.id);
    },"fp-primary");
    button(controls,"匯出工法庫","reuse-export",()=>downloadText("Open-JCAM-methods.json",JSON.stringify(data),"application/json")).disabled=!data.recipes.length;
    upload(controls,"匯入工法庫","reuse-import",async text=>{
      const recipes=factoryReuseMerge(data,JSON.parse(text));
      await factoryReuseWrite(state,data,recipes);render();
    });
    for(const issue of result.issues)add(intro,"p",issue,"fp-warning");
    const record=result.candidates.find(c=>c.id===selected)??result.candidates[0];
    if(record){
      const delta=section(host,"改版差異與相依工序");
      const choose=add(delta,"select");choose.dataset.reuse="match";
      for(const r of result.candidates){
        const option=raw(choose,"option",uiText(labels[r.match])+" · "+r.title+" · "+r.source.by+" · "+r.proposals.length);
        option.value=r.id;option.selected=r===record;
      }
      choose.onchange=()=>render(choose.value);
      raw(delta,"p",uiText("未變更")+" "+record.identical+" · "+uiText("須重驗裝夾")+" "+(record.affected.join(" → ")||"—"));
      add(delta,"p","A 面變動會影響翻面承靠及後續剩料。此表只預覽影響範圍，最終仍須重驗整件。");
      for(const issue of record.issues)add(delta,"p",issue,"fp-warning");
      if(record.changes.length)table(delta,"reuse-delta",["孔號","面","變更","原孔徑 mm","新孔徑 mm"],
        record.changes.map(c=>[c.id,c.side,uiText(labels[c.status]),c.old,c.now]));
      if(record.proposals.length){
        table(delta,"reuse-proposals",["孔群","孔號","來源孔號","工法","允許進刀面"],record.proposals.map(p=>[
          p.group,p.id,p.sourceId,describe(p.rule),p.rule.entry]));
        button(delta,"確認所列工法並重算","reuse-apply",()=>ctx.applyRules(factoryReuseRules(state,record)),"fp-primary");
      }else add(delta,"p","沒有可唯一套用的待確認孔位。");
    }else add(intro,"p","尚無相符的已覆核工法。");
    if(result.habits.length){
      const habits=section(host,"工廠常用工法");
      add(habits,"p","依同條件本機覆核的不同圖號統計，重複收錄同圖不加權。進刀面不一致時保留差異。");
      table(habits,"reuse-habits",["面","孔徑 mm","深度 mm","允許進刀面","圖號數","狀態"],result.habits.map(h=>[
        h.side,h.diameter,h.depth,h.entry,h.count,uiText(h.conflict?"待核對":"僅供參考")]));
    }
    if(data.recipes.length){
      const all=section(host,"工法明細");
      add(all,"p","匯入資料不驗證覆核者身分，只提供直孔建議。移除前可先匯出備份。");
      table(all,"reuse-library",["圖號","版次","材料","覆核者","來源","收錄時間","範圍","操作"],data.recipes.map(r=>[
        r.drawing,r.revision,r.context.material,r.by,uiText(r.origin==="local"?"本機":"匯入"),new Date(r.at).toLocaleString(),
        uiText(r.family?"改版與相似件":"同圖同版"),cell=>button(cell,"移除","reuse-remove",async()=>{
          if(!confirm(uiText("確定移除此筆工法？")))return;
          await factoryReuseWrite(state,data,data.recipes.filter(item=>item.id!==r.id));render();
        })]));
    }
  }
  render();
}
