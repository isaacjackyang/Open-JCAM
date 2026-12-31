// A fixture proposal cannot mark any release check or modify NC. Changing
// a catalog vise re-enters the existing planning and invalidation path.
function factorySetupOptions(state){
  const {blank:b,scan,guard,vise,cad}=state,options=[];
  const dims=[b.width,b.height,b.thickness];
  if(!dims.every(n=>Number.isFinite(n)&&n>0))throw Error("請核對毛坯類型與成品外框。");
  const setup=scan.setups.find(s=>s.id==="A");
  const features=scan.setups.flatMap(s=>s.pockets??[]);
  const point=setup?.model_origin_mm??[cad.bounds_mm[0][0],cad.bounds_mm[0][1],cad.bounds_mm[1][2]];
  const datum=scan.setups.map(s=>({id:s.id,origin:s.model_origin_mm,axes:s.model_axes}));
  const width=b.width,height=b.height;
  const margin=Math.max(1,guard.warning_mm||0);
  // Project openings from both sides. For the B side mirror around X.
  const keepOut=scan.setups.flatMap(s=>{
    const y=v=>s.id==="B"?height-v:v;
    const openings=(s.pockets??[]).map(p=>p.boundary.map(q=>[q[0],y(q[1])]));
    return [...openings,...(s.holes??[]).map(h=>{
      const r=Math.max(h.bore||0,h.dia||0)/2;
      return [[h.x-r,y(h.y)-r],[h.x+r,y(h.y)+r]];
    })];
  }).filter(p=>p.length).map(p=>{
    const range=i=>p.reduce(([a,b],q)=>[Math.min(a,q[i]),Math.max(b,q[i])],[Infinity,-Infinity]);
    return [range(0),range(1)];
  });
  // Candidate clamp toe footprints only, not a certified safe envelope.
  const toes=[];
  for(const edge of [0,1]){
    const span=edge?height:width,reach=edge?width:height;
    const w=Math.min(16,span/6),d=Math.min(6,reach/8);
    for(const f of [.2,.5,.8]){
      const start=f*span-w/2;
      const boxes=[0,reach-d].map(v=>edge?[v,start,d,w]:[start,v,w,d]);
      if(boxes.every(([x,y,l,t])=>keepOut.every(([[a,c],[u,v]])=>
        x+l+margin<a||x-margin>c||y+t+margin<u||y-margin>v)))toes.push({edge,boxes});
    }
  }
  const result={width,height,point,datum,options,keepOut,toes,features};
  if(b.kind!=="box")return result;
  for(const rotated of [false,true]){
    const blank=rotated?{...b,width:height,height:width}:b;
    const trial=rotated?{setups:scan.setups.map(s=>({...s,holes:s.holes.map(h=>({...h,x:h.y,y:width-h.x}))}))}:scan;
    for(const preset of [null,...CAM_VISES]){
      const v={...vise},g={...guard};
      if(preset)factorySelectVise(v,g,preset);
      const holding=factoryHolding(blank,trial,v,!preset&&!rotated?state.selectedPair:"",g);
      const support=holding.support;
      const blocked=keepOut.some(bounds=>{
        const [a,z]=bounds[rotated?0:1];
        return a<margin||z>blank.height-margin;
      });
      const issue=holding.issue||(blocked?"夾持邊有開口，需核對接觸面。":"");
      options.push({preset,rotated,issue,support,opening:v.opening,jawWidth:v.jawWidth,
        span:blank.height+2*b.allowance,applied:!preset&&!rotated});
    }
  }
  options.sort((a,b)=>Number(!!a.issue)-Number(!!b.issue)||Number(!a.support?.stock)-Number(!b.support?.stock)||
    Number(a.rotated)-Number(b.rotated)||Number(!!a.preset)-Number(!!b.preset)||a.opening-b.opening);
  return result;
}

function factoryFixturePanel(host,state,apply){
  const plan=factorySetupOptions(state),{width:w,height:h,options,datum,toes,keepOut}=plan,b=state.blank;
  const add=factoryScheduleNode,fmt=v=>Number.isFinite(v)?+v.toFixed(3):"—";
  const size=arr=>arr.map(fmt).join(" × ");
  const grid=add(host,"div",undefined,"feng-grid");
  const left=add(grid,"section"),right=add(grid,"section");
  add(left,"h3","定位與夾持");
  const drawing=add(left,"div",undefined,"feng-map");
  const explain=add(left,"p");
  function draw(row){
    drawing.replaceChildren();
    const m=Math.max(w,h)*.17,unit=m/7;
    function shape(type,attrs,parent=drawing){
      const n=document.createElementNS("http://www.w3.org/2000/svg",type);
      for(const [k,v] of Object.entries(attrs))n.setAttribute(k,String(v));
      parent.append(n);return n;
    }
    const svg=shape("svg",{viewBox:[-m,-m,w+2*m,h+2*m].join(" "),role:"img"});
    const rect=(x,y,width,height,fill,opacity=1)=>shape("rect",{x,y,width,height,fill,opacity,rx:unit/4},svg);
    if(b.kind==="round")shape("circle",{cx:w/2,cy:h/2,r:Math.hypot(w,h)/2,fill:"#d1e5f2"},svg);
    rect(0,0,w,h,"#a9cbd9");
    for(const [[x,X],[y,Y]] of keepOut)rect(x,h-Y,X-x,Y-y,"#fff",.92);
    if(row){
      const rotated=row.rotated,s=row.support;
      const span=rotated?h:w;
      for(const flip of [false,true]){
        const length=Math.min(row.jawWidth,span),t=rotated?w:h;
        const bar=(l,offset,depth,fill)=>{
          const v=flip?t-offset-depth:offset,u=(span-l)/2;
          if(rotated)rect(v,u,depth,l,fill,.85);else rect(u,v,l,depth,fill,.85);
        };
        bar(length,-3*unit,3*unit,flip?"#37566e":"#17665b");
        if(s)bar(s.length,0,s.width,"#da9426");
      }
    }else for(const group of toes)for(const [x,y,l,t] of group.boxes)rect(x,h-y-t,l,t,"#da9426");
    shape("circle",{cx:0,cy:h,r:unit*1.4,fill:"#c14337"},svg);
    const text=shape("text",{x:w/2,y:h+5.9*unit,"text-anchor":"middle","font-size":unit*2.4,fill:"#1d4352"},svg);
    text.textContent="A   ·   "+size([w,h])+" mm";
    explain.textContent=row?uiText("紅點為 A 面基準，深色為鉗口，橙色為墊塊。白區為開口投影。"):
      uiText("橙色為壓板可再檢查的位置。白區為開口投影。");
  }
  draw(options[0]);
  add(left,"h3","基準與翻面");
  for(const d of datum){
    const p=add(left,"p");
    uiVerbatim(p).textContent=d.id+"   ·   XYZ ("+(d.origin??[]).map(fmt).join(", ")+") mm   ·   Z ["+(d.axes?.[2]??[]).map(fmt).join(", ")+"]";
  }
  add(left,"p",b.kind==="box"?"先以原料定位，修出外周承靠邊。翻面重新找正已加工面與止擋，量測原點後再核對 B 面方向。":
    "先檢查局部餘量與支撐，再量測三個基準。圓料須防轉，異形料須核對接觸點。");
  add(right,"h3","虎鉗與等高墊塊試配");
  add(right,"p","點選列可對照夾持方向。旋轉方案需重建裝夾與程式。型錄不代表庫存。");
  const table=add(right,"table");table.dataset.fixture="options";
  const tr=add(add(table,"thead"),"tr");
  for(const title of ["虎鉗","夾持軸","開口需求／上限","墊塊尺寸 mm","夾高 mm","條件"])add(tr,"th",title);
  const body=add(table,"tbody");
  for(const row of options){
    const {preset,rotated,support:s,issue}=row;
    const line=add(body,"tr");
    const choose=add(add(line,"td"),"button",preset?.model||"目前設定");
    choose.type="button";
    line.onclick=()=>{for(const l of body.rows)l.classList.toggle("chosen",l===line);draw(row);};
    if(row===options[0])line.classList.add("chosen");
    add(line,"td",rotated?"X":"Y");
    add(line,"td",fmt(row.span)+" / "+fmt(row.opening));
    add(line,"td",s?size([s.length,s.width,s.height]):"—");
    add(line,"td",fmt(s?.grip));
    const end=add(line,"td",issue||(s?.stock?"現有墊塊":"理論尺寸"),issue?"warn":"");
    if(preset&&s&&!issue&&!rotated&&apply&&!state.library?.pending){
      const button=add(end,"button","套用並重算");
      button.type="button";
      button.onclick=e=>{e.stopPropagation();apply(preset);};
    }
  }
  if(!options.length)add(right,"p","此毛坯不套用方料虎鉗算法。請使用專用定位治具。","warn");
  add(right,"h3","軟爪與壓板備案");
  const s=options.find(x=>x.support&&!x.issue)?.support;
  add(right,"p",b.kind==="round"?"軟爪需依實測外徑加工圓弧，另設軸向止擋與防轉。":
    "依已加工外形修配軟爪，避開開口並保留止擋。逐一核對爪高、包覆深度與讓刀空間。");
  if(s)uiVerbatim(add(right,"p")).textContent=uiText("翻面承靠外框")+"   "+size([w,h])+" mm   ·   "+uiText("夾高 mm")+"   "+fmt(s.grip);
  const show=add(right,"button","查看壓板候選位置");show.type="button";show.onclick=()=>draw(null);
  for(const edge of [0,1]){
    const groups=toes.filter(t=>t.edge===edge);
    const x=groups.map(t=>{const [x,y,w,h]=t.boxes[0];return fmt(edge?y+h/2:x+w/2);});
    uiVerbatim(add(right,"p")).textContent=(edge?"Y":"X")+"   ·   "+(x.length?x.join(" / ")+" mm":"—");
  }
  add(right,"p","僅排除已辨識開口的投影。尚未核定夾持力、變形、壓板高度及刀具掃掠，粗修外周前須重新核對。","warn");
}

function factoryEngineeringDialog(state,onApply){
  const add=factoryScheduleNode,d=el("dialog",undefined,"feng-dialog");
  const header=add(d,"header");
  add(header,"strong",state.demo?"工程範例":"加工工程");
  uiVerbatim(add(header,"span",state.meta?.drawing||state.cad?.source||""));
  const nav=add(header,"nav"),close=add(header,"button","關閉");
  add(d,"div","工程預覽 · 未驗證的刀路不得上機","feng-note");
  const body=add(d,"div",undefined,"feng-body");
  const apply=onApply?p=>{onApply(p);d.close();}:null;
  const panels={machining:factoryMachiningPanel,fixture:factoryFixturePanel,twin:factoryTwinPanel,drawing:factoryDrawingPanel};
  async function open(key){
    for(const b of nav.children)b.setAttribute("aria-pressed",String(b.dataset.engineering===key));
    body.replaceChildren();body.scrollTop=0;
    const host=add(body,"div");
    try{await panels[key](host,state,apply);}
    catch(e){add(host,"p",e.message,"warn");}
  }
  for(const [key,name] of Object.entries({machining:"特徵與刀路",fixture:"裝夾試配",twin:"防撞模擬",drawing:"圖面核對"})){
    const b=add(nav,"button",name);b.type="button";b.dataset.engineering=key;b.onclick=()=>open(key);
  }
  close.onclick=()=>d.close();
  document.body.append(d);d.showModal();open("machining");
  return new Promise(resolve=>{d.onclose=()=>{d.remove();resolve();};});
}
