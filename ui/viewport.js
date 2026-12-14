export { inspectionMesh } from "./inspection-mesh.js";
export { surfaceView } from "./surface-view.js";
export { twinStage } from "./twin-stage.js";
import * as T from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

// Match the B-rep preview. Each actual removal advances the hue by ~137.5°.
export function cutColor(index) {
  if (index < 0) return [168, 180, 182];
  const h = ((0.08 + index * 0.381966) % 1) * 6;
  const c = 0.95 * 0.60, x = c * (1 - Math.abs(h % 2 - 1));
  return [[c,x,0], [x,c,0], [0,c,x], [0,x,c], [x,0,c], [c,0,x]][Math.floor(h)]
    .map(v => Math.round(255 * (v + 0.95 - c)));
}

// The grid emits only material changes. Fractional frames within one trace
// move belong to the same cut, regardless of playback speed or seek order.
export function cutFrameColors(frames) {
  let previous = -1, index = -1, color;
  return frames.map(([step]) => {
    const end = Math.ceil(step);
    if (end !== previous) color = cutColor(++index);
    previous = end;
    return color;
  });
}

// The preview samples the flat cutter sweep at display vertices. Reported volume uses the engine grid.
export function mount(host, result) {
  const [w, h, thick] = result.stock_mm,
    radius = result.tool_diameter_mm / 2;
  const { nx, ny } = result.grid,
    moves = result.moves;
  const header = document.createElement("div");
  header.className = "view-title";
  const heading = document.createElement("strong");
  heading.textContent = "工件座標系";
  const units = document.createElement("span");
  units.textContent = "XYZ  /  mm";
  header.append(heading, units);
  host.replaceChildren(header);
  const cols = Math.max(2, Math.min(nx, 160)),
    rows = Math.max(2, Math.min(ny, 110));
  const surface = new T.PlaneGeometry(w, h, cols, rows);
  surface.translate(w / 2, h / 2, 0);
  const pos = surface.attributes.position,
    colors = new T.Float32BufferAttribute(new Float32Array(pos.count * 3), 3);
  surface.setAttribute("color", colors);
  let renderer;
  try {
    renderer = new T.WebGLRenderer({ antialias: true, alpha: false });
  } catch {
    const canvas = document.createElement("canvas");
    canvas.width = cols + 1;
    canvas.height = rows + 1;
    host.append(canvas);
    canvas.style.cssText =
      "width:100%;height:100%;object-fit:contain;image-rendering:pixelated";
    const ctx = canvas.getContext("2d"),
      image = ctx.createImageData(canvas.width, canvas.height),
      rgb = new T.Color();
    const seek = flatPlayback(
      moves,
      w,
      h,
      radius,
      cols,
      rows,
      pos,
      colors,
      () => {
        for (let k = 0; k < pos.count; k++) {
          rgb.fromBufferAttribute(colors, k).convertLinearToSRGB();
          image.data.set([255 * rgb.r, 255 * rgb.g, 255 * rgb.b, 255], k * 4);
        }
        ctx.putImageData(image, 0, 0);
      },
    );
    heading.textContent = "逐刀剩料俯視圖";
    seek(0);
    return {
      dispose() {
        surface.dispose();
      },
      seek,
    };
  }
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setClearColor(0x1e2b2c);
  host.append(renderer.domElement);
  const scene = new T.Scene(),
    camera = new T.PerspectiveCamera(33, 1, 0.05, Math.max(w, h, thick) * 60);
  const scale = Math.max(w, h, thick);
  camera.up.set(0, 0, 1);
  camera.position.set(w / 2 + scale * 0.85, h / 2 - scale * 1.2, scale * 0.87);
  const orbit = new OrbitControls(camera, renderer.domElement);
  orbit.target.set(w / 2, h / 2, -thick / 4);
  orbit.minDistance = scale * 0.24;
  orbit.maxDistance = scale * 6;
  orbit.update();
  scene.add(new T.HemisphereLight(0xe6f3ff, 0xb6c4ac, 2.15));
  const light = new T.DirectionalLight(0xfff2d8, 2.5);
  light.position.set(-w, -h, scale);
  scene.add(light);
  const gridSize = scale * 4,
    grid = new T.GridHelper(gridSize, 40, 0x586966, 0x354442);
  grid.rotation.x = Math.PI / 2;
  grid.position.set(w / 2, h / 2, -thick - 0.02);
  scene.add(grid);
  const box = new T.BoxGeometry(w, h, thick);
  const side = new T.MeshStandardMaterial({
    color: 0x91a3a5,
    roughness: 0.58,
    metalness: 0.26,
  });
  const hidden = new T.MeshBasicMaterial({ visible: false });
  const block = new T.Mesh(box, [side, side, side, side, hidden, side]);
  block.position.set(w / 2, h / 2, -thick / 2);
  scene.add(block);
  const top = new T.Mesh(
    surface,
    new T.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.61,
      metalness: 0.22,
    }),
  );
  scene.add(top);
  const outline = new T.LineSegments(
    new T.EdgesGeometry(box),
    new T.LineBasicMaterial({
      color: 0xb4c4bc,
      transparent: true,
      opacity: 0.42,
    }),
  );
  outline.position.copy(block.position);
  scene.add(outline);
  const pathGroup = new T.Group();
  scene.add(pathGroup);
  for (let i = 1; i < moves.length; i++) {
    const cut = !["rapid", "retract"].includes(moves[i].kind);
    const pts = [moves[i - 1], moves[i]].map((m) =>
      new T.Vector3(...m.xyz).add(new T.Vector3(0, 0, 0.06)),
    );
    const line = new T.Line(
      new T.BufferGeometry().setFromPoints(pts),
      new T.LineBasicMaterial({ color: cut ? 0xd9f487 : 0xeaac70 }),
    );
    pathGroup.add(line);
  }
  const tool = new T.Group();
  scene.add(tool);
  function cylinder(r1, r2, height, base, color) {
    const mesh = new T.Mesh(
      new T.CylinderGeometry(r1, r2, height, 32),
      new T.MeshStandardMaterial({ color, metalness: 0.5, roughness: 0.4 }),
    );
    mesh.rotation.x = Math.PI / 2;
    mesh.position.z = base + height / 2;
    tool.add(mesh);
  }
  cylinder(radius, radius, radius * 3.2, 0, 0xc19b57);
  cylinder(radius * 1.8, radius * 1.18, radius * 1.4, radius * 3.2, 0x879596);
  cylinder(radius * 1.8, radius * 1.8, radius * 2.6, radius * 4.6, 0x637479);
  const seek = flatPlayback(
    moves,
    w,
    h,
    radius,
    cols,
    rows,
    pos,
    colors,
    (p) => {
      tool.position.set(...p);
      surface.computeVertexNormals();
      renderer.render(scene, camera);
    },
  );
  const draw = () => renderer.render(scene, camera);
  orbit.addEventListener("change", draw);
  const observer = new ResizeObserver(() => {
    const width = host.clientWidth,
      height = host.clientHeight;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    draw();
  });
  observer.observe(host);
  seek(0);
  return {
    seek,
    dispose() {
      observer.disconnect();
      orbit.dispose();
      const materials = new Set();
      scene.traverse((o) => {
        o.geometry?.dispose();
        if (o.material) for (const m of [].concat(o.material)) materials.add(m);
      });
      materials.forEach((m) => m.dispose());
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}

function flatPlayback(
  moves,
  w,
  h,
  radius,
  cols,
  rows,
  pos,
  colors,
  redraw,
) {
  const metal = new T.Color(0xb4c3c1),
    owners = new Int32Array(pos.count).fill(-1);
  const palette = [];
  let cut = -1, lastCutMove = -1;
  function sweep(a, b, move) {
    const vx = b[0] - a[0],
      vy = b[1] - a[1],
      vv = vx * vx + vy * vy,
      r2 = radius * radius;
    const i0 = Math.max(
        0,
        Math.floor(((Math.min(a[0], b[0]) - radius) * cols) / w),
      ),
      i1 = Math.min(
        cols,
        Math.ceil(((Math.max(a[0], b[0]) + radius) * cols) / w),
      );
    const j0 = Math.max(
        0,
        Math.floor(((h - Math.max(a[1], b[1]) - radius) * rows) / h),
      ),
      j1 = Math.min(
        rows,
        Math.ceil(((h - Math.min(a[1], b[1]) + radius) * rows) / h),
      );
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        const k = j * (cols + 1) + i,
          px = pos.getX(k) - a[0],
          py = pos.getY(k) - a[1];
        let t = b[2] <= a[2] ? 1 : 0;
        if (vv > 0) {
          const mid = (px * vx + py * vy) / vv,
            dist = (px - mid * vx) ** 2 + (py - mid * vy) ** 2;
          if (dist > r2) continue;
          const half = Math.sqrt((r2 - dist) / vv),
            lo = Math.max(0, mid - half),
            hi = Math.min(1, mid + half);
          if (lo > hi) continue;
          t = b[2] <= a[2] ? hi : lo;
        } else if (px * px + py * py > r2) continue;
        const z = a[2] + (b[2] - a[2]) * t;
        if (z < pos.getZ(k) - 0.000001) {
          pos.setZ(k, z);
          if (lastCutMove !== move) {
            lastCutMove = move;
            cut++;
            palette[cut] ??= new T.Color().setRGB(...cutColor(cut).map(v => v / 255), T.SRGBColorSpace);
          }
          owners[k] = cut;
        }
      }
  }
  let applied = 0,
    lastPosition = -1;
  function seek(position) {
    if (lastPosition < 0 || position < lastPosition) {
      for (let k = 0; k < pos.count; k++) pos.setZ(k, 0);
      owners.fill(-1);
      cut = lastCutMove = -1;
      applied = 0;
    }
    const i = Math.min(Math.floor(position), moves.length - 2);
    for (let k = applied; k < i; k++)
      if (["cut", "entry"].includes(moves[k + 1].kind))
        sweep(moves[k].xyz, moves[k + 1].xyz, k + 1);
    applied = i;
    const progress = position - i;
    const a = moves[i].xyz,
      b = moves[i + 1].xyz,
      p = a.map((v, k) => v + (b[k] - v) * progress);
    if (["cut", "entry"].includes(moves[i + 1].kind))
      sweep(a, p, i + 1);
    for (let k = 0; k < pos.count; k++) {
      const c = palette[owners[k]] || metal;
      colors.setXYZ(k, c.r, c.g, c.b);
    }
    colors.needsUpdate = pos.needsUpdate = true;
    lastPosition = position;
    redraw(p);
  }
  return seek;
}
