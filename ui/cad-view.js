// Toolpath move classes. The planner reports rapid / entry / cut / retract; entries are
// split by their direction in the setup frame so plunges, ramps and lead-ins read apart.
const toolpathKinds = [
  ["rapid", "快速移動 G0", "#e0ae5c", [5, 4], 1],
  ["cut", "切削", "#37e0a8", [], 1.6],
  ["corner", "轉角減速", "#ff8a47", [], 2.6],
  ["retract", "退刀", "#ffd54f", [], 1.4],
  ["lead_in", "水平切入", "#4fc3f7", [], 2],
  ["ramp", "斜坡／螺旋下刀", "#c77dff", [], 2],
  ["plunge", "垂直下刀", "#ff5d73", [], 2.4],
];
const toolpathStyleKey = "open-jcam.toolpath.style";
let toolpathStyle = {};
try { toolpathStyle = JSON.parse(localStorage.getItem(toolpathStyleKey) || "{}") || {}; } catch { toolpathStyle = {}; }
function toolpathColor(key) { return toolpathStyle[key]?.color ?? toolpathKinds.find(k => k[0] === key)[2]; }
function toolpathVisible(key) { return toolpathStyle[key]?.visible ?? true; }
function saveToolpathStyle() { try { localStorage.setItem(toolpathStyleKey, JSON.stringify(toolpathStyle)); } catch { /* Session preference still applies. */ } }
// `moves` carry setup-frame xyz; index 0 starts the path and has no segment.
function toolpathCategories(moves) {
  return moves.map((m, i) => {
    if (!i) return null;
    if (m.kind === "rapid" || m.kind === "approach") return "rapid";
    if (m.kind === "retract") return "retract";
    if (m.kind === "cut" && m.segment_role === "corner") return "corner";
    if (m.kind !== "entry") return "cut";
    const a = moves[i - 1].xyz, b = m.xyz, dz = b[2] - a[2], dxy = Math.hypot(b[0] - a[0], b[1] - a[1]);
    return dz < -1e-6 ? (dxy < 1e-4 ? "plunge" : "ramp") : "lead_in";
  });
}
function drawToolpathSegments(ctx, pts, categories) {
  for (const [key, , , dash, width] of toolpathKinds) {
    if (!toolpathVisible(key)) continue;
    ctx.beginPath(); ctx.setLineDash(dash); ctx.strokeStyle = toolpathColor(key); ctx.lineWidth = width;
    for (let j = 1; j < pts.length; j++) {
      if (categories[j] !== key) continue;
      ctx.moveTo(pts[j - 1][0], pts[j - 1][1]); ctx.lineTo(pts[j][0], pts[j][1]);
    }
    ctx.stroke();
  }
  ctx.setLineDash([]);
}
// Legend with per-class visibility and colour; changes apply to every view.
function toolpathLegend(host, redrawView) {
  const redraw = () => { redrawView(); for (const c of document.querySelectorAll("canvas.toolpath-preview")) uiRedraw.get(c)?.(); };
  const counters = {};
  host.replaceChildren();
  for (const [key, name] of toolpathKinds) {
    const row = el("label", undefined, "legend-item"), show = el("input"), color = el("input");
    show.type = "checkbox"; show.checked = toolpathVisible(key); show.setAttribute("aria-label", uiText("顯示") + " " + uiText(name));
    color.type = "color"; color.value = toolpathColor(key); color.setAttribute("aria-label", uiText("顏色") + " " + uiText(name));
    show.onchange = () => { toolpathStyle[key] = {...toolpathStyle[key], visible: show.checked}; saveToolpathStyle(); redraw(); };
    color.oninput = () => { toolpathStyle[key] = {...toolpathStyle[key], color: color.value}; saveToolpathStyle(); redraw(); };
    counters[key] = el("small", "0");
    row.append(show, color, el("span", name), counters[key]);
    host.append(row);
  }
  const reset = el("button", "重設預設顏色", "legend-reset");
  reset.type = "button";
  reset.onclick = () => {
    toolpathStyle = {}; saveToolpathStyle();
    for (const input of host.querySelectorAll("input[type=checkbox]")) input.checked = true;
    host.querySelectorAll("input[type=color]").forEach((input, i) => { input.value = toolpathKinds[i][2]; });
    redraw();
  };
  host.append(reset);
  return counts => { for (const [key] of toolpathKinds) counters[key].textContent = String(counts[key] ?? 0); };
}
// Projection is a display preference for this workbench session.
let cadProjectionMode = "orthographic", cadShowFrame = true;
const cadIsometricAngles = [-Math.PI / 4, Math.atan(1 / Math.sqrt(2))];

// Keep the sketch in setup coordinates and pointer / handle distances in CSS
// pixels. Only this transparent layer changes while the cursor moves.
function cadSketchLayer(canvas, spec) {
  const overlay = el("canvas", undefined, "cad-sketch-overlay");
  overlay.setAttribute("aria-hidden", "true");
  overlay.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none";
  canvas.after(overlay);
  const ctx = overlay.getContext("2d");
  const setup = spec.setup, read = value => typeof value === "function" ? value() : value;
  const plane = () => read(spec.z) ?? 0;
  const local = p => setup.model_axes.map(axis =>
    axis.reduce((v, a, i) => v + a * (p[i] - setup.model_origin_mm[i]), 0));
  let view, sx, sy, repaint = 0, circles;
  function project([x, y, z = plane()]) {
    const p = view.project(setupToModel(setup, [x, y, z]));
    return [p[0] / sx, p[1] / sy];
  }
  function paint() {
    cancelAnimationFrame(repaint);
    repaint = 0;
    if (!view) return;
    ctx.clearRect(0, 0, overlay.width, overlay.height);
    ctx.save();
    ctx.scale(sx, sy);
    spec.paint(ctx, project);
    ctx.restore();
  }
  function update(next) {
    view = next;
    circles = null;
    const box = canvas.getBoundingClientRect();
    if (overlay.width !== canvas.width) overlay.width = canvas.width;
    if (overlay.height !== canvas.height) overlay.height = canvas.height;
    sx = overlay.width / (box.width || canvas.width);
    sy = overlay.height / (box.height || canvas.height);
    paint();
  }
  function onPlane(x, y) {
    // Two samples on the same ray also work for perspective, where depth
    // stored in the raster is not a linear distance along the view axis.
    const a = local(view.unproject(x, y, 0)), b = local(view.unproject(x, y, view.span));
    const dz = b[2] - a[2];
    if (Math.abs(dz) < view.span * 1e-6) return null;
    const t = (plane() - a[2]) / dz;
    if (view.perspective && t >= 1 + view.distance / view.span) return null;
    return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
  }
  function nearest(x, y) {
    // Restrict segment tests to the visible edge IDs near the pointer. A
    // centre can be far from its rim, so index those separately once per view.
    const {edges, edgeAt, depth, project, scale, tolerance, perspective, distance} = view;
    const {width: w, height: h} = overlay;
    const ids = new Set(), r = 10;
    for (let j = Math.max(0, Math.floor(y - r * sy)); j <= Math.min(h-1, y + r * sy); j++)
      for (let i = Math.max(0, Math.floor(x - r * sx)); i <= Math.min(w-1, x + r * sx); i++) {
        const id = edgeAt[j*w+i];
        if (id >= 0) ids.add(id);
      }
    let best = null;
    function test(kind, [u,v,z], model, edge) {
      const d = ((u-x)/sx)**2 + ((v-y)/sy)**2;
      if (d > (kind === "edge" ? 36 : 81) || u < 0 || v < 0 || u >= w || v >= h) return;
      if (best && (d > best.d || (d === best.d && z <= best.z))) return;
      const factor = perspective ? 1 + z / distance : 1;
      if (depth[Math.floor(v)*w+Math.floor(u)] - z > (tolerance*2*factor + 2/scale)*factor) return;
      const point=model ?? view.unproject(u,v,z);
      best = {d, z, snap: kind, snapScreen: [u / sx, v / sy],
        xy: local(point).slice(0, 2),link:{kind,edge,point:[...point]}};
    }
    const cellX = u => Math.floor(u / (r*sx)), cellY = v => Math.floor(v / (r*sy));
    if (!circles) {
      circles = new Map();
      for (const e of edges) if (e.circle) {
        const center = e.circle.center_mm, p = project(center);
        const key = cellX(p[0]) + "," + cellY(p[1]);
        if (!circles.has(key)) circles.set(key, []);
        circles.get(key).push({center,p,id:e.id});
      }
    }
    for (let i = cellX(x)-1; i <= cellX(x)+1; i++)
      for (let j = cellY(y)-1; j <= cellY(y)+1; j++)
        for (const c of circles.get(i + "," + j) ?? []) test("center", c.p, c.center, c.id);
    for (const id of ids) {
      const edge = edges[id], pts = edge.points_mm;
      if (edge.curve === "STL") {
        for (const p of pts) test("vertex", project(p), p,edge.id);
      } else if (!edge.circle || Math.hypot(...pts[0].map((a,k) => a - pts.at(-1)[k])) > 1e-8) {
        for (const p of [pts[0], pts.at(-1)]) test("vertex", project(p), p,edge.id);
      }
    }
    if (best) return best;
    for (const id of ids) {
      const {points_mm: points, circle} = edges[id];
      let a = project(points[0]);
      for (let j = 1; j < points.length; j++) {
        const b = project(points[j]), dx = (b[0]-a[0])/sx, dy = (b[1]-a[1])/sy;
        const t = Math.min(1, Math.max(0, ((x-a[0])*dx/sx + (y-a[1])*dy/sy) / (dx*dx + dy*dy || 1)));
        // Interpolate projected depth and invert it with the same camera as
        // the raster. A world-space lerp would shift the snap in perspective.
        const p = [a[0]+t*dx*sx, a[1]+t*dy*sy, a[2]+t*(b[2]-a[2])];
        if (circle?.radius_mm) {
          // Keep the snapped point on the actual rim, not on a chord.
          const c = circle.center_mm, delta = view.unproject(...p).map((v,k) => v-c[k]);
          const k = circle.radius_mm / Math.hypot(...delta);
          if (Number.isFinite(k)) {
            const q = c.map((v,i) => v+k*delta[i]);
            test("edge", project(q), q,edges[id].id);
          }
        } else test("edge", p,null,edges[id].id);
        a = b;
      }
    }
    return best;
  }
  function dispatch(type, event) {
    let hit;
    if (event) {
      const box = canvas.getBoundingClientRect();
      const screen = [event.clientX - box.left, event.clientY - box.top];
      const x = screen[0]*sx, y = screen[1]*sy, rawXY = onPlane(x, y);
      const target = rawXY && !event.altKey && (read(spec.snap) ?? true) ? nearest(x, y) : null;
      hit = {event, project, screen, rawXY, xy: target?.xy ?? rawXY,
        snap: target?.snap ?? null, snapScreen: target?.snapScreen ?? null, link:target?.link};
    }
    if (!repaint) repaint = requestAnimationFrame(paint);
    spec[type]?.(hit);
  }
  function remove() {
    cancelAnimationFrame(repaint);
    overlay.remove();
  }
  return {setup, update, project, paint, dispatch, remove};
}

// A directional depth map sheared along the work Z axis. All coordinates
// are relative to the model centre, so distant origins do not lose precision.
// Keep the shadow image independent of face/edge IDs and measurement depth.
function cadShadowMap(frame,center,span) {
  const size=640, half=size/2, unit=(size-4)/(span*1.25);
  const [u,v,z]=frame.axes;
  const U=u.map((n,i)=>(n+.58*z[i])*unit), V=v.map((n,i)=>(n+.25*z[i])*unit);
  const heights=new Float32Array(size*size);
  const dot=(axis,x,y,z)=>axis[0]*x+axis[1]*y+axis[2]*z;
  function project(p,out) {
    const a=p[0]-center[0],b=p[1]-center[1],c=p[2]-center[2];
    out[0]=half+dot(U,a,b,c);
    out[1]=half+dot(V,a,b,c);
    out[2]=dot(z,a,b,c);
  }
  // Bilinearly filter the four depth comparisons, not the heights of
  // unrelated surfaces. The bias is in model units per light texel.
  function shadow(x,y,d) {
    x+=half-.5;y+=half-.5;
    if(x<0||y<0||x>=size-1||y>=size-1)return 0;
    const i=Math.floor(x), j=Math.floor(y), k=j*size+i;
    const a=x-i,b=y-j;
    d+=.25/unit;
    return (1-b)*((heights[k]>d?1-a:0)+(heights[k+1]>d?a:0))+
      b*((heights[k+size]>d?1-a:0)+(heights[k+size+1]>d?a:0));
  }
  function shade(w,h,rgba,depth,basis,scale,perspective,distance,table) {
    // Transform camera coordinates directly to light-space coordinates.
    const transform=axis=>[0,1,2].map(i=>dot(axis,basis[0][i],basis[1][i],basis[2][i])/(i===2?1:scale));
    const A=transform(U), B=transform(V), D=transform(z);
    const inv=perspective?1/distance:0;
    const below=Math.min(this.floor,table-dot(z,center[0]-frame.origin[0],center[1]-frame.origin[1],center[2]-frame.origin[2]));
    const denom=D[2]-below*inv;
    const r=Math.max(3,Math.min(24,Math.round(span*scale*.018)));
    // Screen-space ambient occlusion. Estimate the receiver tangent with
    // the shallower one-sided slope, so an inclined plane stays uniform.
    const dirs=[];
    for(const radius of [Math.ceil(r/3),r]){
      const diag=Math.round(radius*.707);
      for(const [dx,dy] of [[radius,0],[0,radius],[diag,diag],[diag,-diag]])
        dirs.push([dy*w+dx,dx,dy,radius]);
    }
    const slope=(a,b)=>Math.abs(a)<Math.abs(b)?a:b;
    function ambient(k,d) {
      const gx=slope(depth[k+1]-d,d-depth[k-1]), gy=slope(depth[k+w]-d,d-depth[k-w]);
      if(!Number.isFinite(gx)||!Number.isFinite(gy))return 0;
      let occ=0;
      for(let j=0;j<dirs.length;j++){
        const s=dirs[j], drift=gx*s[1]+gy*s[2], delta=s[0];
        const up=(depth[k+delta]-d-drift)*scale-.35;
        const down=(depth[k-delta]-d+drift)*scale-.35;
        if(up>0)occ+=Math.min(1,up/s[3],5*r/up);
        if(down>0)occ+=Math.min(1,down/s[3],5*r/down);
      }
      return Math.min(.3,occ*.048);
    }
    for(let y=0,k=0;y<h;y++){
      const b=y+.5-h/2;
      for(let x=0;x<w;x++,k++){
        const model=depth[k]!==-Infinity;
        if(!model&&!(denom>.02))continue; // background or underside
        const a=x+.5-w/2, dz=a*D[0]+b*D[1];
        const d=model?depth[k]:(below-dz)/denom;
        const f=1/(1+d*inv);
        const blocked=shadow((a*A[0]+b*A[1]+d*A[2])*f,(a*B[0]+b*B[1]+d*B[2])*f,(dz+d*D[2])*f);
        const ao=model&&x>=r&&y>=r&&x<w-r&&y<h-r?ambient(k,d):0;
        if(!blocked&&!ao)continue;
        const light=model?(1-.24*blocked)*(1-ao):1-.42*blocked;
        const p=4*k;
        rgba[p]*=light;rgba[p+1]*=light;rgba[p+2]*=light;
      }
    }
  }
  return {size,heights,project,shade};
}

function cadPicker(host, cad, mode, initial, onChange, camera, overlays=[], snap=null, setupFrame=null) {
  if(cad.chuck)camera??={preset:"lathe",yaw:1.96,alt:.34,roll:Math.PI/2};
  const format =
    cad.kind === "iges_topology"
      ? "IGES"
      : cad.kind === "exact_stock"
        ? "實體模擬"
        : "STEP";
  const inspect = mode === "view";
  const objectPick=mode==="objects";
  let drawFaces=cad.faces.concat(overlays);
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
    { ...(cad.chuck?{lathe:"車床"}:{}), iso: "等角", top: "俯視", bottom: "仰視", front: "前視", back:"後視", left:"左視", right: "右視" },
    camera?.preset ?? "iso",
  );
  const projectionLabel = el("label", "投影"), projection = el("select");
  choices(projection, {orthographic: "等角（平行投影）", perspective: "透視"}, cadProjectionMode);
  projectionLabel.append(projection);
  const canvas = el("canvas", undefined, "axis-canvas");
  // Supersample the Boolean stock raster, keeping selection and depth in
  // backing pixels and the dimension overlay in logical pixels.
  let rasterScale = cad.kind === "exact_stock" && !inspect ? 2 : 1;
  // In the workspace viewport the bitmap follows the viewport size; elsewhere it keeps 800 wide.
  const fills = !!host.closest(".cad-stage");
  canvas.width = 800 * rasterScale;
  canvas.height = (fills ? 510 : 340) * rasterScale;
  canvas.style.cssText = fills ? "touch-action:none;cursor:crosshair;display:block" :
    "aspect-ratio:800/"+canvas.height+";touch-action:none;cursor:crosshair;display:block";
  host.classList.add("cad-pick");
  canvas.setAttribute("aria-label", format + " 面與邊預覽");
  list.multiple = multi;
  list.size = 4;
  list.classList.add("cad-records");
  list.setAttribute(
    "aria-label",
    objectPick ? "場景零件選取" : faces ? format + " 原生面" : format + " 原生邊",
  );
  let selected = new Set(initial);
  let hiddenFaces=new Set(), hiddenEdges=new Set(), selectionMenu;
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
  const frameToggle = el("input"), frameLabel = el("label", "座標與尺寸");
  frameToggle.type = "checkbox"; frameToggle.checked = cadShowFrame; frameLabel.className = "cad-frame-toggle";
  frameLabel.prepend(frameToggle);
  frameToggle.onchange = () => { cadShowFrame = frameToggle.checked; draw(); };
  toolbar.append(projectionLabel, directionLabel, frameLabel, read);
  const viewport=el("div",undefined,"cad-viewport");viewport.append(canvas);
  host.append(toolbar, viewport, hint, list);
  const marker=el("span",undefined,"cad-snap-marker");
  const snapBins=new Map();
  let snapRadius=0;
  if(snap){
    marker.hidden=true;viewport.append(marker);list.disabled=true;
  }
  // Measurement: two picks from the view or the lists report sizes, distance and angle.
  const measurable = !objectPick && !snap;
  const measureToggle = el("input"), measureLabel = el("label", "量測");
  measureToggle.type = "checkbox"; measureLabel.className = "cad-frame-toggle"; measureLabel.prepend(measureToggle);
  const measurePanel = el("div", undefined, "cad-measure"), measureOut = el("dl");
  measurePanel.hidden = true; measureOut.setAttribute("aria-label", "量測結果");
  const measurePicks = [null, null];
  let measureNext = 0;
  const measureKey = pick => pick ? pick.kind + ":" + pick.id : "";
  const measureSelects = ["A", "B"].map((tag, i) => {
    const label = el("label", "量測對象 " + tag), s = el("select"), none = el("option", "—");
    none.value = ""; s.append(none);
    for (const [kind, rows] of [["face", cad.faces], ["edge", cad.edges]])
      for (const r of rows) {
        const o = uiVerbatim(el("option", r.id + " · " + (r.surface || r.curve || "").replace("Part::Geom", "")));
        o.value = kind + ":" + r.id; s.append(o);
      }
    s.onchange = () => {
      const at = s.value.indexOf(":");
      measurePicks[i] = s.value ? {kind: s.value.slice(0, at), id: s.value.slice(at + 1)} : null;
      measureNext = i ? 0 : 1;
      showMeasure();
    };
    label.append(s); measurePanel.append(label);
    return s;
  });
  const measureClear = el("button", "清除量測"); measureClear.type = "button";
  measureClear.onclick = () => { measurePicks.fill(null); measureNext = 0; showMeasure(); };
  measurePanel.append(measureClear, measureOut);
  function showMeasure() {
    measureSelects.forEach((s, i) => { s.value = measureKey(measurePicks[i]); });
    const picks = measurePicks.filter(Boolean);
    measureOut.replaceChildren();
    if (!picks.length) measureOut.append(el("dd", "點選模型上的面或邊，或從清單選擇；選兩個對象可量距離與夾角。"));
    for (const [k, v] of picks.length ? measureRows(cad, picks, {toLocal, toLocalVector}) : []) {
      const tag = /^[AB] · /.test(k) ? k.slice(0, 4) : "", dt = el("dt", tag), dd = el("dd", v);
      dt.append(document.createTextNode(k.slice(tag.length)));
      if (["面", "邊"].includes(k.slice(tag.length))) uiVerbatim(dd);
      measureOut.append(dt, dd);
    }
    draw();
  }
  if (measurable) {
    toolbar.insertBefore(measureLabel, read);
    host.insertBefore(measurePanel, hint);
    measureToggle.onchange = () => {
      measurePanel.hidden = !measureToggle.checked;
      canvas.style.cursor = measureToggle.checked ? "crosshair" : inspect ? "grab" : "crosshair";
      showMeasure();
    };
  }
  if(objectPick){hint.textContent="點選零件可編輯用途和位置。橙色為治具，藍色為參考零件。";canvas.setAttribute("aria-label","場景零件預覽");}
  if (inspect) {
    list.hidden=read.hidden=true;hint.textContent="拖曳旋轉，滾輪縮放。";
    canvas.style.cursor="grab";
  }
  const ctx = canvas.getContext("2d");
  const adjustable=fills && !objectPick && !snap && !host.closest("dialog") &&
    (cad.kind==="step_topology" || cad.kind==="iges_topology" || cad.chuck);
  let display=cad,interaction=false,queued=0,settleTimer=0,lastRaster="";
  const detail=adjustable?cadDetailBar(cad,viewport,()=>finishInteraction(true)):null;
  if(detail)host.insertBefore(detail.bar,viewport);
  function displayMesh(){
    if(!detail)return cad;
    return interaction?detail.motionMesh():detail.state.model;
  }
  function switchMesh(){
    const next=displayMesh();
    if(next===display)return;
    display=next;
    drawFaces=display.faces.concat(overlays);
    lastRaster="";
  }
  switchMesh();
  let w = canvas.width,
    h = canvas.height;
  const lo = [Infinity, Infinity, Infinity],
    hi = lo.map(() => -Infinity);
  function includePoint(p) {
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k], p[k]);
      hi[k] = Math.max(hi[k], p[k]);
    }
  }
  if(detail){
    const bounds=cadDisplayData(display);
    if(bounds.count){includePoint(bounds.lo);includePoint(bounds.hi);}
  }
  for (const f of detail?overlays:drawFaces)
    for (const tri of f.triangles_mm)
      for (const p of tri) includePoint(p);
  // Scene toolpaths can extend beyond both the workpiece and the fixtures.
  for (const edge of cad.edges)
    for (const p of edge.points_mm) includePoint(p);
  if (!Number.isFinite(lo[0])) includePoint([0, 0, 0]);
  const center = lo.map((n, k) => (n + hi[k]) / 2),
    span = Math.max(0.001, Math.hypot(...hi.map((n, k) => n - lo[k])));
  // Keep one set of ID/depth buffers for the current view. A smaller
  // interaction raster uses the same storage without reallocating it.
  let depth,faceAt,edgeAt,edgeDepth,image,rgb;
  const neighbors=detail?cadDisplayData(cad).neighbors:new Map();
  if(!detail)for(const [i,f] of cad.faces.entries())for(const id of f.edges??[]){
    if(!neighbors.has(id))neighbors.set(id,new Set());
    neighbors.get(id).add(i);
  }
  function allocate(){
    if(!depth || depth.length<w*h || (!interaction && depth.length>2*w*h)){
      depth=new Float64Array(w*h);edgeDepth=new Float64Array(w*h);
      faceAt=new Int32Array(w*h);edgeAt=new Int32Array(w*h);
    }
    image=ctx.createImageData(w,h);
    rgb=new Uint32Array(image.data.buffer);
    lastRaster="";
  }
  function fitCanvas() {
    if (!fills || !canvas.isConnected) return false;
    const box = viewport.getBoundingClientRect();
    if (box.width < 120 || box.height < 120) return false;
    const k=detail?(interaction?Math.min(.8,detail.scale(),Math.sqrt(360000/(box.width*box.height))):detail.scale()):
      Math.max(rasterScale, Math.min(window.devicePixelRatio || 1, 1.5));
    const [nw,nh]=detail?cadDisplaySize(box.width,box.height,k):
      [Math.min(1800,Math.round(box.width*k)),Math.min(1200,Math.round(box.height*k))];
    if(detail)rasterScale=nh/box.height;
    if(nw===w && nh===h && (interaction || !depth || depth.length<=2*nw*nh))return false;
    canvas.width=w=nw;canvas.height=h=nh;
    allocate();
    return true;
  }
  if(!fitCanvas())allocate();
  detail?.refresh();
  if (fills) {
    const observer = new ResizeObserver(() => {
      if (!canvas.isConnected) { observer.disconnect(); return; }
      if (fitCanvas()) draw();
      detail?.refresh();
    });
    observer.observe(viewport);
  }
  function moving(){
    if(!detail){draw();return;}
    interaction=true;
    if(!queued)queued=requestAnimationFrame(()=>{
      queued=0;
      if(!canvas.isConnected)return;
      switchMesh();
      fitCanvas();
      draw();
    });
    clearTimeout(settleTimer);
    settleTimer=setTimeout(()=>finishInteraction(),140);
  }
  function finishInteraction(force=false){
    if(!interaction&&!force)return;
    interaction=false;
    clearTimeout(settleTimer);
    cancelAnimationFrame(queued);queued=0;
    if(!canvas.isConnected)return;
    switchMesh();
    fitCanvas();
    draw();
  }
  let yaw = camera?.yaw ?? cadIsometricAngles[0],
    alt = camera?.alt ?? cadIsometricAngles[1],
    roll = camera?.roll ?? 0,
    zoom = camera?.zoom ?? 1,
    drag,
    sketch,
    paths = [], guides = [],
    planes = [];
  const updateAxes = mountCoordinateAxes(viewport);
  const cursorRead = el("output", undefined, "cad-cursor");
  cursorRead.setAttribute("aria-label", "游標座標");
  viewport.append(cursorRead);
  // Work frame: rows of `axes` are the frame axes in model coordinates.
  const frame = setupFrame || (typeof cadWorkFrame === "function" && cadWorkFrame(cad)) || {label: uiText("模型原點"), origin: [0, 0, 0], axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]]};
  const toLocal = p => frame.axes.map(a => a[0] * (p[0] - frame.origin[0]) + a[1] * (p[1] - frame.origin[1]) + a[2] * (p[2] - frame.origin[2]));
  const toLocalVector = v => frame.axes.map(a => a[0] * v[0] + a[1] * v[1] + a[2] * v[2]);
  const toModel = q => [0, 1, 2].map(i => frame.origin[i] + frame.axes[0][i] * q[0] + frame.axes[1][i] * q[1] + frame.axes[2][i] * q[2]);
  const localLo = [Infinity, Infinity, Infinity], localHi = [-Infinity, -Infinity, -Infinity];
  for (const f of (cad.frameFaces ?? (cad.faces.length ? cad.faces : drawFaces))) for (const tri of f.triangles_mm) for (const p of tri) {
    const q = toLocal(p);
    for (let k = 0; k < 3; k++) { localLo[k] = Math.min(localLo[k], q[k]); localHi[k] = Math.max(localHi[k], q[k]); }
  }
  const niceStep = x => { const e = 10 ** Math.floor(Math.log10(x)), m = x / e; return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * e; };
  let unproject = null;
  const updateCube=mountViewCube(viewport,([x,y,z])=>{
    yaw=x||y?Math.atan2(y,x):-Math.PI/2;
    alt=Math.atan2(z,Math.hypot(x,y));roll=0;
    const aligned=[x,y,z].filter(Boolean).length===1;
    preset.value=aligned?(z?(z>0?"top":"bottom"):x?(x>0?"right":"left"):(y>0?"back":"front")):"";
    draw();
  },step=>{roll=(roll+step*Math.PI/2)%(2*Math.PI);preset.value="";draw();});
  let drawFrameStep = 0;
  const fmt = v => (Math.abs(v) < 5e-4 ? 0 : v).toFixed(Math.abs(v) >= 100 ? 1 : 2);
  function drawFrameOverlay(w, h) {
    const scale = (zoom * (h - 32)) / span, perspective = projection.value === "perspective";
    const distance = span / (2 * Math.tan(Math.PI / 9)), projectVector = cameraProjection(yaw, alt, roll);
    const P = p => { const [u, v, d] = projectVector([p[0] - center[0], p[1] - center[1], p[2] - center[2]]), k = perspective ? distance / (distance - d) : 1; return [w / 2 + u * scale * k, h / 2 + v * scale * k]; };
    const L = q => P(toModel(q));
    const text = (str, [x, y], fill, align = "left") => {
      ctx.font = "bold 12px system-ui,sans-serif"; ctx.textAlign = align; ctx.textBaseline = "middle";
      ctx.lineWidth = 3; ctx.strokeStyle = "rgba(20,30,31,.85)"; ctx.strokeText(str, x, y);
      ctx.fillStyle = fill; ctx.fillText(str, x, y);
    };
    const line = (a, b, stroke, width = 1, dash = []) => { ctx.beginPath(); ctx.setLineDash(dash); ctx.strokeStyle = stroke; ctx.lineWidth = width; ctx.moveTo(...a); ctx.lineTo(...b); ctx.stroke(); ctx.setLineDash([]); };
    if (!Number.isFinite(localLo[0])) return;
    const lo = localLo, hi = localHi, size = hi.map((v, k) => v - lo[k]);
    // Work frame axes at their true position.
    const axisLength = Math.max(...size, 1) * 0.35, o = L([0, 0, 0]);
    for (const [k, name, stroke] of [[0, "X", "#ff7b6b"], [1, "Y", "#8fe07a"], [2, "Z", "#6fb4ff"]]) {
      const tip = [0, 0, 0]; tip[k] = axisLength;
      const t = L(tip);
      line(o, t, stroke, 2.4);
      const ang = Math.atan2(t[1] - o[1], t[0] - o[0]);
      ctx.beginPath(); ctx.fillStyle = stroke; ctx.moveTo(...t);
      ctx.lineTo(t[0] - 9 * Math.cos(ang - 0.4), t[1] - 9 * Math.sin(ang - 0.4)); ctx.lineTo(t[0] - 9 * Math.cos(ang + 0.4), t[1] - 9 * Math.sin(ang + 0.4)); ctx.fill();
      text(name, [t[0] + 10 * Math.cos(ang), t[1] + 10 * Math.sin(ang)], stroke, "center");
    }
    ctx.beginPath(); ctx.arc(...o, 4, 0, 2 * Math.PI); ctx.fillStyle = "#ffd75e"; ctx.fill();
    text(frame.label, [o[0] - 8, o[1] - 12], "#ffd75e", "right");
    // Workpiece envelope in work coordinates with its size and offset from the origin.
    const c = (i, j, k) => [[lo[0], hi[0]][i], [lo[1], hi[1]][j], [lo[2], hi[2]][k]];
    for (const [a, b] of [[[0,0,0],[1,0,0]],[[0,1,0],[1,1,0]],[[0,0,1],[1,0,1]],[[0,1,1],[1,1,1]],[[0,0,0],[0,1,0]],[[1,0,0],[1,1,0]],[[0,0,1],[0,1,1]],[[1,0,1],[1,1,1]],[[0,0,0],[0,0,1]],[[1,0,0],[1,0,1]],[[0,1,0],[0,1,1]],[[1,1,0],[1,1,1]]])
      line(L(c(...a)), L(c(...b)), "rgba(255,215,94,.55)", 1, [4, 4]);
    const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    text("X " + fmt(size[0]), mid(L(c(0, 0, 0)), L(c(1, 0, 0))), "#ff9d90", "center");
    text("Y " + fmt(size[1]), mid(L(c(1, 0, 0)), L(c(1, 1, 0))), "#b3ec9f", "center");
    text("Z " + fmt(size[2]), mid(L(c(1, 0, 0)), L(c(1, 0, 1))), "#9dcbff", "center");
    // Distance from the origin to the nearest envelope corner.
    const near = [0, 1, 2].map(k => Math.min(Math.max(0, lo[k]), hi[k]));
    if (Math.hypot(...near) > 1e-6) {
      line(o, L(near), "#ffd75e", 1.2, [2, 3]);
      text("Δ " + near.map(fmt).join(", ") + " · " + fmt(Math.hypot(...near)) + " mm", [Math.max(o[0], L(near)[0]) + 10, Math.max(o[1], L(near)[1]) + 14], "#ffd75e", "left");
    }
    ctx.textAlign = "left";
    text(uiText("工件範圍") + " X " + fmt(lo[0]) + "~" + fmt(hi[0]) + "  Y " + fmt(lo[1]) + "~" + fmt(hi[1]) + "  Z " + fmt(lo[2]) + "~" + fmt(hi[2]) + (drawFrameStep ? "  · " + uiText("格線") + " " + fmt(drawFrameStep) + " mm" : ""), [10, 14], "#e7efe9");
  }
  uiRedraw.set(canvas, () => draw());
  let lightMap=null;
  function draw() {
    const color = (r, g, b) => (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
    const projectVector=cameraProjection(yaw,alt,roll);
    updateCube(projectVector);
    updateAxes(projectVector);
    const scale = (zoom * (h - 32 * rasterScale)) / span;
    const perspective = projection.value === "perspective";
    // A 40° vertical field of view at unit zoom. All geometry lies inside
    // a sphere of radius span/2, comfortably in front of this camera.
    const distance = span / (2 * Math.tan(Math.PI / 9));
    const basis = [[1, 0, 0], [0, 1, 0], [0, 0, 1]].map(projectVector);
    const [X,Y,Z]=basis;
    function projectInto(pt,out){
      const x=pt[0]-center[0],y=pt[1]-center[1],z=pt[2]-center[2];
      const d=x*X[2]+y*Y[2]+z*Z[2],factor=perspective?distance/(distance-d):1;
      out[0]=w/2+(x*X[0]+y*Y[0]+z*Z[0])*scale*factor;
      out[1]=h/2+(x*X[1]+y*Y[1]+z*Z[1])*scale*factor;
      out[2]=d*factor;
      return out;
    }
    const project=pt=>projectInto(pt,[]);
    // Path/plane and measurement changes can reuse the opaque model image.
    const rasterKey=[yaw,alt,roll,scale,perspective,cadShowFrame,interaction].join("/");
    if(lastRaster!==rasterKey){
      rgb.fill(color(30,43,44));
      depth.fill(-Infinity,0,w*h);
      faceAt.fill(-1,0,w*h);
      edgeAt.fill(-1,0,w*h);
      rasterFaces(w,h,depth,projectInto,false);
      // Overlay-only scenes include the software digital twin, where alert
      // colours must stay intact and solids may move on every playback tick.
      if(!interaction&&cad.faces.length){
        // Reuse the map across orbit, zoom, selection, and overlay redraws.
        // A new display mesh, hidden face set or playback scene invalidates it.
        lightMap??=cadShadowMap(frame,center,span);
        if(lightMap.faces!==drawFaces||lightMap.hidden!==hiddenFaces){
          lightMap.heights.fill(-Infinity);
          lightMap.floor=Infinity;
          rasterFaces(lightMap.size,lightMap.size,lightMap.heights,lightMap.project,true);
          lightMap.faces=drawFaces;
          lightMap.hidden=hiddenFaces;
        }
        lightMap.shade(w,h,image.data,depth,basis,scale,perspective,distance,
          cadShowFrame&&Number.isFinite(localLo[2])?Math.min(0,localLo[2]):NaN);
      }
      rasterEdges();
      lastRaster=rasterKey;
    }
    function rasterFaces(w,h,depth,projectInto,shadowPass){
      const a=[0,0,0],b=[0,0,0],c=[0,0,0];
      for (const [i, f] of drawFaces.entries()){
        if(i<cad.faces.length && hiddenFaces.has(f.id))continue;
        const tone=i<cad.faces.length && faces && selected.has(f.id)
          ? (objectPick ? f.rgb.map(n=>Math.min(255,n+42)) : [130,223,156])
          : f.rgb || [140,166,161];
        for (const tri of f.triangles_mm) {
          projectInto(tri[0],a);projectInto(tri[1],b);projectInto(tri[2],c);
          if(shadowPass)lightMap.floor=Math.min(lightMap.floor,a[2],b[2],c[2]);
          const bx = b[0] - a[0],
            by = b[1] - a[1],
            cx = c[0] - a[0],
            cy2 = c[1] - a[1],
            det = bx * cy2 - by * cx;
          if (Math.abs(det) < 1e-8) continue;
          const dzdx = ((b[2] - a[2]) * cy2 - (c[2] - a[2]) * by) / det,
            dzdy = (bx * (c[2] - a[2]) - cx * (b[2] - a[2])) / det;
          // A filtered lookup samples neighbours up to one texel away. Bias
          // only the light raster by that slope to avoid stripes on steep walls.
          const bias=shadowPass?Math.abs(dzdx)+Math.abs(dzdy):0;
          const light = 0.52 + 0.48 / Math.sqrt(1+(dzdx*dzdx+dzdy*dzdy)*scale*scale);
          const fill=color(Math.round(tone[0]*light),Math.round(tone[1]*light),Math.round(tone[2]*light));
          // Clip each scanline to the triangle. Long, thin surface facets
          // otherwise visit a mostly empty bounding rectangle at high zoom.
          let top=a,mid=b,bottom=c,tmp;
          if(top[1]>mid[1]){tmp=mid;mid=top;top=tmp;}
          if(mid[1]>bottom[1]){tmp=bottom;bottom=mid;mid=tmp;}
          if(top[1]>mid[1]){tmp=mid;mid=top;top=tmp;}
          const first=Math.max(0,Math.ceil(top[1]-.5)),last=Math.min(h-1,Math.floor(bottom[1]-.5));
          if(first>last)continue;
          const long=(bottom[0]-top[0])/(bottom[1]-top[1]);
          const upper=mid[1]===top[1]?0:(mid[0]-top[0])/(mid[1]-top[1]);
          const lower=mid[1]===bottom[1]?0:(bottom[0]-mid[0])/(bottom[1]-mid[1]);
          for(let y=first;y<=last;y++){
            const cy=y+.5;
            const left=top[0]+(cy-top[1])*long;
            const right=cy<mid[1]||mid[1]===bottom[1]
              ?top[0]+(cy-top[1])*upper:mid[0]+(cy-mid[1])*lower;
            const start=Math.max(0,Math.ceil(Math.min(left,right)-.50000001));
            const end=Math.min(w-1,Math.floor(Math.max(left,right)-.49999999));
            const z0=a[2]+(cy-a[1])*dzdy-bias;
            for(let x=start;x<=end;x++){
              const z=z0+(x+.5-a[0])*dzdx,k=y*w+x;
              if (z >= depth[k]) {
                depth[k] = z;
                if(shadowPass)continue;
                faceAt[k] = i;
                rgb[k] = fill;
              }
            }
          }
        }
      }
    }
    function rasterEdges(){
      edgeDepth.fill(-Infinity,0,w*h);
      for (const [i, e] of display.edges.entries()) {
        if(hiddenEdges.has(e.id))continue;
        const eligible = !!sketch || mode !== "hole_edges" || !!e.circle;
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
              gap > display.deflection_mm * 2 + pixel &&
              !(neighbors.get(e.id)?.has(faceAt[k]) && gap < 3 * pixel)
            )
              continue;
            if (z < edgeDepth[k]) continue;
            edgeDepth[k] = z;
            edgeAt[k] = eligible ? i : -1;
            rgb[k] = stroke;
            const width=Math.round((active?2:1)*rasterScale);
            for(let j=1;j<width;j++){
              const shift=j%2 ? (j+1)/2 : -j/2;
              if(Math.abs(dx)>Math.abs(dy)){
                if(y+shift>=0 && y+shift<h)rgb[k+shift*w]=stroke;
              }else if(x+shift>=0 && x+shift<w)rgb[k+shift]=stroke;
            }
          }
        }
      }
      // Work-plane grid behind the model, depth-tested so faces hide it.
      function rasterLine(a, b, c) {
        const dx = b[0] - a[0], dy = b[1] - a[1], steps = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy))));
        for (let t = 0; t <= steps; t++) {
          const s = t / steps, x = Math.floor(a[0] + s * dx), y = Math.floor(a[1] + s * dy);
          if (x < 0 || y < 0 || x >= w || y >= h) continue;
          const k = y * w + x, z = a[2] + s * (b[2] - a[2]);
          if (faceAt[k] >= 0 && depth[k] > z + 1e-6 * span) continue;
          if (edgeAt[k] >= 0) continue;
          rgb[k] = c;
        }
      }
      if (cadShowFrame && Number.isFinite(localLo[0])) {
        const lo = [Math.min(0, localLo[0]), Math.min(0, localLo[1])], hi = [Math.max(0, localHi[0]), Math.max(0, localHi[1])];
        const gz = Math.min(0, localLo[2]); // table plane under the part
        const step = niceStep(Math.max(hi[0] - lo[0], hi[1] - lo[1], 1e-3) / 8);
        const g0 = lo.map(v => (Math.floor(v / step) - 1) * step), g1 = hi.map(v => (Math.ceil(v / step) + 1) * step);
        for (let x = g0[0]; x <= g1[0] + step / 2; x += step)
          rasterLine(project(toModel([x, g0[1], gz])), project(toModel([x, g1[1], gz])), Math.abs(x) < step / 2 ? color(150, 92, 86) : color(52, 68, 70));
        for (let y = g0[1]; y <= g1[1] + step / 2; y += step)
          rasterLine(project(toModel([g0[0], y, gz])), project(toModel([g1[0], y, gz])), Math.abs(y) < step / 2 ? color(92, 140, 86) : color(52, 68, 70));
        drawFrameStep = step;
      }
    }
    ctx.putImageData(image, 0, 0);
    // Inverse of the current view for the cursor readout.
    unproject = (sx, sy, z) => {
      const d = perspective ? z * distance / (distance + z) : z, f = perspective ? distance / (distance - d) : 1;
      const v = [(sx - w / 2) / (scale * f), (sy - h / 2) / (scale * f), d];
      return [0, 1, 2].map(i => center[i] + basis[i][0] * v[0] + basis[i][1] * v[1] + basis[i][2] * v[2]);
    };
    if (cadShowFrame) {
      ctx.save();
      ctx.scale(rasterScale, rasterScale);
      drawFrameOverlay(w / rasterScale, h / rasterScale);
      ctx.restore();
    }
    // Overlay widths and dash lengths stay in logical pixels.
    ctx.save();
    ctx.scale(rasterScale,rasterScale);
    function screen(p){
      const [x,y]=project(p);
      return [x/rasterScale,y/rasterScale];
    }
    for(const guide of guides){
      ctx.beginPath();
      for(const [x,y] of guide.points)ctx.lineTo(...screen(toModel([x,y,0])));
      if(guide.closed)ctx.closePath();
      ctx.setLineDash([6,4]);ctx.lineWidth=3;ctx.strokeStyle="rgba(10,30,35,.65)";ctx.stroke();
      ctx.lineWidth=1.8;ctx.strokeStyle=guide.color;ctx.stroke();ctx.setLineDash([]);
    }
    for (const path of paths) { ctx.globalAlpha = path.alpha ?? 1; drawToolpathSegments(ctx, path.points.map(screen), path.categories); ctx.globalAlpha = 1; }
    // Horizontal planes of the work frame (safe plane, Z limits) over the part footprint.
    if (planes.length && Number.isFinite(localLo[0])) {
      const pad = 0.12 * Math.max(localHi[0] - localLo[0], localHi[1] - localLo[1], 1);
      const x0 = localLo[0] - pad, x1 = localHi[0] + pad, y0 = localLo[1] - pad, y1 = localHi[1] + pad;
      for (const [index, plane] of planes.entries()) {
        const c = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([x, y]) => screen(toModel([x, y, plane.z])));
        ctx.beginPath(); ctx.moveTo(c[0][0], c[0][1]); for (const p of c.slice(1)) ctx.lineTo(p[0], p[1]); ctx.closePath();
        ctx.globalAlpha = 0.14; ctx.fillStyle = plane.color; ctx.fill(); ctx.globalAlpha = 1;
        ctx.setLineDash([6, 4]); ctx.lineWidth = 1.5; ctx.strokeStyle = plane.color; ctx.stroke(); ctx.setLineDash([]);
        ctx.font = "bold 12px system-ui,sans-serif"; ctx.textAlign = "left"; ctx.textBaseline = "middle";
        ctx.lineWidth = 3; ctx.strokeStyle = "rgba(20,30,31,.85)"; ctx.strokeText(plane.label, c[1][0] + 6, c[1][1] + 15 * index);
        ctx.fillStyle = plane.color; ctx.fillText(plane.label, c[1][0] + 6, c[1][1] + 15 * index);
      }
    }
    if (measureToggle.checked) {
      const anchors = [];
      for (const pick of measurePicks) {
        const e = pick && measureEntity(cad, pick);
        if (!e) continue;
        ctx.strokeStyle = "#ffd75e"; ctx.lineWidth = 3;
        for (const [a, b] of e.segments) { const p = screen(a), q = screen(b); ctx.beginPath(); ctx.moveTo(p[0], p[1]); ctx.lineTo(q[0], q[1]); ctx.stroke(); }
        const at = e.point ?? e.center;
        if (at) { const [x, y] = screen(at); anchors.push([x, y]); ctx.beginPath(); ctx.arc(x, y, 4, 0, 2 * Math.PI); ctx.fillStyle = "#ffd75e"; ctx.fill(); }
      }
      if (anchors.length === 2) {
        ctx.setLineDash([5, 4]); ctx.strokeStyle = "#ffd75e"; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(...anchors[0]); ctx.lineTo(...anchors[1]); ctx.stroke(); ctx.setLineDash([]);
      }
    }
    ctx.restore();
    sketch?.update({project, unproject, scale, span, distance, perspective,
      depth, edgeAt, edges: cad.edges, tolerance: Math.max(cad.deflection_mm ?? 0.05, display.deflection_mm ?? 0.05)});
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
  }
  // Camera changes need no writes to the potentially very long ID list.
  function syncSelection(){
    read.textContent =
      (objectPick ? "已選零件：" : faces ? "已選面：" : "已選邊：") +
      ([...selected].map(id=>objectPick?records.find(r=>r.id===id)?.surface:id).join("、") || "尚未選取");
    for (const o of list.options) o.selected = selected.has(o.value);
  }
  function update(ids) {
    selected = new Set(ids);
    syncSelection();
    lastRaster="";
    draw();
    onChange([...selected]);
  }
  list.onchange = () => update([...list.selectedOptions].map((o) => o.value));
  if(fills && !inspect && !objectPick && !snap && multi && cad.sha256 && records.length){
    const axis=setupFrame?.axes?.[2]??partDraft?.setups?.find(s=>s.id===cadActiveSetup)?.model_axes?.[2]??[0,0,1];
    selectionMenu=sketchSelectMenu(toolbar,cad,records,faces,()=>[...selected],update,axis,cmd=>{
      if(!selected.size && cmd!=="all")throw Error("請先選取一個基準面或邊。");
      hiddenFaces=new Set(cad.faces.filter(f=>cmd==="hide"?selected.has(f.id):cmd==="isolate"&&!selected.has(f.id)).map(f=>f.id));
      hiddenEdges=new Set();
      if(hiddenFaces.size)for(const [id,set] of neighbors)
        if([...set].every(i=>hiddenFaces.has(cad.faces[i]?.id)))hiddenEdges.add(id);
      lastRaster="";
      draw();
    });
  }
  projection.onchange = () => {
    cadProjectionMode = projection.value;
    draw();
  };
  preset.onchange = () => {
    [yaw, alt] = {
      lathe: [1.96,.34],
      iso: cadIsometricAngles,
      top: [-Math.PI / 2, Math.PI / 2],
      bottom: [-Math.PI / 2, -Math.PI / 2],
      front: [-Math.PI / 2, 0],
      right: [0, 0], left:[Math.PI,0], back:[Math.PI/2,0],
    }[preset.value];
    roll = preset.value==="lathe"?Math.PI/2:0;zoom = 1;
    draw();
  };
  canvas.onwheel = (e) => {
    e.preventDefault();
    if (drag?.sketch) return;
    sketch?.dispatch("leave");
    zoom = Math.max(
      0.35,
      Math.min(6, zoom * Math.exp(-Math.sign(e.deltaY) * 0.14)),
    );
    moving();
  };
  canvas.onpointerdown = (e) => {
    if (drag || (e.button !== 0 && !(sketch && e.button === 1))) return;
    canvas.setPointerCapture(e.pointerId);
    if (sketch && e.button === 0 && !e.shiftKey) {
      finishInteraction();
      drag = {pointerId: e.pointerId, sketch: true};
      sketch.dispatch("down", e);
      return;
    }
    sketch?.dispatch("leave");
    drag = {pointerId: e.pointerId, x: e.clientX, y: e.clientY, yaw, alt, moved: false};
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
  canvas.onpointerleave=()=>{
    marker.hidden=true;cursorRead.textContent="";
    if (!drag) sketch?.dispatch("leave");
  };
  canvas.addEventListener("pointermove", e => {
    if (!unproject || drag?.moved || sketch) return;
    const b = canvas.getBoundingClientRect(), x = Math.floor((e.clientX - b.left) * w / b.width), y = Math.floor((e.clientY - b.top) * h / b.height);
    const k = y * w + x;
    if (x < 0 || y < 0 || x >= w || y >= h || faceAt[k] < 0) { cursorRead.textContent = ""; return; }
    const q = toLocal(unproject(x + 0.5, y + 0.5, depth[k]));
    cursorRead.textContent = frame.label + "  X " + fmt(q[0]) + "  Y " + fmt(q[1]) + "  Z " + fmt(q[2]);
  });
  canvas.onpointermove = (e) => {
    if (drag && drag.pointerId !== e.pointerId) return;
    if (sketch && (!drag || drag.sketch)) {
      sketch.dispatch("move", e);
      return;
    }
    if (!drag) {if(snap)nearestSnap(e);return;}
    const dx = e.clientX - drag.x,
      dy = e.clientY - drag.y;
    if (Math.hypot(dx, dy) > 3) drag.moved = true;
    if (drag.moved) {
      yaw = drag.yaw - (dx*Math.cos(roll)+dy*Math.sin(roll)) * 0.01;
      alt = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, drag.alt + (dy*Math.cos(roll)-dx*Math.sin(roll)) * 0.01));
      preset.selectedIndex = -1;
      moving();
    }
  };
  canvas.onpointercancel = canvas.onlostpointercapture = e => {
    if (drag?.pointerId !== e.pointerId) return;
    const drawing = drag.sketch;
    drag = null;
    if (drawing) sketch.dispatch("cancel");
    finishInteraction();
  };
  // Nearest visible edge within 7 screen pixels, preferring the front one.
  function edgeNear(x, y, b) {
    const radius = Math.ceil((7 * w) / b.width);
    let best = radius * radius + 1, z = -Infinity, id;
    for (let j = Math.max(0, y - radius); j <= Math.min(h - 1, y + radius); j++)
      for (let i = Math.max(0, x - radius); i <= Math.min(w - 1, x + radius); i++) {
        const k = j * w + i, d = (x - i) ** 2 + (y - j) ** 2;
        if (edgeAt[k] >= 0 && (d < best || (d === best && depth[k] > z))) { best = d; z = depth[k]; id = cad.edges[edgeAt[k]].id; }
      }
    return id;
  }
  canvas.onpointerup = (e) => {
    if (drag?.pointerId !== e.pointerId) return;
    const click = !drag.moved, drawing = drag.sketch;
    drag = null;
    finishInteraction();
    if (sketch) {
      if (drawing) sketch.dispatch("up", e);
      return;
    }
    if (!click) return;
    const b = canvas.getBoundingClientRect(),
      x = Math.floor(((e.clientX - b.left) * w) / b.width),
      y = Math.floor(((e.clientY - b.top) * h) / b.height);
    if (measurable && measureToggle.checked) {
      if (x < 0 || x >= w || y < 0 || y >= h) return;
      const edge = edgeNear(x, y, b), k = y * w + x;
      const pick = edge ? {kind: "edge", id: edge}
        : cad.faces[faceAt[k]] ? {kind: "face", id: cad.faces[faceAt[k]].id, point: unproject(x + 0.5, y + 0.5, depth[k])} : null;
      if (!pick) return;
      measurePicks[measureNext] = pick;
      if (measureNext === 0) measurePicks[1] = null;
      measureNext = 1 - measureNext;
      showMeasure();
      return;
    }
    if (inspect) return;
    if(snap){const hit=nearestSnap(e);if(hit)snap.pick(hit.point);return;}
    if (x < 0 || x >= w || y < 0 || y >= h) return;
    if(list.disabled)return;
    const id = faces ? cad.faces[faceAt[y * w + x]]?.id : edgeNear(x, y, b);
    if (id) {
      const next = new Set(multi ? selected : []);
      if (multi && next.has(id)) next.delete(id);
      else next.add(id);
      update(next);
    }
  };
  syncSelection();
  draw();
  const readCamera = () => ({yaw, alt, roll, zoom, preset: preset.value});
  // Sketching owns the primary pointer. Shift+drag or the middle button
  // keep the camera available without committing points or selecting faces.
  readCamera.setSketch = spec => {
    if (!measurable) return;
    if (drag?.sketch) sketch.dispatch("cancel");
    drag = null;
    sketch?.remove();
    sketch = spec ? cadSketchLayer(canvas, spec) : null;
    if(selectionMenu)selectionMenu.hidden=!!sketch;
    if (sketch) {
      measureToggle.checked = false;
      measurePanel.hidden = true;
      cursorRead.textContent = "";
    }
    measureToggle.disabled = hint.hidden = !!sketch;
    list.hidden = read.hidden = !!sketch || inspect;
    canvas.style.cursor = sketch || !inspect ? "crosshair" : "grab";
    if (mode === "hole_edges") lastRaster = "";
    draw();
  };
  readCamera.redraw = () => sketch?.paint();
  readCamera.sketchProject = p => sketch?.project(p);
  readCamera.sketchTop = () => {
    if (!sketch) return;
    const [right, , [x, y, z]] = sketch.setup.model_axes;
    yaw = Math.hypot(x, y) < 1e-10 ? -Math.PI / 2 : Math.atan2(y, x);
    alt = Math.atan2(z, Math.hypot(x, y));
    const [u, v] = cameraProjection(yaw, alt, 0)(right);
    roll = -Math.atan2(v, u);
    preset.value = Math.abs(alt - Math.PI/2) < 1e-10 && Math.abs(roll) < 1e-10 ? "top" : "";
    zoom = 1;
    draw();
  };
  const legend = el("div", undefined, "path-legend");
  legend.hidden = true;
  let legendCounts = null;
  host.append(legend);
  readCamera.setPaths = (next) => {
    paths = (next || []).map(p => p.categories ? p : {...p, categories: toolpathCategories(p.points.map((xyz, i) => ({xyz, kind: p.kinds?.[i]})))});
    const counts = {};
    for (const p of paths) for (const c of p.categories) if (c) counts[c] = (counts[c] ?? 0) + 1;
    legend.hidden = !paths.length;
    if (paths.length) { legendCounts ??= toolpathLegend(legend, draw); legendCounts(counts); }
    draw();
  };
  // Digital twin playback swaps the overlay solids (stock, tool, holder) without rebuilding the view.
  readCamera.setPlanes = (next) => { planes = next || []; draw(); };
  readCamera.setGuides = next => { guides=next;draw(); };
  readCamera.setScene = (next) => { overlays=next||[];drawFaces=display.faces.concat(overlays);lastRaster="";draw(); };
  return readCamera;
}
