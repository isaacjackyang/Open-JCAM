// Join adjacent samples for the same contact, even if the engine interleaves pairs.
function twinEvents(issues) {
  const last=new Map(), events=[];
  for(const hit of [...issues].sort((a,b)=>a.sample-b.sample)){
    const key=JSON.stringify([hit.op,hit.peer_op,hit.channel,hit.pair,hit.axis,hit.state,hit.section,hit.action,hit.action && hit.line]);
    const prev=last.get(key);
    if(prev && hit.sample<=prev.end+1)prev.end=hit.sample;
    else {
      const event={...hit,end:hit.sample};
      events.push(event);
      last.set(key,event);
    }
  }
  return events;
}
const twinRange=e=>"#"+(e.sample+1)+(e.end>e.sample?"–"+(e.end+1):"");
let twinPauseOnHit=true;
const twinPanes={left:false,right:true};
const twinMotionName=kind=>uiText(({wait:"等待",begin:"工序開始",end:"工序結束",rapid:"快速移動",entry:"進刀",cut:"切削",retract:"退刀"})[kind]??kind);
function mountTwinWorkspace(host,side,view,modes,bar,readout,timeline,stepper,toggles){
  const layout=host.closest(".cad-layout");
  if(!layout || side===host)return;
  layout.classList.add("sim-workbench");
  host.classList.add("sim-player");
  const actions=layout.querySelector(".cad-stage>.cad-actions");
  const viewport=view.querySelector(".cad-viewport");
  const tools=view.querySelector(".twin-view-toolbar");
  if(viewport)viewport.append(readout);
  if(tools){
    for(const item of [...view.children])if(item!==tools && item!==viewport)side.append(item);
    tools.prepend(toggles);
  }else host.prepend(toggles);
  bar.prepend(modes);
  host.append(timeline,bar,stepper);
  if(!actions || actions.querySelector(".sim-panes"))return;
  const group=el("div",undefined,"sim-panes");
  actions.append(group);
  function button(label,fn){
    const b=el("button",label);b.type="button";b.onclick=fn;group.append(b);return b;
  }
  for(const [key,label,selector] of [["left","特徵樹",".cam-tree"],["right","檢查結果",".cad-inspector"]]){
    const panel=layout.querySelector(":scope>"+selector);
    if(!panel)continue;
    const toggle=button(label,()=>{twinPanes[key]=!twinPanes[key];sync();});
    toggle.dataset.pane=key;
    const handle=el("div",undefined,"sim-resize "+key);
    handle.setAttribute("role","separator");handle.setAttribute("aria-label",uiText(label));
    handle.setAttribute("aria-orientation","vertical");
    handle.tabIndex=0;
    layout.append(handle);
    function sync(){
      layout.classList.toggle("hide-"+key,!twinPanes[key]);
      toggle.setAttribute("aria-pressed",String(twinPanes[key]));
      handle.hidden=!twinPanes[key];
    }
    function resize(width){
      const w=Math.round(Math.max(218,Math.min(width,layout.clientWidth*.34)));
      layout.style.setProperty("--sim-"+key,w+"px");
      handle.setAttribute("aria-valuenow",w);
    }
    const sign=key==="left"?1:-1;
    handle.onpointerdown=e=>{
      const start=e.clientX,w=panel.offsetWidth;
      handle.setPointerCapture(e.pointerId);
      handle.onpointermove=ev=>resize(w+sign*(ev.clientX-start));
      handle.onlostpointercapture=()=>handle.onpointermove=null;
    };
    handle.onkeydown=e=>{
      if(["ArrowLeft","ArrowRight"].includes(e.key)){
        e.preventDefault();resize(panel.offsetWidth+sign*(e.key==="ArrowLeft"?-16:16));
      }
    };
    sync();
  }
  const full=button("全螢幕",()=>maximize(!layout.classList.contains("is-max")));
  function maximize(on){
    layout.classList.toggle("is-max",on);
    full.textContent=uiText(on?"退出全螢幕":"全螢幕");
    full.setAttribute("aria-pressed",String(on));
  }
  // A click on the canvas may leave focus on the page body.
  layout.tabIndex=-1;
  layout.addEventListener("pointerdown",e=>{
    if(layout.classList.contains("is-max") && e.target.tagName==="CANVAS")layout.focus({preventScroll:true});
  });
  layout.addEventListener("keydown",e=>{if(e.key==="Escape")maximize(false);});
}
