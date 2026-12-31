// The blank lives in a material frame, independent of the first cutting side.
// This adapter creates a planning copy. It never edits an open part or imports
// operations, cutters or machine settings from someone else's stock file.
function factoryPrepareBlank(source, cad, spec={kind:"current"}) {
  const limit=1500000, eps=1e-5, kind=spec.kind, warnings=[];
  const vector=p=>Array.isArray(p)&&p.length===3&&p.every(n=>Number.isFinite(n)&&Math.abs(n)<=100000);
  const valid=b=>Array.isArray(b)&&b.length===2&&b.every(vector)&&b[1].every((x,i)=>x>b[0][i]);
  const size=([a,b])=>b.map((v,i)=>v-a[i]);
  const product=q=>q[0]*q[1]*q[2];
  const identity=[[1,0,0],[0,1,0],[0,0,1]];
  const labels={current:"現有毛坯",box:"方料",round:"圓料",casting:"鑄件",forging:"鍛件",precut:"預加工料",other:"其他毛坯"};
  if (!source || !valid(cad?.bounds_mm) || !Object.hasOwn(labels,kind)) throw Error("請核對毛坯類型與成品外框。");
  const [lo,hi]=cad.bounds_mm, nominal=size(cad.bounds_mm);
  const part=structuredClone(source);
  const offset=spec.offset??[0,0,0];
  if(!vector(offset))throw Error("請以模型座標填寫毛坯位移。");
  const moved=offset.some(v=>v!==0);
  const plusOffset=p=>p.map((v,i)=>v+offset[i]);
  function grid(bounds,requested,maxPitch=1) {
    const span=size(bounds);
    let pitch=requested??Math.max(.001,Math.min(maxPitch,Math.max(...span)/100));
    if(!Number.isFinite(pitch)||pitch<.001||pitch>100)throw Error("毛坯格距須介於 0.001 和 100 mm。");
    let shape;
    do {
      shape=span.map(d=>Math.ceil(d/pitch));
      if(product(shape)<=limit)return {pitch,shape};
      if(requested!=null)break;
      pitch*=1.1;
    }while(pitch<=100);
    throw Error("三維毛坯超過 150 萬格，請加大格距。");
  }
  function setupFor(p) {
    return p.setups?.find(frame=>frame.id===p.operations?.[0]?.setup)??p.setups?.[0];
  }
  function frame(s) {
    const o=s?.model_origin_mm, axes=s?.model_axes;
    const dot=(a,b)=>a.reduce((n,x,i)=>n+x*b[i],0);
    if(!vector(o)||o.some(v=>Math.abs(v)>10000)||!Array.isArray(axes)||axes.length!==3||!axes.every(vector)||
       axes.some((a,i)=>axes.some((b,j)=>Math.abs(dot(a,b)-(i===j?1:0))>1e-6)))
      throw Error("毛坯座標軸或原點無效。");
    const [a,b,c]=axes;
    if(dot([a[1]*b[2]-b[1]*a[2],a[2]*b[0]-b[2]*a[0],a[0]*b[1]-b[0]*a[1]],c)<0)
      throw Error("毛坯須使用右手座標系。");
    return {model_origin_mm:[...o],model_axes:axes.map(a=>[...a])};
  }
  function envelope(bounds,s) {
    const {model_origin_mm:o,model_axes:axes}=frame(s);
    return [Math.min,Math.max].map(extreme=>o.map((x,i)=>
      x+axes.reduce((sum,a,k)=>sum+extreme(a[i]*bounds[0][k],a[i]*bounds[1][k]),0)));
  }
  function report(bounds_mm,shape,volume_mm3) {
    if(!valid(bounds_mm)||lo.some((v,i)=>bounds_mm[0][i]>v+eps||bounds_mm[1][i]<hi[i]-eps))
      throw Error("毛坯外框未包住成品，請檢查尺寸、單位與定位。");
    return {source:part,kind,label:labels[kind],bounds_mm,shape,volume_mm3,warnings};
  }
  function stockCheck(stock) {
    if(stock?.kind!=="milling_voxel_stock"||stock.version!==1||!valid(stock.bounds_mm)||
       !vector(stock.shape)||stock.shape.some(n=>!Number.isInteger(n)||n<1)||product(stock.shape)>limit||
       !Array.isArray(stock.occupied)||!stock.occupied.length||stock.occupied.length%2||stock.occupied.length>limit)
      throw Error("三維剩料檔案格式有誤。");
    if(stock.cad_sha256!=null) {
      const placement=p=>p?[p.rotation,p.offset_mm]:null;
      if(stock.cad_sha256!==cad.sha256||JSON.stringify(placement(stock.exchange_placement))!==JSON.stringify(placement(cad.exchange_placement))||moved)
        throw Error("剩料與成品模型的版本或擺放位置不同。");
    } else if(stock.exchange_placement!=null)throw Error("剩料缺少成品的 CAD 版本。");
    let count=0, last=0;
    for(let i=0;i<stock.occupied.length;i+=2) {
      const a=stock.occupied[i],b=stock.occupied[i+1];
      if(!Number.isInteger(a)||!Number.isInteger(b)||a<last||a>=b||b>product(stock.shape))
        throw Error("剩料的佔用區間無效。");
      count+=b-a; last=b;
    }
    const f=frame(stock);
    const copy={kind:"milling_voxel_stock",version:1,...f,bounds_mm:structuredClone(stock.bounds_mm),
      shape:[...stock.shape],occupied:[...stock.occupied],cad_sha256:cad.sha256};
    if(cad.exchange_placement)copy.exchange_placement=structuredClone(cad.exchange_placement);
    if(moved)copy.model_origin_mm=plusOffset(copy.model_origin_mm);
    const bounds=envelope(copy.bounds_mm,copy);
    part.milling_stock=copy;
    delete part.inspection_stock;
    return report(bounds,copy.shape,product(size(copy.bounds_mm))*count/product(copy.shape));
  }
  if(kind==="box") {
    const {allowance:a,grip:g}=spec;
    if(![spec.width,spec.height,spec.thickness].every((v,i)=>Number.isFinite(v)&&Math.abs(v-nominal[i])<=eps))
      throw Error("方料的成品尺寸與模型外框不符。");
    const [w,h,t]=nominal;
    if(!Number.isFinite(a)||a<=0||Math.max(w,h,t)+2*a>10000)throw Error("六面餘量必須大於零，請核對方料尺寸。");
    if(!Number.isFinite(g)||g<=0||t+a<=2*g+2.2||g-a+1.2<=0)throw Error("夾持高度與餘量無法保留翻面間隙，請調整。");
    // Keep the 1.5 mm sample allowance on grid boundaries, not cell centers.
    const bounds=[lo.map(v=>v-a),hi.map(v=>v+a)],{pitch,shape}=grid(bounds,spec.pitch,.5);
    const origin=[lo[0],lo[1],hi[2]];
    const frames=part.setups??[], aligned=frames.find(s=>s.model_origin_mm?.every((v,i)=>Math.abs(v-origin[i])<=eps)&&
      s.model_axes?.every((axis,i)=>axis.every((x,j)=>Math.abs(x-identity[i][j])<1e-7)));
    // The stock reference is not a measured offset. factoryFrames omits it
    // when matching physical setups. Preserve every real setup for matching.
    const first=aligned??{id:"A",model_origin_mm:origin,model_axes:identity,escape:"Z",factory_stock_frame:true};
    part.setups=[first,...frames.filter(s=>s!==first&&!s.factory_stock_frame)];
    if(part.operations?.[0]?.job?.post)part.project_post=part.operations[0].job.post;
    part.operations=[];
    part.inspection_stock={min_mm:[-a,-a,-t-a],max_mm:[w+a,h+a,a],pitch_mm:pitch};
    delete part.milling_stock;
    return report(bounds,shape,product(size(bounds)));
  }
  if(kind==="round"){
    // Circumscribe the entire CAD envelope, even with a sparse/partial mesh.
    const a=spec.allowance,d=spec.diameter;
    if(!Number.isFinite(a)||a<=0||!Number.isFinite(d)||d>10000||d+eps<Math.hypot(nominal[0],nominal[1])+2*a||
       nominal[2]+2*a>10000||moved)throw Error("圓料須同心並包住成品對角線及雙側餘量。");
    const bounds_mm=[-1,1].map(sign=>[(lo[0]+hi[0]+sign*d)/2,(lo[1]+hi[1]+sign*d)/2,sign<0?lo[2]-a:hi[2]+a]);
    const {shape}=grid(bounds_mm,spec.pitch),[nx,ny,nz]=shape,occupied=[];
    // Include all cells touching the cylinder so missed edge cells cannot create false gaps.
    for(let z=0;z<nz;z++)for(let y=0;y<ny;y++){
      const dy=Math.max(0,Math.abs(2*y+1-ny)-1)/ny;
      const edge=Math.max(0,Math.ceil((1-Math.sqrt(1-dy*dy))*nx/2)-1);
      const from=(z*ny+y)*nx+edge,to=(z*ny+y+1)*nx-edge;
      if(occupied.at(-1)===from)occupied[occupied.length-1]=to;else occupied.push(from,to);
    }
    warnings.push("圓料僅供孔加工預覽，請核對支撐、防轉及徑向餘量。");
    const result=stockCheck({kind:"milling_voxel_stock",version:1,model_axes:identity,model_origin_mm:[0,0,0],bounds_mm,shape,occupied});
    result.volume_mm3=Math.PI*d*d/4*(nominal[2]+2*a);
    return result;
  }
  if(kind==="current") {
    if(part.milling_stock)return stockCheck(part.milling_stock);
    const saved=part.inspection_stock;
    if(saved?.min_mm||saved?.max_mm) {
      const box=[saved.min_mm,saved.max_mm];
      if(!valid(box))throw Error("請核對毛坯類型與成品外框。");
      const bounds=envelope(box,setupFor(part));
      if(lo.some((v,i)=>Math.abs(bounds[0][i]-v)>eps||Math.abs(bounds[1][i]-hi[i])>eps))
        throw Error("目前方料與成品尺寸或位置不同，請改用方料設定餘量。");
      return report(bounds,grid(box,saved.pitch_mm).shape,product(size(box)));
    }
    // Keep the inferred-stock flag intact in the existing program builder.
    return report(structuredClone(cad.bounds_mm),grid(cad.bounds_mm,saved?.pitch_mm).shape,product(nominal));
  }
  let data=spec.data;
  if(!data)throw Error("請先匯入鑄件、其他毛坯或三維剩料。");
  warnings.push("體素毛坯僅供模擬，請核對毛坯定位、局部餘量與夾持面。");
  if(data.kind==="part") {
    if(data.milling_stock)data=data.milling_stock;
    else {
      const saved=data.inspection_stock, bounds_mm=[saved?.min_mm,saved?.max_mm];
      if(!valid(bounds_mm))throw Error("工件專案沒有可用的毛坯。");
      const {shape}=grid(bounds_mm,spec.pitch??saved.pitch_mm);
      data={kind:"milling_voxel_stock",version:1,...frame(setupFor(data)),bounds_mm,shape,occupied:[0,product(shape)]};
    }
  }
  if(data.kind==="milling_voxel_stock")return stockCheck(data);
  if(!data.faces?.length||data.mesh?.exact_faces===false||
     (data.components?.length>1))throw Error("毛坯需要一個封閉實體及完整網格。");
  const tris=data.faces.flatMap(f=>f.triangles_mm);
  if(!tris.length||tris.length>60000||data.mesh?.triangles!=null&&data.mesh.triangles!==tris.length)
    throw Error("毛坯需要完整網格，最多 60,000 個三角面。");
  const a=[Infinity,Infinity,Infinity],b=[-Infinity,-Infinity,-Infinity];
  for(const tri of tris) {
    if(!Array.isArray(tri)||tri.length!==3||!tri.every(vector))throw Error("毛坯三角面格式無效。");
    for(const q of tri)for(let i=0;i<3;i++){a[i]=Math.min(a[i],q[i]);b[i]=Math.max(b[i],q[i]);}
  }
  const bounds_mm=[a,b];
  if(!valid(bounds_mm))throw Error("毛坯需要一個封閉實體及完整網格。");
  const {shape}=grid(bounds_mm,spec.pitch);
  const occupied=factoryBlankVoxels(tris,bounds_mm,shape);
  return stockCheck({kind:"milling_voxel_stock",version:1,model_axes:identity,model_origin_mm:[0,0,0],bounds_mm,shape,occupied});
}

// Seal cells touched by a triangle, then flood from the outside of the grid.
// At this resolution closed internal voids remain filled. Narrow gaps may
// close, so this is a conservative replay approximation, never proof of fit.
function factoryBlankVoxels(tris,[lo,hi],shape) {
  const step=hi.map((v,i)=>(v-lo[i])/shape[i]), [nx,ny,nz]=shape, xy=nx*ny;
  const state=new Uint8Array(xy*nz), edges=new Map();
  const invalid=()=>{throw Error("毛坯網格有開口、重疊邊或方向不一致，請修復後再匯入。");};
  const key=q=>q.map(v=>Math.round(v*1e6)).join(",");
  for(const tri of tris) {
    const vertices=tri.map(key);
    for(let i=0;i<3;i++) {
      const a=vertices[i],b=vertices[(i+1)%3];
      if(a===b)invalid();
      const id=a<b?a+"|"+b:b+"|"+a, sign=a<b?1:-1, prev=edges.get(id);
      if(prev==null)edges.set(id,sign);
      else if(prev===-sign)edges.set(id,0);
      else invalid();
    }
  }
  for(const open of edges.values())if(open!==0)invalid();
  function clip(poly,axis,value,sign) {
    const result=[];
    let a=poly.at(-1);
    for(const b of poly) {
      const before=sign*(a[axis]-value), after=sign*(b[axis]-value);
      if((before<0)!==(after<0))result.push(a.map((v,i)=>v+(b[i]-v)*before/(before-after)));
      if(after>=0)result.push(b);
      a=b;
    }
    return result;
  }
  const band=(p,axis,i)=>clip(clip(p,axis,i,1),axis,i+1,-1);
  function range(poly,axis) {
    let a=Infinity,b=-Infinity;
    for(const p of poly){a=Math.min(a,p[axis]);b=Math.max(b,p[axis]);}
    return [Math.max(0,Math.ceil(a)-1),Math.min(shape[axis]-1,Math.floor(b))];
  }
  let budget=10000000;
  for(const t of tris) {
    const tri=t.map(p=>p.map((v,i)=>Math.max(0,Math.min(shape[i],(v-lo[i])/step[i]))));
    const [x0,x1]=range(tri,0);
    for(let x=x0;x<=x1;x++) {
      const slice=band(tri,0,x), [y0,y1]=range(slice,1);
      for(let y=y0;y<=y1;y++) {
        const [z0,z1]=range(band(slice,1,y),2);
        budget-=1+Math.max(0,z1-z0+1);
        if(budget<0)throw Error("毛坯取樣超過運算上限，請加大格距。");
        for(let z=z0;z<=z1;z++)state[z*xy+y*nx+x]=1;
      }
    }
  }
  const queue=new Uint32Array(state.length);
  let head=0,tail=0;
  function outside(i) {
    if(!state[i]){state[i]=2;queue[tail++]=i;}
  }
  for(let z=0;z<nz;z++)for(let y=0;y<ny;y++){
    const i=z*xy+y*nx;
    if(!z||!y||z===nz-1||y===ny-1)for(let x=0;x<nx;x++)outside(i+x);
    else{outside(i);outside(i+nx-1);}
  }
  while(head<tail) {
    const i=queue[head++],x=i%nx,y=Math.floor(i/nx)%ny;
    if(x)outside(i-1);
    if(x+1<nx)outside(i+1);
    if(y)outside(i-nx);
    if(y+1<ny)outside(i+nx);
    if(i>=xy)outside(i-xy);
    if(i+xy<state.length)outside(i+xy);
  }
  const occupied=[];
  for(let i=0;i<state.length;){
    if(state[i]===2){i++;continue;}
    occupied.push(i);
    while(i<state.length&&state[i]!==2)i++;
    occupied.push(i);
  }
  return occupied;
}

