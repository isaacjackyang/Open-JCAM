// P7-5. Preliminary fixture geometry in mm. The solid describes a jaw blank,
// not a toolpath, a measured fixture or a source for machine release.
function factoryProveFixtureCost(input){
  const {qty,rate,reuseCost,jigCost,reuseMin,jigMin}=input;
  if(!Number.isSafeInteger(qty)||qty<1||qty>1e7||![rate,reuseCost,jigCost,reuseMin,jigMin]
      .every(x=>Number.isFinite(x)&&x>=0&&x<=1e9))return null;
  const saving=(reuseMin-jigMin)*rate/60,delta=jigCost-reuseCost;
  const reuse=reuseCost+qty*reuseMin*rate/60,jig=jigCost+qty*jigMin*rate/60;
  // Find the smallest whole quantity whose total is no higher; also
  // distinguish cases where paying more per cycle erodes an initial saving.
  const from=saving>0?Math.max(1,Math.ceil(delta/saving)):saving>=delta?1:null;
  const until=saving<0&&from?Math.floor(delta/saving):null;
  return {reuse,jig,saving,delta:reuse-jig,from:Number.isSafeInteger(from)?from:null,
    until:Number.isSafeInteger(until)?until:null};
}

function factoryProveFixture(state,edit={}){
  const layout=factorySetupOptions(state),{width:w,height:h,options,keepOut,toes}=layout;
  const {blank:b,vise:v,guard,order}=state;
  const demo=!!state.demo,current=options.find(o=>o.applied),pair=current?.support;
  const issues=[],positive=n=>Number.isFinite(n)&&n>=.01&&n<=10000;
  const round=b.kind==="round",box=b.kind==="box",supported=box||round;
  // Default shelf and engagement are editable drawing proportions only.
  const defaults={width:Math.min(v.jawWidth,w),depth:guard.jaw_depth_mm,height:v.jawHeight,
    grip:pair?.grip??Math.min(3,b.thickness*.2),land:guard.jaw_depth_mm*.3,
    qty:order?.qty,rate:order?.rate,reuseCost:demo?300:null,jigCost:demo?2100:null,
    reuseMin:demo?4:null,jigMin:demo?1:null};
  if(round&&positive(b.diameter)&&positive(defaults.land)){
    const inset=Math.min(b.diameter/4,.65*defaults.land);
    defaults.width=Math.floor(Math.min(v.jawWidth,2*Math.sqrt(inset*(b.diameter-inset)))*100)/100;
  }
  const input={...defaults,...edit};
  const {depth,height,grip,land}=input;
  const roundOK=positive(b.diameter)&&positive(b.allowance)&&b.diameter>=Math.hypot(w,h)+2*b.allowance;
  const stock=round?[b.diameter,b.diameter,b.thickness+2*b.allowance]:
    box?[w+2*b.allowance,h+2*b.allowance,b.thickness+2*b.allowance]:null;
  if(!supported)issues.push("異形素材先量測支撐點與局部餘量，本頁不推算軟爪外形。");
  if(round)issues.push("圓料只試畫外徑圓弧。必須核對防轉、軸向止擋及實測外徑。");
  if(v.assumed)issues.push("虎鉗為假設尺寸，尚未核對現場實物。");
  if(box&&current?.issue)issues.push(current.issue);
  if(box&&!pair?.stock)issues.push("墊塊尚未與可用庫存相符。");
  if(supported&&(!positive(v.opening)||!positive(stock[1])||v.opening<stock[1]))
    issues.push("原料需求開口超出目前虎鉗或資料不足。");
  if(state.scan.unresolved?.length)issues.push("仍有未辨識特徵，接觸範圍可能改變。");
  const r=round?b.diameter/2:null;
  const clearance=positive(guard.warning_mm)?guard.warning_mm:0;
  const safeShape=[input.width,depth,height,grip,land].every(positive)&&
    positive(v.jawWidth)&&input.width<=v.jawWidth&&depth-land>=.01&&height-grip>=.01&&
    grip<b.thickness&&(!box||2*land<h)&&positive(b.allowance)&&(round?roundOK&&input.width<b.diameter&&
    land-(r-Math.sqrt(r*r-(input.width/2)**2))>=.01:input.width<=w);
  if(supported&&!safeShape)issues.push("確認爪長、深度、承靠台階、夾高及圓弧，凹槽不可貫穿爪體。");
  const jaw=supported&&safeShape?{width:input.width,depth,height,grip,land,radius:r}:null;
  if(!clearance)issues.push("缺少有效的近接警示距離。");
  const margin=clearance+Math.max(0,...(state.source?.tools??[]).map(t=>positive(t.diameter_mm)?t.diameter_mm/2:0));
  const rails=[],candidates=[];
  let web=b.thickness;
  for(const feature of layout.features){
    if(positive(feature.depth))web=Math.min(web,b.thickness-feature.depth);
  }
  if(box&&jaw){
    const start=(w-jaw.width)/2,end=w-start;
    for(const rear of [false,true]){
      let intervals=[[start,end]];
      for(const [[x,X],[y,Y]] of keepOut){
        if((rear?h-Y:y)>land+margin)continue;
        const a=x-margin,z=X+margin;
        intervals=intervals.flatMap(([u,v])=>[[u,Math.min(v,a)],[Math.max(u,z),v]]).filter(([u,v])=>u<v);
      }
      const length=intervals.reduce((n,[a,z])=>n+z-a,0);
      rails.push({rear,intervals,length,area:length*grip,ratio:length/jaw.width});
    }
    if(rails.some(c=>c.ratio<1-1e-6))issues.push("夾持帶受開口或避讓範圍切斷，須核對實際承靠面。");
    if(rails.some(c=>!c.length))issues.push("至少一側已沒有連續可用的接觸區。");
    if(jaw.width<w||web<b.thickness||Math.abs(rails[0].length-rails[1].length)>1e-6)
      issues.push("有懸伸、薄底或兩側接觸不均，請核對鬆夾前後的變形。");
    if(2*land>=h)issues.push("兩側承靠台階會相碰。");
    if(grip*2+2*clearance>=b.thickness)issues.push("上下兩面夾持與讓刀範圍可能重疊。");
    for(const t of toes)if(t.boxes.every(([x,y,l,d])=>keepOut.every(([[a,z],[u,v]])=>
        x+l+margin<a||x-margin>z||y+d+margin<u||y-margin>v)))candidates.push(t);
    if(!candidates.length)issues.push("未找到可避開已知開口的對稱壓板區。");
  }
  return {issues,layout,input,jaw,stock,rails,candidates,web,margin,pair,cost:factoryProveFixtureCost(input),verified:false,virtual_only:true};
}

// The YZ profile is a CCW L. Extrude it along X and join identical section
// vertices to produce a closed solid, with 48 facets across a circular seat.
function factoryProveJawTriangles(jaw){
  const {width:w,depth:d,height:h,grip:g,land:l,radius:r}=jaw;
  const count=r?48:1,mesh=[];
  function ring(x){
    const y=r?l-r+Math.sqrt(r*r-x*x):l;
    return [[x,0,0],[x,d,0],[x,d,h],[x,y,h],[x,y,h-g],[x,0,h-g]];
  }
  const section=i=>ring(w*(i/count-.5));
  const end=section(count);
  let a=section(0);
  for(const [i,j,k] of [[0,1,4],[0,4,5],[1,2,4],[2,3,4]]){
    mesh.push([a[k],a[j],a[i]],[end[i],end[j],end[k]]);
  }
  for(let n=1;n<=count;n++){
    const b=section(n);
    for(let i=0;i<6;i++){
      const j=(i+1)%6;
      mesh.push([a[i],a[j],b[j]],[a[i],b[j],b[i]]);
    }
    a=b;
  }
  return mesh;
}

function factoryProveJawSTL(jaw){
  const out=["solid Open_JCAM_review_only_mm"],sub=(a,b)=>a.map((v,i)=>v-b[i]);
  for(const tri of factoryProveJawTriangles(jaw)){
    const [x,y,z]=sub(tri[1],tri[0]),[a,b,c]=sub(tri[2],tri[0]);
    const n=[y*c-z*b,z*a-x*c,x*b-y*a],length=Math.hypot(...n);
    out.push("facet normal "+n.map(t=>t/length).join(" ")," outer loop");
    for(const p of tri)out.push("  vertex "+p.join(" "));
    out.push(" endloop","endfacet");
  }
  return out.concat("endsolid Open_JCAM_review_only_mm","").join("\n");
}

// All dimensions are real mm. The SVG uses separate fit scales for the
// plan and section, with explicit dimensions on each view.
function factoryProveFixtureDrawing(host,result){
  const {jaw,layout,rails,candidates}=result;
  const svg=(p,tag,attrs,text)=>{
    const node=document.createElementNS("http://www.w3.org/2000/svg",tag);
    for(const [k,v] of Object.entries(attrs))node.setAttribute(k,v);
    if(text!=null)node.textContent=text;
    p.append(node);return node;
  };
  const view=svg(host,"svg",{xmlns:"http://www.w3.org/2000/svg",viewBox:"0 0 720 332",role:"img","data-prove-fixture":"diagram",
    "font-family":"system-ui, sans-serif","font-size":13});
  const rect=(x,y,width,height,fill)=>svg(view,"rect",{x,y,width,height,fill});
  const text=(x,y,value,fill="#164258")=>svg(view,"text",{x,y,fill},value);
  const points=(vertices,fill)=>svg(view,"polygon",{points:vertices.map(v=>v.join(",")).join(" "),fill,stroke:"#24586a"});
  const fmt=n=>Number.isFinite(n)?+n.toFixed(3):"—";
  rect(0,0,720,332,"#eef5f7");
  text(20,25,uiText("承靠面投影")+"   /   mm");
  text(460,25,uiText("單爪中央截面")+"   /   mm");
  rect(437,20,1,276,"#c8dae2");
  if(!jaw){
    text(20,162,uiText("請先核對軟爪幾何。"),"#a23a12");return view;
  }
  const {width:l,height:v,depth:d,grip:g,land:t,radius:r}=jaw;
  const {width:w,height:h}=layout;
  if(r){
    const scale=Math.min(350/l,185/d);
    const arc=Array.from({length:49},(_,i)=>{
      const x=(i/48-.5)*l;
      return [220+x*scale,208-(t-r+Math.sqrt(r*r-x*x))*scale];
    });
    points([[220-l*scale/2,208-d*scale],[220+l*scale/2,208-d*scale],...arc.reverse()],"#75b7c6");
    text(20,258,"Ø "+fmt(2*r)+"   ·   L "+fmt(l)+"   ·   R "+fmt(r));
  }else{
    const scale=Math.min(363/w,174/h),x=218-scale*w/2,y=145-scale*h/2;
    rect(x,y,w*scale,h*scale,"#91bdca");
    for(const [[a,z],[u,k]] of layout.keepOut)rect(x+a*scale,y+(h-k)*scale,(z-a)*scale,(k-u)*scale,"#fff");
    for(const c of candidates)for(const [u,k,a,z] of c.boxes)rect(x+u*scale,y+(h-k-z)*scale,a*scale,z*scale,"#eab04b");
    for(const side of rails){
      const y0=side.rear?y-10:y+h*scale+2;
      rect(x+(w-l)*scale/2,y0,l*scale,8,"#cf5849");
      for(const [a,z] of side.intervals)rect(x+a*scale,y0,(z-a)*scale,8,"#12867c");
    }
    text(20,270,"X "+fmt(w)+"   ·   Y "+fmt(h)+"   ·   L "+fmt(l));
    text(20,293,uiText("綠色為候選接觸帶，紅色為排除區，橙色為壓板。"));
  }
  const scale=Math.min(176/d,180/v);
  points([[490,232],[490+d*scale,232],[490+d*scale,232-v*scale],
    [490+t*scale,232-v*scale],[490+t*scale,232-(v-g)*scale],[490,232-(v-g)*scale]],"#7eabbc");
  text(460,260,"D "+fmt(d)+"   ·   H "+fmt(v));
  text(460,282,uiText("承靠深度")+" "+fmt(t)+"   ·   "+uiText("夾高")+" "+fmt(g));
  text(20,319,uiText("僅供試配，未含鎖孔、公差、讓刀與夾持力驗證。"),"#8f401e");
  return view;
}

const factoryProveFixtureDrafts=new WeakMap();
function factoryProveFixturePanel(host,state,ctx={}){
  const add=factoryScheduleNode,base=add(host,"div",undefined,"fpf");
  const edit=factoryProveFixtureDrafts.get(state)??{};
  factoryProveFixtureDrafts.set(state,edit);
  let result=factoryProveFixture(state,edit);
  const size=v=>Number.isFinite(v)?v.toLocaleString("en-US",{maximumFractionDigits:3}):"—";
  const fields=[],buttons=[];
  const button=(parent,id,title,fn)=>{
    const b=add(parent,"button",title);
    b.type="button";b.dataset.proveFixture=id;b.onclick=fn;return b;
  };
  const control=(p,k,title)=>{
    const label=add(p,"label");add(label,"span",title);
    const field=add(label,"input");field.type="number";field.step="any";field.min=0;
    field.dataset.fixtureParam=k;field.value=result.input[k]??"";
    field.oninput=()=>{edit[k]=field.value===""?null:field.valueAsNumber;draw();};
    fields.push([field,k]);
  };
  const banner=add(base,"div",undefined,"fpf-top");
  add(banner,"strong","軟爪與治具試配");
  add(banner,"span","參考模型不會套用至機台。");
  button(banner,"reset","還原試算",()=>{
    for(const k of Object.keys(edit))delete edit[k];
    draw();
    for(const [f,k] of fields)f.value=result.input[k]??"";
  });
  const grid=add(base,"div",undefined,"fpf-grid");
  const left=add(grid,"section"),right=add(grid,"section");
  const form=add(left,"div",undefined,"fpf-fields");
  for(const [k,title] of [["width","爪長 L mm"],["depth","爪深 D mm"],["height","爪高 H mm"],["land","承靠深度 mm"],["grip","夾高 mm"]])
    control(form,k,title);
  const figure=add(left,"div"),files=add(left,"div",undefined,"fpf-top");
  let drawing;
  buttons.push(button(files,"svg","下載尺寸圖 SVG",()=>downloadText("jaw-review-mm.svg",new XMLSerializer().serializeToString(drawing),"image/svg+xml")));
  buttons.push(button(files,"stl","下載單爪 STL",()=>downloadText("jaw-review-mm.stl",factoryProveJawSTL(result.jaw),"model/stl")));
  add(left,"p","STL 以 mm 建模，單爪後方為 +Y。成對裝夾須另核對鏡向、安裝孔及止擋。");
  const report=add(right,"div");report.dataset.proveFixture="report";
  const risks=add(right,"ul",undefined,"fpf-warn");risks.dataset.proveFixture="risks";
  const cost=add(base,"section");
  add(cost,"h3","沿用治具或製作專用治具");
  add(cost,"p",state.demo?"範例費用與裝卸時間可修改，試算不會更新報價。":"填入兩案本批增額及每件裝卸分鐘。未提供的費用不推定為零。");
  const params=add(cost,"div",undefined,"fpf-fields");
  for(const [k,title] of [["qty","投料數"],["rate","每小時成本"],["reuseCost","沿用固定費"],["reuseMin","沿用 分／件"],["jigCost","專用固定費"],["jigMin","專用 分／件"]])
    control(params,k,title);
  const values=add(cost,"div",undefined,"fpf-values");values.dataset.proveFixture="break-even";
  const details=add(base,"details");
  add(details,"summary","核對墊塊、夾持方向與替代虎鉗");
  let expanded=false;
  details.ontoggle=()=>{
    if(!details.open||expanded)return;
    expanded=true;
    factoryFixturePanel(add(details,"div"),state,ctx?.apply);
  };
  function draw(){
    result=factoryProveFixture(state,edit);
    figure.replaceChildren();drawing=factoryProveFixtureDrawing(figure,result);
    for(const b of buttons)b.disabled=!result.jaw;
    const {rails,margin,web,pair,stock,cost,jaw,candidates}=result;
    report.replaceChildren();risks.replaceChildren();values.replaceChildren();
    const line=(p,label,value)=>{
      const row=add(p,"div",undefined,"fpf-value");
      add(row,"span",label);add(row,"strong",value);
    };
    add(report,"h3","支撐與變形覆核");
    line(report,"原料外框 mm",stock?stock.map(size).join(" × "):"—");
    line(report,"兩支等高墊塊 mm",pair?[pair.length,pair.width,pair.height].map(size).join(" × "):"—");
    if(rails.length){
      line(report,"前／後接觸投影 mm²",rails.map(r=>size(r.area)).join(" / "));
      line(report,"單側懸伸 mm",size((result.layout.width-jaw.width)/2));
      line(report,"開口排除距離 mm",size(margin));
      line(report,"對稱壓板候選組數",size(candidates.length));
      for(const edge of [0,1]){
        const coords=candidates.filter(c=>c.edge===edge).map(c=>{
          const [x,y,l,h]=c.boxes[0];return size(edge?y+h/2:x+l/2);
        });
        line(report,edge?"Y · mm":"X · mm",coords.join(" / ")||"—");
      }
    }
    line(report,"單面口袋最薄餘厚 mm",size(web));
    for(const msg of result.issues)add(risks,"li",msg);
    add(report,"p","口袋餘厚未扣背面重疊。以刀具半徑及近接距離排除開口，未模擬刀柄、壓板掃掠及受力變形。");
    if(!cost){add(values,"p","費用或時間不完整，暫不比較。");return;}
    line(values,"沿用合計",size(cost.reuse));
    line(values,"專用合計",size(cost.jig));
    line(values,"專用可省",size(cost.delta));
    if(cost.until!=null)line(values,"專用成本不高於沿用的最高件數",size(cost.until));
    else if(cost.from!=null)line(values,"專用成本不高於沿用的起始件數",size(cost.from));
    else add(values,"p","目前沒有專用治具回本點。");
  }
  draw();
}
