import * as T from 'three';
import {OrbitControls} from 'three/examples/jsm/controls/OrbitControls.js';

// All preview geometry, including the reported tool and point of closest
// approach, is in the active setup. Only CAD data needs the model transform.
const finite = p => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite);
const colors = {base:0x345166,jaw:0x6c879b,parallel:0x159688,clamp:0x826da3,
  stock:0xbd771e,cutter:0xf6b545,shank:0x90a9bc,holder:0x385a75};
const events = {clear:0x008577,near:0xe38600,collision:0xe23030};
const hex = c => '#'+c.toString(16).padStart(6,'0');
const sun=[-.42,-.28,1];
const guideColors={parallel:0x007d70,jaw:0x296aa8,clamp:0x694aac};

// Guide positions share the setup's local XYZ frame. Never overlay a
// teaching pose on a reported clearance event or confuse it with a move.
function guideData(input,size,side){
  if(!['fixture','flip','zero','tool','program','measure'].includes(input?.kind))return null;
  const points=input.points??[],index=input.focus??0;
  const valid=h=>h&&[h.x,h.y,h.top].every(Number.isFinite);
  const target=valid(points[index])?points[index]:null;
  const [w,h,t]=size,span=Math.hypot(...size),center=[w/2,h/2,-t/2];
  const turn=input.kind==='flip'&&input.from===(side==='A'?'B':'A');
  const radius=Math.hypot(h,t)/2,margin=span*.07;
  const axis=[[-margin,center[1],center[2]],[w+margin,center[1],center[2]]];
  const arc=Array.from({length:41},(_,i)=>{
    const a=-Math.PI/2+i*Math.PI/40;
    return [w+margin,center[1]+(radius+margin)*Math.cos(a),center[2]+(radius+margin)*Math.sin(a)];
  });
  // Model axes of A and B differ by 180° about X. Reserve the complete
  // sweep for framing, so neither the camera nor the flip axis drifts.
  const frame=turn?[...axis,...arc]:[];
  if(turn)for(const x of [0,w])for(const y of [-radius,radius])for(const z of [-radius,radius])
    frame.push([x,center[1]+y,center[2]+z]);
  const origin=finite(input.origin)?input.origin:[0,0,0];
  const axes=origin.map((_,i)=>origin.map((v,j)=>i===j?v+span*.23:v));
  if(input.kind==='zero')frame.push(origin,...axes);
  return {kind:input.kind,center,side,from:input.from,points:points.filter(valid),index,target,
    tool:input.kind==='tool'?input.tool:null,turn,axis,arc,frame,origin,axes,angle:0};
}

function startFlip(el,data,render){
  let id;
  if(data.guide?.turn){
    const finish=()=>{el.dataset.guideFlip='done';};
    if(matchMedia('(prefers-reduced-motion: reduce)').matches)finish();
    else{
      el.dataset.guideFlip='turning';
      let start=null;
      const tick=now=>{
        start??=now;
        const u=Math.min(1,(now-start)/1550);
        data.guide.angle=-Math.PI*(1-u*u*(3-2*u));
        render();
        if(u<1)id=requestAnimationFrame(tick);else finish();
      };
      tick(performance.now());
    }
  }
  return ()=>cancelAnimationFrame(id);
}

function toolBands(tool,event){
  if(event?.segments?.length)return event.segments;
  if(!tool)return [];
  const {diameter_mm:d,flute_mm:f,stickout_mm:s,holder_length_mm:l,holder_diameter_mm:h}=tool;
  const step=tool.holder_front_step;
  const band=(component,d,lo_mm,hi_mm)=>({component,radius_mm:d/2,lo_mm,hi_mm});
  const bands=[band('cutter',d,0,Math.min(f,s)),band('shank',tool.shank_diameter_mm??d,f,s)];
  if(step)bands.push(band('holder',step.diameter_mm,s,s+step.length_mm));
  bands.push(band('holder',h,s+(step?.length_mm??0),s+l));
  return bands;
}

function prepare(el,cad,setup,blank,options={}){
  const proj=q=>setup.model_axes.map(a=>a.reduce((s,c,j)=>s+c*(q[j]-setup.model_origin_mm[j]),0));
  const [lo,hi]=cad.bounds_mm, size=hi.map((v,i)=>v-lo[i]), [w,h,t]=size;
  const raw=blank?.kind==='box'&&blank.allowance>0, a=raw?blank.allowance:0;
  const support=raw?blank.support:null, front=setup.id==='A';
  const e=options.event, event=e&&(!e.side||e.side===setup.id)?e:null;
  const guide=event?null:guideData(options.guide,size,setup.id);
  const severity=event?.severity, accent=events[severity]??events.near;
  const struck=event&&severity!=='clear'?event.body:null;
  const boxes=[];
  const stock=options.stock;
  const showStock=options.showStock!==false&&!guide?.turn;
  if(showStock&&finite(stock?.min_mm)&&finite(stock?.max_mm)){
    boxes.push({kind:'stock',id:'stock',min_mm:stock.min_mm,max_mm:stock.max_mm});
  }else if(showStock&&raw){
    // After A only the unfinished band above the profiled reference edge
    // extends past the finished XY outline. Keep the finished face at -t.
    const floor=front?-t-a:support?Math.max(-t,a-support.grip-(blank.profile_gap_mm??1)):-t;
    boxes.push({kind:'stock',id:'stock',min_mm:[-a,-a,floor],max_mm:[w+a,h+a,a]});
  }
  // Use only the envelope returned by the engine. Never guess dimensions
  // for an unresolved, unavailable or stale workholding model.
  const bodies=guide?.turn||options.showFixtures===false?[]:(options.bodies??[]).filter(b=>
      b&&(!b.side||b.side===setup.id||b.side==='both')&&finite(b.min_mm)&&finite(b.max_mm)&&
      b.max_mm.every((n,i)=>n>b.min_mm[i]));
  for(const b of bodies)boxes.push(b);
  const span=Math.hypot(...size);
  const tool=event?options.tool:guide?.tool;
  const target=guide?.target;
  // Static tool identification above the modeled envelopes, never a
  // computed approach or an inferred safe plane. A face mill has no hole.
  const tip=event?(finite(event.tip_mm)?event.tip_mm:null):tool?
    [target?.x??w/2,target?.y??h/2,Math.max(0,target?.top??0,...boxes.map(b=>b.max_mm[2]))+span*.1]:null;
  const point=finite(event?.point_mm)?event.point_mm:event?tip:null;
  const path=finite(event?.from_mm)&&finite(event?.to_mm)?[event.from_mm,event.to_mm]:[];
  const bands=tip&&options.showTool!==false?toolBands(tool,event).filter(b=>
    [b.radius_mm,b.lo_mm,b.hi_mm].every(Number.isFinite)&&b.hi_mm>b.lo_mm&&b.radius_mm>0):[];
  Object.assign(el.dataset,{bodies:bodies.length,event:severity??'',tool:bands.length?event?.tool??tool?.id??'':'',side:setup.id});
  for(const k of ['guide','guideIndex','guideCount','guideTool','guideFrom','guideFlip'])delete el.dataset[k];
  if(guide)Object.assign(el.dataset,{guide:guide.kind,guideIndex:target?guide.index:'',
    guideCount:guide.points.length,guideTool:bands.length?tool?.id??'':'',guideFrom:guide.from??''});
  const cast=showStock&&blank?.data?.faces?blank.data:null;
  const stockPoint=q=>proj(q.map((x,i)=>x+(blank.offset?.[i]??0)));
  return {span,proj,boxes,event,accent,struck,tip,point,path,bands,cast,stockPoint,guide};
}

// Project helper lines from real setup points in both renderers. Strokes,
// arrows and labels stay screen-sized while the operator orbits or zooms.
function guideLayer(el,data,project){
  const g=data.guide;
  if(!g)return;
  const layer=document.createElementNS('http://www.w3.org/2000/svg','svg');
  layer.setAttribute('aria-hidden','true');
  layer.style.cssText='position:absolute;inset:0;width:100%;height:100%;pointer-events:none;overflow:hidden';
  const svg=(tag,attrs)=>{
    const node=document.createElementNS(layer.namespaceURI,tag);
    for(const [key,value] of Object.entries(attrs))node.setAttribute(key,value);
    layer.append(node);return node;
  };
  const path=(points,color,width=2,fill='none',dash='none')=>{
    for(const [stroke,w] of [['white',width+2],[color,width]])
      svg('polyline',{points:points.join(' '),stroke,'stroke-width':w,'stroke-linejoin':'round',
        'stroke-linecap':'round','stroke-dasharray':dash,fill,'fill-opacity':.27});
  };
  const arrow=(points,color)=>{
    const [x,y]=points.at(-1),[x0,y0]=points.at(-2);
    const a=Math.atan2(y-y0,x-x0),dx=Math.cos(a),dy=Math.sin(a);
    path(points,color,3);
    svg('polygon',{points:[[x+2*dx,y+2*dy],[x-10*dx-6*dy,y-10*dy+6*dx],[x-10*dx+6*dy,y-10*dy-6*dx]].join(' '),
      fill:color,stroke:'white','stroke-width':1});
  };
  const badge=([x,y],label,color)=>{
    const width=label.length*8+12;
    svg('rect',{x:x-width/2,y:y-10,width,height:20,rx:5,fill:color,stroke:'white','stroke-width':1.5});
    svg('text',{x,y:y+4,'text-anchor':'middle','font-family':'system-ui','font-size':12,'font-weight':700,
      fill:'white'}).textContent=label;
  };
  if(g.turn){
    const blue='#165d89';
    path(g.axis.map(project),blue,2,'none','6 5');
    arrow(g.arc.map(project),'#c45a05');
    badge(project(g.axis[0]),'X',blue);
    badge(project(g.arc[20]),'180°','#ad4d06');
    const [x,y,z]=g.center;
    const before=Math.cos(g.angle)<0;
    const r=before?z:-z;
    badge(project([x,y-r*Math.sin(g.angle),z+r*Math.cos(g.angle)]),before?g.from:g.side,blue);
  }else if(g.kind==='fixture'){
    for(const b of data.boxes){
      const {kind,min_mm:[x0,y0],max_mm:[x1,y1,z]}=b;
      if(!guideColors[kind])continue;
      const color=hex(guideColors[kind]);
      const corners=[[x0,y0,z],[x1,y0,z],[x1,y1,z],[x0,y1,z],[x0,y0,z]];
      path(corners.map(project),color,kind==='parallel'?2.3:1.6,color);
      if(kind==='jaw'){
        const y=b.id==='jaw-low'?y1:y0;
        for(const f of [.29,.71]){
          const x=x0+(x1-x0)*f;
          arrow([[x,y===y1?y0:y1,z],[x,y,z]].map(project),color);
        }
      }
    }
  }else if(g.kind==='zero'){
    const o=project(g.origin);
    g.axes.forEach((p,i)=>{
      const color=['#b63646','#007b52','#165dc0'][i],end=project(p);
      if(Math.hypot(end[0]-o[0],end[1]-o[1])<5)return;
      arrow([o,end],color);
      badge(end.map((v,j)=>v+(v-o[j])*.22),'XYZ'[i],color);
    });
    svg('circle',{cx:o[0],cy:o[1],r:6,fill:'#143756',stroke:'white','stroke-width':2});
    badge([o[0]-14,o[1]+15],'0','#143756');
  }else{
    const purple='#7438b0',teal='#006960';
    for(const h of g.points){
      const active=h===g.target,color=active?purple:teal;
      const r=h.dia/2;
      if(!(r>0&&Number.isFinite(r)))continue;
      path(Array.from({length:41},(_,i)=>project([h.x+r*Math.cos(Math.PI*i/20),h.y+r*Math.sin(Math.PI*i/20),h.top])),
        color,active?3:1.5,active?color:'none');
    }
    if(g.target){
      const {x,y,top}=g.target;
      const [px,py]=project([x,y,top]);
      if(g.kind==='tool'&&data.bands.length)path([[px,py],project(data.tip)],purple,2,'none','3 5');
      if(g.kind==='measure'){
        const dx=px>el.clientWidth*.65?-1:1,dy=py>45?-1:1;
        const label=[px+44*dx,py+34*dy];
        arrow([label,[px+6*dx,py+5*dy]],purple);
        badge(label,'#'+(g.index+1),purple);
      }
    }
    if(g.tool?.slot&&data.bands.length){
      const [x,y,z]=data.tip;
      const [px,py]=project([x,y,z+g.tool.stickout_mm]);
      badge([px+(px>el.clientWidth*.7?-40:40),py],'T'+g.tool.slot,'#254860');
    }
  }
  el.append(layer);return layer;
}

function reticle(el,color){
  const marker=document.createElementNS('http://www.w3.org/2000/svg','svg');
  marker.style.cssText='position:absolute;width:36px;height:36px;transform:translate(-50%,-50%);pointer-events:none';
  marker.setAttribute('aria-hidden','true');
  marker.setAttribute('viewBox','-18 -18 36 36');
  for(const [stroke,width] of [['#fff',5],[hex(color),2]]){
    const path=document.createElementNS(marker.namespaceURI,'path');
    path.setAttribute('d','M10 0a10 10 0 1 0-20 0a10 10 0 1 0 20 0 M-15 0h10 M5 0h10 M0 -15v10 M0 5v10');
    path.setAttribute('fill','none');path.setAttribute('stroke',stroke);path.setAttribute('stroke-width',width);
    marker.append(path);
  }
  el.append(marker);return marker;
}

// Lighting is fixed to the setup, not the camera. Cache both maps until the
// visible geometry changes. The translucent stock bounds and annotation meshes
// must never become large occluders or make the hole overlays look solid.
function setupShadows(renderer,scene){
  renderer.shadowMap.enabled=true;
  renderer.shadowMap.type=T.PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate=false;
  const key=new T.DirectionalLight(0xfff9ee,2.65);
  key.castShadow=true;
  key.shadow.mapSize.set(1024,1024);
  key.shadow.bias=-.00022;
  const ground=new T.Mesh(new T.PlaneGeometry(1,1),new T.ShadowMaterial({
    color:0x23415b,opacity:.21,depthWrite:false
  }));
  ground.receiveShadow=true;
  ground.renderOrder=-1;
  scene.add(key,key.target,ground);

  // Orthographic height and coverage of the real meshes. Mip levels give
  // soft local averages at two radii for contact and wider ambient shadows.
  // This is a height-field approximation, independent of the zoom level.
  const above=new T.OrthographicCamera();
  above.layers.set(1);
  const depth=new T.MeshDepthMaterial({side:T.DoubleSide});
  const heights=new T.WebGLRenderTarget(512,512,{
    generateMipmaps:true,minFilter:T.LinearMipmapLinearFilter
  });
  const frame=new T.Vector4();
  function shade(shader){
    shader.uniforms.setupFrame={value:frame};
    shader.uniforms.setupMap={value:heights.texture};
    shader.vertexShader='varying vec3 setupPos; uniform vec4 setupFrame;\n'+
      shader.vertexShader.replace('#include <project_vertex>',`
        #include <project_vertex>
        setupPos=((modelMatrix*vec4(transformed,1.0)).xyz-setupFrame.xyz)*setupFrame.w;
        setupPos.xy+=0.5;`);
    shader.fragmentShader=`
      varying vec3 setupPos;
      uniform sampler2D setupMap;
      float shadeAt(vec2 p,float radius,float lod) {
        vec4 h=textureLod(setupMap,p,lod);
        // Empty pixels contribute neither height nor coverage. The bias
        // prevents 8-bit height quantization from dimming a flat surface.
        return clamp((h.r-(setupPos.z+0.0022)*h.a)/radius,0.,h.a);
      }
      float surroundings(vec2 outward,float r,float lod){
        vec2 p=setupPos.xy+outward*1.9*r;
        vec2 s=vec2(r,0.);
        return .25*(shadeAt(p+s,r,lod)+shadeAt(p-s,r,lod)+
                    shadeAt(p+s.yx,r,lod)+shadeAt(p-s.yx,r,lod));
      }
      float contactShade(vec2 outward) {
        return .55*surroundings(outward,.011,2.4)+.45*surroundings(outward,.038,4.2);
      }
      `+shader.fragmentShader.replace('#include <tonemapping_fragment>',
        this.isShadowMaterial?
          'gl_FragColor.a += (1.-gl_FragColor.a)*.49*contactShade(vec2(0.));\n#include <tonemapping_fragment>':
          'gl_FragColor.rgb *= 1.-.62*contactShade(inverseTransformDirection(normal,viewMatrix).xy);\n#include <tonemapping_fragment>');
  }
  ground.material.onBeforeCompile=shade;
  return {
    solid(m,warning=false){
      m.layers.enable(1);
      m.castShadow=true;
      m.material.shadowSide=T.BackSide;
      // Preserve the full red/amber of the reported cutter and contact body.
      if(!warning){m.receiveShadow=true;m.material.onBeforeCompile=shade;}
      return m;
    },
    update(bounds){
      const d=Math.max(1,bounds.getSize(new T.Vector3()).length())*1.18;
      const center=bounds.getCenter(new T.Vector3()),bottom=bounds.min.z-d*.0006;
      ground.position.set(center.x,center.y,bottom);
      ground.scale.setScalar(2*d);
      key.target.position.copy(center);
      key.position.set(...sun).normalize().multiplyScalar(d).add(center);
      key.shadow.normalBias=d*.0009;
      Object.assign(key.shadow.camera,{left:-d/2,right:d/2,bottom:-d/2,top:d/2,near:d*.4,far:d*1.6});
      key.shadow.camera.updateProjectionMatrix();
      frame.set(center.x,center.y,bottom,1/d);
      above.position.set(center.x,center.y,bottom+d);
      Object.assign(above,{left:-d/2,right:d/2,bottom:-d/2,top:d/2,near:0,far:d});
      above.updateProjectionMatrix();
      scene.overrideMaterial=depth;
      renderer.setRenderTarget(heights);
      try{renderer.render(scene,above);}
      finally{
        scene.overrideMaterial=null;
        renderer.setRenderTarget(null);
      }
      renderer.shadowMap.needsUpdate=true;
    },
    dispose(){
      ground.geometry.dispose();ground.material.dispose();
      key.dispose();depth.dispose();heights.dispose();
    }
  };
}

export function create(el,onPick){
  const scene=new T.Scene(),camera=new T.OrthographicCamera(-1,1,1,-1,.01,1e5);
  let renderer;
  try{renderer=new T.WebGLRenderer({alpha:true,antialias:true});}
  catch{return flatView(el,onPick);}
  el.dataset.view='webgl';el.append(renderer.domElement);
  camera.up.set(0,0,1);
  const controls=new OrbitControls(camera,renderer.domElement);
  controls.minZoom=.3;controls.maxZoom=80;
  const body=new T.Group();scene.add(body);
  const shadows=setupShadows(renderer,scene);
  scene.add(new T.HemisphereLight(0xf5fbff,0xc1ced6,1.85));
  const fill=new T.DirectionalLight(0xe2efff,1.5);
  fill.position.set(3,2,1);scene.add(fill);
  const labels=[], extent=new T.Box3();
  let data,marker=null,overlay=null,cancelFlip,disposed=false;
  function draw(){
    if(disposed||!data)return;
    renderer.render(scene,camera);
    overlay?.remove();
    overlay=guideLayer(el,data,q=>{
      const p=new T.Vector3(...q).project(camera);
      return [(p.x+1)*el.clientWidth/2,(1-p.y)*el.clientHeight/2];
    });
    if(marker){
      const p=new T.Vector3(...data.point).project(camera);
      marker.style.left=(p.x+1)*50+'%';marker.style.top=(1-p.y)*50+'%';
    }
    for(const l of labels){
      const p=l.anchor.clone().project(camera);
      const show=Math.abs(p.z)<1&&Math.abs(p.x)<.9&&Math.abs(p.y)<.86&&camera.position.z>controls.target.z;
      l.target.hidden=!show;
      if(show){l.target.style.left=(p.x+1)*50+'%';l.target.style.top=(1-p.y)*50+'%';}
    }
  }
  controls.addEventListener('change',draw);
  function fit(){
    if(!data)return;
    const ratio=Math.max(1,el.clientWidth)/Math.max(1,el.clientHeight);
    camera.updateMatrixWorld();
    const center=extent.getCenter(new T.Vector3()).applyMatrix4(camera.matrixWorldInverse);
    let r=1;
    for(const obj of body.children){
      const bounds=obj.geometry.boundingBox;
      for(let i=0;i<8;i++){
        const p=new T.Vector3(...['x','y','z'].map((a,j)=>(i&(1<<j)?bounds.max:bounds.min)[a]));
        p.applyMatrix4(obj.matrixWorld).applyMatrix4(camera.matrixWorldInverse).sub(center);
        r=Math.max(r,Math.abs(p.x)/ratio,Math.abs(p.y));
      }
    }
    for(const q of data.guide?.frame??[]){
      const p=new T.Vector3(...q).applyMatrix4(camera.matrixWorldInverse).sub(center);
      r=Math.max(r,Math.abs(p.x)/ratio,Math.abs(p.y));
    }
    r*=data.guide?1.20:1.15;
    camera.top=r;camera.bottom=-r;camera.left=-r*ratio;camera.right=r*ratio;
    camera.updateProjectionMatrix();draw();
  }
  function reset(flat=false){
    if(!data)return;
    el.dataset.focus=flat?'top':'iso';
    const d=Math.max(1,extent.getSize(new T.Vector3()).length());
    controls.target.copy(extent.getCenter(new T.Vector3()));
    camera.position.set(...(flat?[0,-.000001,2]:data.vise?[1.6,1.1,1.2]:[.86,-1.74,1.5])).multiplyScalar(d).add(controls.target);
    camera.far=d*12;camera.zoom=1;controls.update();fit();
  }
  function focusEvent(){
    if(!data?.point)return;
    el.dataset.focus='event';
    const offset=camera.position.clone().sub(controls.target);
    controls.target.set(...data.point);camera.position.copy(controls.target).add(offset);
    const band=data.bands.find(b=>b.component===data.event.component);
    camera.zoom=T.MathUtils.clamp(Math.min(camera.top,camera.right)/Math.max(5,(band?.radius_mm??3)*2.6),1,controls.maxZoom);
    camera.updateProjectionMatrix();controls.update();draw();
  }
  function clear(){
    cancelFlip?.();cancelFlip=null;
    overlay?.remove();overlay=null;
    for(const obj of body.children){obj.geometry.dispose();obj.material.dispose();}
    body.clear();marker?.remove();marker=null;
    for(const l of labels)l.target.remove();
    labels.length=0;
  }
  function mesh(geometry,color,opacity=1){
    const m=new T.Mesh(geometry,new T.MeshStandardMaterial({color,metalness:.23,roughness:.56,
      side:T.DoubleSide,transparent:opacity<1,opacity,depthWrite:opacity===1,
      polygonOffset:true,polygonOffsetFactor:1,polygonOffsetUnits:1}));
    body.add(m);return m;
  }
  function lines(geometry,color,opacity=1){
    const edges=new T.LineSegments(geometry,new T.LineBasicMaterial({color,opacity,transparent:opacity<1}));
    body.add(edges);return edges;
  }
  function drawBox({id,kind,min_mm:lo,max_mm:hi}){
    const struck=id===data.struck, stock=kind==='stock';
    const center=lo.map((c,i)=>(c+hi[i])/2);
    const geo=new T.BoxGeometry(...lo.map((c,i)=>hi[i]-c));
    const guideColor=data.guide?.kind==='fixture'?guideColors[kind]:null;
    const color=struck?data.accent:guideColor??colors[kind]??colors.clamp;
    const opacity=stock?(struck?.18:.035):struck?.63:kind==='jaw'?.58:1;
    const solid=mesh(geo,color,opacity);
    solid.position.set(...center);
    if(!stock)shadows.solid(solid,struck);
    lines(new T.EdgesGeometry(geo),stock||struck?color:0x263e55,stock||struck?1:.67).position.set(...center);
  }
  function drawToolAndEvent(){
    const {event,tip,point,accent,path,bands,span}=data;
    for(const {radius_mm:r,lo_mm:lo,hi_mm:hi,component} of bands){
      const hit=event&&component===event.component&&event.severity!=='clear';
      const color=hit?accent:colors[component]??colors.shank;
      const tool=data.guide?.tool,angle=tool?.point_angle_deg;
      const drill=component==='cutter'&&['twist_drill','spot_drill'].includes(tool?.cutter_type);
      const pointLength=drill&&angle>0&&angle<180?Math.min(hi-lo,r/Math.tan(angle*Math.PI/360)):0;
      const geo=pointLength?
        new T.LatheGeometry([new T.Vector2(0,-(hi-lo)/2),new T.Vector2(r,-(hi-lo)/2+pointLength),
          new T.Vector2(r,(hi-lo)/2),new T.Vector2(0,(hi-lo)/2)],48).rotateX(Math.PI/2):
        new T.CylinderGeometry(r,r,hi-lo,48).rotateX(Math.PI/2);
      const pos=[tip[0],tip[1],tip[2]+(lo+hi)/2];
      shadows.solid(mesh(geo,color),hit).position.set(...pos);
      lines(new T.EdgesGeometry(geo,15),hit?accent:0x223949,.78).position.set(...pos);
    }
    if(path.length){
      const [a,b]=path.map(v=>new T.Vector3(...v)),distance=a.distanceTo(b);
      if(distance>1e-5){
        for(const [color,r,order] of [[0xffffff,.006,5],[accent,.003,6]]){
          const line=new T.Mesh(new T.CylinderGeometry(span*r,span*r,distance,12),
            new T.MeshBasicMaterial({color,depthTest:false,depthWrite:false,transparent:true}));
          line.quaternion.setFromUnitVectors(new T.Vector3(0,1,0),b.clone().sub(a).normalize());
          line.position.lerpVectors(a,b,.5);line.renderOrder=order;body.add(line);
        }
      }
    }
    if(!point)return;
    // Screen-sized crosshair stays visible through the blank/holder and at
    // every zoom. Do not infer a contact location from a bounding box.
    marker=reticle(el,accent);
  }
  function update(cad,setup,groups,focus,resetView=true,highlight=null,blank=null,done=[],options={}){
    if(disposed)return;
    clear();data=prepare(el,cad,setup,blank,options);
    const {boxes,span,proj,cast,stockPoint,guide}=data;
    // The STEP mesh illustrates a catalog setup. Keep the native envelopes
    // for clearance events, setup guides and the SVG fallback.
    data.vise=options.vise;
    if(data.vise){
      el.dataset.vise=data.vise.id;
      for(const {points,bands} of data.vise.groups)for(const {color,index} of bands){
        const geo=new T.BufferGeometry();
        geo.setAttribute('position',new T.Float32BufferAttribute(index.flatMap(i=>points[i]),3));
        geo.computeVertexNormals();
        shadows.solid(mesh(geo,color));
        lines(new T.EdgesGeometry(geo,26),0x182f42,.52);
      }
    }else delete el.dataset.vise;
    for(const b of boxes)if(!data.vise||!data.vise.replaces.includes(b.id))drawBox(b);
    function surface(faces,project,color,opacity){
      const vertices=[];
      for(const face of faces)for(const tri of face.triangles_mm)for(const q of tri)vertices.push(...project(q));
      if(!vertices.length)return;
      const geo=new T.BufferGeometry().setAttribute('position',new T.Float32BufferAttribute(vertices,3));
      geo.computeVertexNormals();return mesh(geo,color,opacity);
    }
    if(cast)surface(cast.faces,stockPoint,data.struck==='stock'?data.accent:colors.stock,.13);
    const part=surface(cad.faces,proj,0xb6cbd9,data.struck?.62:guide?.kind==='fixture'?.69:1);
    if(part)shadows.solid(part);
    if(highlight&&!guide){
      const faces=new Set(highlight.faces);
      surface(cad.faces.filter(f=>faces.has(f.id)),proj,0xdf7818,.88);
    }
    const segments=[];
    for(const e of cad.edges)for(let j=1;j<e.points_mm.length;j++)segments.push(...proj(e.points_mm[j-1]),...proj(e.points_mm[j]));
    if(segments.length)lines(new T.BufferGeometry().setAttribute('position',new T.Float32BufferAttribute(segments,3)),0x28475f,.78);
    for(const h of guide?.turn?[]:done){
      const r=h.dia/2+span*.005;
      const pts=Array.from({length:81},(_,i)=>new T.Vector3(h.x+r*Math.cos(Math.PI*i/40),h.y+r*Math.sin(Math.PI*i/40),span*.00025));
      const line=new T.Line(new T.BufferGeometry().setFromPoints(pts),new T.LineDashedMaterial({
        color:0x23445f,dashSize:r*.36,gapSize:r*.26}));
      line.computeLineDistances();body.add(line);
    }
    for(const g of guide?[]:groups){
      const active=g.idx===focus;
      const color=active?0x007565:g.rule.kind==='review'?0xd08204:0x3270b7;
      for(const h of g.holes){
        const r=(h.bore||h.dia)/2;
        const ring=new T.RingGeometry(r*.99,r+Math.min(.2*r,span*(active?.009:.0055)),64);
        const m=new T.Mesh(ring,new T.MeshBasicMaterial({color,side:T.FrontSide}));
        m.position.set(h.x,h.y,h.top+span*.00025);body.add(m);
        const wall=new T.Mesh(new T.CylinderGeometry(r*.987,r*.987,h.top-h.bottom,48,1,true),
          new T.MeshBasicMaterial({color,transparent:true,opacity:active?.72:.29,side:T.DoubleSide}));
        wall.rotation.x=Math.PI/2;wall.position.set(h.x,h.y,(h.top+h.bottom)/2);body.add(wall);
      }
      const h=g.holes[0];
      if(h&&!data.point){
        const target=document.createElement('button');
        target.type='button';target.className='tag '+(active?'active':g.rule.kind==='review'?'warn':'');
        target.textContent=g.no;target.title=g.no;target.onclick=()=>onPick(g.idx);
        labels.push({target,anchor:new T.Vector3(h.x,h.y,h.top)});el.append(target);
      }
    }
    if(data.event||data.bands.length)drawToolAndEvent();
    body.updateMatrixWorld();extent.makeEmpty();
    for(const obj of body.children)extent.expandByObject(obj);
    for(const q of guide?.frame??[])extent.expandByPoint(new T.Vector3(...q));
    if(data.point)extent.expandByPoint(new T.Vector3(...data.point));
    if(!extent.isEmpty())shadows.update(extent);
    if(resetView)reset();else draw();
    if(guide?.turn){
      // The blank and fixture are intentionally absent during the free
      // rotation. CAD mesh and edge geometry share one rigid transform.
      const pivot=new T.Vector3(...guide.center);
      cancelFlip=startFlip(el,data,()=>{
        const translation=pivot.clone().applyAxisAngle(new T.Vector3(1,0,0),guide.angle);
        for(const obj of body.children){
          obj.rotation.x=guide.angle;
          obj.position.copy(pivot).sub(translation);
        }
        body.updateMatrixWorld();
        shadows.update(extent);draw();
      });
    }
  }
  const resizer=new ResizeObserver(()=>{
    if(disposed||!el.clientWidth||!el.clientHeight)return;
    renderer.setPixelRatio(Math.min(2,devicePixelRatio));renderer.setSize(el.clientWidth,el.clientHeight,false);fit();
  });
  resizer.observe(el);
  return {update,reset,focusEvent,dispose(){
    disposed=true;resizer.disconnect();controls.removeEventListener('change',draw);controls.dispose();
    clear();data=null;shadows.dispose();renderer.dispose();renderer.forceContextLoss();renderer.domElement.remove();
  }};
}

// Without WebGL use SVG with the same setup, fixture envelopes and tool bands.
// The two projections are XY from above and an oblique view of the Z extents.
let nextFilter=0;
function flatView(el,pick){
  el.dataset.view='svg';
  const blurId='factory-contact-'+(++nextFilter);
  let snapshot,cancelFlip,flat=true;
  function draw(zoom=false){
    if(!snapshot)return;
    const {cad,groups,focus,highlight,done,data}=snapshot;
    const {proj,span,boxes,point,path,accent,tip,bands,event,guide}=data;
    const rotate=p=>{
      if(!guide?.turn)return p;
      const [,cy,cz]=guide.center,y=p[1]-cy,z=p[2]-cz,c=Math.cos(guide.angle),s=Math.sin(guide.angle);
      return [p[0],cy+c*y-s*z,cz+s*y+c*z];
    };
    const project=([x,y,z])=>flat?[x,-y]:[x*.87+y*.5,x*.27-y*.47-z*.84];
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.setAttribute('width','100%');svg.setAttribute('height','100%');
    const add=(tag,attrs,parent=svg)=>{
      const node=document.createElementNS(svg.namespaceURI,tag);
      for(const [k,v] of Object.entries(attrs))node.setAttribute(k,v);
      parent.append(node);return node;
    };
    const points=pts=>pts.map(p=>project(p).join(',')).join(' ');
    const line=(pts,color,width=1,fill='none',alpha=1)=>add('polyline',{
      points:points(pts),stroke:hex(color),'stroke-width':width,
      'vector-effect':'non-scaling-stroke',fill,'fill-opacity':alpha});
    const ring=(x,y,z,r)=>Array.from({length:41},(_,i)=>[x+r*Math.cos(Math.PI*i/20),y+r*Math.sin(Math.PI*i/20),z]);
    const side=(a,b,z)=>[[a[0],a[1],z],[b[0],a[1],z],[b[0],b[1],z],[a[0],b[1],z],[a[0],a[1],z]];
    // Project the plate and fixture envelopes onto the same floor as the
    // lowest solid. A group opacity prevents overlapping shadows stacking.
    const [widthMM,heightMM,depthMM]=cad.bounds_mm[1].map((v,i)=>v-cad.bounds_mm[0][i]);
    const plate={min_mm:[0,0,-depthMM],max_mm:[widthMM,heightMM,0]};
    const solids=[plate,...boxes.filter(b=>b.kind!=='stock')];
    const floor=Math.min(...solids.map(b=>b.min_mm[2]));
    const projectShadow=([x,y,z],base)=>[x-(z-base)*sun[0],y-(z-base)*sun[1],base];
    const defs=add('defs',{});
    const blur=add('filter',{id:blurId,x:'-50%',y:'-50%',width:'200%',height:'200%'},defs);
    add('feGaussianBlur',{stdDeviation:span*.019},blur);
    const shade=(kind,opacity,attrs={})=>add('g',{'data-shadow':kind,'pointer-events':'none',
      fill:'#18354c',opacity,...attrs});
    const ambient=shade('ambient',.34,{filter:'url(#'+blurId+')'});
    const cast=shade('cast',.17);
    for(const {min_mm:a,max_mm:b} of solids){
      const low=side(a,b,a[2]).map(p=>projectShadow(rotate(p),floor));
      const high=side(a,b,b[2]).map(p=>projectShadow(rotate(p),floor));
      if(a[2]===floor)add('polygon',{points:points(low)},ambient);
      add('polygon',{points:points([low[0],low[1],high[1],high[2],high[3],low[3]])},cast);
    }
    function box({min_mm:a,max_mm:b,kind,id}){
      const guideColor=guide?.kind==='fixture'?guideColors[kind]:null;
      const c=data.struck===id?accent:guideColor??colors[kind]??colors.clamp;
      const top=side(a,b,b[2]),bottom=side(a,b,a[2]);
      if(!flat){
        line(bottom,c);
        if(kind!=='stock')for(const i of [0,1]){
          add('polygon',{points:points([bottom[i],bottom[i+1],top[i+1],top[i]]),fill:hex(c),
            opacity:kind==='base'?.75:i===0?.42:.25});
        }
        for(let i=0;i<4;i++)line([top[i],bottom[i]],c);
      }
      line(top,c,1,hex(c),kind==='stock'?.06:.28);
    }
    for(const b of boxes)box(b);
    const topOutline=points(side(plate.min_mm,plate.max_mm,0).map(rotate));
    if(guide?.turn){
      // Reproject the actual CAD triangles, not a deformed screenshot.
      // Keep only the camera-facing winding; combining both sides of a
      // closed solid in one nonzero path would cancel its entire fill.
      const faces=[];
      for(const face of cad.faces)for(const tri of face.triangles_mm){
        const v=tri.map(p=>project(rotate(proj(p))));
        const [[x,y],[x1,y1],[x2,y2]]=v;
        if((x1-x)*(y2-y)<(x2-x)*(y1-y))faces.push('M'+v.join(' ')+'Z');
      }
      add('path',{d:faces.join(''),fill:'#bdd5e0','fill-rule':'nonzero'});
    }else add('polygon',{points:topOutline,fill:'#bdd5e0',opacity:.70});
    if(bands.length){
      const clipId=blurId+'-plate';
      add('polygon',{points:topOutline},add('clipPath',{id:clipId},defs));
      const shadeTool=shade('tool',.24,{'clip-path':'url(#'+clipId+')'});
      const angle=Math.atan2(-sun[1],-sun[0])+Math.PI/2;
      const arc=([x,y],r,start)=>Array.from({length:21},(_,i)=>{
        const theta=start+Math.PI*i/20;
        return [x+r*Math.cos(theta),y+r*Math.sin(theta),0];
      });
      for(const {radius_mm:r,lo_mm:lo,hi_mm:hi} of bands){
        const [x,y,z]=tip;
        if(z+hi<0)continue;
        const start=projectShadow([x,y,Math.max(0,z+lo)],0),end=projectShadow([x,y,z+hi],0);
        const outline=arc(start,r,angle).concat(arc(end,r,angle+Math.PI));
        add('polygon',{points:points(outline)},shadeTool);
      }
    }
    for(const e of data.cast?.edges??[])line(e.points_mm.map(data.stockPoint),colors.stock);
    for(const e of cad.edges)line(e.points_mm.map(p=>rotate(proj(p))),highlight?.edges?.includes(e.id)?0xdf7818:0x537589);
    for(const h of guide?.turn?[]:done)line(ring(h.x,h.y,0,h.dia/2+span*.005),0x23445f,2).setAttribute('stroke-dasharray','3 3');
    for(const g of guide?[]:groups)for(const h of g.holes){
      const c=g.idx===focus?0x007565:0x3270b7;
      const node=line(ring(h.x,h.y,h.top,(h.bore||h.dia)/2),c,1,hex(c),.7);
      node.onclick=()=>pick(g.idx);
    }
    if(path.length)line(path,accent,3);
    for(const b of bands){
      const [x,y,z]=tip,c=b.component===event?.component?accent:colors[b.component]??colors.shank;
      const top=ring(x,y,z+b.hi_mm,b.radius_mm),bottom=ring(x,y,z+b.lo_mm,b.radius_mm);
      line(top,c,2,hex(c),.25);
      if(!flat){
        line(bottom,c);
        for(let i=0;i<40;i+=10)line([top[i],bottom[i]],c,2);
      }
    }
    el.replaceChildren(svg);
    const bounds=svg.getBBox();
    let width=bounds.width+span*.15,height=bounds.height+span*.15;
    let x=bounds.x+bounds.width/2, y=bounds.y+bounds.height/2;
    if(guide?.frame.length){
      const frame=guide.frame.map(project);
      if(!guide.turn)frame.push([bounds.x,bounds.y],[bounds.x+bounds.width,bounds.y+bounds.height]);
      const xs=frame.map(p=>p[0]),ys=frame.map(p=>p[1]);
      width=Math.max(...xs)-Math.min(...xs)+span*.21;
      height=Math.max(...ys)-Math.min(...ys)+span*.21;
      x=(Math.max(...xs)+Math.min(...xs))/2;y=(Math.max(...ys)+Math.min(...ys))/2;
    }
    if(point){
      const [px,py]=project(point);
      if(zoom){x=px;y=py;width=height=Math.max(10,(bands.find(b=>b.component===event.component)?.radius_mm??3)*5);}
      const r=Math.max(width,height)*.025;
      add('circle',{cx:px,cy:py,r,fill:'none',stroke:'white','stroke-width':5,'vector-effect':'non-scaling-stroke'});
      add('circle',{cx:px,cy:py,r,fill:'none',stroke:hex(accent),'stroke-width':3,'vector-effect':'non-scaling-stroke'});
      add('circle',{cx:px,cy:py,r:r*.26,fill:hex(accent)});
    }
    svg.setAttribute('viewBox',[x-width/2,y-height/2,width,height].join(' '));
    const scale=Math.min(el.clientWidth/width,el.clientHeight/height);
    guideLayer(el,data,q=>{
      const [px,py]=project(q);
      return [(px-x)*scale+el.clientWidth/2,(py-y)*scale+el.clientHeight/2];
    });
    el.dataset.focus=zoom?'event':flat?'top':'iso';
  }
  const resizer=new ResizeObserver(()=>{if(snapshot?.data.guide)draw();});
  resizer.observe(el);
  return {reset(top=false){flat=top;draw();},focusEvent(){if(snapshot?.data.point)draw(true);},
    dispose(){cancelFlip?.();resizer.disconnect();el.replaceChildren();snapshot=null;},
    update(cad,setup,groups,focus,resetView,highlight,blank,done=[],options={}){
      cancelFlip?.();
      snapshot={cad,groups,focus,highlight,done,data:prepare(el,cad,setup,blank,options)};
      if(resetView)flat=!snapshot.data.point&&!snapshot.data.guide;
      draw();
      cancelFlip=startFlip(el,snapshot.data,draw);
    }};
}
