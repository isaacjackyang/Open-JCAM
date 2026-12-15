import * as T from "three";

// Compress each XY column into vertical intervals. A cut changes only the
// columns it touches and the exposed boundaries of their immediate neighbors.
// The authoritative cell owners stay in the replay for sections and export.
export function voxelSurface(group, material, matrix, spec) {
  const {size:[nx,ny,nz],cell:[dx,dy,dz],lo,owners,colors,blank}=spec;
  const stride=nx*ny, side=24, cols=Math.ceil(nx/side);
  const tiles=[], dirty=new Set(), columns=new Array(stride), outside=[nz,-2];
  const shades=colors.map(rgb=>new T.Color().setRGB(...rgb.map(x=>x/255),T.SRGBColorSpace));
  for(let y=0;y<ny;y+=side)for(let x=0;x<nx;x+=side){
    const mesh=new T.Mesh(new T.BufferGeometry(),material);
    mesh.matrixAutoUpdate=false;
    mesh.matrix.copy(matrix);
    mesh.visible=false;
    group.add(mesh);
    tiles.push({mesh,x,y});
  }
  const outerR=new Float64Array(nz), innerR=new Float64Array(nz);
  function reset(){
    outerR.fill(blank?.radius_mm??0);
    innerR.fill(blank?.bore_mm??0);
    columns.fill(null);
    for(const tile of tiles)dirty.add(tile);
  }
  reset();
  // Recover the programmed turning radius at a section only after an
  // actual removal in that section. Live cuts leave the profile alone.
  function profile(step,gone){
    const move=spec.turning[step];
    if(!move||Math.abs(move.dz)<1e-10)return;
    let last=-1;
    for(const id of gone){
      const layer=(id/stride)|0;
      if(layer===last)continue;
      last=layer;
      const t=Math.max(0,Math.min(1,(lo[2]+(layer+.5)*dz-move.z)/move.dz));
      const r=move.x+t*move.dx;
      if(move.inner)innerR[layer]=Math.max(innerR[layer],r);
      else outerR[layer]=Math.min(outerR[layer],r);
    }
  }
  function invalidate(index){
    const i=index%stride;
    if(!columns[i])return;
    columns[i]=null;
    const x=i%nx,y=(i/nx)|0;
    for(let b=Math.floor(Math.max(0,y-3)/side);b<=Math.floor(Math.min(ny-1,y+3)/side);b++)
      for(let a=Math.floor(Math.max(0,x-3)/side);a<=Math.floor(Math.min(nx-1,x+3)/side);a++)
        dirty.add(tiles[b*cols+a]);
  }
  function column(x,y){
    if(x<0||x>=nx||y<0||y>=ny)return outside;
    const i=x+y*nx;
    if(columns[i])return columns[i];
    const runs=[];
    let owner=owners[i];
    for(let z=1,j=i+stride;z<nz;z++,j+=stride){
      if(owners[j]!==owner){
        runs.push(z,owner);
        owner=owners[j];
      }
    }
    runs.push(nz,owner);
    return columns[i]=runs;
  }
  function equal(a,b){
    if(a.length!==b.length)return false;
    for(let i=0;i<a.length;i++)if(a[i]!==b[i])return false;
    return true;
  }
  function mask(x,y,z){
    if(z<0||z>=nz)return 0;
    const i=z*stride+y*nx+x;
    return (x>0&&y>0&&owners[i-nx-1]===-1?1:0) |
      (x<nx&&y>0&&owners[i-nx]===-1?2:0) |
      (x>0&&y<ny&&owners[i-1]===-1?4:0) |
      (x<nx&&y<ny&&owners[i]===-1?8:0);
  }
  // Project only onto an actual stock or turned boundary. A shallow
  // live-tool recess near the OD must not be pulled back to the blank.
  function radialBoundary(x,y,z){
    if(x===0||y===0||x===nx||y===ny)return true;
    const i=z*stride+y*nx+x;
    for(const j of [i,i-1,i-nx,i-nx-1]){
      const owner=owners[j];
      if(owner===-2||spec.turned.has(owner))return true;
    }
    return false;
  }
  // Use a common corner on all faces. The section's two edge midpoints
  // give the contour at a stair step. Preserve sharp rectangular corners.
  const dirs=Array.from({length:16},(_,m)=>{
    const x=(m&1)+((m>>2)&1)-((m>>1)&1)-(m>>3);
    const y=(m&1)+((m>>1)&1)-((m>>2)&1)-(m>>3);
    const k=Math.hypot(x,y)||1;
    return [x/k,y/k];
  });
  // Estimate the tangent from a symmetric local stencil instead of
  // lighting each stair step as an independent face.
  const weights=[1,3,5,5,3,1];
  let buffer,used;
  function vertex(x,y,z,normal,shade){
    const below=mask(x,y,z-1),above=mask(x,y,z);
    const m=above===0||above===15?below:above;
    let px=lo[0]+dx*x,py=lo[1]+dy*y;
    let ax=0,ay=0;
    if(m!==0&&m!==15){
      [ax,ay]=dirs[m];
      const r=blank?Math.hypot(px,py):0;
      const level=m===above?z:z-1;
      const outsideR=outerR[level],insideR=innerR[level];
      const outer=blank&&Math.abs(r-outsideR)<=dx*1.18;
      const bore=blank&&insideR>0&&Math.abs(r-insideR)<=dx*1.18;
      const circular=r>0 && (outer||bore) && (outer?1:-1)*(px*ax+py*ay)>r*.5 && radialBoundary(x,y,level);
      if(circular){
        const radii=outer?outerR:innerR;
        const other=radii[level===z?z-1:z];
        const target=Math.abs(other-radii[level])<dx*1.1?(radii[level]+other)/2:radii[level];
        const scale=target/r;
        ax=px/r*(outer?1:-1); ay=py/r*(outer?1:-1);
        px*=scale; py*=scale;
      } else if(ax&&ay&&x>0&&x<nx&&y>0&&y<ny){
        const left=mask(x-1,y,level),right=mask(x+1,y,level);
        const up=mask(x,y-1,level),down=mask(x,y+1,level);
        const straightX=left===3||left===12||right===3||right===12;
        const straightY=up===5||up===10||down===5||down===10;
        if(straightX&&straightY){
          ax=ay=0;
        }else{
          const convex=m===1||m===2||m===4||m===8;
          const offset=convex ? .25 : -.25;
          px-=Math.sign(ax)*dx*offset;
          py-=Math.sign(ay)*dy*offset;
        }
      }
      if(!circular && Math.abs(normal)!==3 && (ax||ay) && x>=3 && x<=nx-3 && y>=3 && y<=ny-3){
        let sx=0,sy=0;
        for(let j=0;j<6;j++){
          const first=level*stride+(y+j-3)*nx+x-3;
          for(let i=0;i<6;i++)if(owners[first+i]===-1){
            const weight=weights[i]*weights[j];
            sx+=weight*(2.5-i);sy+=weight*(2.5-j);
          }
        }
        const len=Math.hypot(sx,sy);
        if(sx*ax+sy*ay>len*.5){ax=sx/len;ay=sy/len;}
      }
    }
    const nzAxis=Math.abs(normal)===3;
    if(!nzAxis && !(ax||ay)){
      ax=Math.abs(normal)===1?normal:0;
      ay=Math.abs(normal)===2?normal/2:0;
    }
    const a=buffer.array;
    a[used++]=px;a[used++]=py;a[used++]=lo[2]+dz*z;
    a[used++]=nzAxis?0:ax;a[used++]=nzAxis?0:ay;a[used++]=nzAxis?normal/3:0;
    a[used++]=shade.r;a[used++]=shade.g;a[used++]=shade.b;
  }
  function reserve(){
    if(buffer&&buffer.array.length>=used+36)return;
    const next=new T.InterleavedBuffer(new Float32Array(buffer?buffer.array.length*2:128*36),9);
    next.setUsage(T.DynamicDrawUsage);
    if(buffer)next.array.set(buffer.array);
    buffer=next;
  }
  function cap(x,end,y,z,sign,owner){
    reserve();
    const shade=shades[owner<0?0:owner+1],a=sign>0?x:end,b=sign>0?end:x;
    vertex(a,y,z,sign,shade);vertex(b,y,z,sign,shade);
    vertex(b,y+1,z,sign,shade);vertex(a,y+1,z,sign,shade);
  }
  function nextBreak(c,z,end){
    for(let i=0;i<c.length;i+=2)if(c[i]>z)return Math.min(c[i],end);
    return end;
  }
  function wall(x,y,axis,a,b){
    let i=0,j=0,z=0;
    while(z<nz){
      const next=Math.min(a[i],b[j]),left=a[i+1],right=b[j+1];
      if((left===-1)!==(right===-1)){
        const sign=left===-1?axis:-axis;
        const owner=left===-1?right:left,shade=shades[owner<0?0:owner+1];
        const forward=sign===1||sign===-2;
        const ox=axis===2?1:0,oy=axis===1?1:0;
        const u=forward?x:x+ox,v=forward?y:y+oy;
        const r=forward?x+ox:x,s=forward?y+oy:y;
        // Split at all neighboring changes. Otherwise a long wall can span
        // a groove while its adjacent surface already follows the cut.
        let start=z;
        while(start<next){
          let end=next;
          for(let step=-1;step<=1;step+=2){
            const p=x+ox*step,q=y+oy*step;
            end=nextBreak(column(p,q),start,end);
            end=nextBreak(column(p-oy,q-ox),start,end);
          }
          reserve();
          vertex(u,v,start,sign,shade);vertex(r,s,start,sign,shade);
          vertex(r,s,end,sign,shade);vertex(u,v,end,sign,shade);
          start=end;
        }
      }
      if(a[i]===next)i+=2;
      if(b[j]===next)j+=2;
      z=next;
    }
  }
  function rebuild(tile){
    const {mesh,x:x0,y:y0}=tile;
    const x1=Math.min(nx,x0+side),y1=Math.min(ny,y0+side);
    used=0;buffer=tile.buffer;
    for(let y=y0;y<y1;y++){
      let capEnd=x0;
      for(let x=x0;x<x1;x++){
        const a=column(x,y);
        wall(x,y,1,column(x-1,y),a);
        wall(x,y,2,column(x,y-1),a);
        if(x===nx-1)wall(nx,y,1,a,outside);
        if(y===ny-1)wall(x,ny,2,a,outside);
        if(x<capEnd)continue;
        capEnd=x+1;
        while(capEnd<x1 && equal(a,column(capEnd,y)) &&
          equal(column(x,y-1),column(capEnd,y-1)) && equal(column(x,y+1),column(capEnd,y+1)))capEnd++;
        for(let i=0;i<a.length;i+=2)if(a[i+1]===-1){
          // Keep end cells separate so the span never bypasses a corner.
          for(let start=x;start<capEnd;){
            const end=start===x||start===capEnd-1?start+1:capEnd-1;
            cap(start,end,y,i?a[i-2]:0,-3,i?a[i-1]:-2);
            cap(start,end,y,a[i],3,a[i+3]??-2);
            start=end;
          }
        }
      }
    }
    mesh.visible=used>0;
    if(!used)return;
    if(buffer!==tile.buffer){
      tile.buffer=buffer;
      mesh.geometry.dispose();
      const geo=mesh.geometry=new T.BufferGeometry();
      for(const [i,key] of ["position","normal","color"].entries())
        geo.setAttribute(key,new T.InterleavedBufferAttribute(buffer,3,3*i));
      const count=buffer.array.length/36;
      const indices=new (count>16384?Uint32Array:Uint16Array)(count*6);
      for(let i=0;i<count;i++){
        const k=i*4;
        indices.set([k,k+1,k+2,k,k+2,k+3],6*i);
      }
      geo.setIndex(new T.BufferAttribute(indices,1));
      geo.boundingBox=new T.Box3(new T.Vector3(lo[0]+(x0-1)*dx,lo[1]+(y0-1)*dy,lo[2]),
        new T.Vector3(lo[0]+(x1+1)*dx,lo[1]+(y1+1)*dy,lo[2]+nz*dz));
      geo.boundingSphere=geo.boundingBox.getBoundingSphere(new T.Sphere());
    }
    mesh.geometry.setDrawRange(0,used/6);
    buffer.clearUpdateRanges();
    buffer.addUpdateRange(0,used);
    buffer.needsUpdate=true;
  }
  return {
    reset,invalidate,profile,
    update(){for(const tile of dirty)rebuild(tile);dirty.clear();},
    targets(out){for(const {mesh} of tiles)if(mesh.visible)out.push(mesh);}
  };
}
