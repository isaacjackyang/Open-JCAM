// Display only: project the sketch onto the selected CAD tessellation along
// setup -Z. The machining engine separately computes the cutter positions.
function sketchProjection(cad, ids, setup, path) {
  if (!cad || !ids?.length || path.length < 2) return [];
  const selected = new Set(ids), result = [];
  const eps = 1e-8;
  let budget = 2_000_000;
  function spend(n) {
    budget -= n;
    if (budget < 0) throw Error("投影預覽資料量過大，請減少選取面或縮短路徑。");
  }
  // Bound consecutive sections of the path. An incoming triangle only needs
  // clipping against segments in branches that overlap its projected bounds.
  function range(i, j) {
    if (j === i + 1) {
      const p = path[i], q = path[j];
      return { p, q, events: [], xmin: Math.min(p[0], q[0]), xmax: Math.max(p[0], q[0]),
        ymin: Math.min(p[1], q[1]), ymax: Math.max(p[1], q[1]) };
    }
    const mid = Math.floor((i + j) / 2), left = range(i, mid), right = range(mid, j);
    return { left, right, xmin: Math.min(left.xmin, right.xmin), xmax: Math.max(left.xmax, right.xmax),
      ymin: Math.min(left.ymin, right.ymin), ymax: Math.max(left.ymax, right.ymax) };
  }
  spend(path.length * 200);
  const tree = range(0, path.length - 1);
  const cross = (a, b, p) => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
  const xy = (p, q, t) => [p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])];

  function projectTriangle(a, b, c) {
    const area = cross(a, b, c);
    if (Math.abs(area) < 1e-12) return; // Vertical or degenerate facet.
    const xmin = Math.min(a[0], b[0], c[0]) - eps, xmax = Math.max(a[0], b[0], c[0]) + eps;
    const ymin = Math.min(a[1], b[1], c[1]) - eps, ymax = Math.max(a[1], b[1], c[1]) + eps;
    const z = p => a[2] + ((b[2] - a[2]) * cross(c, a, p) + (c[2] - a[2]) * cross(a, b, p)) / area;
    const vertices = [a, b, c, a], sign = Math.sign(area), edgeEps = 1e-12 * Math.abs(area);
    function visit(node) {
      spend(1);
      if (node.xmin > xmax || node.xmax < xmin || node.ymin > ymax || node.ymax < ymin) return;
      if (node.left) { visit(node.left); visit(node.right); return; }
      const {p, q, events} = node;
      let lo = 0, hi = 1;
      for (let i = 0; i < 3; i++) {
        const u = vertices[i], v = vertices[i + 1];
        let x = sign * cross(u, v, p), y = sign * cross(u, v, q);
        if (Math.abs(x) <= edgeEps) x = 0;
        if (Math.abs(y) <= edgeEps) y = 0;
        if (x < 0 && y < 0) return;
        if (x < 0) lo = Math.max(lo, x / (x - y));
        else if (y < 0) hi = Math.min(hi, x / (x - y));
        if (hi - lo < 1e-12) return;
      }
      spend(40);
      const z0 = z(xy(p, q, lo)), z1 = z(xy(p, q, hi));
      const height = t => z0 + (z1 - z0) * ((t - lo) / (hi - lo));
      events.push({t: lo, height, enter: true}, {t: hi, height, enter: false});
    }
    visit(tree);
  }
  for (const face of cad.faces) {
    if (!selected.has(face.id)) continue;
    spend(face.triangles_mm.length * 12);
    for (const [a, b, c] of face.triangles_mm)
      projectTriangle(modelToSetup(setup, a), modelToSetup(setup, b), modelToSetup(setup, c));
  }

  let stroke = null;
  function emit(p, q, lo, hi, active) {
    if (hi - lo < 1e-12) return;
    if (!active.size) { stroke = null; return; }
    // Each facet's height is linear on this span. Walk the upper envelope,
    // switching at exact intersections even when there is no mesh edge.
    while (hi - lo >= 1e-12) {
      spend(active.size);
      let top, highest = -Infinity;
      for (const h of active) highest = Math.max(highest, h(lo));
      for (const h of active) {
        if (h(lo) >= highest - eps && (!top || h(hi) > top(hi))) top = h;
      }
      let end = hi;
      for (const h of active) {
        const rise = h(hi) - top(hi);
        if (rise <= eps) continue;
        const gap = top(lo) - h(lo);
        end = Math.min(end, lo + (hi - lo) * gap / (gap + rise));
      }
      if (end <= lo) { lo += Number.EPSILON; continue; }
      const a = [...xy(p, q, lo), top(lo)], b = [...xy(p, q, end), top(end)];
      if (!stroke || stroke.at(-1).some((v, i) => Math.abs(v - a[i]) > eps)) {
        stroke = [a];
        result.push(stroke);
      }
      stroke.push(b);
      lo = end;
    }
  }
  function sweep(node) {
    if (node.left) { sweep(node.left); sweep(node.right); return; }
    const {p, q, events} = node;
    if (p[0] === q[0] && p[1] === q[1]) return;
    const active = new Set();
    let lo = 0;
    for (const {t, height, enter} of events.sort((a, b) => a.t - b.t)) {
      emit(p, q, lo, t, active);
      if (enter) active.add(height);
      else active.delete(height);
      lo = t;
    }
    emit(p, q, lo, 1, active);
  }
  sweep(tree);
  return result;
}

// Project in a user-defined orthonormal drawing plane. The result
// comes back in setup XYZ. Only the upper, vertically accessible portion
// can then become a mesh_trace path with the existing ball contact solver.
function sketchVectorProject(cad,ids,setup,points,direction) {
  const n=mUnit(direction.map(x=>-x));
  if(!n)throw Error("請輸入非零投影向量。");
  const v=mUnit(mCross(n,Math.abs(n[0])<.95?[1,0,0]:[0,1,0]));
  const u=mCross(v,n);
  const local={model_origin_mm:[0,0,0],model_axes:setup.model_axes};
  const frame={model_origin_mm:setup.model_origin_mm,model_axes:[u,v,n].map(ax=>setupToModel(local,ax))};
  return sketchProjection(cad,ids,frame,points).map(p=>p.map(q=>modelToSetup(setup,setupToModel(frame,q))));
}

function sketchProjectPoint(q,triangles,normalOnly=false) {
  let nearest=Infinity,pick;
  for(const tri of triangles){
    const [a,b,c]=tri,n=mUnit(mCross(mSub(b,a),mSub(c,a)));
    if(!n)continue;
    const distance=mDot(mSub(q,a),n);
    if(Math.abs(distance)>nearest)continue;
    const plane=q.map((v,i)=>v-distance*n[i]);
    function update(point) {
      const d=mNorm(mSub(q,point));
      if(d<nearest){
        nearest=d;
        pick={point,normal:n[2]<0?n.map(v=>-v):n};
      }
    }
    if(tri.every((v,i)=>mDot(mCross(mSub(tri[(i+1)%3],v),mSub(plane,v)),n)>=-1e-9))update(plane);
    else if(!normalOnly)for(let i=0;i<3;i++){
      const a=tri[i],b=tri[(i+1)%3],edge=mSub(b,a);
      const t=mDot(mSub(q,a),edge)/mDot(edge,edge);
      update(mLerp(a,b,Math.min(1,Math.max(0,t))));
    }
  }
  return pick;
}

function sketchContactProject(cad,ids,setup,points,z,normalOnly) {
  const wanted=new Set(ids),triangles=[];
  for(const f of cad.faces)if(wanted.has(f.id))for(const t of f.triangles_mm){
    if(triangles.length>120000)throw Error("投影預覽資料量過大，請減少選取面或縮短路徑。");
    triangles.push(t.map(p=>modelToSetup(setup,p)));
  }
  const out=[];
  let budget=1000000;
  for(let i=1;i<points.length;i++){
    const a=[...points[i-1],z], b=[...points[i],z];
    const n=Math.max(1,Math.ceil(mNorm(mSub(b,a))/.25));
    if(n>2000||(budget-=n*triangles.length)<0)throw Error("投影預覽資料量過大，請減少選取面或縮短路徑。");
    for(let j=i===1?0:1;j<=n;j++){
      const contact=sketchProjectPoint(mLerp(a,b,j/n),triangles,normalOnly);
      if(!contact)throw Error("曲面法線未覆蓋整條路徑。");
      if(out.length&&mNorm(mSub(out.at(-1),contact.point))>1)throw Error("投影發生跳躍，請分段處理。");
      if(!out.length||mNorm(mSub(out.at(-1),contact.point))>1e-4)out.push(contact.point);
    }
  }
  return [out];
}

function sketchAccessibleXY(cad,ids,setup,paths){
  if(!paths.length||paths.length>128)throw Error("投影缺少連續線段或輪廓過多。");
  return paths.map(line=>{
    const fail=()=>{throw Error("投影落在垂直面、倒扣或不連續位置，請調整裝夾或改用多軸工法。");};
    if(line.length<2)fail();
    const xy=line.map(p=>p.slice(0,2));
    const check=sketchProjection(cad,ids,setup,xy);
    if(check.length!==1)fail();
    let i=0;
    for(const p of line){
      while(i<check[0].length&&mNorm(mSub(check[0][i],p))>1e-4)i++;
      if(i===check[0].length)fail();
      i++;
    }
    return xy;
  });
}

// trim5 expects paired space curves, not XY coordinates. Use an actual
// projected edge and its local facet normal to generate editable guides.
function sketchTrimGuides(cad,ids,setup,path,length) {
  const lines=sketchProjection(cad,ids,setup,path);
  if(lines.length!==1 || lines[0].length>128)
    throw Error("五軸修邊需要單一連續的投影線，最多 128 個刀位。");
  const low=lines[0],wanted=new Set(ids),triangles=[];
  for(const f of cad.faces)if(wanted.has(f.id)){
    if((triangles.length+f.triangles_mm.length)*low.length>1000000)
      throw Error("投影預覽資料量過大，請減少選取面或縮短路徑。");
    for(const t of f.triangles_mm)triangles.push(t.map(p=>modelToSetup(setup,p)));
  }
  const high=low.map(q=>{
    const contact=sketchProjectPoint(q,triangles);
    if(!contact||mNorm(mSub(contact.point,q))>1e-4||contact.normal[2]<1e-5)
      throw Error("曲面法線未覆蓋整條路徑。");
    return q.map((v,i)=>v+length*contact.normal[i]);
  });
  return {ruled_low:low,ruled_high:high};
}

// A-axis frustum. X is axial distance from the reference section, Y is
// arc length on the current section. Split strokes as the radius changes.
function sketchConePath(points,radius,angle,depth){
  if(!(radius>0&&depth>0&&Math.abs(angle)<89))throw Error("請確認圓錐半徑、半角與切深。");
  const slope=Math.tan(angle*Math.PI/180), result=[];
  const map=([x,y])=>{
    const r=radius+x*slope;
    if(r<=depth)throw Error("切深超過圓錐局部半徑。");
    return [x,y/r*180/Math.PI,r-depth];
  };
  const append=q=>{
    if(result.length>=512)throw Error("圓錐包覆超過 512 個取樣點。");
    result.push(q);
  };
  function segment(p,q,level){
    if(level>20)throw Error("圓錐包覆超過 512 個取樣點。");
    const a=map(p),b=map(q),mid=p.map((x,i)=>(x+q[i])/2), c=map(mid);
    // y - r(t) A(t) is quadratic, zero at each endpoint for the
    // interpolated rotary move. Its maximum magnitude is at t=1/2.
    const error=Math.abs(c[1]-(a[1]+b[1])/2)*(radius+mid[0]*slope)*Math.PI/180;
    if(error>.02){segment(p,mid,level+1);segment(mid,q,level+1);}
    else append(b);
  }
  append(map(points[0]));
  for(let i=1;i<points.length;i++)segment(points[i-1],points[i],0);
  return {radius:Math.max(radius,...result.map(q=>q[2]+depth)),rot_path:result};
}

// Offset by the 3D distance along local cross-sections, not by projected
// XY distance. The normal is taken from the selected top facet at each
// sample. Never skip a gap to reach a disconnected part of the surface.
function sketchSurfaceOffset(cad,ids,setup,path,offset){
  const sources=sketchProjection(cad,ids,setup,path);
  function fail(){throw Error("曲面偏移遇到間斷、急角或選面邊界，請縮短偏移或分段繪製。");}
  if(sources.length!==1||Math.abs(offset)<.0001)fail();
  const wanted=new Set(ids),triangles=[],line=sources[0],samples=[line[0]];
  for(let i=1;i<line.length;i++){
    const a=line[i-1],b=line[i],n=Math.ceil(mNorm(mSub(b,a))/.5);
    if(samples.length+n>512)throw Error("投影預覽資料量過大，請減少選取面或縮短路徑。");
    for(let j=1;j<=n;j++)samples.push(mLerp(a,b,j/n));
  }
  for(const f of cad.faces)if(wanted.has(f.id)){
    if((triangles.length+f.triangles_mm.length)*samples.length>500000)
      throw Error("投影預覽資料量過大，請減少選取面或縮短路徑。");
    for(const t of f.triangles_mm)triangles.push(t.map(p=>modelToSetup(setup,p)));
  }
  const closed=mNorm(mSub(samples[0],samples.at(-1)))<.0001;
  const result=samples.map((q,i)=>{
    const normal=sketchProjectPoint(q,triangles)?.normal;
    if(!normal||normal[2]<1e-6)fail();
    const before=samples[i-1]??(closed?samples.at(-2):null);
    const after=samples[i+1]??(closed?samples[1]:null);
    const left=p=>mUnit(mCross(normal,p));
    const a=before?left(mSub(q,before)):left(mSub(after,q));
    const b=after?left(mSub(after,q)):a;
    if(!a||!b)fail();
    const dir=mUnit(a.map((v,k)=>v+b[k]));
    if(!dir||mDot(a,dir)<.1)fail();
    const horiz=Math.hypot(dir[0],dir[1]);
    if(horiz<1e-5)fail();
    let remain=Math.abs(offset)/mDot(a,dir);
    const end=[0,1].map(k=>q[k]+dir[k]*Math.sign(offset)*remain/horiz);
    const stroke=sketchProjection(cad,ids,setup,[q,end])[0];
    if(!stroke||mNorm(mSub(stroke[0],q))>.00001)fail();
    for(let i=1;i<stroke.length;i++){
      const a=stroke[i-1],b=stroke[i],len=mNorm(mSub(b,a));
      if(len>0&&remain<=len+.000001)return mLerp(a,b,Math.min(1,remain/len));
      remain-=len;
    }
    fail();
  });
  return [result];
}
