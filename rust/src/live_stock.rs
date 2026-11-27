use crate::{methods, Result};
use serde_json::{json, Value};
fn num(v: &Value) -> f64 {
    v.as_f64().unwrap()
}
type Frame = ([[f64; 3]; 3], [f64; 3]);
fn frame(source: &Value, dest: &Value) -> Frame {
    let r = std::array::from_fn(|i| {
        std::array::from_fn(|j| {
            (0..3)
                .map(|k| num(&dest["model_axes"][i][k]) * num(&source["model_axes"][j][k]))
                .sum()
        })
    });
    let o = std::array::from_fn(|i| {
        (0..3)
            .map(|k| {
                num(&dest["model_axes"][i][k])
                    * (num(&source["model_origin_mm"][k]) - num(&dest["model_origin_mm"][k]))
            })
            .sum()
    });
    (r, o)
}
fn convert((r, o): &Frame, p: [f64; 3], vector: bool) -> [f64; 3] {
    std::array::from_fn(|i| {
        (0..3).map(|k| r[i][k] * p[k]).sum::<f64>() + if vector { 0. } else { o[i] }
    })
}
pub fn simulate(part: &Value, reports: &Value, turning: &mut Value) -> Result<Option<Value>> {
    let rows = turning.as_array_mut().unwrap();
    if rows.is_empty() || rows.last().unwrap()["state"] == "axisymmetric_stock" {
        return Ok(None);
    }
    let reports = reports.as_array().unwrap();
    let start = rows.len() - 1;
    if !matches!(
        reports[start]["plan"]["coordinates"].as_str(),
        Some("XYZC" | "XZ_radius" | "XZ+phase")
    ) {
        return Ok(None);
    }
    let blank = &part["machine"]["turn_blank"];
    let rad = num(&blank["radius_mm"]);
    let nr = num(&blank["radial_bins"]) as usize;
    let n = 2 * nr;
    let nz = num(&blank["axial_bins"]) as usize;
    if n * n * nz > 1_500_000 {
        return Err("live stock exceeds 1.5 million voxel budget".into());
    }
    let dx = rad / nr as f64;
    let dz = num(&blank["length_mm"]) / nz as f64;
    let steps = (dx.min(dz) * 0.45).max(0.0001);
    let xy: Vec<_> = (0..n).map(|i| (i as f64 + 0.5) * dx - rad).collect();
    let rings: Vec<_> = (0..n * n)
        .map(|i| (xy[i % n].hypot(xy[i / n]) / dx) as usize)
        .collect();
    let mut data: Vec<_> = (0..n * n * nz)
        .map(|i| {
            let r = rings[i % (n * n)];
            r < nr
                && if start > 0 {
                    rows[start - 1]["occupied"][i / (n * n)][r]
                        .as_bool()
                        .unwrap()
                } else {
                    (r as f64 + 0.5) * dx >= num(&blank["bore_mm"])
                }
        })
        .collect();
    rows.truncate(start);
    let mut budget = 0usize;
    let mut samples = 0usize;
    let setups = part["setups"].as_array().unwrap();
    let first = setups
        .iter()
        .find(|s| s["id"] == reports[0]["setup"])
        .unwrap();
    for op in &reports[start..] {
        let mode = op["plan"]["coordinates"].as_str().unwrap();
        if !matches!(mode, "XYZC" | "XZ_radius" | "XZ+phase") {
            rows.push(json!({"id":op["id"],"state":"stock_tracking_stopped"}));
            break;
        }
        let mut removed = 0usize;
        let current = setups.iter().find(|s| s["id"] == op["setup"]).unwrap();
        let same = first["id"] == current["id"];
        let forward = frame(current, first);
        let inverse = frame(first, current);
        if matches!(mode, "XZ_radius" | "XZ+phase") {
            let p = &op["job"]["parameters"];
            let threaded = mode == "XZ+phase";
            let mut blank_cut = blank.clone();
            blank_cut["bore_mm"] = json!(0);
            let pr = if threaded {
                Value::Null
            } else {
                methods::workflow(
                    "lathe_stock",
                    &[
                        blank_cut,
                        json!([]),
                        op["plan"]["moves"].clone(),
                        op["job"]["method"].clone(),
                        p.clone(),
                    ],
                )?
            };
            let tool = part["tools"]
                .as_array()
                .unwrap()
                .iter()
                .find(|t| t["id"] == op["tool"])
                .unwrap();
            let tangent = (tool["thread_angle_deg"].as_f64().unwrap_or(60.) / 2.)
                .to_radians()
                .tan();
            let pitch = p["pitch"].as_f64().unwrap_or(1.);
            let advance = pitch
                * p["starts"].as_f64().unwrap_or(1.)
                * if p["hand"] == "right" { 1. } else { -1. }
                / std::f64::consts::TAU;
            budget += data.len();
            if budget > 30000000 {
                return Err("live stock intersection budget exceeded".into());
            }
            for (i, val) in data.iter_mut().enumerate() {
                if !*val {
                    continue;
                }
                let pt = [
                    xy[i % n],
                    xy[(i / n) % n],
                    -((i / (n * n)) as f64 + 0.5) * dz,
                ];
                let [x, y, z] = if same {
                    pt
                } else {
                    convert(&inverse, pt, false)
                };
                let rr = x.hypot(y);
                let hit = if threaded {
                    let phase = -z + y.atan2(x) * advance;
                    let valley = num(&p["thread_depth"])
                        - (phase - pitch * (phase / pitch + 0.5).floor()).abs() / tangent;
                    let depth = if p["thread_side"] == "outside" {
                        num(&p["radius"]) - rr
                    } else {
                        rr - num(&p["radius"])
                    };
                    z >= -num(&p["turn_len"]) && z <= 0. && depth >= 0. && depth <= valley
                } else {
                    let iz = (-z / dz).floor() as isize;
                    let ir = (rr / dx).floor() as usize;
                    iz >= 0
                        && (iz as usize) < nz
                        && ir < nr
                        && !pr["occupied"][iz as usize][ir].as_bool().unwrap()
                };
                if hit {
                    *val = false;
                    removed += 1
                }
            }
        } else {
            let tool = part["tools"]
                .as_array()
                .unwrap()
                .iter()
                .find(|t| t["id"] == op["tool"])
                .unwrap();
            let radial = tool["role"] == "live_radial";
            let tr = num(&tool["diameter_mm"]) / 2.;
            let flute = num(&tool["flute_mm"]);
            let ang = tool["point_angle_deg"].as_f64().unwrap_or(180.);
            let slope = if ang == 180. {
                0.
            } else {
                1. / (ang / 2.).to_radians().tan()
            };
            for pair in op["plan"]["moves"].as_array().unwrap().windows(2) {
                let (a, b) = (&pair[0], &pair[1]);
                if b["kind"] != "entry" && b["kind"] != "cut" {
                    continue;
                }
                let q: [f64; 3] = std::array::from_fn(|i| num(&a["xyz"][i]));
                let v: [f64; 3] = std::array::from_fn(|i| num(&b["xyz"][i]) - q[i]);
                let th = num(&a["ac_deg"][1]).to_radians();
                let dth = (num(&b["ac_deg"][1]) - num(&a["ac_deg"][1])).to_radians();
                let arm = q[0].hypot(q[1]).max((q[0] + v[0]).hypot(q[1] + v[1])) + flute + tr;
                let count = ((v[0].hypot(v[1]).hypot(v[2]) + dth.abs() * arm) / steps)
                    .ceil()
                    .max(1.) as usize;
                samples += count + 1;
                if samples > 500000 {
                    return Err("live stock sweep sampling budget exceeded".into());
                }
                for j in 0..=count {
                    let t = j as f64 / count as f64;
                    let (s, c) = (th + t * dth).sin_cos();
                    let u = q[0] + t * v[0];
                    let w = q[1] + t * v[1];
                    let tip = [u * c + w * s, w * c - u * s, q[2] + t * v[2]];
                    let axis = if radial { [c, -s, 0.] } else { [0., 0., 1.] };
                    let tip = if same {
                        tip
                    } else {
                        convert(&forward, tip, false)
                    };
                    let axis = if same {
                        axis
                    } else {
                        convert(&forward, axis, true)
                    };
                    let end: [f64; 3] = std::array::from_fn(|i| tip[i] + axis[i] * flute);
                    let lo: [f64; 3] = std::array::from_fn(|i| tip[i].min(end[i]) - tr);
                    let hi: [f64; 3] = std::array::from_fn(|i| tip[i].max(end[i]) + tr);
                    let span = |a: f64, b: f64, h: f64, k: usize| {
                        (
                            (a / h - 0.5).ceil().max(0.) as usize,
                            ((b / h - 0.5).floor() + 1.).max(0.).min(k as f64) as usize,
                        )
                    };
                    let (ix, jx) = span(lo[0] + rad, hi[0] + rad, dx, n);
                    let (iy, jy) = span(lo[1] + rad, hi[1] + rad, dx, n);
                    let (iz, jz) = span(-hi[2], -lo[2], dz, nz);
                    budget += jx.saturating_sub(ix) * jy.saturating_sub(iy) * jz.saturating_sub(iz);
                    if budget > 30000000 {
                        return Err("live stock intersection budget exceeded".into());
                    }
                    for k in iz..jz {
                        let w = -(k as f64 + 0.5) * dz - tip[2];
                        for l in iy..jy {
                            let v = xy[l] - tip[1];
                            for m in ix..jx {
                                let i = (k * n + l) * n + m;
                                if !data[i] {
                                    continue;
                                }
                                let u = xy[m] - tip[0];
                                let h = u * axis[0] + v * axis[1] + w * axis[2];
                                let d = (u * u + v * v + w * w - h * h).max(0.);
                                if d <= tr * tr + 1e-10
                                    && h + 1e-10 >= slope * d.sqrt()
                                    && h <= flute + 1e-10
                                {
                                    data[i] = false;
                                    removed += 1
                                }
                            }
                        }
                    }
                }
            }
        }
        rows.push(json!({"id":op["id"],"state":"sampled_chuck_voxels","removed_cells":removed,"removed_mm3":removed as f64 *dx*dx*dz}));
    }
    let runs: Vec<_> = data
        .chunks_exact(n)
        .map(|cells| {
            let mut row = vec![];
            let mut i = 0;
            while i < n {
                if !cells[i] {
                    i += 1;
                    continue;
                }
                let a = i;
                while i < n && cells[i] {
                    i += 1
                }
                row.extend([a, i])
            }
            row
        })
        .collect();
    Ok(Some(
        json!({"setup":first["id"],"shape":[n,n,nz],"xy_pitch_mm":dx,"z_pitch_mm":dz,"xy_min_mm":-rad,"sample_spacing_mm":steps,"rows":runs}),
    ))
}
