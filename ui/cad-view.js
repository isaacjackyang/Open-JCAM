// Projection is a display preference for this workbench session.
let cadProjectionMode = "orthographic";
const cadIsometricAngles = [-Math.PI / 4, Math.atan(1 / Math.sqrt(2))];
function cadPicker(host, cad, mode, initial, onChange, camera, overlays=[], snap=null) {
  const format =
    cad.kind === "iges_topology"
      ? "IGES"
      : cad.kind === "exact_stock"
        ? "實體模擬"
        : "STEP";
  const inspect = mode === "view";
  const objectPick=mode==="objects", drawFaces=cad.faces.concat(overlays);
  const faces = inspect || objectPick || mode === "faces",
    multi = !objectPick && mode !== "edge",
    records = faces
      ? cad.faces
      : mode === "hole_edges"
        ? cad.edges.filter((e) => e.circle)
        : cad.edges;
  const toolbar = el("div", undefined, "row actions"),
    preset = el("select"),
    list = el("select");
  preset.setAttribute("aria-label", format + " 視角");
  choices(
    preset,
    { iso: "等角", top: "俯視", bottom: "仰視", front: "前視", back:"後視", left:"左視", right: "右視" },
    camera?.preset ?? "iso",
  );
  const projectionLabel = el("label", "投影"), projection = el("select");
  choices(projection, {orthographic: "等角（平行投影）", perspective: "透視"}, cadProjectionMode);
  projectionLabel.append(projection);
  const canvas = el("canvas", undefined, "axis-canvas");
  canvas.width = 800;
  canvas.height = host.closest(".cad-stage") ? 510 : 340;
  canvas.style.cssText =
    "aspect-ratio:800/"+canvas.height+";touch-action:none;cursor:crosshair;display:block";
  canvas.setAttribute("aria-label", format + " 面與邊預覽");
  list.multiple = multi;
  list.size = 4;
  list.classList.add("cad-records");
  list.setAttribute(
    "aria-label",
    objectPick ? "場景零件選取" : faces ? format + " 原生面" : format + " 原生邊",
  );
  let selected = new Set(initial);
  for (const r of records) {
    const o = el(
      "option",
      objectPick ? r.surface : r.id + " · " + (r.surface || r.curve).replace("Part::Geom", ""),
    );
    uiVerbatim(o);o.value = r.id;
    list.append(o);
  }
  const read = el("output"),
    hint = el(
      "p",
      multi
        ? "點選幾何可加入或移除選取。拖曳旋轉，滾輪縮放。"
        : "點選一條邊。拖曳旋轉，滾輪縮放。",
    );
  const directionLabel = el("label", "方向");
  directionLabel.append(preset);
  toolbar.append(projectionLabel, directionLabel, read);
  const viewport=el("div",undefined,"cad-viewport");viewport.append(canvas);
  host.append(toolbar, viewport, hint, list);
  const marker=el("span",undefined,"cad-snap-marker");
  const snapBins=new Map();
  let snapRadius=0;
  if(snap){
    marker.hidden=true;viewport.append(marker);list.disabled=true;
  }
  if(objectPick){hint.textContent="點選零件可編輯用途和位置。橙色為治具，藍色為參考零件。";canvas.setAttribute("aria-label","場景零件預覽");}
  if (inspect) {
    list.hidden=read.hidden=true;hint.textContent="拖曳旋轉，滾輪縮放。";
    canvas.style.cursor="grab";
  }
  const ctx = canvas.getContext("2d"),
    w = canvas.width,
    h = canvas.height;
  const lo = [Infinity, Infinity, Infinity],
    hi = lo.map(() => -Infinity);
  function includePoint(p) {
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k], p[k]);
      hi[k] = Math.max(hi[k], p[k]);
    }
  }
  for (const f of drawFaces)
    for (const tri of f.triangles_mm)
      for (const p of tri) includePoint(p);
  // Scene toolpaths can extend beyond both the workpiece and the fixtures.
  for (const edge of cad.edges)
    for (const p of edge.points_mm) includePoint(p);
  if (!Number.isFinite(lo[0])) includePoint([0, 0, 0]);
  const center = lo.map((n, k) => (n + hi[k]) / 2),
    span = Math.max(0.001, Math.hypot(...hi.map((n, k) => n - lo[k])));
  const depth = new Float64Array(w * h),
    faceAt = new Int32Array(w * h),
    edgeAt = new Int32Array(w * h);
  let yaw = camera?.yaw ?? cadIsometricAngles[0],
    alt = camera?.alt ?? cadIsometricAngles[1],
    roll = camera?.roll ?? 0,
    zoom = camera?.zoom ?? 1,
    drag,
    paths = [];
  const updateAxes = mountCoordinateAxes(viewport);
  const updateCube=mountViewCube(viewport,([x,y,z])=>{
    yaw=x||y?Math.atan2(y,x):-Math.PI/2;
    alt=Math.atan2(z,Math.hypot(x,y));roll=0;
    const aligned=[x,y,z].filter(Boolean).length===1;
    preset.value=aligned?(z?(z>0?"top":"bottom"):x?(x>0?"right":"left"):(y>0?"back":"front")):"";
    draw();
  },step=>{roll=(roll+step*Math.PI/2)%(2*Math.PI);preset.value="";draw();});
  function draw() {
    const image = ctx.createImageData(w, h),
      rgb = new Uint32Array(image.data.buffer);
    const color = (r, g, b) => (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
    rgb.fill(color(30, 43, 44));
    depth.fill(-Infinity);
    faceAt.fill(-1);
    edgeAt.fill(-1);
    const projectVector=cameraProjection(yaw,alt,roll);
    updateCube(projectVector);
    updateAxes(projectVector);
    const scale = (zoom * (h - 32)) / span;
    const perspective = projection.value === "perspective";
    // A 40° vertical field of view at unit zoom. All geometry lies inside
    // a sphere of radius span/2, comfortably in front of this camera.
    const distance = span / (2 * Math.tan(Math.PI / 9));
    function project(pt) {
      const [u,v,depth]=projectVector([pt[0]-center[0],pt[1]-center[1],pt[2]-center[2]]);
      const factor = perspective ? distance / (distance - depth) : 1;
      // depth * factor is affine in screen coordinates on faces and edges.
      return [w/2+u*scale*factor, h/2+v*scale*factor, depth*factor];
    }
    for (const [i, f] of drawFaces.entries())
      for (const tri of f.triangles_mm) {
        const [a, b, c] = tri.map(project),
          bx = b[0] - a[0],
          by = b[1] - a[1],
          cx = c[0] - a[0],
          cy2 = c[1] - a[1],
          det = bx * cy2 - by * cx;
        if (Math.abs(det) < 1e-8) continue;
        const dzdx = ((b[2] - a[2]) * cy2 - (c[2] - a[2]) * by) / det,
          dzdy = (bx * (c[2] - a[2]) - cx * (b[2] - a[2])) / det;
        const light = 0.52 + 0.48 / Math.hypot(1, dzdx * scale, dzdy * scale);
        const tone =
            i<cad.faces.length && faces && selected.has(f.id)
              ? (objectPick ? f.rgb.map(n=>Math.min(255,n+42)) : [130, 223, 156])
              : f.rgb || [140, 166, 161],
          fill = color(...tone.map((n) => Math.round(n * light)));
        const xmax = Math.min(w - 1, Math.ceil(Math.max(a[0], b[0], c[0]))),
          ymax = Math.min(h - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
        for (
          let y = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1])));
          y <= ymax;
          y++
        ) {
          for (
            let x = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0])));
            x <= xmax;
            x++
          ) {
            const dx = x + 0.5 - a[0],
              dy = y + 0.5 - a[1],
              u = (dx * cy2 - dy * cx) / det,
              v = (bx * dy - by * dx) / det;
            if (u < 0 || v < 0 || u + v > 1) continue;
            const z = a[2] + dx * dzdx + dy * dzdy,
              k = y * w + x;
            if (z >= depth[k]) {
              depth[k] = z;
              faceAt[k] = i;
              rgb[k] = fill;
            }
          }
        }
      }
    const edgeDepth = new Float64Array(w * h);
    edgeDepth.fill(-Infinity);
    const neighbors = new Map();
    for (const [i, f] of cad.faces.entries())
      for (const id of f.edges || []) {
        if (!neighbors.has(id)) neighbors.set(id, new Set());
        neighbors.get(id).add(i);
      }
    for (const [i, e] of cad.edges.entries()) {
      const eligible = mode !== "hole_edges" || !!e.circle;
      const active = !faces && selected.has(e.id),
        stroke = active
          ? color(255, 191, 103)
          : eligible
            ? (e.rgb ? color(...e.rgb) : color(199, 218, 207))
            : color(129, 147, 140);
      const pts = e.points_mm.map(project);
      for (let j = 1; j < pts.length; j++) {
        const a = pts[j - 1],
          b = pts[j],
          dx = b[0] - a[0],
          dy = b[1] - a[1],
          steps = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy))));
        for (let t = 0; t <= steps; t++) {
          const s = t / steps,
            x = Math.floor(a[0] + s * dx),
            y = Math.floor(a[1] + s * dy);
          if (x < 0 || y < 0 || x >= w || y >= h) continue;
          const k = y * w + x,
            z = a[2] + s * (b[2] - a[2]);
          // Convert the interpolated depth difference back to model units
          // for the edge visibility tolerance, including the local pixel size.
          const factor = perspective ? 1 + z / distance : 1;
          const gap = perspective && Number.isFinite(depth[k])
            ? (depth[k] - z) / (factor * (1 + depth[k] / distance))
            : depth[k] - z;
          const pixel = 1 / (scale * factor);
          // Polygon and curve tessellations can disagree within the import tolerance.
          if (
            gap > cad.deflection_mm * 2 + pixel &&
            !(neighbors.get(e.id)?.has(faceAt[k]) && gap < 3 * pixel)
          )
            continue;
          if (z < edgeDepth[k]) continue;
          edgeDepth[k] = z;
          edgeAt[k] = eligible ? i : -1;
          rgb[k] = stroke;
          if (active && x + 1 < w) rgb[k + 1] = stroke;
        }
      }
    }
    ctx.putImageData(image, 0, 0);
    // Toolpath overlay in model coordinates: cuts solid, positioning moves dashed.
    for (const path of paths) {
      const pts = path.points.map(project);
      for (const cut of [false, true]) {
        ctx.beginPath();ctx.setLineDash(cut ? [] : [4, 4]);
        ctx.strokeStyle = cut ? "#37e0a8" : "#e0ae5c";ctx.lineWidth = cut ? 1.6 : 1;
        for (let j = 1; j < pts.length; j++) {
          const k = path.kinds[j], rapid = k === "rapid" || k === "retract" || k === "approach";
          if (rapid === cut) continue;
          ctx.moveTo(pts[j-1][0], pts[j-1][1]);ctx.lineTo(pts[j][0], pts[j][1]);
        }
        ctx.stroke();
      }
      ctx.setLineDash([]);
    }
    if(snap){
      marker.hidden=true;snapBins.clear();
      snapRadius=12*w/(canvas.getBoundingClientRect().width||w);
      ctx.fillStyle="#ffda66";
      for(const point of snap.points){
        const [x,y,z]=project(point);
        if(x<0||x>=w||y<0||y>=h)continue;
        if(!snap.construction && depth[Math.floor(y)*w+Math.floor(x)]-z >
           ((cad.deflection_mm??0.05)*2+2/scale)*(perspective?(1+z/distance)**2:1))continue;
        const key=Math.floor(x/snapRadius)+","+Math.floor(y/snapRadius);
        if(!snapBins.has(key))snapBins.set(key,[]);
        snapBins.get(key).push({x,y,z,point});
        if(snap.points.length<=200)ctx.fillRect(x-2,y-2,4,4);
      }
    }
    read.textContent =
      (objectPick ? "已選零件：" : faces ? "已選面：" : "已選邊：") +
      ([...selected].map(id=>objectPick?records.find(r=>r.id===id)?.surface:id).join("、") || "尚未選取");
    for (const o of list.options) o.selected = selected.has(o.value);
  }
  function update(ids) {
    selected = new Set(ids);
    draw();
    onChange([...selected]);
  }
  list.onchange = () => update([...list.selectedOptions].map((o) => o.value));
  projection.onchange = () => {
    cadProjectionMode = projection.value;
    draw();
  };
  preset.onchange = () => {
    [yaw, alt] = {
      iso: cadIsometricAngles,
      top: [-Math.PI / 2, Math.PI / 2],
      bottom: [-Math.PI / 2, -Math.PI / 2],
      front: [-Math.PI / 2, 0],
      right: [0, 0], left:[Math.PI,0], back:[Math.PI/2,0],
    }[preset.value];
    roll = 0;zoom = 1;
    draw();
  };
  canvas.onwheel = (e) => {
    e.preventDefault();
    zoom = Math.max(
      0.35,
      Math.min(6, zoom * Math.exp(-Math.sign(e.deltaY) * 0.14)),
    );
    draw();
  };
  canvas.onpointerdown = (e) => {
    if (e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    drag = { x: e.clientX, y: e.clientY, yaw, alt, moved: false };
  };
  function nearestSnap(event){
    const box=canvas.getBoundingClientRect(),x=(event.clientX-box.left)*w/box.width,y=(event.clientY-box.top)*h/box.height;
    let best=null,dist=snapRadius*snapRadius;
    for(let i=-1;i<=1;i++)for(let j=-1;j<=1;j++){
      const key=(Math.floor(x/snapRadius)+i)+","+(Math.floor(y/snapRadius)+j);
      for(const p of snapBins.get(key)??[]){
        const d=(p.x-x)**2+(p.y-y)**2;
        if(d<dist || (d===dist && best && p.z>best.z)){best=p;dist=d;}
      }
    }
    marker.hidden=!best;
    if(best){marker.style.left=100*best.x/w+"%";marker.style.top=100*best.y/h+"%";}
    return best;
  }
  canvas.onpointerleave=()=>{marker.hidden=true;};
  canvas.onpointermove = (e) => {
    if (!drag) {if(snap)nearestSnap(e);return;}
    const dx = e.clientX - drag.x,
      dy = e.clientY - drag.y;
    if (Math.hypot(dx, dy) > 3) drag.moved = true;
    if (drag.moved) {
      yaw = drag.yaw - (dx*Math.cos(roll)+dy*Math.sin(roll)) * 0.01;
      alt = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, drag.alt + (dy*Math.cos(roll)-dx*Math.sin(roll)) * 0.01));
      preset.selectedIndex = -1;
      draw();
    }
  };
  canvas.onpointercancel = () => {
    drag = null;
  };
  canvas.onpointerup = (e) => {
    if (!drag) return;
    const click = !drag.moved;
    drag = null;
    if (!click || inspect) return;
    if(snap){const hit=nearestSnap(e);if(hit)snap.pick(hit.point);return;}
    const b = canvas.getBoundingClientRect(),
      x = Math.floor(((e.clientX - b.left) * w) / b.width),
      y = Math.floor(((e.clientY - b.top) * h) / b.height);
    if (x < 0 || x >= w || y < 0 || y >= h) return;
    if(list.disabled)return;
    let id;
    if (faces) id = cad.faces[faceAt[y * w + x]]?.id;
    else {
      const radius = Math.ceil((7 * w) / b.width);
      let best = radius * radius + 1,
        z = -Infinity;
      for (
        let j = Math.max(0, y - radius);
        j <= Math.min(h - 1, y + radius);
        j++
      )
        for (
          let i = Math.max(0, x - radius);
          i <= Math.min(w - 1, x + radius);
          i++
        ) {
          const k = j * w + i,
            d = (x - i) ** 2 + (y - j) ** 2;
          if (edgeAt[k] >= 0 && (d < best || (d === best && depth[k] > z))) {
            best = d;
            z = depth[k];
            id = cad.edges[edgeAt[k]].id;
          }
        }
    }
    if (id) {
      const next = new Set(multi ? selected : []);
      if (multi && next.has(id)) next.delete(id);
      else next.add(id);
      update(next);
    }
  };
  draw();
  const readCamera = () => ({yaw, alt, roll, zoom, preset: preset.value});
  readCamera.setPaths = (next) => { paths = next || []; draw(); };
  return readCamera;
}
