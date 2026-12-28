// The engine indexes raw cuts, validates references and regenerates links.
async function pathEditSource(part,index,signal) {
  const trial=structuredClone(part);
  // Keep necessary stock dependencies without requiring downstream passes
  // to be valid on the unedited stock just to open the editor.
  trial.operations.length=index+1;
  trial.operations[index].path_edits={actions:[]};
  const result=await nativeCall("plan",trial,undefined,signal);
  const source=result.operations[index]?.plan?.path_edit;
  if (!source?.segments?.length) throw Error(uiText("沒有可編修的直線切削段。"));
  return source;
}

function pathEditReset(host,current,dirty) {
  const {item,op}=current;
  const panel=el("div",undefined,"path-edit-reset");
  panel.append(el("span",uiText("已保存 {count} 項刀段編修",{count:op.path_edits.actions.length})));
  const reset=projectButton(panel,"移除刀段編修",()=>{
    item.dropPathEdits=!item.dropPathEdits;
    dirty();
    refresh();
  });
  reset.dataset.resetPath="";
  function refresh() {
    reset.textContent=uiText(item.dropPathEdits?"保留刀段編修":"移除刀段編修");
    reset.setAttribute("aria-pressed",String(!!item.dropPathEdits));
  }
  reset.addEventListener("focus",refresh);
  refresh();
  host.append(panel);
}

function pathEditCommand(toolbar,stage,inspector,current) {
  const part=partDraft, {op,index}=current;
  if (!treeMethodSpec(op.job.method)?.machining_region || op.voxel_rest ||
      op.indexed_ac_options?.length || part.dual_channels ||
      part.setups.find(s=>s.id===op.setup)?.escape!=="Z") return;
  const launch=projectButton(toolbar,"編修刀段",async()=>{
    if (toolpathDirty.has(op)) throw Error(uiText("請先計算或放棄此工序的修改，再編修刀段。"));
    const ticket=partTicket;
    launch.disabled=true;
    try {
      const info=await pathEditSource(part,index);
      if (partDraft===part && partTicket===ticket && launch.isConnected && !toolpathDirty.has(op))
        pathEditor(stage,inspector,current,info);
    } finally { launch.disabled=false; }
  });
  launch.dataset.editPaths="";
}

function pathEditRanges(ids) {
  const ranges=[];
  for (const id of [...ids].sort((a,b)=>a-b)) {
    if (id===ranges.at(-1)?.last+1) ranges.at(-1).last=id;
    else ranges.push({first:id,last:id});
  }
  return ranges;
}

// Crossing selection in CSS pixels, including long edges that cross the
// window without an endpoint inside it.
function pathEditIntersects(a,b,p,q) {
  let start=0,end=1;
  for (let i=0;i<2;i++) {
    const lo=Math.min(p[i],q[i]),hi=Math.max(p[i],q[i]),d=b[i]-a[i];
    if (Math.abs(d)<1e-9) {
      if (a[i]<lo || a[i]>hi) return false;
    } else {
      const u=(lo-a[i])/d,v=(hi-a[i])/d;
      start=Math.max(start,Math.min(u,v));
      end=Math.min(end,Math.max(u,v));
      if (start>end) return false;
    }
  }
  return true;
}

function pathEditor(stage,inspector,current,source) {
  const part=partDraft, ticket=partTicket, {op,index}=current;
  const setup=part.setups.find(s=>s.id===op.setup),cad=part.cad??sketchStock(part);
  const layout=stage.parentElement, active=()=>stage.isConnected && part===partDraft &&
    ticket===partTicket && part.operations[index]===op && !toolpathDirty.has(op);
  const names={feed:"局部進給上限",spindle:"局部轉速上限",delete:"刪除刀段",trim:"修剪刀段",split:"分割並提刀",
    reverse:"反轉方向",start:"移動閉合起點",via:"插入通過點"};
  const segments=source.segments.map(([pass,x,y,z,u,v,w],i)=>({
    id:i+1,pass,a:[x,y,z],b:[u,v,w]
  }));
  const count=segments.length, selected=new Set(), undo=[],redo=[];
  const saved=op.path_edits,original=structuredClone(saved?.actions??[]);
  const obsolete=original.length>0 && saved.source!==source.source;
  let actions=obsolete?[]:original, drag=null, hover=null, read, pickVia=false;
  let version=0, candidate=null, controller, timer;
  const pane=el("section",undefined,"sketch-pick"),bar=el("div",undefined,"sketch-bar");
  const status=el("p",undefined,"path-edit-status"), key=el("div",undefined,"path-edit-key");
  const counter=el("strong"), cursor=el("output");
  const group=el("section"),tools=el("section"),log=el("section"),footer=el("div",undefined,"sketch-actions");
  function message(text,error=false) {
    status.textContent=uiText(text);
    status.classList.toggle("error",error);
  }
  function button(parent,label,fn) {
    return projectButton(parent,label,async()=>{
      try { await fn(); }
      catch (e) { if (active()) message(e.message,true); }
    });
  }
  function label(parent,title,control) {
    const l=el("label",title);l.append(control);parent.append(l);
    control.setAttribute("aria-label",title);
    return control;
  }
  function number(parent,title,value,min,max,step="any") {
    const c=el("input");
    Object.assign(c,{type:"number",value,min,max,step,required:true});
    return label(parent,title,c);
  }
  function value(c) {
    if (!c.reportValidity()) throw Error(uiText("請檢查數值範圍"));
    return c.valueAsNumber;
  }
  function clearPending() {
    clearTimeout(timer);controller?.abort();version++;
  }
  layout.classList.add("sketch-active","path-edit-active");
  layout.querySelector(".cam-tree").inert=true;
  layout.querySelector('[data-drawer="view"]')?.click();
  stage.classList.add("sketch-stage","path-edit-stage");
  inspector.className="cad-inspector sketch-inspector path-edit-inspector";
  inspector.replaceChildren(group,tools,log,status,footer);
  inspector.scrollTop=0;
  status.setAttribute("role","status");
  const hint=el("p","點選或拖框選取原始刀段，Ctrl 可加選，重複點選可切換重疊段。Shift 拖曳旋轉。","sketch-hint");
  stage.replaceChildren(bar,pane,key,hint);
  bar.append(el("strong","編修刀段"),uiVerbatim(el("span",op.id+" · G"+setup.wcs+" · "+count)));
  const originalLayer=el("input");
  originalLayer.type="checkbox";originalLayer.checked=true;
  const sourceLabel=el("label","原始刀段","sketch-check");
  sourceLabel.prepend(originalLayer);bar.append(sourceLabel);
  originalLayer.onchange=()=>read.redraw();
  button(bar,"裝夾俯視",()=>read.sketchTop());
  key.append(counter,cursor);
  if (obsolete) group.append(el("p","原刀路已變更。套用時會捨棄失效編修，請重新選取刀段。","error"));
  group.append(el("h2","選取刀段"));
  const range=el("div",undefined,"sketch-coords");
  group.append(range);
  const first=number(range,"起始段號",1,1,count,1),last=number(range,"結束段號",1,1,count,1);
  const pick=el("div",undefined,"sketch-controls");
  group.append(pick);
  button(pick,"選取範圍",()=>{
    const a=value(first),b=value(last);
    if (a>b) throw Error(uiText("起始段號需小於或等於結束段號。"));
    select(segments.slice(a-1,b));
  });
  button(pick,"整趟",()=>{
    const passes=new Set([...selected].map(id=>segments[id-1].pass));
    if (!passes.size) passes.add(segments[value(first)-1].pass);
    select(segments.filter(s=>passes.has(s.pass)));
  });
  button(pick,"全選",()=>select(segments));
  button(pick,"反選",()=>select(segments.filter(s=>!selected.has(s.id))));
  button(pick,"清除選取",()=>select([]));
  tools.append(el("h2","刀段編修"));
  const mode=label(tools,"編修方式",el("select"));
  choices(mode,names,"feed");
  const inputs=el("div"),tip=el("p");
  tools.append(inputs,tip);
  const feed=number(inputs,"進給上限 mm/min",Math.max(0.001,Math.round(source.nominal_feed_mm_min*0.75*1000)/1000),0.001,source.nominal_feed_mm_min);
  const rpm=number(inputs,"轉速上限 rpm",source.nominal_spindle_rpm,1,source.nominal_spindle_rpm,1);
  const from=number(inputs,"保留起點 %",10,0,100),to=number(inputs,"保留終點 %",90,0,100);
  const at=number(inputs,"段內位置 %",50,0,100);
  const vx=number(inputs,"通過點 X (mm)",0,-10000,10000),vy=number(inputs,"通過點 Y (mm)",0,-10000,10000);
  const viaPick=button(inputs,"在視窗指定通過點",()=>{
    pickVia=!pickVia;
    viaPick.setAttribute("aria-pressed",String(pickVia));
    if (pickVia) layout.querySelector('[data-drawer="view"]')?.click();
  });
  const queue=button(tools,"加入編修",()=>queueActions(mode.value));
  queue.dataset.queueEdit="";
  function modeChanged() {
    const m=mode.value;
    for (const [c,show] of [[feed,m==="feed"],[rpm,m==="spindle"],[from,m==="trim"],[to,m==="trim"],
      [at,m==="split"||m==="start"],[vx,m==="via"],[vy,m==="via"]])c.parentElement.hidden=!show;
    pickVia=false;
    viaPick.setAttribute("aria-pressed","false");
    viaPick.hidden=m!=="via";
    const tips={
      feed:uiText("原進給 {feed} mm/min。多項限速與轉角降速取較低值。",{feed:source.nominal_feed_mm_min}),
      spindle:uiText("原轉速 {rpm} rpm。降速時進給上限會同比降低。請核對控制器調速能力。",{rpm:source.nominal_spindle_rpm}),
      delete:"刪除選取的直線切削段，缺口之間會提刀。",
      trim:"每個所選刀段只保留指定的百分比區間。",
      split:"將一個刀段分成兩段，中間提刀並重新進刀。",
      reverse:"每一趟分別反向，保留各層加工順序。",
      start:"點選閉合刀路上的新起點，或將綠色起點拖至同一趟刀路上。",
      via:uiText("在選取段前提刀，經過指定 XY 再進刀。通過高度 Z {z} mm。",{z:source.clearance_z_mm})
    };
    const blocked=m==="via" && (op.links || op.safe_plane_mm!=null || op.z_range);
    const ramp=m!=="feed" && m!=="spindle" && source.ramp && !op.links;
    queue.disabled=!!(blocked||ramp);
    tip.textContent=uiText(blocked?"通過點不能與自訂進退刀或高度裁切併用。":
      ramp?"此工序含斜向下刀。請先設定進退刀再修改幾何。":tips[m]);
    if (m==="trim" && !ramp) tip.textContent+=" "+uiText("可拖曳綠色起點或紅色終點，沿原始開放刀路修剪。");
    read?.redraw();
  }
  mode.onchange=modeChanged;
  modeChanged();
  log.append(el("h2","編修記錄"));
  const history=el("select");
  history.size=4;history.setAttribute("aria-label","編修記錄");log.append(history);
  history.onchange=()=>{
    const a=actions[history.selectedIndex];
    if (a) select(segments.slice(a.first-1,a.last));
  };
  const historyControls=el("div",undefined,"sketch-controls");
  log.append(historyControls);
  const back=button(historyControls,"復原編修",()=>restore(undo,redo));
  const next=button(historyControls,"重做編修",()=>restore(redo,undo));
  const drop=button(historyControls,"移除一項",()=>record(actions.filter((_,i)=>i!==history.selectedIndex)));
  const reset=button(historyControls,"清除編修",()=>record([]));
  const preview=button(footer,"重算預覽",trial);
  const apply=button(footer,"驗證並套用",commit);
  apply.className="primary";
  button(footer,"取消編修",()=>{clearPending();render();});
  function select(items,add=false) {
    if (!add) selected.clear();
    for (const s of items) {
      if (add && selected.has(s.id)) selected.delete(s.id);
      else selected.add(s.id);
    }
    if (selected.size) {
      let lo=count,hi=0;
      for (const id of selected) {lo=Math.min(lo,id);hi=Math.max(hi,id);}
      first.value=lo;last.value=hi;
    }
    counter.textContent=uiText("已選 {n} / {total} 段",{n:selected.size,total:count});
    read.redraw();
  }
  function record(list) {
    if (list.length>4096) throw Error(uiText("編修項目上限為 4096。"));
    if (!active()) return;
    undo.push(actions);if (undo.length>64) undo.shift();
    redo.length=0;actions=list;update();
  }
  function restore(src,dest) {
    if (!src.length) return;
    dest.push(actions);actions=src.pop();update();
  }
  function queueActions(kind) {
    if (!selected.size) throw Error(uiText("請先選取刀段。"));
    const extra={kind};
    if (["split","start","via"].includes(kind) && selected.size!==1)
      throw Error(uiText("請只選取一個刀段。"));
    if (kind==="feed") extra.feed_mm_min=value(feed);
    if (kind==="spindle") extra.spindle_rpm=value(rpm);
    if (kind==="trim") {
      extra.from=value(from)/100;extra.to=value(to)/100;
      if (extra.from>=extra.to) throw Error(uiText("請檢查保留區間。"));
    }
    if (kind==="split" || kind==="start") extra.at=value(at)/100;
    if (kind==="via") extra.via_mm=[value(vx),value(vy)];
    record(actions.concat(pathEditRanges(selected).map(range=>({...range,...extra}))));
  }
  function update() {
    clearPending();candidate=null;
    apply.disabled=true;preview.disabled=false;
    if (obsolete || JSON.stringify(original)!==JSON.stringify(actions)) layout.dataset.pathModified="true";
    else delete layout.dataset.pathModified;
    const options=actions.map(a=>{
      const descr=a.kind==="feed"?"F"+a.feed_mm_min:a.kind==="spindle"?"S"+a.spindle_rpm:a.kind==="trim"?a.from*100+"–"+a.to*100+"%":
        a.via_mm?a.via_mm.join(", "):a.at!=null?+(a.at*100).toFixed(2)+"%":"";
      const label="#"+a.first+(a.first===a.last?"":"–"+a.last);
      return el("option",[label,uiText(names[a.kind]),descr].join(" · ").replace(/ · $/,""));
    });
    history.replaceChildren(...options);history.selectedIndex=options.length-1;
    drop.disabled=reset.disabled=!options.length;
    back.disabled=!undo.length;next.disabled=!redo.length;
    read.setPaths([]);read.redraw();
    message("正在計算刀路…");
    timer=setTimeout(()=>trial().catch(e=>message(e.message,true)),240);
  }
  function failure(e) {
    const map={
      "stale path edits":"原刀路已變更，請移除失效編修並重新選取刀段。",
      "a new start requires":"僅可移動連續閉合刀路的起點。",
      "path edits removed all":"至少保留一段切削。",
      "selected segment has already":"所選刀段已分割，請先移除先前的分割。",
      "split must be inside":"分割點不可位在刀段端點。",
      "selected segment has been":"所選刀段已刪除。",
      "selected segments have been":"所選刀段已刪除。"
    };
    const key=Object.keys(map).find(k=>e.message.includes(k));
    return key?map[key]:toolpathPlanMessage(e.message);
  }
  async function trial() {
    clearPending();
    const currentVersion=version;
    controller=new AbortController();
    const live=()=>currentVersion===version && active();
    preview.disabled=apply.disabled=true;
    candidate=null;
    message("正在計算刀路…");
    const copy=structuredClone(part), target=copy.operations[index];
    if (actions.length) target.path_edits={source:source.source,actions:structuredClone(actions)};
    else delete target.path_edits;
    try {
      const result=await nativeCall("inspect-summary",{project:copy,include_report:true},undefined,controller.signal);
      if (!live()) return;
      read.setPaths(operationPaths(copy,result.plan,target));
      const summary=result.inspection_summary, issues=summary.events.count;
      if (issues || !["passed","limited"].includes(summary.verdict)) {
        message(uiText("檢查發現 {count} 項問題，請先修正刀路。",{count:issues}),true);return;
      }
      const moves=result.plan.operations[index].plan.moves;
      const n=moves.filter(m=>m.kind==="cut").length;
      const skipped=result.plan.operations[index].plan.fixture_routing?.skipped_cut_spans??0;
      candidate={copy,plan:result.plan};
      apply.disabled=!layout.dataset.pathModified;
      const info=uiText("重算完成 · {n} 段切削 · 治具避讓略過 {skipped} 段",{n,skipped});
      message(info+(summary.verdict==="limited"?" · "+uiText("檢查範圍有限"):""));
    } catch (e) {
      if (live()) message(failure(e),true);
    } finally { if (live()) preview.disabled=false; }
  }
  async function commit() {
    const ready=candidate;
    if (!ready || !active()) return;
    apply.disabled=preview.disabled=true;
    message("正在回讀整件 NC…");
    try {
      await nativeCall("post",ready.copy,undefined,controller.signal);
      if (!active() || candidate!==ready) return;
      clearPending();
      toolpathPlans.set(ready.copy,{ticket:partTicket+1,result:ready.plan});
      openPart(ready.copy,index,"cad",{kind:"op",index});
      note(uiText("已套用刀段編修並回讀整件 NC。"));
    } catch (e) {
      if (active() && candidate===ready) {
        message(failure(e),true);
        apply.disabled=preview.disabled=false;
      }
    }
  }

  // Build the projection cache once per camera/viewport change. Pointer
  // motion over a static view need not transform the whole CAD model.
  let projected=[],path,cameraKey,cycle;
  const passes=[];
  for (const s of segments) {
    if (passes.at(-1)?.pass!==s.pass) passes.push({pass:s.pass,first:s});
    passes.at(-1).last=s;
  }
  for (const p of passes) p.closed=p.first.a.every((v,i)=>Math.abs(v-p.last.b[i])<1e-9);
  function markers(visit) {
    if (queue.disabled || (mode.value!=="start" && mode.value!=="trim")) return;
    for (const p of passes) {
      if ((mode.value==="start")!==p.closed) continue;
      visit(p,projected[p.first.id-1].a,true);
      if (!p.closed) visit(p,projected[p.last.id-1].b,false);
    }
  }
  function moveEndpoint(handle,chosen,position) {
    const {p,start}=handle;
    if (actions.some(a=>!["feed","spindle"].includes(a.kind) && a.first<=p.last.id && a.last>=p.first.id))
      throw Error(uiText("請先復原此趟的幾何編修，再拖曳端點。"));
    if (p.closed) {
      at.value=position*100;
      queueActions("start");
      return;
    }
    const edits=[],id=chosen.id;
    const a=start?p.first.id:id+(position===0?0:1);
    const b=start?id-(position===1?0:1):p.last.id;
    if (a<=b) edits.push({kind:"delete",first:a,last:b});
    if (position>0 && position<1)
      edits.push({kind:"trim",first:id,last:id,from:start?position:0,to:start?1:position});
    if (edits.length) record(actions.concat(edits));
  }
  function projectSource(project) {
    const key=[[0,0,0],[1,0,0],[0,1,0],[0,0,1],[1,1,1]].map(project).join("/");
    if (key===cameraKey) return;
    cameraKey=key;cycle=null;
    path=new Path2D();
    projected=segments.map(s=>{
      const a=project(s.a),b=project(s.b);
      path.moveTo(...a);path.lineTo(...b);
      return {a,b,s};
    });
  }
  function nearby(hit,pass) {
    const [x,y]=hit.screen,candidates=[];
    for (const line of projected) {
      if (pass!=null && line.s.pass!==pass) continue;
      const {a,b}=line,dx=b[0]-a[0],dy=b[1]-a[1];
      const t=Math.max(0,Math.min(1,((x-a[0])*dx+(y-a[1])*dy)/(dx*dx+dy*dy||1)));
      const d=(a[0]+t*dx-x)**2+(a[1]+t*dy-y)**2;
      if (d<=64)candidates.push({line,t,d});
    }
    candidates.sort((a,b)=>a.d-b.d);
    return candidates;
  }
  // Perspective projection does not preserve segment fractions. Invert
  // the projected parameter on the winning straight segment only.
  function fraction(hit,{line,t}) {
    const {a,b,s}=line;
    if (!t || t===1) return t;
    const k=Math.abs(b[0]-a[0])>=Math.abs(b[1]-a[1])?0:1;
    if (Math.abs(b[k]-a[k])<1e-6) return .5;
    let lo=0,hi=1;
    for (let i=0;i<24;i++) {
      const u=(lo+hi)/2,q=hit.project(s.a.map((v,i)=>v+(s.b[i]-v)*u));
      if ((q[k]-a[k])/(b[k]-a[k])<t) lo=u;
      else hi=u;
    }
    return (lo+hi)/2;
  }
  function down(hit) {
    projectSource(hit.project);
    let handle,nearest=9;
    if (originalLayer.checked) markers((p,[x,y],start)=>{
      const d=Math.hypot(x-hit.screen[0],y-hit.screen[1]);
      if (d<nearest) {handle={p,start};nearest=d;}
    });
    drag={p:hit.screen,q:hit.screen,pass:handle?.p.pass,handle};
  }
  function move(hit) {
    if (drag)drag.q=hit.screen;
    if (!originalLayer.checked || pickVia) return;
    hover=nearby(hit,drag?.pass)[0];
    cursor.textContent="";
    if (hover) {
      const {id,pass,a,b}=hover.line.s;
      const len=Math.hypot(...a.map((v,i)=>v-b[i]));
      cursor.textContent=uiText("第 {pass} 趟 · #{id} · {length} mm",{pass,id,length:len.toFixed(3)});
    }
  }
  function up(hit) {
    const gesture=drag;drag=null;
    if (!gesture) return;
    if (pickVia) {
      if (!hit.xy) {message("請先轉到裝夾俯視。",true);return;}
      vx.value=hit.xy[0].toFixed(4);vy.value=hit.xy[1].toFixed(4);
      pickVia=false;viaPick.setAttribute("aria-pressed","false");read.redraw();return;
    }
    if (!originalLayer.checked) return;
    const [x,y]=hit.screen,p=gesture.p, multi=hit.event.ctrlKey||hit.event.metaKey;
    const moved=Math.hypot(x-p[0],y-p[1])>4;
    if (moved && !gesture.pass) {
      cycle=null;
      return select(projected.filter(({a,b})=>pathEditIntersects(a,b,p,hit.screen)).map(l=>l.s),multi);
    }
    const hits=nearby(hit,moved?gesture.pass:null);
    if (!hits.length) {if (!multi)select([]);return;}
    const stacked=hits.filter(h=>h.d<=hits[0].d+1);
    let i=0;
    if (!multi && !moved && cycle && Math.hypot(cycle.x-x,cycle.y-y)<3)
      i=(cycle.i+1)%stacked.length;
    cycle={x,y,i};
    const chosen=stacked[i];
    select([chosen.line.s],multi);
    if (mode.value==="split"||mode.value==="start")
      at.value=+(fraction(hit,chosen)*100).toFixed(4);
    if (moved && gesture.pass) {
      select([chosen.line.s]);
      try {moveEndpoint(gesture.handle,chosen.line.s,+fraction(hit,chosen).toFixed(6));}
      catch(e){message(e.message,true);}
    }
  }
  function paint(ctx,project) {
    projectSource(project);
    if (originalLayer.checked) {
      ctx.lineWidth=1.3;ctx.strokeStyle="rgba(152,224,250,.75)";
      ctx.setLineDash([5,4]);ctx.stroke(path);ctx.setLineDash([]);
      ctx.lineCap="round";
      function highlight({a,b},color,direction) {
        ctx.beginPath();ctx.moveTo(...a);ctx.lineTo(...b);
        ctx.strokeStyle=color;ctx.lineWidth=3.5;ctx.stroke();
        if (direction && Math.hypot(a[0]-b[0],a[1]-b[1])>20) {
          ctx.save();ctx.translate((a[0]+b[0])/2,(a[1]+b[1])/2);
          ctx.rotate(Math.atan2(b[1]-a[1],b[0]-a[0]));
          ctx.beginPath();ctx.moveTo(7,0);ctx.lineTo(-5,-6);ctx.lineTo(-5,6);ctx.closePath();
          ctx.fillStyle=color;ctx.fill();ctx.restore();
        }
      }
      for(const id of selected)highlight(projected[id-1],"#ffb84d",selected.size<80);
      if (hover)highlight(hover.line,"#fff",true);
      markers((_,p,start)=>{
        ctx.beginPath();ctx.arc(...p,5,0,Math.PI*2);
        ctx.fillStyle=start?"#68ef9a":"#ff8180";ctx.fill();ctx.strokeStyle="#11382f";ctx.lineWidth=1.5;ctx.stroke();
      });
      if (drag) {
        const [x,y]=drag.p,[u,v]=drag.q;
        ctx.strokeStyle="#fecc74";ctx.lineWidth=1.5;
        if (drag.pass) {
          ctx.beginPath();ctx.moveTo(x,y);ctx.lineTo(u,v);ctx.stroke();
        } else {
          ctx.fillStyle="rgba(255,193,80,.14)";ctx.fillRect(x,y,u-x,v-y);ctx.strokeRect(x,y,u-x,v-y);
        }
      }
    }
    if (mode.value==="via" && vx.value && vy.value) {
      const [x,y]=project([+vx.value,+vy.value,source.clearance_z_mm]);
      ctx.strokeStyle="#fc6cab";ctx.lineWidth=2.5;
      ctx.beginPath();ctx.moveTo(x-6,y);ctx.lineTo(x+6,y);ctx.moveTo(x,y-6);ctx.lineTo(x,y+6);ctx.stroke();
    }
  }
  read=cadPicker(pane,cad,"view",[],()=>{},cadCameras.get(cad)?.(),
    (part.scene_objects??[]).map(sceneFace),null,
    {label:"G"+setup.wcs+" · "+setup.id,origin:setup.model_origin_mm,axes:setup.model_axes});
  if (part.cad) cadCameras.set(cad,read);
  stagePicker=read;
  read.setSketch({setup,snap:false,z:source.clearance_z_mm,paint,down,move,up,
    cancel(){drag=hover=null;},leave(){hover=null;cursor.textContent="";}});
  // The same form handles context-menu and keyboard actions. Right-click
  // is a shortcut to select the action, not a shortcut around validation.
  const canvas=pane.querySelector(".axis-canvas"),menu=el("div",undefined,"path-edit-menu");
  if (menu.showPopover) {
    menu.popover="auto";
    menu.setAttribute("role","group");
    menu.setAttribute("aria-label","刀段編修");
    stage.append(menu);
    for (const [kind,title] of Object.entries(names)) {
      const option=button(menu,title,()=>{
        menu.hidePopover();
        mode.value=kind;modeChanged();
        layout.querySelector('[data-drawer="settings"]')?.click();
        (inputs.querySelector("label:not([hidden]) input")??queue).focus();
      });
      option.dataset.pathAction=kind;
    }
    canvas.addEventListener("contextmenu",e=>{
      if (!originalLayer.checked) return;
      const box=canvas.getBoundingClientRect();
      const hit={screen:[e.clientX-box.left,e.clientY-box.top],project:read.sketchProject};
      projectSource(hit.project);
      const matches=nearby(hit);
      const choice=matches.find(c=>selected.has(c.line.s.id))??matches[0];
      if (!choice) return;
      e.preventDefault();
      if (!selected.has(choice.line.s.id)) select([choice.line.s]);
      at.value=+(fraction(hit,choice)*100).toFixed(4);
      for(const item of menu.children) {
        item.disabled=selected.size!==1 && ["split","start","via"].includes(item.dataset.pathAction);
      }
      menu.showPopover();
      menu.style.left=Math.max(0,Math.min(innerWidth-menu.offsetWidth,e.clientX))+"px";
      menu.style.top=Math.max(0,Math.min(innerHeight-menu.offsetHeight,e.clientY))+"px";
    });
  }
  vx.oninput=vy.oninput=()=>read.redraw();
  layout.addEventListener("keydown",e=>{
    if (e.target.matches("input,textarea,select")) return;
    if ((e.ctrlKey||e.metaKey) && ["z","y"].includes(e.key.toLowerCase())) {
      if (e.shiftKey||e.key.toLowerCase()==="y") restore(redo,undo);else restore(undo,redo);
    } else if (e.key==="Delete") {
      try { queueActions("delete"); } catch (err) {message(err.message,true);}
    } else if (e.key==="Escape") {
      if (menu.showPopover && menu.matches(":popover-open")) return;
      drag=hover=null;modeChanged();select([]);
    } else return;
    e.stopPropagation();e.preventDefault();
  });
  bar.tabIndex=-1;bar.focus({preventScroll:true});
  select([]);update();
}

document.addEventListener("click",event=>{
  if (!event.target.closest("#workspace button,.project-head button,.pending-toolpaths button")) return;
  if (!document.querySelector(".path-edit-active[data-path-modified]"))return;
  if (!confirm(uiText("刀段編修尚未套用。要放棄修改並離開嗎？"))) {
    event.stopImmediatePropagation();event.preventDefault();
  }
},true);
