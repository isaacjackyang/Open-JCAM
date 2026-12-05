use crate::{geodesic, Result};
use serde_json::{json, Value};
type P = [f64; 3];
type Tri = [P; 3];
type Segment = (P, P);
fn mid(a: P, b: P) -> P {
    std::array::from_fn(|i| (a[i] + b[i]) * 0.5)
}
fn covers(tri: Tri, segments: &[Segment], r: f64, budget: &mut i64, depth: usize) -> Result<bool> {
    let mut eligible = Vec::new();
    for &(a, b) in segments {
        *budget -= 1;
        if *budget < 0 {
            return Err("scallop verification budget exceeded".into());
        }
        if (0..3).any(|k| {
            tri.iter().all(|q| q[k] < a[k].min(b[k]) - r)
                || tri.iter().all(|q| q[k] > a[k].max(b[k]) + r)
        }) {
            continue;
        }
        eligible.push((a, b));
        let d: P = std::array::from_fn(|k| b[k] - a[k]);
        let dd = d.iter().map(|x| x * x).sum::<f64>();
        if tri.iter().all(|q| {
            let t = if dd == 0. {
                0.
            } else {
                ((0..3).map(|k| (q[k] - a[k]) * d[k]).sum::<f64>() / dd).clamp(0., 1.)
            };
            (0..3)
                .map(|k| (q[k] - a[k] - t * d[k]).powi(2))
                .sum::<f64>()
                <= (r - 0.001).powi(2)
        }) {
            return Ok(true);
        }
    }
    if depth == 9 || eligible.is_empty() {
        return Ok(false);
    }
    let [a, b, c] = tri;
    let (u, v, w) = (mid(a, b), mid(b, c), mid(c, a));
    for t in [[a, u, w], [u, b, v], [w, v, c], [u, v, w]] {
        if !covers(t, &eligible, r, budget, depth + 1)? {
            return Ok(false);
        }
    }
    Ok(true)
}
pub fn plan(p: &Value) -> Result<Value> {
    let mesh: Vec<Tri> =
        serde_json::from_value(p["surface_mesh"].clone()).map_err(|e| e.to_string())?;
    plan_on(p, &mesh, 1, 1)
}

/// Plan on facets given apart from the parameters, such as a cached mesh's selected faces.
pub fn plan_on(p: &Value, mesh: &[Tri], scale: usize, work: usize) -> Result<Value> {
    let h = p["scallop"].as_f64().unwrap();
    let r = p["dia"].as_f64().unwrap() / 2.;
    if h <= 0.001 || h >= r {
        return Err("scallop must exceed NC margin and be smaller than ball radius".into());
    }
    let mut step = 2. * (2. * r * (h - 0.001) - (h - 0.001).powi(2)).sqrt();
    let mut job = p.clone();
    if let Some(o) = job.as_object_mut() {
        o.remove("surface_mesh");
    }
    for _ in 0..5 {
        job["surface_step"] = json!(step);
        let mut result = geodesic::plan_on(&job, mesh, scale, work)?;
        let moves = result["moves"].as_array().unwrap();
        let ball = |m: &Value| -> P {
            let q = &m["xyz"];
            [
                q[0].as_f64().unwrap(),
                q[1].as_f64().unwrap(),
                q[2].as_f64().unwrap() + r,
            ]
        };
        let segments: Vec<_> = moves
            .windows(2)
            .filter(|m| m[1]["kind"] == "cut")
            .map(|m| (ball(&m[0]), ball(&m[1])))
            .collect();
        let mut ok = true;
        let mut budget = 8_000_000 * work as i64;
        for &f in mesh {
            let n = geodesic::normal(f)?;
            let t = f
                .map(|q| std::array::from_fn(|k| q[k] + (p["allow"].as_f64().unwrap() + h) * n[k]));
            if !covers(t, &segments, r, &mut budget, 0)? {
                ok = false;
                break;
            }
        }
        if ok {
            result["method"] = json!("mesh_scallop");
            result["verification"] = json!("facet_normal_scallop_bound");
            result["step_used_mm"] = json!(step);
            result["scallop_bound_mm"] = json!(h);
            return Ok(result);
        }
        step *= 0.65;
    }
    Err("requested scallop could not be certified over entire patch".into())
}
