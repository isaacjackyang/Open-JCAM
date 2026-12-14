use crate::{orient, table, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;

const AXES: [&str; 5] = ["X", "Y", "Z", "A", "C"];
const HEADER: [&str; 2] = [
    "(OPEN-JCAM VIRTUAL AC - START AT FIRST G0 POSE)",
    "G21 G90 G17 G40 G49 G80 G54 G94 G97 G61.1",
];
const END: [&str; 3] = ["G94", "M5", "M2"];
type Point = [f64; 3];
type Joints = [f64; 5];
#[derive(Deserialize)]
struct Sample {
    pose: usize,
    tip_mm: Point,
    axis: Point,
    xyzac: Joints,
}
struct Block {
    cut: bool,
    sample: Sample,
    q: Joints,
    feed: f64,
    target: f64,
}
/// Axis limits of the XYZAC post. Velocities are per minute; accelerations
/// are per second squared and optional.
struct Limits {
    velocity: [f64; 5],
    acceleration: [Option<f64>; 5],
    cone: f64,
    reject: bool,
}
impl Limits {
    fn from(project: &Value, opt: &dyn Fn(&str) -> f64) -> Self {
        let post = &project["ac_post"];
        Limits {
            velocity: std::array::from_fn(|i| {
                post["axis_velocity"][AXES[i]].as_f64().unwrap_or_else(|| {
                    opt(if i < 3 { "linear_mm_min" } else { "rotary_deg_min" })
                })
            }),
            acceleration: std::array::from_fn(|i| post["axis_acceleration"][AXES[i]].as_f64()),
            cone: opt("singularity_cone_deg"),
            reject: post["singularity_policy"] == "reject",
        }
    }
    fn block_minutes(&self, start: &Joints, q: &Joints) -> f64 {
        (0..5)
            .map(|k| axis_minutes((q[k] - start[k]).abs(), self.velocity[k], self.acceleration[k]))
            .fold(f64::NEG_INFINITY, f64::max)
    }
}
/// Shortest rest-to-rest time (minutes) for one axis; G61.1 stops every block.
fn axis_minutes(delta: f64, velocity: f64, acceleration: Option<f64>) -> f64 {
    let Some(acc) = acceleration else {
        return delta / velocity;
    };
    let v = velocity / 60.;
    let seconds = if delta * acc <= v * v {
        2. * (delta / acc).sqrt()
    } else {
        delta / v + v / acc
    };
    seconds / 60.
}
fn peak_velocity(delta: f64, minutes: f64, acceleration: Option<f64>) -> f64 {
    let Some(acc) = acceleration else {
        return delta / minutes;
    };
    let seconds = minutes * 60.;
    let disc = acc * acc * seconds * seconds - 4. * acc * delta;
    (acc * seconds - disc.max(0.).sqrt()) / 2. * 60.
}
fn tilt_deg(a: f64) -> f64 {
    ((a + 180.).rem_euclid(360.) - 180.).abs()
}
/// A joint-linear block that turns C while the tool axis is near the C axis.
fn singular(start: &Joints, q: &Joints, cone: f64) -> bool {
    (q[4] - start[4]).abs() > 1e-9
        && (tilt_deg(start[3]).min(tilt_deg(q[3])) <= cone || start[3] * q[3] < 0.)
}
struct Plan {
    limits_axes: Limits,
    blocks: Vec<Block>,
    pivot: Point,
    extent: f64,
    tol: f64,
    limits: [[f64; 2]; 5],
    rpm: f64,
}
fn norm(p: Point) -> f64 {
    p[0].hypot(p[1]).hypot(p[2])
}
fn distance(a: Point, b: Point) -> f64 {
    norm(std::array::from_fn(|k| a[k] - b[k]))
}
fn xyz(q: Joints) -> Point {
    [q[0], q[1], q[2]]
}
fn delta_max(a: &[f64], b: &[f64]) -> f64 {
    a.iter()
        .zip(b)
        .map(|(u, v)| (u - v).abs())
        .fold(0., f64::max)
}
fn quantized(q: Joints) -> Joints {
    q.map(|v| format!("{v:.8}").parse().unwrap())
}
pub(crate) fn forward(q: Joints, pivot: Point) -> (Point, Point) {
    let [x, y, z]: Point = std::array::from_fn(|k| q[k] - pivot[k]);
    let (sa, ca) = q[3].to_radians().sin_cos();
    let (sc, cc) = q[4].to_radians().sin_cos();
    let ry = y * ca + z * sa;
    let tip = [
        pivot[0] + x * cc + ry * sc,
        pivot[1] - x * sc + ry * cc,
        pivot[2] - y * sa + z * ca,
    ];
    (tip, [sa * sc, sa * cc, ca])
}
fn endpoint(sample: &Sample, q: Joints, pivot: Point) -> (f64, f64) {
    let (tip, axis) = forward(q, pivot);
    (distance(tip, sample.tip_mm), distance(axis, sample.axis))
}
fn bound(a: &Sample, b: &Sample, qa: Joints, qb: Joints, pivot: Point, extent: f64) -> f64 {
    let turn = ((qa[3] - qb[3]).abs() + (qa[4] - qb[4]).abs()).to_radians();
    let arm = distance(xyz(qa), pivot).max(distance(xyz(qb), pivot));
    let tip_curve = (turn.powi(2) * arm + 2. * turn * distance(xyz(qa), xyz(qb))) / 8.;
    let sum = std::array::from_fn(|k| a.axis[k] + b.axis[k]);
    let theta = 2. * distance(a.axis, b.axis).atan2(norm(sum));
    // An intended point at axial distance h has sphere interpolation curvature
    // at h or h minus the ball radius. The tool extent bounds both cases.
    let axis_curve = (turn.powi(2) + theta.powi(2)) / 8.;
    let (ta, aa) = endpoint(a, qa, pivot);
    let (tb, ab) = endpoint(b, qb, pivot);
    ta.max(tb) + tip_curve + extent * (aa.max(ab) + axis_curve)
}
fn prepare(project: &Value) -> Result<Plan> {
    prepare_mode(project, false)
}
fn prepare_mode(project: &Value, part_kinematics: bool) -> Result<Plan> {
    let feature = project.get("method").is_some();
    let job = if feature {
        project
    } else {
        &project["surface"]
    };
    let result = if feature {
        let mut r = crate::methods::plan(project)?;
        if r.get("motion").is_none() {
            return Err("tool poses required for XYZAC".into());
        }
        let kinds: Vec<_> = r["moves"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["kind"].clone())
            .collect();
        r["source_kinds"] = json!(kinds);
        r
    } else {
        orient::plan_with_margin(project, 0.00045)?
    };
    if !part_kinematics && job["parameters"]["native_source"]["access_links"].as_array().is_some_and(|links| !links.is_empty()) {
        return Err("native side exits require part stock verification".into());
    }
    if !part_kinematics && job["post"] != "linuxcnc" {
        return Err("virtual XYZAC post requires LinuxCNC".into());
    }
    let motion = &result["motion"];
    let poses = motion["poses"].as_array().unwrap();
    let pivot: Point = serde_json::from_value(project["pivot_mm"].clone()).unwrap();
    let limits: [[f64; 2]; 5] =
        AXES.map(|k| serde_json::from_value(project["limits"][k].clone()).unwrap());
    let defaults = orient::schema();
    let opt = |k: &str| {
        project["ac_post"][k].as_f64().unwrap_or_else(|| {
            defaults["properties"]["ac_post"]["properties"][k]["default"]
                .as_f64()
                .unwrap()
        })
    };
    let tol = opt("interpolation_mm");
    let axes = Limits::from(project, &opt);
    let tool = if job["method"] == "native_ball_uv" {
        job["parameters"]["native_source"].get("cavity_tool")
    } else {
        job.get("tool_assembly")
    };
    let extent = if let Some(tool) = tool {
        tool["stickout_mm"].as_f64().unwrap() + tool["holder_length_mm"].as_f64().unwrap()
    } else {
        if feature {
            job["parameters"]["flute"]
                .as_f64()
                .unwrap_or(0.)
                .max(job["parameters"]["dia"].as_f64().unwrap() / 2.)
        } else {
            job["ball_diameter_mm"].as_f64().unwrap() / 2.
        }
    };
    let mut counts = vec![1; poses.len()];
    let samples = loop {
        let mut solved = table::solve_refined(motion, Some(&counts))?;
        let samples: Vec<Sample> =
            serde_json::from_value(solved["samples"].take()).map_err(|e| e.to_string())?;
        let mut sizes = vec![0; counts.len()];
        let mut refine = vec![false; counts.len()];
        for s in &samples {
            sizes[s.pose] += 1;
        }
        for pair in samples.windows(2) {
            let a = &pair[0];
            let b = &pair[1];
            let qa = quantized(a.xyzac);
            let qb = quantized(b.xyzac);
            if delta_max(&qa[3..], &qb[3..])
                > project["max_rotary_step_deg"].as_f64().unwrap_or(45.) + 1e-8
            {
                return Err("rotary branch change exceeds posting limit".into());
            }
            if bound(a, b, qa, qb, pivot, extent) > tol {
                refine[b.pose] = true;
            }
        }
        if !refine.iter().any(|&x| x) {
            break samples;
        }
        for (i, &flag) in refine.iter().enumerate() {
            if flag {
                counts[i] = 2 * sizes[i];
            }
        }
    };
    let mut blocks: Vec<Block> = Vec::new();
    for sample in samples {
        let q = quantized(sample.xyzac);
        if limits.iter().zip(q).any(|(l, v)| v < l[0] || v > l[1]) {
            return Err("rounded coordinate outside axis limits".into());
        }
        let feed = if let Some(prev) = blocks.last() {
            if prev.q == q {
                if distance(prev.sample.tip_mm, sample.tip_mm) > 1e-12
                    || distance(prev.sample.axis, sample.axis) > 1e-12
                {
                    return Err("movement below NC resolution".into());
                }
                continue;
            }
            let speed = if result["source_kinds"][sample.pose] == "entry" {
                job["entry_feed_mm_min"].as_f64().unwrap()
            } else if poses[sample.pose]["kind"] == "cut" {
                job["feed_mm_min"].as_f64().unwrap()
            } else {
                opt("link_mm_min")
            };
            let cut = poses[sample.pose]["kind"] == "cut";
            if axes.reject && cut && singular(&prev.q, &q, axes.cone) {
                return Err(format!(
                    "pose {}: cut turns C within {} deg of the C-axis singularity",
                    sample.pose, axes.cone
                ));
            }
            let minutes = (distance(prev.sample.tip_mm, sample.tip_mm) / speed)
                .max(axes.block_minutes(&prev.q, &q))
                .max(opt("min_block_s") / 60.);
            (1. / minutes, speed)
        } else {
            (0., 0.)
        };
        let cut = poses[sample.pose]["kind"] == "cut";
        blocks.push(Block {
            sample,
            q,
            feed: feed.0,
            target: feed.1,
            cut,
        });
    }
    Ok(Plan {
        limits_axes: axes,
        blocks,
        pivot,
        limits,
        tol,
        extent,
        rpm: job["spindle_rpm"].as_f64().unwrap(),
    })
}
fn coord(q: Joints) -> String {
    AXES.iter()
        .zip(q)
        .map(|(k, v)| format!("{k}{v:.8}"))
        .collect::<Vec<_>>()
        .join(" ")
}
pub fn post(project: &Value) -> Result<Value> {
    let plan = prepare(project)?;
    let mut lines = HEADER.map(str::to_owned).to_vec();
    lines.extend([
        format!("G0 {}", coord(plan.blocks[0].q)),
        format!("M3 S{:.0}", plan.rpm),
        "G93".into(),
    ]);
    for b in plan.blocks.iter().skip(1) {
        lines.push(format!("G1 {} F{:.8}", coord(b.q), b.feed));
    }
    lines.extend(END.map(str::to_owned));
    let nc = lines.join("\n") + "\n";
    Ok(
        json!({"extension":"ngc","post":"linuxcnc","verification":"virtual_ac_draft","readback":readback(&plan,&nc,None)?,"nc":nc}),
    )
}
// Parse explicit decimal words, permitting reordered axes and compact words.
fn decode(line: &str, feed: bool, number: usize) -> Result<(Joints, f64)> {
    let text: String = line.chars().filter(|c| !c.is_whitespace()).collect();
    let bytes = text.as_bytes();
    let mut j = 0;
    let mut fields = HashMap::new();
    let invalid = || format!("line {number}: invalid XYZAC block");
    while j < bytes.len() {
        let key = bytes[j];
        if !b"GXYZACF".contains(&key) {
            return Err(invalid());
        }
        j += 1;
        let start = j;
        if bytes.get(j).is_some_and(|c| matches!(c, b'+' | b'-')) {
            j += 1;
        }
        while bytes.get(j).is_some_and(u8::is_ascii_digit) {
            j += 1;
        }
        if bytes.get(j) == Some(&b'.') {
            j += 1;
            while bytes.get(j).is_some_and(u8::is_ascii_digit) {
                j += 1;
            }
        }
        let v = text[start..j].parse::<f64>().map_err(|_| invalid())?;
        if !v.is_finite() || fields.insert(key, v).is_some() {
            return Err(invalid());
        }
    }
    if fields.get(&b'G') != Some(&(if feed { 1. } else { 0. }))
        || fields.contains_key(&b'F') != feed
        || !b"XYZAC".iter().all(|k| fields.contains_key(k))
    {
        return Err(invalid());
    }
    Ok((
        b"XYZAC".map(|k| fields[&k]),
        *fields.get(&b'F').unwrap_or(&0.),
    ))
}
fn readback(plan: &Plan, nc: &str, stock: Option<&Value>) -> Result<Value> {
    let upper = nc.to_ascii_uppercase();
    let numbers: Vec<_> = upper
        .lines()
        .enumerate()
        .filter(|(_, s)| !s.trim().is_empty())
        .map(|(i, _)| i + 1)
        .collect();
    let lines: Vec<_> = upper
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if lines.len() != plan.blocks.len() + 7
        || lines[1] != HEADER[1]
        || (lines[0] != HEADER[0] && lines[0] != "(AXISCAM VIRTUAL AC - START AT FIRST G0 POSE)")
        || lines[3] != format!("M3 S{:.0}", plan.rpm)
        || lines[4] != "G93"
        || lines[lines.len() - 3..] != END
    {
        return Err("invalid XYZAC program envelope, spindle or block count".into());
    }
    let (mut seconds, mut max_bound, mut max_tip, mut max_axis) = (0_f64, 0_f64, 0_f64, 0_f64);
    let axes = &plan.limits_axes;
    let mut axis_limited = 0;
    let mut min_ratio: Option<f64> = None;
    let mut peak = [0_f64; 5];
    let (mut singular_blocks, mut singular_cuts, mut singular_step) = (0, 0, 0_f64);
    let mut previous = None;
    let mut trace = Vec::new();
    let mut sources = Vec::new();
    for (i, b) in plan.blocks.iter().enumerate() {
        let idx = if i == 0 { 2 } else { i + 4 };
        let number = numbers[idx];
        let (q, f) = decode(lines[idx], i > 0, number)?;
        if delta_max(&q, &b.sample.xyzac) > 5.01e-9 {
            return Err(format!("line {number}: axis differs from toolpath"));
        }
        if plan.limits.iter().zip(q).any(|(l, v)| v < l[0] || v > l[1]) {
            return Err(format!("line {number}: axis outside travel"));
        }
        let (tip, axis) = endpoint(&b.sample, q, plan.pivot);
        max_tip = max_tip.max(tip);
        max_axis = max_axis.max((2. * (axis / 2.).min(1.).asin()).to_degrees());
        if let Some(start) = previous {
            if f <= 0. || (f - b.feed).abs() > 5.01e-9 {
                return Err(format!("line {number}: incorrect inverse time feed"));
            }
            max_bound = max_bound.max(bound(
                &plan.blocks[i - 1].sample,
                &b.sample,
                start,
                q,
                plan.pivot,
                plan.extent,
            ));
            if max_bound > plan.tol {
                return Err(format!(
                    "line {number}: joint interpolation tolerance exceeded"
                ));
            }
            seconds += 60. / f;
            if stock.is_none() {
                let minutes = 1. / f;
                let dist = distance(plan.blocks[i - 1].sample.tip_mm, b.sample.tip_mm);
                if axes.block_minutes(&start, &q) > dist / b.target {
                    axis_limited += 1;
                }
                if b.cut && dist > 1e-9 {
                    let ratio = dist * f / b.target;
                    if min_ratio.is_none_or(|r| ratio < r) {
                        min_ratio = Some(ratio);
                    }
                }
                for k in 0..5 {
                    peak[k] = peak[k].max(peak_velocity((q[k] - start[k]).abs(), minutes, axes.acceleration[k]));
                }
                if singular(&start, &q, axes.cone) {
                    singular_blocks += 1;
                    singular_cuts += b.cut as usize;
                    singular_step = singular_step.max((q[4] - start[4]).abs());
                }
            }
        }
        if stock.is_some() {
            sources.push(number);
            let mut add = |pos| {
                let (tip, axis) = forward(pos, plan.pivot);
                trace.push(json!({"tip_mm":tip,"axis":axis,"pose":i}));
            };
            if let Some(prev) = previous {
                add(std::array::from_fn(|k| (prev[k] + q[k]) / 2.));
            }
            add(q);
        }
        previous = Some(q);
    }
    if let Some(stock) = stock {
        let poses: Vec<_> = plan
            .blocks
            .iter()
            .map(|b| json!({"kind":if b.cut{"cut"}else{"position"}}))
            .collect();
        let mut report = crate::volume::sweep(stock, &trace, &json!(poses))?;
        let hits = report
            .as_object_mut()
            .unwrap()
            .remove("position_contact_poses")
            .unwrap();
        report["position_contact_lines"] = json!(hits
            .as_array()
            .unwrap()
            .iter()
            .map(|i| sources[i.as_u64().unwrap() as usize])
            .collect::<Vec<_>>());
        report["verification"] = json!("sampled_linuxcnc_ball_stock");
        return Ok(report);
    }
    Ok(
        json!({"verification":"linuxcnc_g93_virtual_readback","feed_blocks":plan.blocks.len()-1,
        "programmed_seconds":seconds,"max_endpoint_tip_mm":max_tip,"max_endpoint_axis_deg":max_axis,
        "max_interpolation_bound_mm":max_bound,"initial_xyzac":plan.blocks[0].q,
        "motion_limits":{
            "model":if axes.acceleration.iter().any(Option::is_some){"rest_to_rest_exact_stop"}else{"average_velocity"},
            "axis_limited_blocks":axis_limited,"min_cut_feed_ratio":min_ratio,"max_axis_peak_velocity":peak,
            "singularity_cone_deg":axes.cone,"singular_blocks":singular_blocks,"singular_cut_blocks":singular_cuts,
            "max_singular_c_step_deg":singular_step}}),
    )
}
pub fn simulate(project: &Value, nc: &str) -> Result<Value> {
    readback(
        &prepare(project)?,
        nc,
        Some(
            project
                .get("stock")
                .ok_or("solid stock required for NC simulation")?,
        ),
    )
}
pub fn verify(project: &Value, nc: &str) -> Result<Value> {
    readback(&prepare(project)?, nc, None)
}

pub(crate) fn samples_for_part(job: &Value) -> Result<Value> {
    let plan = prepare_mode(job, true)?;
    Ok(Value::Array(
        plan.blocks
            .iter()
            .map(|b| json!({"pose":b.sample.pose,"xyzac":b.q}))
            .collect(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The ball centre reconstructed from linearly interpolated NC joints stays within the
    /// planned tolerance of a tip chord with a unit spherical interpolation of the axis.
    #[test]
    fn intermediate_motion_bound() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../examples/freeform.orientation.json");
        let mut p: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        p["pivot_mm"] = json!([8, -7, 10]);
        let plan = prepare(&p).unwrap();
        let (pivot, extent, tol) = (plan.pivot, plan.extent, plan.tol);
        assert!(plan.blocks.len() > 100);
        for pair in plan.blocks.windows(2) {
            let (a, b) = (&pair[0].sample, &pair[1].sample);
            let (qa, qb) = (pair[0].q, pair[1].q);
            for t in [0.25, 0.5, 0.75] {
                let q: Joints = std::array::from_fn(|k| qa[k] + t * (qb[k] - qa[k]));
                let (x, y, mut z) = (q[0] - pivot[0], q[1] - pivot[1], q[2] - pivot[2]);
                let (ar, cr) = (q[3].to_radians(), q[4].to_radians());
                // Inverse rotation of machine XYZ plus the machine-frame ball offset.
                z += extent;
                let y1 = y * ar.cos() + z * ar.sin();
                let actual = [x * cr.cos() + y1 * cr.sin(), -x * cr.sin() + y1 * cr.cos(), -y * ar.sin() + z * ar.cos()];
                let dot: f64 = (0..3).map(|k| a.axis[k] * b.axis[k]).sum();
                let angle = dot.clamp(-1.0, 1.0).acos();
                let (l, r) = if angle < 1e-7 {
                    (1.0 - t, t)
                } else {
                    (((1.0 - t) * angle).sin() / angle.sin(), (t * angle).sin() / angle.sin())
                };
                let desired: Point = std::array::from_fn(|k| {
                    a.tip_mm[k] + t * (b.tip_mm[k] - a.tip_mm[k]) + extent * (l * a.axis[k] + r * b.axis[k]) - pivot[k]
                });
                assert!(distance(actual, desired) < tol, "{} >= {tol}", distance(actual, desired));
            }
        }
    }
}
