use crate::{methods, Result};
use serde_json::{json, Value};
fn num(v: &Value) -> f64 {
    v.as_f64().unwrap()
}
pub(crate) type Frame = ([[f64; 3]; 3], [f64; 3]);
pub(crate) fn frame(source: &Value, dest: &Value) -> Frame {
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
pub(crate) fn convert((r, o): &Frame, p: [f64; 3], vector: bool) -> [f64; 3] {
    std::array::from_fn(|i| {
        (0..3).map(|k| r[i][k] * p[k]).sum::<f64>() + if vector { 0. } else { o[i] }
    })
}
pub(crate) fn runs(indices: impl Iterator<Item = usize>) -> Vec<usize> {
    let mut spans = Vec::new();
    for index in indices {
        match spans.last_mut() {
            Some(end) if *end == index => *end += 1,
            _ => spans.extend([index, index + 1]),
        }
    }
    spans
}

fn stock_rows(data: &[bool], n: usize) -> Vec<Vec<usize>> {
    data.chunks_exact(n)
        .map(|row| {
            runs(
                row.iter()
                    .enumerate()
                    .filter_map(|(i, full)| full.then_some(i)),
            )
        })
        .collect()
}

struct Segment {
    step: usize,
    a: [f64; 4],
    b: [f64; 4],
    sync: Option<(f64, f64)>,
}

fn record(events: &mut Vec<(usize, Vec<usize>)>, step: usize, mut gone: Vec<usize>) {
    if !gone.is_empty() {
        gone.sort_unstable();
        events.push((step, runs(gone.into_iter())));
    }
}

fn turning_events(
    blank: &Value,
    op: &Value,
    tool: &Value,
    segments: &[Segment],
    data: &mut [bool],
    points: impl Iterator<Item = (usize, [f64; 3])>,
    events: &mut Vec<(usize, Vec<usize>)>,
) -> Result<()> {
    let p = &op["job"]["parameters"];
    if op["plan"]["coordinates"] == "XZ+phase" {
        let sign = if p["thread_side"] == "outside" {
            1.
        } else {
            -1.
        };
        let tangent = (tool["thread_angle_deg"].as_f64().unwrap_or(60.) / 2.)
            .to_radians()
            .tan();
        let radius = num(&p["radius"]);
        let max_depth = num(&p["thread_depth"]);
        let cells: Vec<_> = points
            .filter_map(|(i, [x, y, z])| {
                let depth = sign * (radius - x.hypot(y));
                (0. ..=max_depth)
                    .contains(&depth)
                    .then(|| (i, z, y.atan2(x) / std::f64::consts::TAU, depth))
            })
            .collect();
        for segment in segments {
            let Some((lead, direction)) = segment.sync else {
                continue;
            };
            let cut_depth = sign * (radius - segment.b[0]);
            let low = segment.a[2].min(segment.b[2]);
            let high = segment.a[2].max(segment.b[2]);
            let mut gone = Vec::new();
            for &(i, z, angle, depth) in &cells {
                if data[i] && (low..=high).contains(&z) {
                    let phase = segment.a[2] - z + angle * lead * direction;
                    let flank = (phase - lead * (phase / lead + 0.5).floor()).abs() / tangent;
                    if depth + flank <= cut_depth {
                        data[i] = false;
                        gone.push(i);
                    }
                }
            }
            record(events, segment.step, gone);
        }
        return Ok(());
    }
    let nr = num(&blank["radial_bins"]) as usize;
    let nz = num(&blank["axial_bins"]) as usize;
    let dr = num(&blank["radius_mm"]) / nr as f64;
    let dz = num(&blank["length_mm"]) / nz as f64;
    let mut bins = vec![Vec::new(); nr * nz];
    for (i, [x, y, z]) in points {
        let r = (x.hypot(y) / dr) as usize;
        let station = (-z / dz).floor();
        if station >= 0. && (station as usize) < nz && r < nr {
            bins[station as usize * nr + r].push(i);
        }
    }
    let mut blank_cut = blank.clone();
    blank_cut["bore_mm"] = json!(0);
    for segment in segments {
        let profile = methods::workflow(
            "lathe_stock",
            &[
                blank_cut.clone(),
                json!([]),
                json!([{"xyz":&segment.a[..3]}, {"xyz":&segment.b[..3],"kind":"cut"}]),
                op["job"]["method"].clone(),
                p.clone(),
            ],
        )?;
        let mut gone = Vec::new();
        for (i, bin) in bins.iter_mut().enumerate() {
            if profile["occupied"][i / nr][i % nr] == false {
                for &j in bin.iter() {
                    data[j] = false;
                }
                gone.append(bin);
            }
        }
        record(events, segment.step, gone);
    }
    Ok(())
}

pub fn simulate(part: &Value, reports: &Value, turning: &mut Value) -> Result<Option<Value>> {
    simulate_stock(part, reports, turning, None)
}

pub fn replay(part: &Value, reports: &Value, trace: &Value) -> Result<Option<Value>> {
    simulate_stock(
        part,
        reports,
        &mut json!([]),
        trace.as_array().map(Vec::as_slice),
    )
}

fn simulate_stock(
    part: &Value,
    reports: &Value,
    turning: &mut Value,
    trace: Option<&[Value]>,
) -> Result<Option<Value>> {
    let rows = turning.as_array_mut().unwrap();
    let blank = &part["machine"]["turn_blank"];
    if blank.is_null()
        || (trace.is_none()
            && (rows.is_empty() || rows.last().unwrap()["state"] == "axisymmetric_stock"))
    {
        return Ok(None);
    }
    let reports = reports.as_array().unwrap();
    let start = if trace.is_some() { 0 } else { rows.len() - 1 };
    if !matches!(
        reports[start]["plan"]["coordinates"].as_str(),
        Some("XYZC" | "XZ_radius" | "XZ+phase")
    ) {
        return Ok(None);
    }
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
    let initial = trace.map(|_| stock_rows(&data, n));
    let mut replay_segments = std::collections::BTreeMap::<&str, Vec<Segment>>::new();
    if let Some(trace) = trace {
        let origins: std::collections::BTreeMap<_, _> = reports
            .iter()
            .map(|op| {
                let origin = &setups.iter().find(|s| s["id"] == op["setup"]).unwrap()["origin_mm"];
                (op["id"].as_str().unwrap(), origin)
            })
            .collect();
        for (i, pair) in trace.windows(2).enumerate() {
            if i % 256 == 0 {
                methods::report_progress("stock", i as f64, trace.len() as f64);
            }
            let (previous, next) = (&pair[0], &pair[1]);
            if num(&next["nc_line"]) == 0.
                || !matches!(next["kind"].as_str(), Some("entry" | "cut"))
            {
                continue;
            }
            let op = next["op"].as_str().unwrap();
            let origin = origins[op];
            let point = |q: &Value| {
                [
                    num(&q[0]) - num(&origin[0]),
                    num(&q[1]) - num(&origin[1]),
                    num(&q[2]) - num(&origin[2]),
                    num(&q[4]),
                ]
            };
            let sync = next
                .get("spindle_sync")
                .map(|v| (num(&v["lead_mm"]), num(&v["direction"])));
            replay_segments.entry(op).or_default().push(Segment {
                step: i + 1,
                a: point(&previous["q"]),
                b: point(&next["q"]),
                sync,
            });
        }
    }
    let mut events = Vec::new();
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
        let tool = part["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == op["tool"])
            .unwrap();
        let verified = replay_segments.remove(op["id"].as_str().unwrap());
        if matches!(mode, "XZ_radius" | "XZ+phase") {
            if trace.is_some() {
                let segments = verified.as_deref().unwrap_or(&[]);
                let threaded = mode == "XZ+phase";
                budget += data.len()
                    + segments
                        .len()
                        .saturating_mul(if threaded { data.len() } else { nr * nz });
                if budget > 30000000 {
                    return Err("live stock intersection budget exceeded".into());
                }
                let points: Vec<_> = data
                    .iter()
                    .enumerate()
                    .filter(|(_, full)| **full)
                    .map(|(i, _)| {
                        let p = [
                            xy[i % n],
                            xy[(i / n) % n],
                            -((i / (n * n)) as f64 + 0.5) * dz,
                        ];
                        (i, if same { p } else { convert(&inverse, p, false) })
                    })
                    .collect();
                turning_events(
                    blank,
                    op,
                    tool,
                    segments,
                    &mut data,
                    points.into_iter(),
                    &mut events,
                )?;
                continue;
            }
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
            let radial = tool["role"] == "live_radial";
            let tr = num(&tool["diameter_mm"]) / 2.;
            let flute = num(&tool["flute_mm"]);
            let ang = tool["point_angle_deg"].as_f64().unwrap_or(180.);
            let slope = if ang == 180. {
                0.
            } else {
                1. / (ang / 2.).to_radians().tan()
            };
            let segments = if trace.is_some() {
                verified.unwrap_or_default()
            } else {
                let point = |move_: &Value| {
                    [
                        num(&move_["xyz"][0]),
                        num(&move_["xyz"][1]),
                        num(&move_["xyz"][2]),
                        num(&move_["ac_deg"][1]),
                    ]
                };
                op["plan"].get("effective_moves").unwrap_or(&op["plan"]["moves"])
                    .as_array()
                    .unwrap()
                    .windows(2)
                    .filter(|p| p[1]["kind"] == "entry" || p[1]["kind"] == "cut")
                    .map(|p| Segment {
                        step: 0,
                        a: point(&p[0]),
                        b: point(&p[1]),
                        sync: None,
                    })
                    .collect()
            };
            for Segment { step, a: q, b, .. } in segments {
                let mut gone = Vec::new();
                let v: [f64; 3] = std::array::from_fn(|i| b[i] - q[i]);
                let th = q[3].to_radians();
                let dth = (b[3] - q[3]).to_radians();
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
                                    removed += 1;
                                    if trace.is_some() {
                                        gone.push(i);
                                    }
                                }
                            }
                        }
                    }
                }
                record(&mut events, step, gone);
            }
        }
        rows.push(json!({"id":op["id"],"state":"sampled_chuck_voxels","removed_cells":removed,"removed_mm3":removed as f64 *dx*dx*dz}));
    }
    let mut result = json!({"setup":first["id"],"shape":[n,n,nz],"xy_pitch_mm":dx,"z_pitch_mm":dz,"xy_min_mm":-rad,"sample_spacing_mm":steps});
    if let Some(initial) = initial {
        result["initial_rows"] = json!(initial);
        result["events"] = json!(events);
    } else {
        result["rows"] = json!(stock_rows(&data, n));
    }
    Ok(Some(result))
}
