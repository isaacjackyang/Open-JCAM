// Display only: project the sketch onto the selected CAD tessellation along
// setup -Z. The machining engine separately computes the cutter positions.
function sketchProjection(cad, ids, setup, path) {
  if (!cad || !ids?.length || path.length < 2) return [];
  const selected = new Set(ids), result = [];
  const eps = 1e-8;
  let budget = 2_000_000;
  function spend(n) {
    budget -= n;
    if (budget < 0) throw Error("投影預覽資料量過大，請減少選取面或縮短路徑。");
  }
  // Bound consecutive sections of the path. An incoming triangle only needs
  // clipping against segments in branches that overlap its projected bounds.
  function range(i, j) {
    if (j === i + 1) {
      const p = path[i], q = path[j];
      return { p, q, events: [], xmin: Math.min(p[0], q[0]), xmax: Math.max(p[0], q[0]),
        ymin: Math.min(p[1], q[1]), ymax: Math.max(p[1], q[1]) };
    }
    const mid = Math.floor((i + j) / 2), left = range(i, mid), right = range(mid, j);
    return { left, right, xmin: Math.min(left.xmin, right.xmin), xmax: Math.max(left.xmax, right.xmax),
      ymin: Math.min(left.ymin, right.ymin), ymax: Math.max(left.ymax, right.ymax) };
  }
  spend(path.length * 200);
  const tree = range(0, path.length - 1);
  const cross = (a, b, p) => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
  const xy = (p, q, t) => [p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])];

  function projectTriangle(a, b, c) {
    const area = cross(a, b, c);
    if (Math.abs(area) < 1e-12) return; // Vertical or degenerate facet.
    const xmin = Math.min(a[0], b[0], c[0]) - eps, xmax = Math.max(a[0], b[0], c[0]) + eps;
    const ymin = Math.min(a[1], b[1], c[1]) - eps, ymax = Math.max(a[1], b[1], c[1]) + eps;
    const z = p => a[2] + ((b[2] - a[2]) * cross(c, a, p) + (c[2] - a[2]) * cross(a, b, p)) / area;
    const vertices = [a, b, c, a], sign = Math.sign(area), edgeEps = 1e-12 * Math.abs(area);
    function visit(node) {
      spend(1);
      if (node.xmin > xmax || node.xmax < xmin || node.ymin > ymax || node.ymax < ymin) return;
      if (node.left) { visit(node.left); visit(node.right); return; }
      const {p, q, events} = node;
      let lo = 0, hi = 1;
      for (let i = 0; i < 3; i++) {
        const u = vertices[i], v = vertices[i + 1];
        let x = sign * cross(u, v, p), y = sign * cross(u, v, q);
        if (Math.abs(x) <= edgeEps) x = 0;
        if (Math.abs(y) <= edgeEps) y = 0;
        if (x < 0 && y < 0) return;
        if (x < 0) lo = Math.max(lo, x / (x - y));
        else if (y < 0) hi = Math.min(hi, x / (x - y));
        if (hi - lo < 1e-12) return;
      }
      spend(40);
      const z0 = z(xy(p, q, lo)), z1 = z(xy(p, q, hi));
      const height = t => z0 + (z1 - z0) * ((t - lo) / (hi - lo));
      events.push({t: lo, height, enter: true}, {t: hi, height, enter: false});
    }
    visit(tree);
  }
  for (const face of cad.faces) {
    if (!selected.has(face.id)) continue;
    spend(face.triangles_mm.length * 12);
    for (const [a, b, c] of face.triangles_mm)
      projectTriangle(modelToSetup(setup, a), modelToSetup(setup, b), modelToSetup(setup, c));
  }

  let stroke = null;
  function emit(p, q, lo, hi, active) {
    if (hi - lo < 1e-12) return;
    if (!active.size) { stroke = null; return; }
    // Each facet's height is linear on this span. Walk the upper envelope,
    // switching at exact intersections even when there is no mesh edge.
    while (hi - lo >= 1e-12) {
      spend(active.size);
      let top, highest = -Infinity;
      for (const h of active) highest = Math.max(highest, h(lo));
      for (const h of active) {
        if (h(lo) >= highest - eps && (!top || h(hi) > top(hi))) top = h;
      }
      let end = hi;
      for (const h of active) {
        const rise = h(hi) - top(hi);
        if (rise <= eps) continue;
        const gap = top(lo) - h(lo);
        end = Math.min(end, lo + (hi - lo) * gap / (gap + rise));
      }
      if (end <= lo) { lo += Number.EPSILON; continue; }
      const a = [...xy(p, q, lo), top(lo)], b = [...xy(p, q, end), top(end)];
      if (!stroke || stroke.at(-1).some((v, i) => Math.abs(v - a[i]) > eps)) {
        stroke = [a];
        result.push(stroke);
      }
      stroke.push(b);
      lo = end;
    }
  }
  function sweep(node) {
    if (node.left) { sweep(node.left); sweep(node.right); return; }
    const {p, q, events} = node;
    if (p[0] === q[0] && p[1] === q[1]) return;
    const active = new Set();
    let lo = 0;
    for (const {t, height, enter} of events.sort((a, b) => a.t - b.t)) {
      emit(p, q, lo, t, active);
      if (enter) active.add(height);
      else active.delete(height);
      lo = t;
    }
    emit(p, q, lo, 1, active);
  }
  sweep(tree);
  return result;
}
