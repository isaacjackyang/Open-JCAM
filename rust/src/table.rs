use crate::{validate, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
pub const SCHEMA: &str = include_str!("../../schemas/table.schema.json");
#[derive(Deserialize)]
struct Pose {
    kind: String,
    tip_mm: [f64; 3],
    axis: [f64; 3],
}
#[derive(Deserialize)]
struct Motion {
    machine: String,
    operation: String,
    pivot_mm: [f64; 3],
    limits: BTreeMap<String, [f64; 2]>,
    poses: Vec<Pose>,
    #[serde(default)]
    ball_center_offset_mm: f64,
    #[serde(default)]
    initial_ac_deg: [f64; 2],
}
fn equivalents(a: f64, [lo, hi]: [f64; 2]) -> impl Iterator<Item = f64> {
    let k0 = ((lo - a - 1e-8) / 360.0).ceil() as i32;
    let k1 = ((hi - a + 1e-8) / 360.0).floor() as i32;
    (k0..=k1).map(move |k| a + 360.0 * k as f64)
}
fn distance(a: [f64; 3], b: [f64; 3]) -> f64 {
    (a[0] - b[0]).hypot(a[1] - b[1]).hypot(a[2] - b[2])
}
pub fn solve(input: &Value) -> Result<Value> {
    solve_refined(input, None)
}
pub(crate) fn solve_refined(input: &Value, min_counts: Option<&[usize]>) -> Result<Value> {
    validate(&serde_json::from_str(SCHEMA).unwrap(), input, "$")?;
    let m: Motion = serde_json::from_value(input.clone()).map_err(|e| e.to_string())?;
    let mode = m.operation.as_str();
    let allowed = match m.machine.as_str() {
        "xyz" => vec!["mill"],
        "xyz_a" => vec!["mill", "index4"],
        "xyz_ac" => vec!["mill", "index4", "index5"],
        "sim_a" => vec!["mill", "index4", "sim4"],
        _ => vec!["mill", "index4", "index5", "sim4", "sim5"],
    };
    if !allowed.contains(&mode) {
        return Err("machine cannot perform requested motion".into());
    }
    if m.limits.values().any(|v| v[0] > v[1]) {
        return Err("reversed axis limits".into());
    }
    if ["A", "C"]
        .iter()
        .any(|&k| m.limits[k][1] - m.limits[k][0] > 1440.0)
    {
        return Err("rotary span exceeds virtual model".into());
    }
    let mut samples = Vec::new();
    let mut prev = m.initial_ac_deg;
    let pivot = m.pivot_mm;
    for (i, p) in m.poses.iter().enumerate() {
        if (distance(p.axis, [0.0; 3]) - 1.0).abs() > 1e-8 {
            return Err(format!("pose {i}: expected unit tool axis"));
        }
        let start = &m.poses[i.saturating_sub(1)];
        let theta = p
            .axis
            .iter()
            .zip(start.axis)
            .map(|(a, b)| a * b)
            .sum::<f64>()
            .clamp(-1.0, 1.0)
            .acos();
        if theta > std::f64::consts::PI - 1e-7 {
            return Err("antipodal tool axes require intermediate pose".into());
        }
        if i > 0 && ["index4", "index5"].contains(&mode) && p.kind == "cut" && theta > 1e-7 {
            return Err(format!(
                "pose {i}: rotary axes must stay fixed during indexed cut"
            ));
        }
        let (minimum, epsilon) = min_counts.map_or((1, 0.), |counts| (counts[i], 1e-10));
        let count = minimum
            .max((distance(start.tip_mm, p.tip_mm) / 2. - epsilon).ceil() as usize)
            .max((theta.to_degrees() / 2. - epsilon).ceil() as usize);
        if samples.len() + count > 20000 {
            return Err("axis sample limit exceeded".into());
        }
        for j in 1..=count {
            let t = j as f64 / count as f64;
            let mut tip: [f64; 3] =
                std::array::from_fn(|k| start.tip_mm[k] + (p.tip_mm[k] - start.tip_mm[k]) * t);
            let axis = if theta < 1e-7 {
                let blended =
                    std::array::from_fn(|k| start.axis[k] + t * (p.axis[k] - start.axis[k]));
                let length = distance(blended, [0.; 3]);
                blended.map(|v| v / length)
            } else {
                let (l, r) = (
                    ((1.0 - t) * theta).sin() / theta.sin(),
                    (t * theta).sin() / theta.sin(),
                );
                std::array::from_fn(|k| l * start.axis[k] + r * p.axis[k])
            };
            if m.ball_center_offset_mm > 0.0 {
                for k in 0..3 {
                    let axis_chord = start.axis[k] + (p.axis[k] - start.axis[k]) * t;
                    tip[k] += m.ball_center_offset_mm * (axis_chord - axis[k]);
                }
            }
            let [x, y, z] = axis;
            let mut pairs = Vec::new();
            if mode == "mill" {
                pairs.push([0.0, 0.0]);
            } else if ["index4", "sim4"].contains(&mode) {
                pairs.extend(equivalents(y.atan2(z).to_degrees(), m.limits["A"]).map(|a| [a, 0.0]));
            } else {
                let a = x.hypot(y).atan2(z).to_degrees();
                let c = if x.hypot(y) < 1e-10 {
                    prev[1]
                } else {
                    x.atan2(y).to_degrees()
                };
                for (tilt, spin) in [(a, c), (-a, c + 180.0)] {
                    for u in equivalents(tilt, m.limits["A"]) {
                        pairs.extend(equivalents(spin, m.limits["C"]).map(|v| [u, v]));
                    }
                }
            }
            let mut best = None;
            let mut best_score = (f64::INFINITY, 0.0, 0.0);
            for [a, c] in pairs {
                let (sa, ca) = a.to_radians().sin_cos();
                let (sc, cc) = c.to_radians().sin_cos();
                if distance(axis, [sa * sc, sa * cc, ca]) > 1e-7 {
                    continue;
                }
                let [px, py, pz]: [f64; 3] = std::array::from_fn(|k| tip[k] - pivot[k]);
                let ry = px * sc + py * cc;
                let coords = [
                    pivot[0] + px * cc - py * sc,
                    pivot[1] + ry * ca - pz * sa,
                    pivot[2] + ry * sa + pz * ca,
                    a,
                    c,
                ];
                if ["X", "Y", "Z", "A", "C"]
                    .iter()
                    .zip(coords)
                    .any(|(&k, v)| v < m.limits[k][0] - 1e-8 || v > m.limits[k][1] + 1e-8)
                {
                    continue;
                }
                let score = ((a - prev[0]).powi(2) + (c - prev[1]).powi(2), -a, -c);
                if score < best_score {
                    best_score = score;
                    best = Some(coords);
                }
            }
            let xyzac = best.ok_or_else(|| format!("pose {i}: no feasible axis solution"))?;
            prev = [xyzac[3], xyzac[4]];
            samples.push(json!({"pose":i,"t":t,"tip_mm":tip,"axis":axis,"xyzac":xyzac}));
        }
    }
    Ok(
        json!({"samples":samples,"units":["mm","mm","mm","deg","deg"],"verification":"sampled_virtual_kinematics"}),
    )
}
