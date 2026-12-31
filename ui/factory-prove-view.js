// Commissioning desk. Captures are transient. A positive comparison here
// can open a rehearsal, but only external site procedures can release work.
async function factoryProveDialog(state){
  const add=factoryScheduleNode,raw=(to,tag,text,cls)=>uiVerbatim(add(to,tag,text,cls));
  const stamp=t=>factoryScheduleLocal(t).replace("T"," ")||"—";
  const fmt=v=>Number.isFinite(v)?String(+v.toFixed(4)):v??"—";
  const result=factoryProveSource(state),demo=!!state.demo;
  const hardware=await factoryProveHash(factoryProveEquipment(state));
  const base=factoryProveProfile(state,hardware);
  const ctx={demo,base,plan:state.report?.snapshot_sha256||"",job:"",lot:demo?"TRAIN-008":"",ready:false,
    data:{},store:{revision:0,profiles:[],logs:[]},profile:structuredClone(base),actual:null,cam:factoryProveCam(state),
    hardware,watch:{events:[],pending:null,config:null,report:null}};
  const d=el("dialog",undefined,"feng-dialog fp-dialog"),head=add(d,"header");
  add(head,"strong",demo?"上機核對範例":"上機核對");
  raw(head,"span",state.meta.drawing+" · "+state.meta.revision);
  const nav=add(head,"nav"),footer=add(d,"div",undefined,"fp-summary"),message=add(d,"output");
  const body=add(d,"div",undefined,"feng-body fp-body");
  const tabs={overview:"核對總覽",station:"機台與實刀",verify:"程式比對",watch:"現場防護",twin:"防撞",fixture:"裝夾",cam:"製程",improve:"改善方案",floor:"現場與首件",records:"驗收紀錄"};
  const labels={machine:"機台代號",controller:"控制器",firmware:"韌體版本",post:"後處理與版次",fixture:"治具與版次"};
  const stages={blocked:"待排除",baseline:"控制器基準",trial:"受控試切",first:"首件檢驗",approval:"廠內核准",revoked:"已撤銷",failed:"驗收未通過",review:"待廠內覆核",revoke:"撤銷"};
  let busy=false,page="overview",action=null,dirty=false,timeout,auto=false;
  const native=!!document.querySelector('meta[name="axiscam-step"]');
  function tell(t="",error=false){message.textContent=t;message.classList.toggle("fp-error",error);}
  async function run(fn){
    if(busy||!d.open)return;
    const focused=document.activeElement;
    busy=true;body.inert=nav.inert=true;
    try{tell();await fn();}
    catch(e){
      if(e.proofConflict){
        ctx.actual=null;auto=false;invalidate(false);
        ctx.stationError=e.message;
        if(d.open&&page!=="station")await show("overview");
      }
      tell(e.message,true);
    }
    finally{
      busy=false;body.inert=nav.inert=false;
      if(d.open&&focused?.isConnected&&body.contains(focused)&&focused.tagName==="INPUT"&&!focused.disabled)
        focused.focus({preventScroll:true});
      else if(d.open&&page==="floor")body.querySelector('[data-proof-floor="scan"]:enabled')?.focus({preventScroll:true});
    }
  }
  function section(p,title){
    const s=add(p,"section",undefined,"fp-card");add(s,"h3",title);return s;
  }
  const bar=p=>add(p,"div",undefined,"fp-line");
  function button(p,text,key,fn,cls){
    const b=add(p,"button",text,cls);b.type="button";b.dataset.prove=key;b.onclick=()=>run(fn);return b;
  }
  function upload(p,text,key,read,accept=".json"){
    const input=add(p,"input");input.hidden=true;input.type="file";input.accept=accept;input.dataset.prove=key+"-file";
    input.onchange=()=>run(async()=>{
      const f=input.files[0];input.value="";if(!f)return;
      if(f.size>2097152)throw Error("檔案上限 2 MB。");
      await read(await f.text());
    });
    return button(p,text,key,()=>input.click());
  }
  function field(p,name,k,value,edit,number=false){
    const label=add(p,"label");
    if(name)add(label,"span",name);
    const input=add(label,"input");input.dataset.proveField=k;input.type=number?"number":"text";
    if(number)input.step="any";else input.maxLength=160;
    input.value=value??"";
    input.oninput=()=>edit(number?Number.isFinite(input.valueAsNumber)?input.valueAsNumber:null:input.value.trim());
    return input;
  }
  function table(p,key,cols,rows){
    const wrap=add(p,"div",undefined,"fp-scroll"),t=add(wrap,"table");
    t.dataset.prove=key;const header=add(add(t,"thead"),"tr");
    for(const title of cols)add(header,"th",title);
    const tb=add(t,"tbody");
    for(const row of rows){
      const tr=add(tb,"tr");
      for(const v of row){
        const td=add(tr,"td");
        if(typeof v==="function")v(td);
        else uiVerbatim(td).textContent=fmt(v);
      }
    }
    if(!rows.length)add(add(tb,"tr"),"td","尚無資料").colSpan=cols.length;
  }
  ctx.view={section,table,button,add,upload,show,raw,bar};
  ctx.suggest=next=>{action=next;d.close();};
  ctx.practice=async kind=>{
    const input=factoryWatchScenario(state,ctx,kind);
    const report=await desktopCall("factory-watch",input);
    const w=ctx.watch;
    w.practiceBlocked=report.status!=="review";w.policy=input.policy;w.observation=input.observation;w.report=report;
    w.events.unshift({at:report.cursor.at,sequence:report.cursor.sequence,side:report.side,op:report.op,mode:report.mode,
      status:report.status,issues:report.issues.map(i=>i.code)});
    w.events.length=Math.min(w.events.length,60);
    await verify();await show("watch");
  };
  ctx.configure=async data=>{
    factoryProveCheckProfile(ctx.profile,base);
    auto=false;ctx.actual=null;invalidate();
    await factoryWatchInitialize(state,ctx,data);
    await verify();await show("watch");
  };
  ctx.readWatch=async data=>{
    auto=ctx.watch.connected=!data;
    await capture(async()=>factoryProveReadSnapshot(data??await factoryProveFeed(),state,ctx),"watch");
  };
  ctx.apply=p=>{action={vise:p};d.close();};
  ctx.accept=rules=>{action={rules};d.close();};
  ctx.changed=()=>summary();
  const fresh=()=>!!ctx.check?.matched&&ctx.check.expires_at>Date.now()&&ctx.actual?.captured_at<=Date.now();
  ctx.canEdit=()=>d.open&&page==="floor"&&(!busy||ctx.permit)&&!dirty&&ctx.ready===true&&fresh()&&(demo||factoryWatchFresh(ctx));
  if(!demo)ctx.scan=(item,ticket)=>run(async()=>{
    const before=factoryProveInspection(state,ctx),step=before.step,w=ctx.watch;
    if(!step||before.blocked||before.pending||item.value.trim()!==before.token)
      throw Error("工單或步驟不符，進度未變更。");
    const target=factoryWatchStep(state,ctx);
    const boundary=["job","fixture","flip","program","measure"].includes(step.kind);
    await currentStore();
    if(boundary&&w.connected){
      invalidate(false);ctx.actual=null;
      try{
        ctx.actual=factoryProveReadSnapshot(await factoryProveFeed(),state,ctx);
        await verify(target.phase);
      }catch(e){w.error=e.message;ctx.ready=false;await show("watch");throw e;}
    }
    if(!ctx.ready||!factoryWatchFresh(ctx)||w.report.side!==target.side||
       w.report.mode!==(target.phase==="inspect"?"complete":"ready")||
       boundary&&(w.lastBoundary===w.sample||w.observedStep!==target.step)){
      await show("watch");
      throw Error("此步驟需更新本面狀態，未確認前不記錄掃碼。");
    }
    if(!d.open||page!=="floor")return;
    ctx.permit=step.id;
    try{factoryProofEdit(state,ctx,item,ticket);}
    finally{ctx.permit=null;}
    if(boundary)w.lastBoundary=w.sample;
    await show("floor");
  });
  function invalidate(reset=true){
    clearTimeout(timeout);ctx.check=null;ctx.ready=false;
    if(reset){ctx.data={};ctx.job="";ctx.watch.connected=false;}
    summary();
  }
  function summary(){
    footer.replaceChildren();
    add(footer,"strong",demo?"教學資料 · 禁止上機":"僅供實機驗收準備 · 未授權上機");
    raw(footer,"span",[ctx.profile.machine||"—",ctx.lot||"—",state.order.qty+" pcs"].join("   /   "));
    const s=ctx.check?.status;
    add(footer,"span",!fresh()?"快照待核對":uiText(stages[s]||"待排除"),!fresh()?"fp-warning":"");
    if(ctx.job)raw(footer,"code",ctx.job.slice(0,12));
  }
  function blockers(){
    return [...new Set([...(ctx.stationError?[ctx.stationError]:[]),
      ...(!ctx.check?["缺少有效機台核對。"]:ctx.check.issues.map(i=>i.path+" · "+i.message)),
      ...factoryWatchIssues(ctx),
      ...(ctx.cam.issues??[]),
      ...(ctx.collision?.status==="review"?[]:ctx.collision?.reasons?.length?ctx.collision.reasons:["防撞覆核不完整。"]),
      ...(ctx.check&&!fresh()&&ctx.check.matched?["機台快照已過期，請重新讀取。"]:[]),
      ...(result?.inferred_setups?.length?["尚有推定的工件座標。"]:[]),
      ...(result?.inferred_stock?["毛坯尺寸未量測。"]:[]),
      ...(state.library?.pending?["請先儲存或取消設備修改。"]:[]),
      ...(!state.meta.datum||state.vise?.assumed?["靠邊與夾持方式待核對"]:[]),
      ...(state.issues??[]),...(state.stockWarnings??[]),...(result?.blockers??[]),
      ...ctx.tools.flatMap(r=>r.issues.map(v=>r.id+" · "+uiText(v)))])];
  }
  const rows=()=>ctx.store.logs.filter(e=>e.binding===ctx.check?.binding);
  async function currentStore(){
    if(demo||!native)return;
    let latest;
    try{latest=await factoryProveIO();}
    catch(e){e.proofConflict=true;throw e;}
    if(latest.revision!==ctx.store.revision){
      const e=Error("實機檔案已變更，請重新讀取。");e.proofConflict=true;throw e;
    }
  }
  async function verify(phase){
    const last=ctx.job;
    invalidate(false);ctx.stationError="";
    ctx.expected=factoryProveExpected(state,ctx.profile);
    ctx.tools=factoryProveToolReport(state,ctx.expected,ctx.actual);
    try{
      const input=factoryProveInput(state,ctx);
      if(!native)throw Error("實機建檔與紀錄請使用桌面工作台。");
      await currentStore();
      if(!demo&&!ctx.store.profiles.some(p=>p.machine===ctx.profile.machine&&p.hardware===hardware))
        throw Error("請先儲存基準或重新讀取。");
      ctx.check=await desktopCall("factory-prove",input);
      const history=rows();
      if(history.length)ctx.check=await desktopCall("factory-prove",{...input,history});
      if(!d.open)return;
      const binding=ctx.check.binding;
      ctx.job=await factoryProveHash([binding,hardware,ctx.camKey]);
      if(last!==ctx.job)ctx.data={};
      await factoryWatchCompare(state,ctx,phase);
      ctx.ready=fresh()&&["baseline","trial","first","approval","review"].includes(ctx.check.status)&&
        (demo?!ctx.watch.practiceBlocked:factoryWatchFresh(ctx)&&ctx.collision?.status==="review"&&blockers().length===0);
      const expires=!demo&&ctx.watch.report?Math.min(ctx.watch.report.expires_at,ctx.check.expires_at):ctx.check.expires_at;
      if(expires>Date.now())timeout=setTimeout(()=>{
        if(!d.open||ctx.check?.binding!==binding)return;
        ctx.ready=false;summary();
        if(["floor","records","overview","verify","watch"].includes(page))run(()=>show(page));
        tell("機台快照已過期，請重新讀取。",true);
      },Math.min(300000,Math.max(0,expires-Date.now()+2)));
    }catch(e){ctx.stationError=e.message;invalidate(false);if(e.proofConflict){auto=false;ctx.actual=null;}}
    summary();
  }
  async function capture(fn,tab="verify"){
    ctx.actual=null;invalidate(false);
    try{ctx.actual=await fn();await verify();await show(tab);}
    catch(e){ctx.stationError=e.message;await verify();await show(tab);throw e;}
  }
  async function select(profile){
    ctx.profile=structuredClone(factoryProveCheckProfile(profile,base));
    ctx.actual=null;dirty=false;invalidate();await factoryWatchInitialize(state,ctx);await verify();await show("station");
  }
  async function reload(){
    ctx.store=await factoryProveIO();dirty=false;
    const matches=ctx.store.profiles.filter(p=>p.hardware===hardware);
    ctx.profile=structuredClone(matches.length===1?matches[0]:base);
    ctx.actual=null;invalidate();
  }
  function overview(p){
    factoryWatchOverview(p,state,ctx);
    const layout=add(p,"div",undefined,"fp-grid");
    const left=section(layout,"本批核對順序");
    const inspection=ctx.ready?factoryProveInspection(state,ctx):null;
    const items=[
      ["station","機台與實刀",ctx.profile.machine||"—",ctx.tools.some(r=>r.issues.length)||!ctx.tools.length],
      ["verify","程式與座標",uiText(fresh()&&!ctx.check.issues.length?"資料相符":"待核對"),!fresh()||!!ctx.check.issues.length],
      ["twin","防撞模擬",fmt(ctx.collision?.segments)+" "+uiText("段"),ctx.collision?.status!=="review"],
      ["fixture","定位與夾持",state.blank.support?[state.blank.support.length,state.blank.support.width,state.blank.support.height].join(" × ")+" mm":"—",!state.blank.support?.stock],
      ["cam","分面程式與換刀順序",ctx.cam.rows.length+" "+uiText("工序"),!!ctx.cam.issues.length],
      ["floor","現場與首件",uiText(inspection?.status==="pass"?"演練完成":"待核對"),inspection?.status!=="pass"],
      ["records","驗收紀錄",uiText(stages[ctx.check?.status]||"待排除"),true]
    ];
    for(const [id,title,value,warn] of items){
      const row=button(left,"","go-"+id,()=>show(id),"fp-step");
      add(row,"i",warn?"!":"·",warn?"fp-wait":"");
      add(row,"b",title);raw(row,"span",value);add(row,"strong","→");
    }
    const right=section(layout,"優先處理");
    if(demo)add(right,"p","範例刻意放入一筆刀補差異。先到程式比對找出問題，再載入相符範例，練習現場掃碼。");
    else add(right,"p","用工單條碼帶入批號。首次建檔後自動比對刀表、工件原點、程式和裝夾環境。");
    const list=add(right,"ul",undefined,"fp-list");
    list.dataset.prove="issues";
    const issues=blockers();
    for(const text of issues.slice(0,4))add(list,"li",text);
    if(issues.length>4){
      const more=add(right,"details");
      add(more,"summary",uiText("其餘 {n} 項待核對",{n:issues.length-4}));
      const rest=add(more,"ul",undefined,"fp-list");
      for(const text of issues.slice(4))add(rest,"li",text);
    }
    if(!list.children.length)add(right,"p","已核對已知資料，仍須完成指定機台驗收。");
    button(right,"查看程式差異","details",()=>show("verify"),"fp-primary");
    const rules=section(p,"本版作業範圍");
    add(rules,"p","本工作台不啟動機台。現場快照、實機報告編號及掃碼僅供追溯，無法取代原廠防護裝置、受訓人員或廠內核准。");
  }
  function station(p){
    const card=section(p,"指定機台與控制器");
    const row=bar(card),profile=ctx.profile;
    add(row,"span","設備組合");raw(row,"b",base.equipment);
    raw(row,"code",hardware.slice(0,12));
    if(!demo){
      const scan=field(row,"掃描機台代號","asset","",()=>{});
      const load=()=>{
        const found=ctx.store.profiles.find(r=>r.machine===scan.value.trim());
        if(!found)throw Error("找不到此機台，請先建檔。");
        return select(found);
      };
      scan.onkeydown=e=>{if(e.key==="Enter")run(load);};
      button(row,"帶入","select",load);
      button(row,"重新讀取","reload",async()=>{await reload();await factoryWatchInitialize(state,ctx);await verify();await show("station");});
    }
    const grid=add(card,"div",undefined,"fp-fields");
    function edit(){dirty=true;auto=false;ctx.actual=null;invalidate();}
    for(const [k,text] of Object.entries(labels))field(grid,text,k,profile[k],v=>{profile[k]=v;edit();});
    for(const [i,axis] of ["X","Y","Z"].entries())field(grid,uiText("治具原點 mm")+" · "+axis,"origin-"+i,profile.fixture_origin_mm[i],
      v=>{profile.fixture_origin_mm[i]=v;edit();},true);
    add(card,"p","行程、刀庫容量、機件、虎鉗及壓板取自目前設備組合。後處理以名稱加 @ 版次記錄。治具位置填機台座標。");
    const m=state.source.machine;
    raw(card,"p",[m.model,...(m.limits??[]).slice(0,3).map(([a,b],i)=>"XYZ"[i]+" "+a+" … "+b+" mm"),
      uiText("刀庫容量")+" "+fmt(m.magazine_capacity),uiText("機件")+" "+(m.bodies?.length??0)].join("    /    "));
    const t=section(p,"實刀基準");
    add(t,"p","量規線至刀尖的實測總長與磨耗補正分開填寫。換刀或修磨後請更新基準並重新核對。");
    const controls=bar(t);
    button(controls,"下載刀表範本","csv",()=>{
      const header="id,slot,diameter_mm,length_mm,offset_mm";
      if(profile.tools.some(t=>/^[=+\-@\s]|[,"\r\n]/.test(t.id)))throw Error("特殊刀號請使用 JSON 檔。");
      const lines=profile.tools.map(t=>[t.id,t.slot,t.diameter_mm,t.length_mm,t.offset_mm].join(","));
      downloadText("Open-JCAM-tools.csv",[header,...lines].join("\r\n"),"text/csv");
    });
    upload(controls,"匯入實測刀表","tools",text=>{
      profile.tools=factoryProveImportTools(text,profile);edit();return show("station");
    },".csv");
    button(controls,"下載設備檔","export",()=>downloadText("Open-JCAM-station.json",JSON.stringify(profile,null,2),"application/json"));
    if(!demo)upload(controls,"匯入設備檔","profile",async text=>{
      await select(JSON.parse(text));dirty=true;
    });
    if(!demo)button(controls,"儲存實機基準","save",async()=>{
      factoryProveCheckProfile(profile,base);
      const previous=ctx.store.profiles.find(r=>r.machine===profile.machine);
      if(previous&&previous.hardware!==hardware&&
         !confirm(uiText("這台機器已有其他設備組合，取代後須重新核對。確定更新？")))return;
      const profiles=ctx.store.profiles.filter(r=>r.machine!==profile.machine);
      ctx.store=await factoryProveIO({...ctx.store,profiles:[...profiles,structuredClone(profile)]});
      dirty=false;await factoryWatchInitialize(state,ctx);await verify();await show("verify");
    },"fp-primary");
    table(t,"tool-list",["刀號","刀位","刀徑 mm","總長 mm","磨耗補正 mm","刃長 mm","伸出 mm","剩餘 分"],profile.tools.map((v,i)=>{
      const tool=(result?.project??state.source).tools.find(q=>q.id===v.id)??{};
      return [v.id,v.slot,v.diameter_mm,...["length_mm","offset_mm"].map(k=>cell=>field(cell,"",k+i,v[k],n=>{v[k]=n;edit();},true)),
        tool.flute_mm,tool.stickout_mm,tool.remaining_min];
    }));
  }
  function compare(p){
    const top=section(p,"工單與現場快照");
    const line=bar(top);
    let lot=ctx.lot;
    const lotField=field(line,"工單批號","lot",ctx.lot,v=>{
      lot=v;
      if(v!==ctx.lot){
        auto=false;const poll=line.querySelector("input[type=checkbox]");if(poll)poll.checked=false;
        ctx.lot=v;ctx.actual=null;invalidate();
        for(const section of p.children)if(section!==top)section.hidden=true;
        for(const item of top.children)if(item!==line&&item.tagName!=="H3")item.hidden=true;
      }
    });
    const update=async()=>{
      if(!factoryProveId(lot))throw Error("請先輸入工單批號。");
      if(lot!==ctx.lot){ctx.lot=lot;ctx.actual=null;invalidate();}
      await verify();await show("verify");
    };
    lotField.onkeydown=e=>{if(e.key==="Enter")run(update);};
    button(line,"核對批號","lot",update);
    if(demo){
      for(const wrong of [true,false])button(line,wrong?"刀補差異範例":"載入相符範例",wrong?"wrong":"match",
        ()=>capture(()=>factoryProveFixtureDemo(state,ctx.expected,wrong)),wrong?"":"fp-primary");
    }else{
      const accept=fn=>{
        ctx.watch.connected=fn===factoryProveFeed;
        if(!ctx.watch.connected)auto=false;
        if(lot!==ctx.lot){ctx.lot=lot;invalidate();}
        return capture(async()=>factoryProveReadSnapshot(await fn(),state,ctx));
      };
      button(line,"讀取機台快照","read",()=>accept(factoryProveFeed),"fp-primary");
      upload(line,"匯入快照","actual",text=>accept(()=>JSON.parse(text)));
      const toggle=add(line,"label"),n=add(toggle,"input");n.type="checkbox";n.checked=auto;
      add(toggle,"span","開啟時每 10 秒更新");
      n.onchange=()=>{auto=n.checked;if(auto)run(()=>accept(factoryProveFeed));};
    }
    raw(top,"p",uiText("資料時間")+"   "+stamp(ctx.actual?.captured_at)+"    /    "+uiText("有效至")+"   "+stamp(ctx.check?.expires_at));
    const list=add(top,"ul",undefined,"fp-list");list.dataset.prove="issues";
    if(ctx.stationError)add(list,"li",ctx.stationError);
    for(const issue of ctx.check?.issues??[])add(list,"li",issue.path+" · "+issue.message);
    if(fresh()&&!ctx.check.issues.length)add(top,"p","計畫與回傳資料相符。另須核對裝夾、碰撞及驗收狀態。");
    const a=ctx.actual,x=ctx.expected;
    const resultCell=ok=>cell=>add(cell,"span",ok?"資料相符":"待核對",ok?"fp-ok":"fp-warning");
    const comp=section(p,"逐面程式與工件座標");
    table(comp,"compare",["項目","計畫","機台回傳","狀態"],Object.entries(labels).map(([k,v])=>[
      uiText(v),x[k],a?.[k],resultCell(a?.[k]===x[k]&&!!x[k])]).concat([
        [uiText("治具原點 mm"),x.fixture_origin_mm.join(", "),a?.fixture_origin_mm?.join?.(", "),
          resultCell(!!a&&x.fixture_origin_mm.every((n,i)=>Number.isFinite(n)&&n===a.fixture_origin_mm?.[i]))]]));
    table(comp,"programs",["面","程式","預期座標","實際座標","NC 原文","首個差異行"],x.programs.map((v,i)=>{
      const loaded=a?.programs[i],matches=loaded?.id===v.id&&!!v.nc&&v.nc===loaded.nc;
      const pos=w=>!w?"—":"G"+w.wcs+"   /   "+(w.origin_mm?.join?.(", ")||"—");
      let at=null;
      if(!matches&&typeof loaded?.nc==="string"&&loaded.id===v.id){
        const lines=v.nc.split("\n"),live=loaded.nc.split("\n");
        let k=0;while(k<lines.length&&lines[k]===live[k])k++;
        at=k+1;
      }
      return [v.id,v.name,pos(v),pos(loaded),resultCell(matches),at];
    }));
    const tools=section(p,"實刀與整批壽命");
    table(tools,"tool-list",["刀號","刀位","總長 計畫／現場","刀徑 計畫／現場","磨耗 計畫／現場","批量需求 分","剩餘 分","待處理"],ctx.tools.map(t=>{
      const pair=k=>fmt(t.planned?.[k])+" / "+fmt(t.loaded?.[k]);
      return [t.id,pair("slot"),pair("length_mm"),pair("diameter_mm"),pair("offset_mm"),t.usage,t.remaining,
        t.issues.length?t.issues.map(v=>uiText(v)).join(" · "):"—"];
    }));
  }
  function twin(p){
    const s=section(p,"最終 NC 防撞覆核"),c=ctx.collision;
    table(s,"coverage",["分面","移動段數","圓弧","螺旋","固定循環","風險","弦差 mm"],[
      [c.programs,c.segments,c.arcs,c.helices,c.cycles,c.issues,c.tolerance_mm]]);
    const f=c.first;
    if(f)raw(s,"p",[f.side,f.op,f.tool,"NC "+fmt(f.line),"#"+f.segment,f.component+" ↔ "+f.body,f.tip?.join(", ")].join(" · "),"fp-warning");
    for(const reason of c.reasons)add(s,"p",reason,"fp-warning");
    if(!c.reasons.length)add(s,"p","未發現已建模範圍的干涉，仍須驗證實際機件、刀組與控制器行為。");
    return factoryTwinPanel(add(p,"div"),{...state,rapid:ctx.watch.config?.rapid});
  }
  async function records(p){
    const s=section(p,"指定機台驗收紀錄"),c=ctx.check,inspection=factoryProveInspection(state,ctx);
    add(s,"p","依序登錄控制器比對、受控試切、首件實測和廠內核准的外部報告。紀錄只供追溯，無法驗證簽核人身份或授權設備。");
    raw(s,"code",c?.binding||"—");
    const history=rows();
    const first=history.find(e=>e.kind==="first"&&e.passed);
    const digest=await factoryProveHash(ctx.data.floor??null);
    const stale=!!first&&(!ctx.data.floor||!first.ref.endsWith("#"+digest)||inspection.status!=="pass");
    if(stale)add(s,"p","首件證據缺漏或已變更，舊紀錄僅供追溯。","fp-warning");
    table(s,"record-list",["階段","時間","執行者","報告編號","結果"],history.map(e=>[
      uiText(stages[e.kind]),stamp(e.at),e.by,e.ref.replace(/#[0-9a-f]{64}$/,""),uiText(e.passed?"符合":"不通過")]));
    const bar1=bar(s);
    button(bar1,"匯出核對報告","report",()=>{
      const summary={kind:"station_review",version:1,virtual_only:true,allowed:false,demo,at:Date.now(),job:ctx.job,plan:ctx.plan,
        qty:state.order.qty,lot:ctx.lot,hardware,evidence_plan:ctx.evidencePlan,machine:ctx.profile.machine,controller:ctx.profile.controller,
        firmware:ctx.profile.firmware,programs:ctx.expected.programs.map(({id,nc_sha256,wcs,origin_mm})=>({id,nc_sha256,wcs,origin_mm})),
        collision:ctx.collision,issues:blockers(),inspection:inspection.status,comparison:c,history,
        historical_only:stale||!fresh()||!factoryWatchFinished(ctx)||c.status!=="review",floor:ctx.data.floor??null,inspection_sha256:digest,
        measurements:factoryProofReport(state,ctx),watch:{review:ctx.watch.report,events:ctx.watch.events,
          revision:ctx.watch.config?.policy.revision,issues:factoryWatchIssues(ctx)}};
      downloadText("Open-JCAM-review.json",JSON.stringify(summary,null,2),"application/json");
    });
    if(!fresh()||!c||["revoked","failed","blocked"].includes(c.status)){
      add(s,"p","資料不符、逾時、撤銷或不通過，無法沿用核對結果。","fp-warning");return;
    }
    if(first&&!ctx.data.floor&&ctx.ready&&factoryWatchFinished(ctx))upload(bar1,"還原首件核對報告","restore",async text=>{
      const saved=JSON.parse(text);
      if(!saved?.floor||saved.kind!=="station_review"||saved.demo!==demo||saved.job!==ctx.job||
        !first.ref.endsWith("#"+await factoryProveHash(saved.floor))||
        factoryProveInspection(state,{...ctx,data:{floor:saved.floor}}).status!=="pass"||!fresh()||ctx.data.floor)
        throw Error("首件證據與這批紀錄不符。");
      await currentStore();
      if(!fresh()||!d.open||c!==ctx.check||!factoryWatchFinished(ctx))throw Error("資料已變更，請重新核對。");
      ctx.data.floor=saved.floor;
      await show("records");
    });
    const stage=c.next;
    const entry=section(p,stage?uiText(stages[stage]):"待廠內覆核");
    const controls=bar(entry);
    let by="",ref="";
    field(controls,"執行者","operator","",v=>{by=v;});
    field(controls,"報告編號","reference","",v=>{ref=v;}).maxLength=95;
    const hold=!!stage&&(stale||["first","approval"].includes(stage)&&(inspection.status!=="pass"||!factoryWatchFinished(ctx))||
      stage!=="baseline"&&!ctx.ready||!demo&&stage==="approval"&&blockers().length>0);
    if(hold)add(entry,"p","完整核對或首件量測尚未完成，只能記錄失敗或撤銷。","fp-warning");
    const append=async(kind,passed)=>{
      if(!factoryProveId(by)||!factoryProveId(ref)||ref.includes("#")||history.some(e=>e.ref.split("#")[0]===ref))
        throw Error("請填寫執行者與獨立報告編號。");
      if(passed&&["first","approval"].includes(kind)&&
         (digest!==await factoryProveHash(ctx.data.floor??null)||factoryProveInspection(state,ctx).status!=="pass"))
        throw Error("首件證據與這批紀錄不符。");
      if(!fresh()||c!==ctx.check||dirty||passed&&(hold||!demo&&stage!=="baseline"&&!factoryWatchFresh(ctx)))throw Error("資料已變更，請重新核對。");
      const next={kind,by,ref:passed&&["first","approval"].includes(kind)?ref+"#"+digest:ref,
        passed,at:Date.now(),previous:c.head,binding:c.binding};
      const check=await desktopCall("factory-prove",{...factoryProveInput(state,ctx),history:[...history,next]});
      const terminal=kind==="revoke"?"revoked":"failed";
      const correct=passed?check.issues.length===0:check.status===terminal&&check.issues.length===1&&check.issues[0].code===terminal;
      if(!correct||check.accepted!==history.length+1||check.binding!==c.binding||!fresh()||
         passed&&["first","approval"].includes(kind)&&!factoryWatchFinished(ctx))
        throw Error(check.issues[0]?.message||"資料已變更，請重新核對。");
      const data={...ctx.store,logs:[...ctx.store.logs,next]};
      if(!d.open)return;
      ctx.store=demo?data:await factoryProveIO(data);
      await verify();await show("records");
    };
    if(stage){
      button(controls,"登錄符合","pass",()=>append(stage,true)).disabled=hold;
      button(controls,"登錄不通過","fail",()=>append(stage,false));
    }
    if(history.length)button(controls,"撤銷本版紀錄","revoke",()=>append("revoke",false));
    if(demo)add(entry,"p","範例紀錄只在此視窗有效。");
  }
  async function show(key){
    if(!d.open)return;
    if(dirty&&page==="station"&&key!=="station"&&!demo)throw Error("請先儲存基準或重新讀取。");
    if(!fresh()||!demo&&!factoryWatchFresh(ctx))ctx.ready=false;
    if(!demo&&fresh()&&["floor","records"].includes(key))await currentStore();
    page=key;summary();body.replaceChildren();body.scrollTop=0;
    for(const b of nav.children)b.setAttribute("aria-pressed",String(b.dataset.prove===key));
    const host=add(body,"div",undefined,"fp-page");
    const panel={overview,station,verify:compare,twin,cam:factoryProveCamPanel,fixture:factoryProveFixturePanel,
      floor:factoryProveFloorPanel,watch:factoryWatchPanel,improve:factoryImprovePanel,records}[page];
    await panel(host,state,ctx);
  }
  for(const [key,title] of Object.entries(tabs))button(nav,title,key,()=>show(key));
  const close=add(head,"button","關閉");close.type="button";close.dataset.prove="close";close.onclick=()=>d.close();
  document.body.append(d);d.showModal();close.focus();
  const revisionTimer=setInterval(()=>{
    if(native&&!demo&&fresh()&&!busy&&!dirty&&d.open)run(currentStore);
  },27000);
  const done=new Promise(resolve=>{d.onclose=()=>{clearTimeout(timeout);clearInterval(timer);clearInterval(revisionTimer);d.remove();resolve(action);};});
  const timer=setInterval(()=>{
    if(!d.open||!auto||demo||dirty||busy||!["overview","verify","watch","floor"].includes(page))return;
    run(async()=>{
      const old=ctx.job;
      try{
        const now=factoryProveReadSnapshot(await factoryProveFeed(),state,ctx);
        ctx.actual=now;await verify();
        if(old!==ctx.job||!ctx.ready||page!=="floor"||!body.querySelector('[data-proof-floor="token"]'))await show(!fresh()?"verify":page);
      }catch(e){ctx.actual=null;invalidate(false);await verify();await show("verify");throw e;}
    });
  },10000);
  run(async()=>{
    tell("正在核對分面程式與碰撞範圍…");
    ctx.tools=[];
    ctx.camKey=await factoryProveHash([factoryProveDrawing(state),ctx.cam.rows,(state.measurements??[]).map(({actual,...m})=>m)]);
    let readError;
    if(!demo&&native)try{await reload();}catch(e){readError=e.message;}
    await factoryWatchInitialize(state,ctx);
    if(!d.open)return;
    if(demo&&result)ctx.actual=factoryProveFixtureDemo(state,factoryProveExpected(state,ctx.profile),true);
    await verify();await show("overview");tell(readError,!!readError);
  });
  return done;
}
