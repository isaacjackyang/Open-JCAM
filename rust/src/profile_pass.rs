//! Vertical contact envelope for a revolved cutter over finite straight strokes.
//! Each meridian interval is enclosed by a cylinder at its lower endpoint.
//! Each output span clears the entire swept cylinder, not just sampled tips.
//! Output is CL geometry only. Links, fixtures and machine motion are not inferred.
use crate::Result;
use serde::Deserialize;
use serde_json::{json, Value};

type Point = [f64; 3];
type XY = [f64; 2];
type Triangle = [Point; 3];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    triangles: Vec<Triangle>,
    strokes: Vec<Vec<XY>>,
    profile: Vec<XY>,   // [axial height, radius], from tip to end of flute
    clearance: Vec<XY>, // lower end and maximum radius of each non-cutting element
    step_mm: f64,
    allowance_mm: f64,
}

fn dot(p: XY, q: XY) -> f64 {
    p[0] * q[0] + p[1] * q[1]
}
fn sub(a: XY, b: XY) -> XY {
    [a[0] - b[0], a[1] - b[1]]
}
fn mix(a: XY, b: XY, f: f64) -> XY {
    [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]
}

// Express the triangle in the local frame of a capsule with centres (0,0),(l,0).
fn capsule_z(tri: &Triangle, l: f64, r: f64) -> f64 {
    let mut z = f64::NEG_INFINITY;
    for i in 0..3 {
        let [x, y, h] = tri[i];
        let [u, v, w] = tri[(i + 1) % 3];
        let d = [u - x, v - y];
        let mut hit = |t: f64| {
            if (-1e-10..=1. + 1e-10).contains(&t) {
                z = z.max(h + (w - h) * t.clamp(0., 1.));
            }
        };
        let x_out = x - x.clamp(0., l);
        if x_out * x_out + y * y <= r * r {
            hit(0.);
        }
        for sy in [-r, r] {
            if d[1] != 0. {
                let t = (sy - y) / d[1];
                if (-1e-10..=l + 1e-10).contains(&(x + d[0] * t)) {
                    hit(t);
                }
            }
        }
        let dd = dot(d, d);
        if dd > 0. {
            for cx in [0., l] {
                let a = [x - cx, y];
                let t = -dot(a, d) / dd;
                let ds = r * r - (a[0] + t * d[0]).powi(2) - (a[1] + t * d[1]).powi(2);
                if ds >= -1e-10 {
                    let dt = (ds.max(0.) / dd).sqrt();
                    hit(t - dt);
                    hit(t + dt);
                }
            }
        }
    }
    // A maximum not on a triangle edge is a support point of an end cap.
    let [x, y, h] = tri[0];
    let [u, v, w] = tri[1];
    let [p, q, k] = tri[2];
    let det = (u - x) * (q - y) - (v - y) * (p - x);
    if det != 0. {
        let gx = ((w - h) * (q - y) - (k - h) * (v - y)) / det;
        let gy = ((k - h) * (u - x) - (w - h) * (p - x)) / det;
        let n = gx.hypot(gy);
        for cx in [0., l] {
            let a = cx + (if n == 0. { 0. } else { r * gx / n }) - x;
            let b = (if n == 0. { 0. } else { r * gy / n }) - y;
            let s = (a * (q - y) - b * (p - x)) / det;
            let t = (b * (u - x) - a * (v - y)) / det;
            if s >= -1e-10 && t >= -1e-10 && s + t <= 1. + 1e-10 {
                z = z.max(h + s * (w - h) + t * (k - h));
            }
        }
    }
    z
}

pub(crate) fn solve(raw: &Value) -> Result<Value> {
    let input: Input = serde_json::from_value(raw.clone()).map_err(|e| e.to_string())?;
    let valid = |v: &f64| v.is_finite() && v.abs() <= 100000.;
    if !(0.001..=1000.).contains(&input.step_mm)
        || !(0.0..=100.).contains(&input.allowance_mm)
        || !(2..=512).contains(&input.profile.len())
        || input.profile[0][0] != 0.
        || input.clearance.len() > 128
        || input.profile.last().unwrap()[0] <= 0.
        || input
            .profile
            .iter()
            .chain(&input.clearance)
            .any(|p| !p.iter().all(valid) || p[0] < 0. || p[1] < 0.)
        || input.profile.windows(2).any(|w| w[1][0] < w[0][0])
        || !(1..=250000).contains(&input.triangles.len())
        || !input.triangles.iter().flatten().flatten().all(valid)
        || !(1..=2048).contains(&input.strokes.len())
    {
        return Err("invalid profile, surface or step".into());
    }
    let mut shells = Vec::<XY>::new();
    for w in input.profile.windows(2) {
        let r = w[0][1].max(w[1][1]);
        if r > 0. && shells.last().is_none_or(|prev| prev[1] < r) {
            shells.push([w[0][0], r]);
        }
    }
    if shells.is_empty() {
        return Err("empty cutting profile".into());
    }
    let mut paths = Vec::new();
    let mut budget = 50_000_000_usize;
    let mut count = 0usize;
    let mut min_gap = f64::INFINITY;
    for stroke in input.strokes {
        if stroke.len() < 2 || !stroke.iter().flatten().all(valid) {
            return Err("invalid stroke".into());
        }
        let mut points = Vec::<Point>::new();
        for pair in stroke.windows(2) {
            let delta = sub(pair[1], pair[0]);
            let length = delta[0].hypot(delta[1]);
            if length <= 1e-10 {
                continue;
            }
            let n = (length / input.step_mm).ceil() as usize;
            count += n;
            if count > 100000 {
                return Err("profile pass exceeds 100000 spans".into());
            }
            let (c, s) = (delta[0] / length, delta[1] / length);
            let l = length / n as f64;
            for step in 0..n {
                budget = budget
                    .checked_sub(input.triangles.len())
                    .ok_or("split this profile pass or simplify the surface")?;
                let a = mix(pair[0], pair[1], step as f64 / n as f64);
                let b = mix(pair[0], pair[1], (step + 1) as f64 / n as f64);
                let mut z = f64::NEG_INFINITY;
                let mut obstacle = f64::NEG_INFINITY;
                for tri in &input.triangles {
                    let t = tri.map(|[x, y, h]| {
                        [
                            (x - a[0]) * c + (y - a[1]) * s,
                            (y - a[1]) * c - (x - a[0]) * s,
                            h,
                        ]
                    });
                    let mut bound = |shell: &XY| -> Result<f64> {
                        let [h, r] = *shell;
                        let r = r + 1e-8;
                        if t.iter().all(|p| p[0] < -r)
                            || t.iter().all(|p| p[0] > l + r)
                            || t.iter().all(|p| p[1] < -r)
                            || t.iter().all(|p| p[1] > r)
                        {
                            return Ok(f64::NEG_INFINITY);
                        }
                        budget = budget
                            .checked_sub(6)
                            .ok_or("profile pass exceeds contact budget")?;
                        Ok(capsule_z(&t, l, r) - h)
                    };
                    for shell in &shells {
                        z = z.max(bound(shell)?);
                    }
                    for shell in &input.clearance {
                        obstacle = obstacle.max(bound(shell)?);
                    }
                }
                z += input.allowance_mm;
                if !z.is_finite() {
                    return Err("missing support under cutter".into());
                }
                if obstacle >= z - 1e-8 {
                    return Err(format!(
                        "holder or shank envelope at span {count}, step {}",
                        step + 1
                    ));
                }
                min_gap = min_gap.min(z - obstacle);
                if let Some(last) = points.last_mut() {
                    last[2] = last[2].max(z);
                } else {
                    points.push([a[0], a[1], z]);
                }
                points.push([b[0], b[1], z]);
            }
        }
        if points.len() < 2 {
            return Err("empty profile stroke".into());
        }
        paths.push(points);
    }
    Ok(
        json!({"kind":"profile-cl","version":1,"axis":[0,0,1],"strokes":paths,"spans":count,
        "min_axial_clearance_mm":min_gap.is_finite().then_some(min_gap),"links_included":false}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample() -> Value {
        json!({"triangles":[[[-10.,-10.,0.],[20.,-10.,0.],[-10.,20.,0.]]],
            "strokes":[[[0.,0.],[4.,0.]]],"step_mm":4.,"allowance_mm":0.1,
            "profile":[[0.,0.],[0.25,1.],[1.,2.]],"clearance":[[6.,4.]]})
    }
    #[test]
    fn flat_and_crossing_obstruction() {
        let mut s = sample();
        assert_eq!(solve(&s).unwrap()["strokes"][0][0][2], 0.1);
        s["triangles"].as_array_mut().unwrap().push(json!([
            [2., 1.5, 4.],
            [2.1, 1.5, 4.],
            [2., 1.6, 4.]
        ]));
        assert!((solve(&s).unwrap()["strokes"][0][0][2].as_f64().unwrap() - 3.85).abs() < 1e-7);
        s["clearance"] = json!([[1., 3.]]);
        s["triangles"].as_array_mut().unwrap().push(json!([
            [2., 2.5, 10.],
            [2.1, 2.5, 10.],
            [2., 2.6, 10.]
        ]));
        assert!(solve(&s).is_err());
    }
    #[test]
    fn slope_and_distinct_strokes() {
        let mut s = sample();
        s["triangles"] = json!([[[-30., -30., -30.], [50., -30., 50.], [-30., 50., -30.]]]);
        s["strokes"] = json!([[[0., 0.], [4., 0.]], [[5., 0.], [6., 0.]]]);
        let r = solve(&s).unwrap();
        assert_eq!(r["strokes"].as_array().unwrap().len(), 2);
        assert!((r["strokes"][0][0][2].as_f64().unwrap() - 5.85).abs() < 1e-6);
        s["step_mm"] = json!(0);
        assert!(solve(&s).is_err());
    }
}
