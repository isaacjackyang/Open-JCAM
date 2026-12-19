// Mill-turn drawing and NC inspection. Angles are machine C commands, so a
// +C rotation places the feature at -C in the stationary workpiece XY frame.
function compoundHeader(inspector,part){
  const stock=part.machine.turn_blank;
  const header=el("div",undefined,"mt-summary");
  const heading=el("div",undefined,"mt-title");
  heading.append(el("h2","車銑複合工作區"),el("strong",part.machine.model.toUpperCase()));
  header.append(heading);
  if(stock){
    const free=stock.length_mm-(stock.grip_mm??0);
    const facts=el("div",undefined,"mt-facts");
    for(const [name,value] of [
      ["圓棒毛坯 · mm","Ø"+2*stock.radius_mm+" × "+stock.length_mm],
      ["伸出長度",+free.toFixed(4)+" mm"],
      ["預孔 Ø",2*stock.bore_mm+" mm"]
    ]){
      const cell=el("span");
      cell.append(el("small",name),el("strong",value));
      facts.append(cell);
    }
    header.append(facts);
  }
  const mode=el("div",undefined,"mt-mode");
  mode.append(uiVerbatim(el("span",part.setups[0].id+" · G"+part.setups[0].wcs)),
    el("span",part.dual_channels?"雙通道虛擬程式":posts[projectPost(part)]));
  header.append(mode);
  inspector.append(header);
}

// All inputs still work without pointing devices. The drawing is a layout
// aid, while the replay uses the actual cutter, blank and controller motion.
function compoundHoleLayout(host,stock,patterns,outer){
  const panel=el("section",undefined,"mt-pattern");
  const head=el("div",undefined,"mt-title"),canvas=el("canvas");
  const pick=el("select"),info=el("div",undefined,"mt-pattern-info"),body=el("div",undefined,"mt-plot");
  head.append(el("strong","C 軸孔位圖"));
  pick.setAttribute("aria-label","點選定位的孔組");
  if(patterns.length>1)head.append(pick);
  canvas.width=400;canvas.height=400;
  canvas.setAttribute("aria-label","從正 Z 方向看端面孔與徑向孔");
  body.append(canvas,info);
  panel.append(head,body,el("small","點選圖面設定首孔角度。孔位示意不含刀具干涉檢查。"));
  host.append(panel);
  const colors={live_axial:"#007b71",live_radial:"#a95012"};
  const label=key=>key==="live_axial"?"端面孔":"徑向孔";
  let enabled=[];
  function draw(){
    enabled=patterns.filter(row=>!row.enabled || row.enabled.checked);
    panel.hidden=!enabled.length;
    if(!enabled.length)return;
    const current=enabled.some(row=>row.key===pick.value)?pick.value:enabled[0].key;
    choices(pick,Object.fromEntries(enabled.map(row=>[row.key,label(row.key)])),current);
    pick.disabled=enabled.length<2;
    const ctx=canvas.getContext("2d"),r=stock.radius_mm,scale=70/r;
    ctx.setTransform(2,0,0,2,200,200);
    ctx.clearRect(-100,-100,200,200);
    function line(x0,y0,x1,y1,color,width=1){
      ctx.strokeStyle=color;ctx.lineWidth=width;
      ctx.beginPath();ctx.moveTo(x0,y0);ctx.lineTo(x1,y1);ctx.stroke();
    }
    function circle(x,y,radius,fill,stroke){
      ctx.beginPath();ctx.arc(x,y,radius,0,2*Math.PI);
      ctx.fillStyle=fill;ctx.fill();
      ctx.strokeStyle=stroke;ctx.lineWidth=1;ctx.stroke();
    }
    circle(0,0,70,"#e6edf1","#9aaeb8");
    const turned=outer();
    if(Number.isFinite(turned) && turned>0 && turned<r)
      circle(0,0,turned*scale,"#f7fafc","#7894a0");
    circle(0,0,stock.bore_mm*scale,"#fff","#9aaeb8");
    line(-76,0,76,0,"#abc0ca");line(0,-76,0,76,"#abc0ca");
    ctx.font="bold 10px system-ui";ctx.textAlign="center";ctx.textBaseline="middle";ctx.fillStyle="#44647b";
    // The opposing slide shares the C command but has its local zero on -X.
    const opposed=enabled.find(row=>row.key===current)?.opposed;
    for(const [angle,x,y] of [[0,88,0],[90,0,87],[180,-86,0],[270,0,-87]])
      ctx.fillText((opposed?(angle+180)%360:angle)+"°",x,y);
    info.replaceChildren();
    for(const row of enabled){
      const {key,count,phase,bolt}=row,n=count.valueAsNumber,c=phase.valueAsNumber;
      if(!Number.isInteger(n) || n<1 || n>CAM_METHODS.fields.count.maximum || !phase.checkValidity())continue;
      const axial=key==="live_axial",color=colors[key],radius=axial?bolt.valueAsNumber*scale/(row.diameter?2:1):70;
      if(!Number.isFinite(radius) || radius<0)continue;
      const item=el("div");
      item.style.color=color;
      item.append(el("strong",label(key)),el("span","C "+c+"°  × "+n),
        el("small",uiText("間隔 {angle}°",{angle:+(360/n).toFixed(3)})));
      info.append(item);
      const size=Math.max(2,Math.min(18,row.toolDiameter()*scale/2));
      for(let i=0;i<n;i++){
        const a=(c+360*i/n-(row.opposed?180:0))*Math.PI/180,x=Math.cos(a),y=Math.sin(a);
        if(i===0){
          ctx.setLineDash([3,3]);line(0,0,radius*x,radius*y,color);ctx.setLineDash([]);
        }
        if(axial)circle(radius*x,radius*y,size,i?"#fff":color,color);
        else line(60*x,60*y,75*x,75*y,color,i===0?5:2.5);
      }
    }
  }
  canvas.onclick=event=>{
    const row=enabled.find(entry=>entry.key===pick.value);
    if(!row)return;
    const box=canvas.getBoundingClientRect();
    const x=event.clientX-box.left-box.width/2,y=event.clientY-box.top-box.height/2;
    if(Math.hypot(x,y)<4)return;
    const side=row.opposed?-1:1;
    row.phase.value=+(Math.atan2(side*y,side*x)*180/Math.PI).toFixed(1);
    row.phase.dispatchEvent(new Event("input",{bubbles:true}));
  };
  draw();
  return draw;
}

function compoundEditorLayout(host,part,item,controls){
  const key=item.job.method,stock=part.machine.turn_blank;
  if(!stock || !["live_axial","live_radial"].includes(key))return;
  const peer=part.dual_channels?.find(p=>p.second===item.id);
  if(peer?.mode==="turn_mill"){
    host.append(el("p","車銑同切時工件連續旋轉，第二通道不保留分度孔位。","editor-hint"));
    return;
  }
  if(peer)host.append(el("p","CH2 使用對向刀座。孔位圖以左側為 C0，與 CH1 相差 180°。","editor-hint"));
  const pattern={key,opposed:!!peer,count:controls.get("count"),phase:controls.get("start_c_deg"),bolt:controls.get("bolt"),
    toolDiameter:()=>Number(item.toolChoice.mode==="auto"?part.tools.find(t=>t.id===item.toolChoice.id)?.diameter_mm:item.toolChoice.dia)||0};
  return compoundHoleLayout(host,stock,[pattern],()=>stock.radius_mm);
}

// The program viewer is tied to a single project revision. Line numbers come
// from the controller readback, including both operation IDs for dual rows.
async function compoundProgram(host,part){
  if(hasPendingToolpaths(part))throw Error(uiText("請先套用或取消未完成的刀路修改。"));
  const ticket=partTicket;
  const dialog=el("dialog",undefined,"mt-program"),title=el("div",undefined,"mt-title");
  const rules=el("p",part.dual_channels?"雙通道僅供虛擬模擬與回讀，無法直接上機。":
    "僅供虛擬驗證。JCAM_WAIT 代表待整合的 PLC 訊號，請勿直接上機。","editor-hint");
  const status=el("p"),body=el("div",undefined,"mt-program-body"),list=el("div",undefined,"mt-op-list");
  const editor=el("textarea"),actions=el("div",undefined,"row");
  dialog.setAttribute("aria-label","檢視車銑程式");
  title.append(el("h2",part.dual_channels?"雙通道虛擬程式":"車銑 NC 與工序交接"),
    uiVerbatim(el("span",part.machine.model.toUpperCase()+" · "+(part.dual_channels?"dual.jsonl":projectPost(part)))));
  projectButton(title,"關閉",()=>dialog.close());
  status.setAttribute("role","status");
  status.textContent="計算並驗證";
  editor.setAttribute("aria-label","車銑程式文字");
  editor.wrap="off";editor.spellcheck=false;editor.disabled=true;
  const code=el("div",undefined,"mt-code"),gutter=el("div",undefined,"mt-lines");
  gutter.setAttribute("aria-hidden","true");
  code.append(gutter,editor);
  body.append(list,code);
  // Render only the visible line numbers, even on a long continuous C path.
  let lineCount=0;
  function showLines(){
    const height=parseFloat(getComputedStyle(editor).lineHeight);
    const start=Math.floor(editor.scrollTop/height);
    const end=Math.min(lineCount,start+Math.ceil(editor.clientHeight/height)+1);
    let numbers="";
    for(let i=start;i<end;i++)numbers+=(i+1)+"\n";
    gutter.textContent=numbers;
    gutter.style.transform="translateY(-"+(editor.scrollTop%height)+"px)";
  }
  editor.onscroll=showLines;
  const resize=new ResizeObserver(showLines);
  resize.observe(editor);
  dialog.append(title,rules,status,body,actions);host.append(dialog);
  const current=()=>dialog.open && partDraft===part && partTicket===ticket && !hasPendingToolpaths(part);
  const controller=new AbortController();
  let original,checked,version=0;
  const reset=projectButton(actions,"還原產生的程式",()=>{
    if(!original || !current())return;
    version++;
    editor.value=original.nc;
    verified(original.readback);
  });
  const check=projectButton(actions,"回讀車銑程式",async()=>{
    const text=editor.value,rev=++version;
    clear();
    check.disabled=true;status.textContent="回讀驗證 NC";
    try{
      const read=await nativeCall("verify",{project:part,nc:text},undefined,controller.signal);
      if(current() && rev===version && editor.value===text)verified(read);
    }catch(error){
      if(current() && rev===version)fail(error);
    }finally{if(rev===version)check.disabled=false;}
  });
  const save=projectButton(actions,"下載已回讀程式",()=>{
    if(checked===editor.value && current())downloadText(part.name+"."+original.extension,checked,"text/plain");
  });
  save.className="primary";
  reset.disabled=check.disabled=save.disabled=true;
  function clear(){
    checked=null;save.disabled=true;list.replaceChildren();status.className="";
  }
  function fail(error){
    clear();status.className="error";status.textContent=error.message;
  }
  editor.oninput=()=>{
    version++;clear();check.disabled=false;
    lineCount=1;
    const value=editor.value;
    for(let i=0;i<value.length;i++)if(value[i]==="\n")lineCount++;
    showLines();
    status.textContent="程式已修改，請重新回讀。";
  };
  function verified(read){
    checked=editor.value;
    status.className="";
    status.textContent=uiText("已回讀 {n} 行。選擇工序可定位程式段。",{n:read.lines});
    save.disabled=check.disabled=false;
    const byOp=new Map();
    for(const row of read.source_map??[]){
      for(const id of [row.op,row.peer_op]){
        if(!id)continue;
        const range=byOp.get(id);
        if(range)range[1]=row.last_line;
        else byOp.set(id,[row.first_line,row.last_line]);
      }
    }
    const offsets=[0];
    for(let i=0;i<checked.length;i++)if(checked[i]==="\n")offsets.push(i+1);
    lineCount=offsets.length-(checked.endsWith("\n")?1:0);
    showLines();
    list.replaceChildren();
    for(const op of part.operations){
      const range=byOp.get(op.id);
      if(!range)continue;
      const [first,last]=range;
      const row=projectButton(list,"",()=>{
        for(const button of list.children)button.setAttribute("aria-pressed",String(row===button));
        editor.focus();
        editor.setSelectionRange(offsets[first-1],offsets[last]??editor.value.length);
        editor.scrollTop=Math.max(0,(first-3)*parseFloat(getComputedStyle(editor).lineHeight));
        editor.scrollLeft=0;
      });
      const pair=part.dual_channels?.find(p=>p.first===op.id || p.second===op.id);
      const channel=pair?(pair.first===op.id?"CH1 · ":"CH2 · "):"";
      row.append(uiVerbatim(el("strong",channel+op.id+" · "+op.tool)),
        el("span",treeMethodSpec(op.job.method).label),el("small","L"+first+" – L"+last));
    }
  }
  dialog.onclose=()=>{resize.disconnect();controller.abort();dialog.remove();};
  dialog.showModal();
  try{
    original=await nativeCall("post",part,undefined,controller.signal);
    if(!current())return;
    editor.value=original.nc;editor.disabled=reset.disabled=false;
    verified(original.readback);
  }catch(error){if(current())fail(error);}
}
