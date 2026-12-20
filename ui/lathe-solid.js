import * as T from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

// Machine Z runs along world X. Each sampled column contains disjoint
// radial intervals, so a through bore or a parted gap stays open.
export function latheSolid(host, stock, extent, palette, head) {
  const renderer = new T.WebGLRenderer({antialias:true});
  renderer.setPixelRatio(Math.min(2, devicePixelRatio));
  const scene = new T.Scene();
  scene.background = new T.Color(0x1e2b2c);
  const length = stock.length_mm, radius = stock.od_mm/2;
  const forward=extent.support?extent.support.end-extent.front:0;
  const size = Math.max(length+(head.at(-1)?.hi??0)+forward, extent.x1 - extent.x0);
  const camera = new T.PerspectiveCamera(34,1,size/1000,size*30);
  const orbit = new OrbitControls(camera,renderer.domElement);
  orbit.target.set(extent.front-(length+(head.at(-1)?.hi??0)-forward)/2,0,0);
  camera.position.copy(orbit.target).addScaledVector(new T.Vector3(.7,.45,1.8),size);
  orbit.update();
  const sun = new T.DirectionalLight(0xfff5e4,2.2);
  sun.position.set(4,7,3);
  scene.add(sun,new T.HemisphereLight(0xf6fcff,0xb0c0d4,1.6));
  const material = color => new T.MeshStandardMaterial({color,metalness:.27,roughness:.48,side:T.DoubleSide});
  const blank = new T.Mesh(new T.BufferGeometry(),material(0xffffff));
  blank.material.vertexColors = true;
  scene.add(blank);
  const colors = palette.map(rgb => new T.Color().setRGB(...rgb.map(c=>c/255),T.SRGBColorSpace));
  const jawHeight = extent.jawR-radius;
  for(let k=0;k<3 && jawHeight>0;k++){
    const jaw = new T.Mesh(new T.BoxGeometry(extent.jawL,jawHeight,radius*.55),material(0x718592));
    jaw.rotation.x = k*2*Math.PI/3;
    jaw.position.x = extent.chuckZ-extent.jawL/2;
    jaw.translateY(radius+jawHeight/2);
    scene.add(jaw);
  }
  const housing=material(0x6f95ac);
  for(const s of head){
    const g=s.round ? new T.CylinderGeometry(s.b,s.a,s.hi-s.lo,64).rotateZ(Math.PI/2)
      : new T.BoxGeometry(s.hi-s.lo,2*s.a,2*s.b);
    const mesh=new T.Mesh(g,housing);
    mesh.position.set(extent.back-(s.lo+s.hi)/2,s.x,s.y);
    scene.add(mesh);
  }
  const supportMetal=extent.support && material(0x87a7af);
  if(extent.support){
    const {z,r,end,point}=extent.support;
    const shell=(lo,hi,a,b)=>{
      const shape=new T.CylinderGeometry(a,b,hi-lo,64).rotateZ(Math.PI/2);
      const mesh=new T.Mesh(shape,supportMetal);
      mesh.position.x=(lo+hi)/2;
      scene.add(mesh);
    };
    if(point>0)shell(z,z+point,0,r);
    shell(z+point,end,r,r);
  }
  const tools = new Map();
  function toolMesh(tool){
    if(tools.has(tool))return tools.get(tool);
    const body = new T.Group();
    for(const {poly, radius_mm:r, cutting} of tool.shapes){
      const depth = cutting ? radius*.15 : radius*.35;
      const metal = material(cutting ? 0xf4bf55 : 0x8699ac);
      if(poly.length>2){
        const outline = new T.Shape(poly.map(([z,x])=>new T.Vector2(z,x)));
        const g = new T.ExtrudeGeometry(outline,{depth,bevelEnabled:r>0,bevelSize:r,bevelThickness:r*.25,bevelSegments:3});
        body.add(new T.Mesh(g.translate(0,0,-depth/2),metal));
      }else{
        for(const [z,x] of poly){
          const cap = new T.CylinderGeometry(r,r,depth,40).rotateX(Math.PI/2).translate(z,x,0);
          body.add(new T.Mesh(cap,metal));
        }
        if(poly.length===2){
          const [[a,b],[c,d]]=poly;
          const bar=new T.BoxGeometry(Math.hypot(c-a,d-b),2*r,depth);
          body.add(new T.Mesh(bar.rotateZ(Math.atan2(d-b,c-a)).translate((a+c)/2,(b+d)/2,0),metal));
        }
      }
    }
    scene.add(body);
    tools.set(tool,body);
    return body;
  }
  const count=128, circle=Array.from({length:count},(_,i)=>{
    const a=i*Math.PI*2/count;
    return [Math.cos(a),Math.sin(a)];
  });
  // Reuse dynamic vertex storage. The two possible windings share one
  // immutable index buffer by reversing the order of each ring's vertices.
  let data, capacity=0;
  function grow(used){
    capacity=Math.max(32,capacity*2);
    const vertices=capacity*count*2;
    const next=new T.InterleavedBuffer(new Float32Array(vertices*9),9);
    next.setUsage(T.DynamicDrawUsage);
    if(data)next.array.set(data.array.subarray(0,used));
    data=next;
    const ix=new Uint32Array(vertices*3);
    for(let a=0,j=0;a<vertices;a+=2){
      const b=(a+2)%(2*count)===0?a+2-2*count:a+2;
      ix[j++]=a;ix[j++]=b;ix[j++]=a+1;
      ix[j++]=b;ix[j++]=b+1;ix[j++]=a+1;
    }
    blank.geometry.dispose();
    const g=blank.geometry=new T.BufferGeometry();
    for(const [i,key] of ["position","normal","color"].entries())
      g.setAttribute(key,new T.InterleavedBufferAttribute(data,3,3*i));
    g.setIndex(new T.BufferAttribute(ix,1));
    blank.frustumCulled=false;
    g.boundingSphere=new T.Sphere(new T.Vector3(),size*2);
  }
  function rebuild(rows, pitch, owners){
    let used=0;
    function band(z0,r0,z1,r1,owner,sign){
      const length=Math.hypot(z1-z0,r1-r0);
      if(length<1e-10)return;
      if(!data||used===data.array.length)grow(used);
      const color=colors[owner+1],out=data.array;
      const axial=z0===z1;
      const nx=axial?sign:sign*(r0-r1)/length,nr=sign*(z1-z0)/length;
      const forward=(axial?-sign:sign)>0;
      for(let i=0;i<count;i++){
        const [c,s]=circle[forward?i:count-1-i];
        for(let j=0;j<2;j++){
          const r=j?r1:r0;
          out[used++]=j?z1:z0;out[used++]=c*r;out[used++]=s*r;
          out[used++]=nx;out[used++]=nr*c;out[used++]=nr*s;
          out[used++]=color.r;out[used++]=color.g;out[used++]=color.b;
        }
      }
    }
    // Expose only the part of each end face missing in the adjacent column.
    function wall(z,spans,neighbor,removed,sign){
      const expose=(a,b)=>{
        let start=a;
        for(const [lo,hi,color] of removed??[]){
          if(hi<=start || lo>=b)continue;
          if(lo>start)band(z,start,z,lo,-1,sign);
          start=Math.min(b,hi);
          band(z,Math.max(a,lo),z,start,color,sign);
          if(start>=b)break;
        }
        if(start<b)band(z,start,z,b,-1,sign);
      };
      for(const [lo,hi] of spans){
        let r=lo;
        for(const [a,b] of neighbor){
          if(a>r)expose(r,Math.min(a,hi));
          r=Math.max(r,b);
          if(r>=hi)break;
        }
        if(r<hi)expose(r,hi);
      }
    }
    const edges=rows.map(([,spans],i)=>spans.flatMap(([a,b])=>[
      owners[i].find(run=>run[1]===a)?.[2]??-1, owners[i].find(run=>run[0]===b)?.[2]??-1
    ]));
    for(let i=0;i<rows.length;){
      const spans=rows[i][1], start=i++;
      const sameEdges=j=>edges[start].every((color,k)=>color===edges[j][k]);
      while(i<rows.length && rows[i][1].length===spans.length && sameEdges(i) &&
        spans.every(([a,b],k)=>a===rows[i][1][k][0] && b===rows[i][1][k][1]))i++;
      const z0=rows[start][0]-pitch/2,z1=rows[i-1][0]+pitch/2;
      // Join adjacent samples on slopes. Keep steep shoulders, bores and
      // changes in material topology as explicit annular faces.
      const smooth = j => spans.length===1 && rows[j]?.[1].length===1 &&
        sameEdges(j) && spans[0].every((r,k)=>Math.abs(r-rows[j][1][0][k])<=pitch*2);
      const prev=smooth(start-1), next=smooth(i);
      for(const [index,[a,b]] of spans.entries()){
        for(const [r,k,sign] of [[a,0,-1],[b,1,1]]){
          if(!r)continue;
          const left=prev?(r+rows[start-1][1][0][k])/2:r;
          const right=next?(r+rows[i][1][0][k])/2:r;
          const color=edges[start][2*index+k];
          if(i===start+1)band(z0,left,z1,right,color,sign);
          else{
            if(left!==r)band(z0,left,rows[start][0],r,color,sign);
            band(left===r?z0:rows[start][0],r,right===r?z1:rows[i-1][0],r,color,sign);
            if(right!==r)band(rows[i-1][0],r,z1,right,color,sign);
          }
        }
      }
      if(!prev)wall(z0,spans,rows[start-1]?.[1]??[],owners[start-1],-1);
      if(!next)wall(z1,spans,rows[i]?.[1]??[],owners[i],1);
    }
    blank.geometry.setDrawRange(0,used/3);
    if(data){
      data.clearUpdateRanges();
      data.addUpdateRange(0,used);
      data.needsUpdate=true;
    }
  }
  const render=()=>renderer.render(scene,camera);
  orbit.addEventListener("change",render);
  renderer.domElement.className="lathe-solid";
  host.append(renderer.domElement);
  let lastFrame=-1, lastWidth=0, lastHeight=0;
  return {
    update(section,pitch,tool,move,side,headHit,supportHit){
      supportMetal?.color.setHex(supportHit?0xeb5446:0x87a7af);
      housing.color.setHex(headHit?0xeb5446:0x6f95ac);
      if(lastFrame!==section.frame){
        rebuild(section.rows,pitch,section.owners);
        lastFrame=section.frame;
      }
      for(const mesh of tools.values())mesh.visible=false;
      if(tool && move){
        const mesh=toolMesh(tool);
        mesh.visible=true;
        mesh.position.set(move.to[0],side*move.to[1],0);
        mesh.rotation.x=side===-1?Math.PI:0;
      }
      const w=Math.max(1,host.clientWidth),h=Math.max(1,host.clientHeight);
      if(lastWidth!==w || lastHeight!==h){
        lastWidth=w;lastHeight=h;
        renderer.setSize(w,h,false);
        camera.aspect=w/h;
        camera.updateProjectionMatrix();
      }
      render();
    },
    dispose(){
      orbit.dispose();
      scene.traverse(o=>{o.geometry?.dispose();o.material?.dispose();});
      renderer.dispose();
      renderer.domElement.remove();
    }
  };
}
