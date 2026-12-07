//! Motion and stock figures of a planned method toolpath, for strategy acceptance (SDD §12 G5).
//!
//! Every plan gets move counts, lengths and its descents into stock: how many, the steepest
//! descent angle and the deepest stock a vertical descent plunges into. Height-grid and rectangular pocket methods
//! are also replayed on a Z-map of the stock with a flat end mill, against the target dilated by
//! the side allowance and raised by the floor allowance: the deepest cut into that allowance
//! (gouge), the volume left above it, and the volume that was to be removed.
use crate::{methods, Result};
use serde_json::{json, Value};

type P = [f64; 3];

fn point(m: &Value) -> Option<P> {
    let a = m["xyz"].as_array()?;
    Some([a.first()?.as_f64()?, a.get(1)?.as_f64()?, a.get(2)?.as_f64()?])
}

/// Stock and limit heights on a regular grid of nodes.
struct Zmap {
    x0: f64,
    y0: f64,
    dx: f64,
    nx: usize,
    ny: usize,
    /// Current stock top; negative infinity where there is no stock.
    stock: Vec<f64>,
    /// Lowest height the cut may reach; negative infinity where unconstrained.
    limit: Vec<f64>,
    r: f64,
}

impl Zmap {
    fn node(&self, i: usize, j: usize) -> [f64; 2] {
        [self.x0 + (i as f64 + 0.5) * self.dx, self.y0 + (j as f64 + 0.5) * self.dx]
    }
    fn range(&self, lo: f64, hi: f64, n: usize, o: f64) -> std::ops::Range<usize> {
        let a = ((lo - o) / self.dx - 0.5).floor().max(0.0) as usize;
        let b = (((hi - o) / self.dx - 0.5).ceil().max(-1.0) + 1.0) as usize;
        a.min(n)..b.min(n)
    }
    /// Deepest stock above `z` under the tool at xy (inside the radius less one node).
    fn above(&self, x: f64, y: f64, z: f64) -> f64 {
        let r = self.r - self.dx;
        let mut d: f64 = 0.0;
        for j in self.range(y - r, y + r, self.ny, self.y0) {
            for i in self.range(x - r, x + r, self.nx, self.x0) {
                let q = self.node(i, j);
                if (q[0] - x).hypot(q[1] - y) <= r {
                    d = d.max(self.stock[j * self.nx + i] - z);
                }
            }
        }
        d
    }
    /// Lowers the stock under a flat end mill moving from a to b.
    fn sweep(&mut self, a: P, b: P) {
        let r = self.r;
        let (du, dv) = (b[0] - a[0], b[1] - a[1]);
        let l2 = du * du + dv * dv;
        for j in self.range(a[1].min(b[1]) - r, a[1].max(b[1]) + r, self.ny, self.y0) {
            for i in self.range(a[0].min(b[0]) - r, a[0].max(b[0]) + r, self.nx, self.x0) {
                let q = self.node(i, j);
                let (cx, cy) = (q[0] - a[0], q[1] - a[1]);
                let t = if l2 == 0.0 { 0.0 } else { ((cx * du + cy * dv) / l2).clamp(0.0, 1.0) };
                if (cx - t * du).hypot(cy - t * dv) <= r {
                    // Lowest point of the flat bottom over this node along the move.
                    let z = if l2 == 0.0 { a[2].min(b[2]) } else { a[2] + (b[2] - a[2]) * t };
                    let n = j * self.nx + i;
                    self.stock[n] = self.stock[n].min(z);
                }
            }
        }
    }
}

/// The stock model and allowance limit for the methods with a known target, if any.
fn stock_model(job: &Value, plan: &Value) -> Result<Option<Zmap>> {
    let method = job["method"].as_str().unwrap_or("");
    let p = &job["parameters"];
    let num = |k: &str| p[k].as_f64().unwrap_or(0.0);
    let r = num("dia") / 2.0;
    let side = num("side");
    let floor = num("floor");
    if matches!(method, "zrough" | "semi" | "rest_rough" | "rest_flat" | "mesh_rough" | "mesh_adaptive") {
        let grid = plan.get("target_grid").unwrap_or(&p["top"]);
        let g: Vec<Vec<f64>> = serde_json::from_value(grid.clone()).map_err(|_| "invalid target grid")?;
        let c = num("cell");
        let (gy, gx) = (g.len(), g.first().map_or(0, Vec::len));
        let dx = (c / 16.0).min(r / 8.0).max(c / 64.0);
        let (nx, ny) = (((gx as f64 * c) / dx).round() as usize, ((gy as f64 * c) / dx).round() as usize);
        if nx * ny > 4_000_000 {
            return Err("toolpath report grid exceeds budget".into());
        }
        let prev: Option<Vec<Vec<f64>>> = p.get("stock_grid").map(|v| serde_json::from_value(v.clone())).transpose().map_err(|_| "invalid stock grid")?;
        let mut z = Zmap { x0: 0.0, y0: 0.0, dx, nx, ny, stock: vec![0.0; nx * ny], limit: vec![f64::NEG_INFINITY; nx * ny], r };
        for j in 0..ny {
            for i in 0..nx {
                let q = z.node(i, j);
                let (ci, cj) = (((q[0] / c) as usize).min(gx - 1), ((q[1] / c) as usize).min(gy - 1));
                if let Some(s) = &prev {
                    z.stock[j * nx + i] = s[cj][ci];
                }
                // Highest target, plus floor allowance, of the cells within the side allowance.
                let mut lim = f64::NEG_INFINITY;
                let k = (side / c).ceil() as usize + 1;
                for bj in cj.saturating_sub(k)..(cj + k + 1).min(gy) {
                    for bi in ci.saturating_sub(k)..(ci + k + 1).min(gx) {
                        let ddx = (bi as f64 * c - q[0]).max(q[0] - (bi + 1) as f64 * c).max(0.0);
                        let ddy = (bj as f64 * c - q[1]).max(q[1] - (bj + 1) as f64 * c).max(0.0);
                        if ddx.hypot(ddy) <= side + 1e-9 {
                            lim = lim.max(g[bj][bi] + floor);
                        }
                    }
                }
                // A cell left at the stock top keeps no allowance above the stock.
                z.limit[j * nx + i] = lim.min(z.stock[j * nx + i]);
            }
        }
        return Ok(Some(z));
    }
    if matches!(method, "pocket" | "open_pocket" | "face") {
        let (l, w) = (num("length"), num("width"));
        let bottom = -num("depth") + floor;
        let margin = 2.0 * r + 1.0;
        let dx = (r / 16.0).min(0.1).max(((l + 2.0 * margin) * (w + 2.0 * margin) / 4_000_000.0).sqrt()).max(0.02);
        let (x0, y0) = (-margin, -margin);
        let (nx, ny) = (((l + 2.0 * margin) / dx).ceil() as usize, ((w + 2.0 * margin) / dx).ceil() as usize);
        let islands: Vec<[f64; 4]> = p.get("islands").map(|v| serde_json::from_value(v.clone())).transpose().map_err(|_| "invalid islands")?.unwrap_or_default();
        let shift: [f64; 2] = p.get("face_origin").map(|v| serde_json::from_value(v.clone())).transpose().map_err(|_| "invalid face origin")?.unwrap_or([0.0, 0.0]);
        let mut z = Zmap { x0: x0 + shift[0], y0: y0 + shift[1], dx, nx, ny, stock: vec![f64::NEG_INFINITY; nx * ny], limit: vec![f64::NEG_INFINITY; nx * ny], r };
        let gap = |q: [f64; 2], b: [f64; 4]| (b[0] - q[0]).max(q[0] - b[2]).max(0.0).hypot((b[1] - q[1]).max(q[1] - b[3]).max(0.0));
        for j in 0..ny {
            for i in 0..nx {
                let q = z.node(i, j);
                let q = [q[0] - shift[0], q[1] - shift[1]];
                let n = j * nx + i;
                let inside = q[0] > 0.0 && q[0] < l && q[1] > 0.0 && q[1] < w;
                if method == "face" {
                    if inside {
                        z.stock[n] = 0.0;
                        z.limit[n] = bottom;
                    }
                    continue;
                }
                // Pocket walls are stock all round, except beyond +X for an open pocket.
                let open = method == "open_pocket";
                if open && q[0] >= l && q[1] > 0.0 && q[1] < w {
                    continue;
                }
                z.stock[n] = 0.0;
                let wall = if open { q[0].min(q[1]).min(w - q[1]) } else { q[0].min(l - q[0]).min(q[1]).min(w - q[1]) };
                let kept = !inside || wall < side - 1e-9 || islands.iter().any(|&b| gap(q, b) < side - 1e-9);
                z.limit[n] = if kept { 0.0 } else { bottom };
            }
        }
        return Ok(Some(z));
    }
    Ok(None)
}

pub fn report(input: &Value) -> Result<Value> {
    // A project alone, or {"project": ..., "stock_mm": ..., "previous": [...]} with the stock a
    // finishing pass meets and the ball operations replayed before it.
    let (job, stock_mm) = match input.get("project") {
        Some(job) => (job, input["stock_mm"].as_f64().unwrap_or(0.5)),
        None => (input, 0.5),
    };
    // An orientation project (a ball surface pass with tool axes): the tool axis report.
    if job.get("surface").is_some() && job.get("pivot_mm").is_some() && job.get("method").is_none() {
        return Ok(json!({"axis": crate::orient::axis_report(job)?}));
    }
    let previous: Vec<&Value> = input.get("previous").and_then(Value::as_array).map(|a| a.iter().collect()).unwrap_or_default();
    let plan = methods::plan(job)?;
    let moves = plan["moves"].as_array().ok_or("plan has no moves")?;
    let mut counts = serde_json::Map::new();
    let (mut cut, mut rapid, mut max_angle, mut plunge_mm): (f64, f64, f64, f64) = (0.0, 0.0, 0.0, 0.0);
    let mut descents = 0;
    let mut zmap = stock_model(job, &plan)?;
    let before = zmap.as_ref().map(|z| {
        let a = z.dx * z.dx;
        let (mut v, mut want) = (0.0, 0.0);
        for (s, l) in z.stock.iter().zip(&z.limit) {
            if s.is_finite() {
                v += s * a;
                if l.is_finite() && s > l {
                    want += (s - l) * a;
                }
            }
        }
        (v, want)
    });
    let mut last: Option<P> = None;
    for m in moves {
        let kind = m["kind"].as_str().unwrap_or("other");
        *counts.entry(kind).or_insert(json!(0)) = json!(counts.get(kind).and_then(Value::as_u64).unwrap_or(0) + 1);
        let Some(b) = point(m) else { continue };
        if let Some(a) = last {
            let xy = (b[0] - a[0]).hypot(b[1] - a[1]);
            let len = xy.hypot(b[2] - a[2]);
            match kind {
                "rapid" => rapid += len,
                "cut" | "entry" => cut += len,
                _ => {}
            }
            if matches!(kind, "cut" | "entry") {
                if b[2] < a[2] - 1e-9 {
                    // A descent counts once it meets stock; without a stock model, every one.
                    let depth = zmap.as_ref().map_or(f64::INFINITY, |z| z.above(b[0], b[1], b[2]));
                    if depth > 1e-6 {
                        descents += 1;
                        max_angle = max_angle.max((a[2] - b[2]).atan2(xy).to_degrees());
                        if xy < 1e-9 && depth.is_finite() {
                            plunge_mm = plunge_mm.max(depth);
                        }
                    }
                }
                if let Some(z) = &mut zmap {
                    z.sweep(a, b);
                }
            }
        }
        last = Some(b);
    }
    let mut out = json!({
        "method": job["method"],
        "moves": counts,
        "cut_length_mm": cut,
        "rapid_length_mm": rapid,
        "descents": descents,
        "max_descent_deg": max_angle,
    });
    #[cfg(not(target_arch = "wasm32"))]
    if zmap.is_none() && job["parameters"]["surface_mesh"].is_array() && job["parameters"]["allow"].is_number() {
        let mut before = Vec::new();
        for prev in &previous {
            let r = prev["parameters"]["dia"].as_f64().ok_or("previous operation needs a ball diameter")? / 2.0;
            let plan = methods::plan(prev)?;
            before.push((r, plan["moves"].as_array().cloned().unwrap_or_default()));
        }
        out["ball"] = ball_report(job, moves, stock_mm, &before)?;
    }
    #[cfg(target_arch = "wasm32")]
    let _ = previous;
    let _ = stock_mm;
    if matches!(job["method"].as_str(), Some("helix_bore" | "thread_mill")) {
        out["hole"] = hole_report(job, moves);
    }
    if matches!(job["method"].as_str(), Some("chamfer" | "deburr")) {
        out["edge"] = edge_report(job, moves)?;
    }
    if matches!(job["method"].as_str(), Some("swarf" | "trim5")) {
        out["ruled"] = ruled_report(job, moves)?;
    }
    if let (Some(z), Some((v0, want))) = (zmap, before) {
        let a = z.dx * z.dx;
        let (mut gouge, mut left, mut v1): (f64, f64, f64) = (0.0, 0.0, 0.0);
        for (s, l) in z.stock.iter().zip(&z.limit) {
            if !s.is_finite() {
                continue;
            }
            v1 += s * a;
            if l.is_finite() {
                gouge = gouge.max(l - s);
                if s > l {
                    left += (s - l) * a;
                }
            }
        }
        out["stock"] = json!({
            "grid_mm": z.dx,
            "vertical_plunge_mm": plunge_mm,
            "gouge_mm": gouge.max(0.0),
            "removed_mm3": v0 - v1,
            "to_remove_mm3": want,
            "left_mm3": left,
        });
    }
    Ok(out)
}

/// Ball-end replay of a finishing plan on inline facets: a Z-map of the design (highest facet
/// over each node) carries `stock_mm` of stock above the allowance, and the plan's cuts lower
/// it under a ball. The surface an ideal, infinitely dense ball path would leave is the lowest
/// ball over each node among balls resting on the facets (drop cutter at every node). Reported:
/// the deepest cut into the allowance (gouge), the scallop above that ideal surface measured
/// along the facet normal outside the corner band, the largest height the ball cannot reach
/// (inside corners), the corner band within one radius of that unreachable stock with its own
/// largest scallop, and the area outside the band where more than half the reachable stock is
/// left.
#[cfg(not(target_arch = "wasm32"))]
fn ball_report(job: &Value, moves: &[Value], stock_mm: f64, before: &[(f64, Vec<Value>)]) -> Result<Value> {
    use crate::meshcam::{drop_ball_facet, par_map, Index};
    let p = &job["parameters"];
    let r = p["dia"].as_f64().ok_or("missing dia")? / 2.0;
    let allow = p["allow"].as_f64().unwrap_or(0.0);
    let s = crate::steep_shallow::inline_surface(&p["surface_mesh"])?;
    let ix = Index::new(&s);
    let (mut lo, mut hi) = ([f64::INFINITY; 2], [f64::NEG_INFINITY; 2]);
    for t in &s.tris {
        for q in t {
            for k in 0..2 {
                lo[k] = lo[k].min(q[k] as f64);
                hi[k] = hi[k].max(q[k] as f64);
            }
        }
    }
    let mut g = r / 12.0;
    while ((hi[0] - lo[0]) / g + 1.0) * ((hi[1] - lo[1]) / g + 1.0) > 2_000_000.0 {
        g *= 1.25;
    }
    let (nx, ny) = (((hi[0] - lo[0]) / g).floor() as usize + 1, ((hi[1] - lo[1]) / g).floor() as usize + 1);
    // Design height and the facet normal's Z there; the ball tip resting on the facets.
    let rows = par_map(ny, |j| {
        let y = lo[1] + j as f64 * g;
        Ok((0..nx)
            .map(|i| {
                let x = lo[0] + i as f64 * g;
                let (mut z, mut nz) = (f64::NEG_INFINITY, 1.0);
                ix.rect(x, x, y, y, |t| {
                    let tri = s.tri(t);
                    let (a, b, c) = (tri[0], tri[1], tri[2]);
                    let d = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
                    if d.abs() < 1e-12 {
                        return;
                    }
                    let u = ((x - a[0]) * (c[1] - a[1]) - (y - a[1]) * (c[0] - a[0])) / d;
                    let v = ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0])) / d;
                    if u < -1e-9 || v < -1e-9 || u + v > 1.0 + 1e-9 {
                        return;
                    }
                    let h = a[2] + u * (b[2] - a[2]) + v * (c[2] - a[2]);
                    if h > z {
                        let e = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
                        let f = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
                        let n = [e[1] * f[2] - e[2] * f[1], e[2] * f[0] - e[0] * f[2], e[0] * f[1] - e[1] * f[0]];
                        z = h;
                        nz = n[2].abs() / (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt();
                    }
                });
                let tip = drop_ball_facet(&s, &ix, x, y, r + allow).0 - r;
                (z, nz, tip)
            })
            .collect::<Vec<_>>())
    })?;
    let cell: Vec<(f64, f64, f64)> = rows.into_iter().flatten().collect();
    let disk: Vec<(isize, isize, f64)> = {
        let k = (r / g).floor() as isize;
        (-k..=k)
            .flat_map(|dj| (-k..=k).map(move |di| (di, dj)))
            .filter_map(|(di, dj)| {
                let d2 = ((di * di + dj * dj) as f64) * g * g;
                (d2 <= r * r).then(|| (di, dj, r - (r * r - d2).sqrt()))
            })
            .collect()
    };
    let stamp_r = |field: &mut [f64], x: f64, y: f64, tip: f64, r: f64| {
        let (ci, cj) = (((x - lo[0]) / g).round() as isize, ((y - lo[1]) / g).round() as isize);
        let k = (r / g).ceil() as isize;
        for dj in -k..=k {
            for di in -k..=k {
                let (i, j) = (ci + di, cj + dj);
                if i < 0 || j < 0 || i as usize >= nx || j as usize >= ny {
                    continue;
                }
                let (qx, qy) = (lo[0] + i as f64 * g - x, lo[1] + j as f64 * g - y);
                let d2 = qx * qx + qy * qy;
                if d2 <= r * r {
                    let n = j as usize * nx + i as usize;
                    field[n] = field[n].min(tip + r - (r * r - d2).sqrt());
                }
            }
        }
    };
    let stamp = |field: &mut [f64], x: f64, y: f64, tip: f64| {
        let (ci, cj) = (((x - lo[0]) / g).round() as isize, ((y - lo[1]) / g).round() as isize);
        // Exact distances from the true centre for the nodes of the nearest-node disk.
        for &(di, dj, _) in &disk {
            let (i, j) = (ci + di, cj + dj);
            if i < 0 || j < 0 || i as usize >= nx || j as usize >= ny {
                continue;
            }
            let (qx, qy) = (lo[0] + i as f64 * g - x, lo[1] + j as f64 * g - y);
            let d2 = qx * qx + qy * qy;
            if d2 <= r * r {
                let n = j as usize * nx + i as usize;
                field[n] = field[n].min(tip + r - (r * r - d2).sqrt());
            }
        }
    };
    let mut ideal = vec![f64::INFINITY; nx * ny];
    for j in 0..ny {
        for i in 0..nx {
            let tip = cell[j * nx + i].2;
            if tip.is_finite() {
                stamp(&mut ideal, lo[0] + i as f64 * g, lo[1] + j as f64 * g, tip);
            }
        }
    }
    let mut stock: Vec<f64> = cell.iter().map(|c| if c.0.is_finite() { c.0 + allow + stock_mm } else { f64::NEG_INFINITY }).collect();
    // Earlier ball operations first, each with its own radius, then this one.
    for (rb, list) in before.iter().map(|(rb, l)| (*rb, l.as_slice())).chain(std::iter::once((r, moves))) {
        let mut last: Option<P> = None;
        for m in list {
            let Some(b) = point(m) else { continue };
            if let (Some(a), true) = (last, matches!(m["kind"].as_str(), Some("cut" | "entry"))) {
                let n = ((b[0] - a[0]).hypot(b[1] - a[1]).max((b[2] - a[2]).abs()) / (g / 2.0)).ceil().max(1.0) as usize;
                for k in 0..=n {
                    let t = k as f64 / n as f64;
                    let q = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), a[2] + t * (b[2] - a[2])];
                    if rb == r {
                        stamp(&mut stock, q[0], q[1], q[2]);
                    } else {
                        stamp_r(&mut stock, q[0], q[1], q[2], rb);
                    }
                }
            }
            last = Some(b);
        }
    }
    // The corner band: within one radius of stock the ball cannot reach, which rest finishing
    // with a smaller tool takes over; there a stepover on the ball centres widens on the surface.
    let corner_nodes: Vec<usize> = (0..nx * ny).filter(|&n| cell[n].0.is_finite() && ideal[n] - (cell[n].0 + allow) > 0.002).collect();
    let mut band = vec![false; nx * ny];
    for &n in &corner_nodes {
        let (ci, cj) = ((n % nx) as isize, (n / nx) as isize);
        for &(di, dj, _) in &disk {
            let (i, j) = (ci + di, cj + dj);
            if i >= 0 && j >= 0 && (i as usize) < nx && (j as usize) < ny {
                band[j as usize * nx + i as usize] = true;
            }
        }
    }
    let (mut gouge, mut scallop, mut corner, mut sum, mut count, mut untouched): (f64, f64, f64, f64, usize, usize) = (0.0, 0.0, 0.0, 0.0, 0, 0);
    let (mut band_scallop, mut band_area, mut left_max) = (0.0f64, 0usize, 0.0f64);
    for (n, c) in cell.iter().enumerate() {
        if !c.0.is_finite() {
            continue;
        }
        let limit = c.0 + allow;
        let reach = ideal[n].max(limit);
        gouge = gouge.max(limit - stock[n]);
        left_max = left_max.max(stock[n] - limit);
        corner = corner.max(reach - limit);
        // Reachable stock at least half as thick as it came is counted as untouched.
        if !band[n] && stock[n] - reach > stock_mm / 2.0 {
            untouched += 1;
        }
        // Steeper than 80 degrees, the Z-map no longer resolves the surface.
        if c.1 > 0.17 {
            let h = (stock[n] - reach).max(0.0) * c.1;
            if band[n] {
                band_scallop = band_scallop.max(h);
                band_area += 1;
                continue;
            }
            scallop = scallop.max(h);
            sum += h;
            count += 1;
        }
    }
    Ok(json!({
        "grid_mm": g,
        "stock_mm": stock_mm,
        "gouge_mm": gouge.max(0.0),
        "max_scallop_mm": scallop,
        "mean_scallop_mm": if count > 0 { sum / count as f64 } else { 0.0 },
        "unreachable_mm": corner,
        "max_left_mm": left_max.max(0.0),
        "corner_band_mm2": band_area as f64 * g * g,
        "corner_band_scallop_mm": band_scallop,
        "untouched_mm2": untouched as f64 * g * g,
    }))
}

/// Circular interpolation around the first hole of helical boring and thread milling: the
/// finished diameter (largest centre distance plus the cutter), the lowest cut, the angle from
/// the orbit tangent at which the cutter first meets the pilot wall and last leaves it, and how
/// far from the centre the tool retracts.
// Work split over threads in the native engine; WebAssembly runs it in order.
fn par_map<R: Send>(n: usize, f: impl Fn(usize) -> Result<R> + Sync) -> Result<Vec<R>> {
    #[cfg(not(target_arch = "wasm32"))]
    return crate::meshcam::par_map(n, f);
    #[cfg(target_arch = "wasm32")]
    (0..n).map(f).collect()
}

fn hole_report(job: &Value, moves: &[Value]) -> Value {
    let p = &job["parameters"];
    let c = [p["holes"][0][0].as_f64().unwrap_or(0.0), p["holes"][0][1].as_f64().unwrap_or(0.0)];
    let rt = p["dia"].as_f64().unwrap_or(0.0) / 2.0;
    let pilot = p.get("pilot").and_then(Value::as_f64).unwrap_or(0.0);
    let contact = pilot / 2.0 - rt;
    let (mut far, mut low, mut entry, mut exit, mut retract): (f64, f64, f64, f64, f64) = (0.0, 0.0, 0.0, 0.0, 0.0);
    let mut last: Option<P> = None;
    let rho = |q: P| (q[0] - c[0]).hypot(q[1] - c[1]);
    for m in moves {
        let Some(b) = point(m) else { continue };
        if (b[0] - c[0]).hypot(b[1] - c[1]) > 4.0 * p["hole_dia"].as_f64().unwrap_or(1.0) {
            last = Some(b);
            continue;
        }
        let kind = m["kind"].as_str().unwrap_or("");
        if kind == "retract" {
            retract = retract.max(rho(b));
        }
        if let (Some(a), true) = (last, matches!(kind, "cut" | "entry")) {
            far = far.max(rho(b));
            low = low.min(b[2]);
            let d = [b[0] - a[0], b[1] - a[1]];
            let len = d[0].hypot(d[1]);
            if contact > 0.0 && len > 1e-9 {
                // The angle between the move and the orbit tangent where it crosses the pilot wall.
                let angle = |q: P| {
                    let r = rho(q).max(1e-12);
                    let e = [(q[0] - c[0]) / r, (q[1] - c[1]) / r];
                    ((d[0] * e[0] + d[1] * e[1]).abs() / len).min(1.0).asin().to_degrees()
                };
                if rho(a) < contact && rho(b) >= contact {
                    entry = entry.max(angle(b));
                }
                if rho(a) >= contact && rho(b) < contact {
                    exit = exit.max(angle(a));
                }
            }
        }
        last = Some(b);
    }
    json!({
        "finished_dia_mm": 2.0 * (far + rt),
        "lowest_cut_mm": low,
        "pilot_entry_deg": entry,
        "pilot_exit_deg": exit,
        "retract_offset_mm": retract,
    })
}

/// Chamfer measurement of an edge method. The cone (included angle from the job) cuts the top
/// face z = 0 inside a disc of radius -z tan(angle/2) round its axis; the material lies on the
/// side of the edge path away from `air_side` (left of the path when the tool is centred), and
/// inside a closed path. Reports the chamfer width the cutter leaves along the straight parts
/// of the edge, the target width (less the allowance), and for a closed edge how far the cut
/// reaches past the target on the top face and how much of the target band it leaves. The tip
/// clearance is how far the tip stays off the edge on the free side (0 on the edge, negative
/// in the material); an entry that comes down on the material reports how deep into it.
// Flank and trim passes: the cylinder of the tool between its tip and the end of the flute,
// swept along the cut moves (tip and axis interpolated between poses), measured against the
// ruled wall between the guides. Per pass: the wall stock left after it, how steeply it meets
// the wall and leaves it.
fn ruled_report(job: &Value, moves: &[Value]) -> Result<Value> {
    type V = [f64; 3];
    let p = &job["parameters"];
    let guide = |key: &str| -> Result<Vec<V>> {
        p[key].as_array().ok_or(format!("missing {key}"))?.iter()
            .map(|q| Ok([0, 1, 2].map(|k| q[k].as_f64().unwrap_or(0.0))))
            .collect()
    };
    let (low, high) = (guide("ruled_low")?, guide("ruled_high")?);
    let r = p["dia"].as_f64().ok_or("missing dia")? / 2.0;
    let flute = p["flute"].as_f64().ok_or("missing flute")?;
    let allow = p.get("side").and_then(Value::as_f64).unwrap_or(0.0);
    let stock = p.get("wall_stock").and_then(Value::as_f64).unwrap_or(0.0);
    let sub = |a: V, b: V| [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    let dot = |a: V, b: V| a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    let cross = |a: V, b: V| [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    let len = |a: V| dot(a, a).sqrt();
    let lerp = |a: V, b: V, t: f64| [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), a[2] + t * (b[2] - a[2])];
    // The wall: points and normals of the ruled strip.
    let total: f64 = low.windows(2).map(|w| len(sub(w[1], w[0]))).sum();
    let step = (total / 400.0).max(0.1);
    let mut wall: Vec<(V, V)> = Vec::new();
    for i in 0..low.len().saturating_sub(1) {
        let n = (len(sub(low[i + 1], low[i])) / step).ceil().max(1.0) as usize;
        for j in 0..=n {
            if j == n && i + 2 < low.len() {
                continue;
            }
            let t = j as f64 / n as f64;
            let (a, b) = (lerp(low[i], low[i + 1], t), lerp(high[i], high[i + 1], t));
            let along = sub(lerp(low[i + 1], high[i + 1], 0.5), lerp(low[i], high[i], 0.5));
            let normal = cross(along, sub(b, a));
            let m = len(normal).max(1e-12);
            for k in 0..=12 {
                wall.push((lerp(a, b, k as f64 / 12.0), normal.map(|x| x / m)));
            }
        }
    }
    // Tool samples along the cut moves, split into passes at each entry.
    let mut passes: Vec<Vec<(V, V)>> = Vec::new();
    let mut prev: Option<(V, V)> = None;
    let pose = |m: &Value| -> Option<(V, V)> {
        let tip = [0, 1, 2].map(|k| m["xyz"][k].as_f64().unwrap_or(0.0));
        let axis = [0, 1, 2].map(|k| m["axis"][k].as_f64().unwrap_or(0.0));
        (len(axis) > 0.0).then_some((tip, axis.map(|x| x / len(axis))))
    };
    for m in moves {
        let kind = m["kind"].as_str().unwrap_or("");
        let Some(q) = pose(m) else { continue };
        if kind == "entry" {
            passes.push(vec![prev.unwrap_or(q)]);
        }
        if kind == "entry" || kind == "cut" || kind == "retract" {
            if let (Some(a), Some(pass)) = (prev, passes.last_mut()) {
                let n = (len(sub(q.0, a.0)) / 0.05).ceil().max(1.0) as usize;
                for j in 1..=n {
                    let t = j as f64 / n as f64;
                    let axis = lerp(a.1, q.1, t);
                    pass.push((lerp(a.0, q.0, t), axis.map(|x| x / len(axis))));
                }
            }
        }
        prev = Some(q);
    }
    if passes.is_empty() {
        return Err("flank pass has no cut".into());
    }
    // Distance from a wall point to the side of the tool (negative inside it).
    let gap = |w: V, tool: &(V, V)| {
        let d = sub(w, tool.0);
        let s = dot(d, tool.1).clamp(0.0, flute);
        len(sub(d, tool.1.map(|x| x * s))) - r
    };
    let mut left = vec![f64::INFINITY; wall.len()];
    let mut after = Vec::new();
    let (mut entry_deg, mut exit_deg, mut engage, mut previous) = (0.0f64, 0.0f64, 0.0f64, stock.max(allow));
    for pass in &passes {
        let reach: Vec<f64> = par_map(wall.len(), |k| Ok(pass.iter().map(|t| gap(wall[k].0, t)).fold(f64::INFINITY, f64::min)))?;
        for (l, d) in left.iter_mut().zip(&reach) {
            *l = l.min(*d);
        }
        let now = left.iter().cloned().fold(f64::NEG_INFINITY, f64::max).max(0.0);
        engage = engage.max(previous - now);
        previous = now;
        after.push(now);
        // Where the pass first and last reaches its own depth, and the wall normal there.
        let depth = reach.iter().cloned().fold(f64::NEG_INFINITY, f64::max) + 1e-3;
        let touching: Vec<(usize, usize)> = par_map(pass.len(), |i| {
            let (mut best, mut at) = (f64::INFINITY, 0);
            for (k, (w, _)) in wall.iter().enumerate() {
                let g = gap(*w, &pass[i]);
                if g < best {
                    best = g;
                    at = k;
                }
            }
            Ok((if best <= depth { 1 } else { 0 }, at))
        })?;
        let first = touching.iter().position(|t| t.0 == 1);
        let last = touching.iter().rposition(|t| t.0 == 1);
        let angle = |a: usize, b: usize, k: usize| {
            let d = sub(pass[b].0, pass[a].0);
            let m = len(d);
            if m < 1e-12 { 0.0 } else { (dot(d, wall[k].1).abs() / m).min(1.0).asin().to_degrees() }
        };
        if let Some(i) = first.filter(|&i| i > 0) {
            entry_deg = entry_deg.max(angle(i - 1, i, touching[i].1));
        }
        if let Some(i) = last.filter(|&i| i + 1 < pass.len()) {
            exit_deg = exit_deg.max(angle(i, i + 1, touching[i].1));
        }
    }
    let (lo, hi) = left.iter().fold((f64::INFINITY, f64::NEG_INFINITY), |(a, b), &x| (a.min(x), b.max(x)));
    Ok(json!({
        "passes": passes.len(),
        "allowance_mm": allow,
        "wall_min_mm": lo + 0.0,
        "wall_max_mm": hi + 0.0,
        "overcut_mm": (allow - lo).max(0.0),
        "left_after_pass_mm": after,
        "max_engagement_mm": engage,
        "entry_angle_deg": entry_deg,
        "exit_angle_deg": exit_deg,
    }))
}

fn edge_report(job: &Value, moves: &[Value]) -> Result<Value> {
    let p = &job["parameters"];
    let path: Vec<[f64; 2]> = p["path"].as_array().ok_or("missing edge path")?.iter()
        .map(|q| [q[0].as_f64().unwrap_or(0.0), q[1].as_f64().unwrap_or(0.0)]).collect();
    let tan = (p["angle"].as_f64().ok_or("missing angle")?.to_radians() / 2.0).tan();
    let half = (p["angle"].as_f64().unwrap().to_radians() / 2.0).cos();
    let target = p["bevel"].as_f64().ok_or("missing bevel")? - p.get("allow").and_then(Value::as_f64).unwrap_or(0.0) / half;
    let right = p.get("air_side").and_then(Value::as_str) == Some("right");
    let closed = path.len() > 3 && (path[0][0] - path[path.len() - 1][0]).hypot(path[0][1] - path[path.len() - 1][1]) < 1e-9;
    // Signed distance from the material: positive on the free side.
    let segments: Vec<([f64; 2], [f64; 2])> = path.windows(2).map(|w| (w[0], w[1])).collect();
    let near = |q: [f64; 2]| -> (f64, usize) {
        let mut best = (f64::INFINITY, 0);
        for (k, (a, b)) in segments.iter().enumerate() {
            let d = [b[0] - a[0], b[1] - a[1]];
            let t = (((q[0] - a[0]) * d[0] + (q[1] - a[1]) * d[1]) / (d[0] * d[0] + d[1] * d[1]).max(1e-18)).clamp(0.0, 1.0);
            let dist = (q[0] - a[0] - t * d[0]).hypot(q[1] - a[1] - t * d[1]);
            if dist < best.0 {
                best = (dist, k);
            }
        }
        best
    };
    let inside = |q: [f64; 2]| {
        let mut odd = false;
        for (a, b) in &segments {
            if (a[1] > q[1]) != (b[1] > q[1]) && q[0] < a[0] + (q[1] - a[1]) * (b[0] - a[0]) / (b[1] - a[1]) {
                odd = !odd;
            }
        }
        odd
    };
    let area: f64 = segments.iter().map(|(a, b)| a[0] * b[1] - b[0] * a[1]).sum::<f64>() / 2.0;
    // A closed edge whose free side faces out has its material inside.
    let material_inside = closed && ((area > 0.0) == right || p.get("air_side").and_then(Value::as_str).unwrap_or("center") == "center");
    let free = |q: [f64; 2]| -> f64 {
        let (d, k) = near(q);
        if closed {
            return if inside(q) == material_inside { -d } else { d };
        }
        let (a, b) = segments[k];
        let cross = (b[0] - a[0]) * (q[1] - a[1]) - (b[1] - a[1]) * (q[0] - a[0]);
        // Material on the left of the path unless the tool moves left of it.
        let left_material = right || p.get("air_side").and_then(Value::as_str).unwrap_or("center") == "center";
        if (cross > 0.0) == left_material { -d } else { d }
    };
    // Cone positions below the top face, every 0.02 mm along entry and cut moves.
    let mut discs: Vec<[f64; 3]> = Vec::new();
    let (mut tip, mut plunge) = (f64::INFINITY, 0.0f64);
    let mut last: Option<P> = None;
    for m in moves {
        let Some(b) = point(m) else { continue };
        let kind = m["kind"].as_str().unwrap_or("");
        if let (Some(a), true) = (last, matches!(kind, "cut" | "entry")) {
            let n = ((b[0] - a[0]).hypot(b[1] - a[1]) / 0.02).ceil().max(1.0) as usize;
            for i in 0..=n {
                let t = i as f64 / n as f64;
                let q = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), a[2] + t * (b[2] - a[2])];
                if q[2] < 0.0 {
                    discs.push([q[0], q[1], -q[2] * tan]);
                    tip = tip.min(free([q[0], q[1]]));
                }
            }
            if kind == "entry" && b[2] < 0.0 {
                plunge = plunge.max(-b[2] * tan - free([b[0], b[1]]));
            }
        }
        last = Some(b);
    }
    let rmax = discs.iter().map(|d| d[2]).fold(0.0, f64::max).max(1e-3);
    let mut cells: std::collections::HashMap<(i64, i64), Vec<usize>> = std::collections::HashMap::new();
    let cell = |x: f64, y: f64| ((x / rmax).floor() as i64, (y / rmax).floor() as i64);
    for (k, d) in discs.iter().enumerate() {
        cells.entry(cell(d[0], d[1])).or_default().push(k);
    }
    let around = |q: [f64; 2], reach: i64, f: &mut dyn FnMut(&[f64; 3])| {
        let (i, j) = cell(q[0], q[1]);
        for di in -reach..=reach {
            for dj in -reach..=reach {
                for &k in cells.get(&(i + di, j + dj)).map(Vec::as_slice).unwrap_or(&[]) {
                    f(&discs[k]);
                }
            }
        }
    };
    // Chamfer width along the straight parts: how far into the material, square to the edge,
    // the discs reach from each edge point.
    let (mut lo, mut hi) = (f64::INFINITY, 0.0f64);
    for (k, (a, b)) in segments.iter().enumerate() {
        let d = [b[0] - a[0], b[1] - a[1]];
        let len = d[0].hypot(d[1]);
        let margin = 2.0 * rmax + 0.1;
        if len <= 2.0 * margin {
            continue;
        }
        let t = [d[0] / len, d[1] / len];
        let mid = [a[0] + 0.5 * d[0], a[1] + 0.5 * d[1]];
        let left = [-t[1], t[0]];
        let inward = if free([mid[0] + 1e-3 * left[0], mid[1] + 1e-3 * left[1]]) < 0.0 { left } else { [t[1], -t[0]] };
        let n = ((len - 2.0 * margin) / 0.05).ceil() as usize;
        for i in 0..=n {
            let s = margin + (len - 2.0 * margin) * i as f64 / n as f64;
            let e = [a[0] + s * t[0], a[1] + s * t[1]];
            // The cut part of the ray that starts at the edge: discs met further in, past an
            // uncut gap, belong to another side.
            let mut spans: Vec<(f64, f64)> = Vec::new();
            around(e, 2, &mut |c| {
                let w = [e[0] - c[0], e[1] - c[1]];
                let wm = w[0] * inward[0] + w[1] * inward[1];
                let disc = wm * wm - (w[0] * w[0] + w[1] * w[1]) + c[2] * c[2];
                if disc >= 0.0 && -wm + disc.sqrt() > 0.0 {
                    spans.push((-wm - disc.sqrt(), -wm + disc.sqrt()));
                }
            });
            spans.sort_by(|p, q| p.0.total_cmp(&q.0));
            let mut leg = 0.0f64;
            for (from, to) in spans {
                if from > leg + 1e-9 {
                    break;
                }
                leg = leg.max(to);
            }
            // Only the part of the ray nearest this side of the edge counts: past it the cut
            // belongs to the chamfer of a neighbouring side.
            let own = |s: f64| near([e[0] + s * inward[0], e[1] + s * inward[1]]).1 == k;
            if leg > target && !own(leg) {
                let (mut inn, mut out) = (0.0, leg);
                for _ in 0..40 {
                    let mid = 0.5 * (inn + out);
                    if own(mid) { inn = mid } else { out = mid }
                }
                leg = inn.max(target.min(leg));
            }
            lo = lo.min(leg);
            hi = hi.max(leg);
        }
    }
    let mut out = json!({
        "target_mm": target,
        "chamfer_min_mm": if lo.is_finite() { lo } else { 0.0 },
        "chamfer_max_mm": hi,
        "tip_clearance_mm": if tip.is_finite() { tip + 0.0 } else { 0.0 },
        "entry_in_material_mm": plunge.max(0.0),
    });
    if closed {
        // The top face of the material on a grid: cut points past the target band, and points
        // of the band left uncut.
        let g = (target / 10.0).clamp(0.005, 0.05);
        let (mut x0, mut y0, mut x1, mut y1) = (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
        for q in &path {
            x0 = x0.min(q[0]);
            y0 = y0.min(q[1]);
            x1 = x1.max(q[0]);
            y1 = y1.max(q[1]);
        }
        // Inside the edge, or round it by the cone's reach for an edge with material outside.
        let pad = rmax + target;
        let (x0, y0, x1, y1) = (x0 - pad, y0 - pad, x1 + pad, y1 + pad);
        let (nx, ny) = (((x1 - x0) / g).ceil() as usize, ((y1 - y0) / g).ceil() as usize);
        let rows = par_map(ny, |j| {
            let (mut over, mut short) = (0.0f64, 0.0f64);
            for i in 0..nx {
                let q = [x0 + (i as f64 + 0.5) * g, y0 + (j as f64 + 0.5) * g];
                let d = -free(q);
                if d <= 0.0 {
                    continue;
                }
                let mut cut = false;
                around(q, 1, &mut |c| cut |= (q[0] - c[0]).hypot(q[1] - c[1]) <= c[2]);
                if cut {
                    over = over.max(d - target);
                } else if d < target {
                    short = short.max(target - d);
                }
            }
            Ok((over, short))
        })?;
        out["overcut_mm"] = json!(rows.iter().map(|r| r.0).fold(0.0, f64::max));
        out["uncut_mm"] = json!(rows.iter().map(|r| r.1).fold(0.0, f64::max));
        out["grid_mm"] = json!(g);
    }
    Ok(out)
}
