// Three-axis, setup-local coordinates in mm. This is an independent virtual
// inspection. No result from this module is a controller or release input.
function factoryTwinSlab(p,q,lo,hi){
  let first=0,last=1;
  for(let k=0;k<lo.length;k++){
    const d=q[k]-p[k];
    if(d===0){if(p[k]<lo[k]||p[k]>hi[k])return null;continue;}
    const a=(lo[k]-p[k])/d,b=(hi[k]-p[k])/d;
    first=Math.max(first,Math.min(a,b));last=Math.min(last,Math.max(a,b));
    if(first>last)return null;
  }
  return [first,last];
}
function factoryTwinDisc(ax,ay,bx,by,x,y,r){
  const u=bx-ax,v=by-ay,h=ax-x,k=ay-y,c=h*h+k*k-r*r,a=u*u+v*v;
  if(!a)return c<=0?[0,1]:null;
  // Work in perpendicular distance units. b²−ac loses a grazing contact
  // on a long move when the two terms are both of order length^4.
  const length=Math.sqrt(a),normal=Math.abs(h*(v/length)-k*(u/length));
  const eps=32*Number.EPSILON*Math.max(1,Math.abs(h),Math.abs(k),length,r);
  if(normal>r+eps)return null;
  const mid=-(h*u+k*v)/a,half=Math.sqrt(Math.max(0,(r-normal)*(r+normal)))/length;
  const lo=Math.max(0,mid-half),hi=Math.min(1,mid+half);
  return lo<=hi?[lo,hi]:null;
}
// A swept vertical cylinder hits a box when the axial interval intersects
// the rounded rectangle in XY. The four corner circles avoid square-corner
// false contacts. Return the earliest fraction, including a grazing touch.
function factoryTwinSweep(p,q,band,box,pad=0){
  const [x,y,z]=box.min_mm,[X,Y,Z]=box.max_mm,r=band.radius+pad;
  const low=z-band.high-pad,high=Z-band.low+pad;
  const axial=factoryTwinSlab([p[2]],[q[2]],[low],[high]);
  if(!axial)return null;
  let at=Infinity;
  for(const limits of [[[x-r,y,low],[X+r,Y,high]],[[x,y-r,low],[X,Y+r,high]]]){
    const hit=factoryTwinSlab(p,q,...limits);
    if(hit)at=Math.min(at,hit[0]);
  }
  for(const i of [x,X])for(const j of [y,Y]){
    const f=factoryTwinDisc(p[0],p[1],q[0],q[1],i,j,r);
    if(f&&Math.max(axial[0],f[0])<=Math.min(axial[1],f[1]))at=Math.min(at,Math.max(axial[0],f[0]));
  }
  return at===Infinity?null:at;
}
function factoryTwinPosition(p,q,t){return p.map((x,i)=>x+t*(q[i]-x));}
function factoryTwinShift(body,vector){
  const shift=p=>p.map((x,i)=>x+vector[i]);
  return {...body,min_mm:shift(body.min_mm),max_mm:shift(body.max_mm)};
}
function factoryTwinOffset(body,tip,origin,machine){
  if(!body.frame)return [0,0,0];
  const c=machine.layout==="c_frame_table_xy";
  const f=body.frame;
  const factors=f==="spindle"?[1,1,1]:f==="x_slide"?(c?[0,1,0]:[1,0,0]):
    f==="xy_slide"?(c?[0,0,0]:[1,1,0]):c&&["base","fixed","bed"].includes(f)?[1,1,0]:[0,0,0];
  return factors.map((v,i)=>v*(tip[i]+origin[i])-origin[i]);
}
function factoryTwinBoxHit(a,b,delta,pad=0){
  return factoryTwinSlab([0,0,0],delta,
    b.min_mm.map((x,i)=>x-a.max_mm[i]-pad),b.max_mm.map((x,i)=>x-a.min_mm[i]+pad))?.[0]??null;
}
// Profiles must be supplied explicitly from the selected controller. The
// optional synchronized and independent models both assume exact stops.
function factoryRapidProfile(raw){
  const invalid=()=>{throw Error("invalid rapid profile");};
  if(raw==null)return {mode:"unknown"};
  if(typeof raw!=="object"||Array.isArray(raw)||
    !["unknown","coordinated","independent"].includes(raw.mode))invalid();
  const profile={mode:raw.mode};
  if(raw.mode==="unknown"){
    if(Object.keys(raw).length!==1)invalid();
    return profile;
  }
  if(Object.keys(raw).length!==3)invalid();
  for(const k of ["axis_velocity","axis_acceleration"]){
    const values=raw[k];
    if(!values||typeof values!=="object"||Array.isArray(values)||Object.keys(values).length!==3)invalid();
    profile[k]={};
    for(const axis of "XYZ"){
      const rate=values[axis];
      if(!Number.isFinite(rate)||rate<=0||rate>1e7)invalid();
      profile[k][axis]=rate;
    }
  }
  return profile;
}
function factoryRapidMotion(from,to,profile){
  const delta=to.map((x,i)=>x-from[i]),axes=delta.filter(Boolean).length;
  const single=(seconds,envelope=false)=>({axes,seconds,envelope,pieces:[{to,error:0}]});
  if(!axes)return single(0);
  if(profile.mode==="unknown")return single(null,axes>1);
  // Per-axis triangular/trapezoidal laws. For coordinated motion, limit
  // the common interpolation fraction by the slowest normalized rates.
  const rates=delta.map((d,k)=>[profile.axis_velocity["XYZ"[k]]/60,profile.axis_acceleration["XYZ"[k]]]);
  function law(distance,v,a){
    const ramp=Math.min(Math.sqrt(distance/a),v/a),peak=a*ramp;
    const coast=Math.max(0,distance/peak-ramp),end=ramp*2+coast;
    if(!Number.isFinite(end)||end<=0||end>1e9)throw Error("invalid rapid profile");
    return {ramp,coast,end,a,at:t=>t<=0?0:t>=end?distance:t<ramp?a*t*t/2:
      t<ramp+coast?peak*(t-ramp/2):distance-a*(end-t)**2/2};
  }
  if(profile.mode==="coordinated"||axes===1){
    const limit=k=>Math.min(...delta.map((x,i)=>x?rates[i][k]/Math.abs(x):Infinity));
    return single(law(1,limit(0),limit(1)).end);
  }
  const laws=delta.map((x,i)=>x?law(Math.abs(x),...rates[i]):null);
  const breaks=[...new Set([0,...laws.flatMap(l=>l?[l.ramp,l.ramp+l.coast,l.end]:[])])].sort((x,y)=>x-y);
  const point=t=>laws.map((l,i)=>!l||t>=l.end?to[i]:from[i]+Math.sign(delta[i])*l.at(t));
  const pieces=[];
  for(let i=1;i<breaks.length;i++){
    const start=breaks[i-1],end=breaks[i],dt=end-start;
    // Linear interpolation error of a constant-acceleration interval is
    // bounded by |a| dt² / 8 in 3D. Dilate every sweep by that bound.
    const a=Math.hypot(...laws.map(l=>l&&start<l.end&&(start<l.ramp||end>l.ramp+l.coast)?l.a:0));
    const n=Math.max(1,Math.ceil(dt*Math.sqrt(a/.08)));
    if(pieces.length+n>65000)throw Error("simulation limit");
    for(let j=1;j<=n;j++)pieces.push({to:point(j===n?end:start+dt*j/n),error:a*(dt/n)**2/8});
  }
  return {axes,seconds:breaks.at(-1),envelope:false,pieces};
}
// A monotone but otherwise unknown path can traverse any coordinate-wise
// combination of the endpoints. Do not infer a straight-line controller.
function factoryRapidRange(box,delta){
  return {...box,min_mm:box.min_mm.map((x,i)=>x+Math.min(0,delta[i])),
    max_mm:box.max_mm.map((x,i)=>x+Math.max(0,delta[i]))};
}
function factoryRapidSweep(p,q,band,box,pad,envelope){
  return envelope?factoryTwinSweep(p,p,band,factoryRapidRange(box,p.map((x,k)=>x-q[k])),pad):
    factoryTwinSweep(p,q,band,box,pad);
}
// Conservative lower bound on simultaneous radial and axial clearance,
// restricted to the tool assembly against fixtures and machine bodies.
function factoryRapidClearance(p,q,band,box,tol,envelope,best){
  const sep=k=>Math.max(0,box.min_mm[k]-Math.max(p[k],q[k]),Math.min(p[k],q[k])-box.max_mm[k]);
  let low=Math.max(0,Math.hypot(sep(0),sep(1))-band.radius-tol,
    box.min_mm[2]-Math.max(p[2],q[2])-band.high-tol,Math.min(p[2],q[2])+band.low-box.max_mm[2]-tol);
  if(low>=best)return null;
  const sweep=d=>factoryRapidSweep(p,q,band,box,d+tol,envelope)!=null;
  if(sweep(low))return low;
  let high=Math.min(best,low+Math.hypot(...p.map((v,i)=>v-q[i]))+1e-6);
  if(!sweep(high))return null;
  for(let i=0;i<36&&high-low>.0001;i++){
    const mid=(low+high)/2;
    if(sweep(mid))high=mid;else low=mid;
  }
  return low;
}
function factoryTwinBands(tool,machine,gaps){
  const dim=(value,fallback)=>{
    if(Number.isFinite(value)&&value>0&&value<=10000)return value;
    if(!fallback)throw Error("invalid tool");
    gaps.add("tool");return fallback;
  };
  const d=dim(tool.diameter??tool.diameter_mm),f=dim(tool.flute??tool.flute_mm,d*2);
  const s=dim(tool.stickout??tool.stickout_mm,f+d);
  const h=dim(tool.holder_diameter_mm,Math.max(28,d*1.6)),l=dim(tool.holder_length_mm,48);
  const step=tool.holder_front_step,front=step?dim(step.length_mm):0;
  if(s<f||front>=l)throw Error("invalid tool");
  const bands=[];
  const band=(id,low,high,radius)=>{if(high>low)bands.push({id,low,high,radius});};
  band("cutter",0,f,d/2);
  if(s>f)band("shank",f,s,dim(tool.shank_diameter_mm,d)/2);
  if(front)band("holder",s,s+front,dim(step.diameter_mm)/2);
  band("holder",s+front,s+l,h/2);
  const head=machine.spindle_head;
  if(head?.enabled!==false&&head?.sections?.length){
    if(head.axis&&!["Z","+Z"].includes(head.axis)||head.rotation_deg?.some((v,i)=>i<2&&v!==0))
      throw Error("unsupported spindle");
    // Bound offset or non-circular sections by a coaxial cylinder.
    let z=s+l+(head.setback_mm??0);
    if(!Number.isFinite(z)||z<s+l||head.sections.length>32)throw Error("invalid spindle");
    for(const section of head.sections){
      const [x,y]=section.size_mm.map(v=>dim(v)/2),offset=Math.hypot(...(section.offset_mm??[0,0]));
      if(!Number.isFinite(y)||!Number.isFinite(offset))throw Error("invalid spindle");
      if(section.shape!=="round"||x!==y||offset)gaps.add("round");
      const length=dim(section.length_mm);
      band("spindle",z,z+length,offset+(section.shape==="round"?Math.max(x,y):Math.hypot(x,y)));
      z+=length;
    }
  }else if(!machine.bodies?.some(b=>b.frame==="spindle")){
    gaps.add("spindle");band("spindle",s+l,s+l+96,Math.max(38,h*.8));
  }
  if(tool.role==="drill"||tool.corner_radius_mm||tool.cutter_type==="tap"||tool.holder_chamfer_mm)gaps.add("shape");
  return bands;
}

// Each column has two surfaces. B flips about X, addressing the very same
// stock columns without copying or mirroring earlier cuts a second time.
function factoryTwinBlank(bounds){
  const {width:w,height:h,thickness:t,allowance:a=0}=bounds;
  if(![w,h,t].every(x=>Number.isFinite(x)&&x>0&&x<=10000)||
    !Number.isFinite(a)||a<0||a>10000)throw Error("invalid blank");
  const pitch=Math.max((w+2*a)/150,(h+2*a)/150,.15);
  const nx=Math.ceil((w+2*a)/pitch),ny=Math.ceil((h+2*a)/pitch);
  const dx=(w+2*a)/nx,dy=(h+2*a)/ny;
  return {w,h,t,a,nx,ny,dx,dy,area:dx*dy,initial:(w+2*a)*(h+2*a)*(t+2*a)};
}
function factoryTwinStock(grid){
  const {nx,ny,a,t}=grid;
  return {top:new Float64Array(nx*ny).fill(a),base:new Float64Array(nx*ny).fill(-t-a)};
}
function factoryTwinStockAt(run,index){
  const stock=factoryTwinStock(run.grid);
  for(let i=0;i<=index&&i<run.steps.length;i++){
    const {side,changes}=run.steps[i],layer=side==="B"?stock.base:stock.top;
    for(let k=0;k<changes.length;k+=2)layer[changes[k]]=changes[k+1];
  }
  return stock;
}
function factoryTwinRun(input){
  const {machine={},paths,tools,origins={},fixtures={},warning=1}=input;
  if(machine.model&&machine.model!=="xyz")throw Error("unsupported machine");
  if(!paths?.length||!tools?.length||!Number.isFinite(warning)||warning<0)throw Error("invalid plan");
  const grid=factoryTwinBlank(input.bounds),{w,h,t,a,nx,ny,dx,dy,area,initial}=grid;
  const stock=factoryTwinStock(grid),gaps=new Set(["grid","threeAxis",...(input.gaps??[])]);
  const steps=[],issues=[],bodies={},library=new Map();
  const profile=factoryRapidProfile(input.rapid);
  const rapid={mode:profile.mode,moves:0,multi_axis:0,segments:0,unknown:0,partial_cells:0,seconds:profile.mode==="unknown"?null:0};
  let nearest=null;
  const vec=v=>Array.isArray(v)&&v.length>=3&&v.slice(0,3).every(x=>Number.isFinite(x)&&Math.abs(x)<=1e6);
  const sub=(p,q)=>p.map((v,i)=>v-q[i]);
  const validBox=b=>b&&vec(b.min_mm)&&vec(b.max_mm)&&b.min_mm.length===3&&b.max_mm.length===3&&
    b.max_mm.every((v,i)=>v>b.min_mm[i]);
  for(const tool of tools){
    if(!tool.id||library.has(tool.id))throw Error("invalid tool");
    library.set(tool.id,tool);
  }
  const limits=machine.limits;
  const travel=Array.isArray(limits)&&limits.length>=3&&limits.slice(0,3)
    .every(pair=>Array.isArray(pair)&&Number.isFinite(pair[0])&&Number.isFinite(pair[1])&&pair[0]<pair[1]);
  if(!travel)gaps.add("limits");
  if(!machine.bodies?.length)gaps.add("machine");
  if(machine.bodies?.some(b=>b.convex_vertices_mm))gaps.add("boxes");
  if(!machine.tool_changer)gaps.add("changer");
  let removed=0,last=null,checks=0,updates=0,issueCount=0,bodyChecks=0;
  const change=machine.tool_changer;
  for(const path of paths){
    const {side,tool,id,moves}=path;
    if(!["A","B"].includes(side)||!library.has(tool)||!moves?.length)throw Error("invalid path");
    const origin=origins[side]??[0,0,0];
    if(!vec(origin))throw Error("invalid origin");
    if(!origins[side])gaps.add("origin");
    const bands=factoryTwinBands(library.get(tool),machine,gaps);
    const voxels=input.voxels?.[side];
    const flip=side==="B";
    if(!bodies[side]){
      const fixed=fixtures[side]??[];
      if(!fixed.length)gaps.add("fixture");
      const all=[...fixed,...(machine.bodies??[])];
      if(all.length>160||all.some(b=>!validBox(b)))throw Error("invalid body");
      if(!all.some(b=>b.frame==="table"&&/table|platen|bed/i.test(b.id))){
        const floor=Math.min(-t-a-12,...fixed.map(b=>b.min_mm[2]));
        all.push({id:"table",kind:"table",min_mm:[-w*.52,-h*.55,floor-18],max_mm:[w*1.52,h*1.55,floor]});
        gaps.add("table");
      }
      bodies[side]=all;
    }
    const solids=bodies[side];
    const pairs=[];
    for(const [i,one] of solids.entries())for(let j=0;j<i;j++){
      const two=solids[j];
      if(one.frame===two.frame)continue;
      if(one.frame==="spindle"||two.frame==="spindle"||(machine.collision_pairs??[]).some(pair=>
        pair.includes(one.id)&&pair.includes(two.id)))pairs.push([i,j]);
    }
    function segment(from,to,motion,move){
      bodyChecks+=pairs.length+solids.length*bands.length;
      if(steps.length>=65000||bodyChecks>2500000)throw Error("simulation limit");
      const index=steps.length,changes=[],events=[];
      const previous=removed;
      const tol=move.error_mm??0;
      if(!Number.isFinite(tol)||tol<0||tol>.010001)throw Error("invalid arc");
      const uncertain=move.envelope===true;
      const step={index,from,to,side,tool,id,motion,bands,changes,origin,line:move.nc_line,stage:path.stage,envelope:uncertain};
      const record=(at,kind,component,body,partial=false)=>{
        if(at==null||at<0||at>1)return;
        events.push({index,at,kind,component,body,tip:factoryTwinPosition(from,to,at),partial,envelope:uncertain});
      };
      const low=Math.min(from[2],to[2]),changeTool=motion==="change";
      if(travel)for(let axis=0;axis<3;axis++){
        const pad=axis===2?0:tol;
        const min=limits[axis][0]+pad,max=limits[axis][1]-pad,start=from[axis]+origin[axis],end=to[axis]+origin[axis];
        if(start<min||start>max||end<min||end>max)record(start<min||start>max?0:
          ((end>max?max:min)-start)/(end-start),"travel","XYZ"[axis],"limit");
      }
      if(changeTool){
        if(low<a+warning||machine.park&&machine.park.slice(0,3).some((x,i)=>Math.abs(x-from[i]-origin[i])>.001))
          record(0,"change","cutter","park");
        if(!machine.park)gaps.add("park");
      }else if(["rapid","retract","link"].includes(motion)&&low<a+warning&&
        Math.hypot(from[0]-to[0],from[1]-to[1])>1e-7)
        record(0,motion==="retract"?"retract":"rapid","cutter","plane");
      const shifted=solids.map(b=>{
        const offset=factoryTwinOffset(b,from,origin,machine);
        return {box:factoryTwinShift(b,offset),delta:sub(factoryTwinOffset(b,to,origin,machine),offset)};
      });
      const movement=sub(to,from);
      for(const {box,delta} of shifted){
        if(box.frame==="spindle")continue;
        const end=sub(to,delta);
        for(const b of bands){
          const contact=factoryRapidSweep(from,end,b,box,tol,uncertain);
          if(contact!=null)record(contact,"collision",b.id,box.id);
          else if(warning>0)record(factoryRapidSweep(from,end,b,box,warning+tol,uncertain),"near",b.id,box.id);
          if(nearest?.clearance_mm!==0){
            const clearance_mm=contact!=null?0:factoryRapidClearance(from,end,b,box,tol,uncertain,nearest?.clearance_mm??Infinity);
            if(clearance_mm!==null)nearest={segment:index+1,line:move.nc_line||null,side,op:id,tool,
              component:b.id,body:box.id,clearance_mm,envelope:uncertain};
          }
        }
      }
      const boxCheck=(one,two,delta)=>uncertain?factoryTwinBoxHit(factoryRapidRange(one,delta),two,[0,0,0],tol):
        factoryTwinBoxHit(one,two,delta,tol);
      for(const [i,j] of pairs){
        const u=shifted[i],v=shifted[j];
        record(boxCheck(u.box,v.box,sub(u.delta,v.delta)),"collision",u.box.id,v.box.id);
      }
      const envelope=voxels?.envelope??{id:"stock",min_mm:[-a,-a,-t-a],max_mm:[w+a,h+a,a]};
      for(const u of shifted)if(u.box.frame==="spindle")
        record(boxCheck(u.box,envelope,u.delta),"collision",u.box.id,"stock");
      if(changeTool&&change){
        if(!validBox(change)||!(change.path_mm?.length>=2&&change.path_mm.length<=65&&change.path_mm.every(vec)))
          throw Error("invalid changer");
        for(let k=1;k<change.path_mm.length;k++){
          const offs=factoryTwinOffset({frame:"fixed"},from,origin,machine);
          const box=factoryTwinShift(change,change.path_mm[k-1].map((x,i)=>x+offs[i]));
          const dir=sub(change.path_mm[k],change.path_mm[k-1]);
          for(const target of [envelope,...shifted.map(s=>s.box)]){
            const hit=factoryTwinBoxHit(box,target,dir);
            if(hit!=null)record((k-1+hit)/(change.path_mm.length-1),"change","arm",target.id);
          }
        }
      }
      // Evaluate actual material remaining at this step, never the original
      // top alone. A rapid is a check only and cannot remove stock.
      for(const band of [...bands].reverse()){
        const cut=band.id==="cutter"&&motion==="cut";
        if(voxels&&!cut){
          const hit=voxels.contact(from,to,band,tol,library.get(tool),uncertain);
          if(hit?.partial)rapid.partial_cells++;
          if(hit)record(hit.at,hit.near?"near":band.id==="cutter"?"rapidStock":"collision",band.id,"stock",!!hit.partial);
          continue;
        }
        if(low+band.low>a||Math.max(from[2],to[2])+band.high< -t-a)continue;
        const r=band.radius;
        if(r<Math.hypot(dx,dy)*.5)gaps.add("fine");
        const lo=(k,d)=>Math.max(0,Math.floor((Math.min(from[k],to[k])-r+a)/d));
        const hi=(k,d,n)=>Math.min(n-1,Math.floor((Math.max(from[k],to[k])+r+a)/d));
        const i0=lo(0,dx),i1=hi(0,dx,nx),j0=lo(1,dy),j1=hi(1,dy,ny);
        checks+=Math.max(0,i1-i0+1)*Math.max(0,j1-j0+1);
        if(checks>32000000)throw Error("simulation limit");
        let earliest=Infinity;
        for(let j=j0;j<=j1;j++)for(let i=i0;i<=i1;i++){
          const n=(flip?ny-j-1:j)*nx+i,top=flip?-t-stock.base[n]:stock.top[n],
            base=flip?-t-stock.top[n]:stock.base[n];
          if(top-base<1e-8||low+band.low>=top-1e-8)continue;
          const interval=factoryTwinDisc(from[0],from[1],to[0],to[1],(i+.5)*dx-a,(j+.5)*dy-a,r);
          if(!interval)continue;
          const z=from[2]+movement[2]*(movement[2]<0?interval[1]:interval[0]);
          if(cut){
            const upper=from[2]+movement[2]*(movement[2]<0?interval[0]:interval[1])+band.high;
            if(upper<=base)continue;
            const floor=Math.max(base,z);
            if(floor>=top-1e-8)continue;
            const value=flip?-t-floor:floor;
            (flip?stock.base:stock.top)[n]=value;
            changes.push(n,value);removed+=(top-floor)*area;
            if(++updates>1800000)throw Error("simulation limit");
          }else{
            const overlap=factoryTwinSlab([from[2]],[to[2]],[base-band.high+1e-8],[top-band.low-1e-8]);
            if(overlap&&Math.max(overlap[0],interval[0])<=Math.min(overlap[1],interval[1]))
              earliest=Math.min(earliest,Math.max(overlap[0],interval[0]));
          }
        }
        if(earliest<Infinity)record(earliest,band.id==="cutter"?"rapidStock":"collision",band.id,"stock");
      }
      if(motion==="flip")step.pause=true;
      if(voxels&&move.final&&motion!=="link"&&motion!=="change")voxels.advance(move.sample);
      if(events.length){
        // Report contact before a proximity indication from the same pass.
        const rank=e=>e.kind==="near"?2:["retract","rapid"].includes(e.kind)?1:0;
        events.sort((a,b)=>rank(a)-rank(b)||a.at-b.at);
        step.hit=events[0];issueCount++;
        if(issues.length<300)issues.push(step.hit);
      }
      step.before=previous;step.removed=Math.min(initial,removed);
      steps.push(step);
    }
    for(const [i,move] of moves.entries()){
      const p=[move.x,move.y,move.z];
      if(!vec(p))throw Error("invalid motion");
      if(!i){
        if(!last||last.side!==side)segment(p,p,last?"flip":"start",move);
        else{
          if(last.tool!==tool)segment(last.to,last.to,"change",move);
          if(last.to.some((v,k)=>Math.abs(v-p[k])>1e-8)){
            gaps.add("link");segment(last.to,p,"link",move);
          }
        }
      }else{
        const kind=move.reverse?"retract":move.rapid===false?"cut":move.rapid===true?
          (move.z>last.to[2]?"retract":"rapid"):null;
        if(!kind)throw Error("invalid motion");
        if(move.rapid===true&&!move.reverse&&!move.feedReturn){
          const trajectory=factoryRapidMotion(last.to,p,profile);
          if(trajectory.axes){
            if(input.stats&&!move.nc_line)gaps.add("rapidLine");
            rapid.moves++;
            rapid.segments+=trajectory.pieces.length;
            if(trajectory.axes>1)rapid.multi_axis++;
            if(trajectory.envelope){rapid.unknown++;gaps.add("rapidEnvelope");}
            if(rapid.seconds!==null)rapid.seconds+=trajectory.seconds;
          }
          let from=last.to;
          for(const part of trajectory.pieces){
            segment(from,part.to,kind,{...move,error_mm:(move.error_mm??0)+part.error,
              envelope:trajectory.envelope,final:!!move.final&&part===trajectory.pieces.at(-1)});
            from=part.to;
          }
        }else segment(last.to,p,kind,move);
      }
      last={to:p,side,tool};
    }
  }
  if(!steps.length)throw Error("invalid plan");
  for(const model of Object.values(input.voxels??{}))model.complete();
  return {steps,issues,first:issues[0]??null,issueCount,grid,initial,bodies,machine,gaps:[...gaps],rapid,nearest,
    remaining:Math.max(0,initial-removed),removed:Math.min(initial,removed),virtualOnly:true,
    nc:input.stats?{...input.stats,pitch:Math.max(...Object.values(input.voxels).map(v=>v.pitch))}:null};
}

// Keep the trial path and the NC readback as two distinct data sources.
// Never substitute one when loading or validating the other failed.
function factoryTwinTrace(trace,program,stats={},strict=false){
  const paths=[],side=program.id;
  let path,previous;
  if(!Array.isArray(trace)||!trace.length||trace.length>65000)throw Error("empty trace");
  const parsed=factoryTwinNC(program.nc??"");
  const methods=new Map((program.ops??[]).map(op=>[op.id,op.method]));
  const seen=new Set();
  for(const [sample,row] of trace.entries()){
    if(!Array.isArray(row.q)||![3,5].includes(row.q.length)||row.q.some(v=>!Number.isFinite(v))||
      row.q.slice(3).some(v=>v!==0)||row.rtcp_tolerance_mm)throw Error("unsupported machine");
    if(strict&&(!row.op||!row.tool||!Number.isSafeInteger(row.nc_line)||row.nc_line<0||
      row.nc_line>parsed.length||!methods.has(row.op)))throw Error("invalid trace");
    if(row.kind==="begin"){
      if(strict&&seen.has(row.op))throw Error("invalid trace");
      seen.add(row.op);
      path={id:row.op,tool:row.tool,side,stage:"nc",moves:[]};
      paths.push(path);
      previous=null;
      if(["spot","drill","peck","tap"].includes(methods.get(row.op)))stats.cycles=(stats.cycles??0)+1;
    }
    if(!path||path.id!==row.op||path.tool!==row.tool)throw Error("invalid trace");
    const [x,y,z]=row.q.slice(0,3).map((v,i)=>v-program.origin_mm[i]);
    const reverse=row.kind==="sync_reverse";
    const rapid=reverse||["begin","rapid","retract","approach","escape","park"].includes(row.kind);
    if(!rapid&&!["cut","entry"].includes(row.kind))throw Error("unsupported motion");
    const point={x,y,z,rapid,reverse,nc_line:row.nc_line,final:true,sample};
    const block=parsed.byLine.get(row.nc_line);
    if(rapid&&block?.feed)point.feedReturn=true;
    if(block?.arc){
      if(!previous||row.kind!=="cut")throw Error("invalid arc");
      if(!block.curve){
        let count=1;
        while(trace[sample+count]?.nc_line===row.nc_line)count++;
        block.curve=factoryTwinArc(previous,block.words,count);
        block.start=sample;
        stats.arcs=(stats.arcs??0)+1;
        if(block.curve.helical)stats.helices=(stats.helices??0)+1;
      }
      if((stats.resolved??0)+block.curve.parts>65000)throw Error("simulation limit");
      for(const position of block.curve.section(sample-block.start,point))path.moves.push(position);
      stats.resolved=(stats.resolved??0)+block.curve.parts;
    }else{
      if(row.arc_tolerance_mm)throw Error("invalid arc");
      if(strict&&(!rapid||reverse||row.kind==="retract")&&!row.nc_line&&
        (!previous||Math.hypot(previous.x-x,previous.y-y,previous.z-z)>1e-8))throw Error("invalid trace");
      if(reverse){
        const down=trace[sample-1],entry=trace[sample-2];
        if(!entry||!previous||down.kind!=="cut"||down.nc_line!==row.nc_line||!down.spindle_sync||
          !row.spindle_sync||down.spindle_sync.direction!==-row.spindle_sync.direction||
          !(row.spindle_sync.lead_mm>0)||row.spindle_sync.lead_mm!==down.spindle_sync.lead_mm||
          !entry.q.every((v,i)=>Math.abs(v-row.q[i])<1e-6))throw Error("unsupported cycle");
      }
      if(block?.cycle&&!block.done){
        if(!previous)throw Error("unsupported cycle");
        let n=1;
        while(trace[sample+n]?.nc_line===row.nc_line)n++;
        factoryTwinCycle(previous,block,trace.slice(sample,sample+n),program.origin_mm);
        block.done=true;stats.canned=(stats.canned??0)+1;
      }
      stats.resolved=(stats.resolved??0)+1;
      if(stats.resolved>65000)throw Error("simulation limit");
      path.moves.push(point);
    }
    previous=point;
  }
  if(strict&&(seen.size!==methods.size||paths.some(p=>p.moves.length<2)))throw Error("incomplete readback");
  for(const b of parsed.byLine.values()){
    if(b.arc&&!b.curve)throw Error("invalid arc");
    if(b.cycle&&!b.done)throw Error("unsupported cycle");
  }
  return paths;
}
async function factoryTwinReadback(result,strict=false){
  if(strict)result=await factoryTwinValidate(result);
  const {project,programs}=result,paths=[],fixtures={},origins={},voxels={},stats={};
  if(!result.verified||!programs?.length)throw Error("no readback");
  let stock=project.milling_stock;
  for(const program of programs){
    const {id,nc,origin_mm}=program;
    if(!program.verified||!nc||!program.nc_sha256||!origin_mm)throw Error("invalid program");
    const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(nc));
    if(Array.from(new Uint8Array(digest),x=>x.toString(16).padStart(2,"0")).join("")!==program.nc_sha256)
      throw Error("changed program");
    const setup=project.setups.find(s=>s.id===id);
    const single={...project,setups:[setup],operations:project.operations.filter(o=>o.setup===id)};
    if(stock){
      const corners=Array.from({length:8},(_,k)=>modelToSetup(setup,setupToModel(stock,
        [0,1,2].map(i=>stock.bounds_mm[(k>>i)&1][i]))));
      const limit=f=>[0,1,2].map(i=>f(...corners.map(c=>c[i])));
      single.inspection_stock={...project.inspection_stock,min_mm:limit(Math.min),max_mm:limit(Math.max)};
      single.milling_stock=stock;
    }
    const previous=stock;
    const exact=strict&&(!!stock||single.inspection_stock?.pitch_mm!=null);
    const replay=await engineCall("replay-nc",{project:single,nc,...(exact?{fine_preview:true}:{})});
    stock=replay.milling_replay?.remaining;
    if(!stock||replay.readback?.verification!=="part_machine_word_readback"||
      replay.readback.lines!==program.lines||replay.milling_replay_error)throw Error("incomplete readback");
    const trace=replay.plan?.trace;
    paths.push(...factoryTwinTrace(trace,program,stats,strict));
    if(strict){
      voxels[id]=factoryTwinVoxels(replay.milling_replay,setup,trace,previous);
      stats.samples=(stats.samples??0)+trace.length;
    }
    fixtures[id]=program.guard?.bodies??[];
    origins[id]=origin_mm;
  }
  if(strict&&(result.trace_samples!==stats.samples||!factoryTwinSameStock(result.stock,stock)))
    throw Error("invalid stock");
  return {paths,tools:project.tools,machine:project.machine,fixtures,origins,voxels,stats};
}
// Deliberately synthetic gantry geometry. Never reuse it for real inputs.
function factoryTwinDemoMachine(machine){
  const body=(id,frame,min_mm,max_mm,kind)=>({id,frame,min_mm,max_mm,kind});
  return {...machine,layout:"c_frame_table_xy",limits:[[-100,100],[-75,75],[-40,35]],
    spindle_head:{sections:[
      {shape:"round",size_mm:[44,44],length_mm:18},
      {shape:"round",size_mm:[58,58],length_mm:38}
    ]},
    bodies:[
      body("table","table",[-138,-95,-96],[138,95,-73.5],"table"),
      body("bed","fixed",[-161,-146,-154],[161,212,-116],"base"),
      body("column","fixed",[-63,149,-116],[63,211,210],"post"),
      body("rail-left","x_slide",[-87,-143,-116],[-73,143,-96],"rail"),
      body("rail-right","x_slide",[73,-143,-116],[87,143,-96],"rail"),
      body("ram","spindle",[-32,-31,104],[32,31,175],"post"),
      body("saddle","spindle",[-32,31,111],[32,148,175],"base")
    ]};
}
function factoryTwinDemoFixtures(side){
  const offset=side==="A"?1.5:0,base=-57-offset;
  const body=(id,kind,min_mm,max_mm)=>({id,kind,min_mm,max_mm});
  const boxes=[
    body("vise-base","base",[-10,-22,base-15],[130,102,base]),
    body("jaw-low","jaw",[-4,-18,base],[124,-offset,-17-offset]),
    body("jaw-high","jaw",[-4,80+offset,base],[124,98,-17-offset]),
    body("parallel-low","parallel",[5,-offset,base],[115,6-offset,-20-offset]),
    body("parallel-high","parallel",[5,74+offset,base],[115,80+offset,-20-offset])
  ];
  // Deliberate interference for the independent training case only.
  if(side==="A")boxes.push(body("C1","clamp",[64,-14,-17],[80,-3,3]));
  return boxes;
}
async function factoryTwinInput(state,mode){
  const demo=mode==="demo",gaps=[],guard=state.guard;
  let input,project;
  if(mode==="nc"){
    const result=state.plans[state.choice].result;
    input=await factoryTwinReadback(result,true);
    project=result.project;
    const [lo,hi]=state.cad.bounds_mm;
    const [width,height,thickness]=hi.map((x,i)=>x-lo[i]);
    input.bounds={width,height,thickness,allowance:result.blank?.allowance??0};
    if(result.blockers?.length||result.virtual_tools?.length)gaps.push("review");
  }else{
    const plan=factoryMachiningPlan(state);
    if(!plan.paths?.length)throw Error("no paths");
    if(plan.issues?.length)gaps.push("partial");
    project=state.source;
    const fixtures={},origins={};
    for(const side of new Set(plan.paths.map(p=>p.side))){
      if(demo){
        origins[side]=[-60,-40,0];
        fixtures[side]=factoryTwinDemoFixtures(side);
        continue;
      }
      origins[side]=project.setups?.find(s=>s.id===side)?.origin_mm;
      const blank=state.blank?.kind==="box"?factoryStockRecord(state):null;
      if(guard){
        const built=await engineCall("factory-fixture",{side,blank,guard});
        fixtures[side]=built.bodies;
      }
    }
    input={...plan,fixtures,origins,machine:demo?factoryTwinDemoMachine(project.machine):project.machine};
  }
  const objects=project.scene_objects?.filter(o=>o.role==="fixture")??[];
  if(objects.length){
    for(const side of new Set(input.paths.map(p=>p.side))){
      const setup=(mode==="nc"?project.setups:state.scan?.setups)?.find(s=>s.id===side);
      if(!setup||typeof nativeSceneBounds!=="function")throw Error("invalid body");
      const boxes=nativeSceneBounds(project,setup).map(([min_mm,max_mm],i)=>({
        id:objects[i].id,kind:"clamp",min_mm,max_mm
      }));
      input.fixtures[side]=[...(input.fixtures[side]??[]),...boxes];
    }
    gaps.push("boxes");
  }
  if(project.milling_stock||state.blank?.kind!=="box")gaps.push("envelope");
  if(demo||state.vise?.assumed)gaps.push("assumed");
  return {...input,warning:guard?.warning_mm??1,gaps,rapid:state.rapid};
}

// An NC preview uses actual in-process stock. Z in the display height map
// may be approximate, but it never determines an NC stock contact.
function factoryTwinVoxels(replay,setup,trace,previous){
  const {initial:s,remaining:end,events}=replay;
  const invalid=()=>{throw Error("invalid stock");};
  const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  const vector=a=>Array.isArray(a)&&a.length===3&&a.every(x=>Number.isFinite(x)&&Math.abs(x)<=1e6);
  const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
  function axes(frame){
    const r=frame?.model_axes;
    if(!vector(frame?.model_origin_mm)||!Array.isArray(r)||r.length!==3||!r.every(vector)||
      r.some((a,i)=>r.some((b,j)=>Math.abs(dot(a,b)-Number(i===j))>1e-7)))invalid();
    const [a,b,z]=r;
    if(dot(z,[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]])<.999999)invalid();
  }
  axes(s);axes(setup);
  for(const key of ["shape","bounds_mm","model_origin_mm","model_axes"])
    if(!equal(s[key],end?.[key])||previous&&!equal(previous[key],s[key]))invalid();
  if(previous&&!equal(previous.occupied,s.occupied))invalid();
  if(!Array.isArray(s.shape)||s.shape.length!==3||s.shape.some(n=>!Number.isSafeInteger(n)||n<1)||
    !Array.isArray(s.bounds_mm)||s.bounds_mm.length!==2||!s.bounds_mm.every(vector))invalid();
  const [nx,ny,nz]=s.shape,stride=nx*ny,size=stride*nz;
  if(size>1500000)throw Error("simulation limit");
  const [low,high]=s.bounds_mm;
  const d=low.map((x,k)=>(high[k]-x)/s.shape[k]);
  if(d.some(x=>x<1e-7))invalid();
  const occupied=new Uint8Array(size);
  function runs(pairs,visit){
    if(!Array.isArray(pairs)||pairs.length%2||pairs.length>2*size)invalid();
    let last=0;
    for(let p=0;p<pairs.length;p+=2){
      const start=pairs[p],finish=pairs[p+1];
      if(!Number.isInteger(start)||!Number.isInteger(finish)||start<last||finish<=start||finish>size)invalid();
      visit(start,finish);last=finish;
    }
  }
  if(!s.occupied?.length||!Array.isArray(events)||events.length>trace.length)invalid();
  runs(s.occupied,(a,b)=>occupied.fill(1,a,b));
  let last=0;
  for(const event of events){
    const i=event?.[0];
    if(!Number.isInteger(i)||i<=last||i>=trace.length||!["entry","cut"].includes(trace[i].kind))invalid();
    last=i;
  }
  const start=modelToSetup(setup,setupToModel(s,low));
  // R maps stock-local distances into the current setup. A/B reversal and
  // arbitrary right-handed stock frames use the same transformed voxel grid.
  const R=setup.model_axes.map(axis=>s.model_axes.map(v=>dot(axis,v)));
  const ext=high.map((x,i)=>x-low[i]);
  const reach=R.map(r=>r.reduce((sum,v,i)=>sum+Math.abs(v)*d[i]/2,0));
  const face=f=>R.map((r,k)=>start[k]+r.reduce((sum,v,i)=>sum+f(0,v*ext[i]),0));
  const envelope={id:"stock",min_mm:face(Math.min),max_mm:face(Math.max)};
  let cursor=0,visits=0,removed=0;
  function advance(sample){
    const event=events[cursor];
    if(!event)return;
    if(event[0]<sample)invalid();
    if(event[0]!==sample)return;
    runs(event[1],(a,b)=>{
      if(occupied.subarray(a,b).includes(0))invalid();
      occupied.fill(0,a,b);removed+=b-a;
    });
    cursor++;
  }
  function complete(){
    if(cursor!==events.length||!removed)invalid();
    let count=0;
    runs(end.occupied,(a,b)=>{
      if(occupied.subarray(a,b).includes(0))invalid();
      count+=b-a;
    });
    if(count!==occupied.reduce((sum,v)=>sum+v,0))invalid();
  }
  function contact(from,to,band,tol,tool,uncertain=false){
    const cutter=band.id==="cutter",r=band.radius+tol;
    if(factoryRapidSweep(from,to,band,envelope,tol,uncertain)==null)return null;
    const lo=[0,1,2].map(k=>Math.min(from[k],to[k])+(k===2?band.low-tol:-r)-start[k]);
    const hi=[0,1,2].map(k=>Math.max(from[k],to[k])+(k===2?band.high+tol:r)-start[k]);
    function bound(k,f){
      return (f(R[0][k]*lo[0],R[0][k]*hi[0])+f(R[1][k]*lo[1],R[1][k]*hi[1])+
        f(R[2][k]*lo[2],R[2][k]*hi[2]))/d[k];
    }
    const [i0,j0,k0]=s.shape.map((_,k)=>Math.max(0,Math.floor(bound(k,Math.min)-1e-7)));
    const [i1,j1,k1]=s.shape.map((n,k)=>Math.min(n-1,Math.floor(bound(k,Math.max)+1e-7)));
    visits+=Math.max(0,i1-i0+1)*Math.max(0,j1-j0+1)*Math.max(0,k1-k0+1);
    if(visits>12000000)throw Error("simulation limit");
    let first=Infinity,near=Infinity;
    const vertical=from[0]===to[0]&&from[1]===to[1];
    for(let k=k0;k<=k1;k++)for(let j=j0;j<=j1;j++)for(let i=i0;i<=i1;i++){
      if(!occupied[k*stride+j*nx+i])continue;
      const x=(i+.5)*d[0],y=(j+.5)*d[1],z=(k+.5)*d[2];
      const u=start[0]+R[0][0]*x+R[0][1]*y+R[0][2]*z;
      const v=start[1]+R[1][0]*x+R[1][1]*y+R[1][2]*z;
      const w=start[2]+R[2][0]*x+R[2][1]*y+R[2][2]*z;
      const radial=factoryTwinDisc(from[0],from[1],to[0],to[1],u,v,r);
      if(radial){
        const radius=Math.hypot(u-from[0],v-from[1]);
        const cone=cutter&&vertical&&tool.role==="drill"?radius/Math.tan((tool.point_angle_deg??118)*Math.PI/360):0;
        if(!Number.isFinite(cone)||cone<0)invalid();
        const axial=factoryTwinSlab([from[2]],[to[2]],[w-band.high-tol],[w-band.low+tol-cone]);
        if(axial&&Math.max(radial[0],axial[0])<=Math.min(radial[1],axial[1]))
          first=Math.min(first,Math.max(radial[0],axial[0]));
      }
      // A center miss is insufficient on rapids. Keep a conservative
      // enclosing box for partially intersected cells, including on side B.
      // An upward pull-off that only shares the top face of a layer causes
      // no penetration. Any nonzero overlap still needs inspection.
      if(first===Infinity&&!(cutter&&vertical&&to[2]>from[2]&&from[2]+band.low-tol>=w+reach[2])){
        const box={min_mm:[u-reach[0],v-reach[1],w-reach[2]],max_mm:[u+reach[0],v+reach[1],w+reach[2]]};
        const at=factoryRapidSweep(from,to,band,box,tol,uncertain);
        if(at!=null)near=Math.min(near,at);
      }
    }
    return first<Infinity?{at:first}:near<Infinity?{at:near,near:true,partial:cutter}:null;
  }
  return {envelope,advance,complete,contact,pitch:Math.max(...d),cells:size};
}

// The native word readback remains authoritative. Only subdivide verified
// G17 I/J moves, never infer a missing NC block or execute controller macros.
function factoryTwinNC(nc){
  const lines=nc.split(/\r?\n/),byLine=new Map();
  if(lines.length>300000||nc.length>20000000)throw Error("simulation limit");
  let initial=true;
  for(const [i,source] of lines.entries()){
    const line=source.replace(/\([^()]*\)/g," ").split(";")[0].toUpperCase();
    const words={},codes=[];
    let repeated=false;
    for(const token of line.matchAll(/([A-Z])\s*([+-]?(?:\d+\.?\d*|\.\d+))/g)){
      const key=token[1],value=Number(token[2]);
      if(!Number.isFinite(value))throw Error("invalid trace");
      if(key==="G")codes.push(value);
      else if(key!=="N"){
        if(Object.hasOwn(words,key))repeated=true;
        words[key]=value;
      }
    }
    if(codes.some(g=>[18,19,20,41,42,43.4,43.5,90.1,91].includes(g))||
      ["A","B","C"].some(k=>Object.hasOwn(words,k)))throw Error("unsupported machine");
    if(codes.includes(98))initial=true;
    if(codes.includes(99))initial=false;
    const arc=codes.find(g=>g===2||g===3);
    const cycle=codes.find(g=>g>=73&&g<=89&&g!==80);
    if(!arc&&!cycle){
      if(codes.includes(1)&&!codes.includes(0))byLine.set(i+1,{feed:true});
      continue;
    }
    if(arc&&cycle||repeated||codes.filter(g=>[0,1,2,3,81,82,83].includes(g)).length!==1)
      throw Error("unsupported motion");
    const valid=arc?"XYZIJF":"XYZRPFQ";
    if(Object.keys(words).some(k=>!valid.includes(k))||!(words.F>0))throw Error(arc?"invalid arc":"unsupported cycle");
    byLine.set(i+1,{arc,cycle,words:{...words,G:arc??cycle},initial});
  }
  return {byLine,length:lines.length};
}
function factoryTwinArc(start,words,count){
  const {x,y,z}=start,{X=x,Y=y,Z=z,I=0,J=0,G}=words,cx=x+I,cy=y+J;
  const r=Math.hypot(I,J),endRadius=Math.hypot(X-cx,Y-cy);
  const fail=()=>{throw Error("invalid arc");};
  if(![2,3].includes(G)||![x,y,z,X,Y,Z,r].every(Number.isFinite)||r<1e-6||r>1e6||
    Math.abs(r-endRadius)>1e-6||!Number.isInteger(count)||count<1||count>65000)fail();
  const initial=Math.atan2(-J,-I),last=Math.atan2(Y-cy,X-cx);
  let angle=last-initial;
  if(G===2&&angle>=0)angle-=2*Math.PI;
  if(G===3&&angle<=0)angle+=2*Math.PI;
  // Sagitta = 2r sin²(Δθ/4). Include endpoint readback error in the
  // envelope reserved around every resulting chord.
  const maxAngle=Math.min(Math.PI/2,4*Math.asin(Math.sqrt(Math.min(1,.00999/(2*r)))));
  const parts=Math.max(1,Math.ceil(Math.abs(angle)/(count*maxAngle))),n=count*parts;
  if(n>65000)throw Error("simulation limit");
  const error_mm=2*r*Math.sin(angle/(4*n))**2+.000002;
  function section(i,point){
    if(i<0||i>=count)fail();
    const out=[];
    for(let m=1;m<=parts;m++){
      const t=(i*parts+m)/n,a=initial+angle*t;
      const p={...point,x:cx+r*Math.cos(a),y:cy+r*Math.sin(a),z:z+(Z-z)*t,final:m===parts,error_mm};
      if(p.final){
        if(Math.hypot(p.x-point.x,p.y-point.y,p.z-point.z)>.000002)fail();
        Object.assign(p,{x:point.x,y:point.y,z:point.z});
      }
      out.push(p);
    }
    return out;
  }
  return {helical:Z!==z,section,error_mm,parts};
}
// A canned cycle is acceptable only with an independent, fully expanded
// readback. Validate every peck and retract rather than join its endpoints.
function factoryTwinCycle(start,block,rows,origin){
  const {cycle,initial,words}=block;
  const {X=start.x,Y=start.y,Z,R,Q}=words;
  const fail=()=>{throw Error("unsupported cycle");};
  if(![81,82,83].includes(cycle)||!Number.isFinite(Z)||!(start.z>=R&&R>Z)||
    cycle===83&&(!(Q>0)||(R-Z)/Q>10000)||cycle!==83&&Q!=null||
    cycle!==82&&words.P!=null||cycle===82&&!(words.P>=0))fail();
  let idx=0;
  function expect(z,rapid){
    const r=rows[idx++];
    if(!r||!(rapid?["rapid","retract"].includes(r.kind):["cut","entry"].includes(r.kind))||
      ![X,Y,z].every((v,k)=>Math.abs(r.q[k]-origin[k]-v)<1e-6))fail();
  }
  if(X!==start.x||Y!==start.y)expect(start.z,true);
  if(R!==start.z)expect(R,true);
  if(cycle===83){
    for(let i=1;R-i*Q>Z+1e-7;i++){
      const depth=R-i*Q;
      expect(depth,false);expect(R,true);
      // Different controls approach the previous bottom by a different
      // distance. Accept only a decoded intermediate rapid above it.
      if(rows[idx]?.kind==="rapid"){
        const next=rows[idx].q[2]-origin[2];
        if(!(next>=depth&&next<=R))fail();
        expect(next,true);
      }
    }
  }
  expect(Z,false);expect(initial?start.z:R,true);
  if(idx!==rows.length)fail();
}
function factoryTwinSameStock(a,b){
  return !!a&&!!b&&["shape","bounds_mm","occupied","model_axes","model_origin_mm"]
    .every(k=>Array.isArray(a[k])&&JSON.stringify(a[k])===JSON.stringify(b[k]));
}
async function factoryTwinValidate(result){
  const {project,programs,groups,virtual_tools,inferred_setups,inferred_stock,blank,guard,revision}=result;
  if(!result.verified||!revision||!programs?.length||!project?.setups?.length||
    programs.length!==project.setups.length)throw Error("no readback");
  if(project.machine?.model!=="xyz"||project.dual_channels||
    project.machine.park?.slice(3).some(x=>x!==0))throw Error("unsupported machine");
  const submitted=programs.map(({id,nc,verified,revision},i)=>{
    if(!verified||!revision||!nc||project.setups[i]?.id!==id)throw Error("changed program");
    return {id,nc,revision};
  });
  let fresh;
  try{
    fresh=await engineCall(result.extensions?"factory-compose":"factory-program",{
      ...(result.extensions?{extensions:result.extensions}:{}),project,groups,virtual_tools,inferred_setups,
      inferred_stock,blank,guard,programs:submitted,diagnostics:true});
  }catch{throw Error("changed program");}
  if(fresh?.guard?.status==="collision")throw Error("native collision");
  if(!fresh?.verified||fresh.revision!==revision||fresh.programs?.length!==programs.length||
    fresh.programs.some((p,i)=>p.revision!==programs[i].revision||p.nc!==programs[i].nc||
      p.id!==programs[i].id||p.nc_sha256!==programs[i].nc_sha256||p.guard?.status==="collision"))
    throw Error("changed program");
  return {...result,...fresh};
}

// P7-7 exposes a bounded diagnostic, never the workpiece, executable NC or
// the replay scene. There is deliberately no "passed" or release state.
async function factoryProveCollision(state){
  const report={status:"unknown",reasons:[],programs:0,segments:0,issues:0,arcs:0,helices:0,
    cycles:0,tolerance_mm:.01,first:null,stock_cells:0,voxel_mm:null,virtualOnly:true};
  const why=message=>report.reasons.push(typeof uiText==="function"?uiText(message):message);
  const plan=state?.plans?.[state.choice],result=plan?.result;
  if(!result?.verified||!result.programs?.length){
    if(plan?.diagnostic?.guard?.status==="collision"){
      report.status="blocked";
      why("原方案已發現干涉，請先修正裝夾與刀具，再重新回讀。");
    }else why("請先選定已完成整件回讀的三軸 NC 方案。");
    return report;
  }
  try{
    const configuredRapid=JSON.stringify(factoryRapidProfile(state.rapid));
    const current=()=>{
      if(JSON.stringify(factoryRapidProfile(state.rapid))!==configuredRapid||
        state.plans?.[state.choice]?.result!==result||!state.cad||
        result.project?.cad?.sha256&&result.project.cad.sha256!==state.cad.sha256||
        state.guard&&JSON.stringify(result.guard)!==JSON.stringify(state.guard)||
        state.source?.machine&&JSON.stringify(result.project?.machine)!==JSON.stringify(state.source.machine)||
        result.blank&&["kind","width","height","thickness","allowance","grip","profile_gap_mm","support"]
          .some(k=>JSON.stringify(result.blank[k])!==JSON.stringify(state.blank?.[k])))throw Error("changed program");
    };
    current();
    const input=await factoryTwinInput(state,"nc");
    current();
    const run=factoryTwinRun(input),models=Object.values(input.voxels);
    report.programs=models.length;
    report.segments=run.steps.length;
    report.issues=run.issueCount;
    report.rapid=run.rapid;
    report.nearest=run.nearest;
    report.arcs=input.stats.arcs??0;
    report.helices=input.stats.helices??0;
    report.cycles=input.stats.cycles||input.stats.canned||0;
    report.stock_cells=models.reduce((n,m)=>n+m.cells,0);
    report.voxel_mm=Math.max(...models.map(m=>m.pitch));
    if(run.first){
      const {index,kind,component,body,tip,partial,envelope}=run.first;
      const {side,id,tool,line}=run.steps[index];
      report.first={segment:index+1,side,op:id,tool,line:line||null,kind,component,body,
        tip:envelope?null:tip,partial,envelope};
      report.status="blocked";
      if(envelope)why("快移可能經過干涉區，須核對控制器走法。畫面只標示該段起點。");
      else if(partial)why("刀刃掃過剩料格邊界，無法排除局部干涉。請提高局部解析度後覆核。");
      else if(kind==="travel")why("軸行程或圓弧保留範圍超限，請核對工件原點與行程界限。");
      else if(kind==="change")why("換刀位置或換刀臂未避開機件，請核對換刀點與機構行程。");
      else if(["rapid","rapidStock","retract"].includes(kind))why("快移或退刀路徑有風險，請核對剩料、抬刀高度與銜接。");
      else why("發現干涉或近接，請定位第一個風險並核對刀具及治具尺寸。");
    }
    const has=(...keys)=>keys.some(k=>run.gaps.includes(k));
    if(has("rapidEnvelope"))why("多軸快移方式未確認，已檢查可能經過的包絡，仍需核對控制器設定。");
    if(has("rapidLine"))why("快移缺少對應的 NC 行號，請核對原始回讀。");
    if(has("limits","origin","machine","spindle","table"))
      why("機台實體、主軸、工作台、原點或行程資料不足，請補齊實機尺寸。");
    if(has("tool","fixture","assumed","review","park","link"))
      why("刀具、裝夾、換刀點或原方案有待核對項目，請核實後重新計算。");
    if(has("changer")&&run.steps.some(s=>s.motion==="change"))
      why("刀具切換缺少換刀臂運動資料，請另行核對。");
    if(result.programs.some(p=>p.machine_near||p.guard?.status!=="clear"||p.scope?.not_checked?.length))
      why("原生回讀含近接或未檢項目，請查看原工序的檢查範圍。");
    if(!report.reasons.length)report.status="review";
    why("僅覆核已建模的三軸回讀。網格以下的細節、裝夾變形與控制器實際運動須另查。");
  }catch(e){
    const code=e?.message;
    report.status=["simulation limit","no readback","invalid stock","invalid body","invalid tool"].includes(code)?"unknown":"blocked";
    if(code==="changed program")why("工單版本、程式內容或原生複驗不符，請重新產生整件方案。");
    else if(code==="invalid rapid profile")why("快移設定不完整，請核對走法與三軸速度及加速度。");
    else if(code==="native collision")why("原方案已發現干涉，請先修正裝夾與刀具，再重新回讀。");
    else if(code==="unsupported machine"||code==="unsupported spindle")
      why("含旋轉軸、非三軸運動或不支援的主軸姿態，請改用相符的機台驗證流程。");
    else if(code==="invalid arc")why("圓弧或螺旋無法與 NC 回讀點吻合，請核對平面、圓心與終點。");
    else if(code==="unsupported cycle")why("循環動作或同步退刀無法完整還原，請先展開並重新回讀。");
    else if(code==="invalid stock")why("毛坯、逐段去料或翻面剩料不一致，請重新建立素材與回讀。");
    else if(code==="simulation limit")why("超出預覽容量，請縮小加工範圍後重算。");
    else why("回讀、刀具或裝夾資料不完整，已停止覆核。請重新檢查來源。");
  }
  return report;
}
