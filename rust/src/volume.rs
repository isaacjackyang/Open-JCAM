use crate::Result;
use serde_json::{json, Value};
use std::collections::BTreeSet;
fn triple(v: &Value) -> [f64; 3] {
    std::array::from_fn(|i| v[i].as_f64().unwrap())
}
pub fn simulate(motion: &Value) -> Result<Value> {
    let trajectory = crate::table::solve(motion)?;
    let stock = motion.get("stock").ok_or("solid stock required")?;
    sweep(
        stock,
        trajectory["samples"].as_array().unwrap(),
        &motion["poses"],
    )
}
pub(crate) fn sweep(stock: &Value, samples: &[Value], poses: &Value) -> Result<Value> {
    let origin = triple(&stock["origin_mm"]);
    let size = triple(&stock["size_mm"]);
    let pitch = stock["pitch_mm"].as_f64().unwrap();
    let r = stock["ball_diameter_mm"].as_f64().unwrap() / 2.0;
    let n = size.map(|v| (v / pitch).ceil() as usize);
    let count = n
        .iter()
        .try_fold(1usize, |v, &x| v.checked_mul(x))
        .filter(|&v| v <= 1000000)
        .ok_or("solid grid exceeds one million cells")?;
    let d: [f64; 3] = std::array::from_fn(|j| size[j] / n[j] as f64);
    let mut cells = vec![false; count];
    let mut hits = BTreeSet::new();
    let mut previous = None;
    let mut visits = 0usize;
    for s in samples {
        let index = s["pose"].as_u64().unwrap() as usize;
        let cut = poses[index]["kind"] == "cut";
        let b: [f64; 3] = std::array::from_fn(|j| {
            s["tip_mm"][j].as_f64().unwrap() + r * s["axis"][j].as_f64().unwrap()
        });
        let a = previous.unwrap_or(b);
        previous = Some(b);
        let lo: [usize; 3] = std::array::from_fn(|j| {
            n[j].min(((a[j].min(b[j]) - r - origin[j]) / d[j]).floor() as usize)
        });
        let hi: [usize; 3] = std::array::from_fn(|j| {
            n[j].min(((a[j].max(b[j]) + r - origin[j]) / d[j]).ceil() as usize)
        });
        visits += (hi[0] - lo[0]) * (hi[1] - lo[1]) * (hi[2] - lo[2]);
        if visits > 5000000 {
            return Err("solid sweep workload exceeds limit".into());
        }
        let v: [f64; 3] = std::array::from_fn(|j| b[j] - a[j]);
        let l2 = v.iter().map(|x| x * x).sum::<f64>();
        for k in lo[2]..hi[2] {
            for j in lo[1]..hi[1] {
                for i in lo[0]..hi[0] {
                    let idx = (k * n[1] + j) * n[0] + i;
                    if cells[idx] {
                        continue;
                    }
                    let q: [f64; 3] = std::array::from_fn(|axis| {
                        origin[axis] + ([i, j, k][axis] as f64 + 0.5) * d[axis] - a[axis]
                    });
                    let t = if l2 > 0.0 {
                        (q.iter().zip(v).map(|(p, x)| p * x).sum::<f64>() / l2).clamp(0.0, 1.0)
                    } else {
                        0.0
                    };
                    if q.iter()
                        .zip(v)
                        .map(|(p, x)| (p - t * x).powi(2))
                        .sum::<f64>()
                        <= r * r + 1e-12
                    {
                        if cut {
                            cells[idx] = true;
                        } else {
                            hits.insert(index);
                        }
                    }
                }
            }
        }
    }
    let removed: Vec<_> = cells
        .iter()
        .enumerate()
        .filter_map(|(i, &used)| used.then_some(i))
        .collect();
    Ok(
        json!({"dimensions":n,"cell_mm":d,"origin_mm":origin,"removed_mm3":removed.len() as f64*d.iter().product::<f64>(),"removed":removed,"position_contact_poses":hits,"verification":"sampled_ball_only"}),
    )
}
