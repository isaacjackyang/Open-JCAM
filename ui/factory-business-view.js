// Plant reports and validated local snapshots.
// Keep sample, unsaved edits and synchronized revisions separate. Data from
// ERP is always treated as text, including in the local purchase draft.
function factoryBusinessDialog(sample=null){
  const add=factoryScheduleNode,local=factoryScheduleLocal;
  const d=el("dialog",undefined,"fb-dialog");
  const head=add(d,"header");
  add(head,"strong","工廠營運");
  const mode=add(head,"span"),nav=add(head,"nav");
  const tools=add(d,"div",undefined,"fb-tools");
  const status=add(d,"output");status.setAttribute("role","status");
  const body=add(d,"div",undefined,"fb-body");
  let src,report,demo=!!sample,key="daily",draft=null,timer,busy=false,job="",premium=0;
  const number=n=>Number.isFinite(n)?n.toLocaleString("en-US",{maximumFractionDigits:2}):"—";
  const date=t=>local(t).replace("T"," ")||"—";
  const raw=(p,t,v,cls)=>uiVerbatim(add(p,t,v??"—",cls));
  const groups={suppliers:"供應商",tools:"刀具壽命",service:"設備保養",sales:"客戶與外包",quality:"品質紀錄"};
  const labels={kind:"種類",id:"代號",vendor:"供應商",lead:"交期 天",pack:"包裝量",minimum:"最小量",price:"單價",express:"急件 天",rushPrice:"急件單價",
    life:"壽命 分",used:"已用 分",reserve:"備刀數",since:"用量基準時間",interval:"間隔 小時",last:"上次保養表時",duration:"保養 分",until:"停排至",
    customer:"客戶",received:"實收金額",externalCost:"整單外包費",externalHours:"外包 小時",code:"不良代碼",tool:"刀號",operator:"人員代號",defects:"不良數"};
  const kinds={material:"素材",tool:"刀具",fixture:"治具"};
  const tell=(text="",bad=false)=>{status.textContent=text;status.classList.toggle("warn",bad);};
  async function run(fn){
    if(busy)return;
    busy=true;nav.inert=tools.inert=body.inert=true;
    try{tell();await fn();}
    catch(e){tell(e.message,true);}
    finally{busy=false;nav.inert=tools.inert=body.inert=false;}
  }
  function button(p,title,id,fn){
    const n=add(p,"button",title);
    n.type="button";n.dataset.business=id;n.onclick=()=>run(fn);return n;
  }
  function select(p,items,value,fn){
    const input=add(p,"select");
    for(const [k,v] of items)raw(input,"option",v).value=k;
    input.value=value;input.onchange=()=>fn(input.value);return input;
  }
  function section(title,parent=body){
    const s=add(parent,"section");add(s,"h3",title);return s;
  }
  function table(p,id,cols,rows){
    const wrap=add(p,"div",undefined,"fb-scroll"),t=add(wrap,"table");
    t.dataset.business=id;
    const tr=add(add(t,"thead"),"tr");
    for(const text of cols)add(tr,"th",text);
    const tb=add(t,"tbody");
    for(const row of rows){
      const line=add(tb,"tr");
      for(const value of row){
        const cell=add(line,"td");
        if(typeof value==="function")value(cell);
        else if(typeof value==="number")cell.textContent=number(value);
        else uiVerbatim(cell).textContent=value||"—";
      }
    }
    if(!rows.length)add(add(tb,"tr"),"td","尚無資料").colSpan=cols.length;
  }
  const badge=(text,bad)=>cell=>add(cell,"span",text,bad?"fb-bad":"fb-ok");
  function daily(){
    const {purchases,tools,plan,services,detail,model,now}=report;
    const day=new Date(now).setHours(0,0,0,0);
    const today=detail.filter(r=>r.at>=day&&r.at<=now),priced=today.filter(r=>r.profit!=null);
    const sum=k=>today.reduce((v,r)=>v+(r[k]??0),0);
    const grid=add(body,"div",undefined,"fb-cards");
    const metric=(name,value,bad,target)=>{
      const c=button(grid,"",target+"-card",()=>change(target));
      add(c,"span",name);raw(c,"strong",value,bad?"warn":"");
    };
    const late=plan.filter(r=>r.late>0).length;
    const blocked=plan.filter(r=>r.reason).length+model.issues.length;
    metric("預計逾期",number(late),late,"compare");
    metric("待排除",number(blocked),blocked,"compare");
    metric("採購與催料",number(purchases.length),purchases.length,"buy");
    const alerts=tools.filter(t=>t.expired).length+services.filter(s=>s.alarm||s.hit||s.balance<=0&&s.balance!=null).length;
    metric("刀具與保養預警",number(alerts),alerts,"asset");
    metric("今日良品／投入",number(sum("good"))+" / "+number(sum("qty")),sum("reject"),"trace");
    metric("今日毛利試算",number(priced.length===today.length&&priced.length?sum("profit"):null),sum("profit")<0,"trace");
    const next=section("優先處理");
    const actions=[];
    for(const r of model.issues)actions.push([r.id,factoryScheduleProblem(r.why),"—","compare"]);
    for(const s of services)if(s.alarm||s.hit||s.balance!=null&&s.balance<=0)
      actions.push([s.id,uiText(s.alarm?"尚有警報":"保養到期或排程內將到期"),date(s.gap),"asset"]);
    for(const t of tools)if(t.expired||t.planned>t.left&&t.left!=null)
      actions.push([t.id,uiText(t.expired?"已達刀具壽命":"備妥替換刀"),date(t.first),"asset"]);
    for(const p of purchases)actions.push([p.id,uiText(p.count?"採購":"催料")+" × "+number(p.count||p.expedite),date(p.last??p.first),"buy"]);
    for(const r of plan)if(r.reason||r.late)actions.push([r.id,r.reason?factoryScheduleProblem(r.reason):uiText("預計逾期"),date(r.delivery),"compare"]);
    table(next,"actions",["代號","事項","相關時間","查看"],actions.map(([id,why,at,target])=>[id,why,at,cell=>
      button(cell,tabs[target],"go-"+target,()=>{job=id;change(target);})]));
    const agenda=section("生產與出貨");
    table(agenda,"orders",["工單","機台","開工","交貨","逾期 分","延遲費","毛利試算"],plan.map(r=>[r.id,r.machine,date(r.start),date(r.delivery),r.late,r.late==null?null:r.fee,r.late==null?null:r.profit]));
    add(agenda,"p","今日依完工時間統計。缺交期、成本或售價時金額留空，估算來源請至品質與客戶核對。");
  }
  function buy(){
    const s=section("採購與催料建議"),list=report.purchases;
    add(s,"p","依最早需求、現有庫存與在途量計算。已訂足的只催料，採購量依最小量及包裝進位。");
    button(s,"下載採購草稿","download",()=>downloadText("Open-JCAM-purchase.json",
      JSON.stringify({draft:true,demo,at:src.now,items:list},null,2),"application/json")).disabled=!list.length;
    table(s,"buy-list",["料號","需求","缺口","建議採購","催料","最晚下單","首次需求","供應商","關聯工單"],list.map(p=>[
      p.id,p.used,p.short,p.count,p.expedite,date(p.last),date(p.first),p.vendor,p.orders.join(" / ")]));
    const q=section("普通與加急成本比較");
    table(q,"offers",["料號","方式","到貨","採購額","全廠延遲費","合計","判斷"],list.flatMap(p=>p.scenarios.map((c,i)=>[
      p.id,uiText(c.fast?"加急":"普通"),date(c.arrival),c.cost,c.fee,c.total,
      badge(c.total==null?"資料待補":i===0&&p.scenarios.length>1?"合計較低":"試算",c.total==null)])));
    add(q,"p","逐筆補貨後重排，其他缺口仍在時不排名。未建檔、缺交期或超過試算上限會保留空值。草稿不會送出訂單。");
  }
  function asset(){
    const {services,tools,now}=report;
    const t=section("刀具用量及備刀");
    table(t,"life",["刀號","壽命 分","基準已用","新增實績","剩餘 分","預排切削 分","備刀數","缺切削時間的工單","狀態"],tools.map(x=>[
      x.id,x.life,x.used,x.observed,x.left,x.planned,x.spares,x.unknown,badge(x.expired?"已達刀具壽命":x.left==null||x.unknown?"待核對":"試算",x.expired||x.left==null||x.unknown)]));
    add(t,"p","用量基準之後的分刀實績才列入。未提供刀次或切削時間的工單不推估用量，請核對實刀編號與換刀時間。");
    const s=section("設備保養與異常");
    table(s,"service",["機台","運轉 小時","停機次數","未結警報","距保養 小時","預計到期工單","空檔起點","停排至","操作"],services.map(x=>[
      x.id,x.meter,x.stops,x.events,x.balance,x.hit,date(x.gap),date(x.until),cell=>{
        if(!x.duration||x.until>now||report.model.find(x.id)?.wip)return;
        button(cell,"立即保養停排","hold",async()=>{
          const data=structuredClone(report.model.ledger);
          data.business.service.find(r=>r.id===x.id).until=now+Math.round(x.duration*60000);
          await save(data);
        });
      }]));
    add(s,"p","空檔以目前排程推算，須另核對維修人力與班別。停排只保留排程時間，不控制機台。");
  }
  function compare(){
    const s=section("全廠方案試算"),jobs=report.model.jobs;
    if(!jobs.length){add(s,"p","尚無資料");return;}
    if(!jobs.some(j=>j.id===job))job=(jobs.find(j=>!j.assigned&&!j.rush)??jobs[0]).id;
    const bar=add(s,"div",undefined,"fb-line");
    add(bar,"span","工單");
    select(bar,jobs.map(j=>[j.id,j.id]),job,id=>{job=id;show();}).dataset.business="order";
    add(bar,"span","每機加班加價／小時");
    const input=add(bar,"input");input.type="number";input.min=0;input.value=premium;
    input.onchange=()=>{if(input.value!==""&&input.valueAsNumber>=0)premium=input.valueAsNumber;show();};
    const names={base:"原排程",overtime:"加班",route:"轉機",external:"整單外包",split:"拆批"};
    const rows=factoryBusinessCompare(report,job,premium);
    table(s,"alternatives",["方案","機台","本單交貨","本單逾期 分","全廠成本","全廠延遲費","全廠毛利","加班 分","受影響","排不進"],rows.map(r=>[
      uiText(names[r.kind]),r.machine,date(r.delivery),r.late,r.cost,r.fee,r.profit,r.extraMinutes,r.delayed,r.blocked]));
    add(s,"p","僅比較合格機台。派工、鎖機及在製工單保留原安排。拆批分攤材料並重計兩次準備，外包採整單含料交付報價。");
    add(s,"p","依全廠結果排序。未填入加班加價時以原費率計算。任何試算均不會自動改派或發包。");
  }
  function trace(){
    const {customers,detail}=report;
    const s=section("客戶獲利");
    table(s,"customers",["客戶","有金額／批次","含估算批次","銷售額","毛利試算","毛利率","不良／投入"],customers.map(g=>[
      g.customer,g.priced+" / "+g.batches,g.estimated,g.priced?g.revenue:null,g.priced?g.profit:null,
      g.revenue?number(g.profit/g.revenue*100)+"%":"—",g.bad+" / "+g.qty]));
    add(s,"p","有實收先採實收，否則以成交單價乘良品。缺金額批次不計入毛利，估值與實收請分開核對。");
    const q=section("批次品質追溯");
    const search=add(q,"input");search.placeholder=uiText("批次、圖號、客戶、機台、刀號或人員");
    const host=add(q,"div");
    const update=()=>{
      host.replaceChildren();
      const term=search.value.trim().toLowerCase();
      table(host,"trace-list",["批次","圖號","工單","完工","機台","人員","刀號","不良代碼","登錄／實際不良","客戶","收入","成本","毛利試算","來源"],
        detail.filter(r=>!term||Object.values(r).join(" ").toLowerCase().includes(term)).map(r=>[
          r.id,r.drawing,r.work,date(r.at),r.machine,r.operator,r.tool,r.code,cell=>add(cell,"span",number(r.defects)+" / "+number(r.reject),
            r.defects!=null&&r.defects!==r.reject?"warn":""),r.customer,r.revenue,r.total,r.profit,
          badge(r.unmatched?"未匹配":r.estimated?"含估算":"已匹配",r.unmatched||r.estimated)]));
    };
    search.oninput=update;update();
  }
  function edit(){
    draft??=structuredClone(report.config);
    const bar=add(body,"div",undefined,"fb-line");
    button(bar,"儲存並重算","save",async()=>{
      const data=structuredClone(report.model.ledger);
      data.business=draft;
      await save(factoryScheduleCheck(data));
      change("daily");
    });
    button(bar,"取消修改","cancel",()=>{draft=null;change("daily");});
    add(bar,"span","代號需與排程、刀號或批次完全一致。金額空白表示未知。");
    const {model}=report;
    const rowsById={suppliers:[...report.purchases,...(model.resources??[]).filter(r=>kinds[r.kind])],
      tools:report.tools,service:report.services,sales:[...report.detail,...model.jobs],quality:report.detail};
    const defaults={
      suppliers:{kind:"material",vendor:"",lead:0,pack:1,minimum:1,price:null,express:0,rushPrice:null},
      tools:{life:null,used:0,reserve:0,since:src.now},service:{interval:null,last:0,duration:60,until:0},
      sales:{customer:"",received:null,externalCost:null,externalHours:null},quality:{code:"",operator:"",tool:"",defects:0}};
    const optional=["price","rushPrice","received","externalCost","externalHours"];
    for(const [name,fields] of Object.entries(factoryBusinessSchema)){
      const s=section(groups[name]),rows=draft[name],choices=rowsById[name];
      const list=add(s,"datalist");list.id="fb-"+name;
      for(const id of new Set(choices.map(c=>c.id)))raw(list,"option",id).value=id;
      const host=add(s,"div");
      const draw=()=>{
        host.replaceChildren();
        table(host,"edit-"+name,[...fields.map(k=>labels[k]),""],rows.map((r,i)=>[
          ...fields.map(k=>cell=>{
            if(k==="kind"){
              select(cell,Object.keys(kinds).map(key=>[key,uiText(kinds[key])]),r.kind,v=>{r.kind=v;});
              return;
            }
            const n=add(cell,"input");n.dataset.field=k;n.setAttribute("aria-label",uiText(labels[k]));
            const clock=["until","since"].includes(k),numeric=!["id","vendor","code","tool","operator","customer"].includes(k);
            n.type=clock?"datetime-local":numeric?"number":"text";
            if(k==="id")n.setAttribute("list",list.id);
            if(n.type==="number"){n.step="any";n.min=0;}
            n.value=clock?local(r[k]):r[k]??"";
            n.oninput=()=>{r[k]=clock?n.value?new Date(n.value).getTime():0:
              numeric?n.value===""&&optional.includes(k)?null:n.valueAsNumber:n.value.trim();};
          }),
          cell=>button(cell,"移除","remove",()=>{rows.splice(i,1);draw();})]));
      };
      draw();
      button(s,"新增","add-"+name,()=>{
        const hint=choices.find(x=>!rows.some(r=>r.id===x.id&&(name!=="suppliers"||r.kind===x.kind)));
        const row={id:hint?.id??"",...defaults[name]};
        if(name==="suppliers"&&hint)row.kind=hint.kind;
        if(name==="tools")row.life=hint?.life??null;
        if(name==="quality"){row.defects=hint?.reject??0;row.tool=hint?.tool??"";}
        rows.push(row);draw();host.querySelector("tbody tr:last-child input")?.focus();
      });
    }
  }
  const tabs={daily:"今日看板",buy:"採購預測",asset:"刀具與設備",compare:"排程比較",trace:"品質與客戶",edit:"營運設定"};
  function change(next){
    if(draft&&key==="edit"&&next!=="edit")throw Error("請先儲存或取消修改。");
    key=next;show();
  }
  function show(){
    if(!report)return;
    for(const n of nav.children)n.setAttribute("aria-pressed",String(n.dataset.business===key));
    mode.textContent=uiText(demo?"範例資料":"現場資料")+" · "+date(src.now);
    live.hidden=!demo||!!sample;example.hidden=demo;
    for(const n of [sync,autoLabel,upload])n.hidden=demo||key==="edit";
    refresh.hidden=demo||key==="edit";
    example.disabled=live.disabled=key==="edit";
    stamp.textContent=uiText("最近同步")+"   "+date(report.config.asOf);
    body.replaceChildren();body.scrollTop=0;
    ({daily,buy,asset,compare,trace,edit})[key]();
  }
  async function save(data){
    if(!d.open)return;
    src.data=demo?structuredClone(data):await factoryScheduleIO(data);
    report=factoryBusinessReport(src);
    draft=null;
    if(key!=="edit")show();
    tell(demo?"僅更新本次範例。":"已儲存並重算。");
  }
  async function load(useDemo){
    const next=useDemo?structuredClone(sample??factoryBusinessDemo()):await factoryScheduleRead();
    if(!d.open)return;
    const nextReport=factoryBusinessReport(next);
    src=next;report=nextReport;demo=useDemo;
    draft=null;job="";premium=0;
    if(demo)auto.checked=false;
    change("daily");
  }
  async function accept(payload,automatic=false){
    if(!d.open||demo||draft)return;
    const latest=await factoryScheduleRead();
    if(automatic&&latest.data.business?.asOf===payload?.asOf){
      src=latest;report=factoryBusinessReport(src);show();return;
    }
    const next=factoryBusinessImport(latest,payload);
    if(!d.open)return;
    const data=await factoryScheduleIO(next);
    src={...latest,data};report=factoryBusinessReport(src);show();tell("已同步並重算。");
  }
  async function synchronize(automatic=false){
    const bridge=document.querySelector('meta[name="axiscam-step"]');
    if(!bridge)throw Error("請使用桌面版或匯入營運檔。");
    const r=await fetch("/factory-feed/erp",{headers:{"X-AxisCAM-Key":bridge.content},cache:"no-store",redirect:"error",signal:AbortSignal.timeout(15000)});
    if(!r.ok)throw Error("營運來源未設定或無法讀取，保留原資料。");
    const envelope=await r.json();
    await accept(JSON.parse(envelope.text),automatic);
  }
  for(const [id,title] of Object.entries(tabs))button(nav,title,id,()=>change(id));
  const close=button(head,"關閉","close",()=>d.close());
  const example=button(tools,"營運範例","demo",()=>load(true)),live=button(tools,"返回現場","live",()=>load(false));
  const refresh=button(tools,"重新讀取","refresh",()=>load(false));
  const sync=button(tools,"同步 ERP","sync",()=>synchronize());
  const file=add(tools,"input");file.hidden=true;file.type="file";file.accept=".json";file.dataset.business="file";
  file.onchange=()=>run(async()=>{
    const f=file.files[0];file.value="";
    if(!f)return;
    if(f.size>2097152)throw Error("營運檔案上限為 2 MB。");
    await accept(JSON.parse(await f.text()));
  });
  const upload=button(tools,"匯入營運檔","upload",()=>file.click());
  const autoLabel=add(tools,"label"),auto=add(autoLabel,"input");
  auto.type="checkbox";add(autoLabel,"span","開啟時每分鐘同步 ERP");
  auto.onchange=()=>{if(auto.checked)run(()=>synchronize(true));};
  const stamp=add(tools,"span");
  timer=setInterval(()=>{if(d.open&&auto.checked&&!demo&&!draft&&!busy)run(()=>synchronize(true));},60000);
  document.body.append(d);d.showModal();
  run(()=>load(!!sample));close.focus();
  return new Promise(resolve=>{d.onclose=()=>{clearInterval(timer);d.remove();resolve();};});
}
