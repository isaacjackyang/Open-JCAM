// The CAD view can replay the plan or a verified virtual rotary mill program.
let cadTwinMode = false, twinDetail = false, twinJumpOp = null;
const twinCache = new WeakMap();
const twinState = new WeakMap();
const twinShow = {machine: true, head:true, slowSpindle:false, holder: true, stock: true, path: true, cadWithStock: "ghost", cadNoStock: "solid"};
const planDurations = new Map();

// Staged progress for core calls. The cores report planning stages (operation i of n,
// trace, fixtures); without those reports the bar inside a stage is an estimate from
// the previous run of the same kind, never more than 95 %.
function progressPanel(host) {
  const box = el("div", undefined, "calc-progress"), label = el("span", undefined, "calc-label");
  const bar = el("div", undefined, "calc-bar"), fill = el("div", undefined, "calc-fill"), time = el("span", undefined, "calc-time");
  bar.append(fill);
  bar.setAttribute("role", "progressbar");
  bar.setAttribute("aria-valuemin", "0");
  bar.setAttribute("aria-valuemax", "100");
  box.append(label, bar, time);
  host.append(box);
  const started = performance.now();
  let stage = 0, stages = 1, stageStart = started, estimate = 0, timer = 0, finished = false, reported = null, baseLabel = "";
  function paint() {
    if (finished || !box.isConnected) return;
    const now = performance.now(), within = reported ?? (estimate ? Math.min(0.95, (now - stageStart) / estimate) : 0);
    const pct = Math.round(100 * (stage + within) / stages);
    fill.style.width = pct + "%";
    fill.classList.toggle("indeterminate", !estimate && reported === null);
    bar.setAttribute("aria-valuenow", String(pct));
    time.textContent = uiText("已耗時 {s} 秒", {s: ((now - started) / 1000).toFixed(1)}) + (reported !== null ? " · " + pct + "%" : estimate ? " · " + uiText("預估 {p}%", {p: pct}) : "");
    timer = requestAnimationFrame(paint);
  }
  return {
    step(text, index, total, expectMs = 0) {
      baseLabel = uiText(text) + " (" + (index + 1) + "/" + total + ")";
      label.textContent = baseLabel;
      stage = index; stages = total; stageStart = performance.now(); estimate = expectMs; reported = null;
      cancelAnimationFrame(timer); paint();
    },
    done(text) {
      finished = true; cancelAnimationFrame(timer);
      bar.setAttribute("aria-valuenow", "100");
      fill.style.width = "100%"; fill.classList.remove("indeterminate");
      label.textContent = uiText(text);
      time.textContent = uiText("已耗時 {s} 秒", {s: ((performance.now() - started) / 1000).toFixed(1)});
      box.classList.add("done");
    },
    fail() { finished = true; cancelAnimationFrame(timer); box.remove(); },
    // Stage report from a core: {stage, done, total, fraction}; fraction is the share of the
    // call done, which fills this panel stage.
    core(p) {
      const {stage: name, done, total} = p;
      const fallback = name === "operation" ? 0.05 + 0.85 * done / Math.max(1, total) : name === "trace" ? 0.92 : name === "fixtures" ? 0.96 : reported ?? 0;
      const share = typeof p.fraction === "number" ? reportedShare(reported, p) : Math.max(reported ?? 0, fallback);
      reported = Math.min(0.99, share);
      label.textContent = baseLabel + " · " + (name === "operation" ? uiText("工序 {done}/{total}", {done: Math.min(done + 1, total), total}) : stageLabel(p));
    },
  };
}
async function timedPlan(key, part, progress, index, total) {
  progress.step("計算選取幾何的刀路…", index, total, planDurations.get(key) ?? 0);
  const t = performance.now(), result = await nativeCall("plan", part, p => progress.core(p));
  planDurations.set(key, performance.now() - t);
  return result;
}

function stageTabs(stage) {
  const tabs = el("div", undefined, "stage-tabs");
  tabs.setAttribute("role", "tablist");
  tabs.setAttribute("aria-label", "CAD 視圖");
  for (const [twin, title] of [[false, "模型與選取"], [true, "數位雙生模擬"]]) {
    const b = el("button", title, "stage-tab");
    b.type = "button";
    b.setAttribute("role", "tab");
    b.setAttribute("aria-selected", String(cadTwinMode === twin));
    b.onclick = () => { if (cadTwinMode !== twin) { cadTwinMode = twin; render(); } };
    tabs.append(b);
  }
  // In the workspace the tabs lead the viewport toolbar.
  (stage.querySelector(":scope>.cad-actions") ?? stage).prepend(tabs);
}

// Solids as CAD faces: {id, rgb, triangles_mm}.
function twinBox(id, lo, hi, rgb, map = p => p) {
  const c = (i, j, k) => map([[lo[0], hi[0]][i], [lo[1], hi[1]][j], [lo[2], hi[2]][k]]);
  const quads = [[[0,0,0],[1,0,0],[1,1,0],[0,1,0]], [[0,0,1],[0,1,1],[1,1,1],[1,0,1]], [[0,0,0],[0,0,1],[1,0,1],[1,0,0]],
    [[0,1,0],[1,1,0],[1,1,1],[0,1,1]], [[0,0,0],[0,1,0],[0,1,1],[0,0,1]], [[1,0,0],[1,0,1],[1,1,1],[1,1,0]]];
  const triangles = [];
  for (const q of quads) { const v = q.map(p => c(...p)); triangles.push([v[0], v[1], v[2]], [v[0], v[2], v[3]]); }
  return {id, surface: id, rgb, triangles_mm: triangles};
}
// Revolved section along a frame axis: [[height, radius], ...] from the tool tip upwards.
function twinRevolve(id, tip, axes, profile, rgb, segments = 64, caps = true) {
  const [ex, ey, ez] = axes, triangles = [];
  const at = (hgt, r, a) => [0, 1, 2].map(i => tip[i] + ez[i] * hgt + (ex[i] * Math.cos(a) + ey[i] * Math.sin(a)) * r);
  for (let k = 0; k < segments; k++) {
    const a0 = 2 * Math.PI * k / segments, a1 = 2 * Math.PI * (k + 1) / segments;
    for (let j = 1; j < profile.length; j++) {
      const [h0, r0] = profile[j - 1], [h1, r1] = profile[j];
      const p = [at(h0, r0, a0), at(h0, r0, a1), at(h1, r1, a1), at(h1, r1, a0)];
      triangles.push([p[0], p[1], p[2]], [p[0], p[2], p[3]]);
    }
    if (caps) {
      const top = profile[profile.length - 1], bottom = profile[0];
      triangles.push([at(top[0], 0, 0), at(top[0], top[1], a0), at(top[0], top[1], a1)]);
      if (bottom[1] > 0) triangles.push([at(bottom[0], 0, 0), at(bottom[0], bottom[1], a1), at(bottom[0], bottom[1], a0)]);
    }
  }
  return {id, surface: id, rgb, triangles_mm: triangles};
}
// Local Z points from the tip to the turret, local Y follows the spindle.
function twinCutter(tool, tip, axes, rgb) {
  if (tool.role === "live_axial" || tool.role === "live_radial") {
    // Flute relief winds in the selected direction, inside the cutting envelope.
    const radius = tool.diameter_mm/2, length = tool.flute_mm;
    const end = tool.point_angle_deg ? Math.min(length, radius/Math.tan(tool.point_angle_deg*Math.PI/360)) : 0;
    const shank=(tool.shank_diameter_mm??tool.diameter_mm)/2;
    const face = twinRevolve("tool",tip,axes,[[length,shank],[tool.stickout_mm,shank]],rgb,48);
    const hand = tool.handedness === "left" ? -1 : 1, flutes = Math.max(1,tool.flutes ?? 2);
    const ring = h => Array.from({length:48},(_,i)=>{
      const a = i*Math.PI/24, angle = a+hand*(h-end)*.58/radius;
      const r = radius*(1-.22*Math.max(0,Math.sin(flutes*a))**2);
      return tip.map((v,k)=>v+h*axes[2][k]+r*(Math.cos(angle)*axes[0][k]+Math.sin(angle)*axes[1][k]));
    });
    let previous = Array(48).fill(tip);
    for(let j=0;j<=20;j++){
      const current = ring(end+(length-end)*j/20);
      for(let k=0;k<48;k++){
        const next=(k+1)%48;
        if(j)face.triangles_mm.push([previous[k],previous[next],current[next]]);
        face.triangles_mm.push([previous[k],current[next],current[k]]);
      }
      previous=current;
    }
    return face;
  }
  if (tool.role !== "turn") return twinRevolve("tool", tip, axes, cutterProfile(tool), rgb);
  const d = Math.min(tool.diameter_mm, tool.stickout_mm), sign = tool.handedness === "left" ? -1 : 1;
  const at = ([x,y,z]) => tip.map((v,i) => v + x*axes[0][i] + sign*y*axes[1][i] + z*axes[2][i]);
  const face = twinBox("tool", [-d*.42,-d*.18,d*.55], [d*.42,d*.62,tool.stickout_mm], rgb, at);
  const nose = [[0,0],[d*.67,d*.18],[d*.78,d*.93],[d*.11,d*.75]];
  const side = x => nose.map(([y,z])=>at([x*d,y,z]));
  const a=side(-.18), b=side(.18);
  face.triangles_mm.push([a[0],a[1],a[2]],[a[2],a[3],a[0]],[b[2],b[1],b[0]],[b[0],b[3],b[2]]);
  for(let i=0;i<4;i++){
    const j=(i+1)%4;
    face.triangles_mm.push([a[i],b[i],b[j]],[a[i],b[j],a[j]]);
  }
  return face;
}
function holderProfile(tool) {
  const base = tool.stickout_mm, r = tool.holder_diameter_mm / 2, chamfer = tool.holder_chamfer_mm ?? 0;
  const front = (tool.holder_front_step?.diameter_mm ?? tool.holder_diameter_mm) / 2;
  const shoulder = base + (tool.holder_front_step?.length_mm ?? tool.holder_length_mm);
  const nose = Math.max(tool.diameter_mm / 2, front - chamfer * Math.tan((tool.holder_chamfer_angle_deg ?? 45) * Math.PI / 180));
  const profile = [[base, nose], [base + chamfer, front], [shoulder, front]];
  if (tool.holder_front_step) profile.push([shoulder, r], [base + tool.holder_length_mm, r]);
  return profile;
}
function cutterProfile(tool) {
  if(tool.cutter_type || tool.shank_diameter_mm){
    const {cut,shank}=assemblyProfiles(tool);
    return cut.concat(shank);
  }
  return legacyCutterProfile(tool);
}
function legacyCutterProfile(tool) {
  const r = tool.diameter_mm / 2, end = [tool.stickout_mm, r];
  if(tool.role==="v"){
    const tip=tool.tip_radius_mm,a=tool.v_angle_deg*Math.PI/360;
    const profile=tip>0?Array.from({length:17},(_,i)=>{
      const t=(Math.PI/2-a)*i/16;
      return [tip*(1-Math.cos(t)),tip*Math.sin(t)];
    }):[[0,0]];
    const z=r/Math.tan(a)-tip*(1/Math.sin(a)-1);
    const h=Math.min(tool.flute_mm,z);
    const outer=Math.min(r,(h+tip*(1/Math.sin(a)-1))*Math.tan(a));
    return [...profile,[h,outer],[h,r],end];
  }
  if (tool.role === "t_slot") {
    const neck = tool.neck_diameter_mm/2, head = tool.head_thickness_mm;
    return [[0,r],[head,r],[head,neck],[tool.stickout_mm,neck]];
  }
  if (tool.role === "bull") {
    const c=tool.corner_radius_mm;
    return [...Array.from({length:17},(_,i)=>{
      const t=i*Math.PI/32;
      return [c*(1-Math.cos(t)),r-c+c*Math.sin(t)];
    }),end];
  }
  if (tool.role === "ball") {
    const hemisphere = Array.from({length: 17}, (_, i) => {
      const angle = i * Math.PI / 32;
      return [r * (1 - Math.cos(angle)), r * Math.sin(angle)];
    });
    return [...hemisphere, end];
  }
  if (tool.role === "drill" && (tool.point_angle_deg ?? 118) < 180) {
    return [[0, 0], [r / Math.tan((tool.point_angle_deg ?? 118) * Math.PI / 360), r], end];
  }
  return [[0, r], end];
}

function twinLinear(frame, layout) {
  if (layout === "c_frame_table_xy") {
    if (frame === "spindle") return [0, 0, 1];
    if (frame === "x_slide") return [-1, 0, 0];
    if (["xy_slide", "table", "table_a", "table_ac"].includes(frame)) return [-1, -1, 0];
  }
  return [
    ["spindle", "x_slide", "xy_slide"].includes(frame) ? 1 : 0,
    ["spindle", "xy_slide"].includes(frame) ? 1 : 0,
    frame === "spindle" ? 1 : 0,
  ];
}

function twinFrame(machine, frame, q, inverse = false) {
  const pivot = machine.pivot_mm;
  const linear = twinLinear(frame, machine.layout).map((factor, i) => factor * q[i]);
  const a = ["table_a", "table_ac"].includes(frame) ? q[3] * Math.PI / 180 : 0;
  const c = ["chuck_c", "table_ac"].includes(frame) ? q[4] * Math.PI / 180 : 0;
  const ca = Math.cos(a), sa = Math.sin(a), cc = Math.cos(c), sc = Math.sin(c);
  if (inverse) return point => {
    const [x, y, z] = point.map((v, i) => v - pivot[i] - linear[i]);
    const v = ca * y + sa * z;
    return [cc * x + sc * v, -sc * x + cc * v, -sa * y + ca * z].map((v, i) => v + pivot[i]);
  };
  return point => {
    const [x, y, z] = point.map((v, i) => v - pivot[i]);
    const v = sc * x + cc * y;
    return [cc * x - sc * y, ca * v - sa * z, sa * v + ca * z].map((v, i) => v + pivot[i] + linear[i]);
  };
}

// Column-major 4x4 affine matrices for WebGL transforms.
function frameMatrix4(machine, frame, q) {
  const pivot = machine.pivot_mm;
  const linear = twinLinear(frame, machine.layout).map((factor, i) => factor * q[i]);
  const a = ["table_a", "table_ac"].includes(frame) ? q[3] * Math.PI / 180 : 0;
  const c = ["chuck_c", "table_ac"].includes(frame) ? q[4] * Math.PI / 180 : 0;
  const ca = Math.cos(a), sa = Math.sin(a), cc = Math.cos(c), sc = Math.sin(c);
  const r00 = cc, r01 = -sc, r02 = 0;
  const r10 = ca * sc, r11 = ca * cc, r12 = -sa;
  const r20 = sa * sc, r21 = sa * cc, r22 = ca;
  const [px, py, pz] = pivot;
  const tx = px + linear[0] - (r00 * px + r01 * py + r02 * pz);
  const ty = py + linear[1] - (r10 * px + r11 * py + r12 * pz);
  const tz = pz + linear[2] - (r20 * px + r21 * py + r22 * pz);
  return [r00, r10, r20, 0, r01, r11, r21, 0, r02, r12, r22, 0, tx, ty, tz, 1];
}
function modelToMachineMatrix4(setup) {
  const [a0, a1, a2] = setup.model_axes;
  const o = setup.origin_mm, m = setup.model_origin_mm;
  const tx = o[0] - (a0[0] * m[0] + a0[1] * m[1] + a0[2] * m[2]);
  const ty = o[1] - (a1[0] * m[0] + a1[1] * m[1] + a1[2] * m[2]);
  const tz = o[2] - (a2[0] * m[0] + a2[1] * m[1] + a2[2] * m[2]);
  return [a0[0], a1[0], a2[0], 0, a0[1], a1[1], a2[1], 0, a0[2], a1[2], a2[2], 0, tx, ty, tz, 1];
}
function mulMatrix4(a, b) {
  const out = new Array(16);
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4], b1 = b[col * 4 + 1], b2 = b[col * 4 + 2], b3 = b[col * 4 + 3];
    for (let row = 0; row < 4; row++) {
      out[col * 4 + row] = a[row] * b0 + a[4 + row] * b1 + a[8 + row] * b2 + a[12 + row] * b3;
    }
  }
  return out;
}
function basisMatrix4(tip, [ex, ey, ez]) {
  return [ex[0], ex[1], ex[2], 0, ey[0], ey[1], ey[2], 0, ez[0], ez[1], ez[2], 0, tip[0], tip[1], tip[2], 1];
}

function modelToSetup(setup, point) {
  return setup.model_axes.map(axis =>
    axis.reduce((sum, v, i) => sum + v * (point[i] - setup.model_origin_mm[i]), 0)
  );
}

function playbackFrames(events, map) {
  return events.map(([step, ranges]) => {
    let count = 0;
    for (let i = 0; i < ranges.length; i += 2) count += ranges[i + 1] - ranges[i];
    const removed = new Uint32Array(count);
    let p = 0;
    for (let i = 0; i < ranges.length; i += 2) {
      for (let index = ranges[i]; index < ranges[i + 1]; index++) removed[p++] = map(index);
    }
    return [step, removed];
  });
}

const millingStockMessages = {
  "voxel stock requires a supported milling machine": "三維剩料需使用支援的銑削機台。",
  "voxel stock requires a right-handed orthonormal frame": "三維剩料需使用右手正交座標。",
  "invalid voxel stock bounds or grid size": "三維剩料的邊界或格數有誤。",
  "invalid voxel occupancy intervals": "三維剩料的占用區間有誤。",
  "voxel stock belongs to a different CAD revision or placement": "三維剩料與目前的 CAD 版本或擺放位置不符。",
  "milling voxel replay requires a finite CAD envelope or configured blank": "三維去料需要有厚度的 CAD 外框或明訂毛坯。",
  "milling voxel replay exceeds grid budget; increase the pitch": "三維去料超出網格上限，請增大格距。",
  "milling voxel replay exceeds sweep sampling budget; increase the pitch": "三維去料超出取樣上限，請增大格距。",
  "milling voxel replay exceeds intersection budget; increase the pitch": "三維去料超出計算上限，請增大格距。",
  "unsupported milling cutter in voxel replay": "三維去料支援平刀、球刀、圓鼻刀、T 型刀、V 型刀及鑽頭。",
  "T-slot undercuts require exact solid or voxel stock replay": "T 形槽有底切，請用精確實體或三維體素回放。",
};

function millingPlayback(part, stock) {
  const reference = stock.initial, {shape:size, bounds_mm:[lo, hi]} = reference;
  const cell = size.map((n, i) => (hi[i] - lo[i]) / n);
  const initialOwners = new Int32Array(size.reduce((a, b) => a * b, 1)).fill(-2);
  const ranges = reference.occupied;
  for (let i = 0; i < ranges.length; i += 2) initialOwners.fill(-1, ranges[i], ranges[i + 1]);
  return {reference, lo, hi, size, cell, cellVolume:cell.reduce((a,b) => a*b, 1),
    frames:playbackFrames(stock.events, i => i), initialOwners, configured:!!part.inspection_stock?.min_mm};
}

function chuckPlayback(part, stock) {
  const {shape:size, xy_min_mm:edge, xy_pitch_mm:dx, z_pitch_mm:dz} = stock;
  const [nx, ny, nz] = size, stride = nx * ny;
  const lo = [edge, edge, -nz * dz], hi = [edge + nx * dx, edge + ny * dx, 0];
  const initialOwners = new Int32Array(stride * nz).fill(-2);
  const flip = index => (nz - 1 - Math.floor(index / stride)) * stride + index % stride;
  for (const [row, runs] of stock.initial_rows.entries()) {
    const base = flip(row * nx);
    for (let i = 0; i < runs.length; i += 2) initialOwners.fill(-1, base + runs[i], base + runs[i + 1]);
  }
  const reference = part.setups.find(setup => setup.id === stock.setup);
  return {reference, lo, hi, size, cell:[dx, dx, dz], cellVolume:dx * dx * dz,
    frames:playbackFrames(stock.events, flip), initialOwners, fractions:stock.event_fractions, eventPasses:stock.event_passes, cuts:stock.passes};
}

const hasRotaryTable = part => ["xyza", "xyzac"].includes(part.machine.model);
const rotaryTableFrame = part => ({xyz:"table", xyza: "table_a", xyzac: "table_ac", xz: "chuck_c", xzc: "chuck_c", xyzc: "chuck_c"})[part.machine.model];

// Illustrative parts are built in neutral machine coordinates, never added to
// the machine's physical bodies or collision pairs. The A saddle carries the
// C platter, while its bearings translate with the XY slide without tilting.
function millingDeck(part, work, bounds, axes) {
  const {machine} = part, frame = rotaryTableFrame(part);
  const solids = [], steel = [102,132,145], edge = [142,165,172], dark = [43,67,81];
  const add = (face, parent=frame) => solids.push({...face,kind:"machine",frame:parent});
  const lo = [Infinity,Infinity,Infinity], hi = [-Infinity,-Infinity,-Infinity];
  for(const x of [bounds[0][0],bounds[1][0]])
    for(const y of [bounds[0][1],bounds[1][1]])
      for(const z of [bounds[0][2],bounds[1][2]]) {
        modelToSetup(work,[x,y,z]).forEach((v,i) => {
          lo[i]=Math.min(lo[i],v+work.origin_mm[i]);
          hi[i]=Math.max(hi[i],v+work.origin_mm[i]);
        });
      }
  for(const body of machine.bodies??[]) {
    if(body.frame!==frame)continue;
    for(const p of body.convex_vertices_mm??[body.min_mm,body.max_mm]){
      p.forEach((v,i)=>{lo[i]=Math.min(lo[i],v);hi[i]=Math.max(hi[i],v);});
    }
  }
  const pad=Math.max(6,.12*Math.max(hi[0]-lo[0],hi[1]-lo[1]));
  const z=lo[2]-.05, h=pad*.75;
  if(frame==="table"){
    const x0=lo[0]-pad, x1=hi[0]+pad, y0=lo[1]-pad, y1=hi[1]+pad;
    const pitch=(y1-y0)/7;
    add(twinBox("table-base",[x0,y0,z-h],[x1,y1,z-h*.24],dark));
    for(let j=0;j<7;j++){
      const y=y0+pitch*j;
      add(twinBox("table-land-"+j,[x0,y+pitch*.045,z-h*.24],[x1,y+pitch*.955,z],steel));
    }
    return solids;
  }
  const [cx,cy,cz]=machine.pivot_mm;
  const r=Math.hypot(Math.max(cx-lo[0],hi[0]-cx),Math.max(cy-lo[1],hi[1]-cy))+pad;
  const center=[cx,cy,z], saddle=frame==="table_ac"?"table_a":frame;
  add(twinRevolve("platter",center,axes,[[-h*.72,r*.97],[-h*.6,r],[-h*.08,r],[0,r*.99]],steel));
  add(twinRevolve("platter-rim",center,axes,[[-h*.48,r*1.002],[-h*.32,r*1.002]],edge,64,false));
  for(let i=0;i<8;i++){
    const a=i*Math.PI/4,c=Math.cos(a),s=Math.sin(a);
    add(twinBox("radial-slot-"+i,[r*.15,-r*.013,.001],[r*.98,r*.013,.015],i?dark:[245,175,65],
      ([x,y,d])=>[cx+x*c-y*s,cy+y*c+x*s,z+d]));
  }
  add(twinBox("saddle",[cx-r-h,cy-r*.52,z-h*1.5],[cx+r+h,cy+r*.52,z-h*.72],dark),saddle);
  for(const sign of [-1,1]){
    const x=cx+sign*(r+h*.54);
    const a=Math.min(cz-h,z-h*1.5), b=Math.max(cz+h,z-h*.72);
    add(twinBox("saddle-"+sign,[x-h*.45,cy-h,a],[x+h*.45,cy+h,b],steel),saddle);
    add(twinRevolve("bearing-"+sign,[x,cy,cz],[axes[1],axes[2],axes[0]],
      [[-h*.5,h*.84],[h*.5,h*.84]],edge,32),"table");
  }
  return solids;
}

function illustratedSpindle(tool,tip,axes){
  const z=tool.stickout_mm+tool.holder_length_mm, r=Math.max(4,tool.holder_diameter_mm*.68);
  return twinRevolve("spindle-illustration",tip,axes,[[z,.8*r],[z+.24*r,.8*r],[z+.4*r,r],
    [z+.65*r,r],[z+.8*r,r*1.28],[z+2.1*r,r*1.28],[z+2.2*r,r*1.18]],spindleSteel,32);
}
function rotaryToolTipInSetup(part, setup, q) {
  const machine = part.machine;
  const tip = twinLinear("spindle", machine.layout).map((factor, i) => factor * q[i]);
  const point = twinFrame(machine, rotaryTableFrame(part), q, true)(tip);
  return point.map((value, i) => value - setup.origin_mm[i]);
}
const canReplayNC = part => {
  const millPosts = ["linuxcnc", "fanuc", "mitsubishi", "siemens"];
  const posts = isLathe(part.machine.model) ? millPosts :
    part.machine.model === "xyz" ? [...millPosts, "grbl"] :
    hasRotaryTable(part) ? millPosts : [];
  return part.operations.every(op => posts.includes(op.job.post));
};
// Any G-code, from an outside CAM system or edited by hand, runs on a milling machine's twin.
const canReplayGcode = part => ["xyz", "xyza", "xyzac"].includes(part.machine.model);
// A twin issue: a contact between two bodies, or an axis past its travel.
const issueLabel = hit => machineIssueLabel(hit) || (Array.isArray(hit.pair) && hit.pair.length ? hit.pair.map(id=>{
  const name=({...spindleTitles,stock:"初始毛坯",workpiece:"工件"})[id];
  return name?uiText(name):id;
}).join(" / ")+(hit.section && (hit.pair[0]==="spindle_head" || Object.hasOwn(millingHeads,hit.pair[0]))?" · "+uiText("第 {n} 段",{n:hit.section}):"") : hit.axis ? hit.axis + " " + uiText("超程") : uiText("檢查資料不完整"));

function inspectionSummary(issues,events) {
  if(events?.count)return inspectionCounts(events);
  const counts = new Map();
  for (const hit of issues) {
    const key = inspectionEventLabels[hit.state] ?? (hit.axis ? "軸超程" : hit.pair?.length ? "包絡干涉" : "檢查資料不完整");
    counts.set(key,(counts.get(key) ?? 0)+1);
  }
  if (!issues.length) counts.set("包絡干涉",0);
  return [...counts].map(([key,n])=>uiText("{n} 個{type}",{n,type:uiText(key)})).join(" · ");
}
function inspectionLocation(hit,report,part) {
  const sample=report.trace[hit.sample];
  const row=hit.channel===2 ? sample?.peer : sample;
  const index=hit.axis ? "XYZAC".indexOf(hit.axis) : -1;
  const q=row?.q?.[index], limits=part.machine.limits?.[index];
  const details = [hit.op ?? row?.op,hit.peer_op,issueLabel(hit)];
  if (hit.channel) details.unshift("CH"+hit.channel);
  if (Number.isFinite(q) && limits) {
    const unit=index<3?" mm":"°";
    details.push(q.toFixed(3)+unit,uiText("行程 {min} 至 {max}",{min:limits[0],max:limits[1]})+unit);
  }
  if(hit.source>=0)details.push(uiText("刀位 {n}",{n:hit.source}));
  if(hit.line||row?.nc_line)details.push("NC "+(hit.line||row.nc_line));
  if(sample)details.push(uiText("軌跡位置 {n}",{n:hit.sample}));
  return details.filter(Boolean).join(" · ");
}

async function loadTwin(part, progress, nc, foreign = false, precision = null) {
  const cached = twinCache.get(part);
  if (!precision && cached?.ticket === partTicket && cached.nc === nc && !!cached.foreign === foreign) return cached;
  const ticket = partTicket;
  if (foreign) {
    // The program's own words drive the machine: no planned toolpath is compared.
    progress.step("解譯 G-code 並模擬", 0, 1);
    const replay = await nativeCall("replay-gcode", {project: part, nc,...precisionRequest(precision)}, p => progress.core(p));
    let voxels = null, stockError = "";
    try { if (replay.milling_replay) voxels = millingPlayback(part, replay.milling_replay); }
    catch (e) { stockError = e.message; }
    const millingError = replay.milling_replay_error;
    stockError ||= millingStockMessages[millingError] ?? millingError ?? "";
    const twin = {ticket, plan: replay.plan, sim: replay.simulation, stock: null, voxels, stockError, replay, replayError: "", nc, foreign: true};
    if (!precision && ticket === partTicket) twinCache.set(part, twin);
    return twin;
  }
  let replay, replayError = "";
  if (canReplayNC(part)) {
    progress.step("回讀 NC 機台軌跡", 0, 3);
    try {
      replay = await nativeCall("replay-nc", {project: part, nc, fine_preview:true,...precisionRequest(precision)}, p => progress.core(p));
    } catch (e) {
      // A rejected project can still be inspected at its planned contact
      // positions. Never substitute a plan for a file supplied by the user.
      if (e.name==="AbortError" || precision || nc !== undefined) throw e;
      replayError = e.message;
    }
  }
  progress.step("規劃整件刀路", 0, 3, planDurations.get("twin-plan") ?? 0);
  let t = performance.now();
  const checked = replay ?? await inspectCurrentPart(part,p=>progress.core(p));
  const plan = checked.plan;
  if (!replay && ticket===partTicket) toolpathPlans.set(part,{ticket,result:plan});
  planDurations.set("twin-plan", performance.now() - t);
  progress.step("檢查刀把、刀具與治具干涉", 1, 3, planDurations.get("twin-sim") ?? 0);
  t = performance.now();
  const sim = checked.simulation;
  planDurations.set("twin-sim", performance.now() - t);
  progress.step("計算逐刀去料", 2, 3, planDurations.get("twin-stock") ?? 0);
  t = performance.now();
  let stock = null, voxels = null, stockError = "";
  try {
    if (replay?.chuck_replay) {
      voxels = chuckPlayback(part, replay.chuck_replay);
    } else if (replay?.milling_replay) {
      voxels = millingPlayback(part, replay.milling_replay);
    } else if (!precision && !isLathe(part.machine.model) && !part.milling_stock && !(replay && hasRotaryTable(part))) {
      stock=await precisionHistory(part);
    }
  } catch (e) { stockError = e.message; }
  const millingError = replay?.milling_replay_error;
  stockError ||= replay?.chuck_replay_error ?? (millingStockMessages[millingError] ?? millingError ?? "");
  planDurations.set("twin-stock", performance.now() - t);
  const twin = {ticket, plan, sim, stock, voxels, stockError, replay, replayError, nc};
  if (!precision && ticket === partTicket) twinCache.set(part, twin);
  return twin;
}

function twinPanel(stage, inspector) {
  const part = partDraft, cad = part.cad ?? null;
  stage.append(el("h2", "數位雙生模擬", "sr-only"));
  const planned = part.operations.length > 0;
  projectSpindleButton(stage.querySelector(":scope>.cad-actions")??stage,part,"cad");
  if (!planned && !canReplayGcode(part)) { stage.append(el("p", "工件還沒有已計算的刀路。請先在特徵樹新增並計算刀路。")); return; }
  const progressHost = el("div",undefined,"sim-progress");
  const body = el("section", undefined, "twin-body");
  let run = 0;
  let toolsHost = null, inspectorBody = null;
  if (inspector) {
    inspector.replaceChildren();
    toolsHost = el("div", undefined, "twin-inspector-tools");
    inspectorBody = el("div", undefined, "twin-inspector-body");
    inspector.append(toolsHost, inspectorBody);
  } else {
    toolsHost = el("div", undefined, "twin-actions-bar");
    stage.append(toolsHost);
  }

  if (planned && ["xyz", "xyza", "xyzac"].includes(part.machine.model)) {
    const tools = el("div", undefined, "row actions"), input = el("input");
    input.type = "file";
    input.accept = ".json";
    input.hidden = true;
    input.setAttribute("aria-label", "三維剩料檔案");
    const load = el("button", "匯入三維剩料");
    load.onclick = () => input.click();
    input.onchange = async () => {
      const selected = input.files[0], ticket = partTicket;
      if (!selected) return;
      try {
        if (selected.size > 4 * 1024 * 1024) throw Error(uiText("三維剩料檔案超過 4 MB。"));
        const stock = JSON.parse(await selected.text());
        const updated = {...part, milling_stock: stock};
        await nativeCall("plan", updated);
        if (input.isConnected && input.files[0] === selected && ticket === partTicket) {
          openPart(updated, partSelected, "cad");
          note(uiText("已使用匯入的三維剩料。"));
        }
      } catch (error) {
        if (input.isConnected && input.files[0] === selected) {
          const message = error instanceof SyntaxError ? "三維剩料檔案格式有誤。" : millingStockMessages[error.message] ?? error.message;
          note(uiText(message), true);
        }
      } finally {
        if (input.files[0] === selected) input.value = "";
      }
    };
    tools.append(load, input);
    const toolbar = stage.querySelector(":scope>.cad-actions");
    if (part.milling_stock) {
      const restore = el("button", "改用原始毛坯");
      restore.onclick = () => {
        const updated = {...part, operations: part.operations.map(op => {
          if (!op.voxel_rest || op.voxel_rest_source === "in_process") return op;
          const operation = {...op};
          delete operation.voxel_rest;
          delete operation.voxel_rest_source;
          return operation;
        })};
        delete updated.milling_stock;
        openPart(updated, partSelected, "cad");
      };
      tools.append(restore);
    }
    if (toolbar) toolbar.append(...tools.childNodes); else stage.append(tools);
  }
  function clearPlayback(){
    twinState.get(part)?.stop?.();
    cancelView();
    stage.closest(".cad-layout")?.querySelector(".cad-inspector>.twin-side")?.remove();
  }
  async function show(nc, foreign = false, updating = null) {
    const current = ++run;
    clearPlayback();
    const prior=twinState.get(part);
    if(prior?.nc!==nc || !!prior?.foreign!==foreign)twinState.delete(part);
    if(!updating)progressHost.replaceChildren();
    body.replaceChildren();
    if (inspectorBody) inspectorBody.replaceChildren();
    const progress = updating ?? progressPanel(progressHost);
    try {
      const twin = await loadTwin(part, progress, nc, foreign);
      if (!body.isConnected || current !== run || twin.ticket !== partTicket) return;
      const events=twinEvents(twin.sim.issues);
      if(!foreign && nc===undefined)recordInspectionIssues(part,twin.sim.issues);
      const incomplete=!twin.sim.coverage.spindle||
        (isLathe(part.machine.model)&&!spindleEnabled(part.machine.headstock))||
        twin.sim.coverage.spindle.operations.some(o=>o.target===null || (hasMillingSpindle(part.machine)&&!o.head));
      progress.done(uiText("已完成模擬") + " · " + twin.plan.trace.length + " " + uiText("個機台位置") +
        (events.length?" · "+events.length+" "+uiText("個干涉事件"):"")+
        (incomplete?" · "+uiText("檢查範圍不完整"):""));
      progressHost.classList.toggle("limited",incomplete||events.length>0);
      const scene = el("div");
      body.append(scene);
      twinScene(scene, part, cad, twin, events, async precision=>{
        // Keep the current scene and camera until the new replay is usable.
        twinState.get(part)?.stop?.();
        const previous=progressHost.firstElementChild;
        previous?.remove();
        const update=progressPanel(progressHost);
        try{
          let next;
          if(twin.stock){
            update.step("計算逐刀去料",0,1);
            const stock=await precisionHistory(part,precision,p=>update.core(p));
            next={...twin,stock};
          }else{
            next=await loadTwin(part,update,nc,foreign,precision);
            if(!next.voxels)throw Error(next.stockError || uiText("無法重建切削模擬"));
          }
          if(!scene.isConnected || current!==run || next.ticket!==partTicket){update.fail();return;}
          next.precision=precision;
          twinCache.set(part,next);
          await show(nc,foreign,update);
        }catch(error){
          update.fail();
          if(current===run && previous)progressHost.append(previous);
          throw error;
        }
      });
    } catch (e) {
      progress.fail();
      if (body.isConnected && current === run) {
        body.append(el("p", e.message, "error"));
        if (nc !== undefined && !foreign && canReplayGcode(part)) {
          // A program that is not the part's own: run its words instead of matching them.
          const again = el("button", "改以外部 G-code 回放");
          again.onclick = () => show(nc, true);
          body.append(el("p", "這份 NC 與目前工件規劃的程式不一致；外部或手改的程式可以用通用解譯器回放。", "editor-hint"), again);
        }
      }
    }
  }
  async function readNC(file, use) {
    const selected = file.files[0];
    if (!selected) return;
    try {
      if (selected.size > 16 * 1024 * 1024) throw Error(uiText("NC 檔案超過 16 MB。"));
      const nc = await selected.text();
      if (file.files[0] === selected && body.isConnected) await use(nc);
    } catch (e) {
      if (file.files[0] === selected && body.isConnected) {
        run++;
        clearPlayback();
        if (inspectorBody) inspectorBody.replaceChildren();
        progressHost.replaceChildren();
        body.replaceChildren(el("p", e.message, "error"));
      }
    } finally {
      if (file.files[0] === selected) file.value = "";
    }
  }
  const toolbar = el("div", undefined, "row actions");
  if (planned && canReplayNC(part)) {
    const file = el("input"), open = el("button", part.dual_channels?"載入雙通道程式":"載入並驗證 NC"), reset = el("button", part.dual_channels?"回讀雙通道程式":"回讀目前工件的 NC");
    file.type = "file"; file.accept = part.dual_channels?".jsonl":".ngc,.nc,.mpf,.tap,.txt"; file.hidden = true;
    open.onclick = () => file.click();
    reset.onclick = () => show();
    file.onchange = () => readNC(file, nc => show(nc));
    toolbar.append(open, reset, file);
  }
  if (canReplayGcode(part)) {
    const file = el("input"), open = el("button", "載入外部 G-code");
    file.type = "file"; file.accept = ".ngc,.nc,.mpf,.spf,.tap,.txt,.gcode,.cnc,.eia,.min,.ptp"; file.hidden = true;
    file.setAttribute("aria-label", "外部 G-code 檔案");
    open.title = uiText("執行外部 CAM 或手改的 G-code：回放刀路、檢查干涉並重新計算切削模擬");
    open.onclick = () => file.click();
    file.onchange = () => readNC(file, nc => show(nc, true));
    toolbar.append(open, file);
  }
  if (toolbar.childNodes.length) toolsHost.append(toolbar);
  const files=el("div",undefined,"sim-file-row");
  if(!inspector)files.append(toolsHost);
  files.append(progressHost);
  stage.append(files, body);
  const resume=twinState.get(part);
  if(resume?.ticket===partTicket && resume.nc!==undefined)show(resume.nc,resume.foreign);
  else if (planned) show();
  else body.append(el("p", "工件還沒有已計算的刀路。可載入外部 G-code 回放並模擬切削，或先在特徵樹新增並計算刀路。", "editor-hint"));
}

// What the G-code interpreter found and passed over, by NC line; a click goes to the line.
function gcodeFindings(box, gcode, trace, go) {
  const firstSample = line => {
    // Called programs can return to a smaller physical source line.
    const exact = trace.findIndex(m => m.nc_line === line);
    if (exact >= 0) return exact;
    const i = trace.findIndex(m => m.nc_line >= line);
    return i < 0 ? trace.length - 1 : i;
  };
  box.append(el("h3", "G-code 檢查"));
  box.append(el("p", uiText("{lines} 行 · {blocks} 個單節 · 切削 {cut} mm · 快速移動 {rapid} mm · 運動 {time} s", {
    lines: gcode.lines, blocks: gcode.blocks, cut: gcode.cut_mm.toFixed(1), rapid: gcode.rapid_mm.toFixed(1), time: gcode.motion_s.toFixed(1),
  }), "editor-hint"));
  const labels = {
    rapid_into_stock: f => uiText("快速移動切入材料"),
    spindle_stopped: f => uiText("主軸停止時切削"),
    feed_over_limit: f => uiText("進給 {feed} mm/min 超過機台上限 {limit}", {feed: f.feed_mm_min.toFixed(0), limit: f.limit_mm_min}),
    spindle_over_limit: f => uiText("轉速 {rpm} rpm 超過機台上限 {limit}", {rpm: f.rpm.toFixed(0), limit: f.limit_rpm}),
  };
  for (const f of gcode.findings.slice(0, 40)) {
    const b = el("button", (labels[f.kind]?.(f) ?? f.kind) + " · NC " + f.line, "twin-hit");
    b.type = "button";
    b.onclick = () => go(f.sample ?? firstSample(f.line));
    box.append(uiVerbatim(b));
  }
  if (!gcode.findings.length) box.append(el("p", "未發現快速移動切入材料、主軸停止切削或超過機台上限的進給與轉速。", "twin-ok"));
  if (gcode.warnings.length) {
    const list = el("details", undefined, "gcode-warnings"), summary = el("summary", uiText("未解譯或略過的指令（{count}）", {count: gcode.warnings.length}));
    list.append(summary);
    for (const w of gcode.warnings) {
      const b = el("button", "NC " + w.line + " · " + w.message + (w.count > 1 ? " ×" + w.count : ""), "twin-warning");
      b.type = "button";
      b.onclick = () => go(firstSample(w.line));
      list.append(uiVerbatim(b));
    }
    box.append(list);
  }
}

function twinScene(host, part, cad, twin, events, applyPrecision) {
  const {plan, sim, stock, voxels} = twin, trace = plan.trace;

  const tools = new Map(part.tools.map(t => [t.id, t]));
  const reports = new Map(plan.operations.map(r => [r.id, r]));
  const methods = methodPalette(plan.operations);
  const setupOf = id => part.setups.find(s => s.id === id) ?? part.setups[0];
  const work = setupOf(plan.operations[0]?.setup ?? part.operations[0]?.setup);
  const millTurn = isLathe(part.machine.model);
  const rotary = hasRotaryTable(part) || millTurn;
  const machineAxes = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const spindleFactors = twinLinear("spindle", part.machine.layout);
  const machineTip = q => spindleFactors.map((factor, i) => factor * q[i]);
  const tablePose = q => twinFrame(part.machine, rotaryTableFrame(part), q);
  const setupAt = m => setupOf(reports.get(m?.op)?.setup);
  const workPoint = (q, setup = work) => {
    const pose = tablePose(q);
    return point => pose(setup.model_axes.map((axis, i) =>
      setup.origin_mm[i] + axis.reduce((sum, a, k) => sum + a * (point[k] - setup.model_origin_mm[k]), 0)));
  };
  const poseFace = (face, map) => ({...face, triangles_mm: face.triangles_mm.map(tri => tri.map(map))});
  // Readouts, interference and telemetry go to the properties column; the viewport keeps its height.
  const column = host.closest(".cad-layout")?.querySelector(":scope>.cad-inspector");
  column?.querySelector(":scope>.twin-side")?.remove();
  const side = column ? el("section", undefined, "twin-side") : host;
  const addChip = text => side.append(el("p", text, "editor-hint"));
  if (column) { side.append(el("h3", "模擬結果")); column.insertBefore(side, column.querySelector(":scope>.stage-next-row")); }
  if(twin.stockError || (!millTurn && !stock && !voxels)){
    const message=twin.stockError?uiText(twin.stockError):uiText("未取得可回放的毛坯資料。");
    side.append(el("p",uiText("去料回放受限")+" · "+message,"sim-unchecked"));
  }
  if((voxels??stock)?.frames.length===0){
    side.append(el("p",uiText("取樣未見去料，請核對前序、深度與毛坯精度。"),"sim-unchecked"));
  }
  if (stock || voxels) side.append(methods.legend);
  if (plan.schedule) dualSummary(side,plan.schedule,twin.replay?.chuck_replay);
  else if (twin.foreign) side.append(el("p", "資料來源：外部 G-code · 通用解譯器 · 時間為指令運動估計", "editor-hint"));
  else if (twin.replay) side.append(el("p", "資料來源：已回讀 NC · 時間為指令運動估計", "editor-hint"));
  if (twin.replayError) side.append(el("p", uiText("只能播放規劃軌跡：") + twin.replayError, "sim-unchecked"));
  if (twin.replay?.readback?.tcp === "linuxcnc_xyzac_trt") {
    side.append(el("p", "已回讀控制器 RTCP · LinuxCNC XYZAC", "editor-hint"));
  } else if (twin.replay?.readback?.tcp === "mitsubishi_m800v_type1") {
    side.append(el("p", "已回讀控制器 RTCP · 三菱 M800V／M80V Type 1", "editor-hint"));
  } else if (twin.replay?.readback?.tcp === "fanuc_30i_type1") {
    side.append(el("p", "已回讀控制器 RTCP · FANUC 30i Type 1", "editor-hint"));
  } else if (twin.replay?.readback?.tcp === "siemens_840d_traori") {
    side.append(el("p", "已回讀控制器 RTCP · Siemens 840D sl TRAORI", "editor-hint"));
  }
  for (const {id, plan:operation} of plan.operations) {
    const avoided = operation.fixture_routing;
    if (["rotary_z", "chuck"].includes(avoided?.mode) && avoided.skipped_cut_spans > 0) {
      side.append(el("p", uiText("{id} 因旋轉治具避讓保留了 {count} 個進給段的材料。", {id,count:avoided.skipped_cut_spans}), "editor-hint"));
    }
    if (avoided?.recovered_cut_spans > 0)
      side.append(el("p", uiText("{id} 已重接並保留 {count} 個進給段。",{id,count:avoided.recovered_cut_spans}), "editor-hint"));
  }
  if (voxels) {
    const bounds = millTurn ? uiText("車銑圓柱毛坯") : part.milling_stock ? uiText("承接三維剩料") : voxels.configured ? uiText("明訂毛坯") : uiText("以 CAD 外框作為毛坯");
    side.append(el("p", uiText("取樣體素去料") + " · " + bounds + " · " +
      voxels.cell.map(v => v.toFixed(3)).join(" × ") + " mm", "editor-hint"));
  }
  const blank = millTurn ? part.machine.turn_blank : null;
  let turnBlank = null;
  if (blank) {
    const r = blank.radius_mm, h = -blank.length_mm, bore = blank.bore_mm;
    const face = twinRevolve("chuck-blank", [0, 0, 0], machineAxes,
      [[h, bore], [h, r], [0, r], [0, bore], [h, bore]], [168, 180, 182], 48, false);
    turnBlank = poseFace(face, point => setupToModel(work, point));
    if (!voxels) side.append(el("p", twin.replayError ? "僅顯示規劃軌跡與初始毛坯，無逐刀去料資料。" :
      "3D 顯示初始毛坯與受控 C 軸角度，完工餘料另見截面。", twin.replayError?"sim-unchecked":"editor-hint"));
  }

  const headKeys=new Set(plan.operations.map(op=>toolHeadKey(part.machine,tools.get(op.tool))));
  const hasHead=[...headKeys].some(key=>spindleEnabled(part.machine[key])), hasFixed=spindleEnabled(part.machine.headstock);
  const issuesAt = new Map();
  for (const hit of sim.issues) { if (!issuesAt.has(hit.sample)) issuesAt.set(hit.sample, []); issuesAt.get(hit.sample).push(hit); }

  // All axes use the same kinematic frames, including XY table motion on
  // three-axis mills. Positioning and park samples have no source move.
  const tips = trace.map(m => machineTip(m.q));
  const isLive=tool=>tool?.role==="live_axial" || tool?.role==="live_radial";
  const liveDirection=(tool,front)=>uiText(words[tool.role])+" "+(tool.role==="live_axial"?"+Z":front?"−X":"+X");
  const illustrative=tool=>!part.machine.spindle_head && (millTurn ?
    isLive(tool) && !part.machine[tool.role+"_head"] :
    !part.machine.bodies?.some(b=>b.frame==="spindle"));
  const illustrateHead=plan.operations.some(op=>illustrative(tools.get(op.tool)));
  if(!millTurn)addChip(uiText("工作台與示意主軸僅供定位，干涉檢查以實際配置為準。"));
  else if(illustrateHead)addChip(uiText("動力刀主軸外觀為示意，未納入干涉檢查。"));
  function headFaces(tool,tip,axes,hits){
    return illustrative(tool)?[illustratedSpindle(tool,tip,axes)]:toolHeadFaces(part.machine,tool,tip,axes,hits);
  }
  const statics = millTurn ? latheAssembly(part,work,machineAxes) : [];
  const changer=sim.coverage?.machine_audit?.tool_changer;
  const arm=changer?.changes.length ? part.machine.tool_changer : null;
  if(arm)statics.push({...twinBox("tool_changer",arm.min_mm,arm.max_mm,[220,145,59]),
    frame:"tool_changer",kind:"machine",bodyId:"tool_changer"});
  if(millTurn && !hasFixed && !hasHead)addChip(uiText("主軸與刀塔外觀為示意，干涉檢查以已配置的配對為準。"));
  for (const b of part.machine.bodies ?? []) {
    const pts = b.convex_vertices_mm ?? [b.min_mm, b.max_mm];
    const lo = [0, 1, 2].map(k => Math.min(...pts.map(p => p[k]))), hi = [0, 1, 2].map(k => Math.max(...pts.map(p => p[k])));
    if(millTurn && /turret/i.test(b.id) && b.frame==="spindle"){
      // Map the actual turret envelope to the drum, never a decorative jaw.
      const drum=statics.find(s=>s.id==="turret-drum");
      if(drum && !drum.bodyId){drum.bodyId=b.id;continue;}
    }
    const shape = millTurn && /^(jcamJaw|jaw)[123]$/.test(b.id) && b.convex_vertices_mm?.length===8 ? latheJawFace(b) : twinBox(b.id, lo, hi, [116, 150, 196]);
    statics.push({...shape, frame: b.frame, lo, hi, kind: "machine", bodyId:b.id});
  }
  for (const o of part.scene_objects ?? []) statics.push({...sceneFace(o), kind: o.role === "fixture" ? "fixture" : "reference"});

  // Keep the engine's entire height field in its setup frame.
  let heights = null, stockFrame = null, grid = null;
  if (stock) {
    const {nx, ny, bounds_mm: [lo, hi], cell_mm: [dx, dy]} = stock;
    grid = {nx, ny, lo, hi, dx, dy, dirty:{min:0,max:ny-1,left:0,right:nx-1}, owners: new Int32Array(nx * ny).fill(-1),
      colors: stock.passes.map(p => methods.color(p.operation))};
    addChip(uiText("快速 · 上表面網格") + " · " + stock.cell_mm.map(v => v.toFixed(3)).join(" × ") + " mm");
    heights = new Float64Array(nx * ny).fill(hi[2]);
    stockFrame = setupOf(stock.setup);
  }

  // Worktable under everything, indicative only (not part of the collision model).
  const extent = [[Infinity, Infinity, Infinity], [-Infinity, -Infinity, -Infinity]];
  const focusExtent = [[Infinity, Infinity, Infinity], [-Infinity, -Infinity, -Infinity]];
  const growInto = (box, p) => { for (let k = 0; k < 3; k++) { box[0][k] = Math.min(box[0][k], p[k]); box[1][k] = Math.max(box[1][k], p[k]); } };
  const grow = p => growInto(extent, p);
  const growFocus = p => { grow(p); growInto(focusExtent, p); };
  for (const s of statics) for (const t of s.triangles_mm) t.forEach(s.kind === "machine" ? grow : growFocus);
  if (grid) for (const z of [grid.lo[2], grid.hi[2]]) for (const x of [grid.lo[0], grid.hi[0]]) for (const y of [grid.lo[1], grid.hi[1]]) growFocus(setupToModel(stockFrame, [x, y, z]));
  if (voxels) for (const z of [voxels.lo[2], voxels.hi[2]]) for (const x of [voxels.lo[0], voxels.hi[0]]) for (const y of [voxels.lo[1], voxels.hi[1]]) growFocus(setupToModel(voxels.reference, [x, y, z]));
  if (cad) for (const f of cad.faces) for (const t of f.triangles_mm) t.forEach(growFocus);
  if (turnBlank) for (const triangle of turnBlank.triangles_mm) triangle.forEach(growFocus);
  if (!Number.isFinite(focusExtent[0][0])) tips.forEach((p, i) => {
    if (!p) return;
    const setup = setupAt(trace[i]);
    growFocus(setupToModel(setup, rotaryToolTipInSetup(part, setup, trace[i].q)));
  });
  if (!Number.isFinite(extent[0][0])) tips.forEach(p => p && grow(p));
  if(!millTurn)statics.push(...millingDeck(part,work,focusExtent,machineAxes));

  let frame = 0, applied = -1, cachedStockFaces = null, renderedStockFrame = -2;
  function applyStock(n) {
    if (!heights) return;
    if (n < applied) { grid.dirty.min=0; grid.dirty.max=grid.ny-1; grid.dirty.left=0; grid.dirty.right=grid.nx-1; heights.fill(grid.hi[2]); grid.owners.fill(-1); frame = 0; applied = -1; }
    const frames = stock.frames;
    while (frame < frames.length && frames[frame][0] <= n) {
      const delta = frames[frame][2];
      for (let i = 0; i < delta.length; i += 2) {
        const y=(delta[i]/grid.nx)|0,x=delta[i]-y*grid.nx;
        grid.dirty.left=Math.min(grid.dirty.left,x);
        grid.dirty.right=Math.max(grid.dirty.right,x);
        grid.dirty.min=Math.min(grid.dirty.min,y);
        grid.dirty.max=Math.max(grid.dirty.max,y);
        heights[delta[i]] = delta[i + 1];
        grid.owners[delta[i]] = frames[frame][1];
      }
      frame++;
    }
    applied = n;
  }
  function stockFaces() {
    if (frame === renderedStockFrame && cachedStockFaces) return cachedStockFaces;
    renderedStockFrame = frame;
    // Canvas fallback. Merge flat runs without widening the lowest cut.
    const {nx, ny, lo, dx, dy, owners, colors} = grid;
    const buckets = new Map(), M = q => setupToModel(stockFrame, q);
    const add = (shade, tri) => { if (!buckets.has(shade)) buckets.set(shade, []); buckets.get(shade).push(tri.map(M)); };
    const x = i => lo[0] + i * dx, y = j => lo[1] + j * dy;
    const at = (i, j) => i >= 0 && i < nx && j >= 0 && j < ny ? heights[j * nx + i] : lo[2];
    const shadeAt = (i, j) => i >= 0 && i < nx && j >= 0 && j < ny ? colors[owners[j * nx + i]] ?? blankColor : blankColor;
    const same = (i, k, j) => at(i,j) === at(k,j) && shadeAt(i,j) === shadeAt(k,j);
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const z = at(i,j), shade = shadeAt(i,j);
      if (z <= lo[2]) continue;
      let end = i + 1;
      while (end < nx && same(end,i,j) && same(end,i,j-1) && same(end,i,j+1)) end++;
      const p = [[x(i), y(j), z], [x(end), y(j), z], [x(end), y(j + 1), z], [x(i), y(j + 1), z]];
      add(shade, [p[0], p[1], p[2]]); add(shade, [p[0], p[2], p[3]]);
      for (const [di, dj, a, b] of [[1, 0, 1, 2], [-1, 0, 3, 0], [0, 1, 2, 3], [0, -1, 0, 1]]) {
        const other = at(di === 1 ? end : i + di, j + dj);
        if (other >= z - 1e-6) continue;
        const A = p[a], B = p[b], A2 = [A[0], A[1], other], B2 = [B[0], B[1], other];
        const wall = shadeAt(di === 1 ? end : i + di, j + dj);
        add(wall, [A, A2, B2]); add(wall, [A, B2, B]);
      }
      i = end - 1;
    }
    cachedStockFaces = [...buckets].map(([rgb, triangles_mm], i) => ({id: "stock" + i, surface: "stock", rgb, triangles_mm}));
    return cachedStockFaces;
  }
  function channelHits(n, channel) {
    const hits = new Set();
    for(const hit of issuesAt.get(n)??[]){
      if(hit.channel && hit.channel!==channel)continue;
      for(const id of hit.pair??[]){
        if(hit.state!=="channel_contact")hits.add(id);
        else if(id.startsWith("CH"+channel+"/"))hits.add(id.slice(4));
      }
    }
    return hits;
  }
  function bodyHits(hits,other){
    const ids=new Set();
    // "slide" names the configured moving assembly, not a specific body.
    // A stationary jaw or headstock can be hit by either channel.
    if(hits.size||other?.size)for(const solid of statics){
      if(!solid.bodyId)continue;
      const contact=solid.frame==="spindle"?hits.has("slide"):other?.has(solid.bodyId);
      if(hits.has(solid.bodyId)||contact)ids.add(solid.bodyId);
    }
    return ids;
  }
  function toolFaces(n, tip, m=trace[n]) {
    const tool = tools.get(m?.tool);
    if (!tool || !tip) return [];
    const radial = tool.role === "live_radial" || tool.role === "turn";
    const axes = millTurn && radial ?
      [machineAxes[1], machineAxes[2], machineAxes[0]] : machineAxes;
    const hits = channelHits(n,m===trace[n]?1:2);
    const red = [235, 84, 70];
    const out = [twinCutter(tool, tip, axes, hits.has("shank") || hits.has("ball") || hits.has("tool") ? red : [222, 186, 102])];
    if (twinShow.head) out.push(...headFaces(tool,tip,axes,hits));
    if (twinShow.holder) out.push(twinRevolve("holder", tip, axes, holderProfile(tool), hits.has("holder") ? red : [150, 158, 170]));
    return out;
  }

  // Passes & contiguous operation segments
  const passOf = new Int32Array(trace.length), passes = [], opSegments = [];
  let passKey = null, opKey = null;
  trace.forEach((m, i) => {
    const mv = reports.get(m.op)?.plan?.moves?.[m.source];
    const k = m.op + "|" + (mv ? mv.path : "machine");
    if (k !== passKey) { passes.push({op: m.op, tool: m.tool, path: mv ? mv.path : null, first: i, last: i}); passKey = k; }
    else passes[passes.length - 1].last = i;
    passOf[i] = passes.length - 1;
    if (m.op !== opKey) {
      opSegments.push({op: m.op, tool: m.tool, first: i, last: i});
      opKey = m.op;
    } else {
      opSegments[opSegments.length - 1].last = i;
    }
  });
  const blankColor = CAM_VIEW.cutColor(-1);
  const voxelMethods = voxels && Int32Array.from(voxels.frames, ([step], i) =>
    methods.index(voxels.cuts?.[voxels.eventPasses?.[i]]?.operation ?? trace[step].op));
  const voxelOwners = voxels ? (voxels.initialOwners?.slice() ?? new Int32Array(voxels.size.reduce((a,b) => a * b, 1)).fill(-1)) : null;
  let voxelFrame = 0, voxelStep = -1, voxelMesh = [], meshFrame = -1, volume=null;
  function applyVoxels(n) {
    if (n < voxelStep) {
      if (voxels.initialOwners) voxelOwners.set(voxels.initialOwners); else voxelOwners.fill(-1);
      voxelFrame = 0; meshFrame = -1;
      volume?.reset();
    }
    while (voxelFrame < voxels.frames.length &&
           voxels.frames[voxelFrame][0] - 1 + (voxels.fractions?.[voxelFrame] ?? 1) <= n) {
      const gone = voxels.frames[voxelFrame][1];
      const step=voxels.frames[voxelFrame][0];
      const channel=voxels.cuts?.[voxels.eventPasses?.[voxelFrame]]?.channel;
      if(volume && millTurn && channel!==2)volume.profile(step,gone);
      for (const id of gone) {
        voxelOwners[id] = voxelMethods[voxelFrame];
        volume?.invalidate(id);
      }
      voxelFrame++;
    }
    voxelStep = n;
  }
  function voxelFaces(n) {
    applyVoxels(n);
    if (meshFrame === voxelFrame) return voxelMesh;
    meshFrame = voxelFrame;
    const size = voxels.size, stride = [1, size[0], size[0] * size[1]];
    const facesByColor = new Map();
    for (const axis of [0, 1, 2]) for (const sign of [-1, 1]) {
      const u = (axis + 1) % 3, v = (axis + 2) % 3;
      for (let layer = 0; layer < size[axis]; layer++) {
        const adjacent = layer + sign >= 0 && layer + sign < size[axis];
        const neighbor = sign * stride[axis];
        const color = i => {
          if (voxelOwners[i] !== -1) return -1;
          const owner = adjacent ? voxelOwners[i + neighbor] : -2;
          return owner === -1 ? -1 : owner < 0 ? 0 : 1 + owner;
        };
        for (let row = 0; row < size[v]; row++) {
          const offset = layer * stride[axis] + row * stride[v];
          let start = 0;
          while (start < size[u]) {
            const bucket = color(offset + start * stride[u]);
            if (bucket < 0) { start++; continue; }
            let end = start + 1;
            while (end < size[u] && color(offset + end * stride[u]) === bucket) end++;
            const corner = (a, b) => {
              const point = [];
              point[axis] = layer + (sign > 0 ? 1 : 0); point[u] = a; point[v] = b;
              return setupToModel(voxels.reference, point.map((q, k) => voxels.lo[k] + q * voxels.cell[k]));
            };
            const a = corner(start, row), b = corner(end, row), c = corner(end, row + 1), d = corner(start, row + 1);
            if (!facesByColor.has(bucket)) facesByColor.set(bucket, []);
            if (sign > 0) facesByColor.get(bucket).push([a, b, c], [a, c, d]);
            else facesByColor.get(bucket).push([a, d, c], [a, c, b]);
            start = end;
          }
        }
      }
    }
    voxelMesh = [...facesByColor].map(([i, triangles_mm]) => ({
      id: "voxel-stock-" + i, surface: "stock", rgb: i ? methods.colors[i - 1] : blankColor, triangles_mm,
    }));
    return voxelMesh;
  }

  // Material removed at each trace step, from the core's stock replay.
  const removedAt = new Float64Array(trace.length);
  if (stock) {
    const scratch = new Float64Array(grid.nx * grid.ny).fill(grid.hi[2]), area = grid.dx * grid.dy;
    for (const [step, , delta] of stock.frames) {
      let v = 0;
      for (let i = 0; i < delta.length; i += 2) { v += Math.max(0, scratch[delta[i]] - delta[i + 1]) * area; scratch[delta[i]] = delta[i + 1]; }
      if (Math.ceil(step) < removedAt.length) removedAt[Math.ceil(step)] += v;
    }
  }
  const peerRemoval = plan.schedule && new Float64Array(trace.length);
  if (voxels) voxels.frames.forEach(([step,gone],i)=>{
    const volume=gone.length*voxels.cellVolume;
    removedAt[step]+=volume;
    if(peerRemoval && voxels.cuts[voxels.eventPasses[i]].channel===2)peerRemoval[step]+=volume;
  });
  const categoriesOf = new Map([...reports].map(([id, r]) => [id, toolpathCategories(r.plan?.moves ?? [])]));

  // Initial step: feature tree jump target > saved step for this part > 0 (start of cut).
  let initialStep = 0;
  if (twinJumpOp) {
    const idx = trace.findIndex(m => m.op === twinJumpOp || m.peer?.op === twinJumpOp);
    if (idx >= 0) initialStep = idx;
    twinJumpOp = null;
  } else {
    const saved = twinState.get(part);
    if (saved?.ticket === partTicket) initialStep = Math.min(trace.length - 1, Math.max(0, saved.step));
  }

  // Playback modes share the transport below the viewport.
  const modes = el("div", undefined, "stage-tabs twin-modes");
  modes.setAttribute("role", "tablist");
  modes.setAttribute("aria-label", "模擬模式");
  for (const [detail, title] of [[false, "連續播放"], [true, "逐條細節"]]) {
    const b = el("button", title, "stage-tab");
    b.type = "button"; b.setAttribute("role", "tab"); b.setAttribute("aria-selected", String(twinDetail === detail));
    b.onclick = () => {
      if (twinDetail === detail) return;
      twinDetail = detail; stop();
      if (detail && Number(slider.value) >= trace.length - 1) {
        slider.value = passes.find(p => p.path !== null)?.first ?? 0;
      }
      syncMode(); paint(0, true);
      if(detail){
        host.closest(".sim-workbench")?.querySelector('[data-pane="right"][aria-pressed="false"]')?.click();
        details.scrollIntoView({block:"nearest"});
      }
    };
    modes.append(b);
  }
  host.append(modes);

  const bar = el("div", undefined, "twin-controls");
  host.append(bar);
  const go = n => { stop(); slider.value = Math.max(0, Math.min(trace.length - 1, n)); paint(0, true); };
  const btn = (label, title, fn, cls = "twin-step") => {
    const b = el("button", label, cls);
    b.type = "button"; b.title = title; b.setAttribute("aria-label", title);
    b.onclick = fn;
    return b;
  };
  const jumpStart = btn("⏮", "跳至起點", () => go(0));
  const stepPrev = btn("◀", "上一步", () => go(Number(slider.value) - 1));
  const play = el("button", "播放", "primary");
  play.type = "button";
  const stepNext = btn("▶", "下一步", () => go(Number(slider.value) + 1));
  const jumpEnd = btn("⏭", "跳至完工", () => go(trace.length - 1));

  const opSelect = el("select");
  opSelect.className = "twin-op-select";
  opSelect.setAttribute("aria-label", "跳至工序");
  opSegments.forEach((seg, i) => {
    const peer=trace[seg.first].peer;
    const opt = el("option", (i + 1) + " · " + seg.op + " · " + seg.tool+(peer?" + "+peer.op+" · "+peer.tool:""));
    opt.value = String(i);
    uiVerbatim(opt);
    opSelect.append(opt);
  });
  opSelect.onchange = () => {
    const seg = opSegments[Number(opSelect.value)];
    if (seg) go(seg.first);
  };

  const speed = el("select");
  choices(speed, {"0.25": "0.25×", "0.5": "0.5×", 1: "1×", 2: "2×", 4: "4×", 16: "16×", 64: "64×"}, "4");
  speed.setAttribute("aria-label", "播放速度");
  const resume=twinState.get(part);
  if(resume?.ticket===partTicket && resume.speed)speed.value=resume.speed;
  speed.onchange=()=>{const state=twinState.get(part);if(state)state.speed=speed.value;};
  const readout = el("output", undefined, "twin-readout");
  bar.append(jumpStart, stepPrev, play, stepNext, jumpEnd, opSelect, speed, readout);

  // Timeline slider + operation/collision marker track.
  const timeline = el("div", undefined, "twin-timeline");
  const slider = el("input");
  slider.type = "range"; slider.min = 0; slider.max = Math.max(0, trace.length - 1); slider.value = initialStep;
  slider.setAttribute("aria-label", "模擬刀位");
  const track = el("div", undefined, "twin-track");
  const denom = Math.max(1, trace.length - 1);
  opSegments.forEach(seg => {
    const chip = el("button", undefined, "twin-track-seg");
    chip.type = "button";
    const leftPct = (seg.first / trace.length) * 100;
    const widthPct = (seg.last - seg.first + 1) / trace.length * 100;
    const rgb = methods.color(seg.op);
    chip.style.left = leftPct + "%";
    chip.style.width = widthPct + "%";
    chip.style.background = "rgb(" + rgb.join(",") + ")";
    chip.title = seg.op + " (" + seg.tool + ") · #" + (seg.first + 1) + "–" + (seg.last + 1);
    chip.setAttribute("aria-label", chip.title);
    chip.onclick = () => go(seg.first);
    track.append(chip);
    const peer=trace[seg.first].peer;
    if(peer){
      const second=chip.cloneNode(false);
      chip.style.height=second.style.height="50%";
      second.style.top="50%";
      second.style.background="rgb("+methods.color(peer.op).join(",")+")";
      second.title="CH2 · "+peer.op+" ("+peer.tool+")";
      second.setAttribute("aria-label",second.title);
      second.onclick=chip.onclick;
      track.append(second);
    }
  });
  const seenIssueSamples = new Set();
  for (const hit of events) {
    if (seenIssueSamples.has(hit.sample)) continue;
    seenIssueSamples.add(hit.sample);
    if (seenIssueSamples.size > 160) break;
    const mark = el("button", undefined, "twin-track-hit");
    mark.type = "button";
    mark.style.left = (hit.sample / denom) * 100 + "%";
    mark.title = hit.op + " · " + issueLabel(hit) + " · " + twinRange(hit);
    mark.setAttribute("aria-label", mark.title);
    mark.onclick = () => inspect(hit);
    track.append(mark);
  }
  timeline.append(slider, track);
  host.append(timeline);

  // The workspace places the timeline and controls after this view.
  const view = el("section", undefined, "twin-view-host");
  host.append(view);

  const hasStock = !!(voxels || grid || turnBlank);
  const hasCadFaces = !!(cad?.faces?.length);
  const currentCadMode = () => !hasCadFaces ? "off" : hasStock ? twinShow.cadWithStock : twinShow.cadNoStock;

  // The WebGL toolbar also hosts visibility and CAD overlays.
  const toggles = el("div", undefined, "twin-toggles");
  host.append(toggles);
  const toggleSpecs = [
    ["machine", millTurn ? "車銑機台構件" : "工作台／虎鉗／治具"],
    ...(millTurn && twin.replay ? [["slowSpindle", "主軸慢轉示意（非實際相位）"]] : []),
    ...(hasHead || hasFixed ? [["head","主軸頭"]] : []),
    ...(illustrateHead && !hasHead && !hasFixed ? [["head","主軸示意"]] : []),
    ["holder", "刀把"],
    ...(hasStock ? [["stock", millTurn && !voxels ? "初始毛坯" : "切削後毛坯"]] : []),
    ["path", "刀路"],
  ];
  for (const [k, title] of toggleSpecs) {
    const l = el("label"), c = el("input");
    c.type = "checkbox"; c.checked = twinShow[k];
    c.onchange = () => { twinShow[k] = c.checked; paint(lastAlpha, true); };
    l.append(c, el("span", title));
    toggles.append(l);
  }
  if (hasCadFaces) {
    const l = el("label", "目標 CAD"), sel = el("select");
    l.className = "twin-cad-mode";
    choices(sel, {off: "隱藏", ghost: "半透明疊加", wire: "線框輪廓", solid: "實體"}, currentCadMode());
    sel.setAttribute("aria-label", "目標 CAD");
    sel.title = uiText("顯示 CAD 模型與切削毛坯對比");
    sel.onchange = () => {
      if (hasStock) twinShow.cadWithStock = sel.value;
      else twinShow.cadNoStock = sel.value;
      paint(0, true);
    };
    l.append(sel);
    toggles.append(l);
  }
  if (twin.replay?.milling_replay && voxels) {
    const save = el("button", "匯出目前三維剩料");
    save.onclick = () => {
      applyVoxels(Number(slider.value));
      const occupied = [];
      for (let i = 0; i < voxelOwners.length;) {
        if (voxelOwners[i] !== -1) { i++; continue; }
        const start = i++;
        while (i < voxelOwners.length && voxelOwners[i] === -1) i++;
        occupied.push(start, i);
      }
      const snapshot = {...twin.replay.milling_replay.initial, occupied};
      downloadText(part.name + ".stock.json", JSON.stringify(snapshot), "application/json");
    };
    toggles.append(save);
  }

  // Detailed moves use the inspector so their length never shifts the viewport.
  const stepper = el("div", undefined, "twin-stepper"), passSelect = el("select"), details = el("dl", undefined, "twin-details");
  passSelect.setAttribute("aria-label", "選擇刀路");
  choices(passSelect, Object.fromEntries(passes.map((p, i) => [i, "#" + (i + 1) + " · " + p.op + (p.path === null ? " · " + uiText("機台移動") : " · " + uiText("路徑") + " " + p.path) + " · " + p.tool])), "0");
  for (const o of passSelect.options) uiVerbatim(o);
  const stepButton = (label, title, fn) => { const b = el("button", label, "twin-step"); b.type = "button"; b.title = title; b.setAttribute("aria-label", title); b.onclick = fn; stepper.append(b); return b; };
  stepButton("⏮", "上一條刀路", () => { const n = Number(slider.value), p = passes[passOf[n]]; go(n > p.first ? p.first : passes[Math.max(0, passOf[n] - 1)].first); });
  const playPass = stepButton(uiText("播放此條"), uiText("播放此條刀路"), () => {
    if (playing) { stop(); return; }
    const p = passes[passOf[Number(slider.value)]];
    if (Number(slider.value) >= p.last) slider.value = p.first;
    passEnd = p.last; playingPassOnly = true; playing = true; last = 0;
    play.textContent = uiText("暫停"); playPass.textContent = uiText("暫停");
    frameRequest = requestAnimationFrame(tick);
  });
  stepButton(uiText("完成此條"), uiText("直接顯示此條刀路完成結果"), () => go(passes[passOf[Number(slider.value)]].last));
  stepButton("⏭", "下一條刀路", () => go(passes[Math.min(passes.length - 1, passOf[Number(slider.value)] + 1)].first));
  passSelect.onchange = () => go(passes[Number(passSelect.value)].first);
  stepper.append(passSelect);
  host.append(stepper);
  const feedLimit = Math.min(part.machine.linear_rate, part.machine.max_cutting_feed_mm_min ?? Infinity);
  const feedNumber = f => String(Number(f.toFixed(7)));
  // The trace points back to the final move list, after clipping, fixture
  // routing and splitting. Entry and lead overrides are not corner slowdowns.
  const cornerSteps = [];
  const cornerReports = plan.operations.filter(r => r.plan?.corner_slowdown?.slowed_segments);
  const isCorner = m => m?.kind === "cut" && reports.get(m.op)?.plan?.moves?.[m.source]?.segment_role === "corner";
  if (cornerReports.length && !twin.foreign) {
    for (let i = 0; i < trace.length; i++) if (isCorner(trace[i])) cornerSteps.push(i);
    if (cornerSteps.length) {
      const info = el("div", undefined, "row");
      const count = cornerReports.reduce((n,r) => n + r.plan.corner_slowdown.corners, 0);
      info.append(el("strong", uiText("轉角減速 · {count} 處，{segments} 段", {count, segments:cornerSteps.length})));
      projectButton(info, "下一段轉角減速", () => {
        const current = Number(slider.value);
        if (!twinDetail) modes.lastElementChild.click();
        go(cornerSteps.find(index => index > current) ?? cornerSteps[0]);
        details.scrollIntoView({block:"nearest"});
      });
      side.append(info);
    }
  }
  side.append(details);
  if(voxels?.cuts?.length){
    const cuts=el("details",undefined,"chuck-passes");
    cuts.append(el("summary","逐刀去料量"));
    cuts.ontoggle=()=>{
      if(!cuts.open||cuts.childElementCount>1)return;
      for(const cut of voxels.cuts){
        const swatch=el("i",undefined,"twin-swatch");
        swatch.style.background="rgb("+methods.color(cut.operation).join(",")+")";
        const b=projectButton(cuts,"",()=>go(cut.last_step));
        b.append(swatch,uiVerbatim(el("span",(cut.channel?"CH"+cut.channel+" · ":"")+cut.operation+" · "+cut.tool+" · #"+(cut.path+1))),el("span",cut.removed_mm3.toFixed(2)+" mm³"));
      }
    };
    side.append(cuts);
  }
  host.tabIndex = -1;
  host.addEventListener("keydown", e => {
    if (/INPUT|SELECT|TEXTAREA/.test(e.target.tagName)) return;
    if (e.key === " " && e.target === host) { e.preventDefault(); play.click(); }
    else if (e.key === "ArrowRight") { e.preventDefault(); go(Number(slider.value) + (e.shiftKey ? 10 : 1)); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); go(Number(slider.value) - (e.shiftKey ? 10 : 1)); }
    else if (e.key === "Home") { e.preventDefault(); go(0); }
    else if (e.key === "End") { e.preventDefault(); go(trace.length - 1); }
  });

  let passEnd = trace.length - 1, playingPassOnly = false;
  function syncMode() {
    stepper.hidden = details.hidden = !twinDetail;
    for (const b of modes.children) b.setAttribute("aria-selected", String((b === modes.children[1]) === twinDetail));
  }
  function showDetails(n) {
    const m = trace[n], p = passes[passOf[n]], r = reports.get(m.op), moves = r?.plan?.moves ?? [], s = setupOf(r?.setup);
    const mv = moves[m.source], prev = trace[n - 1], pmv = prev && prev.op === m.op ? moves[prev.source] : null;
    const cat = mv && m.source > 0 ? categoriesOf.get(m.op)?.[m.source] : null, kind = toolpathKinds.find(k => k[0] === cat);
    const fmt3 = v => v.map(x => x.toFixed(3)).join(", ");
    const len = mv && pmv ? Math.hypot(...mv.xyz.map((v, i) => v - pmv.xyz[i])) : 0;
    const job = r?.job ?? {}, corner = isCorner(m), sync = m.spindle_sync;
    const programmed = sync ? sync.nominal_rpm * sync.lead_mm :
      m.feed_mm_min > 0 ? m.feed_mm_min : m.kind === "entry" ? job.entry_feed_mm_min :
      m.kind === "cut" ? job.feed_mm_min : 0;
    // External G-code is interpreted verbatim. Never mask an over-limit F
    // from the imported program by displaying the project's capped value.
    const feed = twin.foreign || sync ? programmed : Math.min(programmed, feedLimit);
    const seconds = m.motion_s ?? (len && feed > 0 ? len / feed * 60 : 0);
    let removed = 0, removedSoFar = 0;
    for (let i = p.first; i <= p.last; i++) {
      removed += removedAt[i];
      if (i <= n) removedSoFar += removedAt[i];
    }
    const hits = issuesAt.get(n);
    details.replaceChildren();
    const row = (title, value, cls) => { const dt = el("dt", title), dd = el("dd"); if (typeof value === "string") dd.append(uiVerbatim(el("span", value))); else dd.append(value); if (cls) dd.className = cls; details.append(dt, dd); };
    row("刀路", "#" + (passOf[n] + 1) + " / " + passes.length + " · " + m.op + (p.path === null ? "" : " · " + uiText("路徑") + " " + p.path) + " · " + uiText("刀位") + " " + (p.first + 1) + "–" + (p.last + 1));
    row("刀位", (n + 1) + " / " + trace.length + " · " + uiText("此條第") + " " + (n - p.first + 1) + " / " + (p.last - p.first + 1));
    if(m.peer){
      for(const [i,lane] of [m,m.peer].entries()){
        const tool=tools.get(lane.tool), from=i?prev?.peer:prev;
        const volume=i?peerRemoval[n]:removedAt[n]-peerRemoval[n];
        row("CH"+(i+1),lane.op+" · "+lane.tool+" · Ø"+tool.diameter_mm+" · "+twinMotionName(lane.kind));
        row("刀具安裝側",uiText(TOOL_MOUNTS[lane.front?"front":"rear"])+" · "+uiText(TOOL_HANDS[toolOrientation(tool).handedness]));
        if(isLive(tool))row("刀具方向",liveDirection(tool,lane.front));
        if(from?.op===lane.op)row("起點",fmt3(from.q.slice(0,3)));
        row("終點",fmt3(lane.q.slice(0,3)));
        row("此段去料量",voxels?volume.toFixed(3)+" mm³":uiText("未計算"));
      }
      row("干涉",hits?hits.map(issueLabel).join("、"):uiText("無"),hits?"hit":"ok");
      passSelect.value=String(passOf[n]);
      return;
    }
    const moveCell = el("span");
    if (kind) { const sw = el("i", undefined, "twin-swatch"); sw.style.background = toolpathColor(kind[0]); moveCell.append(sw, el("span", kind[1])); }
    else moveCell.append(uiVerbatim(el("span", twinMotionName(m.kind))));
    row("移動類型", moveCell);
    row("刀具", m.tool + (tools.get(m.tool) ? " · Ø" + tools.get(m.tool).diameter_mm + " mm" : ""));
    if (millTurn) {
      const dir = toolOrientation(tools.get(m.tool));
      row("刀具安裝側",uiText(TOOL_MOUNTS[dir.mount_side]));
      row("刀具方向",uiText(TOOL_HANDS[dir.handedness]));
    }
    if (pmv) row("起點", fmt3(pmv.xyz) + " (" + s.id + ")");
    if (mv) row("終點", fmt3(mv.xyz) + " (" + s.id + ")");
    if (len) row("長度", len.toFixed(3) + " mm");
    row("進給", (feed > 0 ? feedNumber(feed) + " mm/min" : uiText("快速移動")) +
      (seconds > 0 ? " · " + seconds.toFixed(3) + " s" : ""));
    const requested = corner ? job.feed_mm_min : programmed;
    if (!twin.foreign && !sync && requested > feedLimit)
      row("機台進給上限", feedNumber(requested) + " → " + feedNumber(feedLimit) + " mm/min");
    if (corner) {
      const base = r.plan.corner_slowdown.nominal_feed_mm_min;
      row("轉角減速", feedNumber(base) + " → " + feedNumber(feed) + " mm/min · " +
        uiText("降幅 {n}%", {n:Number((100 * (1 - feed / base)).toFixed(1))}));
    }
    if (stock || voxels) row("此條去料（目前／全程）", removedSoFar.toFixed(3) + " / " + removed.toFixed(3) + " mm³");
    if (m.spindle_sync) {
      const sync = m.spindle_sync;
      row("主軸同步（程式估計）", sync.signed_revolutions.toFixed(3) + " rev · K" + sync.lead_mm + " mm/rev · S" + sync.nominal_rpm + " rpm");
    }
    if (m.nc_auxiliary?.length) row("NC 程式動作", m.nc_auxiliary.map(
      action => "#" + action.line + " " + action.words.map(([letter, value]) => letter + value).join(" "),
    ).join(" · "));
    row("干涉", hits ? hits.map(issueLabel).join("、") : uiText("無"), hits ? "hit" : "ok");
    passSelect.value = String(passOf[n]);
  }

  // Work frame bounds for HUD & WebGL stage.
  const twinCad = {kind: "exact_stock", sha256: cad?.sha256, deflection_mm: cad?.deflection_mm ?? 0.05, faces: [], edges: cad?.edges ?? []};
  const initial = [...statics];
  if (voxels) initial.push(twinBox("stock",voxels.lo,voxels.hi,blankColor,p=>setupToModel(voxels.reference,p)));
  else if (turnBlank) initial.push(turnBlank);
  else if (grid) initial.push(twinBox("stock", grid.lo, grid.hi, blankColor, p => setupToModel(stockFrame, p)));
  else if (cad) initial.push(...cad.faces);
  twinCad.frameFaces = turnBlank ? [turnBlank] : cad ? cad.faces : initial.slice(statics.length);
  if (!twinCad.frameFaces.length) twinCad.frameFaces = [twinBox("bounds",...focusExtent,blankColor)];
  cadActiveSetup = work.id;

  const toLocalWork = p => work.model_axes.map(a =>
    a[0] * (p[0] - work.model_origin_mm[0]) + a[1] * (p[1] - work.model_origin_mm[1]) + a[2] * (p[2] - work.model_origin_mm[2])
  );
  const localLo = [Infinity, Infinity, Infinity], localHi = [-Infinity, -Infinity, -Infinity];
  for (const f of twinCad.frameFaces) for (const tri of f.triangles_mm) for (const p of tri) {
    const q = toLocalWork(p);
    for (let k = 0; k < 3; k++) { localLo[k] = Math.min(localLo[k], q[k]); localHi[k] = Math.max(localHi[k], q[k]); }
  }

  // Try Three.js WebGL stage first; fall back to cadPicker if WebGL is unavailable.
  cancelView();
  const toolGeometries = part.tools.map(tool => ({
    id: tool.id,
    cutterTriangles: twinCutter(tool, [0, 0, 0], machineAxes, [222, 186, 102]).triangles_mm,
    headTriangles: headFaces(tool,[0,0,0],machineAxes).flatMap(s=>s.triangles_mm),
    holderTriangles: twinRevolve(tool.id + "-holder", [0, 0, 0], machineAxes, holderProfile(tool), [150, 158, 170]).triangles_mm,
  }));
  const staticParts = [
    ...statics,
    ...(plan.schedule?statics.filter(b=>b.frame==="spindle").map(b=>({...b,frame:"peerSlide"})):[]),
    ...(turnBlank ? [{...turnBlank, kind: "blank"}] : []),
  ];
  const focus = [ [Infinity, Infinity, Infinity], [-Infinity, -Infinity, -Infinity] ];
  if(arm)for(const p of arm.path_mm)for(const corner of [arm.min_mm,arm.max_mm])
    growInto(focus,corner.map((v,k)=>v+p[k]));
  {
    if(millTurn)for(const solid of statics){
      if(!solid.frame)continue;
      const pose=twinFrame(part.machine,solid.frame,trace[initialStep].q);
      for(const triangle of solid.triangles_mm)for(const p of triangle)growInto(focus,pose(p));
    }
    const start = trace[initialStep], transform = workPoint(start.q, setupAt(start));
    for (const x of [focusExtent[0][0], focusExtent[1][0]])
      for (const y of [focusExtent[0][1], focusExtent[1][1]])
        for (const z of [focusExtent[0][2], focusExtent[1][2]]) growInto(focus, transform([x, y, z]));
  }
  // Include the head and its offsets in Fit View, including front stations.
  if(hasHead){
    const seen=new Set();
    for(let i=0;i<trace.length;i++){
      const row=trace[i], tool=tools.get(row.tool);
      if(!tool || seen.has(tool.id) || !tips[i])continue;
      seen.add(tool.id);
      const radial=millTurn && ["live_radial","turn"].includes(tool.role);
      const axes=radial?[machineAxes[1],machineAxes[2],machineAxes[0]]:machineAxes;
      const mount=millTurn && tool.mount_side==="front"?twinFrame(part.machine,"chuck_c",[0,0,0,0,180]):v=>v;
      for(const face of toolHeadFaces(part.machine,tool,tips[i],axes))
        for(const triangle of face.triangles_mm)for(const v of triangle)growInto(focus,mount(v));
    }
  }
  if(plan.schedule){
    const flip=twinFrame(part.machine,"chuck_c",[0,0,0,0,180]);
    const slides=statics.filter(b=>b.frame==="spindle");
    for(const g of plan.schedule.groups.filter(g=>g.second)){
      const m=trace[g.start_step];
      for(const row of [m,m.peer]){
        const mount=row.front?flip:p=>p, tool=tools.get(row.tool);
        const tip=machineTip(row.q), axes=stationToolAxes(tool);
        for(const face of toolHeadFaces(part.machine,tool,tip,axes))
          for(const tri of face.triangles_mm)for(const p of tri)growInto(focus,mount(p));
        const at=twinFrame(part.machine,"spindle",row.q);
        for(const body of slides)for(const tri of body.triangles_mm)for(const p of tri)growInto(focus,mount(at(p)));
      }
    }
  }
  const latheView = millTurn ? {yaw:1.96,alt:.34,roll:-Math.PI/2,zoom:plan.schedule?1.72:hasHead?1.17:1.32,preset:"lathe"} : null;
  const stage = typeof CAM_VIEW !== "undefined" && CAM_VIEW.twinStage ? CAM_VIEW.twinStage(view, {
    el,
    choices,
    uiText,
    latheView,
    camera: cadCameras.get(cad ?? part)?.() ?? latheView,
    projectionMode: cadProjectionMode,
    showFrame: cadShowFrame,
    frame: {label: "G" + work.wcs + " · " + work.id, origin: work.model_origin_mm, axes: work.model_axes},
    localBounds: {lo: localLo, hi: localHi},
    extent: {lo: extent[0], hi: extent[1]},
    focusExtent: {lo: focus[0], hi: focus[1]},
    cadFaces: cad?.faces ?? [],
    cadEdges: cad?.edges ?? [],
    staticParts,
    stockGrid: grid && {nx: grid.nx, ny: grid.ny, bounds_mm: stock.bounds_mm, cell_mm: stock.cell_mm,
      owners: grid.owners, colors: grid.colors, dirty:grid.dirty},
    voxelGrid: voxels && {size:voxels.size, cell:voxels.cell, lo:voxels.lo, owners:voxelOwners,
      turned:millTurn && new Set(plan.operations.filter(op=>["turn_od","turn_id"].includes(op.job.method)).map(op=>methods.index(op.id))),
      turning:millTurn && trace.map((m,i)=>{
        const op=reports.get(m.op);
        if(!i||op?.setup!==voxels.reference.id||!["turn_od","turn_id"].includes(op.job.method))return null;
        const [ox,,oz]=voxels.reference.origin_mm;
        const [x,,z]=trace[i-1].q;
        return {inner:op.job.method==="turn_id", x:x-ox,z:z-oz,dx:m.q[0]-x,dz:m.q[2]-z};
      }),
      colors:[blankColor,...methods.colors],blank:millTurn?part.machine.turn_blank:null},
    stockMatrix: voxels?basisMatrix4(voxels.reference.model_origin_mm,voxels.reference.model_axes):
      stockFrame && basisMatrix4(stockFrame.model_origin_mm, stockFrame.model_axes),
    toolGeometries,
    toolpathKinds,
    toolpathColor,
    toolpathVisible,
    toolpathLegend,
    mountViewCube,
    mountCoordinateAxes,
    cameraProjection,
    isometricAngles: cadIsometricAngles,
    uiRedraw,
    onProjectionChange: mode => { cadProjectionMode = mode; },
    onFrameToggle: checked => { cadShowFrame = checked; },
    labels: {
      canvasAria: "實體模擬" + " " + "面與邊預覽",
      viewAria: "實體模擬" + " " + "視角",
      cursorAria: "游標座標",
      projection: "投影",
      ortho: "等角（平行投影）",
      persp: "透視",
      direction: "方向",
      frameToggle: "座標與尺寸",
      fitView: "適配視角",
      dragHint: "左鍵旋轉，右鍵平移，滾輪縮放。",
      views: {...(millTurn ? {lathe:"車床",...(hasMillingSpindle(part.machine)?{millTurn:"車銑全景"}:{})} : {mill:"銑床全景"}), iso: "等角", top: "俯視", bottom: "仰視", front: "前視", back: "後視", left: "左視", right: "右視"},
    },
  }) : null;

  let read = null;
  if (stage) {
    liveView = stage;
    volume=stage.volume;
    cadCameras.set(cad ?? part, stage);
  } else {
    twinCad.frameFaces = twinCad.frameFaces.map(face => poseFace(face, workPoint(part.machine.park)));
    read = cadPicker(view, twinCad, "view", [], () => {}, cadCameras.get(cad ?? part)?.(), initial);
    cadCameras.set(cad ?? part, read);
  }

  // Issues & chuck section
  const issuesBox = el("div", undefined, "twin-issues");
  side.append(issuesBox);
  function inspect(hit){
    go(hit.sample);
    if(hit.state==="changer_contact")setArmTime(hit.offset_s);
    const row=trace[hit.sample], peer=hit.channel===2;
    const tool=tools.get((peer?row.peer:row)?.tool);
    const key=toolHeadKey(part.machine,tool);
    const head=hit.pair?.[0]===key && tool?toolHeadFocus(part.machine[key],tool,hit.section-1):null;
    stage?.focusContact(head,peer,hit);
  }
  const warnings=el("section",undefined,"sim-events");
  side.prepend(warnings);
  const pause=el("label"), check=el("input");
  check.type="checkbox";check.checked=twinPauseOnHit;
  check.onchange=()=>twinPauseOnHit=check.checked;
  pause.append(check,el("span","遇到干涉自動暫停"));
  warnings.append(el("h3","干涉檢查"),pause);
  for(const id of [...headKeys,...(millTurn?["headstock"]:[])]){
    const spec=part.machine[id],title=spindleTitles[id];
    if(!spindleEnabled(spec))warnings.append(el("p",uiText(title)+" · "+uiText(spec?"已停用，未檢查":"未設定，未檢查"),"sim-unchecked"));
    else warnings.append(el("p",uiText(title)+" · "+uiText("安全間距")+" "+(spec.clearance_mm??0)+" mm"));
  }
  if(plan.schedule)for(const pair of part.dual_channels)
    warnings.append(uiVerbatim(el("p",pair.first+" / "+pair.second+" · "+uiText("通道間隙")+" "+(pair.clearance_mm??0)+" mm")));
  const cov = sim.coverage;
  machineAuditInfo(issuesBox,cov.machine_audit);
  // Scrub the stationary change cycle separately from the machine motion
  // timeline. Changer time never alters the trace or NC line mapping.
  let armTime=0, armSelect, armSlider, armReadout;
  function setArmTime(value) {
    armTime=value;
    armSlider.value=String(value);
    armReadout.textContent=value.toFixed(3)+" s";
    paint();
  }
  function armOffset(n){
    if(!arm)return null;
    if(String(n)!==armSelect.value)return arm.path_mm[0];
    let seconds=armTime;
    for(let i=0;i<arm.segment_s.length;i++){
      const duration=arm.segment_s[i];
      if(seconds<=duration)return arm.path_mm[i].map((v,k)=>v+(arm.path_mm[i+1][k]-v)*seconds/duration);
      seconds-=duration;
    }
    return arm.path_mm[0];
  }
  if(arm){
    armSelect=el("select");
    armSelect.setAttribute("aria-label",uiText("換刀位置"));
    armSelect.append(new Option("—",""));
    for(const event of changer.changes)armSelect.append(new Option(event.op+" · "+event.tool+" · NC "+event.line,event.sample));
    armSelect.onchange=()=>{ if(armSelect.value)go(+armSelect.value); else paint(0,true); };
    armSlider=el("input"); armSlider.type="range"; armSlider.min=0; armSlider.max=changer.cycle_s; armSlider.step="any";
    armSlider.setAttribute("aria-label",uiText("換刀動作時間"));
    armSlider.oninput=()=>{stop();setArmTime(+armSlider.value);};
    armReadout=el("output");
    issuesBox.append(el("h3","換刀臂掃掠"),armSelect,armSlider,armReadout);
  }
  if(events.length){
    let count=0;
    const more=el("button","顯示更多");
    more.type="button";
    more.onclick=()=>{
      more.remove();
      for(const hit of events.slice(count,count+20)){
        const line=hit.line||trace[hit.sample]?.nc_line;
        const where=hit.state==="channel_contact"?uiText("通道間干涉")+" · "+hit.op+" / "+hit.peer_op:
          (hit.channel?"CH"+hit.channel+" · ":"")+hit.op;
        const b=uiVerbatim(el("button",where+" · "+issueLabel(hit)+" · "+twinRange(hit)+(line?" · NC "+line:""),"twin-hit"));
        b.type="button"; b.onclick=()=>inspect(hit);
        warnings.append(b);
      }
      count+=20;
      if(count<events.length)warnings.append(more);
    };
    more.onclick();
  }else warnings.append(el("p",cov.pairs?.length||cov.spindle?"已檢查的配對未發現干涉。":"未配置檢查配對。","editor-hint"));
  if (hasHead || hasFixed) {
    if(!cov.spindle)warnings.append(el("p","目前引擎未檢查主軸頭，請更新引擎。","error"));
    else {
      issuesBox.append(el("h3","主軸頭干涉檢查"));
      if(cov.spindle.truncated)warnings.append(el("p","主軸頭干涉超過顯示上限，僅列出前 1000 筆。","error"));
      if(cov.spindle.inferred)issuesBox.append(el("p","未定義毛坯，檢查範圍由刀路估算。","editor-hint"));
      if(hasHead){
        const targets=cov.spindle.operations.filter(o=>o.head!==null).map(o=>o.target);
        if(targets.includes("stock"))issuesBox.append(el("p","依初始毛坯包絡保守檢查，已切除的區域仍可能警示。","editor-hint"));
        if(targets.includes("workpiece"))issuesBox.append(el("p","以工件三角網格檢查主軸頭。","editor-hint"));
        if(targets.includes(null))warnings.append(el("p","部分工序沒有毛坯或工件網格，未檢查主軸頭與工件。","error"));
      }
    }
  }
  issuesBox.append(el("p", uiText("已檢查配對：") + (cov.pairs.map(p => p.join(" / ")).join("、") || uiText("未配置")) + (twin.stockError ? " · " + uiText("無法計算去料：") + twin.stockError : ""), "editor-hint"));
  if (twin.replay?.gcode) gcodeFindings(issuesBox, twin.replay.gcode, trace, sample => { slider.value = sample; stop(); paint(); });
  const ms = sim.mesh_stock;
  if (sim.mesh_stock_error) issuesBox.append(el("p", uiText("無法比對設計：") + sim.mesh_stock_error, "editor-hint"));
  if (ms) {
    // Z-map stock against the design: a large cached STL at full resolution, or the CAD faces.
    const mm = v => v.toFixed(3);
    issuesBox.append(el("h3", cad?.mesh ? "大型 STL 剩料與過切" : "Z-map 剩料與過切"));
    issuesBox.append(el("p", uiText("Z-map {nx} × {ny} 格，格距 {pitch} mm。平均殘料 {mean} mm，最大 {max} mm。", {nx: ms.grid[0], ny: ms.grid[1], pitch: mm(ms.pitch_mm), mean: mm(ms.mean_remaining_mm), max: mm(ms.max_remaining_mm)}), "editor-hint"));
    issuesBox.append(ms.gouge_cells
      ? el("p", uiText("過切 {cells} 格，最深 {depth} mm，位於 X{x} Y{y}。", {cells: ms.gouge_cells, depth: mm(ms.gouge_max_mm), x: mm(ms.gouge_worst_mm[0]), y: mm(ms.gouge_worst_mm[1])}), "twin-hit")
      : el("p", "完整網格上未偵測到過切。", "twin-ok"));
    if (ms.rapid_into_stock) issuesBox.append(el("p", uiText("快速移動切入材料：{op} · #{sample}", {...ms.rapid_into_stock,sample:ms.rapid_into_stock.sample+1}), "twin-hit"));
    if (ms.skipped.length) issuesBox.append(el("p", uiText("未模擬的工序：{ops}", {ops: ms.skipped.map(s => s.op).join("、")}), "editor-hint"));
  }
  if (cov.fixture_clearance_bodies?.length && part.scene_objects?.some(o => o.role === "fixture")) {
    issuesBox.append(el("p", uiText("已對場景治具檢查的機件：{bodies}", {bodies: cov.fixture_clearance_bodies.join("、")}), "editor-hint"));
  }
  let drawChuckSection = null;
  if (twin.replay?.chuck_replay && voxels) {
    const [nx, ny, nz] = voxels.size;
    drawChuckSection = chuckStockSection(issuesBox, twin.replay.chuck_replay, (z, y) => {
      const begin = ((nz - 1 - z) * ny + y) * nx, spans = [];
      let x = 0;
      while (x < nx) {
        if (voxelOwners[begin + x] !== -1) { x++; continue; }
        const start = x++;
        while (x < nx && voxelOwners[begin + x] === -1) x++;
        spans.push(start, x);
      }
      return spans;
    });
  } else if (sim.chuck_stock) chuckStockSection(issuesBox, sim.chuck_stock);

  const workTips = rotary ? trace.map((m, i) => {
    const setup = setupAt(m), unrotate = twinFrame(part.machine, rotaryTableFrame(part), m.q, true);
    return setupToModel(setup, unrotate(tips[i]).map((v, k) => v - setup.origin_mm[k]));
  }) : [];
  const peerTips = plan.schedule && trace.map(m=>{
    if(!m.peer)return null;
    const setup=setupAt(m), q=m.peer.q.slice();
    q[4]-=180;
    const point=twinFrame(part.machine,"chuck_c",q,true)(machineTip(m.peer.q));
    return setupToModel(setup,point.map((v,k)=>v-setup.origin_mm[k]));
  });
  const axisIndices = part.machine.model === "xz" ? [0,2] : part.machine.model === "xzc" ? [0,2,4] : millTurn ? [0, 1, 2, 4] : part.machine.model === "xyza" ? [0, 1, 2, 3] :
    rotary ? [0, 1, 2, 3, 4] : [0, 1, 2];
  const showTelemetry = telemetryPanel(side, trace, axisIndices, (q, move) => {
    const setup = setupAt(move);
    return rotaryToolTipInSetup(part,setup,q);
  });

  // A track is immutable in work coordinates. The WebGL renderer packs it
  // once, then only its visible line ranges change while scrubbing.
  let pathTrack;
  function trackAt(m) {
    const id = rotary ? null : m.op;
    if (pathTrack?.id === id) return pathTrack;
    const groups = [];
    if (rotary) {
      for (const g of plan.schedule?.groups ?? [{start_step:0,end_step:trace.length-1}]) {
        const start=g.start_step, end=g.end_step;
        const lanes=(g.second ? [false,true] : [false]).map(second=>{
          const points=(second?peerTips:workTips).slice(start,end+1);
          const categories=toolpathCategories(points.map((xyz,i)=>{
            const row=trace[start+i];
            return {xyz,kind:(second?row.peer:row).kind};
          }));
          return {points,categories};
        });
        groups.push({start,lanes});
      }
    } else {
      const r=reports.get(id), setup=setupOf(r?.setup);
      const points=(r?.plan?.moves??[]).map(move=>setupToModel(setup,move.xyz));
      groups.push({start:0,lanes:[{points,categories:categoriesOf.get(id)??[]}]});
    }
    pathTrack={id,groups};
    return pathTrack;
  }
  function pathSegmentsAt(n) {
    const m = trace[n];
    if (!twinShow.path || !m) return [];
    if (rotary) {
      const p = passes[passOf[n]], start = twinDetail ? Math.max(0, p.first - 1) : 0;
      if(stage)return n>start ? [{track:trackAt(m),from:start+1,to:n+1,alpha:1}] : [];
      if(plan.schedule){
        const segments=[];
        for(const g of plan.schedule.groups){
          const a=Math.max(start,g.start_step), b=Math.min(n,g.end_step);
          if(b<=a)continue;
          for(const second of g.second?[false,true]:[false]){
            const points=(second?peerTips:workTips).slice(a,b+1);
            const samples=trace.slice(a,b+1).map((r,i)=>({kind:(second?r.peer:r).kind,xyz:points[i]}));
            segments.push({points,categories:toolpathCategories(samples)});
          }
        }
        return segments;
      }
      const pts = workTips.slice(start, n + 1);
      if (pts.length <= 1) return [];
      return [{
        points: pts,
        categories: toolpathCategories(trace.slice(start, n + 1).map((sample, i) => ({kind: sample.kind, xyz: pts[i]}))),
      }];
    }
    const r = reports.get(m.op), s = setupOf(r?.setup), moves = r?.plan?.moves ?? [], cats = categoriesOf.get(m.op) ?? [];
    const upto = m.source >= 0 ? m.source + 1 : 0;
    const piece = (a, b, alpha) => {
      if (b - a < 2) return null;
      if(stage)return {track:trackAt(m),from:a+1,to:b,alpha};
      return {points: moves.slice(a, b).map(v => setupToModel(s, v.xyz)), categories: [null, ...cats.slice(a + 1, b)], alpha};
    };
    if (twinDetail) {
      const p = passes[passOf[n]], first = trace[p.first].source, last = trace[p.last].source;
      const start = Math.max(0, first >= 0 ? first - 1 : 0);
      return [piece(0, start + 1, 0.18), piece(start, upto, 1), last >= 0 ? piece(Math.max(start, upto - 1), last + 1, 0.35) : null].filter(Boolean);
    }
    const segs = [piece(0, upto, 1)];
    if (upto < moves.length) segs.push(piece(Math.max(0, upto - 1), moves.length, 0.2));
    return segs.filter(Boolean);
  }

  const spindleStart = new Map();
  if(millTurn)for(const m of trace)if(m.kind==="begin")spindleStart.set(m.op,m.elapsed_motion_s);
  let lastStep = -1, lastStateKey = "", lastAlpha = 0, readoutPrefix = "";
  function paint(alpha = 0, force = false) {
    const n = Number(slider.value), m = trace[n];
    const stepChanged = force || n !== lastStep;
    const cadMode = currentCadMode();
    const stateKey = n + "|" + twinDetail + "|" + twinShow.machine + "|" + twinShow.holder + "|" + twinShow.stock + "|" + twinShow.path + "|" + cadMode;
    const stateChanged = force || stateKey !== lastStateKey;

    if (stepChanged) {
      lastStep = n;
      twinState.set(part, {ticket: partTicket, step: n, nc:twin.nc, foreign:twin.foreign, stop, speed:speed.value, tool:m?.tool});
      if (twinDetail && m) showDetails(n);
      showTelemetry(n);
      const opIdx = opSegments.findIndex(seg => n >= seg.first && n <= seg.last);
      if (opIdx >= 0) opSelect.value = String(opIdx);
      const hits = issuesAt.get(n);
      if(arm){
        armSelect.value=String(n);
        armSlider.disabled=!armSelect.value;
        armTime=hits?.find(h=>h.state==="changer_contact")?.offset_s??0;
        armSlider.value=String(armTime);
        armReadout.textContent=armSlider.disabled?"—":armTime.toFixed(3)+" s";
      }
      const method=reports.get(m?.op)?.job?.method;
      const tool=tools.get(m?.tool);
      readoutPrefix=[m?.op,method && uiText(treeMethodSpec(method)?.label??method),m?.tool,tool?.diameter_mm && "Ø"+tool.diameter_mm,m&&twinMotionName(m.kind)].filter(Boolean).join(" · ");
      if(millTurn && tool){
        const dir=toolOrientation(tool);
        const headKey=toolHeadKey(part.machine,tool);
        if(isLive(tool))readoutPrefix+=" · "+liveDirection(tool,m.front??dir.mount_side==="front");
        if(Object.hasOwn(millingHeads,headKey))readoutPrefix+=" · "+uiText(spindleTitles[headKey]);
        readoutPrefix+="\n"+uiText("刀塔工位")+" "+tool.slot+" · "+uiText(TOOL_MOUNTS[dir.mount_side])+" · "+uiText(TOOL_HANDS[dir.handedness]);
      }
      if(hits)readoutPrefix+="\n⚠ "+hits.map(issueLabel).join("、");
      readout.classList.toggle("hit", !!hits);
    }

    // Interpolate pose between n and n+1 during smooth playback within the same op/tool.
    const nextM = trace[n + 1];
    const canInterp = alpha > 0 && nextM && m && nextM.op === m.op && nextM.tool === m.tool &&
      nextM.peer?.op===m.peer?.op && nextM.peer?.tool===m.peer?.tool;
    lastAlpha = canInterp ? alpha : 0;
    const position = n + lastAlpha;
    if (twinShow.stock && grid) applyStock(position);
    if (voxels && (twinShow.stock || drawChuckSection)) {
      const before = voxelFrame;
      applyVoxels(position);
      if (drawChuckSection && (stepChanged || before !== voxelFrame)) drawChuckSection();
    }
    const qInterp = canInterp ? m.q.map((v, i) => v + alpha * (nextM.q[i] - v)) : m?.q;

    const peer=m?.peer, peerTool=tools.get(peer?.tool);
    const peerQ=peer && canInterp ? peer.q.map((v,i)=>v+alpha*(nextM.peer.q[i]-v)) : peer?.q;
    if (m && (stepChanged || canInterp || !alpha)) {
      const axes = axisIndices.map(i => "XYZAC"[i]+qInterp[i].toFixed(3)).join(" ");
      const seconds = m.elapsed_motion_s + (canInterp ? alpha*nextM.motion_s : 0);
      let status=readoutPrefix+"\n"+axes;
      const active=canInterp?nextM:m;
      if(cornerSteps.length && isCorner(active))
        status+="\n"+uiText("轉角減速")+" · F"+feedNumber(active.feed_mm_min)+" mm/min";
      if(peer){
        const lane=(id,row,q,kind)=>{
          const tool=tools.get(row.tool);
          const role=isLive(tool)?" · "+liveDirection(tool,row.front):"";
          return "CH"+id+" · "+row.op+" · "+row.tool+role+" · "+uiText(TOOL_MOUNTS[row.front?"front":"rear"])+" · "+twinMotionName(kind)+" · "+row.rpm+" rpm\n"+
            axisIndices.filter(i=>i!==4||!m.work_rpm).map(i=>"XYZAC"[i]+q[i].toFixed(3)).join(" ");
        };
        status=lane(1,m,qInterp,canInterp?nextM.kind:m.kind)+"\n"+lane(2,peer,peerQ,canInterp?nextM.peer.kind:peer.kind);
        if(issuesAt.has(n))status+="\n⚠ "+issuesAt.get(n).map(issueLabel).join("、");
      }
      readout.textContent = status+"\n"+(n+1)+" / "+trace.length+(twin.replay ? (active.nc_line ? " · NC "+active.nc_line : "")+" · "+seconds.toFixed(3)+" s" : "");
    }
    // The optional slow spindle only changes the rendered pose. Commanded C and the NC trace stay untouched.
    let poseQ=qInterp;
    if(millTurn && twin.replay && twinShow.slowSpindle && tools.get(m.tool)?.role==="turn" && m.kind!=="park"){
      const job=reports.get(m.op).job;
      const seconds=m.elapsed_motion_s-spindleStart.get(m.op)+(canInterp?alpha*nextM.motion_s:0);
      poseQ=qInterp.slice();
      const reverse = job.parameters.hand ? job.parameters.hand==="left" : tools.get(m.tool).mount_side==="front";
      poseQ[4]+=(reverse?-1:1)*seconds*Math.min(72,job.spindle_rpm*6);
    }
    // Draw the front station opposite the rear station. Keep work and tool
    // in the same frame, without changing programmed radii or commanded C.
    const front = millTurn && (m?.front ?? (tools.get(m?.tool)?.mount_side === "front"));
    const halfTurn = [0,0,0,0,180];
    const hits=channelHits(n,1), secondHits=peer?channelHits(n,2):null;
    const primaryBodies=bodyHits(hits,secondHits), peerBodies=peer?bodyHits(secondHits):null;
    if (stage) {
      const mount = front ? frameMatrix4(part.machine,"chuck_c",halfTurn) : null;
      const mounted = matrix => mount ? mulMatrix4(mount,matrix) : matrix;
      const s = setupAt(m);
      const tool = tools.get(m?.tool);
      const radial = tool?.role === "live_radial" || tool?.role === "turn";
      const axes = millTurn && radial ? [machineAxes[1], machineAxes[2], machineAxes[0]] : machineAxes;
      const tip = m ? machineTip(qInterp) : [0,0,0];

      const toolHit = hits.has("shank") || hits.has("ball") || hits.has("tool");
      const holderHit = hits.has("holder");

      let workMatrix = null, machineMatrices = null;
      if (m) {
        workMatrix = mounted(mulMatrix4(frameMatrix4(part.machine, rotaryTableFrame(part), poseQ), modelToMachineMatrix4(s)));
        machineMatrices = new Map();
        if(arm)machineMatrices.set("tool_changer",basisMatrix4(armOffset(n),machineAxes));
        for (const b of statics) {
          if (b.frame && !machineMatrices.has(b.frame)) machineMatrices.set(b.frame, b.frame==="fixed"?frameMatrix4(part.machine,b.frame,poseQ):mounted(frameMatrix4(part.machine, b.frame, poseQ)));
        }
      }

      let nextStockFaces, stockHeights;
      if (stateChanged || (twinShow.stock && ((grid && frame !== renderedStockFrame) || (voxels && meshFrame !== voxelFrame)))) {
        lastStateKey = stateKey;
        if (twinShow.stock && voxels) {
          const prevMeshFrame = meshFrame;
          if(volume){
            meshFrame=voxelFrame;
            if(force || prevMeshFrame!==meshFrame || !stage._hadStock)nextStockFaces=true;
          }else nextStockFaces=voxelFaces(position);
          stage._hadStock = true;
        } else if (twinShow.stock && grid) {
          if (frame !== renderedStockFrame || !stage._hadStock) stockHeights = heights;
          renderedStockFrame = frame;
          stage._hadStock = true;
        } else if (twinShow.stock && turnBlank) {
          nextStockFaces = null;
          stage._hadStock = false;
        } else {
          nextStockFaces = null;
          stage._hadStock = false;
        }
      }

      let peerState=null;
      if(peer){
        const mount=matrix=>peer.front?mulMatrix4(frameMatrix4(part.machine,"chuck_c",halfTurn),matrix):matrix;
        peerState={tool:peerTool,toolPose:mount(basisMatrix4(machineTip(peerQ),stationToolAxes(peerTool))),
          toolHit:["shank","ball","tool"].some(k=>secondHits.has(k)),holderHit:secondHits.has("holder"),
          headHit:secondHits.has(toolHeadKey(part.machine,peerTool)),bodyHits:peerBodies};
        machineMatrices.set("peerSlide",mount(frameMatrix4(part.machine,"spindle",peerQ)));
      }
      stage.setState({
        peer:peerState,
        workMatrix,
        machineMatrices,
        showMachine: twinShow.machine,
        showHolder: twinShow.holder,
        showHead: twinShow.head,
        headHit: hits.has(toolHeadKey(part.machine,tool)),
        bodyHits:primaryBodies,
        headstockHit: hits.has("headstock") || !!secondHits?.has("headstock"),
        showStock: twinShow.stock,
        showPath: twinShow.path,
        cadMode,
        tool,
        toolHit,
        holderHit,
        toolPose: tip ? mounted(basisMatrix4(tip, axes)) : null,
        stockFaces: nextStockFaces,
        stockHeights,
        paths: stateChanged ? pathSegmentsAt(n) : undefined,
      });
    } else if (read) {
      const faces = [];
      const mount = front ? twinFrame(part.machine,"chuck_c",halfTurn) : p => p;
      const mounted = map => p => mount(map(p));
      const map = mounted(workPoint(poseQ, setupAt(m)));
      if (twinShow.machine) {
        for (const item of statics) {
          const solid=primaryBodies.has(item.bodyId)?{...item,rgb:spindleRed}:item;
          if (solid.id==="headstock") {
            if(twinShow.head)faces.push({...solid,rgb:issuesAt.get(n)?.some(h=>h.pair?.includes("headstock"))?spindleRed:spindleSteel});
          } else if (solid.frame==="tool_changer") faces.push(poseFace(solid,p=>p.map((v,k)=>v+armOffset(n)[k])));
          else if (solid.frame==="fixed") faces.push(solid);
          else if (solid.frame) faces.push(poseFace(solid.station && solid.station===tools.get(m.tool)?.slot ? {...solid,rgb:[255,185,74]} : solid, mounted(twinFrame(part.machine, solid.frame, poseQ))));
          else faces.push(poseFace(solid, map));
        }
      }
      const material = twinShow.stock && voxels ? voxelFaces(position) : twinShow.stock && turnBlank ? [turnBlank] : twinShow.stock && grid ? stockFaces() : [];
      faces.push(...material.map(face => poseFace(face, map)));
      if (cadMode !== "off" && cad?.faces?.length) {
        faces.push(...cad.faces.map(face => poseFace(face, map)));
      }
      faces.push(...toolFaces(n,machineTip(qInterp)).map(face => poseFace(face,mount)));
      if(peer){
        const pose=peer.front?twinFrame(part.machine,"chuck_c",halfTurn):p=>p;
        faces.push(...toolFaces(n,machineTip(peerQ),peer).map(f=>poseFace(f,pose)));
        if(twinShow.machine)for(const b of statics.filter(b=>b.frame==="spindle"))
          faces.push(poseFace(peerBodies.has(b.bodyId)?{...b,rgb:spindleRed}:b,p=>pose(twinFrame(part.machine,"spindle",peerQ)(p))));
      }
      read.setScene(faces);
      if (twinShow.path) {
        const segs = pathSegmentsAt(n).map(seg => ({...seg, points: seg.points.map(map)}));
        read.setPaths(segs);
      } else {
        read.setPaths(pathSegmentsAt(n));
      }
    }
  }

  let playing = false, last = 0, clock = 0, stepFrac = 0, frameRequest = 0;
  function stop() {
    cancelAnimationFrame(frameRequest);
    playing = false;
    stage?.setPlaying(false);
    playingPassOnly = false;
    last = 0;
    play.textContent = uiText("播放");
    playPass.textContent = uiText("播放此條");
  }
  function crossedEvent(n){
    if(!twinPauseOnHit || !events.length)return false;
    const start=Number(slider.value);
    if(n<=start)return false;
    let lo=0,hi=events.length;
    while(lo<hi){
      const mid=(lo+hi)>>1;
      if(events[mid].sample<=start)lo=mid+1;else hi=mid;
    }
    const hit=events[lo]?.sample<=n?events[lo]:null;
    if(hit)inspect(hit);
    return !!hit;
  }
  function tick(now) {
    if (!playing || !slider.isConnected) return;
    const end = playingPassOnly ? passEnd : trace.length - 1;
    stage?.setPlaying(true);
    const rate = Number(speed.value);
    if (twin.replay) {
      let n = Number(slider.value);
      if (!last) {
        clock = trace[n].elapsed_motion_s;
        if (n === lastStep && n < end) clock += lastAlpha * (trace[n+1].elapsed_motion_s-clock);
        last = now;
      } else {
        clock += Math.min(0.1, (now - last) / 1000) * rate;
        last = now;
      }
      while (n < end && trace[n + 1].elapsed_motion_s <= clock) n++;
      let alpha = 0;
      if (n < end) {
        const t0 = trace[n].elapsed_motion_s, t1 = trace[n + 1].elapsed_motion_s;
        if (t1 > t0) alpha = Math.max(0, Math.min(1, (clock - t0) / (t1 - t0)));
      }
      if(crossedEvent(n))return;
      if (n !== lastStep || alpha > 0) {
        slider.value = n;
        paint(alpha);
      }
      if (n >= end) { stop(); return; }
      frameRequest = requestAnimationFrame(tick);
      return;
    }
    if (!last) {
      stepFrac = Number(slider.value) + (Number(slider.value) === lastStep ? lastAlpha : 0);
      last = now;
    } else {
      stepFrac = Math.min(end, stepFrac + Math.min(0.1, (now - last) / 1000) * 20 * rate);
      last = now;
    }
    const n = Math.floor(stepFrac);
    if(crossedEvent(n))return;
    const alpha = n < end ? stepFrac - n : 0;
    slider.value = n;
    paint(alpha);
    if (n >= end) { stop(); return; }
    frameRequest = requestAnimationFrame(tick);
  }
  play.onclick = () => {
    if (playing) { stop(); return; }
    if (Number(slider.value) >= trace.length - 1) slider.value = 0;
    playingPassOnly = false;
    playing = true; last = 0;
    play.textContent = uiText("暫停");
    frameRequest = requestAnimationFrame(tick);
  };
  mountTwinWorkspace(host,side,view,modes,bar,readout,timeline,stepper,toggles);
  const resolution=replayGrid(stock,voxels,part.machine.turn_blank,trace.length);
  if(resolution){
    resolution.limited=twin.precision?.target.limited;
    view.before(precisionBar(resolution,twin.precision,applyPrecision,!!part.milling_stock));
  }
  slider.oninput = () => { stop(); paint(0, true); };
  syncMode();
  paint(0, true);
}
