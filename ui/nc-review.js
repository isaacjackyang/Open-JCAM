// Read-back traces drive both line picking and the machine-axis plot.
// An external replay can be inspected but never opens the project export gate.
function ncReviewPlot(canvas,onSelect) {
  const g=canvas.getContext("2d"), context=document.createElement("canvas");
  const isoYaw=-Math.PI/4,isoPitch=Math.atan(Math.SQRT1_2);
  let rows=[],points=[],focus=0,yaw=isoYaw,pitch=isoPitch,zoom=1,drag=null,frame=0;
  const size=()=>[canvas.clientWidth,canvas.clientHeight];
  const ink=(ctx,a,b,color,width)=>{
    ctx.beginPath();ctx.moveTo(a[0],a[1]);ctx.lineTo(b[0],b[1]);
    ctx.strokeStyle=color;ctx.lineWidth=width;ctx.stroke();
  };
  function overlay(){
    if(!canvas.width||!context.width||!rows.length)return;
    g.save();g.resetTransform();g.drawImage(context,0,0);g.restore();
    const p=points[focus];
    if(!p)return;
    if(focus>0)ink(g,points[focus-1],p,"#ffcb61",3.5);
    g.beginPath();g.arc(p[0],p[1],4.5,0,Math.PI*2);g.fillStyle="#fff";g.fill();
    g.strokeStyle="#a36915";g.lineWidth=1;g.stroke();
  }
  function paint(){
    frame=0;
    const [w,h]=size();
    if(!w||!h)return;
    const dpr=Math.min(3,window.devicePixelRatio||1);
    canvas.width=context.width=Math.round(w*dpr);
    canvas.height=context.height=Math.round(h*dpr);
    const off=context.getContext("2d");
    for(const c of [g,off])c.setTransform(dpr,0,0,dpr,0,0);
    if(!rows.length){points=[];return;}
    const c=Math.cos(yaw),s=Math.sin(yaw),a=Math.cos(pitch),b=Math.sin(pitch);
    const xy=([x,y,z])=>[c*x-s*y,-(s*x+c*y)*b-z*a];
    let l=Infinity,r=-Infinity,t=Infinity,d=-Infinity;
    points=rows.map(row=>{
      const p=xy(row.q);
      l=Math.min(l,p[0]);r=Math.max(r,p[0]);t=Math.min(t,p[1]);d=Math.max(d,p[1]);return p;
    });
    const k=zoom*Math.min((w-48)/Math.max(.001,r-l),(h-48)/Math.max(.001,d-t));
    off.fillStyle="#112c37";off.fillRect(0,0,w,h);
    for(const p of points){p[0]=(p[0]-(r+l)/2)*k+w/2;p[1]=(p[1]-(d+t)/2)*k+h/2;}
    for(const cut of [false,true]){
      off.strokeStyle=cut?"#5ae1bd":"#6d90aa";off.lineWidth=cut?1.35:.9;
      off.beginPath();
      for(let i=1;i<rows.length;i++){
        if((rows[i].kind==="cut")!==cut)continue;
        off.moveTo(...points[i-1]);off.lineTo(...points[i]);
      }
      off.stroke();
    }
    const o=[31,h-34];off.font="11px system-ui";
    for(let j=0;j<3;j++){
      const dir=[0,0,0];dir[j]=1;
      const v=xy(dir),end=v.map((n,i)=>n*18+o[i]);
      const color=["#ff907b","#a5de77","#7dcaff"][j];
      ink(off,o,end,color,1.8);off.fillStyle=color;off.fillText("XYZ"[j],end[0]-2,end[1]-3);
    }
    overlay();
  }
  function refresh(){if(!frame)frame=requestAnimationFrame(paint);}
  const resize=new ResizeObserver(refresh);resize.observe(canvas);
  canvas.onpointerdown=e=>{
    if(e.button!==0||!points.length)return;
    canvas.setPointerCapture(e.pointerId);
    drag={x:e.clientX,y:e.clientY,yaw,pitch,id:e.pointerId,moved:false};
  };
  canvas.onpointermove=e=>{
    if(!drag||drag.id!==e.pointerId)return;
    const dx=e.clientX-drag.x,dy=e.clientY-drag.y;
    if(Math.hypot(dx,dy)<4&&!drag.moved)return;
    drag.moved=true;
    yaw=drag.yaw+dx*.012;
    pitch=Math.max(-Math.PI/2,Math.min(Math.PI/2,drag.pitch+dy*.01));refresh();
  };
  canvas.onlostpointercapture=()=>{drag=null;};
  canvas.onpointerup=e=>{
    if(!drag||drag.id!==e.pointerId)return;
    const click=!drag.moved;drag=null;
    if(!click)return;
    const box=canvas.getBoundingClientRect(),x=e.clientX-box.left,y=e.clientY-box.top;
    let best=64,index=-1;
    for(let i=1;i<points.length;i++){
      if(!rows[i].nc_line)continue;
      const [u,v]=points[i-1],dx=points[i][0]-u,dy=points[i][1]-v;
      const s=Math.min(1,Math.max(0,((x-u)*dx+(y-v)*dy)/(dx*dx+dy*dy||1)));
      const dist=(x-u-s*dx)**2+(y-v-s*dy)**2;
      if(dist<best){best=dist;index=i;}
    }
    if(index>=0)onSelect(index);
  };
  canvas.addEventListener("wheel",e=>{
    if(!rows.length)return;
    e.preventDefault();zoom=Math.max(.25,Math.min(10,zoom*Math.exp(-e.deltaY*.001)));refresh();
  },{passive:false});
  return {
    set(trace){rows=trace;focus=0;points=[];g.clearRect(0,0,...size());refresh();},
    focus(i){focus=i;overlay();},
    reset(top){zoom=1;yaw=top?0:isoYaw;pitch=top?Math.PI/2:isoPitch;refresh();},
    dispose(){resize.disconnect();cancelAnimationFrame(frame);rows=[];points=[];}
  };
}

// Highlight only the visible portion to avoid building a DOM node per NC word.
function ncReviewText(parent,move,change) {
  const pane=el("div",undefined,"nc-source");
  const gutter=uiVerbatim(el("pre")),paper=uiVerbatim(el("pre")),editor=el("textarea");
  pane.append(gutter,paper,editor);parent.append(pane);
  editor.wrap="off";editor.autocapitalize="off";editor.spellcheck=false;
  editor.setAttribute("aria-label","NC 程式內容");
  let lines=[],offsets=[],selected=0,baseline=null;
  function lineAt(position) {
    let a=0,b=offsets.length;
    while(a+1<b){const m=(a+b)>>1;if(offsets[m]<=position)a=m;else b=m;}
    return a;
  }
  function paint(){
    const top=editor.scrollTop,start=Math.floor(top/20),end=Math.min(lines.length,start+Math.ceil(editor.clientHeight/20)+1);
    gutter.replaceChildren();paper.replaceChildren();
    for(let i=start;i<end;i++){
      const n=el("span",String(i+1)),body=el("span");
      if(i===selected){n.className=body.className="active";}
      if(baseline&&baseline[i]!==lines[i])n.classList.add("modified");
      gutter.append(n);paper.append(body);
      if(lines[i].length>2048){body.textContent=lines[i];continue;}
      let prev=0;
      for(const m of lines[i].matchAll(/;.*|\([^)]*\)|[GMTSF][+\-]?(?:\d*\.)?\d+/gi)){
        const token=m[0],tone=/^[GM]/i.test(token)?"control":/^[TSF]/i.test(token)?"rate":"comment";
        body.append(lines[i].slice(prev,m.index),el("b",token,tone));prev=m.index+token.length;
      }
      body.append(lines[i].slice(prev));
    }
    gutter.style.transform="translateY(-"+top%20+"px)";
    paper.style.transform="translate("+(-editor.scrollLeft)+"px,"+(-top%20)+"px)";
  }
  const resize=new ResizeObserver(paint);resize.observe(editor);
  function index() {
    lines=editor.value.split("\n");offsets=[];let i=0;
    for(const line of lines){offsets.push(i);i+=line.length+1;}
    selected=lineAt(editor.selectionStart);paint();
  }
  function cursor(){
    const i=lineAt(editor.selectionStart);
    if(i!==selected){selected=i;paint();move(i+1);}
  }
  editor.oninput=()=>{index();change(lines,selected+1);};
  editor.onkeyup=editor.onclick=editor.onselect=cursor;
  editor.onscroll=paint;
  index();
  return {
    get value(){return editor.value;},
    get line(){return selected+1;},
    set(raw,original){
      editor.value=raw;editor.setSelectionRange(0,0);editor.scrollTop=editor.scrollLeft=0;
      if(original)baseline=editor.value.split("\n");
      index();change(lines,1);
    },
    select(line,focus=true){
      const i=line-1;if(i<0||i>=lines.length)return;
      selected=i;if(focus)editor.focus({preventScroll:true});
      editor.setSelectionRange(offsets[i],offsets[i]+lines[i].length);
      editor.scrollTop=Math.max(0,20*i-editor.clientHeight*.45);editor.scrollLeft=0;paint();
    },
    dispose(){resize.disconnect();}
  };
}

function shopNcPane(root,c) {
  const {part,section,block,action}=c;
  const panel=section(root,"NC 程式編修與回讀","點選機械座標軌跡定位程式行，拖曳旋轉、滾輪縮放。程式內容修改後必須重新驗證。僅供離線檢查。");
  if(part.dual_channels){
    panel.append(el("p","請在輸出頁檢視雙通道程式。"));return;
  }
  const commands=block(panel,"row"),status=el("div",undefined,"nc-verdict");
  status.setAttribute("role","status");panel.append(status);
  const layout=block(panel,"nc-split"),left=block(layout,"nc-code"),right=block(layout,"nc-view");
  const position=el("span"),summary=el("span"),meta=block(left,"nc-meta");
  meta.append(position,summary);
  const toolbar=block(right,"row"),canvas=el("canvas"),slider=el("input"),readout=uiVerbatim(el("div",undefined,"nc-position"));
  canvas.setAttribute("aria-label","機械座標軌跡");
  slider.type="range";slider.min="0";slider.step="1";slider.setAttribute("aria-label","回讀軌跡位置");
  const legend=block(right,"nc-legend");
  legend.append(el("span","切削"),el("span","其他移動"),el("span","選取段"));
  right.append(canvas,slider,readout,legend);
  const controller=new AbortController();
  const issues=block(panel,"nc-issues");
  const compare=block(left,"nc-compare"),old=uiVerbatim(el("code")),change=el("span");
  const plot=ncReviewPlot(canvas,i=>choose(i,true));
  const editor=ncReviewText(left,goLine,edited);
  left.append(compare);
  let original=null,originalLines=[],lines=[],trace=[],byLine=new Map(),verified=null;
  let differences=[],version=0,deletedLine=null;
  function verdict(text,state=""){
    status.textContent=uiText(text);status.dataset.kind=state;
  }
  function clear(){
    verified=null;save.disabled=true;trace=[];byLine.clear();
    pass.replaceChildren(new Option(uiText("跳至工序"),""));
    slider.value=slider.max="0";slider.disabled=true;plot.set([]);
    readout.textContent="";issues.replaceChildren();
  }
  function display(line){
    deletedLine=null;
    position.textContent="L"+line+" / "+Math.max(line,lines.length-(lines.at(-1)===""));
    old.hidden=!original||originalLines[line-1]===lines[line-1];
    old.textContent=old.hidden?"":"− "+(originalLines[line-1]??"∅");
    old.title=old.textContent;
  }
  function choose(i,select,focus=true){
    const row=trace[i];
    if(!row)return;
    plot.focus(i);slider.value=i;
    readout.textContent=[row.op,row.tool,"L"+row.nc_line, "XYZAC  "+row.q.map(x=>x.toFixed(3)).join("  ")].join(" · ");
    if(select&&row.nc_line>0){editor.select(row.nc_line,focus);display(row.nc_line);}
  }
  function goLine(line){
    display(line);
    if(!trace.length)return;
    const i=byLine.get(line);
    if(i!==undefined)choose(i,false);
    else{plot.focus(-1);readout.textContent="L"+line+" · "+uiText("此行無運動");}
  }
  function edited(rows,line){
    version++;clear();lines=rows;
    differences=[];
    if(original)for(let i=0;i<Math.max(lines.length,originalLines.length);i++)
      if(lines[i]!==originalLines[i])differences.push(i+1);
    summary.textContent=original?uiText("逐行差異 {n}",{n:differences.length}):"";
    next.disabled=previous.disabled=!differences.length;
    change.textContent=original?uiText("對照產生的程式"):"";
    reset.disabled=!original;
    verify.disabled=!original || !editor.value.trim();
    external.disabled=!canReplayGcode(part)||!editor.value.trim();
    display(line);verdict("尚未驗證，匯出已停用。","pending");
  }
  function jump(forward){
    const row=deletedLine??editor.line;
    const line=forward?(differences.find(n=>n>row)??differences[0]):
      (differences.findLast(n=>n<row)??differences.at(-1));
    if(line>lines.length){
      editor.select(lines.length);goLine(lines.length);
      deletedLine=line;
      old.hidden=false;old.textContent="− L"+line+"  "+originalLines[line-1];old.title=old.textContent;
    }else{editor.select(line);goLine(line);}
  }
  const previous=projectButton(compare,"上一處差異",()=>jump(false)),next=projectButton(compare,"下一處差異",()=>jump(true));
  compare.append(change,old);
  slider.oninput=()=>choose(+slider.value,true,false);
  projectButton(toolbar,"等角視圖",()=>plot.reset(false));
  projectButton(toolbar,"俯視",()=>plot.reset(true));
  const pass=el("select");pass.setAttribute("aria-label","跳至工序");toolbar.prepend(pass);
  pass.onchange=()=>{if(pass.value!=="")choose(+pass.value,true,false);};
  function fillTrace(result,externalOnly){
    const rows=result.plan.trace;
    shopRequire(rows.length&&rows.length<=500000,"軌跡超過編輯器顯示上限或無運動，請用數位雙生檢視。");
    const ops=new Set();
    trace=rows;
    for(const [i,row] of trace.entries()){
      if(!row.nc_line)continue;
      if(!byLine.has(row.nc_line))byLine.set(row.nc_line,i);
      if(!ops.has(row.op)){
        ops.add(row.op);
        if(ops.size<=200)pass.add(new Option(row.op+"  ·  L"+row.nc_line,String(i)));
      }
    }
    slider.min="0";slider.max=String(trace.length-1);slider.disabled=false;
    plot.set(trace);choose(byLine.get(editor.line)??byLine.values().next().value??0,true);
    if(result.gcode)gcodeFindings(issues,result.gcode,trace,i=>choose(i,true));
    for(const hit of (result.simulation?.issues??[]).slice(0,30))
      projectButton(issues,inspectionLocation(hit,result.plan,part),()=>choose(hit.sample,true));
    if(externalOnly)verdict("獨立回放未比對工序，不能匯出。","pending");
  }
  async function replay(externalOnly) {
    c.active();clear();
    const raw=editor.value,revision=version;
    shopRequire(raw.trim().length>0,"請先輸入 NC 程式");
    verdict("正在回讀與檢查…");
    try{
      const input={project:part,nc:raw};
      if(!externalOnly)await nativeCall("verify",input,undefined,controller.signal);
      const result=await nativeCall(externalOnly?"replay-gcode":"replay-nc",input,undefined,controller.signal);
      c.active();
      shopRequire(revision===version&&editor.value===raw,"程式已修改，請重新回讀。");
      fillTrace(result,externalOnly);
      if(!externalOnly){
        shopRequire(original && !result.simulation.issues.length,"整件檢查有異常，請回到模擬檢視");
        verified=raw;save.disabled=false;
        verdict(uiText("與工序相符 · {lines} 行 · {n} 個軌跡位置",{lines:result.readback.lines,n:trace.length}),"ok");
      }
    }catch(e){
      verdict("回讀未通過，匯出已停用。","bad");throw e;
    }
  }
  const generate=action(commands,"產生並回讀 NC",async()=>{
    if(editor.value.trim()&&!confirm(uiText("以目前工件產生的程式覆蓋編輯內容？")))return;
    const {post}=await c.verified(part);
    c.active();original=post;originalLines=post.nc.replace(/\r\n?/g,"\n").split("\n");
    editor.set(post.nc,true);await replay(false);
  },true);
  generate.disabled=!part.operations.length||!canReplayNC(part);
  c.file(commands,"載入 NC",".nc,.ngc,.mpf,.spf,.tap,.txt,.gcode,.cnc,.eia,.min,.ptp",raw=>{
    if(editor.value.trim()&&!confirm(uiText("以載入的檔案覆蓋編輯內容？")))return;
    editor.set(raw,false);
  });
  const reset=action(commands,"還原產生的程式",()=>{
    if(confirm(uiText("還原產生的程式並放棄編輯內容？")))editor.set(original.nc,true);
  });
  const verify=action(commands,"比對工序與回讀",()=>replay(false));
  const external=action(commands,"獨立回放",()=>replay(true));
  const save=action(commands,"下載已回讀 NC",()=>{
    shopRequire(verified!==null&&verified===editor.value&&original,"程式已修改，請重新回讀。");
    downloadText(part.name+"."+original.extension,verified,"text/plain");
  });
  c.dialog.addEventListener("close",()=>{controller.abort();plot.dispose();editor.dispose();},{once:true});
  editor.set("",false);
  verdict("請先產生原始 NC 作為比對基準，或載入外部程式獨立回放。");
}
