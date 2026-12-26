// Convert editable setup XY nodes to the same polyline for preview and CAM.
// The planner counts the closing point for a path, but a region stores it implicitly.
function sketchGeometry(shape, nodes, closed = false) {
  const tolerance = 0.02, minEdge = 0.0001;
  const distance = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
  const midpoint = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  function checkXY(p) {
    if (!Array.isArray(p) || p.length !== 2 || !Number.isFinite(p[0]) || !Number.isFinite(p[1]) ||
        Math.abs(p[0]) > 10000 || Math.abs(p[1]) > 10000)
      throw Error("草圖 X、Y 座標必須在 ±10000 mm 內。");
  }
  function checkEdge(a, b) {
    if (distance(a, b) <= minEdge) throw Error("相鄰節點重合或距離過短，請移動或刪除節點。");
  }
  function checkCount(n) {
    if (n + Number(closed) > 512)
      throw Error("草圖在 0.02 mm 弦差下超過 512 點，請縮小圖形或分段繪製。");
  }
  function segmentDistance(p, a, b) {
    const x = b[0] - a[0], y = b[1] - a[1];
    const u = p[0] - a[0], v = p[1] - a[1];
    const t = Math.max(0, Math.min(1, (u * x + v * y) / (x * x + y * y || 1)));
    return Math.hypot(u - t * x, v - t * y);
  }
  if (!Array.isArray(nodes) || nodes.length < 2) throw Error("請先指定至少兩個草圖節點。");
  if (nodes.length > 8192) throw Error("草圖取樣超過 8192 點，請分段繪製。");
  for (const p of nodes) checkXY(p);
  const src = nodes.map(p => [...p]);
  if (shape === "rectangle" || shape === "circle") closed = true;
  if (shape === "line") closed = false;
  if (["line", "rectangle", "circle"].includes(shape) && src.length !== 2)
    throw Error("直線、矩形與圓形各需兩個節點。");
  if (shape === "arc" && src.length !== 3) throw Error("請依序指定圓弧起點、經過點和終點。");
  if (closed && ["polyline", "spline", "freehand"].includes(shape)) {
    while (src.length > 1 && distance(src[0], src.at(-1)) <= minEdge) src.pop();
    if (src.length < 3) throw Error("閉合草圖至少需要三個不同的節點。");
  }
  if (shape !== "freehand") {
    checkCount(src.length);
    for (let i = 1; i < src.length; i++) checkEdge(src[i - 1], src[i]);
  }
  const [a, b, c] = src, points = [];
  function add(p) {
    checkCount(points.length + 1);
    checkXY(p);
    if (points.length) checkEdge(points.at(-1), p);
    points.push(p);
  }

  // Sagitta = 2 r sin²(step/4). Split a three-point arc at the picked
  // through-point to retain it exactly, even on clockwise and major arcs.
  function arc(center, start, end, direction) {
    const x = start[0] - center[0], y = start[1] - center[1], r = Math.hypot(x, y);
    const dx = end[0] - center[0], dy = end[1] - center[1];
    let angle = Math.atan2(x * dy - y * dx, x * dx + y * dy);
    if (angle * direction <= 0) angle += direction * 2 * Math.PI;
    const step = Math.min(Math.PI / 8, 4 * Math.asin(Math.sqrt(Math.min(1, tolerance / (2 * r)))));
    const n = Math.ceil(Math.abs(angle) / step);
    checkCount(points.length + n - (start === end ? 1 : 0));
    for (let i = 1; i < n; i++) {
      const t = angle * i / n, sin = Math.sin(t), delta = -2 * Math.sin(t / 2) ** 2;
      add([start[0] + x * delta - y * sin, start[1] + y * delta + x * sin]);
    }
    if (start !== end) add(end);
  }

  // Use chord-length tangents at the knots. The Bézier control polygon
  // bounds the curve, so testing both handles also catches S-shaped spans.
  function handle(prev, p, next, scale) {
    const l = prev && distance(prev, p), r = next && distance(p, next);
    return p.map((v, k) => {
      const incoming = prev && (v - prev[k]) / l, outgoing = next && (next[k] - v) / r;
      return v + scale * ((incoming ?? outgoing) + (outgoing ?? incoming)) / 6;
    });
  }
  function flatten(p, q, r, s) {
    if (segmentDistance(q, p, s) <= tolerance && segmentDistance(r, p, s) <= tolerance) {
      if (s !== a) add(s);
      return;
    }
    const pq = midpoint(p, q), qr = midpoint(q, r), rs = midpoint(r, s);
    const u = midpoint(pq, qr), v = midpoint(qr, rs), split = midpoint(u, v);
    flatten(p, pq, u, split);
    flatten(split, v, rs, s);
  }

  switch (shape) {
    case "line":
    case "polyline":
      for (const p of src) add(p);
      break;
    case "rectangle":
      add(a); add([b[0], a[1]]); add(b); add([a[0], b[1]]);
      break;
    case "circle":
      add(b);
      arc(a, b, b, 1);
      break;
    case "arc": {
      const x = b[0] - a[0], y = b[1] - a[1], u = c[0] - a[0], v = c[1] - a[1];
      const det = 2 * (x * v - y * u), ab = x * x + y * y, ac = u * u + v * v;
      if (Math.abs(det) <= 1e-10 * Math.max(ab, ac))
        throw Error("圓弧三點過於接近同一直線，請移動經過點。");
      const center = [a[0] + (ab * v - ac * y) / det, a[1] + (ac * x - ab * u) / det];
      add(a);
      arc(center, a, b, Math.sign(det));
      arc(center, b, c, Math.sign(det));
      break;
    }
    case "spline": {
      const n = src.length, at = i => closed ? src[(i + n) % n] : src[i];
      add(a);
      for (let i = 0; i < n - (closed ? 0 : 1); i++) {
        const p = src[i], q = at(i + 1), len = distance(p, q);
        flatten(p, handle(at(i - 1), p, q, len), handle(p, q, at(i + 2), -len), q);
      }
      break;
    }
    case "freehand": {
      // Iterative Douglas–Peucker preserves the endpoints and drawing order.
      const stack = [[0, src.length - 1]];
      add(a);
      while (stack.length) {
        const [lo, hi] = stack.pop();
        let farthest = tolerance, split = -1;
        for (let i = lo + 1; i < hi; i++) {
          const d = segmentDistance(src[i], src[lo], src[hi]);
          if (d > farthest) { farthest = d; split = i; }
        }
        if (split < 0) add(src[hi]);
        else {
          stack.push([split, hi], [lo, split]);
          checkCount(points.length + stack.length);
        }
      }
      break;
    }
    default:
      throw Error("不支援的草圖類型。");
  }
  if (closed) {
    if (points.length < 3) throw Error("閉合草圖至少需要三個不同的節點。");
    checkEdge(points[0], points.at(-1));
    const [p, q] = points;
    if (points.every(v => Math.abs((q[0]-p[0]) * (v[1]-p[1]) - (q[1]-p[1]) * (v[0]-p[0])) < 1e-10))
      throw Error("閉合草圖的節點不可全在同一直線上。");
  }
  return { points, closed };
}
