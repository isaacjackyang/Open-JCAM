import * as T from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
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
  const nx = Math.max(2, data.nx),
    ny = Math.max(2, data.ny);
  const geo = new T.PlaneGeometry(
      data.nx > 1 ? w - data.cell_mm[0] : w,
      data.ny > 1 ? h - data.cell_mm[1] : h,
      nx - 1,
      ny - 1,
    ),
    pos = geo.attributes.position;
  const color = new T.BufferAttribute(new Float32Array(pos.count * 3), 3);
  geo.setAttribute("color", color);
  const mat = new T.MeshStandardMaterial({
    vertexColors: true,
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
  const resize = new ResizeObserver(() => {
    if (!host.clientWidth) return;
    renderer.setSize(host.clientWidth, host.clientHeight, false);
    camera.aspect = host.clientWidth / host.clientHeight;
    camera.updateProjectionMatrix();
    render();
  });
  resize.observe(host);
  const sample = new T.Color();
  return {
    update(z, rgba) {
      for (let j = 0; j < ny; j++)
        for (let i = 0; i < nx; i++) {
          const k = j * nx + i,
            src =
              Math.min(data.ny - 1, ny - 1 - j) * data.nx +
              Math.min(data.nx - 1, i),
            px = 4 * src;
          pos.setZ(k, z[src] - (hi[2] + lo[2]) / 2);
          sample.setRGB(
            rgba[px] / 255,
            rgba[px + 1] / 255,
            rgba[px + 2] / 255,
            T.SRGBColorSpace,
          );
          color.setXYZ(k, sample.r, sample.g, sample.b);
        }
      pos.needsUpdate = color.needsUpdate = true;
      geo.computeVertexNormals();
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
