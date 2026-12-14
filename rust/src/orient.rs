use crate::{surface, table, validate, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

type Point = [f64; 3];
pub fn schema() -> Value {
    let mut spec: Value =
        serde_json::from_str(include_str!("../../schemas/orientation.schema.json")).unwrap();
    spec["properties"]["surface"] = serde_json::from_str(surface::SCHEMA).unwrap();
    let motion: Value = serde_json::from_str(table::SCHEMA).unwrap();
    for key in ["limits", "pivot_mm", "stock"] {
        spec["properties"][key] = motion["properties"][key].clone();
    }
    spec
}
fn unit(p: Point) -> Point {
    let length = p[0].hypot(p[1]).hypot(p[2]);
    p.map(|x| x / length)
}
fn cross(a: Point, b: Point) -> Point {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}
fn angle(a: Point, b: Point) -> f64 {
    let delta = (a[0] - b[0]).hypot(a[1] - b[1]).hypot(a[2] - b[2]);
    let sum = (a[0] + b[0]).hypot(a[1] + b[1]).hypot(a[2] + b[2]);
    2. * delta.atan2(sum)
}
struct Face {
    a: Point,
    u: Point,
    v: Point,
    det: f64,
    n: Point,
}
impl Face {
    fn new([a, b, c]: [Point; 3]) -> Option<Self> {
        let u = std::array::from_fn(|k| b[k] - a[k]);
        let v = std::array::from_fn(|k| c[k] - a[k]);
        let n = cross(u, v);
        let det = n[2];
        (det != 0.).then(|| Self {
            a,
            u,
            v,
            det,
            n: unit(n.map(|x| x * det.signum())),
        })
    }
    fn height(&self, x: f64, y: f64) -> Option<f64> {
        let dx = x - self.a[0];
        let dy = y - self.a[1];
        let s = (dx * self.v[1] - dy * self.v[0]) / self.det;
        let t = (self.u[0] * dy - self.u[1] * dx) / self.det;
        (s.min(t).min(1. - s - t) >= -1e-10).then(|| self.a[2] + s * self.u[2] + t * self.v[2])
    }
}
struct Orientation {
    lead: f64,
    side: f64,
    limit: f64,
}
impl Orientation {
    fn direction(&self, x: f64, y: f64, along: Point, faces: &[Face]) -> Result<Point> {
        let mut top = f64::NEG_INFINITY;
        let mut normal = None;
        for f in faces {
            if let Some(z) = f.height(x, y) {
                if z > top + 1e-9 {
                    top = z;
                    normal = Some(f.n);
                }
            }
        }
        let n = normal.ok_or("no upper mesh face at raster position")?;
        let sideward = unit(cross(n, along));
        let tangent = cross(sideward, n);
        let axis = unit(std::array::from_fn(|k| {
            n[k] + self.lead * tangent[k] + self.side * sideward[k]
        }));
        let xy = axis[0].hypot(axis[1]);
        if xy.atan2(axis[2]) > self.limit {
            if xy == 0. {
                return Err("tilt direction is undefined".into());
            }
            return Ok([
                axis[0] / xy * self.limit.sin(),
                axis[1] / xy * self.limit.sin(),
                self.limit.cos(),
            ]);
        }
        Ok(axis)
    }
}
#[derive(Serialize)]
struct Pose {
    kind: &'static str,
    tip_mm: Point,
    axis: Point,
}
#[derive(Deserialize)]
struct Fixture {
    id: String,
    min_mm: Point,
    max_mm: Point,
}
fn check_fixture_enclosures(job: &Value, poses: &[Pose], radius: f64, margin: f64) -> Result<()> {
    let Some(fixtures) = job["fixtures"].as_array().filter(|fs| !fs.is_empty()) else {
        return Ok(());
    };
    let fixtures: Vec<Fixture> =
        serde_json::from_value(Value::Array(fixtures.clone())).map_err(|e| e.to_string())?;
    let tool = &job["tool_assembly"];
    let stick = tool["stickout_mm"].as_f64().unwrap();
    let mut parts = vec![
        ("ball", radius, radius, radius),
        ("shank", radius, stick, radius),
    ];
    parts.extend(
        crate::fixture::holder_bands(tool)?
            .into_iter()
            .map(|[lo, hi, r]| ("holder", lo, hi, r)),
    );
    for (i, b) in poses.iter().enumerate() {
        let a = &poses[i.saturating_sub(1)];
        let theta = angle(a.axis, b.axis);
        for &(name, low, high, r) in &parts {
            // Bound the slerped axis line around the chords of its endpoints.
            let pad = r + high * theta.powi(2) / 8. + 1e-9 + margin;
            let bounds: [(f64, f64); 3] = std::array::from_fn(|k| {
                let mut lo = f64::INFINITY;
                let mut hi = f64::NEG_INFINITY;
                for p in [a, b] {
                    for h in [low, high] {
                        let x = p.tip_mm[k] + h * p.axis[k];
                        lo = lo.min(x);
                        hi = hi.max(x);
                    }
                }
                (lo - pad, hi + pad)
            });
            for f in &fixtures {
                if (0..3).all(|k| bounds[k].0 <= f.max_mm[k] && bounds[k].1 >= f.min_mm[k]) {
                    return Err(format!(
                        "pose {i}: possible {name} overlap with fixture {}",
                        f.id
                    ));
                }
            }
        }
    }
    Ok(())
}
// The horizontal direction each move cuts in, for a lead and side tilt that follow the tool
// rather than the scan axis: a cut takes its own direction, an entry or a positioning move the
// direction of the next cut, a retract that of the cut before it.
fn travel_directions(moves: &[crate::Move], scan: Point) -> Vec<Point> {
    let own: Vec<Option<Point>> = moves
        .iter()
        .enumerate()
        .map(|(i, m)| {
            if i == 0 || m.kind != "cut" {
                return None;
            }
            let (a, b) = (moves[i - 1].xyz, m.xyz);
            let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
            let l = dx.hypot(dy);
            (l > 1e-9).then(|| [dx / l, dy / l, 0.])
        })
        .collect();
    let mut out = vec![scan; moves.len()];
    let mut next = None;
    for i in (0..moves.len()).rev() {
        if own[i].is_some() {
            next = own[i];
        }
        out[i] = own[i].or(next).unwrap_or(scan);
    }
    let mut before = None;
    for i in 0..moves.len() {
        if own[i].is_some() {
            before = own[i];
        } else if moves[i].kind == "retract" {
            out[i] = before.unwrap_or(out[i]);
        }
    }
    out
}

fn closest_on_triangle(p: Point, [a, b, c]: [Point; 3]) -> Point {
    let sub = |x: Point, y: Point| -> Point { std::array::from_fn(|k| x[k] - y[k]) };
    let dot = |x: Point, y: Point| x[0] * y[0] + x[1] * y[1] + x[2] * y[2];
    let at = |s: f64, t: f64| -> Point { std::array::from_fn(|k| a[k] + s * (b[k] - a[k]) + t * (c[k] - a[k])) };
    let (ab, ac, ap) = (sub(b, a), sub(c, a), sub(p, a));
    let (d1, d2) = (dot(ab, ap), dot(ac, ap));
    if d1 <= 0. && d2 <= 0. {
        return a;
    }
    let bp = sub(p, b);
    let (d3, d4) = (dot(ab, bp), dot(ac, bp));
    if d3 >= 0. && d4 <= d3 {
        return b;
    }
    let vc = d1 * d4 - d3 * d2;
    if vc <= 0. && d1 >= 0. && d3 <= 0. {
        return at(d1 / (d1 - d3), 0.);
    }
    let cp = sub(p, c);
    let (d5, d6) = (dot(ab, cp), dot(ac, cp));
    if d6 >= 0. && d5 <= d6 {
        return c;
    }
    let vb = d5 * d2 - d1 * d6;
    if vb <= 0. && d2 >= 0. && d6 <= 0. {
        return at(0., d2 / (d2 - d6));
    }
    let va = d3 * d6 - d5 * d4;
    if va <= 0. && d4 - d3 >= 0. && d5 - d6 >= 0. {
        let w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
        return std::array::from_fn(|k| b[k] + w * (c[k] - b[k]));
    }
    let denom = 1. / (va + vb + vc);
    at(vb * denom, vc * denom)
}

// The tool axis as planned, pose by pose while cutting: the lead and side tilt from the surface
// normal measured against the direction the ball centre moves, the tilt from vertical and how
// often the tilt limit held it back, the largest axis change between cutting poses, the ball's
// distance from the surface (the allowance), and with a tool assembly the clearance of the shank
// and holder from the surface and the fixtures.
pub fn axis_report(project: &Value) -> Result<Value> {
    let plan = plan(project)?;
    let job = &project["surface"];
    let radius = job["ball_diameter_mm"].as_f64().unwrap() / 2.;
    let triangles: Vec<[Point; 3]> = serde_json::from_value(job["triangles_mm"].clone()).map_err(|e| e.to_string())?;
    let faces: Vec<_> = triangles.iter().copied().filter_map(Face::new).collect();
    let poses: Vec<Pose> = plan["motion"]["poses"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| Pose {
            kind: if p["kind"] == "cut" { "cut" } else { "position" },
            tip_mm: std::array::from_fn(|k| p["tip_mm"][k].as_f64().unwrap()),
            axis: std::array::from_fn(|k| p["axis"][k].as_f64().unwrap()),
        })
        .collect();
    let kinds: Vec<&str> = plan["source_kinds"].as_array().unwrap().iter().map(|k| k.as_str().unwrap_or("")).collect();
    let center = |p: &Pose| -> Point { std::array::from_fn(|k| p.tip_mm[k] + radius * p.axis[k]) };
    let cutting: Vec<usize> = (0..poses.len()).filter(|&i| matches!(kinds[i], "entry" | "cut")).collect();
    let limit = project["max_tilt_deg"].as_f64().unwrap_or(60.);
    let normal_at = |x: f64, y: f64| {
        let mut best = (f64::NEG_INFINITY, None);
        for f in &faces {
            if let Some(z) = f.height(x, y) {
                if z > best.0 + 1e-9 {
                    best = (z, Some(f.n));
                }
            }
        }
        best.1
    };
    let (mut lead, mut side) = ((f64::INFINITY, f64::NEG_INFINITY), (f64::INFINITY, f64::NEG_INFINITY));
    let (mut tilt, mut change, mut held, mut gap) = (0_f64, 0_f64, 0, f64::INFINITY);
    for (n, &i) in cutting.iter().enumerate() {
        let p = &poses[i];
        let c = center(p);
        let t = p.axis[2].clamp(-1., 1.).acos().to_degrees();
        tilt = tilt.max(t);
        if t >= limit - 1e-6 {
            held += 1;
        }
        if n > 0 && cutting[n - 1] + 1 == i {
            change = change.max(angle(poses[i - 1].axis, p.axis).to_degrees());
        }
        gap = gap.min(
            triangles
                .iter()
                .map(|&tri| {
                    let q = closest_on_triangle(c, tri);
                    (c[0] - q[0]).hypot(c[1] - q[1]).hypot(c[2] - q[2])
                })
                .fold(f64::INFINITY, f64::min)
                - radius,
        );
        // The direction the ball centre moves: towards this pose, or on to the next.
        let step = |a: &Pose, b: &Pose| {
            let (u, v) = (center(a), center(b));
            let d = [v[0] - u[0], v[1] - u[1], 0.];
            let l = d[0].hypot(d[1]);
            (l > 1e-9).then(|| d.map(|x| x / l))
        };
        let along = (kinds[i] == "cut" && i > 0).then(|| step(&poses[i - 1], p)).flatten()
            .or_else(|| (i + 1 < poses.len() && matches!(kinds[i + 1], "cut")).then(|| step(p, &poses[i + 1])).flatten());
        let (Some(d), Some(nrm)) = (along, normal_at(c[0], c[1])) else { continue };
        let s = unit(cross(nrm, d));
        let tg = cross(s, nrm);
        let dot = |a: Point, b: Point| a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
        let up = dot(p.axis, nrm);
        let l = dot(p.axis, tg).atan2(up).to_degrees();
        let w = dot(p.axis, s).atan2(up).to_degrees();
        lead = (lead.0.min(l), lead.1.max(l));
        side = (side.0.min(w), side.1.max(w));
    }
    let mut out = json!({
        "cutting_poses": cutting.len(),
        "lead_min_deg": lead.0,
        "lead_max_deg": lead.1,
        "side_min_deg": side.0,
        "side_max_deg": side.1,
        "max_tilt_deg": tilt,
        "tilt_limited_poses": held,
        "max_axis_change_deg": change,
        "ball_gap_mm": gap,
        "max_rotary_step_deg": plan["max_rotary_step_deg"],
    });
    let tool = &job["tool_assembly"];
    if let Some(stick) = tool["stickout_mm"].as_f64() {
        let fixtures: Vec<Fixture> = job["fixtures"]
            .as_array()
            .map(|a| serde_json::from_value(Value::Array(a.clone())))
            .transpose()
            .map_err(|e| e.to_string())?
            .unwrap_or_default();
        let mut parts = vec![("shank", 2. * radius, stick, radius)];
        parts.extend(crate::fixture::holder_bands(tool)?.into_iter().map(|[lo, hi, r]| ("holder", lo, hi, r)));
        let mut clear = [f64::INFINITY; 2];
        for &i in &cutting {
            let p = &poses[i];
            for &(name, lo, hi, r) in &parts {
                let n = ((hi - lo) / 0.25).ceil().max(1.) as usize;
                for j in 0..=n {
                    let h = lo + (hi - lo) * j as f64 / n as f64;
                    let q: Point = std::array::from_fn(|k| p.tip_mm[k] + h * p.axis[k]);
                    let mut d = triangles
                        .iter()
                        .map(|&tri| {
                            let c = closest_on_triangle(q, tri);
                            (q[0] - c[0]).hypot(q[1] - c[1]).hypot(q[2] - c[2])
                        })
                        .fold(f64::INFINITY, f64::min);
                    for f in &fixtures {
                        let o: Point = std::array::from_fn(|k| (f.min_mm[k] - q[k]).max(q[k] - f.max_mm[k]).max(0.));
                        d = d.min(o[0].hypot(o[1]).hypot(o[2]));
                    }
                    let slot = if name == "shank" { 0 } else { 1 };
                    clear[slot] = clear[slot].min(d - r);
                }
            }
        }
        out["shank_clearance_mm"] = json!(clear[0]);
        out["holder_clearance_mm"] = if clear[1].is_finite() { json!(clear[1]) } else { Value::Null };
    }
    Ok(out)
}

pub fn plan(project: &Value) -> Result<Value> {
    plan_with_margin(project, 0.)
}
pub(crate) fn plan_with_margin(project: &Value, margin: f64) -> Result<Value> {
    validate(&schema(), project, "$")?;
    let job = &project["surface"];
    let finish = surface::plan(job)?;
    let diameter = job["ball_diameter_mm"].as_f64().unwrap();
    let radius = diameter / 2.;
    if project.get("stock").is_some()
        && project["stock"]["ball_diameter_mm"].as_f64() != Some(diameter)
    {
        return Err("stock simulation and surface cutter diameters must match".into());
    }
    let triangles: Vec<[Point; 3]> =
        serde_json::from_value(job["triangles_mm"].clone()).map_err(|e| e.to_string())?;
    let faces: Vec<_> = triangles.into_iter().filter_map(Face::new).collect();
    let moves = finish.moves;
    if moves.len() > 1024 || moves.len() * faces.len() > 2_000_000 {
        return Err("surface orientation workload exceeds limit".into());
    }
    let scan = if job["scan_axis"] == "Y" { [0., 1., 0.] } else { [1., 0., 0.] };
    let along = if project["lead_reference"] == "travel" { travel_directions(&moves, scan) } else { vec![scan; moves.len()] };
    let orientation = Orientation {
        lead: project["lead_deg"]
            .as_f64()
            .unwrap_or(0.)
            .to_radians()
            .tan(),
        side: project["side_deg"]
            .as_f64()
            .unwrap_or(0.)
            .to_radians()
            .tan(),
        limit: project["max_tilt_deg"].as_f64().unwrap_or(60.).to_radians(),
    };
    let mut poses = Vec::new();
    let mut source_kinds = Vec::new();
    let mut previous = None;
    let mut max_error = 0_f64;
    let mut axes = moves
        .iter()
        .zip(&along)
        .map(|(m, &d)| orientation.direction(m.xyz[0], m.xyz[1], d, &faces))
        .collect::<Result<Vec<_>>>()?;
    if project.get("axis_search").is_some() {
        if job.get("tool_assembly").is_none() {
            return Err("axis search requires a tool assembly".into());
        }
        let centers: Vec<_> = moves
            .iter()
            .map(|m| [m.xyz[0], m.xyz[1], m.xyz[2] + radius])
            .collect();
        axes = serde_json::from_value(crate::methods::workflow(
            "search_tool_axes",
            &[project.clone(), json!(centers), json!(axes), json!(margin)],
        )?)
        .map_err(|e| e.to_string())?;
    }
    for (m, axis) in moves.iter().zip(axes) {
        let [x, y, z] = m.xyz;
        let center = [x, y, z + radius];
        let (start, d0) = previous.unwrap_or((center, axis));
        let theta = angle(axis, d0);
        let count = (theta * (radius / (8. * 0.0005)).sqrt()).ceil().max(1.) as usize;
        if poses.len() + count > 1024 {
            return Err("surface orientation exceeds 1024 poses".into());
        }
        max_error = max_error.max(radius * (theta / count as f64).powi(2) / 8.);
        let cutting = matches!(m.kind, "entry" | "cut")
            || (m.kind == "retract" && project["retract_mode"] == "feed");
        for j in 1..=count {
            let t = j as f64 / count as f64;
            let d = if j == count {
                axis
            } else {
                unit(std::array::from_fn(|k| {
                    ((1. - t) * theta).sin() * d0[k] + (t * theta).sin() * axis[k]
                }))
            };
            source_kinds.push(m.kind);
            poses.push(Pose {
                kind: if cutting { "cut" } else { "position" },
                tip_mm: std::array::from_fn(|k| {
                    start[k] + (center[k] - start[k]) * t - radius * d[k]
                }),
                axis: d,
            });
        }
        previous = Some((center, axis));
    }
    check_fixture_enclosures(job, &poses, radius, margin)?;
    let mut motion = json!({"machine":"sim_ac","operation":"sim5","pivot_mm":project["pivot_mm"],"limits":project["limits"],"poses":poses});
    if let Some(stock) = project.get("stock") {
        motion["stock"] = stock.clone();
    }
    let mut solution = table::solve(&motion)?;
    let samples = solution["samples"].take();
    let mut jump = 0_f64;
    for pair in samples.as_array().unwrap().windows(2) {
        for k in [3, 4] {
            jump = jump.max(
                (pair[1]["xyzac"][k].as_f64().unwrap() - pair[0]["xyzac"][k].as_f64().unwrap())
                    .abs(),
            );
        }
    }
    if jump > project["max_rotary_step_deg"].as_f64().unwrap_or(45.) + 1e-8 {
        return Err("sampled rotary step exceeds limit".into());
    }
    Ok(
        json!({"motion":motion,"samples":samples,"source_moves":moves.len(),"source_kinds":source_kinds,"center_error_bound_mm":max_error,
        "max_rotary_step_deg":jump,"verification":"virtual_mesh_ball_ac"}),
    )
}
