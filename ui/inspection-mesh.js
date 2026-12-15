import * as T from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

// Cell-centred heights. Keep independent corners at a step so a vertical cut
// doesn't become a one-cell ramp. Share the same surface in both 3D views.
export function stockSurface({nx, ny, bounds_mm: [lo, hi], cell_mm: [dx, dy], owners, colors}) {
  const geo = new T.BufferGeometry(), columns = nx * ny, row = nx + 1;
  const base = 4 * columns, bottomEnd = base + row * (ny + 1);
  // Two duplicate vertices per grid edge let a wall carry one cut colour
  // without tinting the neighbouring top surface.
  const count = bottomEnd + 2 * (2 * columns + nx + ny);
  const pos = new T.BufferAttribute(new Float32Array(count * 3), 3);
  const color = new T.BufferAttribute(new Float32Array(count * 3), 3);
  const indices = new T.BufferAttribute(new Uint32Array(6 * (4 * columns + nx + ny)), 1);
  geo.setAttribute("position", pos);
  geo.setAttribute("color", color);
  geo.setIndex(indices);
  const centre = lo.map((a, i) => (a + hi[i]) / 2);
  const floor = lo[2] - centre[2], maxRise = Math.hypot(dx, dy);
  const corners = new Float64Array(row * (ny + 1));
  const blank = new T.Color(0xa8b4b6), sample = new T.Color();
  for (let y = 0; y <= ny; y++) for (let x = 0; x <= nx; x++) {
    const k = base + y * row + x;
    pos.setXYZ(k, lo[0] + x * dx - centre[0], lo[1] + y * dy - centre[1], floor);
    color.setXYZ(k, blank.r, blank.g, blank.b);
  }
  for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    const a = 4 * (y * nx + x), b = base + y * row + x;
    pos.copyAt(a, pos, b).copyAt(a + 1, pos, b + 1);
    pos.copyAt(a + 2, pos, b + row + 1).copyAt(a + 3, pos, b + row);
  }
  geo.boundingBox = new T.Box3(new T.Vector3(...lo), new T.Vector3(...hi)).translate(new T.Vector3(...centre).negate());
  geo.boundingSphere = geo.boundingBox.getBoundingSphere(new T.Sphere());
  let used = 0, wallVertex = bottomEnd;
  function quad(a, b, c, d) {
    const t = indices.array;
    t[used++] = a; t[used++] = b; t[used++] = c;
    t[used++] = a; t[used++] = c; t[used++] = d;
  }
  const xyz=pos.array, rgb=color.array;
  function wall(a, b, c, d) {
    if (xyz[3*a+2] === xyz[3*d+2] && xyz[3*b+2] === xyz[3*c+2]) return;
    // The deeper cell exposed the wall. Outside the stock this is the
    // original blank, whose bottom vertices are always neutral.
    if (xyz[3*a+2] + xyz[3*b+2] > xyz[3*c+2] + xyz[3*d+2]) {
      [a, b, c, d] = [c, d, a, b];
    }
    pos.copyAt(wallVertex, pos, c).copyAt(wallVertex + 1, pos, d);
    color.copyAt(wallVertex, color, a).copyAt(wallVertex + 1, color, a);
    quad(a, b, wallVertex, wallVertex + 1);
    wallVertex += 2;
  }
  const shades = colors?.map(([r,g,b]) => new T.Color().setRGB(r/255, g/255, b/255, T.SRGBColorSpace));
  // Cache the index list of each strip. Rebuild only the rows whose
  // heights or neighboring corners changed. A through-cut changes the base.
  const span=64, strips=Math.ceil(nx/span);
  const rowIndices = new Array(ny*strips), lengths=new Uint32Array(ny*strips);
  const rowWalls = 2 * (2 * nx + 1);
  const wallEnds = new Uint32Array(ny);
  const wallStart = (y,x) => bottomEnd+y*rowWalls+x*(y===ny-1?6:4);
  let lastPierced;
  const height = (i, h) => (Number.isNaN(corners[i]) ? h : corners[i]) - centre[2];
  function writeStrip(y,x0,x1,z,rgba,pierced){
    let flatTop=-1,bottom=-1;
    // Each cell owns its left and front walls. The last row also
    // reserves a back wall, and the final column owns the right wall.
    wallVertex=wallStart(y,x0);
    for (let x = x0; x < x1; x++) {
      const k = y * nx + x, h = z[k], a = 4 * k, i = y * row + x, b = base + i;
      const t=3*a+2;
      xyz[t]=height(i,h);
      xyz[t+3]=height(i+1,h);
      xyz[t+6]=height(i+row+1,h);
      xyz[t+9]=height(i+row,h);
      const c = rgba ? sample.setRGB(rgba[a]/255, rgba[a+1]/255, rgba[a+2]/255, T.SRGBColorSpace)
        : owners[k]<0 ? blank : (shades[owners[k]] ?? blank);
      rgb[t-2]=rgb[t+1]=rgb[t+4]=rgb[t+7]=c.r;
      rgb[t-1]=rgb[t+2]=rgb[t+5]=rgb[t+8]=c.g;
      rgb[t]=rgb[t+3]=rgb[t+6]=rgb[t+9]=c.b;
      if(h>lo[2]){
        // Extend a planar strip in-place. Never bridge a slope, material
        // boundary or through-cut, even when the cutter changes mid-row.
        const flat=!rgba && xyz[t]===xyz[t+3]&&xyz[t]===xyz[t+6]&&xyz[t]===xyz[t+9];
        if(flat && flatTop>=0 && xyz[t]===xyz[t-3] && owners[k]===owners[k-1]){
          indices.array[flatTop+1]=a+1;
          indices.array[flatTop+2]=indices.array[flatTop+4]=a+2;
        }else{
          flatTop=flat?used:-1;
          quad(a,a+1,a+2,a+3);
        }
        if(pierced){
          if(bottom<0){
            bottom=used;
            quad(b,b+row,b+row+1,b+1);
          }else{
            indices.array[bottom+2]=indices.array[bottom+4]=b+row+1;
            indices.array[bottom+5]=b+1;
          }
        }
      }else flatTop=bottom=-1;
      const prev = a - 4 * nx;
      if (x) wall(a, a+3, a-2, a-3);
      else wall(a, a+3, b+row, b);
      if (y) wall(a+1, a, prev+3, prev+2);
      else wall(a+1, a, b, b+1);
      if (x === nx-1) wall(a+2, a+1, b+1, b+row+1);
      if (y === ny-1) wall(a+3, a+2, b+row+1, b+row);
    }
  }
  function update(z, rgba, dirty) {
    const pierced = z.includes(lo[2]);
    const partial = dirty && pierced === lastPierced;
    const first = partial ? Math.max(0,dirty.min-1) : 0;
    const end = partial ? Math.min(ny,dirty.max+3) : ny;
    if(first>=end)return;
    const left=partial ? Math.max(0,Math.floor(((dirty.left??0)-1)/span)) : 0;
    const right=partial ? Math.min(strips,Math.ceil(((dirty.right??nx)+3)/span)) : strips;
    if(dirty){dirty.min=ny;dirty.max=-1;dirty.left=nx;dirty.right=-1;}
    lastPierced=pierced;
    // Reconstruct shallow slopes only. Never average across a through-cut.
    for (let y = first; y <= end; y++) for (let x = left*span; x <= Math.min(nx,right*span); x++) {
      const i = Math.max(0, x - 1), j = Math.min(nx - 1, x);
      const p = Math.max(0, y - 1) * nx, q = Math.min(ny - 1, y) * nx;
      const a = z[p+i], b = z[p+j], c = z[q+i], d = z[q+j];
      const low = Math.min(a, b, c, d), high = Math.max(a, b, c, d);
      corners[y * row + x] = low > lo[2] && high - low <= maxRise ? (a+b+c+d)/4 : NaN;
    }
    used = 0;
    wallVertex = bottomEnd;
    // The underside stays a single rectangle until a cut breaks through.
    if (!pierced) quad(base, base + ny*row, bottomEnd-1, base+nx);
    for (let y = 0; y < ny; y++) for(let s=0;s<strips;s++){
      const k=y*strips+s;
      if (y < first || y >= end || s < left || s >= right) {
        if(lengths[k])indices.array.set(rowIndices[k].subarray(0,lengths[k]),used);
        used+=lengths[k];
        continue;
      }
      const start=used;
      writeStrip(y,s*span,Math.min(nx,(s+1)*span),z,rgba,pierced);
      if(dirty){
        if(s===left)wallEnds[y]=0;
        if(wallVertex>wallStart(y,s*span))wallEnds[y]=wallVertex;
        const length=lengths[k]=used-start;
        if(!rowIndices[k]||rowIndices[k].length<length)rowIndices[k]=new Uint32Array(length+24);
        rowIndices[k].set(indices.array.subarray(start,used));
      }
    }
    geo.setDrawRange(0, used);
    indices.clearUpdateRanges();
    indices.addUpdateRange(0,used);
    for (const attr of [pos, color]) {
      attr.clearUpdateRanges();
      if(!partial)attr.addUpdateRange(0,wallVertex*3);
      else{
        // Vertical passes often touch only a narrow band. Avoid sending
        // entire rows and the unused space reserved for possible walls.
        const x0=left*span,x1=Math.min(nx,right*span);
        if(x1-x0===nx)attr.addUpdateRange(first*nx*12,(end-first)*nx*12);
        for(let y=first;y<end;y++){
          if(x1-x0<nx)attr.addUpdateRange((y*nx+x0)*12,(x1-x0)*12);
          const start=wallStart(y,x0);
          if(wallEnds[y]>start)attr.addUpdateRange(start*3,(wallEnds[y]-start)*3);
        }
      }
    }
    pos.needsUpdate = color.needsUpdate = indices.needsUpdate = true;
  }
  return {geo, update, centre};
}

export function inspectionMesh(host, data) {
  const renderer = new T.WebGLRenderer({ antialias: true });
  renderer.setClearColor(0x21302d);
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  host.append(renderer.domElement);
  const [lo, hi] = data.bounds_mm,
    w = hi[0] - lo[0],
    h = hi[1] - lo[1],
    thick = hi[2] - lo[2],
    size = Math.max(w, h, thick);
  const scene = new T.Scene(),
    camera = new T.PerspectiveCamera(38, 1, size / 1000, size * 30);
  camera.up.set(0, 0, 1);
  camera.position.set(size, -size, size * 0.95);
  const orbit = new OrbitControls(camera, renderer.domElement);
  orbit.target.set(0, 0, 0);
  orbit.update();
  scene.add(new T.HemisphereLight(0xffffff, 0x8f9f97, 2.0));
  const light = new T.DirectionalLight(0xffffff, 1.6);
  light.position.set(-size, -size, size * 2);
  scene.add(light);
  const {geo, update: updateSurface} = stockSurface(data);
  const mat = new T.MeshStandardMaterial({
    vertexColors: true,
    flatShading: true,
    side: T.DoubleSide,
    roughness: 1,
  });
  scene.add(new T.Mesh(geo, mat));
  const side = new T.BoxGeometry(w, h, Math.max(size * 0.001, thick));
  const lines = new T.EdgesGeometry(side),
    wireMat = new T.LineBasicMaterial({ color: 0x84968e });
  scene.add(new T.LineSegments(lines, wireMat));
  function render() {
    renderer.render(scene, camera);
  }
  orbit.addEventListener("change", render);
  let fitted = false;
  const resize = new ResizeObserver(() => {
    if (!host.clientWidth || !host.clientHeight) return;
    renderer.setSize(host.clientWidth, host.clientHeight, false);
    camera.aspect = host.clientWidth / host.clientHeight;
    if (!fitted) {
      const tan = Math.tan(T.MathUtils.degToRad(camera.fov / 2));
      const inverse = camera.quaternion.clone().invert();
      let distance = 0;
      for (const x of [-w/2, w/2]) for (const y of [-h/2, h/2]) for (const z of [-thick/2, thick/2]) {
        const p = new T.Vector3(x,y,z).applyQuaternion(inverse);
        distance = Math.max(distance, p.z + 1.12 * Math.max(Math.abs(p.x) / camera.aspect, Math.abs(p.y)) / tan);
      }
      camera.position.setLength(distance);
      orbit.update();
      fitted = true;
    }
    camera.updateProjectionMatrix();
    render();
  });
  resize.observe(host);
  return {
    update(z, rgba) {
      updateSurface(z, rgba);
      render();
    },
    dispose() {
      resize.disconnect();
      orbit.dispose();
      geo.dispose();
      mat.dispose();
      side.dispose();
      lines.dispose();
      wireMat.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      host.replaceChildren();
    },
  };
}
