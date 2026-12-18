import * as T from "three";
import {OrbitControls} from "three/addons/controls/OrbitControls.js";

// Section positions are measured from the programmed tip. The profiles are
// shared with the workpiece twin. Relief grooves stay within the cut radius.
export function assemblyPreview(host,label){
  const renderer=new T.WebGLRenderer({antialias:true,preserveDrawingBuffer:true});
  const canvas=renderer.domElement;
  canvas.setAttribute("aria-label",label);host.prepend(canvas);
  renderer.setPixelRatio(Math.min(devicePixelRatio,2));
  const scene=new T.Scene(), group=new T.Group();
  scene.background=new T.Color(0x162c34);
  const key=new T.DirectionalLight(0xfff9ed,2.8),rim=new T.DirectionalLight(0xb6e3ff,2.2);
  key.position.set(3,2,4);rim.position.set(-4,3,-2);
  scene.add(new T.HemisphereLight(0xe1f4ff,0xa6bbc8,1.8),key,rim,group);
  const camera=new T.OrthographicCamera(-1,1,1,-1,.01,50000);
  const orbit=new OrbitControls(camera,canvas);orbit.enablePan=false;
  const home=()=>{camera.position.set(1650,-1450,4800);camera.zoom=1;orbit.update();camera.updateProjectionMatrix();};
  home();
  let diameter=1;
  function render(){renderer.render(scene,camera);}
  function fit(){
    const w=canvas.clientWidth,h=canvas.clientHeight;
    if(!w||!h)return;
    const y=diameter*.58*Math.max(1,h/w);
    camera.top=y;camera.bottom=-y;camera.left=-y*w/h;camera.right=y*w/h;
    camera.updateProjectionMatrix();renderer.setSize(w,h,false);render();
  }
  function clear(){for(const mesh of [...group.children]){mesh.geometry.dispose();mesh.material.dispose();group.remove(mesh);}}
  function mesh(geometry,color){
    const m=new T.Mesh(geometry,new T.MeshStandardMaterial({color,roughness:.39,metalness:.38,side:T.DoubleSide}));
    group.add(m);return m;
  }
  function turn(section,color,relief=0){
    if(section.length<2)return;
    const profile=[new T.Vector2(0,section[0][0])];
    for(const [z,r] of section){
      const prev=profile.at(-1);
      if(relief&&r===prev.x&&z>prev.y)for(let n=1;n<32;n++)
        profile.push(new T.Vector2(r,prev.y+(z-prev.y)*n/32));
      profile.push(new T.Vector2(r,z));
    }
    profile.push(new T.Vector2(0,section.at(-1)[0]));
    const geometry=new T.LatheGeometry(profile,96);
    if(relief){
      const p=geometry.attributes.position;
      for(let i=0;i<p.count;i++){
        const angle=Math.atan2(p.getX(i),p.getZ(i)),z=p.getY(i);
        const groove=1-.28*Math.max(0,Math.cos(angle*relief-z*.68))**2;
        p.setXYZ(i,p.getX(i)*groove,z,p.getZ(i)*groove);
      }
      geometry.computeVertexNormals();
    }
    mesh(geometry,color);
  }
  function update({cut,shank,holder,collet},t){
    clear();
    if(t.role==="turn"){
      const d=Math.min(t.diameter_mm,t.stickout_mm*.75);
      mesh(new T.BoxGeometry(d*.88,t.stickout_mm-d*.3,d*.8),0x8baac7).position.y=(t.stickout_mm+d*.3)/2;
      const insert=mesh(new T.BoxGeometry(d*.57,d*.57,d*.18),0xf3c571);
      insert.rotation.z=Math.PI/4;insert.position.set(d*.28,d*.41,d*.4);
    }else{
      turn(cut,0xf6bf68,["flat","drill","ball","bull","live_axial","live_radial"].includes(t.role)&&
        !t.cutting_sections&&!t.special&&!["face_mill","indexable_mill","fly_cutter","tap","boring_bar"].includes(t.cutter_type)?(t.flutes??2):0);
      turn(shank,0x90b0d0);
    }
    turn(collet,0x44c6b7);turn(holder,0xc8d2db);
    group.position.y=-(t.stickout_mm+t.holder_length_mm)/2;
    const width=2*Math.max(...[...cut,...shank,...holder,...collet].map(p=>p[1]));
    diameter=Math.max(width,t.stickout_mm+t.holder_length_mm);
    fit();
  }
  const sizes=new ResizeObserver(fit);sizes.observe(canvas);
  orbit.addEventListener("change",render);
  const cleanup=new MutationObserver(()=>{
    if(host.isConnected)return;
    cleanup.disconnect();sizes.disconnect();orbit.dispose();clear();renderer.dispose();renderer.forceContextLoss();
  });
  cleanup.observe(document.body,{subtree:true,childList:true});
  return {update,reset(){home();fit();}};
}
