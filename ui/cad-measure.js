// Measurement of native STEP/IGES faces and edges: edge length, circle size,
// plane facts, and between two picks the distance and angle. All geometry is
// in model millimetres; `frame` converts reported positions to the work frame.
const measureTol = 1e-4;
const mSub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const mDot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const mCross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const mNorm = a => Math.hypot(a[0], a[1], a[2]);
const mUnit = a => { const n = mNorm(a); return n > 1e-12 ? a.map(v => v / n) : null; };
const mLerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

function pointSegment3(p, a, b) {
  const d = mSub(b, a), l = mDot(d, d);
  const t = l > 0 ? Math.max(0, Math.min(1, mDot(mSub(p, a), d) / l)) : 0;
  return mNorm(mSub(p, mLerp(a, b, t)));
}

// Closest distance from p to triangle abc (Ericson's region test).
function pointTriangle3(p, a, b, c) {
  const ab = mSub(b, a), ac = mSub(c, a), n = mCross(ab, ac), nn = mDot(n, n);
  if (nn < 1e-18) return Math.min(pointSegment3(p, a, b), pointSegment3(p, b, c), pointSegment3(p, c, a));
  const ap = mSub(p, a), u = mDot(mCross(ap, ac), n) / nn, v = mDot(mCross(ab, ap), n) / nn;
  if (u >= 0 && v >= 0 && u + v <= 1) return Math.abs(mDot(ap, n)) / Math.sqrt(nn);
  return Math.min(pointSegment3(p, a, b), pointSegment3(p, b, c), pointSegment3(p, c, a));
}

// Closest distance between segments ab and cd.
function segmentSegment3(a, b, c, d) {
  const u = mSub(b, a), v = mSub(d, c), w = mSub(a, c);
  const A = mDot(u, u), B = mDot(u, v), C = mDot(v, v), D = mDot(u, w), E = mDot(v, w), den = A * C - B * B;
  let s = den > 1e-12 ? Math.max(0, Math.min(1, (B * E - C * D) / den)) : 0;
  let t = C > 1e-12 ? (B * s + E) / C : 0;
  if (t < 0 || t > 1) { t = Math.max(0, Math.min(1, t)); s = A > 1e-12 ? Math.max(0, Math.min(1, (B * t - D) / A)) : 0; }
  return mNorm(mSub(mLerp(a, b, s), mLerp(c, d, t)));
}

// Closest distance between segment pq and triangle abc; 0 when the segment crosses it.
function segmentTriangle3(p, q, a, b, c) {
  const e1 = mSub(b, a), e2 = mSub(c, a), d = mSub(q, p), h = mCross(d, e2), det = mDot(e1, h);
  if (Math.abs(det) > 1e-14) {
    const s = mSub(p, a), u = mDot(s, h) / det, k = mCross(s, e1), v = mDot(d, k) / det, t = mDot(e2, k) / det;
    if (u >= 0 && v >= 0 && u + v <= 1 && t >= 0 && t <= 1) return 0;
  }
  return Math.min(pointTriangle3(p, a, b, c), pointTriangle3(q, a, b, c),
    segmentSegment3(p, q, a, b), segmentSegment3(p, q, b, c), segmentSegment3(p, q, c, a));
}

// Closest distance between two triangles: an edge of one meets or is nearest to the other.
function triangleTriangle3(t, u) {
  let d = Infinity;
  for (let i = 0; i < 3 && d > 0; i++) {
    d = Math.min(d, segmentTriangle3(t[i], t[(i + 1) % 3], ...u), segmentTriangle3(u[i], u[(i + 1) % 3], ...t));
  }
  return d;
}

function boxOf(points) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const p of points) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], p[k]); hi[k] = Math.max(hi[k], p[k]); }
  return [lo, hi];
}
const boxGap = (a, b) => Math.hypot(...[0, 1, 2].map(k => Math.max(0, a[0][k] - b[1][k], b[0][k] - a[1][k])));

// Facts about one picked face or edge. `point` is an optional picked surface point.
function measureEntity(cad, pick) {
  if (pick.kind === "edge") {
    const e = cad.edges.find(x => x.id === pick.id);
    if (!e) return null;
    const pts = e.points_mm, segments = [];
    let length = 0;
    for (let i = 1; i < pts.length; i++) { segments.push([pts[i - 1], pts[i]]); length += mNorm(mSub(pts[i], pts[i - 1])); }
    const out = {kind: "edge", id: e.id, point: pick.point ?? null, points: pts, segments, triangles: [], length};
    if (e.circle) {
      out.center = e.circle.center_mm;
      out.radius = e.circle.radius_mm;
      out.axis = mUnit(e.circle.axis);
      out.full = mNorm(mSub(pts[0], pts[pts.length - 1])) <= Math.max(measureTol, 1e-3 * out.radius);
    } else {
      const dir = mUnit(mSub(pts[pts.length - 1], pts[0]));
      if (dir && pts.every(p => mNorm(mCross(mSub(p, pts[0]), dir)) <= measureTol + 1e-6 * length)) out.direction = dir;
    }
    return out;
  }
  const f = cad.faces.find(x => x.id === pick.id);
  if (!f) return null;
  let area = 0, normal = [0, 0, 0], centroid = [0, 0, 0];
  const points = [];
  for (const [a, b, c] of f.triangles_mm) {
    const n = mCross(mSub(b, a), mSub(c, a)), s = mNorm(n) / 2;
    area += s;
    normal = normal.map((v, k) => v + n[k] / 2);
    centroid = centroid.map((v, k) => v + s * (a[k] + b[k] + c[k]) / 3);
    points.push(a, b, c);
  }
  const out = {kind: "face", id: f.id, point: pick.point ?? null, points, segments: [], triangles: f.triangles_mm, area};
  const n = mUnit(normal);
  if (n && area > 0) {
    centroid = centroid.map(v => v / area);
    if (points.every(p => Math.abs(mDot(mSub(p, centroid), n)) <= measureTol)) {
      out.normal = n;
      out.origin = centroid;
    }
  }
  return out;
}

function entityDistance(a, b) {
  let best = Infinity;
  const prims = e => e.kind === "edge" ? e.segments : e.triangles;
  const toPrim = (p, e) => {
    let d = Infinity;
    if (e.kind === "edge") for (const [s, t] of e.segments) d = Math.min(d, pointSegment3(p, s, t));
    else for (const [x, y, z] of e.triangles) d = Math.min(d, pointTriangle3(p, x, y, z));
    if (!prims(e).length) for (const q of e.points) d = Math.min(d, mNorm(mSub(p, q)));
    return d;
  };
  for (const p of a.points) best = Math.min(best, toPrim(p, b));
  for (const p of b.points) best = Math.min(best, toPrim(p, a));
  // Interior closest points: every pair of primitives, skipping pairs whose boxes are already farther.
  const items = e => prims(e).map(x => ({x, box: boxOf(x)}));
  const A = items(a), B = items(b);
  const pair = (x, y) => x.length === 2 && y.length === 2 ? segmentSegment3(...x, ...y)
    : x.length === 2 ? segmentTriangle3(...x, ...y) : y.length === 2 ? segmentTriangle3(...y, ...x) : triangleTriangle3(x, y);
  for (const i of A) {
    if (best <= 1e-12) break;
    for (const j of B) if (boxGap(i.box, j.box) < best) best = Math.min(best, pair(i.x, j.x));
  }
  return best;
}

// Rows of [label, value] for one or two picks. Labels are UI strings.
function measureRows(cad, picks, frame) {
  const local = frame?.toLocal ?? (p => p), vec = frame?.toLocalVector ?? (v => v);
  const f = v => (Math.abs(v) < 5e-5 ? 0 : v).toFixed(3);
  const xyz = p => { const q = local(p); return "X " + f(q[0]) + "  Y " + f(q[1]) + "  Z " + f(q[2]); };
  const ijk = v => { const q = vec(v); return "I " + f(q[0]) + "  J " + f(q[1]) + "  K " + f(q[2]); };
  const ents = picks.map(p => measureEntity(cad, p)).filter(Boolean);
  const rows = [];
  for (const [i, e] of ents.entries()) {
    const tag = ents.length > 1 ? (i ? "B · " : "A · ") : "";
    rows.push([tag + (e.kind === "face" ? "面" : "邊"), e.id]);
    if (e.kind === "edge") {
      if (e.radius !== undefined) {
        rows.push([tag + "直徑 mm", f(2 * e.radius)], [tag + "半徑 mm", f(e.radius)], [tag + "圓心", xyz(e.center)], [tag + "圓軸", ijk(e.axis)]);
        if (!e.full) rows.push([tag + "弧長 mm", f(e.length)]);
      } else rows.push([tag + "邊長 mm", f(e.length)]);
      if (e.direction) rows.push([tag + "方向", ijk(e.direction)]);
    } else {
      rows.push([tag + "面積 mm²", f(e.area)]);
      if (e.normal) rows.push([tag + "平面法向", ijk(e.normal)]);
      else rows.push([tag + "曲面", "非平面"]);
    }
    if (e.point) rows.push([tag + "點選位置", xyz(e.point)]);
  }
  if (ents.length < 2) return rows;
  const [a, b] = ents;
  // Characteristic positions: a picked point, else a circle centre.
  const anchor = e => e.point ?? e.center ?? null;
  if (anchor(a) && anchor(b)) {
    const d = mSub(anchor(b), anchor(a)), q = vec(d);
    rows.push([a.center && b.center && !a.point && !b.point ? "圓心距 mm" : "兩點距離 mm", f(mNorm(d))], ["ΔX ΔY ΔZ", f(q[0]) + "  " + f(q[1]) + "  " + f(q[2])]);
  }
  const axisOf = e => e.direction ?? e.normal ?? e.axis ?? null;
  const da = axisOf(a), db = axisOf(b);
  if (da && db) {
    const lineLike = e => !!e.direction;
    const c = Math.min(1, Math.abs(mDot(da, db)));
    let angle = Math.acos(c) * 180 / Math.PI;
    // A line against a plane reports the line's inclination to the plane.
    if (lineLike(a) !== lineLike(b) && (lineLike(a) ? b.normal : a.normal)) angle = 90 - angle;
    rows.push(["夾角 °", f(angle)]);
    if (a.normal && b.normal && Math.abs(mDot(a.normal, b.normal)) > 1 - 1e-9)
      rows.push(["平行面距離 mm", f(Math.abs(mDot(mSub(b.origin, a.origin), a.normal)))]);
  }
  if (a.normal && !b.normal && anchor(b)) rows.push(["至 A 平面距離 mm", f(Math.abs(mDot(mSub(anchor(b), a.origin), a.normal)))]);
  else if (b.normal && !a.normal && anchor(a)) rows.push(["至 B 平面距離 mm", f(Math.abs(mDot(mSub(anchor(a), b.origin), b.normal)))]);
  rows.push(["最短距離 mm", f(entityDistance(a, b))]);
  return rows;
}
