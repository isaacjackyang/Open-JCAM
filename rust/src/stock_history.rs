//! Ordered cell updates for reversible stock inspection.
use crate::{methods, parts, Result};
use serde::Deserialize;
use serde_json::{json, Value};
type P = [f64; 3];
#[derive(Deserialize)]
struct Shape {
    shape: String,
    radius_mm: f64,
    #[serde(default)]
    corner_radius_mm: f64,
    #[serde(default)]
    tip_radius_mm: f64,
    angle_deg: f64,
}

/// Height of a bull-nose cutter's lower surface above its tip at radial distance `rho`.
fn bull_drop(rho: f64, r: f64, corner: f64) -> f64 {
    let core = r - corner;
    if rho <= core {
        return 0.;
    }
    let e = rho - core;
    corner - (corner * corner - e * e).max(0.).sqrt()
}

/// Lowest bull-nose tip over a grid centre along a straight move; the
/// tip plus lower-surface offset is convex in the path parameter.
#[allow(clippy::too_many_arguments)]
fn bull_tip(z0: f64, vz: f64, length: f64, along: f64, off: f64, start: f64, end: f64, r: f64, corner: f64) -> f64 {
    let height = |s: f64| z0 + s * vz / length + bull_drop(off.hypot(s - along), r, corner);
    let (mut a, mut b) = (start, end);
    for _ in 0..60 {
        let third = (b - a) / 3.;
        if height(a + third) <= height(b - third) {
            b -= third;
        } else {
            a += third;
        }
    }
    height((a + b) / 2.).min(height(start)).min(height(end))
}
#[derive(Deserialize)]
struct Geometry {
    setup: String,
    bounds_mm: [P; 2],
    bounds_source: String,
    nx: f64,
    ny: f64,
    cell_mm: [f64; 2],
    triangles: Vec<[P; 3]>,
    grid: Vec<Vec<f64>>,
    grid_cell: f64,
    shapes: Vec<Shape>,
    passes: Value,
    segments: Vec<(f64, f64, f64, P, P, bool)>,
    last_step: f64,
}
struct Grid {
    origin: P,
    nx: usize,
    ny: usize,
    dx: f64,
    dy: f64,
    visits: usize,
    visit_limit: usize,
}
impl Grid {
    fn visit(&mut self, b: [f64; 4], mut f: impl FnMut(usize, f64, f64)) -> Result<()> {
        let [x0, y0, x1, y1] = b;
        let lowx = ((x0 - self.origin[0]) / self.dx).floor() as usize;
        let lowy = ((y0 - self.origin[1]) / self.dy).floor() as usize;
        let highx = self
            .nx
            .min(((x1 - self.origin[0]) / self.dx).ceil() as usize);
        let highy = self
            .ny
            .min(((y1 - self.origin[1]) / self.dy).ceil() as usize);
        self.visits += highx.saturating_sub(lowx) * highy.saturating_sub(lowy);
        if self.visits > self.visit_limit {
            return Err("material replay workload exceeded; increase grid pitch".into());
        }
        for y in lowy..highy {
            for x in lowx..highx {
                f(
                    y * self.nx + x,
                    self.origin[0] + (x as f64 + 0.5) * self.dx,
                    self.origin[1] + (y as f64 + 0.5) * self.dy,
                );
            }
        }
        Ok(())
    }
}
pub fn history(request: &Value) -> Result<Value> {
    let part = request.get("project").unwrap_or(request);
    let mut plan = crate::preview_cache::prepared("history", Some(request), ||
        methods::progress_span(0.0, 0.5, || parts::plan(part)))?;
    let manual = request.get("preview_pitch_mm").is_some();
    let display = crate::milling_stock::preview_part(part, request)?;
    let mut descriptor = methods::workflow_owned(
        "stock_geometry",
        vec![
            display.into_owned(),
            plan["operations"].take(),
            plan["trace"].take(),
        ],
    )?;
    if request["playback"] == true {
        descriptor["segments"] = methods::workflow_owned(
            "playback_segments",
            vec![descriptor["segments"].take(), descriptor["shapes"].clone()],
        )?;
    }
    let mut d: Geometry = serde_json::from_value(descriptor).map_err(|e| e.to_string())?;
    // Manual playback can spend more time on a dense finishing pass.
    // Keep a hard bound on both sweep work and the serialized changes.
    if manual {
        return sample(&d, true);
    }
    if request["playback"] == true && part["inspection_stock"]["pitch_mm"].is_null() {
        let [lo, hi] = d.bounds_mm;
        let (w,h) = (hi[0]-lo[0],hi[1]-lo[1]);
        let pitch = (w.max(h)/480.).max(0.01);
        // Estimate the rectangles visited by the replay before raising its
        // density. Leave long finishing programs at the regular resolution.
        let work: f64 = d.segments.iter().filter(|s|s.3[2].min(s.4[2])<hi[2]).map(|s|{
            let dia=2.*d.shapes[s.1 as usize].radius_mm;
            ((s.3[0]-s.4[0]).abs()+dia+pitch)*((s.3[1]-s.4[1]).abs()+dia+pitch)
        }).sum();
        if work < 4_000_000. * pitch * pitch && pitch < d.cell_mm[0] {
            let old = (d.nx,d.ny,d.cell_mm);
            d.nx=(w/pitch).ceil();
            d.ny=(h/pitch).ceil();
            d.cell_mm=[w/d.nx,h/d.ny];
            match sample(&d, false) {
                Err(error) if error.ends_with("increase grid pitch") => (d.nx,d.ny,d.cell_mm)=old,
                result=>return result,
            }
        }
    }
    match sample(&d, false) {
        Err(error) if part["inspection_stock"]["pitch_mm"].is_null()
            && error.ends_with("increase grid pitch") => {
            let [lo, hi] = d.bounds_mm;
            let (w, h) = (hi[0] - lo[0], hi[1] - lo[1]);
            let pitch = (w.max(h) / 128.).max(0.01);
            d.nx = (w / pitch).ceil();
            d.ny = (h / pitch).ceil();
            d.cell_mm = [w / d.nx, h / d.ny];
            sample(&d, false)
        }
        result => result,
    }
}

fn sample(d: &Geometry, manual: bool) -> Result<Value> {
    let max_updates = if manual { 1_800_000 } else { 800_000 };
    let [lo, hi] = d.bounds_mm;
    let [dx, dy] = d.cell_mm;
    let mut grid = Grid {
        origin: lo,
        nx: d.nx as usize,
        ny: d.ny as usize,
        dx,
        dy,
        visits: 0,
        visit_limit: if manual { 32_000_000 } else { 15_000_000 },
    };
    let mut actual = vec![hi[2]; grid.nx * grid.ny];
    let mut nominal: Vec<Option<f64>> = vec![None; actual.len()];
    let target = if !d.triangles.is_empty() {
        for &[a, b, c] in &d.triangles {
            let (ux, uy, uz) = (b[0] - a[0], b[1] - a[1], b[2] - a[2]);
            let (vx, vy, vz) = (c[0] - a[0], c[1] - a[1], c[2] - a[2]);
            let det = ux * vy - uy * vx;
            if det.abs() < 1e-12 {
                continue;
            }
            grid.visit(
                [
                    a[0].min(b[0]).min(c[0]),
                    a[1].min(b[1]).min(c[1]),
                    a[0].max(b[0]).max(c[0]),
                    a[1].max(b[1]).max(c[1]),
                ],
                |i, x, y| {
                    let u = ((x - a[0]) * vy - (y - a[1]) * vx) / det;
                    let v = (ux * (y - a[1]) - uy * (x - a[0])) / det;
                    if u.min(v).min(1. - u - v) >= -1e-10 {
                        let z = a[2] + u * uz + v * vz;
                        nominal[i] = Some(nominal[i].unwrap_or(z).max(z));
                    }
                },
            )?;
        }
        "step"
    } else if !d.grid.is_empty() {
        grid.visit(
            [
                0.,
                0.,
                d.grid[0].len() as f64 * d.grid_cell,
                d.grid.len() as f64 * d.grid_cell,
            ],
            |i, x, y| {
                if x >= 0. && y >= 0. {
                    nominal[i] = d
                        .grid
                        .get((y / d.grid_cell).floor() as usize)
                        .and_then(|row| row.get((x / d.grid_cell).floor() as usize))
                        .copied();
                }
            },
        )?;
        "operation_grid"
    } else {
        "none"
    };
    let mut frames = Vec::new();
    let mut contacts = Vec::new();
    let mut updates = 0;
    let segments = d.segments.len();
    for (k, (step, n, owner, a, b, cutting)) in d.segments.iter().copied().enumerate() {
        if k % 256 == 0 {
            methods::report_part("stock", 0.5, 1.0, k as f64 / segments.max(1) as f64);
        }
        if a[2].min(b[2]) >= hi[2] {
            continue;
        }
        let shape = &d.shapes[n as usize];
        let r = shape.radius_mm;
        let half_angle = shape.angle_deg.to_radians()/2.;
        let nose = shape.tip_radius_mm;
        let tangent = nose*half_angle.cos();
        let shift = nose*(1./half_angle.sin()-1.);
        let cot = 1./half_angle.tan();
        let (vx, vy, vz) = (b[0] - a[0], b[1] - a[1], b[2] - a[2]);
        let length = vx.hypot(vy);
        if shape.shape == "drill" && length > 1e-9 && cutting {
            return Err("drill replay requires axial feed".into());
        }
        let slope = if shape.shape == "drill" {
            1. / (shape.angle_deg.to_radians() / 2.).tan()
        } else {
            0.
        };
        let mut change = Vec::new();
        grid.visit(
            [
                a[0].min(b[0]) - r,
                a[1].min(b[1]) - r,
                a[0].max(b[0]) + r,
                a[1].max(b[1]) + r,
            ],
            |i, x, y| {
                let (px, py) = (x - a[0], y - a[1]);
                let (along, off) = if length > 0. {
                    ((px * vx + py * vy) / length, (px * vy - py * vx) / length)
                } else {
                    (0., px.hypot(py))
                };
                let h2 = r * r - off * off;
                if h2 < 0. {
                    return;
                }
                let half = h2.sqrt();
                let start = 0_f64.max(along - half);
                let end = length.min(along + half);
                if start > end {
                    return;
                }
                let s = match shape.shape.as_str() {
                    "bull" | "v" if length > 0. && vz != 0. => {
                        let c = shape.corner_radius_mm;
                        let (mut left, mut right) = (start, end);
                        for _ in 0..36 {
                            let mid = (left + right) / 2.;
                            let dist = off.hypot(mid - along);
                            let q = (dist - (r-c)).max(0.);
                            let grad = if shape.shape=="v" {
                                if dist < tangent {dist/(nose*nose-dist*dist).max(1e-30).sqrt()} else {cot}
                            } else {q/(c*c-q*q).max(1e-30).sqrt()};
                            if vz*dist + length*grad*(mid-along) < 0. || (dist == 0. && vz<0.) {
                                left = mid;
                            } else {
                                right = mid;
                            }
                        }
                        (left+right)/2.
                    }
                    "bull" | "v" => along,
                    "ball" if length > 0. => along - half * vz / length.hypot(vz),
                    "drill" if length > 0. => {
                        let grad = vz / length;
                        if grad.abs() < slope {
                            along - off.abs() * grad / (slope * slope - grad * grad).sqrt()
                        } else if grad >= 0. {
                            start
                        } else {
                            end
                        }
                    }
                    _ if vz >= 0. => start,
                    _ => end,
                }
                .clamp(start, end);
                let mut z = if length > 0. {
                    a[2] + s * vz / length
                } else {
                    a[2].min(b[2])
                };
                if shape.shape == "ball" {
                    z += r - (h2 - (s - along).powi(2)).max(0.).sqrt();
                }
                if shape.shape == "bull" {
                    let c = shape.corner_radius_mm;
                    let q = (off.hypot(s-along) - (r-c)).max(0.);
                    z += c - (c*c-q*q).max(0.).sqrt();
                }
                if shape.shape == "drill" {
                    z += slope * off.hypot(s - along);
                }
                if shape.shape == "v" {
                    let rho=off.hypot(s-along);
                    z += if rho<=tangent {nose-(nose*nose-rho*rho).max(0.).sqrt()} else {rho*cot-shift};
    }
                if shape.shape == "flat" && shape.corner_radius_mm > 0. {
                    let c = shape.corner_radius_mm;
                    z = if length > 0. {
                        bull_tip(a[2], vz, length, along, off, start, end, r, c)
                    } else {
                        a[2].min(b[2]) + bull_drop(off.abs(), r, c)
                    };
                }
                z = z.max(lo[2]);
                if z < actual[i] - 1e-9 {
                    actual[i] = z;
                    change.push(json!(i));
                    change.push(json!(z));
                }
            },
        )?;
        if !change.is_empty() {
            updates += change.len() / 2;
            if updates > max_updates {
                return Err("material replay exceeds update budget; increase grid pitch".into());
            }
            let step = if step.fract() == 0.0 {
                json!(step as usize)
            } else {
                json!(step)
            };
            frames.push(Value::Array(vec![step.clone(), json!(owner), Value::Array(change)]));
            if !cutting {
                contacts.push(step);
            }
        }
    }
    let mut result =
        json!({"setup":d.setup,"bounds_mm":d.bounds_mm,"bounds_source":d.bounds_source,"nx":d.nx,"ny":d.ny,"cell_mm":d.cell_mm,"passes":d.passes,"last_step":d.last_step,"target_z_mm":nominal,"target_source":target,"positioning_contact_steps":contacts});
    result["frames"]=Value::Array(frames);
    Ok(result)
}
