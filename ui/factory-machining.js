// Setup-local, millimetre geometry. These are independent trial motions,
// never a posted program or a substitute for factory-program verification.
function factoryMachiningDemo(){
  const rect=(x,y,w,h)=>[[x,y],[x+w,y],[x+w,y+h],[x,y+h]];
  const pockets=[
    {face:"F12",boundary:rect(10,16,54,48),islands:[rect(32,30,12,16)],closed:true,depth:5},
    {face:"F18",boundary:rect(76,18,12,44),islands:[],closed:true,depth:4},
    {face:"F23",boundary:rect(100,28,20,24),islands:[],closed:false,depth:3}
  ];
  const holes=[13,67].map((y,i)=>({id:"H"+(i+1),kind:"hole",x:106,y,dia:6,top:0,bottom:-20,through:true}));
  const setups=[{id:"A",model_origin_mm:[0,0,0],model_axes:[[1,0,0],[0,1,0],[0,0,1]],holes,pockets},
    {id:"B",model_origin_mm:[0,80,-20],model_axes:[[1,0,0],[0,-1,0],[0,0,-1]],holes:[],pockets:[]}];
  const tools=[12,8,4,6].map((d,i)=>({id:"T"+(i+1),slot:i+1,role:i===3?"drill":"flat",
    cutter_type:i===3?"twist_drill":"end_mill",diameter_mm:d,flute_mm:[24,18,12,30][i],
    stickout_mm:[36,29,22,42][i],shank_diameter_mm:d,holder_diameter_mm:24,holder_length_mm:35,
    flutes:i===3?2:3,substrate:"carbide",remaining_min:120,...(i===3?{point_angle_deg:118}:{})}));
  const machine={model:"xyz",magazine_capacity:12,max_spindle_rpm:6000,max_cutting_feed_mm_min:2400,
    bodies:[],collision_pairs:[],macros:[]};
  const cad={kind:"machining_fixture",source:"MC-120",bounds_mm:[[0,0,-20],[120,80,0]],edges:[],faces:[]};
  return {demo:"machining",cad,meta:{drawing:"MC-120",revision:"A",material:"6061-T6"},
    blank:{kind:"box",width:120,height:80,thickness:20,allowance:1.5,grip:3,profile_gap_mm:1.5},
    source:{machine,tools,material_id:"6061-T6",project_post:"linuxcnc",setups,operations:[]},
    guard:{clamps:[],warning_mm:1,jaw_depth_mm:15,base_thickness_mm:15,jaw_type:"hard"},
    vise:{jawHeight:40,jawWidth:125,opening:150,pairs:"",assumed:true},
    scan:{setups,unresolved:[],warnings:[]},groups:[{side:"A",holes,rule:{kind:"drill",entry:"A"}}],
    order:{qty:1,rate:1200},issues:[],plans:[],choice:0};
}

function factoryMachiningFeatures(state,bounds){
  const {width,height,thickness}=bounds,{cad,scan}=state,features=[];
  const size=ring=>[0,1].map(i=>{
    let lo=Infinity,hi=-Infinity;
    for(const p of ring){lo=Math.min(lo,p[i]);hi=Math.max(hi,p[i]);}
    return hi-lo;
  });
  const area=ring=>Math.abs(ring.reduce((s,[x,y],i)=>{
    const [u,v]=ring[(i+1)%ring.length];return s+x*v-y*u;
  },0))/2;
  const clean=ring=>{
    const out=[];
    for(const p of ring??[]){
      if(!Array.isArray(p)||p.length<2||!p.slice(0,2).every(Number.isFinite))return [];
      if(!out.length||Math.hypot(...p.slice(0,2).map((v,i)=>v-out.at(-1)[i]))>1e-6)out.push(p.slice(0,2));
    }
    if(out.length>1&&out[0].every((v,i)=>Math.abs(v-out.at(-1)[i])<1e-6))out.pop();
    return out;
  };
  const [lo,hi]=cad?.bounds_mm??[[0,0,-thickness],[width,height,0]];
  const flat=(p,side)=>[p[0]-lo[0],side==="B"?hi[1]-p[1]:p[1]-lo[1]];
  const side=z=>z<(lo[2]+hi[2])/2?"B":"A";
  let outline=null;
  for(const face of cad?.faces??[]){
    const tris=face.triangles_mm;
    if(!tris?.length||face.surface!=="Part::GeomPlane")continue;
    const [p,q,r]=tris[0],a=q.map((v,i)=>v-p[i]),b=r.map((v,i)=>v-p[i]);
    const normal=[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
    const cosine=Math.abs(normal[2])/Math.hypot(...normal);
    if(cosine>.999999&&typeof patchLoops==="function"&&
       (Math.abs(p[2]-lo[2])<1e-5||Math.abs(p[2]-hi[2])<1e-5)){
      for(const ring of patchLoops(tris)){
        const loop=clean(ring.map(v=>flat(v,"A")));
        if(loop.length>=3&&(!outline||area(loop)>area(outline)))outline=loop;
      }
    }else if(cosine>.001&&cosine<.999){
      let min=Infinity,max=-Infinity;
      for(const t of tris)for(const v of t){min=Math.min(min,v[2]);max=Math.max(max,v[2]);}
      const angle=Math.acos(cosine)*180/Math.PI,depth=max-min,s=side((min+max)/2);
      const kind=depth<=Math.min(5,thickness*.25)&&angle>=20&&angle<=70?"chamfer":"slope";
      features.push({id:s+"-"+face.id,side:s,kind,face:face.id,depth,angle,review:true,
        boundary:typeof patchLoops==="function"?clean((patchLoops(tris)[0]??[]).map(v=>flat(v,s))):[]});
    }
  }
  const radii=new Set();
  for(const edge of cad?.edges??[]){
    const c=edge.circle,pts=edge.points_mm;
    if(!c||!(c.radius_mm>0)||!pts?.length||
       Math.hypot(...pts[0].map((v,i)=>v-pts.at(-1)[i]))<1e-5)continue;
    const s=side(c.center_mm[2]),k=[s,...c.center_mm,c.radius_mm].join("/");
    if(radii.has(k))continue;
    radii.add(k);
    features.push({id:s+"-"+edge.id,side:s,kind:"radius",edge:edge.id,radius:c.radius_mm,
      boundary:pts.map(p=>flat(p,s)),review:true});
  }
  if(state.demo==="machining")outline=[[0,0],[width,0],[width,height],[0,height]];
  if(outline){
    const rectangle=Math.abs(area(outline)-width*height)<1e-5&&outline.every(([x,y])=>
      x>=-1e-5&&y>=-1e-5&&x<=width+1e-5&&y<=height+1e-5);
    features.unshift({id:"A-outline",side:"A",kind:"contour",boundary:outline,size:size(outline),
      depth:thickness,rectangle,review:!rectangle});
  }
  for(const setup of scan?.setups??[]){
    const s=setup.id;
    for(const pocket of setup.pockets??[]){
      const boundary=clean(pocket.boundary),islands=(pocket.islands??[]).map(clean);
      const id=s+"-"+pocket.face,shape=size(boundary);
      // Orient a bounding box along the longest wall to catch rotated slots.
      let length=0,dx=1,dy=0;
      for(const [i,p] of boundary.entries()){
        const q=boundary[(i+1)%boundary.length],d=Math.hypot(q[0]-p[0],q[1]-p[1]);
        if(d>length){length=d;dx=(q[0]-p[0])/d;dy=(q[1]-p[1])/d;}
      }
      const [u,v]=size(boundary.map(([x,y])=>[x*dx+y*dy,y*dx-x*dy]));
      const slot=!islands.length&&Math.max(u,v)>=2.5*Math.min(u,v)&&area(boundary)>.75*u*v;
      const kind=slot?"slot":pocket.closed?"pocket":"step";
      features.push({id,side:s,kind,face:pocket.face,boundary,islands,size:shape,closed:pocket.closed,
        depth:pocket.depth,span:Math.min(u,v)});
      islands.forEach((ring,i)=>features.push({id:id+"-I"+(i+1),kind:"island",side:s,parent:id,
        face:pocket.face,boundary:ring,size:size(ring)}));
    }
    for(const h of setup.holes??[]){
      const group=state.groups?.find(g=>g.holes.some(x=>x.id===h.id));
      const target=group?.rule?.entry;
      const reverse=h.reverse&&target!==s&&["A","B"].includes(target);
      const hole=reverse?h.reverse:h;
      features.push({...hole,id:h.id,side:reverse?target:s,kind:h.kind,depth:-hole.bottom,
        intent:group?.rule?.kind??"review",size:[h.dia,h.dia]});
    }
  }
  return features;
}

// Intersect the scanline with the forbidden capsule around every segment.
// A cutter centre outside those intervals stays a full radius from both
// the outer wall and islands throughout the cut, including concave turns.
function factoryMachiningLanes(f,radius,step){
  const loops=[f.boundary,...f.islands];
  const alongY=f.size[1]>f.size[0],xy=([x,y])=>alongY?[y,x]:[x,y];
  const edges=loops.flatMap(ring=>ring.map((p,i)=>[xy(p),xy(ring[(i+1)%ring.length])]));
  const ys=f.boundary.map(p=>xy(p)[1]);
  const lo=Math.min(...ys)+radius,hi=Math.max(...ys)-radius;
  if(hi-lo<1e-5||!(step>0))return [];
  const count=Math.ceil((hi-lo)/step);
  if(count>2000||edges.length*count>300000)return [];
  const lanes=[];
  for(let n=0;n<=count;n++){
    const y=lo+(hi-lo)*n/count,crossings=[],blocked=[];
    for(const [[ax,ay],[bx,by]] of edges){
      const dx=bx-ax,dy=by-ay,len=Math.hypot(dx,dy);
      if((ay>y)!==(by>y))crossings.push(ax+dx*(y-ay)/dy);
      if(!len||y<=Math.min(ay,by)-radius+1e-8||y>=Math.max(ay,by)+radius-1e-8)continue;
      const xs=[];
      for(const [x,z] of [[ax,ay],[bx,by]]){
        if(Math.abs(y-z)>radius)continue;
        const d=Math.sqrt(Math.max(0,radius**2-(y-z)**2));xs.push(x-d,x+d);
      }
      if(dy)for(const sign of [-1,1]){
        const t=(y-ay-sign*radius*dx/len)/dy;
        if(t>=0&&t<=1)xs.push(ax+dx*t-sign*radius*dy/len);
      }
      if(xs.length)blocked.push([Math.min(...xs),Math.max(...xs)]);
    }
    crossings.sort((a,b)=>a-b);blocked.sort((a,b)=>a[0]-b[0]);
    if(crossings.length%2)return [];
    const push=(a,b)=>{if(b-a>1e-4)lanes.push([xy([a,y]),xy([b,y])]);};
    for(let i=0;i<crossings.length;i+=2){
      let a=crossings[i];const b=crossings[i+1];
      for(const [x0,x1] of blocked){
        if(x0>=b)break;
        if(x1<=a)continue;
        push(a,x0);a=Math.max(a,x1);
      }
      push(a,b);
    }
    if(lanes.length>4000)return [];
  }
  return lanes;
}

function factoryMachiningRegion(f,bounds){
  const rings=[f.boundary,...f.islands],edges=[];
  if(!(f.depth>0&&f.depth<bounds.thickness)||rings.some(r=>r.length<3)||
      rings.reduce((n,r)=>n+r.length,0)>800)return false;
  const cross=(a,b,c)=>(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
  const inside=([x,y],ring)=>ring.reduce((result,[a,b],i)=>{
    const [u,v]=ring[(i+1)%ring.length];
    return (b>y)!==(v>y)&&a+(u-a)*(y-b)/(v-b)>x?!result:result;
  },false);
  for(const ring of rings){
    if(ring!==f.boundary&&(!inside(ring[0],f.boundary)||f.islands.some(r=>r!==ring&&inside(ring[0],r))))return false;
    for(const [i,a] of ring.entries()){
      if(a[0]<-1e-5||a[0]>bounds.width+1e-5||a[1]<-1e-5||a[1]>bounds.height+1e-5)return false;
      const b=ring[(i+1)%ring.length];
      for(const [u,v] of edges){
        if(a===v||b===u)continue;
        if([0,1].some(k=>Math.max(a[k],b[k])<Math.min(u[k],v[k])||Math.max(u[k],v[k])<Math.min(a[k],b[k])))continue;
        if(cross(a,b,u)*cross(a,b,v)<=0&&cross(u,v,a)*cross(u,v,b)<=0)return false;
      }
      edges.push([a,b]);
    }
  }
  return true;
}

// A smaller cutter need not revisit the region completely swept by the
// previous one. Subtract only proven coverage (the radius difference).
function factoryMachiningRest(lanes,previous,margin){
  if(!(margin>0)||lanes.length*previous.length>500000)return lanes;
  const out=[];
  for(const [a,b] of lanes){
    const x=a[0]===b[0]?1:0,y=1-x,cut=[];
    for(const [p,q] of previous){
      const d=margin**2-(p[y]-a[y])**2;
      if(d<=0)continue;
      cut.push([p[x]-Math.sqrt(d),q[x]+Math.sqrt(d)]);
    }
    const point=v=>x?[a[y],v]:[v,a[y]];
    let from=a[x];
    for(const [low,high] of cut.sort((u,v)=>u[0]-v[0])){
      if(low>=b[x])break;
      if(low>from+1e-5)out.push([point(from),point(low)]);
      from=Math.max(from,high);
    }
    if(from<b[x]-1e-5)out.push([point(from),b]);
  }
  return out;
}

function factoryMachiningTool(t,source,material,library){
  const m=source.machine,d=t.diameter_mm,flute=t.flute_mm,stickout=t.stickout_mm;
  const drill=t.role==="drill"&&t.cutter_type==="twist_drill";
  if(!(drill||t.role==="flat"&&t.cutter_type==="end_mill"&&!t.corner_radius_mm)||
     !t.id||!Number.isInteger(t.slot)||t.slot<1||t.slot+(t.occupied_slots??1)-1>(m.magazine_capacity??999)||
     t.remaining_min!=null&&!(t.remaining_min>0)||!(flute<=stickout)||
     ![d,flute,stickout,t.holder_diameter_mm,t.holder_length_mm].every(v=>Number.isFinite(v)&&v>0))return null;
  const preset=t.presets?.find(p=>p.material_id===material);
  const grade=library?.grades?.[material],profile=library?.profiles?.[grade?.family];
  const limits=library?.machine_presets?.standard;
  const maxRpm=Math.min(m.max_spindle_rpm??limits?.max_spindle_rpm,100000);
  const maxFeed=Math.min(m.max_cutting_feed_mm_min??m.linear_rate??limits?.max_cutting_feed_mm_min,10000);
  const factor=library?.speed_levels?.[source.speed_level??"normal"];
  let rpm,feed,down,step,entry;
  if(preset){
    rpm=preset.speed_mode==="rpm"?preset.speed:Math.floor(1000*preset.speed/(Math.PI*d));
    feed=preset.feed*(preset.feed_mode==="minute"?1:rpm*(preset.feed_mode==="tooth"?t.flutes:1));
    down=preset.down_mm;step=preset.step_mm;entry=preset.entry_feed_mm_min??preset.plunge_feed_mm_min;
    if(rpm>maxRpm||feed>maxFeed||entry>maxFeed)return null;
  }else{
    if(!profile||!factor||!["carbide","hss"].includes(t.substrate)||!Number.isInteger(t.flutes))return null;
    const speed=profile[t.substrate]*grade.speed_factor*factor.speed_factor;
    rpm=Math.floor(Math.min(maxRpm,1000*speed/(Math.PI*d)));
    feed=Math.min(maxFeed,rpm*t.flutes*d*profile.chip_ratio*factor.load_factor);
  }
  down??=Math.min(flute,d*profile?.axial_ratio*factor?.engagement_factor);
  step??=d*profile?.radial_ratio*factor?.engagement_factor;
  entry??=drill?feed:feed/3;
  if(!Number.isInteger(rpm)||rpm<1||!(down<=flute&&step<=d)||
     ![feed,down,step,entry,maxFeed,maxRpm].every(v=>Number.isFinite(v)&&v>=.01))return null;
  return {id:t.id,slot:t.slot,name:"T"+t.slot,role:t.role,cutter_type:t.cutter_type,diameter:d,flute,stickout,
    holder_diameter_mm:t.holder_diameter_mm,holder_length_mm:t.holder_length_mm,
    shank_diameter_mm:t.shank_diameter_mm??d,point_angle_deg:t.point_angle_deg,
    remaining_min:t.remaining_min,rpm,feed,entry,down,step,preset:!!preset,minutes:0};
}

function factoryMachiningPlan(state){
  const {cad,source,blank,meta}=state,material=meta?.material??source?.material_id;
  const [lo,hi]=cad?.bounds_mm??[[],[]];
  const [width,height,thickness]=hi.map((v,i)=>v-lo[i]);
  const allowance=blank?.kind==="box"?blank.allowance:0;
  const bounds={width,height,thickness,allowance},paths=[],issues=[],tools=[];
  const plan={bounds,features:[],tools,paths,issues,material,verified:false};
  const issue=msg=>{if(!issues.includes(msg))issues.push(msg);};
  if(![width,height,thickness].every(v=>Number.isFinite(v)&&v>0)||!state.scan?.setups?.length||
     !Number.isFinite(allowance)||allowance<0||cad.mesh?.exact_faces===false||cad.mesh?.edges_truncated){
    issue("缺少完整的實體拓樸或裝夾座標。");return plan;
  }
  const features=plan.features=factoryMachiningFeatures(state,bounds);
  if(!source?.machine||source.machine.model!=="xyz"||source.dual_channels){
    issue("此試算限三軸銑床。");return plan;
  }
  if(!["box","current"].includes(blank?.kind)||state.library?.pending){
    issue("請先確認素材對位及設備資料。");return plan;
  }
  if(!material){issue("請先指定材料牌號。");return plan;}
  const library=typeof CAM_MATERIALS!=="undefined"?CAM_MATERIALS:null;
  const stock=source.tools??[];
  const available=stock.filter(t=>!stock.some(s=>s!==t&&(s.id===t.id||
    s.slot<t.slot+(t.occupied_slots??1)&&t.slot<s.slot+(s.occupied_slots??1))))
    .map(t=>factoryMachiningTool(t,source,material,library)).filter(Boolean)
    .sort((a,b)=>b.diameter-a.diameter||Number(b.preset)-Number(a.preset)||
      (b.remaining_min??0)-(a.remaining_min??0)||a.slot-b.slot);
  if(!available.length){issue("沒有符合材料、刀位及幾何條件的實刀。");return plan;}
  const reaches=(t,d)=>t.flute>=d&&t.stickout>d+1;
  const safe=allowance+5;
  const hold=(f,text)=>{f.review=true;issue(f.id+" · "+text);};
  const missing="刀徑、刃長、伸出量或剩餘壽命不符。";
  const shape="邊界不完整、相交或超出加工範圍。";
  let totalMoves=0;
  function path(f,side,stage,t,method,parameters,draw){
    const moves=[],move=(x,y,z,rapid=false)=>moves.push({x,y,z,rapid});
    draw(move);
    if(!moves.length||moves.length+totalMoves>100000){hold(f,"刀路過密，請分區規劃。");return false;}
    let minutes=0;
    for(let i=1;i<moves.length;i++){
      const a=moves[i-1],b=moves[i];
      if(!b.rapid)minutes+=Math.hypot(b.x-a.x,b.y-a.y,b.z-a.z)/(b.z<a.z?t.entry:t.feed);
    }
    if(t.remaining_min!=null&&t.minutes+minutes>t.remaining_min){
      // An identical spare with the same effective recipe can reuse the
      // complete path. A change in geometry or cutting data requires replanning.
      const spare=available.find(c=>c!==t&&c.role===t.role&&c.diameter===t.diameter&&c.flute>=t.flute&&
        c.stickout>=t.stickout&&c.point_angle_deg===t.point_angle_deg&&c.rpm===t.rpm&&c.feed===t.feed&&
        c.entry===t.entry&&c.down===t.down&&c.step===t.step&&c.remaining_min>=c.minutes+minutes);
      if(!spare){hold(f,missing);return false;}
      t=spare;
    }
    t.minutes+=minutes;totalMoves+=moves.length;
    if(!tools.includes(t))tools.push(t);
    const job=method?{version:1,method,parameters:{...parameters,dia:t.diameter,safe},
      post:source.project_post??"linuxcnc",feed_mm_min:t.feed,entry_feed_mm_min:t.entry,spindle_rpm:t.rpm}:null;
    paths.push({id:"OP"+(paths.length+1)*10,side,feature:f.id,stage,tool:t.id,rpm:t.rpm,feed:t.feed,entry:t.entry,
      minutes,moves,job});
    return true;
  }
  function passes(f,t,stage,lanes,depth,start,side){
    const layers=Math.max(1,Math.ceil((depth-start)/t.down));
    if(!lanes.length||layers*lanes.length>20000){hold(f,shape);return false;}
    return path(f,f.side,stage,t,stage==="rest"?null:"poly_pocket",
      {boundary:f.boundary,poly_islands:f.islands,depth:f.depth,down:Math.min(t.down,depth),
        step:t.step,side,floor:f.depth-depth},move=>{
        for(let k=1;k<=layers;k++){
          const z=-start-(depth-start)*k/layers;
          lanes.forEach(([a,b],i)=>{
            const [p,q]=i%2?[b,a]:[a,b];
            move(...p,safe,true);move(...p,z);move(...q,z);move(...q,safe,true);
          });
        }
      });
  }
  function mill(f){
    if(!factoryMachiningRegion(f,bounds)){hold(f,shape);return;}
    const side=Math.min(.2,f.span*.02),floor=Math.min(.15,f.depth*.1);
    const cutters=available.filter(t=>t.role==="flat"&&reaches(t,f.depth)&&t.diameter+2*side<f.span);
    let large,lanes;
    for(const t of cutters){
      lanes=factoryMachiningLanes(f,t.diameter/2+side,t.step);
      if(lanes.length){large=t;break;}
    }
    if(!large){hold(f,missing);return;}
    if(!passes(f,large,"rough",lanes,f.depth-floor,0,side))return;
    const fine=cutters.find(t=>t.diameter<=large.diameter*.6)??cutters.find(t=>t.diameter<large.diameter)??large;
    if(fine!==large){
      const all=factoryMachiningLanes(f,fine.diameter/2+side,fine.step);
      const rest=factoryMachiningRest(all,lanes,(large.diameter-fine.diameter)/2);
      if(rest.length&&!passes(f,fine,"rest",rest,f.depth-floor,0,side))return;
    }
    passes(f,fine,"finish",factoryMachiningLanes(f,fine.diameter/2,fine.step),f.depth,f.depth-floor,0);
    if(!f.closed)hold(f,"開放邊的進退刀及側向餘量待覆核。");
    issue("請核對內角殘料、邊壁公差及刀具中心切削能力。");
  }
  function hole(f){
    if(f.intent==="omit")return;
    if(![f.x,f.y,f.dia,f.depth,f.top].every(Number.isFinite)||!(f.dia>0&&f.depth>0)||
       Math.abs(f.depth-thickness)>1e-4||Math.min(f.x,f.y,width-f.x,height-f.y)<f.dia/2){
      hold(f,shape);return;
    }
    if(f.intent!=="drill"||f.kind!=="hole"||!f.through||Math.abs(f.top)>1e-5){
      hold(f,"孔口、孔底或螺紋要求請在孔群規劃核對。");return;
    }
    const depth=t=>f.depth+(f.side==="A"?allowance:0)+f.dia/2/Math.tan(t.point_angle_deg*Math.PI/360)+.5;
    const t=available.find(t=>t.role==="drill"&&Math.abs(t.diameter-f.dia)<1e-5&&
      t.point_angle_deg>0&&t.point_angle_deg<180&&reaches(t,depth(t)));
    if(!t){hold(f,missing);return;}
    path(f,f.side,"drill",t,"drill",{holes:[[f.x,f.y]],depth:depth(t),angle:t.point_angle_deg},move=>{
      move(f.x,f.y,safe,true);move(f.x,f.y,-depth(t));move(f.x,f.y,safe,true);
    });
  }
  function exterior(f,s){
    if(!allowance||!f.rectangle)return;
    const grip=blank.grip,gap=blank.profile_gap_mm??1.5;
    const first=thickness+allowance-grip-gap,depth=s==="A"?first:thickness-first+.2;
    if(!(grip>0&&first>0&&depth>0&&thickness+allowance>2*grip+gap*2+.2)){
      hold(f,"外形加工需要已確認的夾持深度及翻面避空。");return;
    }
    const t=available.find(t=>t.role==="flat"&&reaches(t,depth)&&Math.SQRT2*(t.diameter/2-allowance)>t.diameter/2+.05);
    if(!t){hold(f,missing);return;}
    const r=t.diameter/2,extra=allowance+1,rows=Math.ceil((height+2*extra)/t.step);
    const layers=Math.ceil(depth/t.down),faceLayers=Math.ceil(allowance/t.down);
    if(rows*faceLayers>10000||layers>2000){hold(f,shape);return;}
    if(!path(f,s,"face",t,"face",{length:width+2*extra,width:height+2*extra,stock_top_mm:allowance,depth:allowance,
      down:Math.min(allowance,t.down),step:t.step,floor:0,face_origin:[-extra,-extra]},move=>{
      for(let i=1;i<=faceLayers;i++){
        const z=allowance*(1-i/faceLayers);
        for(let j=0;j<=rows;j++){
          const y=-extra+j*(height+2*extra)/rows,a=-extra-r,b=width+extra+r;
          move(j%2?b:a,y,safe,true);move(j%2?b:a,y,z);move(j%2?a:b,y,z);move(j%2?a:b,y,safe,true);
        }
      }
    }))return;
    path(f,s,"profile",t,"rect_profile",{length:width,width:height,offset:"outside",depth,
      down:Math.min(t.down,depth),floor:0,side:0},move=>{
      move(-r,-r,safe,true);
      for(let i=1;i<=layers;i++){
        const z=-depth*i/layers;
        move(-r,-r,z);move(width+r,-r,z);move(width+r,height+r,z);move(-r,height+r,z);move(-r,-r,z);
      }
      move(-r,-r,safe,true);
    });
  }
  const outer=features.find(f=>f.kind==="contour");
  if(allowance&&!outer?.rectangle)issue("無法確認矩形外框，外形與修面需另行編程。");
  for(const s of ["A","B"]){
    if(outer)exterior(outer,s);
    for(const f of features.filter(f=>f.side===s)){
      if(["pocket","slot","step"].includes(f.kind))mill(f);
      else if(f.dia)hole(f);
      else if(f.review)hold(f,"曲面、斜面或非矩形外框需另行編程。");
    }
  }
  if(state.scan.unresolved?.length||state.scan.warnings?.length)issue("原始掃描仍有未判定的幾何，請核對剖面。");
  return plan;
}
