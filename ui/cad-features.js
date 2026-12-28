// Automatic hole and pocket recognition on native STEP/IGES topology.
// Geometry is read in the setup frame (Z0 at the stock top, +Z toward the
// spindle). Holes come from stacks of full circles whose axis is setup Z;
// pockets from horizontal faces below Z0 that are open toward +Z. Each
// finding carries the operations it proposes; nothing is changed until the
// user creates them.
const featureTol = 1e-3;

function featureFrame(setup) {
  const o = setup.model_origin_mm, axes = setup.model_axes;
  return {
    point: q => axes.map(a => a[0] * (q[0] - o[0]) + a[1] * (q[1] - o[1]) + a[2] * (q[2] - o[2])),
    vector: v => axes.map(a => a[0] * v[0] + a[1] * v[1] + a[2] * v[2]),
  };
}

// XY point location against the model's triangles, in the setup frame.
function featureCoverage(cad, frame) {
  const tris = [];
  for (const [fi, f] of cad.faces.entries())
    for (const t of f.triangles_mm) {
      const [a, b, c] = t.map(frame.point);
      const det = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
      if (Math.abs(det) < 1e-12) continue; // vertical walls cover no XY area
      tris.push({fi, a, b, c, det,
        lo: [Math.min(a[0], b[0], c[0]), Math.min(a[1], b[1], c[1])],
        hi: [Math.max(a[0], b[0], c[0]), Math.max(a[1], b[1], c[1])]});
    }
  // Heights of every face above (x, y), optionally skipping one face.
  return (x, y, skip = -1) => {
    const out = [];
    for (const t of tris) {
      if (t.fi === skip || x < t.lo[0] - 1e-9 || y < t.lo[1] - 1e-9 || x > t.hi[0] + 1e-9 || y > t.hi[1] + 1e-9) continue;
      const {a, b, c, det} = t;
      const u = ((x - a[0]) * (c[1] - a[1]) - (y - a[1]) * (c[0] - a[0])) / det;
      const v = ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0])) / det;
      if (u < -1e-9 || v < -1e-9 || u + v > 1 + 1e-9) continue;
      out.push(a[2] + u * (b[2] - a[2]) + v * (c[2] - a[2]));
    }
    return out;
  };
}

function ringArea(ring) {
  let s = 0;
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i], q = ring[(i + 1) % ring.length];
    s += p[0] * q[1] - q[0] * p[1];
  }
  return s / 2;
}

// Closed boundary loops of a triangle patch (edges used by one triangle).
function patchLoops(tris) {
  const key = p => p[0].toFixed(5) + "," + p[1].toFixed(5);
  const count = new Map(), points = new Map();
  for (const t of tris)
    for (let i = 0; i < 3; i++) {
      const a = t[i], b = t[(i + 1) % 3], ka = key(a), kb = key(b);
      if (ka === kb) continue;
      points.set(ka, a); points.set(kb, b);
      const k = ka < kb ? ka + "|" + kb : kb + "|" + ka;
      const seen = count.get(k);
      count.set(k, seen ? {n: seen.n + 1, from: seen.from, to: seen.to} : {n: 1, from: ka, to: kb});
    }
  const next = new Map();
  for (const {n, from, to} of count.values())
    if (n === 1) { if (!next.has(from)) next.set(from, []); next.get(from).push(to); }
  const loops = [], used = new Set();
  for (const start of next.keys()) {
    if (used.has(start)) continue;
    const loop = [];
    let at = start;
    while (at && !used.has(at)) {
      used.add(at);
      loop.push(points.get(at));
      at = (next.get(at) ?? []).find(k => !used.has(k)) ?? null;
    }
    if (loop.length >= 3) loops.push(loop);
  }
  return loops;
}

// Drop collinear vertices so tessellated straight walls stay single segments.
function simplifyRing(ring) {
  const out = [];
  for (let i = 0; i < ring.length; i++) {
    const p = ring[(i + ring.length - 1) % ring.length], q = ring[i], r = ring[(i + 1) % ring.length];
    const cross = (q[0] - p[0]) * (r[1] - q[1]) - (q[1] - p[1]) * (r[0] - q[0]);
    if (Math.abs(cross) > 1e-9 * Math.max(1, Math.hypot(r[0] - p[0], r[1] - p[1]) ** 2)) out.push(q);
  }
  return out.map(p => [+p[0].toFixed(6), +p[1].toFixed(6)]);
}

// A point just to the left of the first long segment of a ring.
function ringSide(ring, offset) {
  let best = 0, at = 0;
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i], q = ring[(i + 1) % ring.length], d = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (d > best) { best = d; at = i; }
  }
  const p = ring[at], q = ring[(at + 1) % ring.length];
  return [(p[0] + q[0]) / 2 - offset * (q[1] - p[1]) / best, (p[1] + q[1]) / 2 + offset * (q[0] - p[0]) / best];
}

function recognizeCadFeatures(cad, setup) {
  const frame = featureFrame(setup), heights = featureCoverage(cad, frame);
  const at = (x, y, z, skip) => heights(x, y, skip).some(h => Math.abs(h - z) <= featureTol);
  const above = (x, y, z, skip) => heights(x, y, skip).some(h => h > z + featureTol);
  // All three single-setup actions share this check. Never infer a through
  // hole from the two outermost circles when there is material between them.
  const native = !!(cad.components || cad.mesh || cad.faces.some(f=>f.surface==="Part::GeomCylinder"));
  const owners = new Map(cad.edges.map(e=>[e.id,[]])), edge = new Map(cad.edges.map(e=>[e.id,e]));
  for (const face of cad.faces) for (const id of face.edges??[]) owners.get(id)?.push(face);
  const match = (a,b)=>Math.abs(a-b)<=1e-5;
  const planar = (f,z)=>f.surface==="Part::GeomPlane" && f.triangles_mm.length &&
    f.triangles_mm.every(t=>t.every(p=>match(frame.point(p)[2],z)));
  const disk = c=>owners.get(c.id).some(f=>f.edges.length===1 && planar(f,c.z));
  const mouth = c=>owners.get(c.id).some(f=>f.edges.length>1 && planar(f,c.z));
  const wall = (a,b)=>match(a.r,b.r) && !match(a.z,b.z) && owners.get(a.id).some(f=>
    f.surface==="Part::GeomCylinder" && f.edges.includes(b.id) && f.triangles_mm.length &&
    f.edges.length<=3 && f.edges.every(id=>id===a.id || id===b.id || edge.get(id)?.curve==="Part::GeomLine"));
  // Holes: full circles about setup Z, stacked by centre.
  const circles = [];
  for (const e of cad.edges) {
    if (!e.circle) continue;
    const axis = frame.vector(e.circle.axis), pts = e.points_mm;
    const r = e.circle.radius_mm;
    const closed = Math.hypot(...pts[0].map((v, k) => v - pts[pts.length - 1][k])) <= Math.max(1e-6, 1e-3 * r);
    if (!closed || Math.hypot(axis[0],axis[1])>1e-6 || !match(Math.abs(axis[2]),1)) continue;
    const c = frame.point(e.circle.center_mm);
    circles.push({id: e.id, x: c[0], y: c[1], z: c[2], r});
  }
  const stacks = [];
  for (const c of circles) {
    const s = stacks.find(s => Math.hypot(s.x - c.x, s.y - c.y) <= featureTol);
    if (s) s.circles.push(c); else stacks.push({x: c.x, y: c.y, circles: [c]});
  }
  const holes = [], unresolved = [];
  for (const s of stacks) {
    s.circles.sort((a, b) => b.z - a.z || b.r - a.r);
    const top = s.circles[0], bottom = s.circles[s.circles.length - 1];
    if (top.z - bottom.z <= featureTol) continue;
    const d = Math.max(0.01, 0.02 * top.r);
    // An opening is empty at its centre, has material just outside, and nothing above.
    if (at(s.x, s.y, top.z) || above(s.x, s.y, top.z)) continue;
    if (![[1, 0], [0, 1], [-1, 0], [0, -1]].some(([u, v]) => at(s.x + u * (top.r + d), s.y + v * (top.r + d), top.z))) continue;
    const levels = heights(s.x,s.y);
    const skip = ()=>unresolved.push({x:s.x,y:s.y,edges:s.circles.map(c=>c.id)});
    const [a,u,v,b] = s.circles;
    if (s.circles.some(c=>!match(c.x,s.x)||!match(c.y,s.y)||(native&&owners.get(c.id).length!==2))) {
      skip(); continue;
    }
    if (s.circles.length===4 && u.z-v.z>1e-5) {
      // Distinct flat bottoms, attached to their own cylinder walls. If one
      // cap is missing do not use the opposite opening as a depth fallback.
      if (match(a.r,u.r) && match(b.r,v.r) && disk(u) && disk(v) &&
          levels.some(h=>match(h,u.z)) && levels.some(h=>match(h,v.z)) &&
          levels.every(h=>match(h,u.z)||match(h,v.z)) &&
          (!native || (mouth(a)&&mouth(b)&&wall(a,u)&&wall(b,v)))) {
        holes.push({x:+s.x.toFixed(6),y:+s.y.toFixed(6),top:a.z,bottom:u.z,through:false,
          opening:a.id,kind:"hole",dia:2*a.r,web:+(u.z-v.z).toFixed(6)});
      } else skip();
      continue;
    }
    const radii = [...new Set(s.circles.map(c => +c.r.toFixed(4)))];
    const through = !at(s.x, s.y, bottom.z);
    if (levels.some(h=>h>bottom.z+1e-5) || (through && levels.length) ||
        (radii.length===1 && s.circles.length!==2)) { skip(); continue; }
    if (native) {
      const straight = s.circles.length===2 && wall(a,u);
      const counterbore = s.circles.length===4 && a.r>b.r && match(u.z,v.z) &&
        wall(a,u) && wall(v,b) && owners.get(u.id).some(f=>f.edges.length===2 && f.edges.includes(v.id) && planar(f,u.z));
      if ((!straight && !counterbore) || !mouth(top) ||
          !(through ? mouth(bottom) : disk(bottom)&&levels.some(h=>match(h,bottom.z)))) {
        skip(); continue;
      }
    }
    const hole = {x: +s.x.toFixed(6), y: +s.y.toFixed(6), top: top.z, bottom: bottom.z, through, opening: top.id};
    const r = Math.min(...radii), R = Math.max(...radii);
    const steps = s.circles.filter(c => Math.abs(c.r - R) > 1e-4 && Math.abs(c.r - r) > 1e-4);
    if (radii.length === 1) holes.push({...hole, kind: "hole", dia: 2 * r});
    else {
      // A counterbore has its large circle at the opening and again at a flat shoulder,
      // where the small bore starts and continues down. A countersink's cone has no shoulder.
      const big = s.circles.filter(c => Math.abs(c.r - R) <= 1e-4), small = s.circles.filter(c => Math.abs(c.r - r) <= 1e-4);
      const step = Math.min(...big.map(c => c.z));
      const shoulder = step < top.z - featureTol && small.some(c => Math.abs(c.z - step) <= featureTol) &&
        small.some(c => c.z < step - featureTol);
      if (radii.length === 2 && Math.abs(top.r - R) <= 1e-4 && Math.abs(bottom.r - r) <= 1e-4 && !steps.length && shoulder)
        holes.push({...hole, kind: "counterbore", dia: 2 * r, bore: 2 * R, step});
      else holes.push({...hole, kind: "stepped", dia: 2 * r});
    }
  }
  // Pockets: horizontal faces below Z0, open toward +Z.
  const pockets = [];
  for (const [fi, f] of cad.faces.entries()) {
    if (!f.triangles_mm.length) continue;
    const tris = f.triangles_mm.map(t => t.map(frame.point));
    const z = tris[0][0][2];
    if (z > -featureTol || tris.some(t => t.some(q => Math.abs(q[2] - z) > 1e-4))) continue;
    if ((f.edges ?? []).length && f.edges.every(id => cad.edges.find(e => e.id === id)?.circle)) continue; // hole bottoms
    const samples = tris.slice(0, 24).map(t => [(t[0][0] + t[1][0] + t[2][0]) / 3, (t[0][1] + t[1][1] + t[2][1]) / 3]);
    if (samples.some(([x, y]) => above(x, y, z, fi))) continue;
    const loops = patchLoops(tris).map(simplifyRing).filter(l => l.length >= 3 && Math.abs(ringArea(l)) > 1e-6)
      .map(l => ringArea(l) < 0 ? l.reverse() : l);
    if (!loops.length) continue;
    loops.sort((a, b) => Math.abs(ringArea(b)) - Math.abs(ringArea(a)));
    const [outer, ...inner] = loops;
    // The flat bottom of a blind hole and the step of a counterbore belong to the hole.
    const round = (h, level, dia) => Math.abs(level - z) <= featureTol &&
      Math.abs(ringArea(outer) - Math.PI * dia * dia / 4) <= 0.05 * ringArea(outer) &&
      Math.hypot(...[0, 1].map(k => outer.reduce((s, q) => s + q[k], 0) / outer.length - [h.x, h.y][k])) <= 0.05 * dia;
    if (holes.some(h => round(h, h.bottom, h.dia) || (h.step !== undefined && round(h, h.step, h.bore)))) continue;
    const d = 0.02;
    // Inner loops are islands when material stands inside them; holes through the floor are not.
    // Loops are counter-clockwise here, so each loop's interior lies to its left.
    const islands = inner.filter(l => above(...ringSide(l, d), z, fi));
    // Closed when material rises just outside every outer segment.
    let closed = true;
    for (let i = 0; i < outer.length && closed; i++) {
      const p = outer[i], q = outer[(i + 1) % outer.length], len = Math.hypot(q[0] - p[0], q[1] - p[1]);
      const m = [(p[0] + q[0]) / 2 + d * (q[1] - p[1]) / len, (p[1] + q[1]) / 2 - d * (q[0] - p[0]) / len];
      closed = above(m[0], m[1], z, fi);
    }
    const xs = outer.map(p => p[0]), ys = outer.map(p => p[1]);
    pockets.push({face: f.id, depth: +(-z).toFixed(6), boundary: outer, islands, closed,
      size: [Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)]});
  }
  pockets.sort((a, b) => a.depth - b.depth);
  return {holes, pockets, unresolved};
}

function throughDepth(h, angle=118) {
  // Account for the selected point, not just the 118° proposal default.
  return +(-h.bottom+(h.through ? h.dia/2/Math.tan(angle*Math.PI/360)+0.5 : 0)).toFixed(3);
}
// Group findings into proposals: one per pocket, one per hole size and depth.
function featureProposals(found, drillAngle = 118) {
  const out = [], num = v => String(+v.toFixed(3));
  for (const p of found.pockets)
    out.push({kind: "pocket", pockets: [p], label: uiText("{kind} · {face} · {size} mm · 深 {depth} mm → 多邊形口袋", {
      kind: uiText(p.closed ? "封閉口袋" : "開放台階"), face: p.face, size: p.size.map(num).join(" × "), depth: num(p.depth),
    }) + (p.islands.length ? uiText("（{count} 個島）", {count: p.islands.length}) : "")});
  const groups = new Map();
  for (const h of found.holes) {
    const key = [h.kind, h.dia.toFixed(4), h.bottom.toFixed(4), h.through, (h.bore ?? 0).toFixed(4), (h.step ?? 0).toFixed(4), h.top.toFixed(4)].join("|");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(h);
  }
  for (const holes of groups.values()) {
    const h = holes[0], depth = -h.bottom;
    // A through hole drills past the exit by the cone length plus 0.5 mm.
    const drill = throughDepth(h,drillAngle);
    const args = {kind: uiText({hole: "孔", counterbore: "沉頭孔", stepped: "階梯孔"}[h.kind]), count: holes.length, dia: num(h.dia),
      mode: uiText(h.through ? "貫穿" : "盲孔"), depth: num(depth), bore: num(h.bore ?? 0), step: num(-(h.step ?? 0))};
    let label = h.kind === "counterbore"
      ? uiText("{kind} × {count} · Ø{dia} / Ø{bore} mm，沉頭深 {step} mm · {mode} {depth} mm → 直鑽與沉座孔", args)
      : uiText("{kind} × {count} · Ø{dia} mm · {mode} {depth} mm → 直鑽", args);
    if (h.kind === "stepped") label += uiText("（僅鑽最小孔徑）");
    if (Math.abs(h.top) > featureTol) label += uiText("（孔口低於 Z0）");
    out.push({kind: "holes", holes, drill, label});
  }
  return out;
}

// Operations for the chosen proposals, appended to `part` in setup `s`.
async function featureOperations(cad, part, s, chosen, managed, fresh, cornerSlowdown, presetOps=new Set(), options={}) {
  const post = fresh ? (preferredMachine()?.post ?? "linuxcnc") : projectPost(part);
  const created = [], virtual = new Set();
  const existing=new Set(part.operations.map(operationSignature));
  const pockets=new Set(part.operations.filter(op=>op.job.method==="poly_pocket")
    .map(op=>operationSignature({...op,corner_slowdown:undefined})));
  const reserved=options.reserved ?? (fresh?[]:partToolpathDrafts(partDraft).map(item=>item.id));
  function add(job, binding, hole) {
    job.post = post;
    const depthFor=t=>hole ? throughDepth(hole,t.point_angle_deg) : job.parameters.depth;
    const before=part.tools.length, tool=availableTool(part,job,depthFor,managed);
    if(part.tools.length>before)virtual.add(tool);
    // The engine sweeps rounded shank and holder caps (access.rs). A cap
    // reaches one radius below its centre. Include the drill point and
    // breakthrough, rounding strictly up past Z0 for new virtual tools only.
    const depth=job.parameters.depth=depthFor(tool);
    if(options.strictReach && !virtual.has(tool) && tool.flute_mm < depth)
      throw Error(uiText("T{slot} 刃長不足，需至少 {depth} mm。",{slot:tool.slot,depth}));
    if(virtual.has(tool)){
      tool.flute_mm=Math.max(tool.flute_mm,Math.floor(depth+tool.diameter_mm/2)+1);
      tool.stickout_mm=Math.max(tool.stickout_mm,tool.flute_mm+1,Math.floor(depth+tool.holder_diameter_mm/2)+1);
    }
    if (job.parameters.dia !== undefined && CAM_METHODS.methods[job.method].tool_role !== "drill") job.parameters.dia = tool.diameter_mm;
    let n = part.operations.length + 1;
    while (part.operations.some(op => op.id === "OP" + n) || reserved.includes("OP"+n)) n++;
    const op = {id: "OP" + n, setup: s.id, tool: tool.id, job};
    if (binding) bindCad(op, "hole_edges", binding, cad);
    if(applyToolPreset(part,op,tool))presetOps.add(op);
    setAutoCornerFeed(op,cornerSlowdown);
    const signature=operationSignature(op);
    if(existing.has(signature))return;
    if(job.method==="poly_pocket" && pockets.has(operationSignature({...op,corner_slowdown:undefined})))
      throw Error(uiText("此口袋已有相同路徑，請在原工序調整轉角減速。"));
    existing.add(signature);
    part.operations.push(op);
    created.push(op);
  }
  for (const pr of chosen) {
    options.signal?.throwIfAborted();
    if (pr.kind === "pocket") {
      const pocket = pr.pockets[0], job = newMethod("poly_pocket"), p = job.parameters;
      Object.assign(p, {boundary: pocket.boundary, poly_islands: pocket.islands, depth: pocket.depth, side: 0, floor: 0});
      // The largest flat end mill that the planner can fit in the outline.
      const flats = [...new Set(rankedCutters(part,["poly_pocket"],pocket.depth,
        t=>t.role==="flat" && t.flute_mm>=pocket.depth).map(t=>t.diameter_mm))];
      const sizes = managed ? flats : [...new Set([...flats, 12, 10, 8, 6, 5, 4, 3, 2, 1])].sort((a, b) => b - a);
      let fit = null;
      for (const dia of sizes) {
        Object.assign(p, {dia, step: +(dia * 0.4).toFixed(3), down: +Math.min(p.down, dia / 2, pocket.depth).toFixed(3)});
        if(dia >= Math.min(...pocket.size))continue;
        try { await nativeCall("plan", {...job, post},undefined,options.signal); fit = dia; break; }
        catch (error) { if(error.name==="AbortError")throw error; /* try a smaller cutter */ }
      }
      if (fit === null) throw Error(uiText("口袋 {face} 找不到可放入的平刀。", {face: pocket.face}));
      add(job);
      continue;
    }
    const h = pr.holes[0], atZero = Math.abs(h.top) <= featureTol;
    const drill = newMethod("drill");
    drill.parameters.depth = pr.drill;
    if (atZero && h.kind === "hole") {
      const ids = pr.holes.map(x => x.opening);
      prepareCadJob(cad, s, "drill", drill, ids, false);
      add(drill, ids, h);
    } else {
      Object.assign(drill.parameters, {holes: pr.holes.map(x => [x.x, x.y]), dia: h.dia});
      add(drill, undefined, h);
    }
    if (h.kind === "counterbore") {
      const bore = newMethod("counterbore"), p = bore.parameters;
      Object.assign(p, {pilot: h.dia, hole_dia: h.bore, depth: +(-h.step).toFixed(6)});
      if (atZero) {
        const ids = pr.holes.map(x => x.opening);
        prepareCadJob(cad, s, "counterbore", bore, ids, false);
        add(bore, ids);
      } else {
        p.holes = pr.holes.map(x => [x.x, x.y]);
        add(bore);
      }
    }
  }
  return created;
}

function cadFeaturePanel(host, cad, options) {
  const box = el("details", undefined, "cad-features"), summary = el("summary", "自動辨識孔與口袋");
  const run = el("button", "辨識孔與口袋"), list = el("div"), make = el("button", "建立勾選的工序", "primary"), status = el("p");
  run.type = make.type = "button";
  status.setAttribute("role", "status");
  make.hidden = true;
  box.append(summary, el("p", "從裝夾 +Z 方向辨識：軸向平行 Z 的圓孔（含沉頭孔）、Z0 以下朝上開放的平面口袋與台階。建立前可逐項取消。", "editor-hint"), run, list, make, status);
  host.append(box);
  const cornerBox=el("div");
  cornerBox.hidden=true;
  box.insertBefore(cornerBox,make);
  let cornerValue,cornerError;
  function showCorners() {
    cornerBox.hidden=![...list.querySelectorAll("input:checked")].some(c=>prepared.proposals[+c.value].kind==="pocket");
    if(!cornerBox.hidden && !cornerBox.childElementCount) {
      cornerFeedControls(cornerBox,undefined,(value,error)=>{
        if(policy)policy.parentElement.hidden=!!value;
        cornerValue=value??(policy?.value==="off"?null:undefined);
        cornerError=error;
        make.disabled=!!error;
      });
      const policy=autoCornerPolicy(cornerBox,prepared.part,value=>{cornerValue=value;});
      cornerBox.append(el("p","只套用到勾選的口袋與台階，鑽孔不受影響。","editor-hint"));
    }
    make.disabled=!cornerBox.hidden && !!cornerError;
  }
  list.onchange=showCorners;
  if(!options.managed)box.insertBefore(el("p","新建虛擬刀具會依加工深度估算刃長與伸出量，請核對實際刀具。","editor-hint"),run);
  let prepared = null;
  function target() {
    const fresh = options.fresh(), part = fresh ? newMillPart(cad.source.replace(/\.(step|stp|igs|iges|cad\.json)$/i, "")) : structuredClone(partDraft);
    part.cad = cad;
    const s = part.setups.find(x => x.id === (fresh ? part.setups[0].id : options.setup()));
    if (fresh || (!part.operations.length && !options.managed)) {
      const {lo, hi} = modelBounds(cad);
      s.model_origin_mm = [lo[0], lo[1], hi[2]];
    }
    return {part, s, fresh, ticket: partTicket, revision: cadRevision};
  }
  run.onclick = () => {
    prepared=null;make.hidden=cornerBox.hidden=true;list.replaceChildren();
    try {
      prepared = target();
      const found = recognizeCadFeatures(cad, prepared.s);
      prepared.proposals = featureProposals(found);
      for (const [i, pr] of prepared.proposals.entries()) {
        const row = el("label"), check = el("input");
        check.type = "checkbox"; check.checked = true; check.value = i;
        row.append(check, document.createTextNode(" " + pr.label));
        row.className = "feature-proposal";
        list.append(row);
      }
      make.hidden = !prepared.proposals.length;
      showCorners();
      status.textContent = prepared.proposals.length
        ? uiText("找到 {holes} 個孔、{pockets} 個口袋或台階。", {holes: found.holes.length, pockets: found.pockets.length})
        : uiText("沒有找到可從裝夾 +Z 加工的孔或口袋。");
      if (found.unresolved.length) status.textContent += " " + uiText("有 {count} 組圓邊無法判定孔底或連通性，已略過，請核對剖面。", {count:found.unresolved.length});
    } catch (e) { status.textContent = e.message; }
  };
  make.onclick = async () => {
    const source=prepared;
    const current=()=>source && prepared===source && source.ticket===partTicket && source.revision===cadRevision &&
      source.fresh===options.fresh() && (source.fresh || source.s.id===options.setup());
    if (!current()) {
      status.textContent = uiText("工件或模型已變更，請重新辨識。");
      return;
    }
    const chosen = [...list.querySelectorAll("input:checked")].map(c => prepared.proposals[+c.value]);
    if (!chosen.length) { status.textContent = uiText("請至少勾選一項。"); return; }
    if(!cornerBox.hidden && cornerError){status.textContent=cornerError;return;}
    const controls=[make,run,...list.querySelectorAll("input")];
    controls.forEach(c=>{c.disabled=true;});
    cornerBox.inert=true;
    status.textContent = uiText("正在建立並計算刀路…");
    try {
      // Work on a copy so a failed attempt leaves nothing behind for the next one.
      const {cad: model, ...rest} = prepared.part, part = structuredClone(rest);
      part.cad = model;
      const s = part.setups.find(x => x.id === prepared.s.id), fresh = prepared.fresh;
      const first = part.operations.length;
      const presetOps=new Set();
      const created = await featureOperations(cad, part, s, chosen, options.managed, fresh,
        cornerBox.hidden?undefined:cornerValue,presetOps);
      if(!created.length)throw Error(uiText("工件已有相同刀路，未重複加入。請調整目標或編輯既有工序。"));
      if (!make.isConnected)return;
      if (!current())throw Error(uiText("工件或模型已變更，請重新辨識。"));
      const checked=await nativeCall("inspect-summary",{project:part,include_report:true});
      if (!make.isConnected)return;
      if (!current())throw Error(uiText("工件或模型已變更，請重新辨識。"));
      const {events}=checked.inspection_summary;
      if(events.count)throw Error([inspectionCounts(events),
        events.first && inspectionLocation(events.first,checked.plan,part)].filter(Boolean).join(" · "));
      const cornerSummary=autoCornerSummary(created,checked.plan.operations);
      const selections=[...new Set(created.map(op=>{
        const report=checked.plan.operations.find(r=>r.id===op.id);
        const tool=part.tools.find(t=>t.id===report.tool);
        return autoCutterDetails(tool,op,report,presetOps.has(op));
      }))];
      const selection=uiText("依特徵尺寸、可達深度、材料與壽命選刀 · {tools}",{tools:selections.join(" / ")});
      if(fresh){
        if(!replaceWorkpiece(part,"operations",undefined,false))return;
      }else openPart(part, first);
      prepared = null;
      note([uiText("已依辨識結果建立 {count} 道工序，請核對刀具與加工參數。", {count: created.length}),
        cornerSummary,selection].filter(Boolean).join(" "));
    } catch (e) {
      if (make.isConnected) status.textContent = e.message;
    } finally {
      controls.forEach(c=>{c.disabled=false;});
      cornerBox.inert=false;
    }
  };
}
