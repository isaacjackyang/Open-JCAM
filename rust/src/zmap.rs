//! Stock simulation of three-axis cuts against a large cached design mesh, for the native core.
//!
//! The stock is a Z-map: one height per square cell of the setup's XY plane, starting at the
//! stock top. Every traced move of a flat, bull-nose, ball or drill tool lowers the cells under
//! its swept profile. Each move is split into pieces no longer than a cell, and a cell takes
//! the lowest of the profile heights at the piece's ends and at its XY-nearest point; those
//! are heights the tool really reaches, so the simulated stock never lies below the true cut.
//! A gouge (stock below the design) is therefore real to within the cell pitch, and leftover
//! material is reported per operation. The design height of a cell is the highest point of
//! the full-resolution mesh over the cell centre. Rapids that would cut stock are reported.
use crate::{meshcam, Result};
use serde_json::{json, Value};

/// Cells in one Z-map.
pub const MAX_CELLS: usize = 16_000_000;
/// Stock below the design by more than this is a gouge.
pub const GOUGE_TOLERANCE_MM: f64 = 0.002;
/// A rapid that removes more than this is reported as cutting stock.
pub const RAPID_TOLERANCE_MM: f64 = 0.001;

type P = [f64; 3];

#[derive(Clone, Copy)]
enum Profile {
    /// Flat end mill with corner radius (0 for a square end, the radius for a ball).
    Mill { radius: f64, corner: f64 },
    /// Drill point: height rises by `slope` per mm from the axis.
    Point { radius: f64, slope: f64 },
}

impl Profile {
    fn of(tool: &Value) -> Option<Self> {
        let radius = tool["diameter_mm"].as_f64()? / 2.0;
        match tool["role"].as_str()? {
            "ball" => Some(Profile::Mill { radius, corner: radius }),
            "flat" | "bull" => Some(Profile::Mill { radius, corner: tool["corner_radius_mm"].as_f64().unwrap_or(0.0).min(radius) }),
            "drill" => {
                let half = tool["point_angle_deg"].as_f64().unwrap_or(118.0).to_radians() / 2.0;
                Some(Profile::Point { radius, slope: 1.0 / half.tan() })
            }
            _ => None,
        }
    }
    fn radius(&self) -> f64 {
        match *self {
            Profile::Mill { radius, .. } | Profile::Point { radius, .. } => radius,
        }
    }
    /// Height of the cutting surface above the tip at XY distance d, or None outside the tool.
    fn lift(&self, d: f64) -> Option<f64> {
        match *self {
            Profile::Mill { radius, corner } => {
                if d > radius {
                    return None;
                }
                let flat = radius - corner;
                if d <= flat {
                    Some(0.0)
                } else {
                    let e = d - flat;
                    Some(corner - (corner * corner - e * e).max(0.0).sqrt())
                }
            }
            Profile::Point { radius, slope } => (d <= radius).then_some(d * slope),
        }
    }
}

struct Grid {
    lo: [f64; 2],
    pitch: f64,
    nx: usize,
    ny: usize,
}

impl Grid {
    fn centre(&self, i: usize, j: usize) -> [f64; 2] {
        [self.lo[0] + (i as f64 + 0.5) * self.pitch, self.lo[1] + (j as f64 + 0.5) * self.pitch]
    }
    fn span(&self, lo: f64, hi: f64, axis: usize) -> Option<(usize, usize)> {
        let n = if axis == 0 { self.nx } else { self.ny };
        let a = ((lo - self.lo[axis]) / self.pitch - 0.5).ceil().max(0.0);
        let b = ((hi - self.lo[axis]) / self.pitch - 0.5).floor().min(n as f64 - 1.0);
        (a <= b).then(|| (a as usize, b as usize))
    }
}

/// The highest design point over each cell centre (NEG_INFINITY off the part).
fn design_heights(ws: &meshcam::Surface, g: &Grid) -> Result<Vec<f32>> {
    // Every band visits the full design. One band per worker is enough
    // here because each cell is independent and there is no summation.
    let bands = crate::meshcam::worker_threads().min(g.ny).clamp(1, 32);
    let rows = g.ny.div_ceil(bands);
    let parts = meshcam::par_map_report(Some("stock"), bands, |b| -> Result<Vec<f32>> {
        let (r0, r1) = (b * rows, ((b + 1) * rows).min(g.ny));
        let mut out = vec![f32::NEG_INFINITY; (r1.saturating_sub(r0)) * g.nx];
        if r0 >= r1 {
            return Ok(out);
        }
        for t in 0..ws.tris.len() {
            let tri = ws.tri(t);
            let (x0, x1) = (tri[0][0].min(tri[1][0]).min(tri[2][0]), tri[0][0].max(tri[1][0]).max(tri[2][0]));
            let (y0, y1) = (tri[0][1].min(tri[1][1]).min(tri[2][1]), tri[0][1].max(tri[1][1]).max(tri[2][1]));
            let (Some((i0, i1)), Some((j0, j1))) = (g.span(x0, x1, 0), g.span(y0, y1, 1)) else { continue };
            let (j0, j1) = (j0.max(r0), j1.min(r1 - 1));
            if j0 > j1 {
                continue;
            }
            let (a, b, c) = (tri[0], tri[1], tri[2]);
            let d = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
            if d.abs() < 1e-14 {
                continue;
            }
            for j in j0..=j1 {
                for i in i0..=i1 {
                    let [x, y] = g.centre(i, j);
                    let u = ((x - a[0]) * (c[1] - a[1]) - (y - a[1]) * (c[0] - a[0])) / d;
                    let v = ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0])) / d;
                    if u < -1e-9 || v < -1e-9 || u + v > 1.0 + 1e-9 {
                        continue;
                    }
                    let z = (a[2] + u * (b[2] - a[2]) + v * (c[2] - a[2])) as f32;
                    let k = (j - r0) * g.nx + i;
                    out[k] = out[k].max(z);
                }
            }
        }
        Ok(out)
    })?;
    Ok(parts.concat())
}

/// One straight piece of a traced move.
struct Piece {
    a: P,
    b: P,
    tool: usize,
    rapid: bool,
    op: usize,
    sample: usize,
}

/// Simulate the stock of the part's first Z-up setup, if its CAD is a cached large mesh.
pub fn verify(part: &Value, reports: &Value, trace: &Value) -> Result<Option<Value>> {
    if !part["cad"]["mesh"].is_object() {
        return Ok(None);
    }
    verify_with(part, reports, trace)
}

/// The same against any CAD the part carries: a cached mesh, or the triangles of its faces.
pub fn verify_any(part: &Value, reports: &Value, trace: &Value) -> Result<Option<Value>> {
    if !part["cad"]["mesh"].is_object() && !part["cad"]["faces"].is_array() {
        return Ok(None);
    }
    verify_with(part, reports, trace)
}

/// The design's triangles in a setup's frame.
fn design(cad: &Value, setup: &Value) -> Result<meshcam::Surface> {
    if cad["mesh"].is_object() {
        return meshcam::workpiece(cad, setup);
    }
    let origin: P = std::array::from_fn(|k| setup["model_origin_mm"][k].as_f64().unwrap_or(0.0));
    let axes: [P; 3] = std::array::from_fn(|r| std::array::from_fn(|k| setup["model_axes"][r][k].as_f64().unwrap_or(0.0)));
    let mut tris = Vec::new();
    for face in cad["faces"].as_array().ok_or("missing CAD faces")? {
        for t in face["triangles_mm"].as_array().into_iter().flatten() {
            let tri: [[f32; 3]; 3] = std::array::from_fn(|j| {
                let v: P = std::array::from_fn(|k| t[j][k].as_f64().unwrap_or(0.0) - origin[k]);
                std::array::from_fn(|r| (axes[r][0] * v[0] + axes[r][1] * v[1] + axes[r][2] * v[2]) as f32)
            });
            tris.push(tri);
        }
    }
    if tris.is_empty() {
        return Err("the CAD has no triangles".into());
    }
    Ok(meshcam::Surface { drive: tris.len(), tris })
}

fn verify_with(part: &Value, reports: &Value, trace: &Value) -> Result<Option<Value>> {
    let reports = reports.as_array().ok_or("missing operations")?;
    let Some(first) = reports.iter().find(|r| r["plan"]["coordinates"] == "XYZ") else {
        return Ok(None);
    };
    let setup = part["setups"].as_array().and_then(|s| s.iter().find(|s| s["id"] == first["setup"])).ok_or("missing setup")?;
    if setup["escape"] != "Z" {
        return Ok(None);
    }
    let origin: P = std::array::from_fn(|k| setup["origin_mm"][k].as_f64().unwrap_or(0.0));
    let ws = design(&part["cad"], setup)?;
    let (mut lo, mut hi) = ([f64::INFINITY; 3], [f64::NEG_INFINITY; 3]);
    for t in &ws.tris {
        for p in t {
            for k in 0..3 {
                lo[k] = lo[k].min(p[k] as f64);
                hi[k] = hi[k].max(p[k] as f64);
            }
        }
    }
    // Operations simulated here, their tools, and the ones left out with the reason.
    let mut ops = Vec::new();
    let mut skipped = Vec::new();
    let mut profiles = Vec::new();
    for r in reports {
        let why = if r["setup"] != setup["id"] {
            Some("other setup")
        } else if r["plan"]["coordinates"] != "XYZ" {
            Some("not three-axis")
        } else {
            None
        };
        let tool = part["tools"].as_array().and_then(|t| t.iter().find(|t| t["id"] == r["tool"]));
        match (why, tool.and_then(Profile::of)) {
            (None, Some(profile)) => {
                ops.push(r["id"].clone());
                profiles.push(profile);
            }
            (why, _) => skipped.push(json!({"op": r["id"], "reason": why.unwrap_or("tool shape")})),
        }
    }
    let reach = profiles.iter().map(Profile::radius).fold(0.0, f64::max);
    let settings = &part["inspection_stock"];
    let top = settings["max_mm"][2].as_f64().map_or(hi[2], |z| z - origin[2]).max(hi[2]);
    let span = (hi[0] - lo[0]).max(hi[1] - lo[1]) + 2.0 * reach;
    let mut pitch = settings["pitch_mm"].as_f64().unwrap_or((span / 1000.0).max(0.005));
    let (x0, y0) = (lo[0] - reach, lo[1] - reach);
    let fit = |pitch: f64| (((hi[0] + reach - x0) / pitch).ceil() as usize).max(1) * (((hi[1] + reach - y0) / pitch).ceil() as usize).max(1);
    while fit(pitch) > MAX_CELLS {
        pitch *= 1.25;
    }
    let g = Grid {
        lo: [x0, y0],
        pitch,
        nx: (((hi[0] + reach - x0) / pitch).ceil() as usize).max(1),
        ny: (((hi[1] + reach - y0) / pitch).ceil() as usize).max(1),
    };
    let design = crate::methods::progress_span(0.0, 0.35, || design_heights(&ws, &g))?;

    // Split every traced move of the simulated operations into pieces at most a cell long.
    let mut pieces = Vec::new();
    let mut prev: Option<P> = None;
    for (i, m) in trace.as_array().ok_or("missing trace")?.iter().enumerate() {
        let q: P = std::array::from_fn(|k| m["q"][k].as_f64().unwrap_or(0.0) - origin[k]);
        let a = prev.replace(q);
        let Some(op) = ops.iter().position(|o| *o == m["op"]) else { continue };
        let Some(a) = a else { continue };
        let len = ((q[0] - a[0]).powi(2) + (q[1] - a[1]).powi(2)).sqrt().max((q[2] - a[2]).abs());
        let n = (len / pitch).ceil().max(1.0) as usize;
        let at = |s: f64| -> P { std::array::from_fn(|k| a[k] + (q[k] - a[k]) * s) };
        for s in 0..n {
            pieces.push(Piece { a: at(s as f64 / n as f64), b: at((s + 1) as f64 / n as f64), tool: op, rapid: m["kind"] == "rapid", op, sample: i });
        }
    }

    // Keep the reference 128-band reduction order even on one worker.
    // Band boundaries influence f64 volume sums, never the sampling pitch.
    let rows = g.ny.div_ceil(128);
    let bands = g.ny.div_ceil(rows);
    type Band = (Vec<f32>, Vec<f64>, Option<(usize, usize)>);
    let done = crate::methods::progress_span(0.35, 1.0, || meshcam::par_map_report(Some("stock"), bands, |b| -> Result<Band> {
        let (r0, r1) = (b * rows, ((b + 1) * rows).min(g.ny));
        let mut z = vec![top as f32; r1.saturating_sub(r0) * g.nx];
        let mut removed = vec![0.0f64; ops.len()];
        let mut rapid: Option<(usize, usize)> = None;
        if r0 >= r1 {
            return Ok((z, removed, rapid));
        }
        let (band_lo, band_hi) = (g.lo[1] + r0 as f64 * g.pitch, g.lo[1] + r1 as f64 * g.pitch);
        for p in &pieces {
            let profile = profiles[p.tool];
            let r = profile.radius();
            if p.a[1].min(p.b[1]) - r > band_hi || p.a[1].max(p.b[1]) + r < band_lo || p.a[2].min(p.b[2]) >= top {
                continue;
            }
            let (Some((i0, i1)), Some((j0, j1))) = (
                g.span(p.a[0].min(p.b[0]) - r, p.a[0].max(p.b[0]) + r, 0),
                g.span(p.a[1].min(p.b[1]) - r, p.a[1].max(p.b[1]) + r, 1),
            ) else {
                continue;
            };
            let (j0, j1) = (j0.max(r0), j1.min(r1 - 1));
            let d = [p.b[0] - p.a[0], p.b[1] - p.a[1]];
            let ll = d[0] * d[0] + d[1] * d[1];
            let mut cut = 0.0;
            for j in j0..=j1 {
                for i in i0..=i1 {
                    let c = g.centre(i, j);
                    let height = |s: f64| -> f64 {
                        let x = p.a[0] + d[0] * s - c[0];
                        let y = p.a[1] + d[1] * s - c[1];
                        profile.lift(x.hypot(y)).map_or(f64::INFINITY, |l| p.a[2] + (p.b[2] - p.a[2]) * s + l)
                    };
                    let near = if ll > 0.0 { (((c[0] - p.a[0]) * d[0] + (c[1] - p.a[1]) * d[1]) / ll).clamp(0.0, 1.0) } else { 0.0 };
                    let h = height(0.0).min(height(1.0)).min(height(near));
                    let k = (j - r0) * g.nx + i;
                    if h < z[k] as f64 {
                        cut += z[k] as f64 - h;
                        z[k] = h as f32;
                    }
                }
            }
            if cut > 0.0 {
                removed[p.op] += cut * g.pitch * g.pitch;
                if p.rapid && cut > RAPID_TOLERANCE_MM && rapid.is_none_or(|(s, _)| p.sample < s) {
                    rapid = Some((p.sample, p.op));
                }
            }
        }
        Ok((z, removed, rapid))
    }))?;
    let mut stock = Vec::with_capacity(g.nx * g.ny);
    let mut removed = vec![0.0; ops.len()];
    let mut rapid: Option<(usize, usize)> = None;
    for (z, r, hit) in done {
        stock.extend(z);
        for (k, v) in r.into_iter().enumerate() {
            removed[k] += v;
        }
        if let Some(h) = hit {
            if rapid.is_none_or(|(s, _)| h.0 < s) {
                rapid = Some(h);
            }
        }
    }

    // Compare with the design over the part.
    let (mut cells, mut sum, mut most, mut gouges, mut deepest) = (0usize, 0.0, f64::NEG_INFINITY, 0usize, 0.0f64);
    let (mut worst, mut thickest) = (Value::Null, Value::Null);
    for (k, (&s, &d)) in stock.iter().zip(&design).enumerate() {
        if d == f32::NEG_INFINITY {
            continue;
        }
        let left = s as f64 - d as f64;
        cells += 1;
        sum += left.max(0.0);
        if left > most {
            most = left;
            let [x, y] = g.centre(k % g.nx, k / g.nx);
            thickest = json!([x, y, d as f64]);
        }
        if left < -GOUGE_TOLERANCE_MM {
            gouges += 1;
            if -left > deepest {
                deepest = -left;
                let [x, y] = g.centre(k % g.nx, k / g.nx);
                worst = json!([x, y, d as f64]);
            }
        }
    }
    Ok(Some(json!({
        "method": "z_map",
        "setup": setup["id"],
        "pitch_mm": pitch,
        "grid": [g.nx, g.ny],
        "stock_top_mm": top,
        "design_cells": cells,
        "operations": ops.iter().zip(&removed).map(|(o, v)| json!({"op": o, "removed_mm3": v})).collect::<Vec<_>>(),
        "skipped": skipped,
        "max_remaining_mm": if cells > 0 { most.max(0.0) } else { 0.0 },
        "max_remaining_at_mm": thickest,
        "mean_remaining_mm": if cells > 0 { sum / cells as f64 } else { 0.0 },
        "gouge_tolerance_mm": GOUGE_TOLERANCE_MM,
        "gouge_cells": gouges,
        "gouge_max_mm": deepest,
        "gouge_worst_mm": worst,
        "rapid_into_stock": rapid.map(|(s, o)| json!({"op": ops[o], "sample": s})),
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profiles_follow_the_tool_shape() {
        let ball = Profile::Mill { radius: 2.0, corner: 2.0 };
        assert_eq!(ball.lift(0.0), Some(0.0));
        assert!((ball.lift(2.0).unwrap() - 2.0).abs() < 1e-12);
        assert_eq!(ball.lift(2.01), None);
        let bull = Profile::Mill { radius: 5.0, corner: 1.0 };
        assert_eq!(bull.lift(4.0), Some(0.0));
        assert!((bull.lift(5.0).unwrap() - 1.0).abs() < 1e-12);
        let drill = Profile::Point { radius: 3.0, slope: 0.5 };
        assert_eq!(drill.lift(2.0), Some(1.0));
    }
}
