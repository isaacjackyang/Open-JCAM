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

#[derive(Default)]
struct RemovalEvents {
    ranges: Vec<(usize, Vec<usize>)>,
    fractions: Vec<f64>,
}

fn record(events: &mut RemovalEvents, step: usize, fraction: f64, mut gone: Vec<usize>) {
    if !gone.is_empty() {
        gone.sort_unstable();
        events.ranges.push((step, runs(gone.into_iter())));
        events.fractions.push(fraction);
    }
}

// Quantise only the display time. Each voxel is still classified once by the
// original sweep and belongs to the same NC sample and pass.
const SLICES: usize = 48;
fn slice(start: f64, end: f64, station: f64) -> usize {
    if (end - start).abs() < 1e-10 {
        return SLICES - 1;
    }
    let fraction = ((station - start) / (end - start)).clamp(0., 1.);
    ((fraction * SLICES as f64).ceil() as usize).saturating_sub(1)
}

fn flush(events: &mut RemovalEvents, step: usize, groups: [Vec<usize>; SLICES]) {
    for (i, gone) in groups.into_iter().enumerate() {
        record(events, step, (i + 1) as f64 / SLICES as f64, gone);
    }
}

// The same annulus recurs at every Z. Its XY members are shared across
// sections, including through previous live cuts. Only consume full cells.
fn ring_events(
    blank: &Value,
    op: &Value,
    segments: &[Segment],
    rings: &[usize],
    data: &mut [bool],
    events: &mut RemovalEvents,
) {
    let nr = num(&blank["radial_bins"]) as usize;
    let nz = num(&blank["axial_bins"]) as usize;
    let dr = num(&blank["radius_mm"]) / nr as f64;
    let dz = num(&blank["length_mm"]) / nz as f64;
    let mut members = vec![Vec::new(); nr];
    for (i, &r) in rings.iter().enumerate() {
        if r < nr {
            members[r].push(i);
        }
    }
    let mut cleared = vec![false; nr * nz];
    let face = matches!(
        op["job"]["method"].as_str(),
        Some("turn_face" | "groove_face")
    );
    let inner = matches!(op["job"]["method"].as_str(), Some("turn_id" | "groove_id"));
    let half = op["job"]["parameters"]["tool_width"].as_f64().unwrap_or(0.) * 0.5;
    let axis = if face { 0 } else { 2 };
    for segment in segments {
        let mut groups = std::array::from_fn(|_| Vec::new());
        let (a, b) = (segment.a, segment.b);
        let d = b[axis] - a[axis];
        let cross = 2 - axis;
        for j in 0..if face { nr } else { nz } {
            let station = (j as f64 + 0.5) * if face { dr } else { -dz };
            if station < a[axis].min(b[axis]) - half || station > a[axis].max(b[axis]) + half {
                continue;
            }
            let limit = if d.abs() < 1e-10 {
                if inner {
                    a[cross].max(b[cross])
                } else {
                    a[cross].min(b[cross])
                }
            } else {
                a[cross] + ((station - a[axis]) / d).clamp(0., 1.) * (b[cross] - a[cross])
            };
            for k in 0..if face { nz } else { nr } {
                let (r, z) = if face { (j, k) } else { (k, j) };
                let v = (k as f64 + 0.5) * if face { -dz } else { dr };
                if cleared[z * nr + r] || if inner { v >= limit } else { v <= limit } {
                    continue;
                }
                cleared[z * nr + r] = true;
                let bucket = if d.abs() < 1e-10 {
                    slice(a[cross], b[cross], v)
                } else {
                    slice(a[axis], b[axis], station)
                };
                for &xy in &members[r] {
                    let id = z * rings.len() + xy;
                    if data[id] {
                        data[id] = false;
                        groups[bucket].push(id);
                    }
                }
            }
        }
        flush(events, segment.step, groups);
    }
}

fn turning_events(
    blank: &Value,
    op: &Value,
    tool: &Value,
    segments: &[Segment],
    data: &mut [bool],
    points: impl Iterator<Item = (usize, [f64; 3])>,
    events: &mut RemovalEvents,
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
            let mut groups = std::array::from_fn(|_| Vec::new());
            for &(i, z, angle, depth) in &cells {
                if data[i] && (low..=high).contains(&z) {
                    let phase = segment.a[2] - z + angle * lead * direction;
                    let flank = (phase - lead * (phase / lead + 0.5).floor()).abs() / tangent;
                    if depth + flank <= cut_depth {
                        data[i] = false;
                        groups[slice(segment.a[2], segment.b[2], z)].push(i);
                    }
                }
            }
            flush(events, segment.step, groups);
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
        let mut groups = std::array::from_fn(|_| Vec::new());
        let face = matches!(
            op["job"]["method"].as_str(),
            Some("turn_face" | "groove_face")
        );
        let mut axis = if face { 0 } else { 2 };
        if (segment.a[axis] - segment.b[axis]).abs() < 1e-10 {
            axis = 2 - axis;
        }
        for (i, bin) in bins.iter_mut().enumerate() {
            if !bin.is_empty() && profile["occupied"][i / nr][i % nr] == false {
                for &j in bin.iter() {
                    data[j] = false;
                }
                let station = if axis == 0 {
                    (i % nr) as f64 * dr + dr / 2.
                } else {
                    -((i / nr) as f64 + 0.5) * dz
                };
                groups[slice(segment.a[axis], segment.b[axis], station)].append(bin);
            }
        }
        flush(events, segment.step, groups);
    }
    Ok(())
}

pub fn simulate(part: &Value, reports: &Value, turning: &mut Value) -> Result<Option<Value>> {
    simulate_stock(part, reports, turning, None)
}

// The workbench's standard 48 x 48 chuck grid was designed for the
// section report. Spend the 3D preview budget on near-isotropic cells.
// Honor custom grids, and retry the original resolution on expensive paths.
pub(crate) fn preview<T>(
    part: &Value, fine: bool, grid: Option<[usize; 2]>, run: impl Fn(&Value) -> Result<T>,
) -> Result<T> {
    let blank = &part["machine"]["turn_blank"];
    // Override the display replay only, after planning and NC checks.
    if let Some([nr, nz]) = grid {
        if !(2..=256).contains(&nr) || !(2..=256).contains(&nz) || 4 * nr * nr * nz > 1_500_000 {
            return Err("invalid chuck preview grid".into());
        }
        let mut display = part.clone();
        let stock = &mut display["machine"]["turn_blank"];
        stock["radial_bins"] = json!(nr);
        stock["axial_bins"] = json!(nz);
        return run(&display);
    }
    if fine && blank["radial_bins"] == 48 && blank["axial_bins"] == 48 {
        let aspect = num(&blank["length_mm"]) / num(&blank["radius_mm"]);
        let nr = (375000. / aspect).cbrt().round().clamp(48., 88.) as usize;
        let mut high = part.clone();
        let grid = &mut high["machine"]["turn_blank"];
        grid["radial_bins"] = json!(nr);
        grid["axial_bins"] = json!(375000 / (nr * nr));
        match run(&high) {
            Err(e) if e.contains("budget exceeded") => (),
            result => return result,
        }
    }
    run(part)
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
    let bore = num(&blank["bore_mm"]);
    let mut data = Vec::with_capacity(if start == 0 { n * n } else { n * n * nz });
    for z in 0..if start == 0 { 1 } else { nz } {
        let full: Vec<_> = (0..nr)
            .map(|r| {
                if start > 0 {
                    rows[start - 1]["occupied"][z][r].as_bool().unwrap()
                } else {
                    (r as f64 + 0.5) * dx >= bore
                }
            })
            .collect();
        data.extend(rings.iter().map(|&r| r < nr && full[r]));
    }
    if start == 0 {
        data = data.repeat(nz);
    }
    rows.truncate(start);
    let mut budget = 0usize;
    let mut samples = 0usize;
    let setups = part["setups"].as_array().unwrap();
    let first = setups
        .iter()
        .find(|s| s["id"] == reports[0]["setup"])
        .unwrap();
    let initial = trace.map(|_| {
        let plane = stock_rows(&data[..n * n], n);
        (0..nz)
            .flat_map(|_| plane.iter().cloned())
            .collect::<Vec<_>>()
    });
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
    let mut events = RemovalEvents::default();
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
                if same && !threaded {
                    ring_events(blank, op, segments, &rings, &mut data, &mut events);
                    continue;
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
            // Continuous work rotation sweeps the live cutter into an annulus.
            // Keep its timeline fractions but classify radii once per Z slab.
            let spinning = op["rotating_envelope"] == true;
            let mut radii: Vec<_> = if spinning {
                (0..n * n)
                    .map(|i| (xy[i % n].hypot(xy[i / n]), i))
                    .collect()
            } else {
                vec![]
            };
            radii.sort_unstable_by(|a, b| a.0.total_cmp(&b.0));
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
                op["plan"]
                    .get("effective_moves")
                    .unwrap_or(&op["plan"]["moves"])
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
                let mut groups = std::array::from_fn(|_| Vec::new());
                let v: [f64; 3] = std::array::from_fn(|i| b[i] - q[i]);
                let th = q[3].to_radians();
                let dth = (b[3] - q[3]).to_radians();
                let arm = q[0].hypot(q[1]).max((q[0] + v[0]).hypot(q[1] + v[1])) + flute + tr;
                // The static C axis lets us solve first contact directly, even
                // after transforming the two endpoints into a new setup.
                let axial = if radial { v[0] } else { v[2] };
                let travel2 = v[0] * v[0] + v[1] * v[1] + v[2] * v[2];
                let straight = !spinning && dth == 0. && (axial == 0. || travel2 == axial * axial);
                let count = if straight {
                    1
                } else {
                    ((v[0].hypot(v[1]).hypot(v[2]) + dth.abs() * arm) / steps)
                        .ceil()
                        .max(1.) as usize
                };
                samples += count + 1;
                if samples > 500000 {
                    return Err("live stock sweep sampling budget exceeded".into());
                }
                for j in 0..=if straight { 0 } else { count } {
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
                    let delta = if straight {
                        let motion = [v[0] * c + v[1] * s, v[1] * c - v[0] * s, v[2]];
                        if same {
                            motion
                        } else {
                            convert(&forward, motion, true)
                        }
                    } else {
                        [0.; 3]
                    };
                    let lo: [f64; 3] =
                        std::array::from_fn(|i| tip[i].min(end[i]) + delta[i].min(0.) - tr);
                    let hi: [f64; 3] =
                        std::array::from_fn(|i| tip[i].max(end[i]) + delta[i].max(0.) + tr);
                    let span = |a: f64, b: f64, h: f64, k: usize| {
                        (
                            (a / h - 0.5).ceil().max(0.) as usize,
                            ((b / h - 0.5).floor() + 1.).max(0.).min(k as f64) as usize,
                        )
                    };
                    if spinning {
                        if radial && (tip[1].abs() > 1e-7 || tip[0] < 0.) {
                            return Err("旋轉工件的徑向銑刀須對準主軸中心線。".into());
                        }
                        let (iz, jz) = span(-hi[2], -lo[2], dz, nz);
                        for k in iz..jz {
                            let z = -((k as f64 + 0.5) * dz) - tip[2];
                            let (lo, hi) = if radial {
                                if z.abs() > tr {
                                    continue;
                                }
                                (
                                    tip[0] + z.abs() * slope,
                                    (tip[0] + flute).hypot((tr * tr - z * z).sqrt()),
                                )
                            } else {
                                if z < 0. || z > flute {
                                    continue;
                                }
                                let r = tip[0].hypot(tip[1]);
                                let w = if slope > 1e-10 { tr.min(z / slope) } else { tr };
                                (r - w, r + w)
                            };
                            if hi < lo {
                                continue;
                            }
                            let first = radii.partition_point(|x| x.0 < lo);
                            let last = radii.partition_point(|x| x.0 <= hi);
                            budget += last - first;
                            if budget > 60_000_000 {
                                return Err("rotating live stock budget exceeded".into());
                            }
                            for &(_, index) in &radii[first..last] {
                                let index = index + k * n * n;
                                if data[index] {
                                    data[index] = false;
                                    groups[slice(0., 1., t)].push(index);
                                }
                            }
                        }
                        continue;
                    }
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
                                let first = if straight && axial != 0. {
                                    if d > tr * tr + 1e-10 {
                                        continue;
                                    }
                                    let nose = slope * d.sqrt();
                                    if nose > flute
                                        || h - axial.min(0.) < nose - 1e-10
                                        || h - axial.max(0.) > flute + 1e-10
                                    {
                                        continue;
                                    }
                                    if axial < 0. {
                                        (h - nose) / axial
                                    } else {
                                        (h - flute) / axial
                                    }
                                } else if straight && travel2 > 0. {
                                    if h < -1e-10 || h > flute + 1e-10 {
                                        continue;
                                    }
                                    let r = if slope > 0. {
                                        tr.min(h.max(0.) / slope)
                                    } else {
                                        tr
                                    };
                                    let dot = u * delta[0] + v * delta[1] + w * delta[2];
                                    let disc = dot * dot - travel2 * (d - r * r);
                                    if disc < -1e-10 {
                                        continue;
                                    }
                                    let half = disc.max(0.).sqrt();
                                    if dot + half < -1e-10 || dot - half > travel2 + 1e-10 {
                                        continue;
                                    }
                                    (dot - half) / travel2
                                } else if d <= tr * tr + 1e-10
                                    && h + 1e-10 >= slope * d.sqrt()
                                    && h <= flute + 1e-10
                                {
                                    t
                                } else {
                                    continue;
                                };
                                data[i] = false;
                                removed += 1;
                                if trace.is_some() {
                                    groups[slice(0., 1., first)].push(i);
                                }
                            }
                        }
                    }
                }
                flush(&mut events, step, groups);
            }
        }
        rows.push(json!({"id":op["id"],"state":"sampled_chuck_voxels","removed_cells":removed,"removed_mm3":removed as f64 *dx*dx*dz}));
    }
    let mut result = json!({"setup":first["id"],"shape":[n,n,nz],"xy_pitch_mm":dx,"z_pitch_mm":dz,"xy_min_mm":-rad,"sample_spacing_mm":steps});
    if let Some(initial) = initial {
        result["event_fractions"] = json!(events.fractions);
        let events = events.ranges;
        // Turning and live tooling share the same stock. Attribute each removed
        // voxel to the NC pass that first exposed it, including after a reclamp.
        let trace = trace.unwrap();
        let mut passes = Vec::new();
        let mut event_passes = Vec::with_capacity(events.len());
        let mut cursor = 0;
        for op in reports {
            let moves = op["plan"]["moves"]
                .as_array()
                .ok_or("missing chuck moves")?;
            let mut previous = None;
            let mut current = None;
            while cursor < trace.len() && trace[cursor]["op"] == op["id"] {
                let row = &trace[cursor];
                if let Some(mv) = row["source"].as_u64().and_then(|i| moves.get(i as usize)) {
                    if previous != Some(&mv["path"]) {
                        previous = Some(&mv["path"]);
                        current = None;
                    }
                }
                while let Some((step, ranges)) = events.get(event_passes.len()) {
                    if *step != cursor {
                        break;
                    }
                    let index = *current.get_or_insert_with(|| {
                        let index = passes.len();
                        passes.push(json!({"operation":op["id"],"method":op["job"]["method"],"tool":op["tool"],"path":previous,
                            "first_step":cursor,"removed_cells":0}));
                        index
                    });
                    let pass = &mut passes[index];
                    let count = ranges.chunks_exact(2).map(|r| r[1] - r[0]).sum::<usize>();
                    let cells = pass["removed_cells"].as_u64().unwrap() + count as u64;
                    pass["last_step"] = json!(cursor);
                    pass["removed_cells"] = json!(cells);
                    pass["removed_mm3"] = json!(cells as f64 * dx * dx * dz);
                    event_passes.push(index);
                }
                cursor += 1;
            }
        }
        if event_passes.len() != events.len() {
            return Err("chuck removal outside operation trace".into());
        }
        result["passes"] = json!(passes);
        result["event_passes"] = json!(event_passes);
        result["initial_rows"] = json!(initial);
        result["events"] = json!(events);
    } else {
        result["rows"] = json!(stock_rows(&data, n));
    }
    Ok(Some(result))
}
