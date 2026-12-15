//! Certify consecutive translations with the same bounds as swept_check.
//! No partial result is published: if even one interval needs subdivision,
//! near reporting, rotation or a convex hull, the recipe runs the full pass.
use serde_json::{json, Value};

#[derive(Clone, Copy)]
struct Body {
    lo: [f64; 3],
    hi: [f64; 3],
    factors: [f64; 3],
}

fn point<const N: usize>(v: &Value) -> Option<[f64; N]> {
    let mut p = [0.; N];
    for (i, x) in p.iter_mut().enumerate() {
        *x = v[i].as_f64()?;
    }
    Some(p)
}

fn body(v: &Value) -> Option<Body> {
    if !matches!(
        v["frame"].as_str()?,
        "spindle" | "table" | "base" | "fixed" | "x_slide" | "xy_slide" | "bed"
    ) || v.get("convex_vertices_mm").is_some()
    {
        return None;
    }
    let lo = point(&v["min_mm"])?;
    let hi = point(&v["max_mm"])?;
    if (0..3).any(|k| lo[k] > hi[k]) {
        return None;
    }
    Some(Body {
        lo,
        hi,
        factors: point(&v["axis_factors"])?,
    })
}

struct Sweep {
    pairs: Vec<(Body, Body)>,
    limits: [[f64; 2]; 5],
    near: f64,
}

impl Sweep {
    fn scan(&self, rows: &[Value]) -> Option<Vec<f64>> {
        let mut gaps = vec![1e20_f64; self.pairs.len()];
        let mut a: [f64; 5] = point(&rows[0]["q"])?;
        for rec in &rows[1..] {
            let b: [f64; 5] = point(&rec["q"])?;
            let number = |key: &str, default| rec.get(key).map_or(Some(default), Value::as_f64);
            let tcp = number("rtcp_tolerance_mm", 0.)?;
            let margin = tcp.max(number("arc_tolerance_mm", 0.)?);
            let command = number("commanded_c", b[4])?;
            for k in 0..5 {
                let pad = match k {
                    0 | 1 => margin,
                    2 => tcp,
                    _ => 0.,
                };
                let inside = |x| self.limits[k][0] + pad <= x && x <= self.limits[k][1] - pad;
                if !inside(if k == 4 { command } else { b[k] }) || (pad != 0. && !inside(a[k])) {
                    return None;
                }
            }
            for ((u, v), min_gap) in self.pairs.iter().zip(&mut gaps) {
                let mut bound = -1e20_f64;
                let mut separated = false;
                for k in 0..3 {
                    let mid = (a[k] + b[k]) / 2.;
                    let x = mid * u.factors[k];
                    let y = mid * v.factors[k];
                    let gap = ((v.lo[k] + y) - (u.hi[k] + x)).max((u.lo[k] + x) - (v.hi[k] + y));
                    let linear = ((b[k] - a[k]) * (u.factors[k] - v.factors[k])).abs() / 2.;
                    // Preserve the distinct rounding order of both recipe predicates.
                    separated |= gap > (0.000001 + margin) + linear;
                    bound = bound.max(gap - (0.000001 + margin) - linear);
                }
                if self.near >= 0. {
                    if bound <= self.near {
                        return None;
                    }
                    *min_gap = min_gap.min(bound);
                } else if !separated {
                    return None;
                }
            }
            a = b;
        }
        Some(gaps)
    }
}

// The first row is the already checked tool change. Every chunk includes
// its predecessor, so the segment crossing a worker boundary is checked once.
pub(crate) fn run(args: [&Value; 7]) -> Option<Value> {
    let [trace, index, machine, bodies, holder, shank, gaps] = args;
    let start = index.as_f64()? as usize;
    let tail = trace.as_array()?.get(start..)?;
    let count = tail
        .get(1..)?
        .iter()
        .position(|r| r["kind"] == "begin")
        .unwrap_or(tail.len() - 1);
    if count < 8 {
        return None;
    }
    let resolve = |id: &Value| {
        body(match id.as_str()? {
            "holder" => holder,
            "shank" => shank,
            _ => bodies.as_array()?.iter().find(|b| b["id"] == *id)?,
        })
    };
    let mut pairs = Vec::new();
    for pair in machine["collision_pairs"].as_array()? {
        if pair[0] == pair[1] {
            return None;
        }
        pairs.push((resolve(&pair[0])?, resolve(&pair[1])?));
    }
    let mut limits = [[0.; 2]; 5];
    for (k, lim) in limits.iter_mut().enumerate() {
        *lim = point(&machine["limits"][k])?;
    }
    let sweep = Sweep {
        pairs,
        limits,
        near: machine.get("near_mm").map_or(Some(-1.), Value::as_f64)?,
    };
    let mut minima: Vec<f64> = gaps
        .as_array()?
        .iter()
        .map(Value::as_f64)
        .collect::<Option<_>>()?;
    if minima.len() != sweep.pairs.len() {
        return None;
    }
    #[cfg(not(target_arch = "wasm32"))]
    let pieces = {
        let n = count.div_ceil(8192).min(16);
        let size = count.div_ceil(n);
        crate::meshcam::par_map(n, |i| {
            Ok(sweep.scan(&tail[i * size..=((i + 1) * size).min(count)]))
        })
        .ok()?
    };
    #[cfg(target_arch = "wasm32")]
    let pieces = [sweep.scan(&tail[..=count])];
    for piece in pieces {
        for (g, v) in minima.iter_mut().zip(piece?) {
            *g = g.min(v);
        }
    }
    Some(json!([start + count, minima]))
}
