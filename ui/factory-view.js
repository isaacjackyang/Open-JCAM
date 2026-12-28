import * as THREE from 'three';
import {OrbitControls} from 'three/examples/jsm/controls/OrbitControls.js';
export function create(el,onPick){
  const T=THREE, scene=new T.Scene(),camera=new T.OrthographicCamera(-1,1,1,-1,0.01,1e5);
  let renderer;
  try{renderer=new T.WebGLRenderer({alpha:true,antialias:true})}catch{ return flatView(el,onPick) }
  el.append(renderer.domElement);
  const controls=new OrbitControls(camera,renderer.domElement);
  camera.up.set(0,0,1);
  controls.enablePan=false;controls.minZoom=.38;controls.maxZoom=5;
  const body=new T.Group();scene.add(body);
  scene.add(new T.HemisphereLight(0xf5fbff,0xc1ced6,1.65));
  for(const [x,y,z,b] of [[-2,-4,7,2.0],[3,2,1,1.1]]){
    const l=new T.DirectionalLight(0xffffff,b);l.position.set(x,y,z);scene.add(l);
  }
  let data, labels=[],size=[100,60,10],span=115,overhead=false;
  function draw(){
    renderer.render(scene,camera);
    for(const l of labels){
      const v=l.anchor.clone().project(camera);
      const show=v.z<1 && v.z>-1 && Math.abs(v.x)<.89 && Math.abs(v.y)<.85 && camera.position.z>span*.1;
      l.target.hidden=!show;
      if(show){l.target.style.left=(v.x+1)*50+'%';l.target.style.top=(1-v.y)*50+'%'}
    }
  }
  controls.addEventListener('change',draw);
  function fit(){
    const ratio=Math.max(1,el.clientWidth)/Math.max(1,el.clientHeight);
    const [x,y,z]=size;
    camera.lookAt(0,0,0);camera.updateMatrixWorld();
    let r=0;
    for(const a of [-.5,.5])for(const b of [-.5,.5])for(const c of [-.5,.5]){
      let p=new T.Vector3(x*a,y*b,z*c).applyMatrix4(camera.matrixWorldInverse);
      r=Math.max(r,Math.abs(p.x)/ratio,Math.abs(p.y));
    }
    const margin=overhead?1.25:1.23;
    Object.assign(camera,{top:r*margin,bottom:-r*margin,left:-r*margin*ratio,right:r*margin*ratio,far:span*20});
    camera.updateProjectionMatrix();draw();
  }
  function reset(flat=false){
    overhead=flat;
    camera.position.set(...(flat?[0,-.000001,2]:[.86,-1.74,1.66])).multiplyScalar(span);
    camera.zoom=1;controls.target.set(0,0,0);controls.update();fit();
  }
  function label(anchor,name,index,kind){
    const target=document.createElement('button');
    target.className='tag '+kind;
    target.innerText=name;
    target.title=name;
    target.onclick=()=>onPick(index);
    labels.push({anchor,target});el.append(target);
  }
  function clear(){
    while(body.children.length){
      const obj=body.children[0];body.remove(obj);obj.geometry.dispose();obj.material.dispose();
    }
    for(const l of labels)l.target.remove();labels=[];
  }
  function update(cad,setup,groups,focus,resetView=true,highlight=null,blank=null,done=[]){
    clear();
    const [lo,hi]=cad.bounds_mm;
    size=hi.map((v,i)=>v-lo[i]);span=Math.hypot(...size);
    const [X,Y,Z]=size;
    if(blank?.kind==="box"&&blank.allowance>0){
      const a=blank.allowance, s=blank.support;
      const front=setup.id==="A";
      const box=new T.BoxGeometry(X+2*a,Y+2*a,front?Z+2*a:Z+a);
      const outline=new T.LineSegments(new T.EdgesGeometry(box),new T.LineBasicMaterial({color:0xc5782c}));
      box.dispose();
      outline.position.z=front?0:a/2;
      body.add(outline);
      if(s){
        for(const sign of [-1,1]){
          const rail=new T.Mesh(new T.BoxGeometry(s.length,s.width,s.height),
            new T.MeshStandardMaterial({color:0x32787c,roughness:.6,transparent:true,opacity:.66}));
          rail.position.set(0,sign*(Y/2+(front?a:0)-s.width/2),-Z/2-(front?a:0)-s.height/2);
          body.add(rail);
        }
        // Include the full rails in the projection without changing CAD coordinates.
        size=[X+2*a,Y+2*a,Z+2*a+2*s.height];
      }
    }
    const proj=q=>setup.model_axes.map((a,i)=>a.reduce((s,c,j)=>s+c*(q[j]-setup.model_origin_mm[j]),0)+[-X/2,-Y/2,Z/2][i]);
    const verts=[];
    for(const f of cad.faces)for(const tri of f.triangles_mm)for(const q of tri)verts.push(...proj(q));
    const geom=new T.BufferGeometry();
    geom.setAttribute('position',new T.Float32BufferAttribute(verts,3));geom.computeVertexNormals();
    const sheet=new T.Mesh(geom,new T.MeshStandardMaterial({color:0xb0c5d3,metalness:.27,roughness:.7,side:T.DoubleSide,polygonOffset:true,polygonOffsetFactor:1,polygonOffsetUnits:1}));
    body.add(sheet);
    if(highlight){
      const faces=new Set(highlight.faces);
      const selected=[];
      for(const f of cad.faces)if(faces.has(f.id))for(const tri of f.triangles_mm)for(const p of tri)selected.push(...proj(p));
      const g=new T.BufferGeometry();
      g.setAttribute('position',new T.Float32BufferAttribute(selected,3));
      body.add(new T.Mesh(g,new T.MeshBasicMaterial({color:0xdf7818,side:T.DoubleSide,transparent:true,opacity:.72})));
    }
    const segments=[];
    for(const e of cad.edges)for(let j=1;j<e.points_mm.length;j++)segments.push(...proj(e.points_mm[j-1]),...proj(e.points_mm[j]));
    const edges=new T.BufferGeometry();edges.setAttribute('position',new T.Float32BufferAttribute(segments,3));
    body.add(new T.LineSegments(edges,new T.LineBasicMaterial({color:0x455b71,transparent:true,opacity:.73})));
    for(const h of done){
      const radius=h.dia/2+span*.005;
      const pts=Array.from({length:81},(_,i)=>new T.Vector3(h.x-X/2+radius*Math.cos(Math.PI*i/40),
        h.y-Y/2+radius*Math.sin(Math.PI*i/40),Z/2+span*.00025));
      const line=new T.Line(new T.BufferGeometry().setFromPoints(pts),new T.LineDashedMaterial({
        color:0x23445f,dashSize:radius*.36,gapSize:radius*.26}));
      line.computeLineDistances();body.add(line);
    }
    for(const g of groups){
      const active=g.idx===focus;
      const color=active?0x007565:g.rule.kind==='review'?0xd08204:0x3270b7;
      for(const h of g.holes){
        const r=(h.bore||h.dia)/2, center=[h.x-X/2,h.y-Y/2,Z/2+h.top];
        const ring=new T.RingGeometry(r*.99,r+Math.min(.2*r,span*(active?.009:.0055)),80);
        const m=new T.Mesh(ring,new T.MeshBasicMaterial({color,side:T.FrontSide}));
        m.position.set(...center);m.position.z+=span*.00025;body.add(m);
        const wall=new T.Mesh(new T.CylinderGeometry(r*.987,r*.987,h.top-h.bottom,64,1,true),new T.MeshBasicMaterial({color,transparent:true,opacity:active?.72:.29,side:T.DoubleSide}));
        wall.rotation.x=Math.PI/2;wall.position.set(...center);wall.position.z-=(h.top-h.bottom)*.5;body.add(wall);
      }
      const h=g.holes[0];
      if(h)label(new T.Vector3(h.x-X/2,h.y-Y/2,Z/2+h.top),g.no,g.idx,active?'active':g.rule.kind==='review'?'warn':'');
    }
    if(resetView)reset(false);else draw();
    data=cad;
  }
  const resizer=new ResizeObserver(()=>{ renderer.setPixelRatio(Math.min(2,devicePixelRatio));renderer.setSize(el.clientWidth,el.clientHeight,false);if(data)fit() });
  resizer.observe(el);
  return {update,reset,dispose(){resizer.disconnect();controls.dispose();clear();renderer.dispose();renderer.forceContextLoss()}};
}
// Orthographic projection for systems where WebGL is unavailable.
function flatView(el,pick){
  let svg;
  return {reset(){},dispose(){},update(cad,s,groups,focus,resetView,highlight,blank,done=[]){
    el.replaceChildren();const [lo,hi]=cad.bounds_mm,[X,Y]=hi.map((a,k)=>a-lo[k]);
    const make=(node,attrs)=>{const n=document.createElementNS('http://www.w3.org/2000/svg',node);for(const k in attrs)n.setAttribute(k,attrs[k]);return n};
    svg=make('svg',{viewBox:[-.12*X,-.12*Y,1.24*X,1.24*Y].join(' '),width:'100%',height:'100%'});
    el.append(svg);
    for(const e of cad.edges){
      const pts=e.points_mm.map(q=>[q[0]-lo[0],s.id==='A'?hi[1]-q[1]:q[1]-lo[1]].join(','));
      svg.append(make('polyline',{points:pts.join(' '),stroke:highlight?.edges?.includes(e.id)?'#df7818':'#7592a5','stroke-width':X*.002,fill:'none'}));
    }
    for(const h of done)svg.append(make("circle",{cx:h.x,cy:Y-h.y,r:h.dia/2+X*.005,fill:"none",stroke:"#23445f","stroke-dasharray":"1 1"}));
    for(const g of groups)for(const h of g.holes){
      const n=make('circle',{cx:h.x,cy:Y-h.y,r:(h.bore||h.dia)/2,fill:g.idx===focus?'#007565':'#3270b7'});n.onclick=()=>pick(g.idx);svg.append(n);
    }
  }};
}
