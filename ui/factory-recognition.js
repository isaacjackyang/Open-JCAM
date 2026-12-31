// P8 engineering review. These are additional observations on STEP faces.
// Only factory-scan can assign a physical hole to the manufacturing plan.
function factoryRecognitionProfiles(state){
  const cad=state.cad,features=[],issues=[],planes=[];
  const valid=p=>Array.isArray(p)&&p.length===3&&p.every(Number.isFinite);
  const bounds=cad?.bounds_mm;
  const limit="超出剖面分析範圍，請分件覆核。";
  const gap="缺少完整的 STEP 面或圓邊資料。";
  const bad=()=>({features,planes,issues:[gap]});
  if(cad?.kind!=="step_topology"||!Array.isArray(cad.faces)||!Array.isArray(cad.edges)||
     !cad.faces.length||!cad.edges.length||!valid(bounds?.[0])||!valid(bounds?.[1]))return bad();
  if(cad.faces.length>40000||cad.edges.length>160000)return {features,planes,issues:[limit]};
  const eps=1e-5;
  const sub=(p,q)=>p.map((v,i)=>v-q[i]),dot=(p,q)=>p.reduce((s,v,i)=>s+v*q[i],0);
  const add=(p,d,t)=>p.map((v,i)=>v+t*d[i]);
  const length=p=>Math.hypot(...p),distance=(p,q)=>length(sub(p,q));
  const radial=(v,n)=>length(add(v,n,-dot(v,n)));
  const parallel=(a,b)=>radial(a,b)<=1e-6;
  const mm=x=>+x.toFixed(6);
  const edges=new Map(cad.edges.map(e=>[e.id,e])),owners=new Map(),walls=[],joins=[];
  if(edges.size!==cad.edges.length)return bad();
  const holes=new Map();
  for(const s of state.scan?.setups??[])for(const h of s.holes??[])
    for(const id of h.edges??[])holes.set(id,{...h,side:s.id});
  let vertices=0;
  for(const f of cad.faces){
    if(!f.id||!Array.isArray(f.edges)||!Array.isArray(f.triangles_mm))return bad();
    if((vertices+=f.triangles_mm.length*3)>1800000||f.edges.length>30000)return {features,planes,issues:[limit]};
    if(f.edges.some(id=>!edges.has(id))||f.triangles_mm.some(t=>!Array.isArray(t)||t.length!==3||!t.every(valid)))return bad();
    const points=f.triangles_mm.flat();
    if(!points.length)continue;
    if(f.surface==="Part::GeomPlane"){
      for(let k=0;k<3;k++)for(let j=0;j<2;j++){
        if(!points.every(p=>Math.abs(p[k]-bounds[j][k])<=eps))continue;
        const a=(k+1)%3,b=(k+2)%3;
        const area=f.triangles_mm.reduce((s,[p,q,r])=>s+Math.abs((q[a]-p[a])*(r[b]-p[b])-(q[b]-p[b])*(r[a]-p[a]))/2,0);
        if(area>eps)planes.push({axis:"XYZ"[k],sign:j?"+":"-",id:f.id,area:mm(area),coordinate:bounds[j][k]});
      }
      if(f.edges.length===2&&f.edges.every(id=>edges.get(id).circle))joins.push(f.edges);
      continue;
    }
    const cone=f.surface==="Part::GeomCone";
    if(!cone&&f.surface!=="Part::GeomCylinder")continue;
    const rings=f.edges.map(id=>edges.get(id)).filter(e=>e.circle);
    const c=rings[0]?.circle;
    if(!c||!valid(c.center_mm)||!valid(c.axis)||Math.abs(length(c.axis)-1)>eps||!(c.radius_mm>0)){
      issues.push(f.id+" · "+uiText("曲面缺少可靠的軸線，請核對實體。"));continue;
    }
    const n=c.axis.map(v=>v/length(c.axis)),p=c.center_mm;
    const axial=v=>dot(sub(v,p),n),radius=v=>radial(sub(v,p),n);
    let lo=Infinity,hi=-Infinity,r1=0,r2=0;
    for(const v of points){
      const z=axial(v),r=radius(v);
      if(z<lo){lo=z;r1=r;}
      if(z>hi){hi=z;r2=r;}
    }
    const fit=z=>cone?r1+(r2-r1)*(z-lo)/(hi-lo):c.radius_mm;
    if(!(hi-lo>eps)||rings.some(e=>{
      const a=e.circle;
      return !valid(a.center_mm)||!valid(a.axis)||Math.abs(length(a.axis)-1)>eps||!parallel(a.axis,n)||
        radius(a.center_mm)>eps||!Number.isFinite(a.radius_mm)||Math.abs(fit(axial(a.center_mm))-a.radius_mm)>eps;
    })||points.some(v=>Math.abs(radius(v)-fit(axial(v)))>eps)){
      issues.push(f.id+" · "+uiText("軸線、半徑或曲面點不一致。"));continue;
    }
    const i=walls.length;
    if(i>=1000)return {features,planes,issues:[limit]};
    const known=rings.map(e=>holes.get(e.id)).find(Boolean);
    walls.push({id:f.id,n,p,cone,a:add(p,n,lo),b:add(p,n,hi),r1:fit(lo),r2:fit(hi),known,
      rings:rings.map(e=>e.id),cross:new Set(),adjacent:new Set()});
    for(const id of f.edges){
      if(!owners.has(id))owners.set(id,[]);
      owners.get(id).push(i);
    }
  }
  // Join only walls connected by a shared boundary or a two-ring shoulder.
  // Opposed blind bores remain distinct even on one centre line.
  const groups=walls.map((_,i)=>i);
  const root=i=>{while(groups[i]!==i)i=groups[i];return i;};
  function connect(i,j,shared){
    if(i===j)return;
    const a=walls[i],b=walls[j];
    if(parallel(a.n,b.n)&&radial(sub(a.p,b.p),a.n)<=eps){
      groups[root(j)]=root(i);
    }else if(shared&&!parallel(a.n,b.n)){
      a.cross.add(b.id);b.cross.add(a.id);
    }
  }
  for(const all of owners.values()){
    if(all.length>2)issues.push("同一邊連到多個孔壁，請核對實體。");
    if(all.length===2)connect(...all,true);
  }
  for(const [a,b] of joins)if(owners.get(a)?.length===1&&owners.get(b)?.length===1)
    connect(owners.get(a)[0],owners.get(b)[0],false);
  const profiles=new Map();
  walls.forEach((w,i)=>{
    const k=root(i);
    if(!profiles.has(k))profiles.set(k,[]);
    profiles.get(k).push(w);
  });
  for(const group of profiles.values()){
    const seed=group[0],known=group.find(w=>w.known)?.known;
    const nz=Math.abs(seed.n[2]),orientation=nz<1e-6?"side":Math.hypot(seed.n[0],seed.n[1])<1e-6?"vertical":"angled";
    // Order along model Z unless a native B entrance is known. For other
    // axes this is only a display order, never a proposed approach.
    const flip=orientation==="vertical"&&(known?.side==="B"?seed.n[2]<0:seed.n[2]>0);
    const n=flip?seed.n.map(v=>-v):seed.n;
    const segments=group.map(w=>{
      const same=dot(n,w.n)>0,p=same?w.a:w.b,q=same?w.b:w.a;
      const a=same?w.r1:w.r2,b=same?w.r2:w.r1;
      const kind=!w.cone?"cylinder":Math.min(a,b)<=eps?"point":"taper";
      return {face:w.id,kind,p:p.map(mm),q:q.map(mm),from:mm(a*2),to:mm(b*2),length:mm(distance(p,q)),
        angle:w.cone?mm(2*Math.atan(Math.abs(a-b)/distance(p,q))*180/Math.PI):null};
    }).sort((a,b)=>dot(sub(a.p,b.p),n));
    const cylinders=segments.filter(s=>s.kind==="cylinder"),tip=segments.find(s=>s.kind==="point");
    const diameters=new Set(cylinders.map(s=>s.from));
    const crossings=[...new Set(group.flatMap(w=>[...w.cross]))];
    const kind=crossings.length?"crossing":orientation!=="vertical"?orientation:tip?"point":
      segments.some(s=>s.kind==="taper")?"taper":diameters.size>1?"stepped":known?(known.through?"through":"blind"):"unknown";
    const first=segments[0].p,last=segments.at(-1).q;
    const total=mm(distance(first,last));
    const tipZ=tip&&(tip.from<eps?tip.p[2]:tip.q[2]);
    const opposite=tip&&orientation==="vertical"?mm(tip.from<eps?bounds[1][2]-tipZ:tipZ-bounds[0][2]):null;
    features.push({id:known?.id??seed.id,side:known?.side??"—",kind,orientation,segments,crossings,
      axis:n.map(mm),angle:mm(Math.acos(Math.min(1,nz))*180/Math.PI),total,web:known?.web??null,
      tip:tip?.length??null,opposite,confirmed:!!known&&!crossings.length&&orientation==="vertical"&&!tip&&group.every(w=>!w.cone)});
    if(!features.at(-1).confirmed)issues.push(seed.id+" · "+uiText("補充剖面須由工程覆核，未加入分面程式。"));
  }
  if(!planes.length)issues.push("缺少外側平面，無法自動選擇定位基準。");
  return {features,planes,issues:[...new Set(issues)]};
}

// Parse only an explicitly labelled setup-local coordinate table. A PDF
// text object's drawing-space position is not a model coordinate.
function factoryRecognitionLocate(doc,parsed,state){
  const output=[],unit=parsed.unit,scale=unit==="mm"?1:unit==="inch"?25.4:null;
  for(const line of doc.lines){
    const t=line.text.normalize("NFKC").replace(/[Φφ⌀ø]/g,"Ø").replace(/[−–]/g,"-").trim();
    if(!/(?:^|\s)X\s*[:=]?\s*[+-]?\d/i.test(t)||!/(?:^|[\s,;])Y\s*[:=]?\s*[+-]?\d/i.test(t))continue;
    const m=t.match(/^(?:面|SIDE\s*)?([AB])(?:面)?\s+X\s*[:=]?\s*([+-]?\d+(?:\.\d+)?)\s*[,;]?\s*Y\s*[:=]?\s*([+-]?\d+(?:\.\d+)?)\s+(.+)$/i);
    const tag=m?.[4]?.match(/^(Ø|DIA\.?|M)\s*(\d+(?:\.\d+)?)\s*(.*)$/i);
    const side=m?.[1]?.toUpperCase();
    const x=scale&&m?+m[2]*scale:null,y=scale&&m?+m[3]*scale:null;
    const thread=tag?.[1].toUpperCase()==="M";
    const nominal=scale&&tag?+tag[2]*(thread?1:scale):null;
    const note=tag?.[3]??"";
    const fit=/[HFG]\d+|±|鉸孔|精孔|銷孔|定位銷|REAM|DOWEL|PIN\b/i.test(note);
    const through=/THRU|THROUGH|貫穿|通孔/i.test(note);
    const purpose=thread?"thread":fit?"precision":/沉頭|沉孔|C'SINK|C'BORE|CSK|CBORE/i.test(note)?"recess":
      through?"through":/盲孔|BLIND|DEPTH|深/i.test(note)?"blind":"other";
    const valid=!!m&&!!tag&&!!scale&&!parsed.mixed&&!line.unbound&&nominal>0&&Number.isFinite(x)&&Number.isFinite(y)&&
      Number.isFinite(nominal)&&!(thread&&unit!=="mm")&&!(through&&/BLIND|盲孔/i.test(note))&&!/[;|]/.test(note);
    const matches=[];
    if(valid)for(const setup of state.scan?.setups??[])for(const h of setup.holes??[]){
      const q=setup.id===side?h:h.reverse;
      if(q&&Math.abs(x-q.x)<=1e-5&&Math.abs(y-q.y)<=1e-5)matches.push({...q,id:h.id});
    }
    const h=matches.length===1?matches[0]:null;
    const status=!valid?"unknown":!h?matches.length?"ambiguous":"absent":
      !Number.isFinite(h.dia)||Math.abs(h.dia-nominal)>1e-5||through&&!h.through||purpose==="blind"&&h.through?"mismatch":"located";
    output.push({line:line.text,page:line.page,side,x,y,nominal,purpose,status,id:h?.id??null});
    if(output.length>600)throw Error("孔表超出 600 筆，請分頁覆核。");
  }
  return output;
}

// Recognise evenly spaced rows, rectangular arrays and bolt circles only
// when every point of the proposed pattern occurs exactly once.
function factoryRecognitionPattern(group){
  const holes=group.holes;
  if(!holes||holes.length<2||holes.length>1000||holes.some(h=>![h.x,h.y].every(Number.isFinite)))return null;
  const n=holes.length,round=v=>+v.toFixed(5),near=(a,b)=>Math.abs(a-b)<1e-5;
  if(new Set(holes.map(h=>round(h.x)+","+round(h.y))).size!==n)return null;
  const [x,y]=["x","y"].map(k=>[...new Set(holes.map(h=>round(h[k])))].sort((a,b)=>a-b));
  const pitch=a=>a.length===1?0:a.slice(1).every((p,i)=>near(p-a[i],a[1]-a[0]))?round(a[1]-a[0]):null;
  const common={group:group.no,side:group.side,count:n,ids:holes.map(h=>h.id)};
  if(x.length*y.length===n&&pitch(x)!=null&&pitch(y)!=null)
    return {...common,kind:x.length>1&&y.length>1?"grid":"row",nx:x.length,ny:y.length,dx:pitch(x),dy:pitch(y)};
  if(n<3)return null;
  const cx=holes.reduce((s,h)=>s+h.x/n,0),cy=holes.reduce((s,h)=>s+h.y/n,0);
  const r=Math.hypot(holes[0].x-cx,holes[0].y-cy);
  if(!(r>1e-5)||holes.some(h=>!near(Math.hypot(h.x-cx,h.y-cy),r)))return null;
  const angles=holes.map(h=>Math.atan2(h.y-cy,h.x-cx)).sort((a,b)=>a-b);
  if(!angles.slice(1).every((a,i)=>near(a-angles[i],Math.PI*2/n)))return null;
  return {...common,kind:"circle",center:[round(cx),round(cy)],diameter:round(2*r)};
}

function factoryRecognitionDatum(state,planes){
  const ranked=axis=>planes.filter(p=>p.axis===axis).sort((a,b)=>b.area-a.area||b.sign.localeCompare(a.sign));
  const [x,y,z]=["X","Y","Z"].map(ranked);
  const candidates=[];
  const b=state.blank??{},w=b.width,h=b.height;
  for(const axis of ["Y","X"]){
    const rails=axis==="Y"?y:x,stop=axis==="Y"?x:y;
    const span=axis==="Y"?h:w;
    if(![span,b.allowance].every(Number.isFinite))continue;
    const open=span+2*b.allowance,margin=Number.isFinite(state.guard?.warning_mm)?state.guard.warning_mm:0;
    const excluded=new Set();
    const check=(a,z,id)=>{if(a<=margin||z>=span-margin)excluded.add(id);};
    for(const s of state.scan?.setups??[]){
      for(const hole of s.holes??[]){
        const d=Math.max(hole.bore||0,hole.dia),p=axis==="Y"?hole.y:hole.x;
        check(p-d/2,p+d/2,hole.id);
      }
      for(const pocket of s.pockets??[]){
        const k=axis==="Y"?1:0;
        for(const point of pocket.boundary??[])check(point[k],point[k],pocket.face);
      }
    }
    const jaw=rails[0],end=stop[0],other=rails.find(p=>p.sign!==jaw.sign);
    const valid=b.kind==="box"&&!!z.length&&!!other&&!!end&&open<=state.vise?.opening&&
      !excluded.size&&!state.vise?.assumed&&!!state.meta?.datum?.trim();
    candidates.push({axis,open,excluded:[...excluded],jaw,end,area:Math.min(jaw?.area??0,other?.area??0),valid});
  }
  candidates.sort((a,b)=>Number(b.valid)-Number(a.valid)||a.excluded.length-b.excluded.length||b.area-a.area);
  return {primary:z[0]??null,flip:z.find(p=>p.sign!==z[0]?.sign)??null,candidates,reference:state.meta?.datum??null};
}

function factoryRecognitionAccess(state){
  const tools=state.source?.tools??[],rows=[];
  const routed=state.plans?.[state.choice]?.setups??[];
  const applied=new Map(routed.flatMap(s=>(s.groups??[]).flatMap(g=>g.holes.map(h=>[h.id,s.id]))));
  for(const g of state.groups??[]){
    if(g.rule.kind==="omit"||g.rule.kind==="manual")continue;
    const pilot=g.rule.kind==="tap"?g.rule.pilot:null;
    for(const h of g.holes){
      const side=applied.get(h.id)??(g.rule.entry==="B"?"B":g.side),diameter=pilot??h.dia;
      const candidate=tools.filter(t=>t.role==="drill"&&t.cutter_type==="twist_drill"&&
        Number.isFinite(t.diameter_mm)&&Math.abs(t.diameter_mm-diameter)<1e-5);
      const extra=side==="A"&&state.blank?.kind==="box"?state.blank.allowance:0;
      const depth=Math.abs(h.top-h.bottom);
      const checks=candidate.map(t=>{
        const issues=[],angle=t.point_angle_deg;
        const cone=Number.isFinite(angle)&&angle>0&&angle<180?diameter/2/Math.tan(angle*Math.PI/360):null;
        const need=cone==null||!Number.isFinite(extra)||!Number.isFinite(depth)?null:depth+(h.through?extra+cone+.5:0);
        const full=need==null?null:Math.max(0,need-cone);
        if(need==null||!Number.isFinite(need)||![t.flute_mm,t.stickout_mm,t.holder_diameter_mm,t.shank_diameter_mm,t.holder_length_mm].every(v=>Number.isFinite(v)&&v>0))
          issues.push("缺刀尖角或刀組尺寸");
        if(need!=null&&t.flute_mm<need)issues.push("刃長不足");
        if(need!=null&&t.stickout_mm<=need)issues.push("伸出量不足");
        if(!h.through&&g.rule.kind==="tap"&&!(g.rule.threadDepth<full))issues.push("牙深超出全徑底孔");
        if(!h.through&&cone!=null&&h.web!=null&&cone>=h.web)issues.push("若鑽至全徑會侵入對面孔");
        return {tool:t.id,cone,need,full,issues};
      }).sort((a,b)=>a.issues.length-b.issues.length);
      const best=checks[0]??{tool:null,cone:null,need:null,full:null,issues:["未找到相符底鑽"]};
      const warnings=[];
      if(depth>4*diameter)warnings.push("深孔排屑與刀長");
      if(!h.through)warnings.push("鑽尖深度與全徑深度須分開核對");
      if(g.rule.kind==="tap")warnings.push("另核牙攻、有效牙長及退刀空間");
      rows.push({...best,group:g.no,id:h.id,side,diameter,depth,web:h.web,warnings,reviewOnly:true});
    }
  }
  return rows;
}

function factoryRecognition(state,drawing=factoryProveDrawing(state)){
  const profile=factoryRecognitionProfiles(state);
  const patterns=(state.groups??[]).map(factoryRecognitionPattern).filter(Boolean);
  const locations=drawing.locations??[],access=factoryRecognitionAccess(state);
  const datum=factoryRecognitionDatum(state,profile.planes);
  const issues=[...profile.issues,...drawing.notes];
  if(locations.length)issues.push("孔表對應只供覆核，需逐項確認用途與基準。");
  if(state.scan?.unresolved?.length)issues.push("仍有未辨識的特徵。");
  if(drawing.rows.some(r=>r.status!=="candidate"))issues.push("圖面有差異或未定位的要求，請逐項核對。");
  for(const a of access)if(a.issues.length)issues.push(a.id+" · "+a.issues.map(t=>uiText(t)).join(" · "));
  return {features:profile.features,patterns,locations,datum,access,issues:[...new Set(issues)],notes:profile.issues};
}

function factoryRecognitionPanel(host,state,ctx){
  const {section,table,add}=ctx.view,r=ctx.cam.recognition;
  if(!r)return;
  const f=section(host,"工程辨識與證據");
  f.classList.add("fr-evidence");
  const show=(n,d=3)=>Number.isFinite(n)?String(+n.toFixed(d)):"—";
  const names={unknown:"孔壁待核對",through:"貫穿孔",blind:"盲孔",stepped:"階梯孔",point:"錐底候選",
    taper:"錐口或錐段",side:"側向孔壁",angled:"斜向孔壁",crossing:"相交孔壁",thread:"螺紋標註",precision:"精孔或銷孔",
    recess:"沉孔標註",other:"用途待確認"};
  const names2={located:"位置與公稱徑相符",absent:"找不到孔位",ambiguous:"同位置多孔",mismatch:"尺寸或孔型不符",unknown:"單位或標註不明"};
  add(f,"p","依實體面與圓邊推算剖面。補充特徵只供工程覆核，不會改動程式或指定牙規。");
  const p=add(f,"div",undefined,"fr-metrics");
  for(const [label,n] of [["孔壁組",r.features.length],["規則孔陣列",r.patterns.length],["孔表已定位",r.locations.filter(x=>x.status==="located").length],
      ["底鑽待查",r.access.filter(a=>a.issues.length).length]]){
    const m=add(p,"div");add(m,"b",String(n));add(m,"span",label);
  }
  const expand=(title,open)=>{
    const d=add(f,"details");d.open=open;add(d,"summary",title);return d;
  };
  if(r.locations.length||r.patterns.length){
    const d=expand("孔表定位、用途與孔陣列",!!r.locations.length);
    if(r.locations.length)table(d,"locations",["來源","標註","面","XY mm","孔號","用途提示","定位結果"],r.locations.map(v=>[
      v.page,v.line,v.side,[show(v.x),show(v.y)].join(", "),v.id,uiText(names[v.purpose]),uiText(names2[v.status])]));
    if(r.patterns.length)table(d,"patterns",["孔群","面","數量","陣列或節圓 mm","孔號"],r.patterns.map(v=>[
      v.group,v.side,v.count,v.kind==="circle"?"PCD "+v.diameter+" @ "+v.center.join(", "):
        v.nx+" × "+v.ny+"  /  ΔX "+v.dx+"   ΔY "+v.dy,v.ids.join(", ")]));
  }
  const profiles=expand("剖面、交孔與鑽尖深度",r.notes.length>0);
  add(profiles,"p","軸角以模型 Z 為基準。各段依幾何排列，不代表進刀方向。尖端至外框的距離不等於最薄壁厚。");
  table(profiles,"profiles",["孔或面","分類","軸角 °","實體面與直徑 × 段長 mm","軸向跨度 mm","尖端至外框 mm","隔層 mm","相交面"],r.features.map(v=>[
    v.id,uiText(names[v.kind]),v.angle,v.segments.map(s=>s.face+"  Ø"+show(s.from)+(s.kind==="cylinder"?"":" → Ø"+show(s.to)+"  "+show(s.angle,1)+"°")+
      " × "+show(s.length)).join(" / "),v.total,v.opposite,v.web,v.crossings.join(", ")||"—"]));
  for(const t of r.notes)add(profiles,"p",t,"fp-warning");
  const datum=expand("定位、承靠與開口",false);
  const face=q=>q?q.id+"  "+q.axis+q.sign+"  "+show(q.area,1)+" mm²":"—";
  add(datum,"p","候選取自外框最大單一平面。面積不能代替夾持力或接觸檢查，實際基準仍依圖面。");
  table(datum,"datum",["現有基準","最大端面","相反端面"],[[r.datum.reference,face(r.datum.primary),face(r.datum.flip)]]);
  table(datum,"supports",["夾持方向","開口 mm","承靠候選","止擋候選","靠邊開口","試配"],r.datum.candidates.map(v=>[
    v.axis,v.open,face(v.jaw),face(v.end),v.excluded.join(", ")||"—",uiText(v.valid?"候選":"待核對")]));
  const access=expand("刀具可達性與有效孔深",r.access.some(a=>a.issues.length));
  add(access,"p","用已登錄底鑽檢查刃長與伸出。全徑長度按同一假設鑽尖深度扣除錐段，貫穿孔含穿出量。實際選刀與刀柄避讓另依回讀。");
  table(access,"access",["孔號","面","底鑽候選","孔深 mm","錐段 mm","鑽尖深度 mm","全徑長度 mm","待查"],r.access.map(a=>[
    a.id,a.side,a.tool,a.depth,a.cone,a.need,a.full,[...a.issues,...a.warnings].map(t=>uiText(t)).join(" · ")||"—"]));
}
