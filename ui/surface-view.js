import * as T from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

export function surfaceView(host, project, result) {
  const box = new T.Box3();
  for (const tri of project.triangles_mm)
    for (const p of tri) box.expandByPoint(new T.Vector3(...p));
  for (const m of result.moves) box.expandByPoint(new T.Vector3(...m.xyz));
  const center = box.getCenter(new T.Vector3()),
    size = box.getSize(new T.Vector3());
  const scale = Math.max(0.1, size.x, size.y, size.z),
    radius = project.ball_diameter_mm / 2;
  const title = document.createElement("div");
  title.className = "view-title";
  const oriented = !!result.moves[0].axis;
  title.textContent = oriented
    ? "刀尖軌跡 · 青色箭頭為刀軸"
    : "模型與刀尖軌跡 · mm";
  host.replaceChildren(title);
  let renderer;
  try {
    renderer = new T.WebGLRenderer({ antialias: true });
  } catch {
    const canvas = document.createElement("canvas");
    canvas.width = 800;
    canvas.height = 400;
    host.append(canvas);
    title.textContent = oriented
      ? "刀尖俯視圖 · 青線為刀軸投影"
      : "刀尖軌跡俯視圖 · mm";
    const ctx = canvas.getContext("2d"),
      map = (p) => [
        400 + ((p[0] - center.x) * 340) / scale,
        200 - ((p[1] - center.y) * 340) / scale,
      ];
    const draw = (index) => {
      ctx.fillStyle = "#1e2b2c";
      ctx.fillRect(0, 0, 800, 400);
      ctx.strokeStyle = "#d6e8ab";
      for (let i = 1; i < result.moves.length; i++) {
        if (result.moves[i].kind !== "cut") continue;
        ctx.beginPath();
        ctx.moveTo(...map(result.moves[i - 1].xyz));
        ctx.lineTo(...map(result.moves[i].xyz));
        ctx.stroke();
      }
      ctx.fillStyle = "#e8b36d";
      ctx.beginPath();
      ctx.arc(...map(result.moves[index].xyz), 5, 0, 2 * Math.PI);
      ctx.fill();
      const m = result.moves[index];
      if (m.axis) {
        ctx.beginPath();
        ctx.strokeStyle = "#69dfdc";
        ctx.lineWidth = 3;
        ctx.moveTo(...map(m.xyz));
        ctx.lineTo(...map(m.xyz.map((v, k) => v + scale * 0.3 * m.axis[k])));
        ctx.stroke();
        ctx.lineWidth = 1;
      }
    };
    draw(0);
    return { seek: draw, dispose() {} };
  }
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setClearColor(0x1e2b2c);
  host.append(renderer.domElement);
  const scene = new T.Scene(),
    camera = new T.PerspectiveCamera(35, 1, scale / 10000, scale * 100);
  camera.up.set(0, 0, 1);
  camera.position
    .copy(center)
    .add(
      new T.Vector3(scale * 0.71, -scale * 1.4, scale * 1.07).multiplyScalar(
        oriented ? 1.25 : 1,
      ),
    );
  const orbit = new OrbitControls(camera, renderer.domElement);
  orbit.target.copy(center);
  orbit.update();
  const geometry = new T.BufferGeometry();
  geometry.setAttribute(
    "position",
    new T.Float32BufferAttribute(project.triangles_mm.flat(2), 3),
  );
  geometry.computeVertexNormals();
  scene.add(
    new T.Mesh(
      geometry,
      new T.MeshStandardMaterial({
        color: 0x719791,
        roughness: 0.57,
        metalness: 0.15,
        side: T.DoubleSide,
      }),
    ),
  );
  scene.add(new T.HemisphereLight(0xf1f6ff, 0xb6bbad, 2.2));
  const key = new T.DirectionalLight(0xfff0cf, 2.5);
  key.position.copy(center).add(new T.Vector3(-scale, -scale, scale * 1.5));
  scene.add(key);
  const grid = new T.GridHelper(scale * 3, 30, 0x596e68, 0x394847);
  grid.rotation.x = Math.PI / 2;
  grid.position.set(center.x, center.y, box.min.z - 0.02 * scale);
  scene.add(grid);
  const cut = [],
    link = [];
  for (let i = 1; i < result.moves.length; i++) {
    const dest = result.moves[i].kind === "cut" ? cut : link;
    dest.push(...result.moves[i - 1].xyz, ...result.moves[i].xyz);
  }
  for (const [positions, color, opacity] of [
    [cut, 0xd8f392, 1],
    [link, 0xeab481, 0.42],
  ]) {
    const g = new T.BufferGeometry();
    g.setAttribute("position", new T.Float32BufferAttribute(positions, 3));
    const lines = new T.LineSegments(
      g,
      new T.LineBasicMaterial({
        color,
        transparent: true,
        opacity,
        depthTest: false,
      }),
    );
    lines.renderOrder = 3;
    scene.add(lines);
  }
  const ball = new T.Mesh(
    new T.SphereGeometry(radius, 28, 20),
    new T.MeshStandardMaterial({
      color: 0xdcae64,
      roughness: 0.38,
      metalness: 0.52,
    }),
  );
  const tool = new T.Group();
  tool.add(ball);
  scene.add(tool);
  ball.position.z = radius;
  const up = new T.Vector3(0, 0, 1);
  if (oriented)
    tool.add(
      new T.ArrowHelper(
        up,
        new T.Vector3(),
        Math.max(radius * 4, scale * 0.48),
        0x69dfdc,
      ),
    );
  if (project.tool_assembly) {
    const a = project.tool_assembly;
    const depth=a.holder_chamfer_mm??0,body=a.holder_diameter_mm/2;
    const front=(a.holder_front_step?.diameter_mm??a.holder_diameter_mm)/2, frontLength=a.holder_front_step?.length_mm??a.holder_length_mm;
    const nose=front-depth*Math.tan((a.holder_chamfer_angle_deg??45)*Math.PI/180);
    for (const [r, bottom, h, base, color] of [
      [radius,radius, a.stickout_mm - radius, radius, 0xb7944f],
      [front,nose,depth,a.stickout_mm,0x727f83],
      [front,front,frontLength-depth,a.stickout_mm+depth,0x727f83],
      [body,body,a.holder_length_mm-frontLength,a.stickout_mm+frontLength,0x727f83],
    ]) {
      if (h <= 0) continue;
      const cylinder = new T.Mesh(
        new T.CylinderGeometry(r, bottom, h, 24),
        new T.MeshStandardMaterial({ color }),
      );
      cylinder.rotation.x = Math.PI / 2;
      cylinder.position.z = base + h / 2;
      tool.add(cylinder);
    }
  }
  for (const f of project.fixtures || []) {
    const d = f.max_mm.map((v, k) => v - f.min_mm[k]),
      hit = result.fixture_hits.some((h) => h.fixture === f.id);
    const jaw = new T.Mesh(
      new T.BoxGeometry(...d),
      new T.MeshStandardMaterial({
        color: hit ? 0xd36755 : 0x8097a1,
        transparent: true,
        opacity: 0.67,
      }),
    );
    jaw.position.set(...f.min_mm.map((v, k) => v + d[k] / 2));
    scene.add(jaw);
  }
  const draw = () => renderer.render(scene, camera);
  function seek(index) {
    const p = result.moves[index].xyz;
    tool.position.set(...p);
    const axis = result.moves[index].axis;
    if (axis) tool.quaternion.setFromUnitVectors(up, new T.Vector3(...axis));
    draw();
  }
  const observer = new ResizeObserver(() => {
    const w = host.clientWidth,
      h = host.clientHeight;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    draw();
  });
  observer.observe(host);
  orbit.addEventListener("change", draw);
  seek(0);
  return {
    seek,
    dispose() {
      observer.disconnect();
      orbit.dispose();
      scene.traverse((o) => {
        o.geometry?.dispose();
        o.material?.dispose();
      });
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}
