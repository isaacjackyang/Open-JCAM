//! Native ball finishing contacts sampled on an exact CAD face in the linked Open CASCADE: a port
//! of `axiscam.step_import.sample_native`, `axiscam/step_reader.py`'s `sample_face` and its
//! helpers, and `axiscam/ac_kinematics.py`'s virtual-table travel.

use crate::brep::{Classifier, DistanceTo, Kind, Shape, V};
use axiscam::methods::{progress_span, report_progress};
use serde_json::{json, Map, Value};
use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::f64::consts::PI;

// ---------------------------------------------------------------------------------------------
// Errors: a blocked tool clearance is recoverable inside the searches, everything else is final.

#[derive(Debug)]
enum Fail {
    Blocked(String),
    Value(String),
}
type R<T> = Result<T, Fail>;

impl From<String> for Fail {
    fn from(message: String) -> Fail {
        Fail::Value(message)
    }
}

fn value<T>(message: &str) -> R<T> {
    Err(Fail::Value(message.into()))
}

fn blocked<T>(message: &str) -> R<T> {
    Err(Fail::Blocked(message.into()))
}

// ---------------------------------------------------------------------------------------------
// Vectors, as FreeCAD's.

fn add(a: V, b: V) -> V {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}
fn sub(a: V, b: V) -> V {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
fn mul(a: V, s: f64) -> V {
    [a[0] * s, a[1] * s, a[2] * s]
}
fn dot(a: V, b: V) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
fn cross(a: V, b: V) -> V {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}
fn norm(a: V) -> f64 {
    dot(a, a).sqrt()
}
fn dist(a: V, b: V) -> f64 {
    norm(sub(a, b))
}
/// FreeCAD's Vector equality.
fn same(a: V, b: V) -> bool {
    (0..3).all(|i| (a[i] - b[i]).abs() <= f64::EPSILON)
}
fn tool_axis_angle(a: V, b: V) -> f64 {
    norm(cross(a, b)).atan2(dot(a, b))
}
fn json_v(a: V) -> Value {
    json!(a)
}
fn read_v(v: &Value) -> V {
    let a = v.as_array().map(Vec::as_slice).unwrap_or(&[]);
    let at = |i: usize| a.get(i).and_then(Value::as_f64).unwrap_or(0.0);
    [at(0), at(1), at(2)]
}
fn read_m(v: &Value) -> [V; 3] {
    let a = v.as_array().map(Vec::as_slice).unwrap_or(&[]);
    [0, 1, 2].map(|i| a.get(i).map(read_v).unwrap_or([0.0; 3]))
}

// ---------------------------------------------------------------------------------------------
// Options, validated as sample_native does.

#[derive(Clone, Copy)]
struct ToolAssembly {
    stickout: f64,
    holder_diameter: f64,
    holder_length: f64,
}

struct Options {
    face: String,
    axes: [V; 3],
    origin: V,
    rotation: [V; 3],
    offset: V,
    nc_margin: f64,
    dia: f64,
    step: f64,
    allow: f64,
    chord: f64,
    safe: f64,
    axis_search: bool,
    travel: Option<Value>,
    fixtures: Option<Vec<[V; 2]>>,
    link_search: bool,
    link_side: f64,
    link_turns: usize,
    link_axis_search: bool,
    rest_axial: bool,
    tool: Option<ToolAssembly>,
    tool_json: Option<Value>,
}

fn number(v: Option<&Value>, lo: f64, hi: f64) -> bool {
    v.and_then(|v| v.as_f64().filter(|_| v.is_number())).is_some_and(|x| lo <= x && x <= hi)
}

fn vector(v: Option<&Value>, lo: f64, hi: f64) -> bool {
    v.and_then(Value::as_array).is_some_and(|a| a.len() == 3 && a.iter().all(|x| number(Some(x), lo, hi)))
}

fn validate_frame(axes: Option<&Value>, origin: Option<&Value>) -> Result<(), String> {
    let bad = || "native face requires a right-handed orthonormal frame and XYZ origin".to_string();
    let rows = axes.and_then(Value::as_array).filter(|r| r.len() == 3).ok_or_else(bad)?;
    if !vector(origin, -100000.0, 100000.0) || !rows.iter().all(|r| vector(Some(r), -1.000000001, 1.000000001)) {
        return Err(bad());
    }
    let m = read_m(axes.unwrap());
    for i in 0..3 {
        for j in 0..3 {
            if (dot(m[i], m[j]) - (i == j) as u8 as f64).abs() > 1e-9 {
                return Err(bad());
            }
        }
    }
    let det: f64 = [(0, 1, 2), (1, 2, 0), (2, 0, 1)]
        .iter()
        .map(|&(i, j, k)| m[0][i] * (m[1][j] * m[2][k] - m[1][k] * m[2][j]))
        .sum();
    if det < 0.0 {
        return Err(bad());
    }
    Ok(())
}

fn valid_face(face: &str) -> bool {
    face.strip_prefix("Face").is_some_and(|d| {
        (1..=5).contains(&d.len()) && d.bytes().all(|c| c.is_ascii_digit()) && !d.starts_with('0')
    })
}

fn parse_options(request: &Value) -> Result<(Options, Map<String, Value>), String> {
    let get = |key: &str| request.get(key);
    let face = get("face").and_then(Value::as_str).filter(|f| valid_face(f));
    let face = face.ok_or("choose a Face ID from the native import")?.to_owned();
    let identity = json!([[1, 0, 0], [0, 1, 0], [0, 0, 1]]);
    let axes = get("model_axes").cloned().unwrap_or(identity.clone());
    let origin = get("model_origin_mm").cloned().unwrap_or(json!([0, 0, 0]));
    let placement = get("exchange_placement").cloned().unwrap_or(json!({"rotation":identity,"offset_mm":[0,0,0]}));
    validate_frame(Some(&axes), Some(&origin))?;
    let keys = placement.as_object().map(|p| p.keys().map(String::as_str).collect::<HashSet<_>>());
    if keys != Some(HashSet::from(["rotation", "offset_mm"])) {
        return Err("invalid native CAD placement".into());
    }
    validate_frame(placement.get("rotation"), placement.get("offset_mm"))?;
    // Settings echoed in the source keep their JSON spelling.
    let mut settings = Map::new();
    let mut read = |key: &str, default: Value, lo: f64, hi: f64| -> Result<f64, String> {
        let v = get(key).cloned().unwrap_or(default);
        if !number(Some(&v), lo, hi) {
            return Err(format!("invalid native face {key} in mm"));
        }
        let x = v.as_f64().unwrap();
        settings.insert(key.into(), v);
        Ok(x)
    };
    let dia = read("dia", json!(4), 0.01, 10000.0)?;
    let step = read("step", json!(0.5), 0.01, 10000.0)?;
    let allow = read("allow", json!(0), 0.0, 10000.0)?;
    let chord = read("chord", json!(0.01), 0.0001, 1.0)?;
    let safe = read("safe", json!(4), 0.1, 10000.0)?;
    if step > dia {
        return Err("native face stepover exceeds tool diameter".into());
    }
    let flag = |key: &str, message: &str| -> Result<bool, String> {
        match get(key) {
            None => Ok(false),
            Some(Value::Bool(b)) => Ok(*b),
            Some(_) => Err(message.into()),
        }
    };
    let axis_search = flag("axis_search", "native axis search must be a boolean")?;
    let travel = get("machine_travel").filter(|t| !t.is_null()).cloned();
    if let Some(travel) = &travel {
        if !axis_search {
            return Err("native machine travel requires enabled axis search".into());
        }
        let bad = || "invalid native machine travel".to_string();
        let keys = travel.as_object().map(|t| t.keys().map(String::as_str).collect::<HashSet<_>>());
        if keys != Some(HashSet::from(["limits", "origin_mm", "pivot_mm", "park"]))
            || !vector(travel.get("origin_mm"), -100000.0, 100000.0)
            || !vector(travel.get("pivot_mm"), -100000.0, 100000.0)
            || travel["park"].as_array().map(Vec::len) != Some(5)
            || travel["limits"].as_array().map(Vec::len) != Some(5)
        {
            return Err(bad());
        }
        let origin = read_v(&travel["origin_mm"]);
        let shifts = [origin[0], origin[1], origin[2], 0.0, 0.0];
        for i in 0..5 {
            let limit = travel["limits"][i].as_array().filter(|l| l.len() == 2).ok_or_else(bad)?;
            if !limit.iter().all(|v| number(Some(v), -100000.0, 100000.0) && (v.as_f64().unwrap() - shifts[i]).abs() <= 10000.0) {
                return Err(bad());
            }
            let (lo, hi) = (limit[0].as_f64().unwrap(), limit[1].as_f64().unwrap());
            if !number(Some(&travel["park"][i]), lo, hi) || (i >= 3 && hi - lo > 1440.0) {
                return Err(bad());
            }
        }
        let pivot = read_v(&travel["pivot_mm"]);
        if (0..3).any(|i| (pivot[i] - origin[i]).abs() > 10000.0) {
            return Err(bad());
        }
    }
    let mut fixtures = None;
    if let Some(boxes) = get("fixture_bounds_mm") {
        if !axis_search || travel.is_none() {
            return Err("native fixture axis search requires alternate axes and machine travel".into());
        }
        let bad = || "invalid native fixture bounds".to_string();
        let list = boxes.as_array().filter(|b| b.len() <= 64).ok_or_else(bad)?;
        let mut out = Vec::new();
        for b in list {
            let pair = b.as_array().filter(|p| p.len() == 2).ok_or_else(bad)?;
            if !pair.iter().all(|p| vector(Some(p), -1000000.0, 1000000.0)) {
                return Err(bad());
            }
            let (lo, hi) = (read_v(&pair[0]), read_v(&pair[1]));
            if !(0..3).all(|i| lo[i] < hi[i]) {
                return Err(bad());
            }
            out.push([lo, hi]);
        }
        fixtures = Some(out);
    }
    let link_bad = || "invalid native side exit search settings".to_string();
    let link_search = match get("link_search") {
        None => false,
        Some(Value::Bool(b)) => *b,
        _ => return Err(link_bad()),
    };
    let link_axis_search = match get("link_axis_search") {
        None => false,
        Some(Value::Bool(b)) => *b,
        _ => return Err(link_bad()),
    };
    let side = get("link_side_mm").cloned().unwrap_or(json!(20));
    let turns = get("link_max_turns").cloned().unwrap_or(json!(1));
    if !number(Some(&side), 0.1, 500.0) || !number(Some(&turns), 1.0, 6.0) || turns.as_f64().unwrap().fract() != 0.0 {
        return Err(link_bad());
    }
    if link_search && (!axis_search || travel.is_none()) {
        return Err("native side exit search requires alternate axes and machine travel".into());
    }
    if link_axis_search && !link_search {
        return Err("native link axis search requires enabled side exit search".into());
    }
    let rest_axial = flag("rest_axial", "native rest axial clearance must be a boolean")?;
    let assembly = get("tool_assembly").filter(|a| !a.is_null());
    if axis_search && assembly.is_none() {
        return Err("native axis search requires the selected tool assembly".into());
    }
    if rest_axial && assembly.is_none() {
        return Err("native rest clearance requires the selected tool assembly".into());
    }
    let (mut tool, mut tool_json) = (None, None);
    if let Some(assembly) = assembly {
        let keys = ["stickout_mm", "holder_diameter_mm", "holder_length_mm"];
        if !assembly.is_object() || !keys.iter().all(|k| number(assembly.get(*k), 0.01, 10000.0)) {
            return Err("invalid native face tool assembly".into());
        }
        let mut kept = Map::new();
        for k in keys {
            kept.insert(k.into(), assembly[k].clone());
        }
        tool = Some(ToolAssembly {
            stickout: assembly["stickout_mm"].as_f64().unwrap(),
            holder_diameter: assembly["holder_diameter_mm"].as_f64().unwrap(),
            holder_length: assembly["holder_length_mm"].as_f64().unwrap(),
        });
        tool_json = Some(Value::Object(kept));
    }
    settings.insert("link_side_mm".into(), side.clone());
    settings.insert("model_axes".into(), axes.clone());
    settings.insert("model_origin_mm".into(), origin.clone());
    settings.insert("exchange_placement".into(), placement.clone());
    let options = Options {
        face,
        axes: read_m(&axes),
        origin: read_v(&origin),
        rotation: read_m(&placement["rotation"]),
        offset: read_v(&placement["offset_mm"]),
        nc_margin: 0.00045,
        dia,
        step,
        allow,
        chord,
        safe,
        axis_search,
        travel,
        fixtures,
        link_search,
        link_side: side.as_f64().unwrap(),
        link_turns: turns.as_f64().unwrap() as usize,
        link_axis_search,
        rest_axial,
        tool,
        tool_json,
    };
    Ok((options, settings))
}

// ---------------------------------------------------------------------------------------------
// Virtual-table travel (ac_kinematics.py).

type Pair = (f64, f64);
/// Insertion-ordered rotary branches and the seed each one started from.
type States = Vec<(Pair, Pair)>;

fn equivalents(angle: f64, bounds: [f64; 2]) -> impl Iterator<Item = f64> {
    let lo = ((bounds[0] - angle - 1e-8) / 360.0).ceil() as i64;
    let hi = ((bounds[1] - angle + 1e-8) / 360.0).floor() as i64;
    (lo..=hi).map(move |k| angle + 360.0 * k as f64)
}

fn forward_vector(a: f64, c: f64) -> V {
    let (sa, ca) = a.sin_cos();
    [sa * c.sin(), sa * c.cos(), ca]
}

fn interpolate_pose(start: (V, V), end: (V, V), angle: f64, t: f64, center_offset: f64) -> (V, V) {
    let (p, d0) = start;
    let (q, axis) = end;
    let mut tip = add(p, mul(sub(q, p), t));
    let direction = if angle < 1e-7 {
        let blended = add(d0, mul(sub(axis, d0), t));
        mul(blended, 1.0 / norm(blended))
    } else {
        let left = ((1.0 - t) * angle).sin() / angle.sin();
        let right = (t * angle).sin() / angle.sin();
        add(mul(d0, left), mul(axis, right))
    };
    if center_offset != 0.0 {
        tip = add(tip, mul(sub(add(d0, mul(sub(axis, d0), t)), direction), center_offset));
    }
    (tip, direction)
}

fn inverse_joints(tip: V, direction: V, previous_c: f64, pivot: V, limits: &[[f64; 2]; 5]) -> Vec<[f64; 5]> {
    let [x, y, z] = direction;
    let a = x.hypot(y).atan2(z).to_degrees();
    let c = if x.hypot(y) < 1e-10 { previous_c } else { x.atan2(y).to_degrees() };
    let [px, py, pz] = sub(tip, pivot);
    let mut out = Vec::new();
    for (tilt, spin) in [(a, c), (-a, c + 180.0)] {
        for ad in equivalents(tilt, limits[3]) {
            for cd in equivalents(spin, limits[4]) {
                let (ar, cr) = (ad.to_radians(), cd.to_radians());
                if dist(direction, forward_vector(ar, cr)) > 1e-7 {
                    continue;
                }
                let rx = px * cr.cos() - py * cr.sin();
                let ry = px * cr.sin() + py * cr.cos();
                let values = [
                    pivot[0] + rx,
                    pivot[1] + ry * ar.cos() - pz * ar.sin(),
                    pivot[2] + ry * ar.sin() + pz * ar.cos(),
                    ad,
                    cd,
                ];
                if limits.iter().zip(&values).all(|(l, v)| l[0] - 1e-8 <= *v && *v <= l[1] + 1e-8) {
                    out.push(values);
                }
            }
        }
    }
    out
}

fn insert(states: &mut States, pair: Pair, seed: Pair) {
    match states.iter_mut().find(|(p, _)| *p == pair) {
        Some(entry) => entry.1 = seed,
        None => states.push((pair, seed)),
    }
}

struct Travel {
    pivot: V,
    limits: [[f64; 2]; 5],
    park_z: f64,
    park_ac: Pair,
    radius: f64,
}

impl Travel {
    fn new(machine: &Value, radius: f64) -> Travel {
        let origin = read_v(&machine["origin_mm"]);
        let shifts = [origin[0], origin[1], origin[2], 0.0, 0.0];
        let limits = [0, 1, 2, 3, 4].map(|i| {
            let l = &machine["limits"][i];
            [l[0].as_f64().unwrap() - shifts[i], l[1].as_f64().unwrap() - shifts[i]]
        });
        let park = |i: usize| machine["park"][i].as_f64().unwrap();
        Travel {
            pivot: sub(read_v(&machine["pivot_mm"]), origin),
            limits,
            park_z: park(2) - origin[2],
            park_ac: (park(3), park(4)),
            radius,
        }
    }

    fn tip_pose(&self, pose: (V, V)) -> (V, V) {
        (sub(pose.0, mul(pose.1, self.radius)), pose.1)
    }

    fn start(&self, pose: (V, V), departure: Option<V>) -> States {
        let (tip, axis) = self.tip_pose(pose);
        let mut spins = vec![self.park_ac.1];
        if let Some(departure) = departure {
            if axis[0].hypot(axis[1]) < 1e-10 {
                spins.extend(self.rotary_branches(departure).iter().map(|q| q[4]));
            }
        }
        spins.sort_by(|a, b| a.partial_cmp(b).unwrap_or(Ordering::Equal));
        spins.dedup();
        let mut states = States::new();
        for spin in spins {
            for q in inverse_joints(tip, axis, spin, self.pivot, &self.limits) {
                if q[2] <= self.park_z {
                    insert(&mut states, (q[3], q[4]), (q[3], q[4]));
                }
            }
        }
        states
    }

    fn rotary_branches(&self, axis: V) -> Vec<[f64; 5]> {
        let inf = [f64::NEG_INFINITY, f64::INFINITY];
        let limits = [inf, inf, inf, self.limits[3], self.limits[4]];
        inverse_joints(self.pivot, axis, self.park_ac.1, self.pivot, &limits)
    }

    fn supports_axis(&self, axis: V) -> bool {
        !self.rotary_branches(axis).is_empty()
    }

    fn advance(&self, start: (V, V), stop: (V, V), mut states: States) -> States {
        let (a, b) = (self.tip_pose(start), self.tip_pose(stop));
        let angle = dot(a.1, b.1).clamp(-1.0, 1.0).acos();
        let count = 1f64.max((dist(a.0, b.0) / 2.0 - 1e-10).ceil()).max((angle.to_degrees() / 2.0 - 1e-10).ceil());
        if count > 20000.0 {
            return States::new();
        }
        let count = count as usize;
        for i in 1..=count {
            let (tip, axis) = if i < count { interpolate_pose(a, b, angle, i as f64 / count as f64, self.radius) } else { b };
            let mut following = States::new();
            let mut by_spin: Vec<(f64, Vec<Pair>)> = Vec::new();
            let at_pole = axis[0].hypot(axis[1]) < 1e-10;
            for &(previous, seed) in &states {
                let spin = if at_pole { previous.1 } else { 0.0 };
                if !by_spin.iter().any(|(s, _)| *s == spin) {
                    let pairs = inverse_joints(tip, axis, spin, self.pivot, &self.limits).iter().map(|q| (q[3], q[4])).collect();
                    by_spin.push((spin, pairs));
                }
                let pairs = &by_spin.iter().find(|(s, _)| *s == spin).unwrap().1;
                for &pair in pairs {
                    if (pair.0 - previous.0).abs() <= 45.0 + 1e-8 && (pair.1 - previous.1).abs() <= 45.0 + 1e-8 {
                        let kept = following.iter().find(|(p, _)| *p == pair).map(|e| e.1).unwrap_or(seed);
                        let best = if self.seed_cost(kept) < self.seed_cost(seed) { kept } else { seed };
                        insert(&mut following, pair, best);
                    }
                }
            }
            if following.is_empty() {
                return following;
            }
            states = following;
        }
        states
    }

    fn finish(&self, pose: (V, V), states: &States) -> States {
        let (tip, axis) = self.tip_pose(pose);
        states
            .iter()
            .copied()
            .filter(|&(pair, _)| {
                inverse_joints(tip, axis, pair.1, self.pivot, &self.limits)
                    .iter()
                    .any(|q| q[2] <= self.park_z && (q[3] - pair.0).hypot(q[4] - pair.1) < 1e-8)
            })
            .collect()
    }

    fn seed_cost(&self, pair: Pair) -> SeedCost {
        SeedCost((pair.0 - self.park_ac.0).hypot(pair.1 - self.park_ac.1), -pair.0, -pair.1)
    }
}

#[derive(PartialEq, PartialOrd)]
struct SeedCost(f64, f64, f64);

// ---------------------------------------------------------------------------------------------
// The sampled face.

type Pose = (V, V);

#[derive(Clone)]
struct Contact {
    point: V,
    normal: V,
    axis: Option<V>,
}

impl Contact {
    fn json(&self) -> Value {
        match self.axis {
            Some(axis) => json!([self.point, self.normal, axis]),
            None => json!([self.point, self.normal]),
        }
    }
}

struct Frame<'a> {
    o: &'a Options,
}

impl Frame<'_> {
    fn apply(&self, q: V, point: bool) -> V {
        let mut xyz = self.o.rotation.map(|row| dot(row, q));
        if point {
            xyz = [0, 1, 2].map(|i| xyz[i] + self.o.offset[i] - self.o.origin[i]);
        }
        self.o.axes.map(|row| dot(row, xyz))
    }

    /// The shape moved into the setup frame (in_setup).
    fn in_setup(&self, shape: &Shape) -> R<Shape> {
        let columns = [0, 1, 2].map(|j| self.apply([0, 1, 2].map(|i| (i == j) as u8 as f64), false));
        let delta = self.apply([0.0; 3], true);
        let mut m = [0.0; 12];
        for i in 0..3 {
            for j in 0..3 {
                m[4 * i + j] = columns[j][i];
            }
            m[4 * i + 3] = delta[i];
        }
        Ok(shape.transformed(&m)?)
    }
}

fn rectangular_uv(face: &Shape) -> R<[f64; 4]> {
    let [u0, u1, v0, v1] = face.uv_bounds()?;
    if face.count(Kind::Wire) != 1 || face.count(Kind::Edge) != 4 || !(u0 < u1 && v0 < v1) {
        return value("native face requires a four-sided UV trim without holes or seams");
    }
    let corners = [(u0, v0), (u0, v1), (u1, v0), (u1, v1)];
    let mut sides = HashSet::new();
    for edge in face.edges()? {
        let (line, ends) = face.pcurve(&edge)?;
        if !line {
            return value("native face trim must follow iso-parametric lines");
        }
        let mut indices = Vec::new();
        for (x, y) in [(ends[0], ends[1]), (ends[2], ends[3])] {
            let matches: Vec<usize> =
                (0..4).filter(|&i| (x - corners[i].0).hypot(y - corners[i].1) <= 1e-7).collect();
            if matches.len() != 1 {
                return value("native face trim does not match its UV corners");
            }
            indices.push(matches[0]);
        }
        indices.sort();
        sides.insert((indices[0], indices[1]));
    }
    if sides != HashSet::from([(0, 1), (0, 2), (1, 3), (2, 3)]) {
        return value("native face trim does not form a UV rectangle");
    }
    Ok([u0, u1, v0, v1])
}

/// (spherical, center, axis, radius) of a radial face surface.
fn radial_surface(face: &Shape, u: f64, v0: f64, v1: f64) -> R<(bool, V, V, f64)> {
    match face.surface_type().as_str() {
        "Part::GeomSphere" => {
            if v0.abs().max(v1.abs()) >= PI / 2.0 - 1e-7 {
                return value("native spherical face touches a pole");
            }
            let (c, a, r, _) = face.surface_frame()?;
            return Ok((true, c, a, r));
        }
        "Part::GeomCylinder" => {
            let (c, a, r, _) = face.surface_frame()?;
            return Ok((false, c, a, r));
        }
        "Part::GeomSurfaceOfRevolution" => {
            // IGES often serializes elementary patches as revolutions of a line or arc.
            let s = face.revolution()?;
            let (origin, axis) = ([s[0], s[1], s[2]], [s[3], s[4], s[5]]);
            if s[6] == 1.0 {
                let tangent = face.surface_dn(u, v0, 0, 1)?;
                if norm(cross(tangent, axis)) <= 1e-10 && (norm(tangent) - 1.0).abs() <= 1e-10 {
                    let radius = norm(cross(sub(face.surface_dn(u, v0, 0, 0)?, origin), axis));
                    if radius > 1e-7 {
                        return Ok((false, origin, axis, radius));
                    }
                }
            }
            if s[6] == 2.0 {
                let (center, circle_axis, radius) = ([s[7], s[8], s[9]], [s[10], s[11], s[12]], s[13]);
                if norm(cross(sub(center, origin), axis)) <= 1e-8 && dot(circle_axis, axis).abs() <= 1e-10 {
                    let a = dot(face.surface_dn(u, v0, 0, 1)?, axis) / radius;
                    let b = dot(face.surface_dn(u, v1, 0, 1)?, axis) / radius;
                    if v1 - v0 >= PI || a * b <= 1e-10 || a.abs().min(b.abs()) < 1e-7 {
                        return value("native spherical face touches a pole");
                    }
                    return Ok((true, center, axis, radius));
                }
            }
        }
        _ => {}
    }
    value("native ball finishing requires a plane, cylinder, cone, sphere, torus or spline face")
}

fn radial_rows(face: &Shape, frame: &Frame, o: &Options, tool_offset: f64) -> R<(Vec<Vec<Contact>>, bool)> {
    let [u0, u1, v0, v1] = rectangular_uv(face)?;
    let (spherical, center, direction, radius) = radial_surface(face, u0, v0, v1)?;
    if u1 - u0 >= 2.0 * PI - 1e-7 {
        return value("native face crosses a periodic seam");
    }
    // For each U pass, a sphere's parallel has radius <= its native radius.
    // 1 - cos(d/2) <= d²/8, so the offset chord stays within the budget.
    let du = 6f64.to_radians().min((8.0 * o.chord / (radius + tool_offset)).sqrt());
    let columns = 1f64.max(((u1 - u0) / du).ceil());
    let rows = 1f64.max(((v1 - v0) * if spherical { radius } else { 1.0 } / o.step).ceil());
    if (columns + 3.0) * (rows + 1.0) > 1024.0 {
        return value("native pass exceeds the 1024-pose budget; reduce the face span or adjust spacing");
    }
    // A unit normal changes by at most its parameter change on these surfaces.
    let normal_floor = 0.1 + ((u1 - u0) / columns + if spherical { (v1 - v0) / rows } else { 0.0 }) / 2.0;
    let (columns, rows) = (columns as usize, rows as usize);
    let mut contacts = Vec::new();
    let mut concave: Option<bool> = None;
    for j in 0..=rows {
        report_progress("sample", j as f64, rows as f64 + 1.0);
        let v = v0 + (v1 - v0) * j as f64 / rows as f64;
        let order: Vec<usize> = if j % 2 == 0 { (0..=columns).collect() } else { (0..=columns).rev().collect() };
        let mut row = Vec::new();
        for i in order {
            let u = u0 + (u1 - u0) * i as f64 / columns as f64;
            let (p, n) = face.face_point(u, v)?;
            let mut radial = sub(p, center);
            if !spherical {
                radial = sub(radial, mul(direction, dot(radial, direction)));
            }
            let sense = dot(n, radial) < 0.0;
            if concave.is_some_and(|c| c != sense) {
                return value("native radial face has inconsistent orientation");
            }
            concave = Some(sense);
            let normal = frame.apply(n, false);
            if normal[2] < normal_floor && !o.axis_search {
                return value("native ball finishing requires an exterior approach toward setup +Z across the patch");
            }
            if sense && tool_offset >= radius {
                return value("ball radius and allowances exceed the concave face radius");
            }
            row.push(Contact { point: frame.apply(p, true), normal, axis: None });
        }
        contacts.push(row);
    }
    Ok((contacts, concave.unwrap_or(false)))
}

/// Smallest concave principal curvature radius at a contact, or None.
fn concave_radius(torus: bool, point: V, normal: V, center: V, axis: V, major: f64, minor: f64) -> Option<f64> {
    let a = mul(axis, 1.0 / norm(axis));
    let d = sub(point, center);
    let h = dot(d, a);
    let radial = sub(d, mul(a, h));
    let rho = norm(radial);
    let mut radii: Vec<f64> = Vec::new();
    if rho > 1e-9 {
        let e = mul(radial, 1.0 / rho);
        let ne = dot(normal, e);
        if ne < -1e-9 {
            radii.push(rho / -ne);
        }
        if torus {
            let tube = sub(radial, mul(e, major));
            let tube_point = add(mul(a, h), tube);
            let length = norm(tube_point);
            if length > 1e-9 && dot(normal, tube_point) / length < -1e-9 {
                radii.push(minor);
            }
        }
    }
    radii.into_iter().reduce(f64::min)
}

/// True when any contact on a cone or torus is concave; checks the ball fits.
fn analytic_concavity(face: &Shape, rows: &[Vec<Contact>], tool_offset: f64) -> R<bool> {
    let kind = face.surface_type();
    if kind == "Part::GeomPlane" {
        return Ok(false);
    }
    let (center, axis, major, minor) = face.surface_frame()?;
    let torus = kind == "Part::GeomToroid";
    let (major, minor) = if torus { (major, minor) } else { (0.0, 0.0) };
    let mut concave = false;
    for row in rows {
        for c in row {
            if let Some(radius) = concave_radius(torus, c.point, c.normal, center, axis, major, minor) {
                concave = true;
                if tool_offset >= radius {
                    return value("ball radius and allowances exceed the concave face radius");
                }
            }
        }
    }
    Ok(concave)
}

fn gap_to(model: &Shape, a: V, b: V) -> R<f64> {
    let locus = if dist(a, b) < 1e-9 { Shape::vertex(a)? } else { Shape::line(a, b)? };
    Ok(locus.distance(model)?)
}

/// Section a trimmed face by setup XZ planes and follow each section edge.
fn trimmed_spline_rows(shape: &Shape, index: usize, frame: &Frame, o: &Options, clearance: f64, periodic: bool) -> R<Vec<Vec<Contact>>> {
    let model = frame.in_setup(shape)?;
    let face = model.faces()?.swap_remove(index - 1);
    let (up, vp) = face.surface_periodic()?;
    if !periodic && (up || vp) {
        return value("native spline finishing requires a non-periodic face");
    }
    let b = face.bounds().ok_or_else(|| Fail::Value("cannot bound the native face".into()))?;
    let (xl, yl, zl) = (b[3] - b[0], b[4] - b[1], b[5] - b[2]);
    let row_count = (yl / o.step).ceil();
    if !(1.0..=341.0).contains(&row_count) {
        return value("native spline requires a finite setup XY span within the 1024-pose budget");
    }
    let row_count = row_count as usize;
    let mut tracer = Spline {
        face: &face,
        model: &model,
        o,
        radius: o.dia / 2.0,
        allowance: o.allow + o.chord + o.nc_margin,
        required_gap: o.dia / 2.0 + o.allow + o.nc_margin + 1e-7,
        point_tol: 1e-5f64.min(o.chord / 10.0),
        edge_tol: 0.0,
        remaining: 1024,
        clearance,
    };
    let mut rows = Vec::new();
    for i in 0..row_count {
        report_progress("sample", i as f64, row_count as f64);
        let y = b[1] + yl * (i as f64 + 0.5) / row_count as f64;
        let plane = Shape::plane(xl + 2.0, zl + 2.0, [b[0] - 1.0, y, b[2] - 1.0], [0.0, -1.0, 0.0], [1.0, 0.0, 0.0])?;
        let mut sections = Vec::new();
        for (k, edge) in face.section(&plane)?.edges()?.into_iter().enumerate() {
            if edge.length()? > tracer.point_tol {
                let eb = edge.bounds().ok_or_else(|| Fail::Value("cannot bound a section edge".into()))?;
                sections.push((eb[0], eb[3], k, edge));
            }
        }
        sections.sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.total_cmp(&b.1)).then(a.2.cmp(&b.2)));
        if sections.windows(2).any(|w| w[0].1 > w[1].0 + tracer.point_tol) {
            return value("native spline section has overlapping branches in setup X");
        }
        if i % 2 == 1 {
            sections.reverse();
        }
        for (_, _, _, edge) in &sections {
            rows.push(tracer.follow_edge(edge, i % 2 == 1)?);
        }
    }
    if rows.is_empty() {
        return value("native spline scan did not intersect the trimmed face");
    }
    Ok(rows)
}

struct Spline<'a> {
    face: &'a Shape,
    model: &'a Shape,
    o: &'a Options,
    radius: f64,
    allowance: f64,
    required_gap: f64,
    point_tol: f64,
    /// The point tolerance on the edge being followed: an approximated section curve (a plane
    /// through a torus is a quartic) strays from the face by up to its recorded tolerance.
    edge_tol: f64,
    remaining: i64,
    clearance: f64,
}

type Sample = (V, V, V);

impl Spline<'_> {
    fn check_point(&self, edge: &Shape, t: f64) -> R<Sample> {
        let section_point = edge.edge_value(t)?;
        let (u, v) = self.face.surface_parameter(section_point)?;
        let (point, axis) = self.face.face_point(u, v)?;
        // The contact is the surface point itself; the section point only has to lie within the
        // edge's recorded tolerance of it. The 3D classifier can miss a point on a trimmed spline
        // face's boundary (a section edge ends there); the UV classifier of the face decides those.
        let tol = self.edge_tol;
        if dist(point, section_point) > tol
            || !(self.face.is_inside(point, tol, true)? || self.face.face_contains(u, v, tol)?)
        {
            return value("native spline section could not be evaluated on the trimmed face");
        }
        if axis[2] < 0.1 && !self.o.axis_search {
            return value("native spline finishing requires the selected face to open toward setup +Z");
        }
        Ok((point, axis, add(point, mul(axis, self.radius + self.allowance))))
    }

    fn gap(&self, a: V, b: V) -> R<f64> {
        gap_to(self.model, a, b)
    }

    fn subdivide(&mut self, edge: &Shape, lo: f64, left: Sample, hi: f64, right: Sample, level: u32, contacts: &mut Vec<Sample>) -> R<()> {
        let (p, n, start) = left;
        let (q, m, end) = right;
        let turn = norm(cross(n, m)).atan2(dot(n, m));
        // For a linear tip and spherical interpolation of axes the center's departure from its
        // chord is bounded by the offset sphere sagitta.
        let deviation = self.radius * (1.0 - (turn / 2.0).cos());
        let mut quarter = Vec::with_capacity(3);
        for t in [0.25, 0.5, 0.75] {
            quarter.push(self.check_point(edge, lo + (hi - lo) * t)?);
        }
        let accurate = turn <= 8f64.to_radians()
            && [0.25, 0.5, 0.75].iter().zip(&quarter).all(|(t, mid)| {
                dist(mid.2, add(start, mul(sub(end, start), *t))) + deviation <= self.o.chord
                    && p[0].min(q[0]) - self.point_tol <= mid.0[0]
                    && mid.0[0] <= p[0].max(q[0]) + self.point_tol
            });
        if accurate && self.gap(start, end)? >= self.required_gap + deviation {
            if self.remaining <= 0 {
                return value("native spline exceeds the 1024-pose budget");
            }
            self.remaining -= 1;
            contacts.push(right);
            return Ok(());
        }
        if level == 12 || self.gap(quarter[1].2, quarter[1].2)? < self.required_gap {
            return value("native spline section cannot meet the chord or ball clearance bound");
        }
        let mid = (lo + hi) / 2.0;
        self.subdivide(edge, lo, left, mid, quarter[1], level + 1, contacts)?;
        self.subdivide(edge, mid, quarter[1], hi, right, level + 1, contacts)
    }

    fn follow_edge(&mut self, edge: &Shape, backwards: bool) -> R<Vec<Contact>> {
        let recorded = edge.edge_tolerance()?;
        if recorded > self.o.chord / 10.0 {
            return value("native spline section is too coarse for the chord tolerance");
        }
        // The recorded tolerance comes from samples of the curve and can fall short of the
        // largest departure by a fifth; twice it still names the face the point belongs to.
        self.edge_tol = self.point_tol.max(2.0 * recorded);
        let (t0, t1) = edge.edge_range()?;
        let (a, b) = (self.check_point(edge, t0)?, self.check_point(edge, t1)?);
        let mut contacts = vec![a];
        if self.gap(a.2, a.2)?.min(self.gap(b.2, b.2)?) < self.required_gap {
            return value("native spline ball clearance is blocked by the source model");
        }
        self.remaining -= 3; // First cutter point and the two axial links.
        self.subdivide(edge, t0, a, t1, b, 0, &mut contacts)?;
        if !self.o.axis_search {
            for (point, axis, center) in [a, b] {
                let height = (self.clearance - point[2] - self.allowance * axis[2]) / axis[2];
                if self.gap(center, add(center, mul(axis, height)))? < self.required_gap {
                    return value("native spline entry or retract is blocked by the source model");
                }
            }
        }
        if backwards != (a.0[0] > b.0[0]) {
            contacts.reverse();
        }
        Ok(contacts.into_iter().map(|(point, normal, _)| Contact { point, normal, axis: None }).collect())
    }
}

// ---------------------------------------------------------------------------------------------
// Cavity access (check_cavity_access).

#[derive(Clone, PartialEq)]
struct Key {
    j: usize,
    states: Vec<Pair>,
}

impl Key {
    fn hash_key(&self) -> (usize, Vec<(u64, u64)>) {
        (self.j, self.states.iter().map(|(a, c)| ((a + 0.0).to_bits(), (c + 0.0).to_bits())).collect())
    }
}

fn cmp_f(a: f64, b: f64) -> Ordering {
    a.partial_cmp(&b).unwrap_or(Ordering::Equal)
}

fn cmp_pairs(a: &[Pair], b: &[Pair]) -> Ordering {
    for (x, y) in a.iter().zip(b) {
        let o = cmp_f(x.0, y.0).then(cmp_f(x.1, y.1));
        if o != Ordering::Equal {
            return o;
        }
    }
    a.len().cmp(&b.len())
}

fn cmp_parent(a: &Option<Key>, b: &Option<Key>) -> Ordering {
    match (a, b) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Less,
        (Some(_), None) => Ordering::Greater,
        (Some(x), Some(y)) => x.j.cmp(&y.j).then_with(|| cmp_pairs(&x.states, &y.states)),
    }
}

struct Entry {
    estimate: f64,
    cost: f64,
    i: usize,
    j: usize,
    parent: Option<Key>,
}

impl PartialEq for Entry {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}
impl Eq for Entry {}
impl PartialOrd for Entry {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for Entry {
    // Reversed for the max-heap: the least (estimate, cost, i, j, parent) pops first.
    fn cmp(&self, other: &Self) -> Ordering {
        cmp_f(other.estimate, self.estimate)
            .then(cmp_f(other.cost, self.cost))
            .then(other.i.cmp(&self.i))
            .then(other.j.cmp(&self.j))
            .then_with(|| cmp_parent(&other.parent, &self.parent))
    }
}

struct Route {
    depth: usize,
    length: f64,
    path: Vec<(i64, i64)>,
}
impl PartialEq for Route {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}
impl Eq for Route {}
impl PartialOrd for Route {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for Route {
    fn cmp(&self, other: &Self) -> Ordering {
        other.depth.cmp(&self.depth).then(cmp_f(other.length, self.length)).then_with(|| other.path.cmp(&self.path))
    }
}

fn sorted_states(states: &Option<States>) -> Vec<Pair> {
    let mut keys: Vec<Pair> = states.iter().flatten().map(|(p, _)| *p).collect();
    keys.sort_by(|a, b| cmp_f(a.0, b.0).then(cmp_f(a.1, b.1)));
    keys
}

fn nonempty(states: &Option<States>) -> bool {
    states.as_ref().is_some_and(|s| !s.is_empty())
}

#[derive(Clone, Copy, PartialEq)]
enum Phase {
    Entry,
    Cut,
    Exit,
}

struct Cavity<'a> {
    o: &'a Options,
    /// One classifier per solid of the model, loaded once for every clearance query.
    solids: Vec<Classifier>,
    /// Distances to the model, which keep its sub-shapes and boxes between queries.
    to_model: DistanceTo,
    r: f64,
    end: f64,
    tool: ToolAssembly,
    allowance: f64,
    margin: f64,
    offset: f64,
    travel: Option<Travel>,
    budget: i64,
    link_boxes: Vec<[V; 2]>,
    clearance: f64,
    previous_clearance: Option<Pose>,
    previous_states: Option<States>,
    last_row: bool,
    candidates: Vec<V>,
}

/// Links and axes per row: [entry, exit] lists.
type Access = Vec<[Vec<V>; 2]>;

impl Cavity<'_> {
    fn gap(&mut self, points: [V; 3]) -> R<f64> {
        self.budget -= 1;
        if self.budget < 0 {
            return value("native cavity clearance exceeds the calculation budget");
        }
        let [a, b, c] = points;
        let area = norm(cross(sub(b, a), sub(c, a)));
        let mut flattening = 0.0;
        let region = if area > 1e-9 {
            Shape::face(&Shape::polygon(&[a, b, c, a])?)?
        } else {
            let pairs = [(a, b), (b, c), (a, c)];
            let mut best = pairs[0];
            for p in &pairs[1..] {
                if dist(p.1, p.0) > dist(best.1, best.0) {
                    best = *p;
                }
            }
            let (u, v) = best;
            let length = dist(v, u);
            if length < 1e-9 {
                flattening = length;
                Shape::vertex(u)?
            } else {
                flattening = area / length;
                Shape::line(u, v)?
            }
        };
        for solid in &self.solids {
            if solid.is_inside(a, 1e-7, false)? {
                return Ok(0.0);
            }
        }
        Ok(self.to_model.from(&region)? - flattening)
    }

    fn has_gap(&mut self, points: [V; 3], required: f64) -> R<bool> {
        if !self.link_boxes.is_empty() {
            let lo = [0, 1, 2].map(|i| points.iter().map(|p| p[i]).fold(f64::INFINITY, f64::min));
            let hi = [0, 1, 2].map(|i| points.iter().map(|p| p[i]).fold(f64::NEG_INFINITY, f64::max));
            let distance2 = (required + 1e-8).powi(2);
            if self.link_boxes.iter().all(|[a, b]| {
                (0..3).map(|i| 0f64.max(a[i] - hi[i]).max(lo[i] - b[i]).powi(2)).sum::<f64>() > distance2
            }) {
                return Ok(true);
            }
        }
        Ok(self.gap(points)? >= required)
    }

    #[allow(clippy::too_many_arguments)]
    fn check(&mut self, a: V, b: V, d: V, e: V, lo: f64, hi: f64, reach: f64, name: &str, depth: u32) -> R<()> {
        let (first, second) = (add(a, mul(d, lo)), add(a, mul(d, hi)));
        let (third, fourth) = (add(b, mul(e, lo)), add(b, mul(e, hi)));
        let angle = tool_axis_angle(d, e);
        // The axis segment sweep differs from its two bounding triangles by the spherical chord
        // error plus the bilinear interpolation error.
        let error = hi * angle * angle / 8.0 + (hi - lo) * dist(d, e) / 4.0;
        if self.has_gap([first, second, fourth], reach + error)? && self.has_gap([first, fourth, third], reach + error)? {
            return Ok(());
        }
        let sum = add(d, e);
        let length = norm(sum);
        if length < f64::EPSILON {
            return value("Cannot normalize null vector");
        }
        let axis = mul(sum, 1.0 / length);
        let mid = mul(add(a, b), 0.5);
        let probe = [add(mid, mul(axis, lo)), add(mid, mul(axis, hi)), add(mid, mul(axis, hi))];
        if depth == 12 || !self.has_gap(probe, reach)? {
            return blocked(&format!("native cavity {name} clearance is blocked by the source model"));
        }
        self.check(a, mid, d, axis, lo, hi, reach, name, depth + 1)?;
        self.check(mid, b, axis, e, lo, hi, reach, name, depth + 1)
    }

    fn axial_link(&self, pose: Pose) -> Pose {
        let (a, axis) = pose;
        let tip_z = a[2] - self.offset * axis[2];
        (add(a, mul(axis, (self.clearance - tip_z) / axis[2])), axis)
    }

    fn check_span(&mut self, start: Pose, stop: Pose) -> R<()> {
        let ((a, d), (b, e)) = (start, stop);
        let (r, off, end, margin) = (self.r, self.offset, self.end, self.margin);
        self.check(a, b, d, e, r - off, r - off, r + margin + self.o.allow, "ball", 0)?;
        self.check(a, b, d, e, r - off, end - off, r + margin, "cutter and shank", 0)?;
        let holder = (end - off + self.tool.holder_length, self.tool.holder_diameter / 2.0 + margin);
        self.check(a, b, d, e, end - off, holder.0, holder.1, "holder", 0)
    }

    fn travel(&self) -> &Travel {
        self.travel.as_ref().expect("machine travel")
    }

    fn follow(&mut self, start: Pose, stop: Pose, mut states: Option<States>, phase: Phase) -> R<Option<States>> {
        if let Some(travel) = &self.travel {
            if phase == Phase::Entry {
                states = Some(match (&self.previous_clearance, &self.previous_states) {
                    (Some(previous), Some(prior)) => travel.advance(*previous, start, prior.clone()),
                    (Some(previous), None) => travel.advance(*previous, start, States::new()),
                    (None, _) => travel.start(start, None),
                });
            }
            if nonempty(&states) {
                states = Some(travel.advance(start, stop, states.unwrap()));
            }
            if nonempty(&states) && self.last_row && phase == Phase::Exit {
                states = Some(travel.finish(stop, states.as_ref().unwrap()));
            }
            if !nonempty(&states) {
                return blocked("native tool axis exceeds machine travel or crosses a rotary branch");
            }
        }
        self.check_span(start, stop)?;
        Ok(states)
    }

    fn check_row(&mut self, poses: &[Pose]) -> R<(Option<States>, Pose)> {
        let (start, stop) = (poses[0], poses[poses.len() - 1]);
        // Reject a blocked axial approach before evaluating all cutting spans.
        let mut states = self.follow(self.axial_link(start), start, None, Phase::Entry)?;
        self.check_span(stop, self.axial_link(stop))?;
        for w in poses.windows(2) {
            states = self.follow(w[0], w[1], states, Phase::Cut)?;
        }
        if let Some(travel) = &self.travel {
            let mut next = travel.advance(stop, self.axial_link(stop), states.unwrap_or_default());
            if !next.is_empty() && self.last_row {
                next = travel.finish(self.axial_link(stop), &next);
            }
            if next.is_empty() {
                return blocked("native retract exceeds machine travel or crosses a rotary branch");
            }
            states = Some(next);
        }
        Ok((states, self.axial_link(stop)))
    }

    fn validate(&mut self, route: &[Pose], pose: Pose, states: &Option<States>, entry: bool, geometry_checked: bool) -> R<Option<States>> {
        let order: Vec<Pose> = if entry { route.iter().rev().copied().collect() } else { route.to_vec() };
        let start = order[0];
        let mut arrived = states.clone();
        if entry {
            let departure = if self.o.link_axis_search { Some(pose.1) } else { None };
            let travel = self.travel();
            arrived = Some(match (&self.previous_clearance, &self.previous_states) {
                (None, _) => travel.start(start, departure),
                (Some(previous), prior) => travel.advance(*previous, start, prior.clone().unwrap_or_default()),
            });
        }
        for w in order.windows(2) {
            if !nonempty(&arrived) {
                break;
            }
            arrived = Some(self.travel().advance(w[0], w[1], arrived.unwrap()));
            if nonempty(&arrived) && !geometry_checked {
                self.check_span(w[0], w[1])?;
            }
        }
        if nonempty(&arrived) && !entry && self.last_row {
            arrived = Some(self.travel().finish(order[order.len() - 1], arrived.as_ref().unwrap()));
        }
        Ok(arrived)
    }

    /// validate, treating a blocked clearance as no route.
    fn try_validate(&mut self, route: &[Pose], pose: Pose, states: &Option<States>, entry: bool, checked: bool) -> R<Option<States>> {
        match self.validate(route, pose, states, entry, checked) {
            Err(Fail::Blocked(_)) => Ok(None),
            other => other.map(|a| a.filter(|s| !s.is_empty())),
        }
    }

    fn check_side_link(&mut self, pose: Pose, states: Option<States>, entry: bool) -> R<(Option<States>, Vec<Pose>)> {
        let direct = vec![pose, self.axial_link(pose)];
        if let Some(arrived) = self.try_validate(&direct, pose, &states, entry, false)? {
            return Ok((Some(arrived), direct));
        }
        let (center, axis) = pose;
        let maximum = self.o.link_side;
        let r = self.r;
        let mut waypoints = Vec::new();
        for fraction in [0.25, 0.5, 0.75, 1.0] {
            for lift in [0.0, r.min(self.o.safe) / 2.0] {
                for j in 0..8 {
                    let heading = j as f64 * PI / 4.0;
                    let distance = fraction * maximum;
                    let sideways = (add(center, [heading.cos() * distance, heading.sin() * distance, lift]), axis);
                    if sideways.0[2] - r * axis[2] >= self.clearance {
                        continue;
                    }
                    waypoints.push(sideways);
                    let route = vec![pose, sideways, self.axial_link(sideways)];
                    if let Some(arrived) = self.try_validate(&route, pose, &states, entry, false)? {
                        return Ok((Some(arrived), route));
                    }
                }
            }
        }
        let mut alternatives = Vec::new();
        if self.o.link_axis_search {
            alternatives = self
                .candidates
                .iter()
                .copied()
                .filter(|&other| {
                    !same(other, axis)
                        && other[2] > axis[2] + 1e-7
                        && tool_axis_angle(axis, other) <= 30f64.to_radians() + 1e-9
                        && self.travel().supports_axis(other)
                })
                .collect();
            alternatives.sort_by(|a, b| cmp_f(-a[2], -b[2]));
            alternatives.truncate(9);
            for &other in &alternatives {
                let start_tip = sub(center, mul(axis, r));
                for &sideways in &waypoints {
                    let rotated = (sideways.0, other);
                    let tip = sub(rotated.0, mul(other, r));
                    if (tip[0] - start_tip[0]).hypot(tip[1] - start_tip[1]) > maximum + 1e-7 {
                        continue;
                    }
                    let high = self.axial_link(rotated);
                    for route in [vec![pose, rotated, high], vec![pose, sideways, rotated, high]] {
                        if let Some(arrived) = self.try_validate(&route, pose, &states, entry, false)? {
                            return Ok((Some(arrived), route));
                        }
                    }
                }
            }
        }
        let turns = self.o.link_turns;
        if turns > 1 {
            let spacing = r.max(maximum / 10.0).max(0.1);
            for lift in [0.0, r.min(self.o.safe) / 2.0] {
                let pose_at = |cell: (i64, i64)| -> Pose { (add(center, [cell.0 as f64 * spacing, cell.1 as f64 * spacing, lift]), axis) };
                if let Some(found) = self.side_link_routes(pose, maximum, spacing, turns, &pose_at, &states, entry, &alternatives)? {
                    return Ok(found);
                }
            }
        }
        blocked("native side exit search found no certified route")
    }

    /// Search lateral waypoints below clearance. Prefer a constant axis,
    /// retaining the reachable paths for a single optional swivel.
    #[allow(clippy::too_many_arguments)]
    fn side_link_routes(
        &mut self,
        origin: Pose,
        bounds: f64,
        spacing: f64,
        turns: usize,
        pose_at: &dyn Fn((i64, i64)) -> Pose,
        states: &Option<States>,
        entry: bool,
        alternatives: &[V],
    ) -> R<Option<(Option<States>, Vec<Pose>)>> {
        const HEADINGS: [(i64, i64); 8] = [(1, 0), (0, 1), (-1, 0), (0, -1), (1, 1), (-1, 1), (-1, -1), (1, -1)];
        // A neighbour may be several grid steps away, so a long straight passage uses one leg
        // rather than spending its turn allowance at each grid node.
        const JUMPS: [i64; 6] = [1, 2, 4, 6, 8, 10];
        let mut frontier = BinaryHeap::new();
        let mut reached: HashSet<(i64, i64)> = HashSet::from([(0, 0)]);
        let extend = |path: &Vec<(i64, i64)>, length: f64, reached: &HashSet<(i64, i64)>, frontier: &mut BinaryHeap<Route>| {
            let (x, y) = path[path.len() - 1];
            for (dx, dy) in HEADINGS {
                for n in JUMPS {
                    let cell = (x + dx * n, y + dy * n);
                    if (cell.0 as f64).hypot(cell.1 as f64) * spacing > bounds + 1e-9 {
                        continue;
                    }
                    if reached.contains(&cell) || path.contains(&cell) {
                        continue;
                    }
                    if path.len() > 1 {
                        let (a, b) = (x - path[path.len() - 2].0, y - path[path.len() - 2].1);
                        if a * dy == b * dx {
                            continue;
                        }
                    }
                    let mut next = path.clone();
                    next.push(cell);
                    frontier.push(Route { depth: path.len(), length: length + ((dx * n) as f64).hypot((dy * n) as f64), path: next });
                }
            }
        };
        extend(&vec![(0, 0)], 0.0, &reached, &mut frontier);
        let mut detours = Vec::new();
        let mut attempts = 0;
        while attempts < 1800 {
            let Some(Route { depth, length, path }) = frontier.pop() else { break };
            let last = path[path.len() - 1];
            if reached.contains(&last) {
                continue;
            }
            let a = if depth == 1 { origin } else { pose_at(path[path.len() - 2]) };
            let b = pose_at(last);
            attempts += 1;
            match self.check_span(a, b) {
                Err(Fail::Blocked(_)) => continue,
                other => other?,
            }
            reached.insert(last);
            let high = self.axial_link(b);
            match self.check_span(b, high) {
                Err(Fail::Blocked(_)) => {}
                Err(error) => return Err(error),
                Ok(()) => {
                    let mut route = vec![origin];
                    route.extend(path[1..].iter().map(|&cell| pose_at(cell)));
                    route.push(high);
                    if let Some(arrived) = self.try_validate(&route, origin, states, entry, true)? {
                        return Ok(Some((Some(arrived), route)));
                    }
                }
            }
            if depth < turns {
                extend(&path, length, &reached, &mut frontier);
            }
            if depth > 1 && !alternatives.is_empty() {
                detours.push(path);
            }
        }
        // The fixed-axis certificate does not transfer to any rotated
        // segment. Check the new lift once per endpoint and re-validate the
        // complete route, in the actual entry or exit direction, for each
        // trial. All poses here describe ball centres, not programmed tips.
        let start_tip = sub(origin.0, mul(origin.1, self.r));
        for path in detours {
            let mut lateral = vec![origin];
            lateral.extend(path[1..].iter().map(|&cell| pose_at(cell)));
            for &other in alternatives {
                let end = (lateral.last().unwrap().0, other);
                let high = self.axial_link(end);
                if high.0[2] <= end.0[2] {
                    continue;
                }
                match self.check_span(end, high) {
                    Err(Fail::Blocked(_)) => continue,
                    result => result?,
                }
                // Try the last turn first. A change may be made either on
                // the way to the turn or at rest about the same ball centre.
                let mut route = lateral.clone();
                route.push(high);
                for at in (1..lateral.len()).rev() {
                    let delta = sub(sub(lateral[at].0, mul(other, self.r)), start_tip);
                    if delta[0].hypot(delta[1]) > bounds + 1e-7 {
                        break;
                    }
                    route[at].1 = other;
                    if let Some(arrived) = self.try_validate(&route, origin, states, entry, false)? {
                        return Ok(Some((Some(arrived), route)));
                    }
                    route.insert(at, lateral[at]);
                    if let Some(arrived) = self.try_validate(&route, origin, states, entry, false)? {
                        return Ok(Some((Some(arrived), route)));
                    }
                    route.remove(at);
                }
            }
        }
        Ok(None)
    }

    fn check_side_row(&mut self, poses: &[Pose]) -> R<(Option<States>, Pose, [Vec<V>; 2], [Vec<V>; 2])> {
        let (mut states, entry) = self.check_side_link(poses[0], None, true)?;
        for w in poses.windows(2) {
            states = self.follow(w[0], w[1], states, Phase::Cut)?;
        }
        let (states, retract) = self.check_side_link(poses[poses.len() - 1], states, false)?;
        let r = self.r;
        let links = [&entry, &retract]
            .map(|route| if route.len() > 2 { route[1..].iter().map(|(c, a)| sub(*c, mul(*a, r))).collect() } else { Vec::new() });
        let axes = [&entry, &retract].map(|route| {
            if route[1..].iter().any(|(_, a)| !same(*a, route[0].1)) {
                route[1..].iter().map(|(_, a)| *a).collect()
            } else {
                Vec::new()
            }
        });
        Ok((states, retract[retract.len() - 1], links, axes))
    }

    fn continuous_row_axes(&mut self, points: &[V], normals: &[V]) -> R<Option<(Vec<V>, Option<States>)>> {
        // A state is a contact and a candidate axis. Geometry is evaluated for the incoming span
        // only when that state is reached in increasing cost order.
        let mut choices: Vec<Vec<(V, f64)>> = Vec::new();
        for &normal in normals {
            let mut axes: Vec<(V, f64)> =
                self.candidates.iter().filter(|&&a| dot(a, normal) >= 0.2).map(|&a| (a, dot(a, normal))).collect();
            if normal[2] >= 0.1 && !self.candidates.iter().any(|&c| same(c, normal)) {
                axes.push((normal, 1.0));
            }
            if axes.is_empty() {
                return Ok(None);
            }
            choices.push(axes);
        }
        let n = points.len();
        let mut ends: Vec<(usize, V)> = Vec::new();
        for (j, &(axis, _)) in choices[n - 1].iter().enumerate() {
            let pose = (points[n - 1], axis);
            match self.check_span(pose, self.axial_link(pose)) {
                Err(Fail::Blocked(_)) => continue,
                other => other?,
            }
            ends.push((j, axis));
        }
        if ends.is_empty() {
            return Ok(None);
        }
        // Remaining orientation change and the least possible contact penalty give lower bounds
        // on the rest of a path.
        let mut suffix = vec![0.0; n];
        for i in (0..n.saturating_sub(1)).rev() {
            let best = choices[i + 1].iter().map(|c| c.1).fold(f64::NEG_INFINITY, f64::max);
            suffix[i] = suffix[i + 1] + 0.15 * (1.0 - best);
        }
        let mut frontier = BinaryHeap::new();
        let mut remaining_turns: Vec<HashMap<usize, f64>> = vec![HashMap::new(); n];
        let mut enqueue = |frontier: &mut BinaryHeap<Entry>, i: usize, j: usize, cost: f64, parent: Option<Key>| {
            let turn = *remaining_turns[i].entry(j).or_insert_with(|| {
                ends.iter().map(|(_, end)| tool_axis_angle(choices[i][j].0, *end)).fold(f64::INFINITY, f64::min)
            });
            frontier.push(Entry { estimate: cost + suffix[i] + turn, cost, i, j, parent });
        };
        for (j, &(_, alignment)) in choices[0].iter().enumerate() {
            enqueue(&mut frontier, 0, j, 0.15 * (1.0 - alignment), None);
        }
        type Parents = HashMap<(usize, Vec<(u64, u64)>), (Option<Key>, Option<States>)>;
        let mut parents: Vec<Parents> = vec![HashMap::new(); n];
        let normal_turns: Vec<f64> = normals.windows(2).map(|w| tool_axis_angle(w[0], w[1])).collect();
        let empty = |j: usize| (j, Vec::<(u64, u64)>::new());
        while let Some(Entry { cost, i, j, parent, .. }) = frontier.pop() {
            if parents[i].contains_key(&empty(j)) {
                continue;
            }
            let (axis, alignment) = choices[i][j];
            let pose = (points[i], axis);
            let start = if i > 0 { (points[i - 1], choices[i - 1][parent.as_ref().unwrap().j].0) } else { self.axial_link(pose) };
            let incoming = if i > 0 { parents[i - 1][&parent.as_ref().unwrap().hash_key()].1.clone() } else { None };
            let attempt = (|| -> R<Option<(Key, Option<States>)>> {
                let states = self.follow(start, pose, incoming, if i > 0 { Phase::Cut } else { Phase::Entry })?;
                let key = Key { j, states: if nonempty(&states) { sorted_states(&states) } else { Vec::new() } };
                if parents[i].contains_key(&key.hash_key()) {
                    return Ok(None);
                }
                let states = if i == n - 1 { self.follow(pose, self.axial_link(pose), states, Phase::Exit)? } else { states };
                Ok(Some((key, states)))
            })();
            let (key, states) = match attempt {
                Err(Fail::Blocked(_)) | Ok(None) => continue,
                Err(error) => return Err(error),
                Ok(Some(found)) => found,
            };
            parents[i].insert(key.hash_key(), (parent, states.clone()));
            if i == n - 1 {
                let mut path = Vec::new();
                let mut key = Some(key);
                for k in (0..=i).rev() {
                    let current = key.unwrap();
                    path.push(choices[k][current.j].0);
                    key = parents[k][&current.hash_key()].0.clone();
                }
                path.reverse();
                return Ok(Some((path, states)));
            }
            for (next_j, &(next_axis, score)) in choices[i + 1].iter().enumerate() {
                if parents[i + 1].contains_key(&empty(next_j)) || (i + 2 == n && !ends.iter().any(|(e, _)| *e == next_j)) {
                    continue;
                }
                let turn = tool_axis_angle(axis, next_axis);
                // Bound the loss of alignment between the sampled normals and axes over their two
                // arcs. Keep the contact on the ball end.
                if turn <= 30f64.to_radians() && alignment.min(score) > (turn + normal_turns[i]) / 2.0 {
                    enqueue(&mut frontier, i + 1, next_j, cost + turn + 0.15 * (1.0 - score), Some(key.clone()));
                }
            }
        }
        Ok(None)
    }
}

struct Prepared {
    rows: Vec<Vec<Contact>>,
    seed: Option<Pair>,
    links: Access,
    axes: Access,
}

fn check_cavity_access(model: &Shape, rows: Vec<Vec<Contact>>, o: &Options, clearance: f64) -> R<Prepared> {
    let tool = o.tool.expect("tool assembly");
    let r = o.dia / 2.0;
    if tool.stickout < 2.0 * r {
        return value("native cavity machining requires stickout at least the ball diameter");
    }
    let search = o.axis_search;
    let mut link_boxes = Vec::new();
    if o.link_turns > 1 || o.link_axis_search || o.fixtures.as_ref().is_some_and(|f| !f.is_empty()) {
        let children = if model.is_compound() { model.children()? } else { Vec::new() };
        let bodies: Vec<&Shape> = if model.is_compound() { children.iter().collect() } else { vec![model] };
        for body in bodies {
            if let Some(b) = body.bounds() {
                link_boxes.push([[b[0], b[1], b[2]], [b[3], b[4], b[5]]]);
            }
        }
    }
    let mut candidates = vec![[0.0, 0.0, 1.0]];
    for tilt in [15f64, 30.0, 45.0, 60.0, 75.0].map(f64::to_radians) {
        for i in 0..16 {
            let azimuth = 2.0 * PI * i as f64 / 16.0;
            candidates.push([tilt.sin() * azimuth.cos(), tilt.sin() * azimuth.sin(), tilt.cos()]);
        }
    }
    let mut cavity = Cavity {
        o,
        solids: model.subshapes(Kind::Solid)?.iter().map(Shape::classifier).collect::<Result<_, _>>()?,
        to_model: model.distance_to()?,
        r,
        end: tool.stickout,
        tool,
        allowance: o.allow + o.chord + o.nc_margin,
        margin: o.nc_margin + 1e-7,
        offset: if search { r } else { 0.0 },
        travel: o.travel.as_ref().map(|t| Travel::new(t, r)),
        budget: if search { 60000 } else { 20000 },
        link_boxes,
        clearance,
        previous_clearance: None,
        previous_states: None,
        last_row: false,
        candidates,
    };
    let allowance = cavity.allowance;
    if !search {
        for (k, row) in rows.iter().enumerate() {
            report_progress("sample", k as f64, rows.len() as f64);
            let poses: Vec<Pose> = row.iter().map(|c| (add(c.point, mul(c.normal, allowance)), c.normal)).collect();
            cavity.check_row(&poses)?;
        }
        return Ok(Prepared { rows, seed: None, links: Vec::new(), axes: Vec::new() });
    }
    let mut prepared = Vec::new();
    let mut links: Access = Vec::new();
    let mut axes_out: Access = Vec::new();
    let mut previous: Option<V> = None;
    let count = rows.len();
    for (index, row) in rows.iter().enumerate() {
        report_progress("sample", index as f64, count as f64);
        let i = index + 1;
        cavity.last_row = i == count;
        let normals: Vec<V> = row.iter().map(|c| c.normal).collect();
        let centers: Vec<V> = row.iter().map(|c| add(c.point, mul(c.normal, r + allowance))).collect();
        let with = |axes: &dyn Fn(usize) -> V| -> Vec<Contact> {
            row.iter().enumerate().map(|(k, c)| Contact { point: c.point, normal: c.normal, axis: Some(axes(k)) }).collect()
        };
        if normals.iter().all(|n| n[2] >= 0.1) {
            let poses: Vec<Pose> = centers.iter().copied().zip(normals.iter().copied()).collect();
            match cavity.check_row(&poses) {
                Err(Fail::Blocked(_)) => {}
                Err(error) => return Err(error),
                Ok((states, clear_end)) => {
                    prepared.push(with(&|k| normals[k]));
                    links.push([Vec::new(), Vec::new()]);
                    axes_out.push([Vec::new(), Vec::new()]);
                    previous = None;
                    cavity.previous_clearance = Some(clear_end);
                    cavity.previous_states = states;
                    continue;
                }
            }
        }
        let score = |axis: V| normals.iter().map(|&n| dot(axis, n)).fold(f64::INFINITY, f64::min);
        let mut feasible: Vec<(f64, V)> = cavity.candidates.iter().map(|&a| (score(a), a)).collect();
        feasible.sort_by(|a, b| cmp_f(-a.0, -b.0));
        let mut ranked: Vec<V> = feasible.into_iter().filter(|(s, _)| *s >= 0.2).map(|(_, a)| a).collect();
        if let Some(p) = previous {
            if let Some(k) = ranked.iter().position(|&a| same(a, p)) {
                let a = ranked.remove(k);
                ranked.insert(0, a);
            }
        }
        let mut done = false;
        for &axis in &ranked {
            let poses: Vec<Pose> = centers.iter().map(|&c| (c, axis)).collect();
            match cavity.check_row(&poses) {
                Err(Fail::Blocked(_)) => continue,
                Err(error) => return Err(error),
                Ok((states, clear_end)) => {
                    prepared.push(with(&|_| axis));
                    links.push([Vec::new(), Vec::new()]);
                    axes_out.push([Vec::new(), Vec::new()]);
                    previous = Some(axis);
                    cavity.previous_clearance = Some(clear_end);
                    cavity.previous_states = states;
                    done = true;
                    break;
                }
            }
        }
        if done {
            continue;
        }
        let mut side = None;
        if o.link_search {
            // Prefer a small inclination below the obstacle. Reject axes outside the active
            // rotary travel before querying OCCT.
            let mut fixed = ranked.clone();
            fixed.sort_by(|a, b| cmp_f(-a[2], -b[2]).then(cmp_f(-score(*a), -score(*b))));
            let viable: Vec<V> = if o.link_axis_search {
                fixed.into_iter().filter(|&a| cavity.travel().supports_axis(a)).take(12).collect()
            } else {
                fixed
                    .into_iter()
                    .filter(|&a| !cavity.travel().start(cavity.axial_link((centers[0], a)), None).is_empty())
                    .take(12)
                    .collect()
            };
            for axis in viable {
                let poses: Vec<Pose> = centers.iter().map(|&c| (c, axis)).collect();
                match cavity.check_side_row(&poses) {
                    Err(Fail::Blocked(_)) => continue,
                    Err(error) => return Err(error),
                    Ok(found) => {
                        side = Some((axis, found));
                        break;
                    }
                }
            }
        }
        if let Some((axis, (states, clear_end, side_links, side_axes))) = side {
            prepared.push(with(&|_| axis));
            links.push(side_links);
            axes_out.push(side_axes);
            previous = Some(axis);
            cavity.previous_clearance = Some(clear_end);
            cavity.previous_states = states;
            continue;
        }
        let Some((path, states)) = cavity.continuous_row_axes(&centers, &normals)? else {
            return value(&format!("native axis search found no safe direction for row {i}"));
        };
        prepared.push(with(&|k| path[k]));
        links.push([Vec::new(), Vec::new()]);
        axes_out.push([Vec::new(), Vec::new()]);
        cavity.previous_clearance = Some(cavity.axial_link((centers[centers.len() - 1], path[path.len() - 1])));
        cavity.previous_states = states;
        previous = None;
    }
    let seed = match &cavity.travel {
        Some(travel) => {
            let states = cavity.previous_states.clone().unwrap_or_default();
            let mut best: Option<Pair> = None;
            for (_, seed) in states {
                if best.is_none_or(|b| travel.seed_cost(seed) < travel.seed_cost(b)) {
                    best = Some(seed);
                }
            }
            Some(best.ok_or_else(|| Fail::Value("native axis search found no rotary branch".into()))?)
        }
        None => None,
    };
    let used = |access: &Access| access.iter().any(|[a, b]| !a.is_empty() || !b.is_empty());
    let links = if used(&links) { links } else { Vec::new() };
    let axes_out = if used(&axes_out) { axes_out } else { Vec::new() };
    Ok(Prepared { rows: prepared, seed, links, axes: axes_out })
}

fn rest_axial_clearance(model: &Shape, rows: &[Vec<Contact>], o: &Options, corners: &[V]) -> R<Value> {
    let tool = o.tool.expect("tool assembly");
    let r = o.dia / 2.0;
    let allowance = o.allow + o.chord + o.nc_margin;
    let margin = o.nc_margin + 1e-7;
    let holder = tool.holder_diameter / 2.0;
    let solids = model.subshapes(Kind::Solid)?.iter().map(Shape::classifier).collect::<Result<Vec<_>, _>>()?;
    let to_model = model.distance_to()?;
    let bounds = corner_bounds(corners);
    let bands = [(r, r), (tool.stickout, holder)];
    // Sample longer jobs across their full length while capping the OCCT work.
    let total: usize = rows.iter().map(Vec::len).sum();
    let stride = 1usize.max((total as f64 / 1200.0).ceil() as usize);
    let mut certificates = Vec::new();
    for row in rows {
        let mut clear = vec![json!([]); row.len()];
        for i in (0..row.len()).step_by(stride) {
            let c = &row[i];
            let axis = c.axis.unwrap_or(c.normal);
            let tip = sub(add(c.point, mul(c.normal, r + allowance)), mul(axis, r));
            // End beyond the projection of the entire solid on the tool axis. Each complete ray
            // is covered by the CAD test and the empty exterior.
            let reach = corners.iter().map(|&q| dot(sub(q, tip), axis)).fold(f64::NEG_INFINITY, f64::max);
            let top = 0f64.max(reach) + r.max(holder) + 0.1;
            let mut ok = true;
            for (start, radius) in bands {
                let a = add(tip, mul(axis, start));
                let b = add(tip, mul(axis, top + tool.stickout + tool.holder_length));
                let mut inside = false;
                for solid in &solids {
                    if solid.is_inside(a, 1e-7, false)? {
                        inside = true;
                        break;
                    }
                }
                if inside || to_model.from(&Shape::line(a, b)?)? < radius + margin {
                    ok = false;
                    break;
                }
            }
            if ok {
                clear[i] = json!([tip[0], tip[1], tip[2], axis[0], axis[1], axis[2]]);
            }
        }
        certificates.push(Value::Array(clear));
    }
    Ok(json!({"tool": o.tool_json, "rows": certificates, "bounds_mm": bounds}))
}

fn corner_bounds(corners: &[V]) -> Value {
    let lo = [0, 1, 2].map(|i| corners.iter().map(|q| q[i]).fold(f64::INFINITY, f64::min));
    let hi = [0, 1, 2].map(|i| corners.iter().map(|q| q[i]).fold(f64::NEG_INFINITY, f64::max));
    json!([lo, hi])
}

fn rows_json(rows: &[Vec<Contact>]) -> Value {
    Value::Array(rows.iter().map(|row| Value::Array(row.iter().map(Contact::json).collect())).collect())
}

/// Whether the cavity or axis search may follow the contact rows (it takes most of the time).
fn concave_possible(o: &Options) -> bool {
    o.axis_search || o.tool.is_some()
}

fn sample_face(shape: &Shape, o: &Options) -> R<Map<String, Value>> {
    let index: usize = o.face[4..].parse().map_err(|_| Fail::Value("choose a Face ID from the native import".into()))?;
    let faces = shape.faces()?;
    if !(1..=faces.len()).contains(&index) {
        return value("native face ID does not exist in the supplied revision");
    }
    let face = &faces[index - 1];
    let kind = face.surface_type();
    let frame = Frame { o };
    let tool_offset = o.dia / 2.0 + o.allow + o.chord + o.nc_margin;
    let b = shape.bounds().ok_or_else(|| Fail::Value("cannot bound the native CAD model".into()))?;
    let mut corners = Vec::new();
    for x in [b[0], b[3]] {
        for y in [b[1], b[4]] {
            for z in [b[2], b[5]] {
                corners.push(frame.apply([x, y, z], true));
            }
        }
    }
    let fixtures = o.fixtures.clone().unwrap_or_default();
    for [low, high] in &fixtures {
        for x in [low[0], high[0]] {
            for y in [low[1], high[1]] {
                for z in [low[2], high[2]] {
                    corners.push([x, y, z]);
                }
            }
        }
    }
    let stock_top = corners.iter().map(|q| q[2]).fold(f64::NEG_INFINITY, f64::max);
    let mut clearance = stock_top + tool_offset + o.dia / 2.0 + o.safe;
    let mut report = Map::new();
    report.insert("surface_type".into(), json!(kind));
    let mut concave = false;
    // Shares of the preparation: contact rows, then the cavity and axis search, then rest checks.
    let rows_share = if concave_possible(o) { 0.35 } else { 0.9 };
    let mut contacts = progress_span(0.0, rows_share, || -> R<Vec<Vec<Contact>>> { Ok(match kind.as_str() {
        "Part::GeomBSplineSurface" | "Part::GeomBezierSurface" => trimmed_spline_rows(shape, index, &frame, o, clearance, false)?,
        "Part::GeomSurfaceOfExtrusion" => {
            // A swept profile can change curvature sign along a single row.
            // Require full assembly clearance even on apparently convex sweeps.
            if o.tool.is_none() {
                return value("native extrusion finishing requires the selected tool assembly");
            }
            concave = true;
            trimmed_spline_rows(shape, index, &frame, o, clearance, false)?
        }
        "Part::GeomPlane" | "Part::GeomCone" | "Part::GeomToroid" => {
            // Planes, cones and tori keep their true trims: scan them like spline faces and
            // classify concavity from the analytic principal curvatures.
            let rows = trimmed_spline_rows(shape, index, &frame, o, clearance, true)?;
            let placed = frame.in_setup(shape)?.faces()?.swap_remove(index - 1);
            concave = analytic_concavity(&placed, &rows, tool_offset)?;
            rows
        }
        _ => {
            let (rows, c) = radial_rows(face, &frame, o, tool_offset)?;
            concave = c;
            rows
        }
    }) })?;
    let mut model = None;
    if concave || o.axis_search || o.rest_axial {
        let mut placed = frame.in_setup(shape)?;
        if !fixtures.is_empty() {
            let boxes = fixtures
                .iter()
                .map(|[low, high]| Shape::make_box(*low, sub(*high, *low)))
                .collect::<Result<Vec<_>, _>>()?;
            let bodies = if placed.is_compound() { placed.children()? } else { vec![placed] };
            let parts: Vec<&Shape> = bodies.iter().chain(&boxes).collect();
            placed = Shape::compound(&parts)?;
        }
        model = Some(placed);
    }
    if concave || o.axis_search {
        let Some(tool) = o.tool else {
            return value("concave native finishing requires the selected tool assembly");
        };
        clearance += tool.holder_diameter / 2.0;
        let access = progress_span(rows_share, 0.9, || check_cavity_access(model.as_ref().unwrap(), contacts, o, clearance))?;
        contacts = access.rows;
        report.insert("cavity_tool".into(), o.tool_json.clone().unwrap());
        report.insert("cavity_bounds_mm".into(), corner_bounds(&corners));
        if let Some((a, c)) = access.seed {
            report.insert("initial_ac_deg".into(), json!([a, c]));
        }
        let lists = |access: &Access| {
            Value::Array(
                access.iter().map(|[a, b]| json!([a.iter().copied().map(json_v).collect::<Vec<_>>(), b.iter().copied().map(json_v).collect::<Vec<_>>()])).collect(),
            )
        };
        if !access.links.is_empty() {
            report.insert("access_links".into(), lists(&access.links));
        }
        if !access.axes.is_empty() {
            report.insert("access_axes".into(), lists(&access.axes));
        }
    }
    if o.rest_axial {
        let rest = progress_span(0.9, 1.0, || rest_axial_clearance(model.as_ref().unwrap(), &contacts, o, &corners))?;
        report.insert("rest_axial".into(), rest);
    }
    report.insert("native_contact_rows".into(), rows_json(&contacts));
    report.insert("native_clearance_z".into(), json!(clearance));
    Ok(report)
}

/// Removes a temporary folder however the sampling ends.
struct Scratch(std::path::PathBuf);
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// sample_native: the face's contact rows and the native source record, as
/// {"source": ..., "parameters": ...}.
pub fn sample(data: &[u8], request: &Value) -> Result<Value, String> {
    if !request.is_object() {
        return Err("expected native face options".into());
    }
    let source_name = request.get("source_name").cloned().unwrap_or(json!("model.step"));
    let name = source_name.as_str().unwrap_or("");
    let iges = crate::occt::is_iges(data, name)?;
    if name.is_empty() || name.chars().count() > 255 {
        return Err("invalid STEP display name".into());
    }
    let (o, settings) = parse_options(request)?;
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let folder = Scratch(std::env::temp_dir().join(format!("open-jcam-face-{}-{stamp}", std::process::id())));
    std::fs::create_dir_all(&folder.0).map_err(|e| e.to_string())?;
    let path = folder.0.join(if iges { "model.igs" } else { "model.step" });
    std::fs::write(&path, data).map_err(|e| e.to_string())?;
    report_progress("cad-read", 0.0, 1.0);
    let shape = progress_span(0.0, 0.1, || Shape::read(&path, iges))?;
    let mut report = match progress_span(0.1, 1.0, || sample_face(&shape, &o)) {
        Ok(report) => report,
        Err(Fail::Value(message) | Fail::Blocked(message)) => return Err(message),
    };
    let mut source = Map::new();
    source.insert("sha256".into(), json!(axiscam::stl::sha256_hex(data)));
    source.insert("source_name".into(), source_name.clone());
    source.insert("face".into(), json!(o.face));
    source.insert("surface_type".into(), report.remove("surface_type").unwrap());
    source.insert("model_axes".into(), settings["model_axes"].clone());
    source.insert("model_origin_mm".into(), settings["model_origin_mm"].clone());
    source.insert("exchange_placement".into(), settings["exchange_placement"].clone());
    let echoed = |keys: &[&str]| -> Map<String, Value> { keys.iter().map(|k| (k.to_string(), settings[*k].clone())).collect() };
    source.insert("settings".into(), Value::Object(echoed(&["dia", "allow", "chord", "safe", "step"])));
    if let Some(tool) = report.remove("cavity_tool") {
        source.insert("cavity_tool".into(), tool);
        source.insert("cavity_bounds_mm".into(), report.remove("cavity_bounds_mm").unwrap_or(Value::Null));
    }
    if o.rest_axial {
        source.insert("rest_axial".into(), report.remove("rest_axial").unwrap_or(Value::Null));
    }
    if o.axis_search {
        source.insert("axis_search".into(), json!(true));
        source.insert("ball_center_interpolation".into(), json!(true));
    }
    if o.link_search {
        source.insert("link_search".into(), json!(true));
        source.insert("link_side_mm".into(), settings["link_side_mm"].clone());
        if o.link_turns > 1 {
            source.insert("link_max_turns".into(), json!(o.link_turns));
        }
        if let Some(links) = report.remove("access_links") {
            source.insert("access_links".into(), links);
        }
        if o.link_axis_search {
            source.insert("link_axis_search".into(), json!(true));
            if let Some(axes) = report.remove("access_axes") {
                source.insert("access_axes".into(), axes);
            }
        }
    }
    if let Some(travel) = &o.travel {
        source.insert("machine_travel".into(), travel.clone());
        source.insert("initial_ac_deg".into(), report.remove("initial_ac_deg").ok_or("native axis search found no rotary branch")?);
    }
    if let Some(fixtures) = request.get("fixture_bounds_mm") {
        source.insert("fixture_bounds_mm".into(), fixtures.clone());
    }
    let mut parameters = report;
    parameters.extend(echoed(&["dia", "allow", "chord", "safe"]));
    parameters.insert("native_source".into(), Value::Object(source.clone()));
    parameters.insert("native_step_mm".into(), settings["step"].clone());
    Ok(json!({"source": source, "parameters": parameters}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn two_turn_access_through_an_offset_vertical_slot_requires_a_swivel() {
        // A 0.4 mm square opening centred at (2, 1) is not on a single
        // available heading. No 30-degree shaft fits through its 2 mm depth.
        let boxes = [
            ([-10., -10., 1.], [11.8, 20., 2.]),
            ([2.2, -10., 1.], [7.8, 20., 2.]),
            ([1.8, -10., 1.], [0.4, 10.8, 2.]),
            ([1.8, 1.2, 1.], [0.4, 8.8, 2.]),
        ];
        let pieces = boxes.map(|(p, size)| Shape::make_box(p, size).unwrap());
        let model = Shape::compound(&pieces.iter().collect::<Vec<_>>()).unwrap();
        let travel = json!({"origin_mm":[0,0,0], "pivot_mm":[0,0,0], "park":[0,0,10,0,0],
            "limits":[[-20,20],[-20,20],[-20,20],[-60,60],[-180,180]]});
        let (o, _) = parse_options(&json!({
            "face":"Face1", "dia":0.2, "step":0.1, "safe":1,
            "axis_search":true, "machine_travel":travel, "link_search":true, "link_axis_search":true,
            "link_side_mm":2.5, "link_max_turns":2,
            "tool_assembly":{"stickout_mm":0.3,"holder_diameter_mm":0.25,"holder_length_mm":0.2}
        })).unwrap();
        let vertical = [0., 0., 1.];
        let tool = o.tool.unwrap();
        let mut cavity = Cavity {
            o: &o, solids: pieces.iter().map(|s| s.classifier().unwrap()).collect(),
            to_model: model.distance_to().unwrap(), r: 0.1, end: tool.stickout, tool,
            allowance: o.chord + o.nc_margin, margin: o.nc_margin + 1e-7, offset: 0.1,
            travel: Some(Travel::new(&travel, 0.1)), budget: 60000,
            link_boxes: boxes.map(|(p, size)| [p, add(p, size)]).to_vec(),
            clearance: 4., previous_clearance: None, previous_states: None, last_row: true, candidates: vec![vertical],
        };
        let contact = ([0.; 3], [0.5, 0., 30f64.to_radians().cos()]);
        let (arrival, entry) = cavity.check_side_link(contact, None, true).unwrap();
        let (end, exit) = cavity.check_side_link(contact, arrival, false).unwrap();
        assert!(nonempty(&end));
        for path in [entry, exit] {
            assert_eq!(path[0], contact);
            assert_eq!(path.last().unwrap().1, vertical);
            assert_eq!(path.windows(2).filter(|p| !same(p[0].1, p[1].1)).count(), 1);
            let low = &path[..path.len() - 1];
            assert_eq!(low.windows(2).filter(|p| dist(p[0].0,p[1].0) > 1e-6).count(), 2);
            let opening = low.last().unwrap().0;
            assert!((opening[0] - 2.).abs() < 1e-6 && (opening[1] - 1.).abs() < 1e-6);
            let tilted = (opening, contact.1);
            assert!(matches!(cavity.check_span(tilted, cavity.axial_link(tilted)), Err(Fail::Blocked(_))));
        }
    }
}
