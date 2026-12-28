// The probe plan contains no controller code or work-offset writes.
function shopProbePoints(kind,v,stock,samples) {
  const r=shopNumber(v.dia,.01,1000)/2,a=shopNumber(v.approach,.01,100);
  const over=shopNumber(v.over,.001,100),points=[];
  function add(q,normal,id){
    const len=Math.hypot(...normal);
    shopRequire(len>1e-8,"量測面法線無效");
    const n=normal.map(x=>x/len);
    const offset=d=>q.map((x,i)=>shopRound(x+d*n[i]));
    points.push({id,nominal:q.map(shopRound),normal:n,approach:offset(r+a),
      stylus_center:offset(r),limit:offset(r-over),retract:offset(r+a)});
  }
  if(kind==="surface"){
    for(const [i,p] of samples.entries())add(p.slice(0,3),p.slice(3),"S"+(i+1));
  }else if(kind==="stock"){
    const lo=stock.min_mm,hi=stock.max_mm;
    const m=lo.map((x,i)=>(x+hi[i])/2);
    add([m[0],m[1],hi[2]],[0,0,1],"Z+");
    for(const k of [0,1])for(const side of [-1,1]){
      const q=m.slice(),n=[0,0,0];q[k]=(side>0?hi:lo)[k];n[k]=side;
      add(q,n,"XY"[k]+(side>0?"+":"-"));
    }
  }else{
    const [x,y,z]=[v.x,v.y,v.z].map(n=>shopNumber(n));
    const radius=shopNumber(v.size,.01)/2,sign=kind==="hole"?-1:1;
    shopRequire(kind==="boss"||radius>r+a,"孔內空間不足，請調整測球及接近距離");
    for(const [i,[u,w]] of [[1,0],[-1,0],[0,1],[0,-1]].entries())
      add([x+radius*u,y+radius*w,z],[u*sign,w*sign,0],["X+","X-","Y+","Y-"][i]);
  }
  shopRequire(points.length>0&&points.length<=500,"請提供 1 至 500 個量測點");
  return points;
}

function shopInspect(plan,raw) {
  const seen=new Set();
  const results=shopRows(raw,4,500).map(([id,...values])=>{
    const p=plan.points.find(p=>p.id===id);
    shopRequire(p&&!seen.has(id),"量測點不存在或重複");seen.add(id);
    const measured=values.map(n=>shopNumber(n)),delta=measured.map((v,k)=>v-p.nominal[k]);
    const deviation=delta.reduce((s,v,k)=>s+v*p.normal[k],0);
    return {id,measured,nominal:p.nominal,delta,deviation,ok:deviation>=-plan.minus-1e-9&&deviation<=plan.plus+1e-9};
  });
  shopRequire(plan.points.length===seen.size,"量測結果缺少測點");
  const metrics={};
  if(plan.kind!=="surface"){
    const get=(id,k)=>results.find(r=>r.id===id).measured[k];
    const offset=[];
    for(const [k,a] of ["X","Y"].entries()){
      const plus=get(a+"+",k),minus=get(a+"-",k);
      shopRequire(plus>minus,"正負側量測值順序錯誤");
      metrics[a+"_size_mm"]=shopRound(plus-minus);
      metrics[a+"_center_mm"]=shopRound((plus+minus)/2);
      offset.push(shopRound(results.filter(r=>r.id.startsWith(a)).reduce((s,r)=>s+r.delta[k],0)/2));
    }
    if(plan.kind==="stock")offset.push(shopRound(results.find(r=>r.id==="Z+").delta[2]));
    metrics.center_shift_mm=offset;
  }
  return {results,metrics,pass:results.every(r=>r.ok)};
}
function shopSpc(series,lower,upper){
  shopRequire(series.length>=2&&series.every(Number.isFinite)&&lower<upper,"至少需要兩筆數值，且上限須高於下限");
  const mean=series.reduce((s,v)=>s+v,0)/series.length;
  const sigma=Math.sqrt(series.reduce((s,v)=>s+(v-mean)**2,0)/(series.length-1));
  const spread=series.slice(1).reduce((s,v,i)=>s+Math.abs(v-series[i]),0)/(series.length-1);
  const within=spread/1.128;
  const outside=series.flatMap((v,i)=>v<lower||v>upper?[i+1]:[]);
  const control=series.flatMap((v,i)=>Math.abs(v-mean)>3*within+1e-10?[i+1]:[]);
  return {n:series.length,mean,sigma,lower,upper,outside,control,
    ucl:mean+3*within,lcl:mean-3*within,cp:within?(upper-lower)/(6*within):null,
    cpk:within?Math.min(upper-mean,mean-lower)/(3*within):null};
}
function shopProbePane(root,c){
  const {part:p,action,block,section,field,select,table}=c;
  const panel=section(root,"找正與首件量測","輸出測球中心接近、接觸極限和退回位置，不含測點間連接、控制器循環或自動寫入零點。");
  if(isLathe(p.machine.model)){panel.append(el("p","請先載入銑削模型"));return;}
  const setup=millStockSetup(p),stock=millStockBox(p),controls=block(panel);
  const mode=select(controls,"量測方式",{stock:"方料五面",hole:"孔中心",boss:"圓柱中心",surface:"曲面多點"});
  const values={},probe=p.tools.find(t=>t.cutter_type==="probe");
  for(const [key,name,init] of [["dia","測球直徑",probe?.diameter_mm??2],["approach","接近距離",1],["over","越程",.5],
    ["minus","法向負公差量",.02],["plus","法向正公差量",.02],["x","中心 X",0],["y","中心 Y",0],["z","測點 Z",-3],["size","公稱直徑",10]])
    values[key]=field(controls,name,init);
  const samples=field(block(panel),"各點 X,Y,Z,NX,NY,NZ","0,0,0,0,0,1","area");
  function update(){
    samples.parentElement.hidden=mode.value!=="surface";
    for(const k of ["x","y","z","size"])values[k].parentElement.hidden=!["hole","boss"].includes(mode.value);
  }
  update();mode.onchange=update;
  const body=block(root,"shop-report");
  shopAlignmentCard(root,c);
  panel.oninput=()=>body.replaceChildren();
  if(p.cad?.edges?.some(e=>e.circle)){
    const holes=p.cad.edges.filter(e=>e.circle);
    const edge=select(block(panel),"圓邊",Object.fromEntries(holes.map((e,i)=>[i,e.id+" / Ø"+shopRound(2*e.circle.radius_mm)])));
    action(panel,"帶入圓心與直徑",()=>{
      const circle=holes[+edge.value].circle;
      shopRequire(Math.abs(Math.abs(featureFrame(setup).vector(circle.axis)[2])-1)<1e-5,"請選擇裝夾 XY 圓");
      [values.x.value,values.y.value]=modelToSetup(setup,circle.center_mm);
      values.size.value=2*circle.radius_mm;mode.value="hole";update();body.replaceChildren();
    });
  }
  action(panel,"產生測點",()=>{
    body.replaceChildren();
    const v=Object.fromEntries(Object.entries(values).map(([k,n])=>[k,n.value]));
    const points=shopProbePoints(mode.value,v,stock,mode.value==="surface"?shopRows(samples.value,6,500).map(r=>r.map(n=>shopNumber(n))):[]);
    const plan={version:1,kind:mode.value,units:"mm",setup,cad:p.cad?.sha256,probe_diameter_mm:+v.dia,
      minus:shopNumber(v.minus,0),plus:shopNumber(v.plus,0),points};
    table(body,["測點","公稱位置","接近","測球中心","極限位置"],points.map(q=>[q.id,...[q.nominal,q.approach,q.stylus_center,q.limit].map(a=>a.join(", "))]));
    action(body,"儲存量測計畫",()=>c.save("probe",plan));
    action(body,"下載填寫表",()=>downloadText(p.name+".csv",points.map(q=>q.id+",,,").join("\r\n"),"text/csv"));
    const raw=field(block(body),"實測接觸點 ID,X,Y,Z（已補測球半徑）","","area");
    const row=block(body,"row"),view=block(body,"shop-report");
    raw.oninput=()=>view.replaceChildren();
    c.file(row,"匯入量測 CSV",".csv,.txt",data=>{raw.value=data;view.replaceChildren();});
    action(row,"分析偏差",()=>{
      view.replaceChildren();const report=shopInspect(plan,raw.value);
      view.append(el("h3",report.pass?"各點法向偏差在容許範圍":"測點超差",report.pass?"":"error"));
      shopPlot(view,[],[],report.results.map(r=>({xy:r.nominal,name:r.id,color:r.ok?"#138676":r.deviation>0?"#b83230":"#1060aa"})));
      table(view,["測點","實測","法向偏差","判定"],report.results.map(r=>[r.id,r.measured.join(", "),shopRound(r.deviation),r.ok?"OK":"NG"]));
      if(plan.kind!=="surface")table(view,["量測項目","數值 (mm)"],Object.entries(report.metrics));
      action(view,"下載量測報告",()=>c.save("quality",{plan,report}));
      action(view,"下載可列印 HTML",()=>c.printable(view,"quality"));
    },true);
  },true);
}

function shopQualityPane(root,c){
  const {section,block,action,field,table}=c;
  const panel=section(root,"單值管制圖與製程能力","依時間順序輸入同一特性的實測值。以相鄰移動全距平均值除以 1.128 估計組內標準差。Cp、Cpk 需在製程穩定時解讀。");
  const fields=block(panel),name=field(fields,"檢驗特性","","text"),lower=field(fields,"規格下限",""),upper=field(fields,"規格上限","");
  const series=field(block(panel),"依序輸入實測值，以逗號或換行分隔","","area");
  const view=block(root,"shop-report");
  panel.oninput=()=>view.replaceChildren();
  c.file(panel,"匯入量測序列",".csv,.txt",data=>{series.value=data;view.replaceChildren();});
  action(panel,"計算製程能力",()=>{
    view.replaceChildren();
    const data=series.value.trim().split(/[\n,，;\t]/).map(n=>shopNumber(n));
    shopRequire(data.length<=10000,"列數超過上限");
    const r=shopSpc(data,shopNumber(lower.value),shopNumber(upper.value));
    view.append(uiVerbatim(el("h3",name.value)));
    table(view,["樣本","平均","樣本標準差","Cp","Cpk","超規件數"],[[data.length,shopRound(r.mean),shopRound(r.sigma),r.cp?.toFixed(3),r.cpk?.toFixed(3),r.outside.length]]);
    table(view,["LCL","UCL","超規序號","超出管制界限序號"],[[shopRound(r.lcl),shopRound(r.ucl),r.outside.join(", "),r.control.join(", ")]]);
    const min=Math.min(r.lower,r.lcl,...data),max=Math.max(r.upper,r.ucl,...data);
    const point=(i,y)=>[i/(data.length-1)*3,(y-min)/(max-min)];
    shopPlot(view,[{lo:point(0,r.lower),hi:point(data.length-1,r.upper),id:"LSL / USL"}],
      [data.map((v,i)=>point(i,v)),...[r.lcl,r.ucl].map(n=>[point(0,n),point(data.length-1,n)])],
      r.outside.map(i=>({name:i,xy:point(i-1,data[i-1]),color:"#b83230"})));
    if(data.length<25)view.append(el("p","樣本有限，僅供探索。"));
    action(view,"下載品質紀錄",()=>c.save("spc",{feature:name.value,data,statistics:r}));
    action(view,"下載可列印 HTML",()=>c.printable(view,"spc"));
  },true);
}
function shopCommissionPane(root,c){
  const panel=c.section(root,"實機調機紀錄","檢查控制器、行程、旋轉中心、零點、機件、刀補、空跑與試切紀錄。僅讀取本機資料，不寫入機台設定。");
  const bridge=document.querySelector('meta[name="axiscam-step"]');
  if(!bridge){panel.append(el("p","請用 START_UI.cmd 開啟桌面工作台，再匯入調機紀錄。"));return;}
  const view=c.block(root,"shop-report");
  c.file(panel,"檢查調機紀錄",".json",async raw=>{
    view.replaceChildren();const record=JSON.parse(raw);
    const res=await workbenchRequest("/commission-check",{method:"POST",headers:{"X-AxisCAM-Key":bridge.content,"Content-Type":"application/json"},body:JSON.stringify(record)});
    const report=await res.json();
    if(!res.ok)throw Error(report.error??res.statusText);
    c.active();
    view.append(el("h3",report.commissioned?"紀錄檢查通過":"調機紀錄尚未完成"));
    view.append(uiVerbatim(el("p",[record.profile?.name??record.profile_id,record.date,record.measured_by].join(" · "))));
    c.table(view,["項目","狀態","說明"],report.checks.map(q=>[q.id,q.status,q.detail]));
    c.action(view,"下載驗收報告",()=>c.save("commission",report));
    c.action(view,"下載可列印 HTML",()=>c.printable(view,"commission"));
  },4*1024*1024);
}

// Least squares rigid alignment in the setup XY plane. Use corresponding
// fiducials such as calibrated bore centres, not raw stylus centre readings.
function shopAlignment(pairs,limit){
  shopRequire(pairs.length>=2,"至少需要兩組對應的基準點");
  const mean=[0,1,2,3,4,5].map(k=>pairs.reduce((s,p)=>s+p[k],0)/pairs.length);
  let cross=0,dot=0;
  for(const row of pairs){
    const [x,y,,u,v]=row.map((n,i)=>n-mean[i]);
    cross+=x*v-y*u;dot+=x*u+y*v;
  }
  shopRequire(Math.hypot(cross,dot)>1e-10,"基準點重合，無法計算旋轉角");
  const theta=Math.atan2(cross,dot),c=Math.cos(theta),s=Math.sin(theta);
  const offset=[mean[3]-(mean[0]*c-mean[1]*s),mean[4]-(mean[0]*s+mean[1]*c),mean[5]-mean[2]];
  const residuals=pairs.map(([x,y,z,a,b,h])=>Math.hypot(x*c-y*s+offset[0]-a,x*s+y*c+offset[1]-b,z+offset[2]-h));
  const max=Math.max(...residuals),rms=Math.sqrt(residuals.reduce((sum,n)=>sum+n*n,0)/pairs.length);
  return {angle_deg:theta*180/Math.PI,offset_mm:offset,max_mm:max,rms_mm:rms,residuals,within_limit:max<=limit+1e-10};
}
function shopAlignmentCard(root,c){
  const {section,field,block,action,table}=c;
  const card=section(root,"基準點平移與旋轉找正","使用同一裝夾下至少兩個已校正孔心或基準點，估計 XY 旋轉與 XYZ 平移。結果僅供檢視，不寫入控制器。");
  const pairs=field(block(card),"公稱 X,Y,Z,實測 X,Y,Z","","area");
  const tolerance=field(block(card),"最大殘差 (mm)",.02);
  const view=block(card,"shop-report");
  pairs.oninput=tolerance.oninput=()=>view.replaceChildren();
  c.file(card,"匯入基準點 CSV",".csv,.txt",raw=>{pairs.value=raw;view.replaceChildren();});
  action(card,"計算找正",()=>{
    view.replaceChildren();
    const data=shopRows(pairs.value,6,500).map(q=>q.map(n=>shopNumber(n)));
    const limit=shopNumber(tolerance.value,0,100);
    const fit=shopAlignment(data,limit);
    view.append(el("h3",fit.within_limit?"殘差在容許範圍":"基準點殘差超限",fit.within_limit?"":"error"));
    table(view,["旋轉角 (°)","平移 XYZ (mm)","最大殘差 (mm)","RMS (mm)"],
      [[shopRound(fit.angle_deg),fit.offset_mm.map(shopRound).join(", "),shopRound(fit.max_mm),shopRound(fit.rms_mm)]]);
    shopPlot(view,[],data.map(q=>[q.slice(0,2),q.slice(3,5)]),data.map(q=>({xy:q.slice(3,5)})));
    action(view,"下載找正報告",()=>c.save("alignment",{version:1,setup:millStockSetup(c.part),data,limit,fit}));
  });
}
