use crate::{Move, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;
#[derive(Deserialize)]
struct Fixture {
    id: String,
    min_mm: [f64; 3],
    max_mm: [f64; 3],
}
fn distance2(a: &[f64], b: &[f64], lo: &[f64], hi: &[f64], t0: f64, t1: f64) -> f64 {
    let n = a.len();
    let mut ts = vec![t0, t1];
    for k in 0..n {
        let v = b[k] - a[k];
        if v != 0.0 {
            for edge in [lo[k], hi[k]] {
                let t = (edge - a[k]) / v;
                if t0 < t && t < t1 {
                    ts.push(t);
                }
            }
        }
    }
    ts.sort_by(f64::total_cmp);
    let mut best = f64::INFINITY;
    for pair in ts.windows(2) {
        let (l, h) = (pair[0], pair[1]);
        let mid = (l + h) / 2.0;
        let (mut num, mut den) = (0.0, 0.0);
        for k in 0..n {
            let v = b[k] - a[k];
            let p = a[k] + mid * v;
            if p < lo[k] || p > hi[k] {
                let edge = if p < lo[k] { lo[k] } else { hi[k] };
                num += (a[k] - edge) * v;
                den += v * v;
            }
        }
        let t = if den == 0.0 {
            l
        } else {
            (-num / den).clamp(l, h)
        };
        let d = (0..n)
            .map(|k| {
                let p = a[k] + t * (b[k] - a[k]);
                (lo[k] - p).max(0.0).max(p - hi[k]).powi(2)
            })
            .sum();
        best = best.min(d);
    }
    best
}
fn timed_z(a: f64, b: f64, lo: f64, hi: f64) -> Option<(f64, f64)> {
    if a == b {
        return (lo <= a && a <= hi).then_some((0.0, 1.0));
    }
    let (u, v) = ((lo - a) / (b - a), (hi - a) / (b - a));
    let (l, h) = (u.min(v).max(0.0), u.max(v).min(1.0));
    (l <= h).then_some((l, h))
}
pub(crate) fn holder_bands(tool: &Value) -> Result<Vec<[f64; 3]>> {
    let stick = tool["stickout_mm"].as_f64().ok_or("missing stickout")?;
    if tool["holder_front_step"].is_null() && tool["holder_chamfer_mm"].as_f64().unwrap_or(0.) == 0. {
        return Ok(vec![[
            stick,
            stick
                + tool["holder_length_mm"]
                    .as_f64()
                    .ok_or("missing holder length")?,
            tool["holder_diameter_mm"]
                .as_f64()
                .ok_or("missing holder diameter")?
                / 2.,
        ]]);
    }
    let bands = crate::methods::workflow("holder_sections", std::slice::from_ref(tool))?;
    serde_json::from_value(bands).map_err(|e| e.to_string())
}
pub fn inspect(job: &Value, moves: &[Move]) -> Result<Vec<Value>> {
    let radius = job["ball_diameter_mm"].as_f64().unwrap() / 2.0;
    let holder = &job["tool_assembly"];
    let stick = holder["stickout_mm"].as_f64().unwrap_or(0.0);
    if !holder.is_null() && stick < radius {
        return Err("stickout shorter than ball radius".into());
    }
    let bands = if holder.is_null() {
        Vec::new()
    } else {
        holder_bands(holder)?
    };
    let Some(input) = job["fixtures"].as_array() else {
        return Ok(vec![]);
    };
    if input.is_empty() {
        return Ok(vec![]);
    }
    if holder.is_null() {
        return Err("fixtures require full tool assembly dimensions".into());
    }
    let mut fixtures: Vec<Fixture> =
        serde_json::from_value(job["fixtures"].clone()).map_err(|e| e.to_string())?;
    let mut ids = HashSet::new();
    for f in &fixtures {
        if !ids.insert(&f.id) || (0..3).any(|k| f.min_mm[k] >= f.max_mm[k]) {
            return Err("invalid fixture identifiers or bounds".into());
        }
    }
    if fixtures.len() * moves.len() > 1_000_000 {
        return Err("fixture sweep workload exceeds limit".into());
    }
    // A metric NC coordinate can round outward by half of 0.001 mm.
    for f in &mut fixtures {
        for k in 0..3 {
            f.min_mm[k] -= 0.0005;
            f.max_mm[k] += 0.0005;
        }
    }
    let mut parts = vec![
        ("ball", radius, radius, radius),
        ("shank", radius, radius, stick),
    ];
    parts.extend(bands.iter().map(|&[lo, hi, r]| ("holder", r, lo, hi)));
    let mut hits = Vec::new();
    let mut reported = HashSet::new();
    for (i, m) in moves.iter().enumerate() {
        let a = moves[i.saturating_sub(1)].xyz;
        let b = m.xyz;
        for f in &fixtures {
            for &(part, r, z0, z1) in &parts {
                let key = (&f.id, part);
                if reported.contains(&key) {
                    continue;
                }
                let gap = if part == "ball" {
                    distance2(
                        &[a[0], a[1], a[2] + r],
                        &[b[0], b[1], b[2] + r],
                        &f.min_mm,
                        &f.max_mm,
                        0.0,
                        1.0,
                    )
                } else {
                    let Some((l, h)) = timed_z(a[2], b[2], f.min_mm[2] - z1, f.max_mm[2] - z0)
                    else {
                        continue;
                    };
                    distance2(&a[..2], &b[..2], &f.min_mm[..2], &f.max_mm[..2], l, h)
                };
                if gap <= r * r + 1e-10 {
                    hits.push(json!({"fixture":f.id,"component":part,"move_index":i,"path":m.path,"kind":m.kind}));
                    reported.insert(key);
                }
            }
        }
    }
    Ok(hits)
}
