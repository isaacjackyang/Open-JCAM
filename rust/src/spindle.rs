//! Spindle envelopes. The tool-side sections start at the rear of the holder.
//! A lathe headstock starts at the back of the bar and extends along -Z.
//! All distances in mm. In a round section size holds the two end diameters,
//! in a box it holds full transverse dimensions.
use crate::{
    live_stock::{convert, frame},
    Result,
};
use serde_json::{json, Value};
use std::array::from_fn;
type P = [f64; 3];
type Q = [f64; 5];

fn n(v: &Value) -> f64 {
    v.as_f64().unwrap_or(0.)
}
fn p(v: &Value) -> P {
    from_fn(|i| n(&v[i]))
}
fn dot(a: P, b: P) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
fn sub(a: P, b: P) -> P {
    from_fn(|i| a[i] - b[i])
}
fn add(a: P, b: P) -> P {
    from_fn(|i| a[i] + b[i])
}
fn scale(a: P, s: f64) -> P {
    a.map(|x| x * s)
}
fn corners(lo: P, hi: P) -> Vec<P> {
    (0..8)
        .map(|i| from_fn(|j| if i & (1 << j) == 0 { lo[j] } else { hi[j] }))
        .collect()
}
fn id<'a>(items: &'a Value, key: &Value) -> Result<&'a Value> {
    items
        .as_array()
        .into_iter()
        .flatten()
        .find(|v| v["id"] == *key)
        .ok_or_else(|| format!("missing spindle reference {key}"))
}
// The independent XZ lathe uses the projection of the headstock onto
// the same meridian as its inserts. The out-of-plane dimension is enclosed.
pub fn meridians(spec: &Value, back: f64, front: bool) -> Vec<[[f64; 2]; 4]> {
    sections(spec, [0., 0., back], 2, -1.)
        .into_iter()
        .map(|s| {
            let x = if front { -s.origin[0] } else { s.origin[0] };
            let z = s.origin[2];
            let a = s.size[0];
            let b = if s.round { s.size[1] } else { a };
            [
                [z, x - a],
                [z, x + a],
                [z + s.length, x + b],
                [z + s.length, x - b],
            ]
        })
        .collect()
}
pub fn enabled(spec: &Value) -> bool {
    spec.is_object() && spec["enabled"] != false
}
pub fn configured(part: &Value) -> bool {
    let m = &part["machine"];
    enabled(&m["spindle_head"])
        || enabled(&m["headstock"])
        || part["tools"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|tool| enabled(moving_head(m, tool).1))
}

// Columns are the section's width, thickness and longitudinal unit vectors,
// expressed in the station frame. Fixed targets already account for front/rear.
type Basis = [P; 3];
fn aligned(axis: usize) -> Basis {
    let units = [[1., 0., 0.], [0., 1., 0.], [0., 0., 1.]];
    from_fn(|k| units[(axis + 1 + k) % 3])
}
fn mapped(basis: Basis, v: P) -> P {
    from_fn(|i| basis[0][i] * v[0] + basis[1][i] * v[1] + basis[2][i] * v[2])
}
fn moving_head<'a>(machine: &'a Value, tool: &Value) -> (&'static str, &'a Value) {
    if matches!(machine["model"].as_str(), Some("xzc" | "xyzc")) {
        let key = match tool["role"].as_str() {
            Some("live_axial") => "live_axial_head",
            Some("live_radial") => "live_radial_head",
            _ => "spindle_head",
        };
        if enabled(&machine[key]) {
            return (key, &machine[key]);
        }
    }
    ("spindle_head", &machine["spindle_head"])
}
fn mount_basis(spec: &Value, tool_axis: usize) -> Basis {
    let axis = spec["axis"].as_str().unwrap_or("");
    let mut basis = aligned(match axis.as_bytes().last() {
        Some(b'X') => 0,
        Some(b'Y') => 1,
        Some(b'Z') => 2,
        _ => tool_axis,
    });
    if axis.starts_with('-') {
        basis[1] = scale(basis[1], -1.);
        basis[2] = scale(basis[2], -1.);
    }
    for (k, degrees) in p(&spec["rotation_deg"]).into_iter().enumerate() {
        if degrees == 0. {
            continue;
        }
        let (s, c) = degrees.to_radians().sin_cos();
        let (i, j) = ((k + 1) % 3, (k + 2) % 3);
        for v in &mut basis {
            (v[i], v[j]) = (c * v[i] - s * v[j], s * v[i] + c * v[j]);
        }
    }
    basis
}

#[derive(Clone)]
struct Section {
    origin: P,
    basis: Basis,
    length: f64,
    size: [f64; 2],
    round: bool,
}
impl Section {
    fn point(&self, v: P) -> P {
        add(self.origin, mapped(self.basis, v))
    }
    // Project the search direction into the local frame before taking support.
    fn support(&self, d: P) -> P {
        let [x, y, z] = self.basis.map(|v| dot(v, d));
        let [a, b] = self.size;
        if self.round {
            let norm = x.hypot(y);
            let far = z * self.length + (b - a) * norm > 0.;
            let k = if norm > 0. {
                (if far { b } else { a }) / norm
            } else {
                0.
            };
            self.point([x * k, y * k, if far { self.length } else { 0. }])
        } else {
            self.point([
                a * x.signum(),
                b * y.signum(),
                if z * self.length > 0. {
                    self.length
                } else {
                    0.
                },
            ])
        }
    }
    fn vertices(&self) -> Vec<P> {
        if !self.round {
            let [a, b] = self.size;
            return corners([-a, -b, 0.], [a, b, self.length])
                .into_iter()
                .map(|p| self.point(p))
                .collect();
        }
        let mut pts = Vec::new();
        for i in 0..32 {
            let (s, c) = (i as f64 * std::f64::consts::TAU / 32.).sin_cos();
            for j in 0..2 {
                let r = self.size[j] / (std::f64::consts::PI / 32.).cos();
                pts.push(self.point([r * c, r * s, j as f64 * self.length]));
            }
        }
        pts
    }
}

fn sections(spec: &Value, base: P, axis: usize, direction: f64) -> Vec<Section> {
    if !enabled(spec) {
        return Vec::new();
    }
    let basis = mount_basis(spec, axis);
    let mut z = direction * n(&spec["setback_mm"]);
    spec["sections"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|s| {
            let origin = add(
                base,
                mapped(basis, [n(&s["offset_mm"][0]), n(&s["offset_mm"][1]), z]),
            );
            let length = direction * n(&s["length_mm"]);
            z += length;
            Section {
                origin,
                basis,
                length,
                size: from_fn(|j| n(&s["size_mm"][j]) / 2.),
                round: s["shape"] == "round",
            }
        })
        .collect()
}

struct Target {
    name: String,
    points: Vec<P>,
    linear: P,
    a: bool,
    c: bool,
    margin: f64,
    arm: f64,
}
impl Target {
    fn new(name: &str, points: Vec<P>, frame: &str, machine: &Value, margin: f64) -> Self {
        let pivot = p(&machine["pivot_mm"]);
        let a = matches!(frame, "table_a" | "table_ac");
        let c = matches!(frame, "chuck_c" | "table_ac");
        let arm = points
            .iter()
            .map(|&pt| {
                let v = sub(pt, pivot);
                dot(v, v).sqrt()
            })
            .fold(0., f64::max);
        // Translation of the tool tip relative to this target.
        let linear = if machine["layout"] == "c_frame_table_xy" {
            match frame {
                "table" | "table_a" | "table_ac" | "xy_slide" => [1.; 3],
                "x_slide" => [1., 0., 1.],
                _ => [0., 0., 1.],
            }
        } else {
            match frame {
                "x_slide" => [0., 1., 1.],
                "xy_slide" => [0., 0., 1.],
                _ => [1.; 3],
            }
        };
        Self {
            name: name.into(),
            points,
            linear,
            a,
            c,
            margin,
            arm,
        }
    }
}

// A separating plane certifies clearance over the entire translated segment.
// Unresolved contacts are retained, never accepted as clear.
fn overlaps(body: &Section, points: &[P], a: P, b: P, pad: f64) -> bool {
    if points.is_empty() {
        return false;
    }
    for k in 0..3 {
        let mut axis = [0.; 3];
        axis[k] = 1.;
        let lo = body.support(scale(axis, -1.));
        let hi = body.support(axis);
        let min = lo[k] + a[k].min(b[k]) - pad;
        let max = hi[k] + a[k].max(b[k]) + pad;
        if points.iter().all(|pt| pt[k] < min) || points.iter().all(|pt| pt[k] > max) {
            return false;
        }
    }
    let mut d = sub(add(a, body.origin), points[0]);
    for _ in 0..64 {
        let dd = dot(d, d);
        if dd < 1e-18 {
            break;
        }
        let mut other = points[0];
        for &pt in &points[1..] {
            if dot(pt, d) > dot(other, d) {
                other = pt;
            }
        }
        let base = if dot(a, d) < dot(b, d) { a } else { b };
        let w = sub(add(base, body.support(scale(d, -1.))), other);
        if dot(w, d) > pad * dd.sqrt() {
            return false;
        }
        let step = sub(w, d);
        let den = dot(step, step);
        if den < 1e-18 {
            break;
        }
        let t = (-dot(d, step) / den).clamp(0., 1.);
        if t < 1e-12 {
            break;
        }
        d = add(d, scale(step, t));
    }
    true
}

/// Sweep a translating machine-axis box against a stationary convex obstacle.
pub(crate) fn box_contact(lo: P, hi: P, points: &[P], a: P, b: P, pad: f64) -> bool {
    let section = Section {
        origin: [(lo[0] + hi[0]) / 2., (lo[1] + hi[1]) / 2., lo[2]],
        basis: aligned(2),
        length: hi[2] - lo[2],
        size: [(hi[0] - lo[0]) / 2., (hi[1] - lo[1]) / 2.],
        round: false,
    };
    overlaps(&section, points, a, b, pad + 1e-7)
}

fn swept(body: &Section, target: &Target, a: Q, b: Q, pivot: P, tolerance: f64, depth: u8) -> bool {
    let rel = |q: Q| from_fn(|j| q[j] * target.linear[j]);
    let margin = target.margin + tolerance + 1e-6;
    if !target.a && !target.c {
        return overlaps(body, &target.points, rel(a), rel(b), margin);
    }
    let mid: Q = from_fn(|j| (a[j] + b[j]) / 2.);
    let da = if target.a {
        (a[3] - mid[3]).to_radians().abs()
    } else {
        0.
    };
    let dc = if target.c {
        (a[4] - mid[4]).to_radians().abs()
    } else {
        0.
    };
    let (sa, ca) = if target.a {
        mid[3].to_radians().sin_cos()
    } else {
        (0., 1.)
    };
    let (sc, cc) = if target.c {
        mid[4].to_radians().sin_cos()
    } else {
        (0., 1.)
    };
    let verts: Vec<_> = target
        .points
        .iter()
        .map(|&pt| {
            let [x, y, z] = sub(pt, pivot);
            let v = sc * x + cc * y;
            add(pivot, [cc * x - sc * y, ca * v - sa * z, sa * v + ca * z])
        })
        .collect();
    let pad = target.arm * (da + dc);
    if !overlaps(body, &verts, rel(a), rel(b), margin + pad) {
        return false;
    }
    if pad < 1e-4 || depth >= 10 || overlaps(body, &verts, rel(mid), rel(mid), margin) {
        return true;
    }
    swept(body, target, a, mid, pivot, tolerance, depth + 1)
        || swept(body, target, mid, b, pivot, tolerance, depth + 1)
}

fn local(setup: &Value, pt: P) -> P {
    let v = sub(pt, p(&setup["model_origin_mm"]));
    from_fn(|k| dot(v, p(&setup["model_axes"][k])) + n(&setup["origin_mm"][k]))
}

// Enclose a spinning fixture by annular sectors, preserving the through hole.
fn ring(
    out: &mut Vec<Target>,
    name: &str,
    m: &Value,
    axis: P,
    z0: f64,
    z1: f64,
    inner: f64,
    outer: f64,
    pad: f64,
) {
    let half = std::f64::consts::PI / 32.;
    if inner <= 1e-8 {
        let section = Section {
            origin: [axis[0], axis[1], z0],
            basis: aligned(2),
            length: z1 - z0,
            round: true,
            size: [outer; 2],
        };
        out.push(Target::new(name, section.vertices(), "fixed", m, pad));
        return;
    }
    for k in 0..32 {
        let mut pts = Vec::new();
        for j in [k, k + 1] {
            let (s, c) = (2. * half * j as f64).sin_cos();
            for r in [inner, outer / half.cos()] {
                for z in [z0, z1] {
                    pts.push([axis[0] + r * c, axis[1] + r * s, z]);
                }
            }
        }
        out.push(Target::new(name, pts, "fixed", m, pad));
    }
}
// The front tool station and its C datum are rotated a half turn in the
// viewer. Transform stationary obstacles back into that same tool frame.
fn fixed_points(mut pts: Vec<P>, m: &Value, tool: &Value) -> Vec<P> {
    if matches!(m["model"].as_str(), Some("xz" | "xzc" | "xyzc")) && tool["mount_side"] == "front" {
        let pivot = p(&m["pivot_mm"]);
        for pt in &mut pts {
            for k in 0..2 {
                pt[k] = 2. * pivot[k] - pt[k];
            }
        }
    }
    pts
}

fn assembly_axis(tool: &Value) -> usize {
    if matches!(tool["role"].as_str(), Some("turn" | "live_radial")) {
        0
    } else {
        2
    }
}

fn targets(part: &Value, op: &Value, tool: &Value, inferred: &Value) -> Result<Vec<Target>> {
    let m = &part["machine"];
    let setup = id(&part["setups"], &op["setup"])?;
    let pivot = p(&m["pivot_mm"]);
    let origin = p(&setup["origin_mm"]);
    let work = match m["model"].as_str() {
        Some("xyza") => "table_a",
        Some("xyzac") => "table_ac",
        Some("xz" | "xzc" | "xyzc") => "chuck_c",
        _ => "table",
    };
    let spinning = tool["role"] == "turn" || op["rotating_envelope"] == true;
    let mut out = Vec::new();
    let mut insert = |name: &str, pts: Vec<P>, frame: &str, pad: f64| {
        if spinning && frame == "chuck_c" {
            let lo: P = from_fn(|j| pts.iter().map(|v| v[j]).fold(f64::INFINITY, f64::min));
            let hi: P = from_fn(|j| pts.iter().map(|v| v[j]).fold(f64::NEG_INFINITY, f64::max));
            let inner = (pivot[0] - pivot[0].clamp(lo[0], hi[0]))
                .hypot(pivot[1] - pivot[1].clamp(lo[1], hi[1]));
            let outer = pts
                .iter()
                .map(|v| (v[0] - pivot[0]).hypot(v[1] - pivot[1]))
                .fold(0., f64::max);
            ring(&mut out, name, m, pivot, lo[2], hi[2], inner, outer, pad);
        } else {
            out.push(Target::new(name, pts, frame, m, pad));
        }
    };
    for body in m["bodies"].as_array().into_iter().flatten() {
        let f = body["frame"].as_str().unwrap_or("fixed");
        if f == "spindle" {
            continue;
        }
        let pts = body["convex_vertices_mm"]
            .as_array()
            .filter(|a| !a.is_empty())
            .map(|a| a.iter().map(p).collect())
            .unwrap_or_else(|| corners(p(&body["min_mm"]), p(&body["max_mm"])));
        let pts = if f == "fixed" {
            fixed_points(pts, m, tool)
        } else {
            pts
        };
        insert(body["id"].as_str().unwrap_or("body"), pts, f, 0.);
    }
    for obj in part["scene_objects"].as_array().into_iter().flatten() {
        if obj["role"] != "fixture" {
            continue;
        }
        let pts = corners(p(&obj["min_mm"]), p(&obj["max_mm"]))
            .into_iter()
            .map(|pt| {
                let rotated = if obj["rotation"].is_array() {
                    from_fn(|i| dot(pt, p(&obj["rotation"][i])))
                } else {
                    pt
                };
                local(setup, add(rotated, p(&obj["offset_mm"])))
            })
            .collect();
        let pad = n(&obj["tolerance_mm"])
            + part["fixture_avoidance"]["clearance_mm"]
                .as_f64()
                .unwrap_or(2.);
        insert(obj["id"].as_str().unwrap_or("fixture"), pts, work, pad);
    }
    let stock = if part["inspection_stock"]["min_mm"].is_array() {
        &part["inspection_stock"]
    } else {
        inferred
    };
    let vox = &part["milling_stock"];
    let blank = &m["turn_blank"];
    if work == "chuck_c" && blank.is_object() {
        ring(
            &mut out,
            "stock",
            m,
            origin,
            origin[2] - n(&blank["length_mm"]),
            origin[2],
            n(&blank["bore_mm"]),
            n(&blank["radius_mm"]),
            0.,
        );
    } else if vox.is_object() || stock["min_mm"].is_array() {
        let (lo, hi, reference) = if vox.is_object() {
            (p(&vox["bounds_mm"][0]), p(&vox["bounds_mm"][1]), vox)
        } else {
            (
                p(&stock["min_mm"]),
                p(&stock["max_mm"]),
                id(&part["setups"], &part["operations"][0]["setup"]).unwrap_or(setup),
            )
        };
        let transform = frame(reference, setup);
        let pts = corners(lo, hi)
            .into_iter()
            .map(|x| add(origin, convert(&transform, x, false)))
            .collect();
        out.push(Target::new("stock", pts, work, m, 0.));
    } else {
        // Keep separate triangles rather than closing pockets with a convex hull.
        let cad = &part["cad"];
        #[cfg(not(target_arch = "wasm32"))]
        if cad["mesh"].is_object() {
            let surface = crate::meshcam::workpiece(cad, setup)?;
            if surface.tris.len() > 500_000 {
                return Err("spindle mesh exceeds budget; configure stock bounds".into());
            }
            for i in 0..surface.tris.len() {
                let pts = surface.tri(i).map(|pt| add(pt, origin)).to_vec();
                out.push(Target::new("workpiece", pts, work, m, 0.));
            }
            return Ok(out);
        }
        for face in cad["faces"].as_array().into_iter().flatten() {
            for tri in face["triangles_mm"].as_array().into_iter().flatten() {
                let pts = (0..3).map(|k| local(setup, p(&tri[k]))).collect();
                out.push(Target::new("workpiece", pts, work, m, 0.));
            }
        }
        if !cad.is_object() {
            let params = &op["job"]["parameters"];
            for tri in params
                .get("surface_mesh")
                .or(params.get("mesh"))
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                let pts = (0..3)
                    .map(|k| add(origin, sub(p(&tri[k]), p(&params["mesh_origin"]))))
                    .collect();
                out.push(Target::new("workpiece", pts, work, m, 0.));
            }
        }
    }
    Ok(out)
}

pub fn audit(part: &Value, reports: &Value, trace: &Value, report: &mut Value) -> Result<()> {
    if !configured(part) {
        return Ok(());
    }
    let m = &part["machine"];
    let pivot = p(&m["pivot_mm"]);
    // Use the same inferred path bounds as the height-field player when
    // the project has neither an explicit blank nor a design mesh.
    let mut inferred = Value::Null;
    if m["model"] == "xyz"
        && enabled(&m["spindle_head"])
        && !part["cad"].is_object()
        && !part["milling_stock"].is_object()
        && !part["inspection_stock"]["min_mm"].is_array()
        && reports.as_array().is_some_and(|ops| {
            ops.iter().all(|op| {
                let p = &op["job"]["parameters"];
                op["job"]["method"] != "nc_program"
                    && p["mesh"].is_null()
                    && p["surface_mesh"].is_null()
            })
        })
    {
        if let Ok(data) = crate::methods::workflow(
            "stock_geometry",
            &[part.clone(), reports.clone(), trace.clone()],
        ) {
            inferred = json!({"min_mm":data["bounds_mm"][0],"max_mm":data["bounds_mm"][1]});
        }
    }
    let mut prev: Q = from_fn(|k| n(&m["park"][k]));
    let mut clearance = 0.;
    let mut operation = None;
    let mut obstacles = Vec::new();
    let mut moving = Vec::new();
    let mut stationary = Vec::new();
    let mut work_checks = Vec::new();
    let mut budget = 0usize;
    let mut issues = Vec::new();
    let mut total = 0;
    for (sample, row) in trace
        .as_array()
        .ok_or("missing spindle motion")?
        .iter()
        .enumerate()
    {
        let q: Q = from_fn(|k| n(&row["q"][k]));
        if operation != Some((&row["op"], &row["tool"])) {
            operation = Some((&row["op"], &row["tool"]));
            let op = id(reports, &row["op"])?;
            let mut mounted;
            let mut tool = id(&part["tools"], &row["tool"])?;
            if let Some(front) = row["front"].as_bool() {
                mounted = tool.clone();
                mounted["mount_side"] = json!(if front { "front" } else { "rear" });
                tool = &mounted;
            }
            let axis = assembly_axis(tool);
            let (head_key, spec) = moving_head(m, tool);
            let mut base = p(&spec["position_mm"]);
            let stick = n(&tool["stickout_mm"]);
            if spec["reference"] != "tip" {
                base[axis] += stick + n(&tool["holder_length_mm"]);
            }
            let head = sections(spec, base, axis, 1.);
            clearance = n(&spec["clearance_mm"]);
            moving.clear();
            obstacles.clear();
            if !head.is_empty() {
                obstacles = targets(part, op, tool, &inferred)?;
                moving.extend(
                    head.into_iter()
                        .enumerate()
                        .map(|(i, body)| (head_key, i, body)),
                );
            }
            work_checks.push(json!({"op":row["op"],"head":if enabled(spec){Some(head_key)}else{None},"target":obstacles.iter().find(|t|matches!(t.name.as_str(),"stock"|"workpiece")).map(|t|&t.name)}));
            stationary.clear();
            if enabled(&m["headstock"]) {
                let setup = id(&part["setups"], &reports[0]["setup"])?;
                let mut at = p(&setup["origin_mm"]);
                at[2] -= m["turn_blank"]["length_mm"]
                    .as_f64()
                    .ok_or("headstock requires a turning blank")?;
                for s in sections(&m["headstock"], at, 2, -1.) {
                    stationary.push(Target::new(
                        "headstock",
                        fixed_points(s.vertices(), m, tool),
                        "fixed",
                        m,
                        n(&m["headstock"]["clearance_mm"]),
                    ));
                }
                moving.push((
                    "tool",
                    0,
                    Section {
                        origin: [0.; 3],
                        basis: aligned(axis),
                        length: stick,
                        size: [n(&tool["diameter_mm"]) / 2.; 2],
                        round: true,
                    },
                ));
                for (i, [lo, hi, r]) in crate::fixture::holder_bands(tool)?.into_iter().enumerate()
                {
                    let mut origin = [0.; 3];
                    origin[axis] = lo;
                    moving.push((
                        "holder",
                        i,
                        Section {
                            origin,
                            basis: aligned(axis),
                            length: hi - lo,
                            size: [r; 2],
                            round: true,
                        },
                    ));
                }
            }
        }
        let pad = n(&row["arc_tolerance_mm"]).max(n(&row["rtcp_tolerance_mm"]));
        for (name, index, body) in &moving {
            let is_head = *name != "holder" && *name != "tool";
            let extra = if is_head { &obstacles[..] } else { &[] };
            let mut last_hit = None;
            for target in stationary.iter().chain(extra) {
                if last_hit == Some(&target.name) {
                    continue;
                }
                budget += 1;
                if budget > 60_000_000 {
                    return Err("spindle sweep exceeds budget; configure stock bounds".into());
                }
                // Require the larger margin when both configured heads meet.
                let clearance = if is_head { clearance } else { 0. };
                let extra_pad = if target.name == "headstock" {
                    (clearance - target.margin).max(0.)
                } else {
                    clearance
                };
                if swept(body, target, prev, q, pivot, pad + extra_pad, 0) {
                    last_hit = Some(&target.name);
                    total += 1;
                    if issues.len() < 1000 {
                        issues.push(json!({"op":row["op"],"sample":sample,"source":row["source"],"pair":[name,target.name],"section":index+1,"state":"envelope_contact"}));
                    }
                }
            }
        }
        prev = q;
    }
    report["coverage"]["spindle"] = json!({"operations":work_checks,"inferred":inferred.is_object(),"contacts":total,"truncated":total>issues.len()});
    report["issues"]
        .as_array_mut()
        .ok_or("missing enclosure issues")?
        .extend(issues);
    Ok(())
}

// Both slides translate in a common machine frame. Sweep in their relative
// frame so crossing assemblies are detected even between sampled positions.
fn assembly(m: &Value, tool: &Value) -> Result<Vec<(&'static str, Section, f64)>> {
    let k = assembly_axis(tool);
    let stick = n(&tool["stickout_mm"]);
    let cylinder = |lo: f64, hi: f64, r: f64| {
        let mut origin = [0.; 3];
        origin[k] = lo;
        Section {
            origin,
            basis: aligned(k),
            length: hi - lo,
            size: [r; 2],
            round: true,
        }
    };
    let mut parts = vec![(
        "tool",
        cylinder(0., stick, n(&tool["diameter_mm"]) / 2.),
        0.,
    )];
    for [lo, hi, r] in crate::fixture::holder_bands(tool)? {
        parts.push(("holder", cylinder(lo, hi, r), 0.));
    }
    let (key, spec) = moving_head(m, tool);
    let mut base = p(&spec["position_mm"]);
    if spec["reference"] != "tip" {
        base[k] += stick + n(&tool["holder_length_mm"]);
    }
    for s in sections(spec, base, k, 1.) {
        parts.push((key, s, n(&spec["clearance_mm"])));
    }
    for body in m["bodies"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|v| v["frame"] == "spindle")
    {
        let lo = p(&body["min_mm"]);
        let hi = p(&body["max_mm"]);
        parts.push((
            "slide",
            Section {
                origin: [(lo[0] + hi[0]) / 2., (lo[1] + hi[1]) / 2., lo[2]],
                basis: aligned(2),
                length: hi[2] - lo[2],
                size: [(hi[0] - lo[0]) / 2., (hi[1] - lo[1]) / 2.],
                round: false,
            },
            0.,
        ));
    }
    Ok(parts)
}
pub(crate) fn opposed_contacts(
    part: &Value,
    trace: &[Value],
    start: usize,
    gap: f64,
    issues: &mut Vec<Value>,
) -> Result<()> {
    let m = &part["machine"];
    let pivot = p(&m["pivot_mm"]);
    let a = assembly(m, id(&part["tools"], &trace[0]["tool"])?)?;
    let b = assembly(m, id(&part["tools"], &trace[0]["peer"]["tool"])?)?;
    let opposing: Vec<_> = b
        .iter()
        .map(|(key, s, margin)| {
            (
                *key,
                s.vertices()
                    .into_iter()
                    .map(|[x, y, z]| [-x, -y, z])
                    .collect::<Vec<_>>(),
                *margin,
            )
        })
        .collect();
    if trace.len().saturating_mul(a.len()).saturating_mul(b.len()) > 8_000_000 {
        return Err("dual assembly sweep limit exceeded".into());
    }
    let relative = |row: &Value| {
        let [x, y, z] = p(&row["peer"]["q"]);
        sub(p(&row["q"]), [2. * pivot[0] - x, 2. * pivot[1] - y, z])
    };
    let mut prev = relative(&trace[0]);
    for (i, row) in trace.iter().enumerate() {
        let now = relative(row);
        'pair: for (ka, body, ma) in &a {
            for (kb, points, mb) in &opposing {
                if overlaps(body, points, prev, now, gap.max(*ma).max(*mb) + 1e-6) {
                    if issues.len() >= 2000 {
                        return Err("too many dual-channel contacts".into());
                    }
                    issues.push(json!({"sample":start+i,"op":row["op"],"peer_op":row["peer"]["op"],
                        "source":row["source"],"state":"channel_contact","pair":[format!("CH1/{ka}"),format!("CH2/{kb}")]}));
                    break 'pair;
                }
            }
        }
        prev = now;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn finite_sections_detect_between_samples_and_clear_box_corners() {
        let cone = Section {
            origin: [0.; 3],
            basis: aligned(2),
            length: 10.,
            size: [1., 5.],
            round: true,
        };
        let z = [0.; 3];
        assert!(!overlaps(&cone, &[[4.8, 4.8, 9.8]], z, z, 0.));
        assert!(!overlaps(&cone, &[[3., 0., 1.]], z, z, 0.));
        assert!(overlaps(&cone, &[[3., 0., 9.]], z, z, 0.));
        assert!(overlaps(
            &cone,
            &[[0., 0., 1.]],
            [-8., 0., 0.],
            [8., 0., 0.],
            0.
        ));
        assert!(!overlaps(&cone, &[[0., 0., 12.]], z, z, 0.));
    }
    #[test]
    fn a_rotary_sweep_checks_the_mid_angle() {
        let m = json!({"pivot_mm":[0,0,0]});
        let target = Target::new("stop", vec![[10., 0., 0.]], "table_ac", &m, 0.);
        let head = Section {
            origin: [0., 10., -1.],
            basis: aligned(2),
            length: 2.,
            size: [1., 1.],
            round: false,
        };
        assert!(swept(
            &head,
            &target,
            [0.; 5],
            [0., 0., 0., 0., 180.],
            [0.; 3],
            0.,
            0
        ));
    }
}
