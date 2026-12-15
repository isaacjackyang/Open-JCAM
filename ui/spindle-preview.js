import * as T from "three";
import {OrbitControls} from "three/addons/controls/OrbitControls.js";

// Shares the simulation meshes in the local frame of the attachment face.
export function spindlePreview(host,select,mountAxes) {
  const renderer=new T.WebGLRenderer({antialias:true});
  const canvas=renderer.domElement;
  renderer.setPixelRatio(Math.min(devicePixelRatio,2));
  host.append(canvas);
  const scene=new T.Scene(), group=new T.Group();
  scene.background=new T.Color(0x182931);
  const key=new T.DirectionalLight(0xffffff,2.4);
  key.position.set(4,-3,6);
  scene.add(new T.HemisphereLight(0xf0faff,0x8098b4,1.65),key,group);
  const camera=new T.OrthographicCamera(-1,1,1,-1,.01,100000);
  camera.up.set(0,0,1);camera.position.set(4,-6,3);
  const orbit=new OrbitControls(camera,canvas);
  orbit.enablePan=false;
  const updateAxes=mountAxes(host);
  const render=()=>{
    renderer.render(scene,camera);
    updateAxes(v=>{
      const {x,y,z}=new T.Vector3(...v).transformDirection(camera.matrixWorldInverse);
      return [x,-y,z];
    });
  };
  orbit.addEventListener("change",render);
  let size=1,down;
  function fit(){
    const w=host.clientWidth,h=host.clientHeight;
    if(!w||!h)return;
    const half=size*.55;
    camera.top=half;camera.bottom=-half;camera.left=-half*w/h;camera.right=half*w/h;
    camera.updateProjectionMatrix();
    renderer.setSize(w,h,false);
    render();
  }
  const observer=new ResizeObserver(fit);
  observer.observe(host);
  canvas.onpointerdown=e=>down=[e.clientX,e.clientY];
  canvas.onclick=e=>{
    if(!down || Math.hypot(e.clientX-down[0],e.clientY-down[1])>4)return;
    const rect=canvas.getBoundingClientRect(),ray=new T.Raycaster();
    ray.setFromCamera(new T.Vector2(2*(e.clientX-rect.left)/rect.width-1,1-2*(e.clientY-rect.top)/rect.height),camera);
    const index=ray.intersectObjects(group.children,false)[0]?.object.userData.index;
    if(index!=null)select(index);
  };
  function clear(){
    for(const mesh of group.children){mesh.geometry.dispose();mesh.material.dispose();}
    group.clear();
  }
  function update(faces,selected,mount){
    clear();
    group.position.set(0,0,0);
    for(const face of faces){
      const geometry=new T.BufferGeometry();
      geometry.setAttribute("position",new T.Float32BufferAttribute(face.triangles_mm.flat(2),3));
      geometry.computeVertexNormals();
      const color=face.index===selected?0x47c6b3:new T.Color().setRGB(...face.rgb.map(v=>v/255),T.SRGBColorSpace);
      const mesh=new T.Mesh(geometry,new T.MeshStandardMaterial({color,side:T.DoubleSide,roughness:.42,metalness:.18}));
      mesh.userData.index=face.index;
      group.add(mesh);
    }
    if(mount){
      const start=new T.Vector3(...mount.origin),dir=new T.Vector3(...mount.basis[2]);
      const end=start.clone().addScaledVector(dir,mount.length+6);
      const line=new T.Line(new T.BufferGeometry().setFromPoints([start.clone().addScaledVector(dir,-5),end]),
        new T.LineDashedMaterial({color:0xffce70,dashSize:2,gapSize:1,depthTest:false,transparent:true}));
      line.computeLineDistances();
      line.renderOrder=2;
      line.raycast=()=>{};
      group.add(line);
    }
    const box=new T.Box3().setFromObject(group);
    group.position.copy(box.getCenter(new T.Vector3())).negate();
    size=Math.max(1,box.getSize(new T.Vector3()).length());
    camera.position.setLength(size*2);
    orbit.update();fit();
  }
  function dispose(){
    observer.disconnect();orbit.dispose();clear();renderer.dispose();
  }
  return {update,dispose};
}
