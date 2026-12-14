import * as T from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { stockSurface } from "./inspection-mesh.js";

function trianglesToGeometry(triangles, defaultRgb = [168, 180, 182], faces = null) {
  let count = 0;
  if (faces) {
    for (const f of faces) count += f.triangles_mm.length;
  } else {
    count = triangles.length;
  }
  const pos = new Float32Array(count * 9);
  const col = new Float32Array(count * 9);
  const color = new T.Color();
  let p = 0;
  const push = (list, rgb) => {
    const c = rgb || defaultRgb;
    color.setRGB(c[0] / 255, c[1] / 255, c[2] / 255, T.SRGBColorSpace);
    for (let i = 0; i < list.length; i++) {
      const tri = list[i];
      for (let v = 0; v < 3; v++) {
        const pt = tri[v];
        pos[p] = pt[0];
        pos[p + 1] = pt[1];
        pos[p + 2] = pt[2];
        col[p] = color.r;
        col[p + 1] = color.g;
        col[p + 2] = color.b;
        p += 3;
      }
    }
  };
  if (faces) {
    for (const f of faces) push(f.triangles_mm, f.rgb);
  } else {
    push(triangles, defaultRgb);
  }
  const geo = new T.BufferGeometry();
  geo.setAttribute("position", new T.Float32BufferAttribute(pos, 3));
  geo.setAttribute("color", new T.Float32BufferAttribute(col, 3));
  geo.computeVertexNormals();
  return geo;
}

function updateGeometryFromFaces(geo, faces, defaultRgb = [168, 180, 182]) {
  let count = 0;
  for (const f of faces) count += f.triangles_mm.length;
  const needed = count * 9;
  let posAttr = geo.getAttribute("position");
  let colAttr = geo.getAttribute("color");
  if (!posAttr || posAttr.array.length < needed) {
    const alloc = Math.max(needed, 1024 * 9);
    posAttr = new T.Float32BufferAttribute(new Float32Array(alloc), 3);
    colAttr = new T.Float32BufferAttribute(new Float32Array(alloc), 3);
    geo.deleteAttribute("normal");
    geo.setAttribute("position", posAttr);
    geo.setAttribute("color", colAttr);
  }
  const pos = posAttr.array;
  const col = colAttr.array;
  const color = new T.Color();
  let p = 0;
  for (const f of faces) {
    const c = f.rgb || defaultRgb;
    color.setRGB(c[0] / 255, c[1] / 255, c[2] / 255, T.SRGBColorSpace);
    const tris = f.triangles_mm;
    for (let i = 0; i < tris.length; i++) {
      const tri = tris[i];
      for (let v = 0; v < 3; v++) {
        const pt = tri[v];
        pos[p] = pt[0];
        pos[p + 1] = pt[1];
        pos[p + 2] = pt[2];
        col[p] = color.r;
        col[p + 1] = color.g;
        col[p + 2] = color.b;
        p += 3;
      }
    }
  }
  geo.setDrawRange(0, count * 3);
  posAttr.needsUpdate = true;
  colAttr.needsUpdate = true;
  if (count > 0) geo.computeVertexNormals();
  geo.computeBoundingSphere();
}

function matrixFromArray16(m) {
  return new T.Matrix4().fromArray(m);
}

function niceStep(x) {
  const e = 10 ** Math.floor(Math.log10(x));
  const m = x / e;
  return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * e;
}

export function twinStage(host, opts) {
  const {
    el,
    choices,
    uiText,
    camera,
    projectionMode,
    showFrame,
    frame,
    localBounds,
    extent,
    focusExtent,
    cadFaces = [],
    cadEdges = [],
    staticParts = [],
    toolGeometries = [],
    toolpathKinds = [],
    toolpathColor,
    toolpathVisible,
    toolpathLegend,
    mountViewCube,
    mountCoordinateAxes,
    cameraProjection,
    isometricAngles,
    uiRedraw,
    onProjectionChange,
    onFrameToggle,
    labels,
  } = opts;

  let renderer, software = false;
  try {
    const probe = document.createElement("canvas").getContext("webgl2");
    if (!probe) return null;
    const info = probe.getExtension("WEBGL_debug_renderer_info");
    software = !!info && /swiftshader|llvmpipe|software|microsoft basic render/i.test(probe.getParameter(info.UNMASKED_RENDERER_WEBGL));
    probe.getExtension("WEBGL_lose_context")?.loseContext();
    renderer = new T.WebGLRenderer({ antialias: !software, alpha: false });
  } catch {
    return null;
  }

  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setClearColor(0x1e2b2c);
  const canvas = renderer.domElement;
  canvas.className = "axis-canvas";
  canvas.style.cssText = "width:100%;height:100%;display:block;touch-action:none;cursor:grab";
  canvas.setAttribute("aria-label", labels.canvasAria);

  const toolbar = el("div", undefined, "row actions twin-view-toolbar");
  const projectionLabel = el("label", labels.projection);
  const projection = el("select");
  choices(projection, { orthographic: labels.ortho, perspective: labels.persp }, projectionMode || "orthographic");
  projectionLabel.append(projection);

  const directionLabel = el("label", labels.direction);
  const preset = el("select");
  preset.setAttribute("aria-label", labels.viewAria);
  choices(preset, labels.views, camera?.preset ?? "iso");
  directionLabel.append(preset);

  const frameToggle = el("input");
  frameToggle.type = "checkbox";
  frameToggle.checked = !!showFrame;
  const frameLabel = el("label", labels.frameToggle);
  frameLabel.className = "cad-frame-toggle";
  frameLabel.prepend(frameToggle);

  const fitBtn = el("button", labels.fitView);
  fitBtn.type = "button";
  fitBtn.className = "twin-fit-btn";

  toolbar.append(projectionLabel, directionLabel, frameLabel, fitBtn);

  const viewport = el("div", undefined, "cad-viewport twin-viewport");
  const hudCanvas = el("canvas", undefined, "twin-hud");
  const cursorRead = el("output", undefined, "cad-cursor");
  cursorRead.setAttribute("aria-label", labels.cursorAria);
  viewport.append(canvas, hudCanvas, cursorRead);

  const hint = el("p", labels.dragHint, "editor-hint twin-canvas-hint");
  const legend = el("div", undefined, "path-legend");
  legend.hidden = true;
  host.append(toolbar, viewport, hint, legend);

  const scene = new T.Scene();
  scene.add(new T.HemisphereLight(0xf0f6ff, 0x71837d, 1.9));
  const keyLight = new T.DirectionalLight(0xfff4dd, 1.9);
  keyLight.position.set(-1.1, -1.4, 2.2);
  scene.add(keyLight);
  const fillLight = new T.DirectionalLight(0xd8ecff, 0.75);
  fillLight.position.set(1.4, 1.0, 0.9);
  scene.add(fillLight);

  const lo = extent.lo, hi = extent.hi;
  const flo = (focusExtent ?? extent).lo, fhi = (focusExtent ?? extent).hi;
  const center = new T.Vector3((flo[0] + fhi[0]) / 2, (flo[1] + fhi[1]) / 2, (flo[2] + fhi[2]) / 2);
  const focusSpan = Math.max(1, Math.hypot(fhi[0] - flo[0], fhi[1] - flo[1], fhi[2] - flo[2]));
  const span = Math.max(focusSpan, Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]));

  const fovDeg = 36;
  const fovRad = fovDeg * Math.PI / 180;
  const baseDistance = focusSpan / (2 * Math.tan(fovRad / 2)) * 1.18;

  const perspCam = new T.PerspectiveCamera(fovDeg, 16 / 10, Math.max(0.05, span / 2000), span * 80);
  const orthoCam = new T.OrthographicCamera(-span, span, span, -span, -span * 40, span * 80);
  perspCam.up.set(0, 0, 1);
  orthoCam.up.set(0, 0, 1);

  let yaw = camera?.yaw ?? isometricAngles[0];
  let alt = camera?.alt ?? isometricAngles[1];
  let roll = camera?.roll ?? 0;
  let zoom = camera?.zoom ?? 1;
  let activeCam = projection.value === "orthographic" ? orthoCam : perspCam;

  let applyingPreset = false;
  const orbit = new OrbitControls(activeCam, canvas);
  orbit.target.copy(center);
  orbit.enableDamping = false;
  orbit.minDistance = span * 0.08;
  orbit.maxDistance = span * 25;
  orbit.minZoom = 0.2;
  orbit.maxZoom = 12;

  const workGroup = new T.Group();
  workGroup.matrixAutoUpdate = false;
  scene.add(workGroup);

  const machineGroup = new T.Group();
  scene.add(machineGroup);

  const staticGroup = new T.Group();
  workGroup.add(staticGroup);

  const tableGroup = new T.Group();
  workGroup.add(tableGroup);

  const stockGroup = new T.Group();
  workGroup.add(stockGroup);

  const cadGroup = new T.Group();
  workGroup.add(cadGroup);

  const frameGroup = new T.Group();
  workGroup.add(frameGroup);

  const pathGroup = new T.Group();
  workGroup.add(pathGroup);

  const toolGroup = new T.Group();
  toolGroup.matrixAutoUpdate = false;
  scene.add(toolGroup);

  // Materials
  const surface = opts.stockGrid && stockSurface(opts.stockGrid);
  const stockMat = new T.MeshStandardMaterial({
    flatShading: !!surface,
    vertexColors: true,
    roughness: 0.56,
    metalness: 0.16,
    side: T.DoubleSide,
  });
  const stockGeo = surface?.geo ?? new T.BufferGeometry();
  const stockMesh = new T.Mesh(stockGeo, stockMat);
  if (surface) {
    stockMesh.matrixAutoUpdate = false;
    stockMesh.matrix.copy(matrixFromArray16(opts.stockMatrix)).multiply(new T.Matrix4().makeTranslation(...surface.centre));
  }
  stockMesh.frustumCulled = false;
  stockGroup.add(stockMesh);

  // CAD overlay meshes (solid + ghost + edges)
  let cadSolidMesh = null, cadEdgeLines = null;
  const cadSolidMat = new T.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.55,
    metalness: 0.14,
    side: T.DoubleSide,
  });
  const cadGhostMat = new T.MeshStandardMaterial({
    color: 0x7de8cb,
    transparent: true,
    opacity: 0.28,
    depthWrite: false,
    roughness: 0.45,
    side: T.DoubleSide,
  });
  const cadEdgeMat = new T.LineBasicMaterial({
    color: 0x99f2d8,
    transparent: true,
    opacity: 0.72,
  });

  if (cadFaces.length) {
    const geo = trianglesToGeometry(null, [140, 166, 161], cadFaces);
    cadSolidMesh = new T.Mesh(geo, cadGhostMat);
    cadGroup.add(cadSolidMesh);
  }
  if (cadEdges.length) {
    const pts = [];
    for (const e of cadEdges) {
      for (let i = 1; i < e.points_mm.length; i++) {
        pts.push(...e.points_mm[i - 1], ...e.points_mm[i]);
      }
    }
    if (pts.length) {
      const geo = new T.BufferGeometry();
      geo.setAttribute("position", new T.Float32BufferAttribute(pts, 3));
      cadEdgeLines = new T.LineSegments(geo, cadEdgeMat);
      cadGroup.add(cadEdgeLines);
    }
  }

  // Static parts (table, scene objects, machine bodies, turnBlank)
  const machineBodyMeshes = [];
  let turnBlankMesh = null;
  for (const part of staticParts) {
    const geo = trianglesToGeometry(part.triangles_mm, part.rgb);
    const mat = new T.MeshStandardMaterial({
      vertexColors: true,
      roughness: part.kind === "table" ? 0.78 : 0.5,
      metalness: part.kind === "machine" ? 0.3 : 0.14,
      side: T.DoubleSide,
    });
    const mesh = new T.Mesh(geo, mat);
    if (part.kind === "table") {
      tableGroup.add(mesh);
    } else if (part.kind === "blank") {
      turnBlankMesh = mesh;
      stockGroup.add(mesh);
    } else if (part.frame) {
      mesh.matrixAutoUpdate = false;
      machineGroup.add(mesh);
      machineBodyMeshes.push({ mesh, frame: part.frame, station: part.station });
    } else {
      staticGroup.add(mesh);
    }
  }

  // Pre-built tool & holder geometries per tool ID
  const cutterMat = new T.MeshStandardMaterial({ color: 0xdeba66, roughness: 0.36, metalness: 0.45 });
  const cutterHitMat = new T.MeshStandardMaterial({ color: 0xeb5446, roughness: 0.36, metalness: 0.3 });
  const holderMat = new T.MeshStandardMaterial({ color: 0x969eaa, roughness: 0.42, metalness: 0.5 });
  const holderHitMat = new T.MeshStandardMaterial({ color: 0xeb5446, roughness: 0.36, metalness: 0.3 });

  const toolEntries = new Map();
  for (const spec of toolGeometries) {
    const group = new T.Group();
    const cutter = new T.Mesh(trianglesToGeometry(spec.cutterTriangles, [222, 186, 102]), cutterMat);
    group.add(cutter);
    let holder = null;
    if (spec.holderTriangles?.length) {
      holder = new T.Mesh(trianglesToGeometry(spec.holderTriangles, [150, 158, 170]), holderMat);
      group.add(holder);
    }
    group.visible = false;
    toolGroup.add(group);
    toolEntries.set(spec.id, { group, cutter, holder });
  }

  // Workframe 3D grid & bounding box
  const toModel = q => [
    frame.origin[0] + frame.axes[0][0] * q[0] + frame.axes[1][0] * q[1] + frame.axes[2][0] * q[2],
    frame.origin[1] + frame.axes[0][1] * q[0] + frame.axes[1][1] * q[1] + frame.axes[2][1] * q[2],
    frame.origin[2] + frame.axes[0][2] * q[0] + frame.axes[1][2] * q[1] + frame.axes[2][2] * q[2],
  ];
  const toLocal = p => frame.axes.map(a =>
    a[0] * (p[0] - frame.origin[0]) + a[1] * (p[1] - frame.origin[1]) + a[2] * (p[2] - frame.origin[2])
  );

  let gridStep = 0;
  if (localBounds && Number.isFinite(localBounds.lo[0])) {
    const llo = localBounds.lo, lhi = localBounds.hi;
    const glo = [Math.min(0, llo[0]), Math.min(0, llo[1])];
    const ghi = [Math.max(0, lhi[0]), Math.max(0, lhi[1])];
    const gz = Math.min(0, llo[2]);
    gridStep = niceStep(Math.max(ghi[0] - glo[0], ghi[1] - glo[1], 1e-3) / 8);
    const g0 = glo.map(v => (Math.floor(v / gridStep) - 1) * gridStep);
    const g1 = ghi.map(v => (Math.ceil(v / gridStep) + 1) * gridStep);

    const gridPts = [], gridCols = [];
    const pushLine = (a, b, r, g, bl) => {
      gridPts.push(...toModel(a), ...toModel(b));
      gridCols.push(r, g, bl, r, g, bl);
    };
    for (let x = g0[0]; x <= g1[0] + gridStep / 2; x += gridStep) {
      const originAxis = Math.abs(x) < gridStep / 2;
      pushLine([x, g0[1], gz], [x, g1[1], gz], originAxis ? 0.58 : 0.24, originAxis ? 0.36 : 0.31, originAxis ? 0.34 : 0.32);
    }
    for (let y = g0[1]; y <= g1[1] + gridStep / 2; y += gridStep) {
      const originAxis = Math.abs(y) < gridStep / 2;
      pushLine([g0[0], y, gz], [g1[0], y, gz], originAxis ? 0.36 : 0.24, originAxis ? 0.55 : 0.31, originAxis ? 0.34 : 0.32);
    }
    const gridGeo = new T.BufferGeometry();
    gridGeo.setAttribute("position", new T.Float32BufferAttribute(gridPts, 3));
    gridGeo.setAttribute("color", new T.Float32BufferAttribute(gridCols, 3));
    frameGroup.add(new T.LineSegments(gridGeo, new T.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.72 })));

    // Workpiece envelope dashed wireframe
    const c = (i, j, k) => [[llo[0], lhi[0]][i], [llo[1], lhi[1]][j], [llo[2], lhi[2]][k]];
    const boxPts = [];
    for (const [a, b] of [
      [[0,0,0],[1,0,0]],[[0,1,0],[1,1,0]],[[0,0,1],[1,0,1]],[[0,1,1],[1,1,1]],
      [[0,0,0],[0,1,0]],[[1,0,0],[1,1,0]],[[0,0,1],[0,1,1]],[[1,0,1],[1,1,1]],
      [[0,0,0],[0,0,1]],[[1,0,0],[1,0,1]],[[0,1,0],[0,1,1]],[[1,1,0],[1,1,1]],
    ]) {
      boxPts.push(...toModel(c(...a)), ...toModel(c(...b)));
    }
    const boxGeo = new T.BufferGeometry();
    boxGeo.setAttribute("position", new T.Float32BufferAttribute(boxPts, 3));
    const boxLines = new T.LineSegments(boxGeo, new T.LineDashedMaterial({ color: 0xffd75e, dashSize: span * 0.02, gapSize: span * 0.015, transparent: true, opacity: 0.6 }));
    boxLines.computeLineDistances();
    frameGroup.add(boxLines);

    // Work frame X/Y/Z axis vectors
    const size = lhi.map((v, k) => v - llo[k]);
    const axisLength = Math.max(...size, 1) * 0.35;
    const axisPts = [], axisCols = [];
    for (const [k, rgb] of [[0, [1, 0.48, 0.42]], [1, [0.56, 0.88, 0.48]], [2, [0.44, 0.71, 1]]]) {
      const tip = [0, 0, 0];
      tip[k] = axisLength;
      axisPts.push(...toModel([0, 0, 0]), ...toModel(tip));
      axisCols.push(...rgb, ...rgb);
    }
    const axisGeo = new T.BufferGeometry();
    axisGeo.setAttribute("position", new T.Float32BufferAttribute(axisPts, 3));
    axisGeo.setAttribute("color", new T.Float32BufferAttribute(axisCols, 3));
    const axisLines = new T.LineSegments(axisGeo, new T.LineBasicMaterial({ vertexColors: true, depthTest: false }));
    axisLines.renderOrder = 4;
    frameGroup.add(axisLines);
  }
  frameGroup.visible = frameToggle.checked;

  // Toolpath lines (grouped by alpha bucket + move kind so legend visibility/colors apply dynamically)
  const kindMeta = new Map(toolpathKinds.map(([k, , col, dash]) => [k, { color: col, dash }]));
  const pathLayers = [];
  let currentPathSegments = [];
  let legendCounts = null;

  function ensurePathLayer(alpha) {
    let layer = pathLayers.find(l => Math.abs(l.alpha - alpha) < 1e-3);
    if (layer) return layer;
    layer = { alpha, byKind: new Map() };
    for (const [kind] of toolpathKinds) {
      const geo = new T.BufferGeometry();
      geo.setAttribute("position", new T.Float32BufferAttribute(new Float32Array(3000), 3));
      const meta = kindMeta.get(kind);
      const isDash = meta?.dash?.length > 0;
      const mat = isDash
        ? new T.LineDashedMaterial({
            color: toolpathColor(kind),
            dashSize: Math.max(0.8, span * 0.014),
            gapSize: Math.max(0.5, span * 0.01),
            transparent: alpha < 0.99,
            opacity: alpha,
            depthTest: true,
          })
        : new T.LineBasicMaterial({
            color: toolpathColor(kind),
            transparent: alpha < 0.99,
            opacity: alpha,
            depthTest: true,
          });
      const lines = new T.LineSegments(geo, mat);
      lines.frustumCulled = false;
      lines.renderOrder = 2;
      pathGroup.add(lines);
      layer.byKind.set(kind, { geo, mat, lines, isDash });
    }
    pathLayers.push(layer);
    return layer;
  }

  function refreshPathColors() {
    for (const layer of pathLayers) {
      for (const [kind, entry] of layer.byKind) {
        entry.mat.color.set(toolpathColor(kind));
        entry.lines.visible = toolpathVisible(kind);
      }
    }
  }

  function applyPathSegments(segments) {
    currentPathSegments = segments || [];
    for (const layer of pathLayers) {
      for (const entry of layer.byKind.values()) entry.geo.setDrawRange(0, 0);
    }
    const counts = {};
    if (!currentPathSegments.length) {
      legend.hidden = true;
      return;
    }
    const buckets = new Map();
    for (const seg of currentPathSegments) {
      const alpha = seg.alpha ?? 1;
      const key = alpha.toFixed(2);
      if (!buckets.has(key)) buckets.set(key, { alpha, coords: new Map() });
      const b = buckets.get(key);
      const pts = seg.points, cats = seg.categories;
      for (let j = 1; j < pts.length; j++) {
        const cat = cats[j];
        if (!cat) continue;
        counts[cat] = (counts[cat] ?? 0) + 1;
        if (!b.coords.has(cat)) b.coords.set(cat, []);
        const arr = b.coords.get(cat);
        const a = pts[j - 1], c = pts[j];
        arr.push(a[0], a[1], a[2], c[0], c[1], c[2]);
      }
    }
    for (const { alpha, coords } of buckets.values()) {
      const layer = ensurePathLayer(alpha);
      for (const [kind, entry] of layer.byKind) {
        const arr = coords.get(kind);
        if (!arr || !arr.length) {
          entry.geo.setDrawRange(0, 0);
          continue;
        }
        let posAttr = entry.geo.getAttribute("position");
        if (posAttr.array.length < arr.length) {
          posAttr = new T.Float32BufferAttribute(new Float32Array(Math.max(arr.length, posAttr.array.length * 2)), 3);
          entry.geo.setAttribute("position", posAttr);
        }
        posAttr.array.set(arr);
        posAttr.needsUpdate = true;
        entry.geo.setDrawRange(0, arr.length / 3);
        if (entry.isDash) entry.lines.computeLineDistances();
      }
    }
    refreshPathColors();
    legend.hidden = false;
    legendCounts ??= toolpathLegend(legend, () => { refreshPathColors(); renderFrame(); });
    legendCounts(counts);
  }

  // ViewCube + CoordinateAxes
  const updateAxes = mountCoordinateAxes(viewport);
  const updateCube = mountViewCube(
    viewport,
    ([x, y, z]) => {
      yaw = x || y ? Math.atan2(y, x) : -Math.PI / 2;
      alt = Math.atan2(z, Math.hypot(x, y));
      roll = 0;
      const aligned = [x, y, z].filter(Boolean).length === 1;
      preset.value = aligned ? (z ? (z > 0 ? "top" : "bottom") : x ? (x > 0 ? "right" : "left") : (y > 0 ? "back" : "front")) : "";
      applySphericalToCamera();
      renderFrame();
    },
    step => {
      roll = (roll + step * Math.PI / 2) % (2 * Math.PI);
      preset.value = "";
      renderFrame();
    },
  );

  function syncCameraProjection() {
    const w = Math.max(1, viewport.clientWidth);
    const h = Math.max(1, viewport.clientHeight);
    const aspect = w / h;
    if (activeCam === orthoCam) {
      const halfH = (baseDistance * Math.tan(fovRad / 2)) / Math.max(0.15, zoom);
      orthoCam.left = -halfH * aspect;
      orthoCam.right = halfH * aspect;
      orthoCam.top = halfH;
      orthoCam.bottom = -halfH;
      orthoCam.zoom = 1;
      orthoCam.updateProjectionMatrix();
    } else {
      perspCam.aspect = aspect;
      perspCam.updateProjectionMatrix();
    }
  }

  function applySphericalToCamera() {
    const clampedAlt = Math.max(-Math.PI / 2 + 1e-4, Math.min(Math.PI / 2 - 1e-4, alt));
    const ca = Math.cos(clampedAlt), sa = Math.sin(clampedAlt);
    const cy = Math.cos(yaw), sy = Math.sin(yaw);
    const dist = activeCam === perspCam ? baseDistance / Math.max(0.15, zoom) : Math.max(baseDistance, span * 1.5);
    activeCam.position.set(
      orbit.target.x + dist * ca * cy,
      orbit.target.y + dist * ca * sy,
      orbit.target.z + dist * sa,
    );
    activeCam.up.set(0, 0, 1);
    applyingPreset = true;
    orbit.update();
    applyingPreset = false;
    syncCameraProjection();
  }

  function readAnglesFromCamera() {
    const off = activeCam.position.clone().sub(orbit.target);
    const r = off.length();
    if (r > 1e-6) {
      alt = Math.asin(Math.max(-1, Math.min(1, off.z / r)));
      if (Math.hypot(off.x, off.y) > 1e-4) yaw = Math.atan2(off.y, off.x);
      if (activeCam === perspCam) {
        zoom = Math.max(0.15, Math.min(12, baseDistance / r));
      } else if (orthoCam.zoom !== 1) {
        zoom = Math.max(0.15, Math.min(12, zoom * orthoCam.zoom));
        orthoCam.zoom = 1;
      }
    }
  }

  function drawHudOverlay() {
    const w = hudCanvas.width, h = hudCanvas.height;
    if (!w || !h) return;
    const ctx = hudCanvas.getContext("2d");
    ctx.clearRect(0, 0, w, h);
    const pv = cameraProjection(yaw, alt, roll);
    updateCube(pv);
    updateAxes(pv);
    if (!frameToggle.checked || !localBounds || !Number.isFinite(localBounds.lo[0])) return;

    const cam = activeCam;
    const savedQ = cam.quaternion.clone();
    if (roll) cam.rotateZ(-roll);
    cam.updateMatrixWorld();

    const projectModel = pt => {
      const v = new T.Vector3(...pt).applyMatrix4(workGroup.matrix);
      v.project(cam);
      return [(v.x * 0.5 + 0.5) * w, (-v.y * 0.5 + 0.5) * h, v.z];
    };
    const L = q => projectModel(toModel(q));
    const text = (str, [x, y], fill, align = "left") => {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      ctx.font = "bold 12px system-ui,sans-serif";
      ctx.textAlign = align;
      ctx.textBaseline = "middle";
      ctx.lineWidth = 3;
      ctx.strokeStyle = "rgba(20,30,31,.88)";
      ctx.strokeText(str, x, y);
      ctx.fillStyle = fill;
      ctx.fillText(str, x, y);
    };
    const fmt = v => (Math.abs(v) < 5e-4 ? 0 : v).toFixed(Math.abs(v) >= 100 ? 1 : 2);
    const llo = localBounds.lo, lhi = localBounds.hi, size = lhi.map((v, k) => v - llo[k]);
    const axisLength = Math.max(...size, 1) * 0.35;
    const o = L([0, 0, 0]);
    for (const [k, name, fill] of [[0, "X", "#ff7b6b"], [1, "Y", "#8fe07a"], [2, "Z", "#6fb4ff"]]) {
      const tip = [0, 0, 0];
      tip[k] = axisLength;
      const t = L(tip);
      const ang = Math.atan2(t[1] - o[1], t[0] - o[0]);
      text(name, [t[0] + 10 * Math.cos(ang), t[1] + 10 * Math.sin(ang)], fill, "center");
    }
    text(frame.label, [o[0] - 8, o[1] - 12], "#ffd75e", "right");

    const c = (i, j, k) => [[llo[0], lhi[0]][i], [llo[1], lhi[1]][j], [llo[2], lhi[2]][k]];
    const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    text("X " + fmt(size[0]), mid(L(c(0, 0, 0)), L(c(1, 0, 0))), "#ff9d90", "center");
    text("Y " + fmt(size[1]), mid(L(c(1, 0, 0)), L(c(1, 1, 0))), "#b3ec9f", "center");
    text("Z " + fmt(size[2]), mid(L(c(1, 0, 0)), L(c(1, 0, 1))), "#9dcbff", "center");
    text(
      uiText("工件範圍") + " X " + fmt(llo[0]) + "~" + fmt(lhi[0]) +
      "  Y " + fmt(llo[1]) + "~" + fmt(lhi[1]) +
      "  Z " + fmt(llo[2]) + "~" + fmt(lhi[2]) +
      (gridStep ? "  · " + uiText("格線") + " " + fmt(gridStep) + " mm" : ""),
      [10, 14],
      "#e7efe9",
      "left",
    );
    cam.quaternion.copy(savedQ);
  }

  let disposed = false;
  function renderFrame() {
    if (disposed) return;
    const savedQ = activeCam.quaternion.clone();
    if (roll) activeCam.rotateZ(-roll);
    renderer.render(scene, activeCam);
    activeCam.quaternion.copy(savedQ);
    drawHudOverlay();
  }

  orbit.addEventListener("change", () => {
    readAnglesFromCamera();
    if (activeCam === orthoCam) syncCameraProjection();
    if (!applyingPreset) preset.selectedIndex = -1;
    renderFrame();
  });

  projection.onchange = () => {
    const prev = activeCam;
    const next = projection.value === "orthographic" ? orthoCam : perspCam;
    onProjectionChange?.(projection.value);
    if (prev !== next) {
      const dir = prev.position.clone().sub(orbit.target).normalize();
      const dist = next === perspCam ? baseDistance / Math.max(0.15, zoom) : Math.max(baseDistance, span * 1.5);
      next.position.copy(orbit.target).addScaledVector(dir, dist);
      next.up.copy(prev.up);
      activeCam = next;
      orbit.object = next;
      applyingPreset = true;
      orbit.update();
      applyingPreset = false;
      syncCameraProjection();
      renderFrame();
    }
  };

  preset.onchange = () => {
    const views = {
      iso: isometricAngles,
      top: [-Math.PI / 2, Math.PI / 2],
      bottom: [-Math.PI / 2, -Math.PI / 2],
      front: [-Math.PI / 2, 0],
      right: [0, 0],
      left: [Math.PI, 0],
      back: [Math.PI / 2, 0],
    };
    if(preset.value === "lathe" && opts.latheView){
      ({yaw,alt,roll,zoom}=opts.latheView);
    }else{
      if (!views[preset.value]) return;
      [yaw, alt] = views[preset.value];
      roll = 0;
      zoom = 1;
    }
    orbit.target.copy(center);
    applySphericalToCamera();
    renderFrame();
  };

  frameToggle.onchange = () => {
    frameGroup.visible = frameToggle.checked;
    onFrameToggle?.(frameToggle.checked);
    renderFrame();
  };

  fitBtn.onclick = () => {
    orbit.target.copy(center);
    zoom = 1;
    applySphericalToCamera();
    renderFrame();
  };

  // Cursor 3D coordinate raycast on hover
  const raycaster = new T.Raycaster();
  const pointer = new T.Vector2();
  const invWork = new T.Matrix4();
  const fmtCoord = v => (Math.abs(v) < 5e-4 ? 0 : v).toFixed(Math.abs(v) >= 100 ? 1 : 2);
  let hovering = false;

  const onPointerUp = () => { if (!disposed) canvas.style.cursor = "grab"; };
  canvas.addEventListener("pointerdown", () => { canvas.style.cursor = "grabbing"; });
  window.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointerleave", () => {
    hovering = false;
    cursorRead.textContent = "";
  });
  canvas.addEventListener("pointermove", e => {
    if (e.buttons) { cursorRead.textContent = ""; return; }
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    hovering = true;
    const targets = [];
    if (stockGroup.visible && stockMesh.visible && stockGeo.drawRange.count > 0) targets.push(stockMesh);
    if (turnBlankMesh && stockGroup.visible && turnBlankMesh.visible) targets.push(turnBlankMesh);
    if (cadSolidMesh && cadGroup.visible && cadSolidMesh.visible) targets.push(cadSolidMesh);
    if (!targets.length) { cursorRead.textContent = ""; return; }
    const savedQ = activeCam.quaternion.clone();
    if (roll) activeCam.rotateZ(-roll);
    activeCam.updateMatrixWorld();
    raycaster.setFromCamera(pointer, activeCam);
    activeCam.quaternion.copy(savedQ);
    const hits = raycaster.intersectObjects(targets, false);
    if (!hovering || !hits.length) { cursorRead.textContent = ""; return; }
    invWork.copy(workGroup.matrix).invert();
    const localModel = hits[0].point.clone().applyMatrix4(invWork);
    const q = toLocal([localModel.x, localModel.y, localModel.z]);
    cursorRead.textContent = frame.label + "  X " + fmtCoord(q[0]) + "  Y " + fmtCoord(q[1]) + "  Z " + fmtCoord(q[2]);
  });

  const resizeObserver = new ResizeObserver(() => {
    if (disposed) return;
    const w = viewport.clientWidth, h = viewport.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    hudCanvas.width = w;
    hudCanvas.height = h;
    syncCameraProjection();
    renderFrame();
  });
  resizeObserver.observe(viewport);

  applySphericalToCamera();
  if (viewport.clientWidth && viewport.clientHeight) {
    renderer.setSize(viewport.clientWidth, viewport.clientHeight, false);
    hudCanvas.width = viewport.clientWidth;
    hudCanvas.height = viewport.clientHeight;
    syncCameraProjection();
  }
  renderFrame();

  const api = () => ({ yaw, alt, roll, zoom, preset: preset.value });
  // Keep machining and stock resolution intact. Only reduce the animated
  // framebuffer on CPU renderers and restore full detail when playback stops.
  api.setPlaying = playing => {
    if (!software || disposed) return;
    const ratio = playing ? 0.65 : Math.min(devicePixelRatio, 2);
    if (renderer.getPixelRatio() !== ratio) {
      renderer.setPixelRatio(ratio);
      if (!playing) renderFrame();
    }
  };
  api.setState = state => {
    // Workpiece transform
    if (state.workMatrix) {
      workGroup.matrix.copy(matrixFromArray16(state.workMatrix));
    } else {
      workGroup.matrix.identity();
    }
    workGroup.matrixWorldNeedsUpdate = true;

    // Visibility toggles
    machineGroup.visible = !!state.showMachine;
    staticGroup.visible = !!state.showMachine;
    tableGroup.visible = !!state.showMachine;
    stockGroup.visible = !!state.showStock;
    pathGroup.visible = !!state.showPath;

    // CAD overlay mode: off | ghost | wire | solid
    const cadMode = state.cadMode || "off";
    cadGroup.visible = cadMode !== "off";
    if (cadSolidMesh) {
      cadSolidMesh.visible = cadMode === "ghost" || cadMode === "solid";
      cadSolidMesh.material = cadMode === "solid" ? cadSolidMat : cadGhostMat;
      cadSolidMesh.renderOrder = cadMode === "ghost" ? 1 : 0;
    }
    if (cadEdgeLines) {
      cadEdgeLines.visible = cadMode === "ghost" || cadMode === "wire" || cadMode === "solid";
    }

    // Machine body transforms
    if (state.machineMatrices) {
      for (const item of machineBodyMeshes) {
        const m = state.machineMatrices.get(item.frame);
        if (m) item.mesh.matrix.copy(matrixFromArray16(m));
        else item.mesh.matrix.identity();
        if(item.station)item.mesh.material.emissive.setHex(item.station === state.tool?.slot ? 0xe79223 : 0);
        item.mesh.matrixWorldNeedsUpdate = true;
      }
    }

    // Dynamic stock mesh update (only when stock faces changed)
    if (surface) {
      if (state.stockHeights) surface.update(state.stockHeights);
    } else if (state.stockFaces !== undefined) {
      if (state.stockFaces) {
        stockMesh.visible = true;
        updateGeometryFromFaces(stockGeo, state.stockFaces);
      } else {
        stockMesh.visible = false;
      }
    }
    if (turnBlankMesh && state.stockFaces !== undefined) {
      turnBlankMesh.visible = !state.stockFaces;
    }

    // Tool & holder pose and hit state
    for (const [id, entry] of toolEntries) {
      const active = state.tool && id === state.tool.id;
      entry.group.visible = !!active;
      if (active) {
        entry.cutter.material = state.toolHit ? cutterHitMat : cutterMat;
        if (entry.holder) {
          entry.holder.visible = !!state.showHolder;
          entry.holder.material = state.holderHit ? holderHitMat : holderMat;
        }
      }
    }
    if (state.toolPose) {
      toolGroup.matrix.copy(matrixFromArray16(state.toolPose));
      toolGroup.matrixWorldNeedsUpdate = true;
    }

    // Toolpaths (only rebuild if segment list changed)
    if (state.paths !== undefined) {
      applyPathSegments(state.paths);
    }

    renderFrame();
  };

  if (uiRedraw) {
    uiRedraw.set(canvas, () => {
      legendCounts = null;
      applyPathSegments(currentPathSegments);
      renderFrame();
    });
  }
  api.setPaths = applyPathSegments;
  api.redraw = renderFrame;
  api.dispose = () => {
    if (disposed) return;
    disposed = true;
    window.removeEventListener("pointerup", onPointerUp);
    resizeObserver.disconnect();
    orbit.dispose();
    const materials = new Set();
    scene.traverse(o => {
      o.geometry?.dispose();
      if (o.material) for (const m of [].concat(o.material)) materials.add(m);
    });
    materials.forEach(m => m.dispose());
    renderer.dispose();
    renderer.forceContextLoss();
  };
  return api;
}
