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
    if matches!(method, "zrough" | "semi" | "rest_rough" | "rest_flat" | "mesh_rough") {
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
                z.limit[j * nx + i] = lim;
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

pub fn report(job: &Value) -> Result<Value> {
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
