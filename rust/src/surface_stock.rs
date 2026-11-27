use crate::{surface, Result};
use serde_json::{json, Value};

struct Grid {
    ox: f64,
    oy: f64,
    dx: f64,
    dy: f64,
    nx: usize,
    ny: usize,
    visits: usize,
}
impl Grid {
    fn visit(&mut self, bounds: [f64; 4], mut apply: impl FnMut(usize, f64, f64)) -> Result<()> {
        let [lo, hi, b, t] = bounds;
        let i0 = self.nx.min(((lo - self.ox) / self.dx).floor() as usize);
        let i1 = self.nx.min(((hi - self.ox) / self.dx).ceil() as usize);
        let j0 = self.ny.min(((b - self.oy) / self.dy).floor() as usize);
        let j1 = self.ny.min(((t - self.oy) / self.dy).ceil() as usize);
        self.visits += (i1 - i0) * (j1 - j0);
        if self.visits > 8_000_000 {
            return Err("surface audit workload exceeds limit".into());
        }
        for j in j0..j1 {
            for i in i0..i1 {
                apply(
                    j * self.nx + i,
                    self.ox + (i as f64 + 0.5) * self.dx,
                    self.oy + (j as f64 + 0.5) * self.dy,
                );
            }
        }
        Ok(())
    }
}
pub fn simulate(job: &Value) -> Result<Value> {
    let plan = surface::plan(job)?;
    let tris: Vec<[[f64; 3]; 3]> =
        serde_json::from_value(job["triangles_mm"].clone()).map_err(|e| e.to_string())?;
    let min = |k: usize| {
        tris.iter()
            .flatten()
            .map(|p| p[k])
            .fold(f64::INFINITY, f64::min)
    };
    let max = |k: usize| {
        tris.iter()
            .flatten()
            .map(|p| p[k])
            .fold(f64::NEG_INFINITY, f64::max)
    };
    let (ox, oy) = (min(0), min(1));
    let (w, h) = (max(0) - ox, max(1) - oy);
    let pitch = job["audit_pitch_mm"].as_f64().unwrap_or(w.max(h) / 100.0);
    let (nx, ny) = (
        (w / pitch).ceil().max(1.0) as usize,
        (h / pitch).ceil().max(1.0) as usize,
    );
    if nx > 250000 / ny {
        return Err("surface audit grid exceeds 250000 cells".into());
    }
    let (dx, dy) = (w / nx as f64, h / ny as f64);
    let top = job["stock_top_mm"].as_f64().unwrap();
    let bottom = job["stock_bottom_mm"].as_f64().unwrap_or_else(|| min(2));
    let mut grid = Grid {
        ox,
        oy,
        dx,
        dy,
        nx,
        ny,
        visits: 0,
    };
    let mut actual = vec![top; nx * ny];
    let mut target = vec![None; nx * ny];
    for [a, b, c] in tris {
        let u: [f64; 3] = std::array::from_fn(|k| b[k] - a[k]);
        let v: [f64; 3] = std::array::from_fn(|k| c[k] - a[k]);
        let det = u[0] * v[1] - u[1] * v[0];
        if det == 0.0 {
            continue;
        }
        grid.visit(
            [
                a[0].min(b[0]).min(c[0]),
                a[0].max(b[0]).max(c[0]),
                a[1].min(b[1]).min(c[1]),
                a[1].max(b[1]).max(c[1]),
            ],
            |i, x, y| {
                let s = ((x - a[0]) * v[1] - (y - a[1]) * v[0]) / det;
                let t = (u[0] * (y - a[1]) - u[1] * (x - a[0])) / det;
                if s.min(t).min(1.0 - s - t) >= -1e-12 {
                    let z = a[2] + s * u[2] + t * v[2];
                    target[i] = Some(z.max(target[i].unwrap_or(z)));
                }
            },
        )?;
    }
    let r = job["ball_diameter_mm"].as_f64().unwrap() / 2.0;
    for seg in plan.moves.windows(2) {
        if !matches!(seg[1].kind, "cut" | "entry") {
            continue;
        }
        let [x, y, z] = seg[0].xyz;
        let [u, v, w] = seg[1].xyz;
        let len = (u - x).hypot(v - y);
        let dz = w - z;
        grid.visit(
            [u.min(x) - r, u.max(x) + r, v.min(y) - r, v.max(y) + r],
            |i, cx, cy| {
                let cut_z = if len > 0.0 {
                    let (ux, uy) = ((u - x) / len, (v - y) / len);
                    let along = (cx - x) * ux + (cy - y) * uy;
                    let off = (cx - x) * uy - (cy - y) * ux;
                    let h2 = r * r - off * off;
                    if h2 < 0.0 {
                        return;
                    }
                    let half = h2.sqrt();
                    let lo = (along - half).max(0.0);
                    let hi = (along + half).min(len);
                    if lo > hi {
                        return;
                    }
                    let s = (along - half * dz / len.hypot(dz)).clamp(lo, hi);
                    z + s * dz / len + r - (h2 - (s - along).powi(2)).max(0.0).sqrt()
                } else {
                    let h2 = r * r - (cx - x).powi(2) - (cy - y).powi(2);
                    if h2 < 0.0 {
                        return;
                    }
                    z.min(w) + r - h2.sqrt()
                };
                actual[i] = bottom.max(actual[i].min(cut_z));
            },
        )?;
    }
    let (mut gouge, mut rest, mut cells) = (0.0_f64, 0.0_f64, 0);
    for (&a, t) in actual.iter().zip(&target) {
        if let Some(v) = t {
            gouge = gouge.max(v - a);
            rest = rest.max(a - v);
            cells += 1;
        }
    }
    if cells == 0 {
        return Err("audit grid misses target; decrease pitch".into());
    }
    Ok(
        json!({"fixture_hits":plan.hits,"dimensions":[nx,ny],"origin_xy_mm":[ox,oy],"cell_mm":[dx,dy],"stock_z_mm":actual,"target_z_mm":target,"removed_mm3":actual.iter().map(|a|top-a).sum::<f64>()*dx*dy,"max_gouge_mm":gouge,"max_remaining_mm":rest,"compared_cells":cells,"verification":"sampled_surface_stock"}),
    )
}
