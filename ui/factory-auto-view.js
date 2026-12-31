// The desk stays open during background imports. Selecting a finished job
// never changes the queue's input or lends approvals to another revision.
async function factoryAutoDialog(initial,{prepare,current}){
  const add=factoryScheduleNode,raw=(to,tag,text,cls)=>uiVerbatim(add(to,tag,text,cls));
  const fmt=x=>Number.isFinite(x)?String(+x.toFixed(3)):x??"—";
  const d=el("dialog",undefined,"feng-dialog fp-dialog fa-desk"),head=add(d,"header");
  add(head,"strong","整件自動編程");
  const nav=add(head,"nav"),strip=add(d,"div",undefined,"fp-summary");
  const message=add(d,"output"),body=add(d,"div",undefined,"feng-body fp-body");
  const tabs={simple:"簡易模式",edit:"專業 CAM",quality:"加工品質",compare:"方案比較",recipe:"工法庫",floor:"現場模式",batch:"批次佇列"};
  const queue=[],warnings=[];
  let page=initial?"simple":"batch",active,scene,busy=false,workerBusy=false;
  const alive=()=>d.open&&current();
  const tell=(t="",error=false)=>{message.textContent=t;message.classList.toggle("fp-error",error);};
  const section=(p,title)=>{const n=add(p,"section",undefined,"fp-card");add(n,"h3",title);return n;};
  const bar=p=>add(p,"div",undefined,"fp-line");
  async function run(fn){
    if(busy||!alive())return;
    busy=true;body.inert=nav.inert=true;tell();
    try{await fn();}catch(e){if(alive())tell(e.message,true);}
    finally{busy=false;body.inert=nav.inert=false;}
  }
  function button(to,title,key,fn,cls){
    const b=add(to,"button",title,cls);b.type="button";b.dataset.auto=key;b.onclick=()=>run(fn);return b;
  }
  function upload(to,title,key,read,accept=".json"){
    const input=add(to,"input");input.type="file";input.accept=accept;input.hidden=true;
    input.onchange=()=>run(async()=>{
      const f=input.files[0];input.value="";if(!f)return;
      if(f.size>2097152)throw Error("檔案上限 2 MB。");
      await read(await f.text());
    });
    return button(to,title,key,()=>input.click());
  }
  function table(to,key,cols,rows){
    const t=add(add(to,"div",undefined,"fp-scroll"),"table");t.dataset.auto=key;
    const h=add(add(t,"thead"),"tr");for(const c of cols)add(h,"th",c);
    const tb=add(t,"tbody");
    for(const row of rows){
      const tr=add(tb,"tr");
      for(const cell of row){
        const td=add(tr,"td");
        if(typeof cell==="function")cell(td);else uiVerbatim(td).textContent=fmt(cell);
      }
    }
    if(!rows.length)add(add(tb,"tr"),"td","尚無資料").colSpan=cols.length;
  }
  const view={add,raw,button,table,upload,section,bar,show};
  function field(to,title,value,number=false){
    const l=add(to,"label");add(l,"span",title);
    const el=add(l,"input");el.type=number?"number":"text";el.value=value??"";
    if(number)el.step="any";else el.maxLength=120;
    return el;
  }
  function select(to,title,rows,selected){
    const label=add(to,"label");add(label,"span",title);
    const n=add(label,"select");for(const [id,t] of rows)add(n,"option",t).value=id;
    if(selected!=null)n.value=selected;return n;
  }
  function summary(){
    strip.replaceChildren();
    add(strip,"strong","僅供虛擬演練，禁止上機。");
    if(active){
      raw(strip,"b",active.name);
      const s=active.state,p=active.report?.plans[s?.choice];
      if(s)raw(strip,"span",[s.meta.material||uiText("材料待確認"),s.meta.revision].filter(Boolean).join(" · "));
      if(p)raw(strip,"span",uiText("工序")+" "+(p.project?.operations.length??0)+"   /   NC "+p.programs.length);
      if(p?.route.result)raw(strip,"code",p.route.result.revision.slice(0,14));
    }
    const count=queue.filter(e=>!["waiting","running"].includes(e.status)).length;
    if(queue.length)add(strip,"span",uiText("批次進度")+" "+count+" / "+queue.length);
    d.dataset.status=active?.status??"empty";
  }
  function enqueue(files){
    const {entries,warnings:notes}=factoryAutoFiles(files);warnings.push(...notes);
    const available=Math.max(0,24-queue.length);
    if(entries.length>available)warnings.push("每次最多保留 24 件，請移除舊件再加入。");
    for(const e of entries.slice(0,available))queue.push({...e,status:"waiting"});
    if(!active)active=queue[0];
    show("batch");void drain();
  }
  async function compute(e,options={}){
    const c=e.controller=new AbortController();
    e.report=null;e.error="";e.status="running";
    const guard=()=>{if(!alive()||c.signal.aborted)throw new DOMException("Cancelled","AbortError");};
    const tick=(_,i)=>{
      guard();e.progress=uiText("方案 {n}",{n:i+1});
      if(e===active)summary();
      if(!busy&&page==="batch")show("batch");
    };
    try{
      if(!e.state){
        const cad=await readWorkbenchCad(e.file);guard();
        const next=await prepare(cad);guard();
        const state=factoryAutoCopy(next);
        for(const file of e.docs){
          try{state.docs.push({name:file.name,doc:await factoryDrawingRead(file)});}
          catch(err){state.docs.push({name:file.name,error:file.name+" · "+err.message});}
          guard();
        }
        e.state=state;
      }
      const call=async(cmd,input)=>{
        guard();
        const data=await engineCall(cmd,input,null,{id:"auto-"+crypto.randomUUID(),signal:c.signal});
        guard();return data;
      };
      const report=await factoryAutoPlan(e.state,{...options,call,tick});guard();
      e.report=report;e.status=report.plans[e.state.choice].blocked?"blocked":"review";
    }catch(err){
      e.error=err.message;e.status=err.name==="AbortError"?"cancelled":"error";
    }finally{e.controller=null;e.progress="";}
  }
  async function drain(){
    if(workerBusy)return;
    workerBusy=true;
    try{
      while(alive()){
        const e=queue.find(v=>v.status==="waiting");if(!e)break;
        const pending=compute(e);
        if(!busy&&(page==="batch"||active===e))show(page);
        await pending;
        if(!alive())break;
        summary();
        if(!busy&&(page==="batch"||active===e))show(page==="batch"&&queue.length===1&&!warnings.length?"simple":page);
      }
    }finally{workerBusy=false;}
  }
  async function recalc(state,next="simple",options={}){
    const entry=active;
    if(!state||entry.controller)return;
    entry.report=null;entry.status="running";show(next);tell("計算中");
    await compute(entry,options);
    if(alive()){tell();show(next);}
  }
  function batch(to){
    const zone=section(to,"匯入零件與圖面");zone.classList.add("fa-drop");
    add(zone,"p","一起拖入多份 STEP、PDF、DXF。依相同主檔名配對，單件失敗不影響下一件。");
    add(zone,"p","佇列在此視窗內執行，關閉後停止。");
    button(zone,"加入檔案","files",()=>input.click(),"fp-primary");
    for(const issue of warnings)add(zone,"p",issue,"fp-warning");
    const list=section(to,"批次佇列");
    const names={waiting:"排隊中",running:"計算中",error:"失敗",blocked:"待排除",review:"待覆核",cancelled:"已取消"};
    table(list,"queue",["零件","圖面","狀態","NC","操作"],queue.map(e=>[
      e.name,e.docs?.map(f=>f.name).join(", ")||"—",uiText(names[e.status])+" "+(e.progress??""),
      e.report?.plans[e.state.choice].programs.length,td=>{
        const row=bar(td);
        if(e.status==="running"||e.status==="waiting")
          button(row,"停止","stop",()=>{e.controller?.abort();if(e.status==="waiting")e.status="cancelled";show("batch");});
        else{
          button(row,"檢視","open",()=>{active=e;show("simple");});
          button(row,"重新計算","retry",()=>{e.status="waiting";e.report=null;show("batch");void drain();});
          button(row,"移除","remove",()=>{queue.splice(queue.indexOf(e),1);if(active===e)active=queue[0];show("batch");});
        }
      }
    ]));
    for(const e of queue)if(e.error)add(list,"p",e.name+" · "+e.error,"fp-warning");
  }
  function setupView(to,state,p,id,toolId){
    const setup=state.scan.setups.find(s=>s.id===id)??p?.project?.setups.find(s=>s.id===id);
    if(!setup)return;
    const groups=p?.route.setups.find(s=>s.id===id)?.groups??state.groups.filter(g=>g.side===id);
    const viewport=add(to,"div",undefined,"fac-view fa-scene");
    const pg=p?.programs.find(o=>o.id===id),tool=p?.project?.tools.find(t=>t.id===toolId);
    try{
      scene=CAM_VIEW.factoryView(viewport,i=>{
        if(busy||page==="floor")return;
        active.focus=groups.find(g=>g.idx===i)?.no??state.groups[i]?.no;show("edit");
      });
      const guide=page==="floor"?{kind:tool?"tool":"fixture",tool,points:groups.flatMap(g=>g.holes),focus:0,origin:[0,0,0]}:null;
      scene.update(state.cad,setup,groups,-1,true,null,state.blank,[],{
        guide,bodies:pg?.guard?.bodies??[],stock:pg?.guard?.stock,guard:state.guard,
        showStock:!tool,showFixtures:true,showTool:!!tool});
    }catch{scene?.dispose();scene=null;add(to,"p","3D 預覽不可用，請核對原始模型。");}
  }
  function controls(host,state){
    const block=section(host,"工單與素材"),line=bar(block);
    const rev=field(line,"版次",state.meta.revision),material=field(line,"材料",state.meta.material),
      datum=field(line,"定位基準",state.meta.datum);
    let allowance;
    if(state.blank.kind==="box")allowance=field(line,"單面餘量 mm",state.blank.allowance,true);
    line.addEventListener("input",()=>{
      const pack=body.querySelector('[data-auto="pack"]');
      if(pack)pack.disabled=true;
      tell("變更尚未套用，請更新並重算。",true);
    });
    button(line,"更新並重算","settings",()=>{
      if(allowance&&!(allowance.valueAsNumber>0))throw Error("請按方料實際尺寸確認六面餘量。");
      if(allowance)state.blank.allowance=allowance.valueAsNumber;
      Object.assign(state.meta,{material:material.value.trim(),revision:rev.value.trim(),datum:datum.value.trim()});
      return recalc(state);
    });
  }
  async function pack(state,p){
    const job=active;
    const details=job.report.plans.map(x=>({key:x.key,seconds:x.seconds,cost:x.cost,status:x.quality.status}));
    tell("重新核對 NC 與剩料");
    if(p.route.result)await factoryTwinValidate(p.route.result);
    const bytes=await factoryKit(state,{...p,alternatives:details},p.quality);
    if(alive()&&job===active&&p===job.report.plans[state.choice]){
      downloadText("Open-JCAM-"+state.meta.drawing.replace(/[^\p{L}\d_-]/gu,"_")+"-REVIEW.zip",bytes,"application/zip");
      tell("僅供虛擬演練，禁止上機。");
    }
  }
  function simple(host,state,p){
    const grid=add(host,"div",undefined,"fa-grid"),left=section(grid,"裝夾預覽"),right=section(grid,"整件編程摘要");
    const b=state.blank,s=b.support,views=p?.route.setups.length?p.route.setups:state.scan.setups;
    const id=views.find(v=>v.id===active.side)?.id??views[0]?.id;
    const line=bar(left);
    for(const v of views)button(line,v.id,"face-"+v.id,()=>{active.side=v.id;show(page);},v.id===id?"fp-primary":"");
    raw(line,"span",[b.width,b.height,b.thickness].map(fmt).join(" × ")+" mm");
    setupView(left,state,p,id);
    if(b.kind==="box")add(left,"p",uiText("方料")+" · "+uiText("單面餘量 mm")+" "+fmt(b.allowance));
    if(s&&["A","B"].includes(id))add(left,"p",uiText("平行墊塊")+" "+[s.length,s.width,s.height].map(fmt).join(" × ")+" mm · "+uiText("夾持高度")+" "+fmt(s.grip)+" mm");
    if(!p){add(right,"p",active.error,"fp-warning");controls(host,state);return;}
    const q=p.quality;
    const metrics=add(right,"div",undefined,"fa-metrics");
    for(const [k,v] of [["工序",p.project?.operations.length??0],["分面程式",p.programs.length],
      ["工序對應",q.checked+" / "+q.total],["方案",active.report.plans.length]]){
      const cell=add(metrics,"div");add(cell,"span",k);raw(cell,"b",v);
    }
    add(right,"strong",p.blocked?"有風險，停止沿用":q.status==="unknown"?"資料或工序待補":"已檢範圍待覆核","fp-warning");
    if(state.demo)add(right,"p","範例採用虛擬機台、刀具與假設費率。");
    const risk=q.collision?.first;
    if(risk)raw(right,"p",[risk.side,risk.op,risk.tool,risk.line?"NC "+risk.line:"",risk.component,risk.body]
      .filter(Boolean).join(" · "),"fp-warning");
    const msgs=[...new Set([...(q.collision?.reasons??[]),...(q.loads??[]).flatMap(r=>r.stops.map(m=>r.id+" · "+uiText(m))),
      ...p.issues,...q.issues,...p.notes??[]])];
    for(const msg of msgs.slice(0,4))add(right,"p",msg);
    if(msgs.length>4){const more=add(right,"details");add(more,"summary","其餘待核對項目");for(const m of msgs.slice(4))add(more,"p",m);}
    const actions=bar(right);
    const match=factoryReuseMatch(state).best;
    if(match)button(actions,uiText("智慧工法庫")+" · "+match.proposals.length,"reuse-match",()=>show("recipe"));
    button(actions,"覆核加工品質","review",()=>show("quality"),"fp-primary");
    button(actions,"3D 編修","modify",()=>show("edit"));
    button(actions,"下載覆核資料包","pack",()=>pack(state,p));
    table(right,"programs",["程式","裝夾","工序","秒"],p.programs.map(o=>[o.name,o.id+" · G"+o.wcs,o.ops.length,o.estimated_cycle_s??o.seconds]));
    controls(host,state);
    const ops=section(host,"工序與刀具");
    table(ops,"ops",["工序","裝夾","特徵","工法","刀具","RPM","mm/min"],(p.project?.operations??[]).map(o=>[
      o.id,o.setup,p.jobs.find(j=>j.id===o.id)?.feature??p.route.result?.groups?.[o.id],o.job.method,o.tool,o.job.spindle_rpm,o.job.feed_mm_min]));
    for(const note of state.docs)add(ops,"p",note.name+(note.error?" · "+note.error:""));
    const rows=active.report.drawing.rows;
    if(rows.length)table(ops,"drawing",["圖面","狀態","孔群"],rows.map(r=>[r.entry.line?.text,r.status,r.ids?.join(", ")]));
  }
  function editor(host,state,p){
    const grid=add(host,"div",undefined,"fa-grid"),left=section(grid,"3D 編修"),right=section(grid,"加工要求");
    const mode=select(bar(left),"選取方式",[["hole_edges","孔口"],["faces","面"],["edge","邊"]],active.mode??"hole_edges");
    mode.onchange=()=>{active.mode=mode.value;active.focus=null;show(page);};
    const viewport=add(left,"div",undefined,"fa-picker");
    const initial=state.groups.find(g=>g.no===active.focus)??state.groups[0];
    const ids=mode.value==="hole_edges"?(initial?.holes.map(h=>h.opening)??[]):[];
    const featureList=factoryMachiningFeatures(state,state.blank);
    function edit(ids){
      right.replaceChildren();add(right,"h3","加工要求");
      const selected=state.groups.filter(g=>g.holes.some(h=>ids.includes(h.opening)||h.reverse&&ids.includes(h.reverse.opening)));
      const h=selected[0]?.holes[0],features=featureList.filter(f=>f.face&&ids.includes(f.face));
      if(mode.value==="hole_edges"){
        add(right,"p","點選孔口。預設同步同組孔，可取消勾選只改選取的孔。");
        const keys=bar(right);
        for(const g of state.groups)button(keys,g.no+" · Ø"+fmt(g.holes[0].dia)+" × "+g.holes.length,
          "pick-"+g.no,()=>{active.focus=g.no;show(page);},selected.includes(g)?"fp-primary":"");
        if(!h||selected.some(g=>g.holes[0].kind!=="hole")){add(right,"p","階梯孔與沉孔");return;}
        const all=add(right,"label"),sync=add(all,"input");sync.type="checkbox";sync.checked=true;
        add(all,"span","同步同組孔");
        const rule=selected[0].rule;
        const kind=select(bar(right),"工法",[["review","待確認"],["drill","點鑽與鑽孔"],["tap","底孔與攻牙"],["manual","人工編程"]],rule.kind);
        const opts=add(right,"div",undefined,"fp-fields");
        const pilot=field(opts,"底孔直徑",rule.pilot,true),pitch=field(opts,"螺距",rule.pitch,true),
          depth=field(opts,"有效牙深",rule.threadDepth,true),hand=select(opts,"旋向",[["right","右牙"],["left","左牙"]],rule.hand);
        kind.onchange=()=>opts.hidden=kind.value!=="tap";kind.onchange();
        button(bar(right),"套用並重算","apply",()=>{
          const rules=new Map();
          for(const g of state.groups)for(const hole of g.holes){
            const chosen=selected.includes(g)&&(sync.checked||ids.includes(hole.opening)||hole.reverse&&ids.includes(hole.reverse.opening));
            let next=g.rule;
            if(chosen){
              next={kind:kind.value,entry:g.rule.entry};
              if(kind.value==="tap"){
                if(h.dia!==hole.dia)throw Error("請核對螺紋公稱徑、底孔、螺距、旋向與有效深度。");
                Object.assign(next,{nominal:hole.dia,pilot:pilot.valueAsNumber,pitch:pitch.valueAsNumber,
                  threadDepth:depth.valueAsNumber,hand:hand.value});
              }
              if(["drill","tap"].includes(kind.value)){
                const err=factoryIssue({...g,rule:next});if(err)throw Error(err);
              }
            }
            rules.set(hole.id,next);
          }
          state.groups=factoryGroups(state.scan,rules);return recalc(state);
        },"fp-primary");
      }else{
        raw(right,"p",ids.join(", ")||"—");
        const candidates=featureList.filter(f=>f.kind==="contour"&&f.rectangle||f.closed);
        const matches=mode.value==="faces"?features:candidates.filter(f=>{
          const edge=state.cad.edges.find(e=>e.id===ids[0]);
          const frame=state.scan.setups.find(s=>s.id===f.side);
          if(!edge?.points_mm?.length||!frame)return false;
          return edge.points_mm.every(pt=>{
            const [x,y,z]=modelToSetup(frame,pt);
            return Math.abs(z)<1e-5&&f.boundary.some(([a,b],i)=>{
              const [u,v]=f.boundary[(i+1)%f.boundary.length];
              const t=Math.max(0,Math.min(1,((x-a)*(u-a)+(y-b)*(v-b))/((u-a)**2+(v-b)**2)));
              return Math.hypot(x-a-t*(u-a),y-b-t*(v-b))<.01;
            });
          });
        });
        add(right,"p","選面或邊定位整圈輪廓。倒角與去毛邊會套用至下方所選整圈。");
        if(matches.length)raw(right,"p",matches.map(f=>f.id).join(" · "));
        if(ids.length&&!matches.length)add(right,"p","選取處沒有可確認的輪廓。","fp-warning");
        if(candidates.length){
          const f=select(bar(right),"整圈輪廓",candidates.map(f=>[f.id,f.id]),ids.length?matches[0]?.id??"":undefined);
          const method=select(bar(right),"工法",[["chamfer","倒角"],["deburr","去毛邊"]]);
          const line=bar(right),width=field(line,"寬度 mm",.2,true),angle=field(line,"刀具夾角",90,true);
          button(bar(right),"加入並重算","edge-add",()=>{
            if(!f.value||!(width.valueAsNumber>0&&angle.valueAsNumber>0&&angle.valueAsNumber<180))throw Error("請選擇輪廓並核對寬度與夾角。");
            state.edgeIntents=state.edgeIntents.filter(r=>r.feature!==f.value);
            state.edgeIntents.push({feature:f.value,method:method.value,width:width.valueAsNumber,angle:angle.valueAsNumber});
            return recalc(state);
          });
        }
        for(const spec of state.edgeIntents)button(bar(right),spec.feature+" · "+uiText("移除"),"edge-remove",()=>{
          state.edgeIntents=state.edgeIntents.filter(r=>r!==spec);return recalc(state);
        });
      }
    }
    cadPicker(viewport,state.cad,mode.value,ids,edit);edit(ids);
    if(p?.jobs?.length)table(right,"stages",["特徵","工序","工法","刀具"],p.jobs.map(j=>[j.feature,j.id,j.method,j.tool]));
  }
  function compare(host,state){
    const {plans,comparison,stats}=active.report;
    const top=section(host,"方案比較");
    add(top,"p",comparison.recommended?uiText("方案 {n}",{n:comparison.index+1}):"防撞或工序待覆核，暫不推薦");
    add(top,"p","先比較防撞、工序對應及缺項，再看批次成本或工時。未估算欄位留空。");
    table(top,"strategies",["方案","裝夾","工序","換刀","秒","批次成本","批次毛利","狀態","操作"],plans.map((p,i)=>[
      i+1,p.route.setups.map(s=>s.id).join(" → "),p.project?.operations.length,p.changes,p.seconds,p.cost?.total,p.cost?.margin,
      uiText(p.blocked?"待排除":"待覆核"),td=>button(td,i===state.choice?"目前方案":"檢視","choose-"+i,()=>{
        state.choice=i;active.status=p.blocked?"blocked":"review";show("simple");
      })
    ]));
    add(top,"p",uiText("重用幾何試算")+" "+stats.reused+"   /   "+uiText("重新計算")+" "+stats.computed);
    for(const [i,p] of plans.entries()){
      const line=bar(top);add(line,"b",uiText("方案 {n}",{n:i+1}));
      raw(line,"span",p.route.error||p.programs.map(o=>o.name+" · "+o.ops.map(j=>j.tool).join(" / ")).join("   →   "));
      if(p.changesMade?.length)table(top,"changes",["工序","參數","原值","試算值"],p.changesMade.map(v=>[v.id,v.field,v.before,v.after]));
    }
  }
  function floor(host,state,p){
    if(!p?.programs.length||p.blocked){
      const alert=section(host,"有風險，停止沿用");add(alert,"p",p?.quality.collision?.reasons?.[0]??p?.quality.issues[0]??active.error);
      button(alert,"覆核加工品質","review",()=>show("quality"));return;
    }
    const steps=p.programs.flatMap((pg,i)=>[
      {pg,title:i?"翻面與重新裝夾":"裝夾",note:i?"跟著箭頭核對翻面方向，確認已加工基準面、止擋與定位面。":"核對兩支等高墊塊、鉗口與孔位避空。"},
      {pg,title:"原點",note:"核對工件座標與現場實測原點。"},
      ...factoryFloorTools(p.route.result,pg).map(({tool,ops})=>({pg,title:"刀具",tool,note:ops.map(o=>o.id).join(" · ")})),
      {pg,title:"程式",note:"比對工單、版次、程式摘要與裝夾面。"},
      {pg,title:"量測",note:"核對圖面尺寸、公差及量測基準。"}]);
    let index=0;
    const grid=add(host,"div",undefined,"fa-grid"),left=section(grid,"現場模式"),right=section(grid,"虛擬演練");
    function step(){
      scene?.dispose();scene=null;left.replaceChildren();right.replaceChildren();
      const {pg,title,note,tool}=steps[index];
      raw(left,"h3",pg.name+" · "+pg.id+" · G"+pg.wcs);
      setupView(left,state,p,pg.id,tool?.id);
      raw(right,"h3",(index+1)+" / "+steps.length+" · "+uiText(title));add(right,"p",note);
      if(tool)raw(right,"strong",tool.id+" · Ø"+fmt(tool.diameter_mm)+" mm");
      const s=state.blank.support;
      if(["A","B"].includes(pg.id)&&s)add(right,"p",uiText("平行墊塊")+" "+[s.length,s.width,s.height].join(" × ")+" mm");
      if(!["A","B"].includes(pg.id))add(right,"p","側面夾持與原點未驗證。","fp-warning");
      raw(right,"code",pg.nc_sha256);
      table(right,"measure",["孔群","孔徑","X","Y"],p.route.setups.find(r=>r.id===pg.id).groups.flatMap(g=>g.holes.map(h=>[g.no,h.dia,h.x,h.y])));
      const buttons=bar(right);
      button(buttons,"上一步","prev",()=>{index--;step();}).disabled=index===0;
      button(buttons,"下一步","next",()=>{index++;step();},"fp-primary").disabled=index===steps.length-1;
      add(right,"p","僅供虛擬演練，禁止上機。","fp-warning");
    }
    step();
  }
  function show(key){
    if(!alive())return;
    page=key;scene?.dispose();scene=null;body.replaceChildren();body.scrollTop=0;summary();
    for(const b of nav.children)b.setAttribute("aria-pressed",String(b.dataset.auto===key));
    const host=add(body,"div",undefined,"fp-page");
    if(key==="batch"||!active)return batch(host);
    if(["running","waiting"].includes(active.status)){add(section(host,"計算中"),"p",active.progress??"");return;}
    const state=active.state,p=active.report?.plans[state?.choice];
    if(!state||(!p&&key!=="simple")){
      const warn=section(host,"待排除");add(warn,"p",active.error);
      if(state)controls(host,state);return;
    }
    if(key==="recipe")return factoryReusePanel(host,state,{view,applyRules:rules=>{
      state.groups=factoryGroups(state.scan,rules);return recalc(state);
    }});
    if(key==="quality"){
      if(!p.route.result){
        const warn=section(host,"有風險，停止沿用");
        for(const m of p.issues)add(warn,"p",m);
        if(p.diagnostic?.closest)add(warn,"p",factoryGuardDetail(p.diagnostic.closest));
        button(warn,"試算改善方案並重驗","resolve-quality",()=>resolve(state));
        return;
      }
      return factoryQualityPanel(host,state,{view,quality:p.quality,plan:p,resolve:()=>resolve(state),
        qualityChanged:q=>{
          p.quality=q;p.blocked=q.status==="blocked";active.status=p.blocked?"blocked":"review";
          active.report.comparison=factoryAutoCompare(active.report.plans);summary();
        }});
    }
    return ({simple,edit:editor,compare,floor})[key](host,state,p);
  }
  async function resolve(state){
    const before=active.report.plans[state.choice],id=before.route.result?.revision;
    await recalc(state,"compare",{improve:before.key,exact:before.quality?.exact?.status==="blocked"||before.quality?.exact?.status==="review"});
    if(!active.report||!alive())return;
    const improved=active.report.plans[state.choice];
    tell(improved.route.result?.revision!==id&&improved.route.result&&!improved.blocked?
      "已重新編程，請比較替代方案。":"未找到風險更低且已重驗的替代方案。");
  }
  const input=add(d,"input");input.type="file";input.multiple=true;input.accept=".step,.stp,.cad.json,.pdf,.dxf,.txt";
  input.hidden=true;input.dataset.auto="input";
  input.onchange=()=>{const files=[...input.files];input.value="";if(!busy)enqueue(files);};
  d.ondragover=e=>e.preventDefault();
  d.ondrop=e=>{e.preventDefault();e.stopPropagation();if(!busy)enqueue([...e.dataTransfer.files]);};
  for(const [key,title] of Object.entries(tabs))button(nav,title,key,()=>show(key));
  const close=add(head,"button","關閉");close.dataset.auto="close";close.onclick=()=>d.close();
  document.body.append(d);d.showModal();close.focus();
  const done=new Promise(resolve=>{d.onclose=()=>{
    for(const e of queue)e.controller?.abort();
    scene?.dispose();d.remove();resolve();
  };});
  if(initial){
    active={name:initial.cad.source,state:factoryAutoCopy(initial),status:"waiting"};
    queue.push(active);
  }
  show(page);void drain();return done;
}
