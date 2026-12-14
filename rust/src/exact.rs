//! B-rep Boolean stock inspection on the linked Open CASCADE kernel: the native port of
//! axiscam/exact_worker.py (same descriptor in, same report out), without a FreeCAD runtime.
use crate::brep::{intersect, Kind, Shape, Shared, V};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::f64::consts::PI;
use std::rc::Rc;

type R<T> = Result<T, String>;

const Z: V = [0.0, 0.0, 1.0];
const ORIGIN: V = [0.0; 3];
const EPS: f64 = 1e-8;
// Ball moves shorter than the 0.001 mm NC resolution are swept as one slightly larger ball.
const BALL_SHORT_MM: f64 = 1e-3;

fn add(a: V, b: V) -> V {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}
fn sub(a: V, b: V) -> V {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
fn mul(a: V, s: f64) -> V {
    [a[0] * s, a[1] * s, a[2] * s]
}
fn cross(a: V, b: V) -> V {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}
fn length(a: V) -> f64 {
    (a[0] * a[0] + a[1] * a[1] + a[2] * a[2]).sqrt()
}
fn v3(values: &[f64]) -> V {
    [values[0], values[1], values[2]]
}

/// An affine map x -> r x + t, as FreeCAD's Matrix for rigid motions and Rotation for t = 0.
#[derive(Clone, Copy, PartialEq)]
struct Mat {
    r: [[f64; 3]; 3],
    t: V,
}

impl Mat {
    const IDENTITY: Mat = Mat { r: [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]], t: ORIGIN };

    fn rows(rows: &Value) -> R<Mat> {
        let mut m = Mat::IDENTITY;
        for (i, row) in rows.as_array().ok_or("invalid matrix")?.iter().take(3).enumerate() {
            for (j, value) in row.as_array().ok_or("invalid matrix")?.iter().take(4).enumerate() {
                let value = value.as_f64().ok_or("invalid matrix")?;
                if j < 3 { m.r[i][j] = value } else { m.t[i] = value }
            }
        }
        Ok(m)
    }
    /// FreeCAD's Rotation(axis, degrees).
    fn rotation(axis: V, deg: f64) -> Mat {
        let n = mul(axis, 1.0 / length(axis));
        let (s, c) = deg.to_radians().sin_cos();
        let k = 1.0 - c;
        let [x, y, z] = n;
        Mat {
            r: [
                [c + x * x * k, x * y * k - z * s, x * z * k + y * s],
                [y * x * k + z * s, c + y * y * k, y * z * k - x * s],
                [z * x * k - y * s, z * y * k + x * s, c + z * z * k],
            ],
            t: ORIGIN,
        }
    }
    fn linear(&self, v: V) -> V {
        let r = &self.r;
        [
            r[0][0] * v[0] + r[0][1] * v[1] + r[0][2] * v[2],
            r[1][0] * v[0] + r[1][1] * v[1] + r[1][2] * v[2],
            r[2][0] * v[0] + r[2][1] * v[1] + r[2][2] * v[2],
        ]
    }
    fn apply(&self, v: V) -> V {
        add(self.linear(v), self.t)
    }
    /// self * other: other first.
    fn then(&self, other: &Mat) -> Mat {
        let mut r = [[0.0; 3]; 3];
        for (i, row) in r.iter_mut().enumerate() {
            for (j, value) in row.iter_mut().enumerate() {
                *value = (0..3).map(|k| self.r[i][k] * other.r[k][j]).sum();
            }
        }
        Mat { r, t: self.apply(other.t) }
    }
    fn determinant(&self) -> f64 {
        let r = &self.r;
        r[0][0] * (r[1][1] * r[2][2] - r[1][2] * r[2][1]) - r[0][1] * (r[1][0] * r[2][2] - r[1][2] * r[2][0])
            + r[0][2] * (r[1][0] * r[2][1] - r[1][1] * r[2][0])
    }
    fn inverse(&self) -> R<Mat> {
        let det = self.determinant();
        if det.abs() < 1e-300 {
            return Err("singular matrix".into());
        }
        let r = &self.r;
        let mut inv = [[0.0; 3]; 3];
        for (i, row) in inv.iter_mut().enumerate() {
            for (j, value) in row.iter_mut().enumerate() {
                let (a, b) = ((j + 1) % 3, (j + 2) % 3);
                let (c, d) = ((i + 1) % 3, (i + 2) % 3);
                *value = (r[a][c] * r[b][d] - r[a][d] * r[b][c]) / det;
            }
        }
        let m = Mat { r: inv, t: ORIGIN };
        Ok(Mat { r: inv, t: mul(m.linear(self.t), -1.0) })
    }
    fn transposed(&self) -> Mat {
        let r = &self.r;
        Mat { r: [[r[0][0], r[1][0], r[2][0]], [r[0][1], r[1][1], r[2][1]], [r[0][2], r[1][2], r[2][2]]], t: ORIGIN }
    }
    fn flat(&self) -> [f64; 12] {
        let (r, t) = (&self.r, &self.t);
        [r[0][0], r[0][1], r[0][2], t[0], r[1][0], r[1][1], r[1][2], t[1], r[2][0], r[2][1], r[2][2], t[2]]
    }
}

fn num(v: &Value, what: &str) -> R<f64> {
    v.as_f64().ok_or_else(|| format!("invalid {what}"))
}
fn floats(v: &Value) -> R<Vec<f64>> {
    v.as_array().ok_or("invalid coordinates")?.iter().map(|x| num(x, "coordinate")).collect()
}

fn disk(radius: f64, p: V) -> R<Shape> {
    Shape::face(&Shape::wire(&[&Shape::circle(radius, p, Z)?])?)
}

fn flat_sweep(a: V, b: V, r: f64, h: f64) -> R<Vec<Shape>> {
    let d = sub(b, a);
    let length = d[0].hypot(d[1]);
    // NC rounding can leave a component below OCCT's linear confusion tolerance. Do not
    // extrude a degenerate sliver for that component.
    let confusion = 1e-7;
    if length < confusion {
        return Ok(vec![Shape::cylinder(r, h + d[2].abs(), if a[2] <= b[2] { a } else { b }, Z)?]);
    }
    // Extrude each leading face of the cylinder. Its convex sweep is the initial solid plus
    // the translated leading semicylinder and end cap.
    let n = [d[0] / length, d[1] / length, 0.0];
    let side = [-n[1], n[0], 0.0];
    let flank = Shape::arc3(sub(a, mul(side, r)), add(a, mul(n, r)), add(a, mul(side, r)))?.extrude(mul(Z, h))?;
    let mut solids = vec![Shape::cylinder(r, h, a, Z)?, flank.extrude(d)?];
    if d[2].abs() > confusion {
        solids.push(disk(r, if d[2] < 0.0 { a } else { add(a, mul(Z, h)) })?.extrude(d)?);
    }
    Ok(solids)
}

fn cylinder_sweep_volume(a: V, b: V, r: f64, h: f64) -> f64 {
    if r <= EPS || h <= EPS {
        return 0.0;
    }
    let d = sub(b, a);
    PI * r * r * (h + d[2].abs()) + 2.0 * r * h * d[0].hypot(d[1])
}

fn sphere_sweep_volume(a: V, b: V, r: f64) -> f64 {
    if r > EPS { PI * r * r * (4.0 * r / 3.0 + length(sub(b, a))) } else { 0.0 }
}

fn closed_flat_sweep(a: V, b: V, radius: f64, height: f64) -> R<Shape> {
    // A single shell keeps the leading flank and end caps from becoming overlapping Boolean
    // operands at every closely spaced rotary sample.
    let (a, b) = if b[2] < a[2] { (b, a) } else { (a, b) };
    let d = sub(b, a);
    let len = d[0].hypot(d[1]);
    if len < 1e-7 {
        return Shape::cylinder(radius, height + d[2], a, Z);
    }
    let forward = mul([d[0] / len, d[1] / len, 0.0], radius);
    let side = cross(Z, forward);
    let vertical = mul(Z, height);
    let arcs = |p: V| -> R<(Shape, Shape)> {
        Ok((
            Shape::arc3(sub(p, side), add(p, forward), add(p, side))?,
            Shape::arc3(add(p, side), sub(p, forward), sub(p, side))?,
        ))
    };
    let (front, rear) = arcs(a)?;
    let (final_front, _) = arcs(b)?;
    let mut faces = vec![rear.extrude(vertical)?, final_front.extrude(vertical)?];
    for edge in [side, mul(side, -1.0)] {
        let (p, q) = (add(a, edge), add(b, edge));
        faces.push(Shape::face(&Shape::polygon(&[p, q, add(q, vertical), add(p, vertical), p])?)?);
    }
    if d[2] < 1e-7 {
        let l1 = Shape::line(sub(a, side), sub(b, side))?;
        let l2 = Shape::line(add(b, side), add(a, side))?;
        let lower = Shape::face(&Shape::wire(&[&l1, &final_front, &l2, &rear])?)?;
        let upper = lower.translated(vertical)?;
        faces.push(lower);
        faces.push(upper);
    } else {
        faces.push(Shape::face(&Shape::wire(&[&front, &rear])?)?);
        let (top_front, top_rear) = arcs(add(b, vertical))?;
        faces.push(Shape::face(&Shape::wire(&[&top_front, &top_rear])?)?);
        faces.push(front.extrude(d)?);
        faces.push(arcs(add(a, vertical))?.1.extrude(d)?);
    }
    let refs: Vec<&Shape> = faces.iter().collect();
    let mut solid = Shape::solid_from_faces(&refs)?;
    if solid.signed_volume()? < 0.0 {
        solid = solid.reversed()?;
    }
    let expected = cylinder_sweep_volume(a, b, radius, height);
    if !solid.is_closed() || !solid.is_valid() || (solid.signed_volume()? - expected).abs() > (expected * 1e-7).max(1e-7) {
        return Err("invalid closed rotary cutter sweep".into());
    }
    Ok(solid)
}

fn arc_sweep(a: V, b: V, center: &[f64], r: f64, h: f64) -> R<Vec<Shape>> {
    let c = [center[0], center[1], a[2]];
    let u = sub(a, c);
    let v = sub(b, c);
    let angle = (u[0] * v[1] - u[1] * v[0]).atan2(u[0] * v[0] + u[1] * v[1]).to_degrees();
    if angle.abs() < 1e-9 {
        return Ok(vec![Shape::cylinder(r, h, a, Z)?]);
    }
    let radius = length(u);
    if radius > r + EPS {
        // A continuous footprint avoids Boolean seams where its round ends meet.
        let start = mul(u, 1.0 / radius);
        let end = mul(v, 1.0 / length(v));
        let mut mid = add(start, end);
        mid = mul(mid, 1.0 / length(mid));
        let direction = if angle > 0.0 { 1.0 } else { -1.0 };
        let start_tangent = mul(cross(Z, start), direction);
        let end_tangent = mul(cross(Z, end), direction);
        let (outer_start, outer_end) = (add(a, mul(start, r)), add(b, mul(end, r)));
        let (inner_start, inner_end) = (sub(a, mul(start, r)), sub(b, mul(end, r)));
        let edges = [
            Shape::arc3(outer_start, add(c, mul(mid, radius + r)), outer_end)?,
            Shape::arc3(outer_end, add(b, mul(end_tangent, r)), inner_end)?,
            Shape::arc3(inner_end, add(c, mul(mid, radius - r)), inner_start)?,
            Shape::arc3(inner_start, sub(a, mul(start_tangent, r)), outer_start)?,
        ];
        let refs: Vec<&Shape> = edges.iter().collect();
        let mut solid = Shape::face(&Shape::wire(&refs)?)?.extrude(mul(Z, h))?;
        if solid.signed_volume()? < 0.0 {
            solid = solid.reversed()?;
        }
        return Ok(vec![solid]);
    }
    let theta = u[1].atan2(u[0]).to_degrees() + angle.min(0.0);
    let outer = Shape::cylinder_sector(radius + r, h, c, Z, angle.abs())?.rotated(c, Z, theta)?;
    Ok(vec![outer, Shape::cylinder(r, h, a, Z)?, Shape::cylinder(r, h, b, Z)?])
}

fn tapered_sweep(a: V, b: V, tip_radius: f64, end_radius: f64, height: f64) -> R<Vec<Shape>> {
    let slope = (end_radius - tip_radius) / height;
    let (a, b) = if slope * (b[2] - a[2]) < 0.0 { (b, a) } else { (a, b) };
    let d = sub(b, a);
    let travel = d[0].hypot(d[1]);
    let mut solids = vec![Shape::cone(tip_radius, end_radius, height, a, Z, 360.0)?];
    // A translating convex solid is swept by its leading faces. On the taper the normal
    // dotted with the move is travel*cos(theta)-slope*d.z.
    let axial = slope * d[2];
    if travel - axial > 1e-7 {
        let half = (axial / travel).acos();
        let sector = Shape::cone(tip_radius, end_radius, height, a, Z, (2.0 * half).to_degrees())?
            .rotated(a, Z, (d[1].atan2(d[0]) - half).to_degrees())?;
        let flank = sector
            .faces()?
            .into_iter()
            .find(|f| f.surface_type() == "Part::GeomCone")
            .ok_or("tapered sweep has no conical flank")?;
        solids.push(flank.extrude(d)?);
    }
    if d[2] > 1e-7 {
        solids.push(disk(end_radius, add(a, mul(Z, height)))?.extrude(d)?);
    } else if d[2] < -1e-7 {
        solids.push(disk(tip_radius, a)?.extrude(d)?);
    }
    Ok(solids)
}

fn cutter(a: V, b: V, tool: &Value, arc: bool) -> R<Vec<Shape>> {
    let r = num(&tool["radius_mm"], "tool radius")?;
    let h = num(&tool["flute_mm"], "flute length")?;
    let d = sub(b, a);
    if tool["shape"] == "bull" {
        if arc || (d[2].abs() > 1e-7 && d[0].hypot(d[1]) > 1e-7) {
            return Err("exact bull nose replay requires horizontal or axial segments".into());
        }
        // Extrude one planar wire. Sewing independent sweep faces gives the
        // fillet builder inconsistent tangents at the semicircle junctions.
        let travel = d[0].hypot(d[1]);
        let body = if travel < 1e-7 {
            Shape::cylinder(r, h + d[2].abs(), if d[2] < 0.0 { b } else { a }, Z)?
        } else {
            let forward = mul([d[0], d[1], 0.0], r / travel);
            let side = cross(Z, forward);
            let perimeter = Shape::wire(&[
                &Shape::line(sub(a, side), sub(b, side))?,
                &Shape::arc3(sub(b, side), add(b, forward), add(b, side))?,
                &Shape::line(add(b, side), add(a, side))?,
                &Shape::arc3(add(a, side), sub(a, forward), sub(a, side))?,
            ])?;
            Shape::face(&perimeter)?.extrude(mul(Z, h))?
        };
        let rounded = body.round_bottom(a[2].min(b[2]), num(&tool["corner_radius_mm"], "corner radius")?)?;
        // OCCT's fillet builder may wrap its solid in a compound. A compound
        // has no closed-shell flag. Validate the actual solid and its shells.
        let mut solids = rounded.subshapes(Kind::Solid)?;
        if solids.len() != 1 {
            return Err(format!("expected one bull nose sweep solid, found {}", solids.len()));
        }
        let solid = solids.pop().unwrap();
        if !solid.is_valid() || !solid.is_closed() {
            return Err(format!("invalid bull nose sweep at {a:?} to {b:?}, valid={}, closed={}", solid.is_valid(), solid.is_closed()));
        }
        return Ok(vec![solid]);
    }
    if tool["shape"] == "v" {
        if arc { return Err("exact V replay requires linear segments".into()); }
        // The nose sphere meets the cone tangentially at (r0,z0).
        let tip = num(&tool["tip_radius_mm"], "nose radius")?;
        let half = num(&tool["angle_deg"], "included angle")?.to_radians() / 2.0;
        let z0 = tip * (1.0 - half.sin());
        let r0 = tip * half.cos();
        let z1 = h.min(z0 + (r - r0) / half.tan());
        let r1 = r.min(r0 + (z1 - z0) * half.tan());
        let mut solids = tapered_sweep(add(a, mul(Z,z0)), add(b, mul(Z,z0)), r0, r1, z1-z0)?;
        if tip > 0.0 {
            solids.extend(sphere_sweep(add(a, mul(Z,tip)), add(b, mul(Z,tip)), tip)?);
        }
        if h-z1 > 1e-7 {
            solids.extend(flat_sweep(add(a, mul(Z,z1)), add(b, mul(Z,z1)), r, h-z1)?);
        }
        return Ok(solids);
    }
    if arc {
        return arc_sweep(a, b, &floats(&tool["arc_center"])?, r, h);
    }
    match tool["shape"].as_str().unwrap_or("") {
        "flat" => return flat_sweep(a, b, r, h),
        "taper" => {
            return tapered_sweep(a, b, num(&tool["tip_radius_mm"], "tip radius")?, num(&tool["end_radius_mm"], "end radius")?, h)
        }
        "cutting_profile" => {
            let mut solids = Vec::new();
            for section in tool["sections"].as_array().ok_or("invalid cutting profile")? {
                let s = floats(section)?;
                let (start, end, start_radius, end_radius) = (s[0], s[1], s[2], s[3]);
                let offset = mul(Z, start);
                if start_radius == end_radius {
                    solids.extend(flat_sweep(add(a, offset), add(b, offset), start_radius, end - start)?);
                } else {
                    solids.extend(tapered_sweep(add(a, offset), add(b, offset), start_radius, end_radius, end - start)?);
                }
            }
            return Ok(solids);
        }
        "ball" => {
            if h < 2.0 * r {
                return Err("ball sweep requires effective flute length at least the ball diameter".into());
            }
            let u = add(a, mul(Z, r));
            let v = add(b, mul(Z, r));
            if length(d) < BALL_SHORT_MM {
                // Two ball spheres a fraction of a micron apart make Booleans fail. Below the NC
                // resolution one ball and shank, larger by the move length, cover the sweep.
                let low = if u[2] <= v[2] { u } else { v };
                let grown = r + length(d);
                return Ok(vec![Shape::sphere(grown, low)?, Shape::cylinder(grown, h - r + d[2].abs(), low, Z)?]);
            }
            let mut solids = flat_sweep(u, v, r, h - r)?;
            solids.push(Shape::sphere(r, u)?);
            solids.push(Shape::sphere(r, v)?);
            solids.push(Shape::cylinder(r, length(d), u, d)?);
            return Ok(solids);
        }
        _ => {}
    }
    if d[0].hypot(d[1]) > EPS {
        return Err("exact drill sweep requires an axial movement in stock".into());
    }
    let point = r / (num(&tool["angle_deg"], "drill angle")? / 2.0).to_radians().tan();
    if point > h {
        return Err("drill point exceeds flute length".into());
    }
    let low = if a[2] <= b[2] { a } else { b };
    if point < EPS {
        return flat_sweep(a, b, r, h);
    }
    let mut out = vec![Shape::cone(0.0, r, point, low, Z, 360.0)?];
    if h - point + d[2].abs() > EPS {
        out.push(Shape::cylinder(r, h - point + d[2].abs(), add(low, mul(Z, point)), Z)?);
    }
    Ok(out)
}

fn sphere_sweep(a: V, b: V, radius: f64) -> R<Vec<Shape>> {
    let d = sub(b, a);
    if length(d) < EPS {
        return Ok(vec![Shape::sphere(radius, a)?]);
    }
    Ok(vec![Shape::sphere(radius, a)?, Shape::sphere(radius, b)?, Shape::cylinder(radius, length(d), a, d)?])
}

fn volume(shape: &Shape) -> R<f64> {
    shape.volume()
}

fn solids_of(shape: &Shape) -> usize {
    shape.count(Kind::Solid)
}

/// Removes a temporary folder however the run ends.
struct Scratch(std::path::PathBuf);
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn target_shape(cad: &Value, setup: &Value) -> R<(Option<Shape>, &'static str)> {
    let Some(encoded) = cad.get("exchange_base64").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
        let has_cad = cad.as_object().is_some_and(|m| !m.is_empty());
        return Ok((None, if has_cad { "original_required" } else { "no_target" }));
    };
    let data = axiscam::stl::base64_decode(encoded)?;
    if Some(axiscam::stl::sha256_hex(&data).as_str()) != cad["sha256"].as_str() {
        return Err("native CAD revision mismatch".into());
    }
    let iges = cad["kind"] == "iges_topology";
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let folder = Scratch(std::env::temp_dir().join(format!("open-jcam-exact-{}-{stamp}", std::process::id())));
    std::fs::create_dir_all(&folder.0).map_err(|e| e.to_string())?;
    let path = folder.0.join(if iges { "target.igs" } else { "target.step" });
    std::fs::write(&path, &data).map_err(|e| e.to_string())?;
    let mut shape = Shape::read(&path, iges)?;
    let mut solids = shape.subshapes(Kind::Solid)?;
    if solids.is_empty() {
        shape = shape.sewn()?;
        let sewn = &shape;
        for shell in sewn.subshapes(Kind::Shell)? {
            if shell.is_closed() {
                solids.push(Shape::solid_from_shell(&shell)?);
            }
        }
    }
    let faces = shape.count(Kind::Face);
    if solids.is_empty() || solids.iter().map(|s| s.count(Kind::Face)).sum::<usize>() != faces {
        return Ok((None, "open_surface"));
    }
    let axes = setup["model_axes"].as_array().ok_or("invalid setup axes")?;
    let origin = floats(&setup["model_origin_mm"])?;
    let mut m = Mat::IDENTITY;
    for (i, row) in axes.iter().take(3).enumerate() {
        let row = floats(row)?;
        for j in 0..3 {
            m.r[i][j] = row[j];
        }
        m.t[i] = -(0..3).map(|k| row[k] * origin[k]).sum::<f64>();
    }
    if let Some(pose) = cad.get("exchange_placement") {
        let mut placement = Mat::rows(&pose["rotation"])?;
        placement.t = v3(&floats(&pose["offset_mm"])?);
        let rows: Vec<Vec<f64>> = pose["rotation"].as_array().ok_or("invalid CAD rotation")?.iter().map(floats).collect::<R<_>>()?;
        let orthonormal = rows.iter().enumerate().all(|(i, u)| {
            rows.iter().enumerate().all(|(j, v)| {
                let dot: f64 = u.iter().zip(v).map(|(a, b)| a * b).sum();
                (dot - if i == j { 1.0 } else { 0.0 }).abs() <= 1e-6
            })
        });
        if !orthonormal || placement.determinant() < 0.0 {
            return Err("invalid CAD rotation".into());
        }
        m = m.then(&placement);
    }
    let mut target = if solids.len() > 1 {
        let refs: Vec<&Shape> = solids.iter().collect();
        Shape::fuse(&refs)?
    } else {
        solids.pop().unwrap()
    };
    if target.signed_volume()? < 0.0 {
        target = target.reversed()?;
    }
    if !target.is_valid() {
        return Err("invalid CAD target solid".into());
    }
    Ok((Some(target.transformed(&m.flat())?), "solid"))
}

fn preview(shape: &Shape, tol: f64) -> R<Vec<[V; 3]>> {
    let mut out = Vec::new();
    for f in shape.faces()? {
        let tris = f.tessellate(tol)?;
        if out.len() + tris.len() > 200_000 {
            return Err("display mesh too large; increase display chord tolerance".into());
        }
        out.extend(tris);
    }
    Ok(out)
}

/// A trace row: [step, tool, owner, start, end, cutting].
#[derive(Clone)]
struct Row {
    idx: f64,
    n: f64,
    owner: f64,
    a: Vec<f64>,
    b: Vec<f64>,
    cutting: bool,
}

fn row(v: &Value) -> R<Row> {
    let r = v.as_array().filter(|r| r.len() == 6).ok_or("invalid trace segment")?;
    Ok(Row {
        idx: num(&r[0], "trace step")?,
        n: num(&r[1], "tool index")?,
        owner: num(&r[2], "pass index")?,
        a: floats(&r[3])?,
        b: floats(&r[4])?,
        cutting: r[5].as_bool().ok_or("invalid cutting flag")?,
    })
}

fn dist(a: &[f64], b: &[f64]) -> f64 {
    a.iter().zip(b).map(|(x, y)| (x - y) * (x - y)).sum::<f64>().sqrt()
}

struct Descriptor<'a> {
    d: &'a Value,
    rows: Vec<Row>,
    margins: Option<Vec<f64>>,
}

impl Descriptor<'_> {
    fn tool(&self, n: f64) -> R<&Value> {
        self.d["tools"].get(n as usize).ok_or_else(|| "invalid tool index".into())
    }
    fn margin(&self, idx: f64) -> f64 {
        self.margins.as_ref().and_then(|m| m.get(idx as usize).copied()).unwrap_or(0.0)
    }
}

fn rotary_batch_error(d: &Descriptor, rows: &[Row], tool: &Value, pivot: &[f64]) -> R<f64> {
    let (a, b) = (&rows[0].a, &rows[rows.len() - 1].b);
    let arm = dist(&a[..3], pivot).max(dist(&b[..3], pivot))
        + num(&tool["radius_mm"], "tool radius")?.hypot(num(&tool["flute_mm"], "flute length")?);
    // On each original joint-linear move the deviation in joint space is linear, so the
    // endpoint bounds also cover its intermediate positions.
    let mut error: f64 = 0.0;
    for (j, r) in rows.iter().enumerate() {
        let t = (j + 1) as f64 / rows.len() as f64;
        let line: Vec<f64> = a.iter().zip(b).map(|(u, v)| u + (v - u) * t).collect();
        let pose = &r.b;
        let turn = ((pose[3] - line[3]).abs() + (pose[4] - line[4]).abs()).to_radians();
        error = error.max(dist(&pose[..3], &line[..3]) + turn * arm);
    }
    if d.margins.is_some() {
        error += rows.iter().map(|r| d.margin(r.idx)).fold(f64::NEG_INFINITY, f64::max);
    }
    Ok(error)
}

/// Group only consecutive samples of the same flat-cutter pass. The groups are formed before a
/// playback checkpoint applies, so earlier sweeps stay fixed.
fn sweep_segments(d: &Descriptor, tolerance: f64) -> R<Vec<(f64, Row, f64)>> {
    let mut out = Vec::new();
    let mut pending: Vec<Row> = Vec::new();
    let mut error = 0.0;
    let joined = |pending: &[Row]| {
        let last = &pending[pending.len() - 1];
        Row { a: pending[0].a.clone(), ..last.clone() }
    };
    for row in &d.rows {
        let tool = d.tool(row.n)?;
        let rotary_flat = row.cutting && row.a.len() == 5 && tool["shape"] == "flat";
        if !pending.is_empty() {
            let last = &pending[pending.len() - 1];
            if rotary_flat
                && row.idx == last.idx + 1.0
                && last.n == row.n
                && last.owner == row.owner
                && last.b == row.a
                && pending.len() < 32
            {
                let pivot = floats(&d.d["rotary_axes"][row.n as usize]["pivot_mm"])?;
                let mut trial = pending.clone();
                trial.push(row.clone());
                let e = rotary_batch_error(d, &trial, tool, &pivot)?;
                if e <= tolerance / 4.0 {
                    pending = trial;
                    error = e;
                    continue;
                }
            }
            out.push((pending[0].idx - 1.0, joined(&pending), error));
            pending.clear();
        }
        let margin = if d.margins.is_some() && row.a.len() == 5 { d.margin(row.idx) } else { 0.0 };
        if rotary_flat {
            pending = vec![row.clone()];
            error = margin;
        } else {
            out.push((row.idx - 1.0, row.clone(), margin));
        }
    }
    if !pending.is_empty() {
        out.push((pending[0].idx - 1.0, joined(&pending), error));
    }
    Ok(out)
}

/// A segment to sweep: the row, the completed fraction of a rotary move and its path margin.
struct Trimmed {
    row: Row,
    fraction: f64,
    margin: f64,
}

fn complex_angle(u: (f64, f64), v: (f64, f64)) -> f64 {
    // arg(conj(u) * v)
    let re = u.0 * v.0 + u.1 * v.1;
    let im = u.0 * v.1 - u.1 * v.0;
    im.atan2(re)
}

/// Native NC arcs are sampled in the machine trace. Join samples from the same pass back onto
/// their actual circle before building the B-rep.
fn trim_segments(d: &Descriptor, step: f64, tolerance: f64) -> R<Vec<Trimmed>> {
    let mut out = Vec::new();
    let mut pending: Option<Row> = None;
    let mut sweep = 0.0;
    for (start, mut r, margin) in sweep_segments(d, tolerance)? {
        if start >= step {
            break;
        }
        if r.a.len() == 5 {
            if let Some(p) = pending.take() {
                out.push(Trimmed { row: p, fraction: 1.0, margin: 0.0 });
            }
            let fraction = ((step - start) / (r.idx - start)).min(1.0);
            out.push(Trimmed { row: r, fraction, margin });
            continue;
        }
        let center = d.tool(r.n)?.get("arc_center").map(floats).transpose()?;
        let circular = |r: &Row| r.cutting && r.a[2] == r.b[2] && r.a[..2] != r.b[..2];
        if r.idx > step {
            let fraction = step - (r.idx - 1.0);
            if let (Some(c), true) = (&center, circular(&r)) {
                let u = (r.a[0] - c[0], r.a[1] - c[1]);
                let v = (r.b[0] - c[0], r.b[1] - c[1]);
                let theta = fraction * complex_angle(u, v);
                let (s, cs) = theta.sin_cos();
                let point = (u.0 * cs - u.1 * s, u.0 * s + u.1 * cs);
                r.b = vec![c[0] + point.0, c[1] + point.1, r.a[2]];
            } else {
                r.b = r.a.iter().zip(&r.b).map(|(p, q)| p + fraction * (q - p)).collect();
            }
        }
        if let (Some(c), true) = (&center, circular(&r)) {
            let u = (r.a[0] - c[0], r.a[1] - c[1]);
            let v = (r.b[0] - c[0], r.b[1] - c[1]);
            let angle = complex_angle(u, v);
            if let Some(p) = pending.as_mut() {
                if p.n == r.n && p.owner == r.owner && p.b == r.a && angle * sweep > 0.0 && (sweep + angle).abs() <= PI / 2.0 + 1e-10 {
                    p.idx = r.idx;
                    p.b = r.b.clone();
                    sweep += angle;
                    continue;
                }
            }
            if let Some(p) = pending.take() {
                out.push(Trimmed { row: p, fraction: 1.0, margin: 0.0 });
            }
            pending = Some(r);
            sweep = angle;
        } else {
            if let Some(p) = pending.take() {
                out.push(Trimmed { row: p, fraction: 1.0, margin: 0.0 });
            }
            out.push(Trimmed { row: r, fraction: 1.0, margin: 0.0 });
        }
    }
    if let Some(p) = pending {
        out.push(Trimmed { row: p, fraction: 1.0, margin: 0.0 });
    }
    Ok(out)
}

/// The material frame of a trace step: its matrix (or none) and the blank box in cutter
/// coordinates.
struct Frames {
    frames: Vec<Value>,
    lo: V,
    hi: V,
    cache: HashMap<String, (Option<Mat>, V, V)>,
}

impl Frames {
    fn at(&mut self, step: f64) -> R<(String, Option<Mat>, V, V)> {
        let key = self.frames.get(step as usize).cloned().unwrap_or(Value::Null);
        let empty = key.as_array().is_none_or(Vec::is_empty);
        let text = if empty { String::new() } else { key.to_string() };
        if let Some((m, lo, hi)) = self.cache.get(&text) {
            return Ok((text, *m, *lo, *hi));
        }
        let value = if empty {
            (None, self.lo, self.hi)
        } else {
            let matrix = Mat::rows(&key)?;
            // Invert the rigid transform to cull against a box in cutter coordinates.
            let invert = matrix.inverse()?;
            let (lo, hi) = (self.lo, self.hi);
            let mut low = [f64::INFINITY; 3];
            let mut high = [f64::NEG_INFINITY; 3];
            for x in [lo[0], hi[0]] {
                for y in [lo[1], hi[1]] {
                    for z in [lo[2], hi[2]] {
                        let p = invert.apply([x, y, z]);
                        for i in 0..3 {
                            low[i] = low[i].min(p[i]);
                            high[i] = high[i].max(p[i]);
                        }
                    }
                }
            }
            (Some(matrix), low, high)
        };
        self.cache.insert(text.clone(), value);
        Ok((text, value.0, value.1, value.2))
    }
}

fn table_inverse(q: &[f64]) -> Mat {
    Mat::rotation(Z, -q[4]).then(&Mat::rotation([1.0, 0.0, 0.0], -q[3]))
}

fn crosses_blank(points: &[V], pad: &[f64; 3], lo: V, hi: V) -> bool {
    (0..3).all(|i| {
        points.iter().map(|p| p[i]).fold(f64::INFINITY, f64::min) - pad[i] < hi[i]
            && points.iter().map(|p| p[i]).fold(f64::NEG_INFINITY, f64::max) + pad[i] > lo[i]
    })
}

struct Rotary {
    inner: Vec<Shape>,
    outer: Vec<Shape>,
    error: f64,
    count: usize,
    allowance: f64,
}

/// Enclose the moving cutter between two unions of analytic solids.
#[allow(clippy::too_many_arguments)]
fn rotary_sweeps(
    a: &[f64],
    b: &[f64],
    tool: &Value,
    axes: &Value,
    lo: V,
    hi: V,
    tolerance: f64,
    available: i64,
    path_tolerance: f64,
    fraction: f64,
    extra: f64,
) -> R<Rotary> {
    let r = num(&tool["radius_mm"], "tool radius")?;
    let h = num(&tool["flute_mm"], "flute length")?;
    let ball = tool["shape"] == "ball";
    if ball && h < 2.0 * r {
        return Err("ball sweep requires effective flute length at least the ball diameter".into());
    }
    let mut height = if ball { h - r } else { h };
    let pivot = v3(&floats(&axes["pivot_mm"])?);
    let base = Mat::rows(&axes["base"])?;
    let base_origin = base.apply(ORIGIN);
    let delta: Vec<f64> = a.iter().zip(b).map(|(u, v)| v - u).collect();
    let (da, dc) = (delta[3].abs().to_radians(), delta[4].abs().to_radians());
    let turn = da + dc;
    let distance = length(v3(&delta));
    if !ball {
        let inverse_base = base.inverse()?;
        let mut corners = Vec::new();
        for x in [lo[0], hi[0]] {
            for y in [lo[1], hi[1]] {
                for z in [lo[2], hi[2]] {
                    corners.push(sub(inverse_base.apply([x, y, z]), pivot));
                }
            }
        }
        let mut zmax = f64::NEG_INFINITY;
        for q in [a, b] {
            let rotation = table_inverse(q).transposed();
            for p in &corners {
                zmax = zmax.max(rotation.linear(*p)[2] + pivot[2] - q[2]);
            }
        }
        // A projected stock corner can rise above its two endpoint heights by at most the
        // chord bound. Keep one sweep tolerance above stock so the lower envelope can still
        // cover its entire cutting height.
        let reach = corners.iter().map(|p| length(*p)).fold(0.0, f64::max);
        let clipped = zmax + reach * turn * turn / 8.0 + path_tolerance + tolerance;
        if clipped <= 0.0 {
            return Ok(Rotary { inner: vec![], outer: vec![], error: 0.0, count: 0, allowance: 0.0 });
        }
        height = height.min(clipped);
    }
    let offset = if ball { mul(Z, r) } else { ORIGIN };
    let arm = [a, b].iter().map(|q| length(sub(add(v3(q), offset), pivot))).fold(f64::NEG_INFINITY, f64::max);
    // The joint-linear inverse-rotation trajectory has second derivative at most
    // arm*turn² + 2*turn*distance. Its chord error shrinks quadratically.
    let chord = (arm * turn * turn + 2.0 * turn * distance) / 8.0;
    // A cylinder is axisymmetric. C rotates its axis only when A is tilted.
    let max_tilt = (((a[3] + b[3]) / 2.0).to_radians().sin().abs() + da / 2.0).min(1.0);
    let skew = height.hypot(r) * (da + dc * max_tilt) / 2.0;
    let numeric_pad = 1e-7 + path_tolerance;
    let budget = tolerance - numeric_pad;
    if budget <= 0.0 {
        return Err("rotary sweep tolerance must exceed the NC replay error".into());
    }
    let count = (((skew + (skew * skew + 4.0 * budget * chord).sqrt()) / (2.0 * budget)).ceil()).max(1.0) as usize;
    let completed = (fraction * count as f64).ceil() as usize;
    if completed as i64 > available {
        return Err(
            "rotary solid sweep exceeds subdivision budget; increase sweep tolerance or select an earlier step".into(),
        );
    }
    let sphere_error = chord / (count * count) as f64 + numeric_pad + extra;
    let error = sphere_error + skew / count as f64;
    let mut inner = Vec::new();
    let mut outer = Vec::new();
    let mut seen_heads: HashSet<[u64; 6]> = HashSet::new();
    let mut allowance = 0.0;
    let joint = |t: f64| -> Vec<f64> { a.iter().zip(&delta).map(|(u, d)| u + d * t).collect() };
    let center = |q: &[f64]| add(pivot, table_inverse(q).linear(sub(add(v3(q), offset), pivot)));
    let mut p0 = center(a);
    for j in 0..completed {
        let full_end = center(&joint((j + 1) as f64 / count as f64));
        let progress = (fraction * count as f64 - j as f64).min(1.0);
        let p1 = if progress == 1.0 { full_end } else { add(p0, mul(sub(full_end, p0), progress)) };
        let q = joint((j as f64 + 0.5) / count as f64);
        let rotation = table_inverse(&q);
        let normal = rotation.linear(Z);
        let world = [base.apply(p0), base.apply(p1)];
        let cylinder_points =
            [world[0], world[1], base.apply(add(p0, mul(normal, height))), base.apply(add(p1, mul(normal, height)))];
        let axis = sub(base.apply(normal), base_origin);
        let pad: [f64; 3] = std::array::from_fn(|i| (r + error) * (1.0 - axis[i] * axis[i]).max(0.0).sqrt() + error * axis[i].abs());
        if crosses_blank(&cylinder_points, &pad, lo, hi) {
            let local = rotation.transposed();
            let u = add(local.linear(sub(p0, pivot)), pivot);
            let v = add(local.linear(sub(p1, pivot)), pivot);
            let placement = Mat { r: rotation.r, t: sub(pivot, rotation.linear(pivot)) };
            let matrix = base.then(&placement).flat();
            allowance += cylinder_sweep_volume(u, v, r + error, height + 2.0 * error);
            allowance -= cylinder_sweep_volume(u, v, r - error, height - 2.0 * error);
            for (solids, pad) in [(&mut inner, -error), (&mut outer, error)] {
                if r + pad > EPS && height + 2.0 * pad > EPS {
                    let shift = mul(Z, pad);
                    let sweeps = if ball {
                        flat_sweep(sub(u, shift), sub(v, shift), r + pad, height + 2.0 * pad)?
                    } else {
                        vec![closed_flat_sweep(sub(u, shift), sub(v, shift), r + pad, height + 2.0 * pad)?]
                    };
                    for s in sweeps {
                        solids.push(s.transformed(&matrix)?);
                    }
                }
            }
        }
        if ball && crosses_blank(&world, &[r + sphere_error; 3], lo, hi) {
            let key = [
                world[0][0].to_bits(),
                world[0][1].to_bits(),
                world[0][2].to_bits(),
                world[1][0].to_bits(),
                world[1][1].to_bits(),
                world[1][2].to_bits(),
            ];
            if seen_heads.insert(key) {
                allowance += sphere_sweep_volume(world[0], world[1], r + sphere_error);
                allowance -= sphere_sweep_volume(world[0], world[1], r - sphere_error);
                for (solids, pad) in [(&mut inner, -sphere_error), (&mut outer, sphere_error)] {
                    if r + pad > EPS {
                        solids.extend(sphere_sweep(world[0], world[1], r + pad)?);
                    }
                }
            }
        }
        p0 = p1;
    }
    Ok(Rotary { inner, outer, error, count: completed, allowance: allowance.max(0.0) })
}

fn checked_cut(stock: &Shape, tools: &[&Shape], before: f64, volume_tolerance: f64) -> Option<Shape> {
    let result = stock.cut(tools).ok()?;
    let after = result.volume().ok()?;
    // A difference removes at most the tools' combined volume. Coincident seams (a cutter
    // starting tangent to an earlier cut's wall) can make OCCT drop the whole stock instead; that
    // result counts as failed, so the caller retries the operands or cuts the blank afresh.
    let reach: f64 = tools.iter().map(|t| t.volume().unwrap_or(f64::INFINITY)).sum();
    (result.is_valid() && after <= before + volume_tolerance && before - after <= reach + volume_tolerance).then_some(result)
}

/// The stock minus the tools, or None when no valid Boolean result was found.
fn incremental_cut(stock: &Shared, tools: &[Shared], before: f64, volume_tolerance: f64) -> Option<Shared> {
    if tools.is_empty() {
        return Some(stock.clone());
    }
    let refs: Vec<&Shape> = tools.iter().map(|t| &**t).collect();
    let result = checked_cut(stock, &refs, before, volume_tolerance);
    if result.is_some() || tools.len() == 1 {
        return result.map(Rc::new);
    }
    // The difference by a union also equals the sequence of differences. Retry one operand
    // at a time if their mutual seams made the batch fail.
    let mut stock = stock.clone();
    for tool in tools {
        let before = stock.volume().ok()?;
        stock = Rc::new(checked_cut(&stock, &[&**tool], before, volume_tolerance)?);
    }
    Some(stock)
}

fn shared(shapes: Vec<Shape>) -> Vec<Shared> {
    shapes.into_iter().map(Rc::new).collect()
}

/// Python's round(): half to even.
fn round_even(x: f64) -> i64 {
    let r = x.round();
    if (x - x.trunc()).abs() == 0.5 { (2.0 * (x / 2.0).round()) as i64 } else { r as i64 }
}

/// colorsys.hsv_to_rgb.
fn hsv(h: f64, s: f64, v: f64) -> [f64; 3] {
    let i = (h * 6.0).floor();
    let f = h * 6.0 - i;
    let (p, q, t) = (v * (1.0 - s), v * (1.0 - s * f), v * (1.0 - s * (1.0 - f)));
    match (i as i64).rem_euclid(6) {
        0 => [v, t, p],
        1 => [q, v, p],
        2 => [p, v, t],
        3 => [p, q, v],
        4 => [t, p, v],
        _ => [v, p, q],
    }
}

fn triangles_json(tris: &[[V; 3]]) -> Value {
    json!(tris)
}

pub fn run(d: &Value) -> R<Value> {
    run_inner(d).map_err(|e| format!("OCCT: ValueError: {e}"))
}

fn run_inner(d: &Value) -> R<Value> {
    let last = d["last_step"].as_f64().ok_or("invalid trace step")?.trunc();
    let step_value = &d["step"];
    let step = match step_value {
        Value::Number(n) => n.as_f64().filter(|s| (0.0..=last).contains(s)),
        _ => None,
    }
    .ok_or("invalid trace step")?;
    let tol = d["display_mm"].as_f64().filter(|t| t.is_finite() && (0.001..=2.0).contains(t))
        .ok_or("display chord tolerance must be between 0.001 and 2 mm")?;
    let sweep_mm = match d.get("sweep_mm") {
        None => Some(0.05),
        Some(Value::Number(n)) => n.as_f64().filter(|s| (0.001..=1.0).contains(s)),
        Some(_) => None,
    }
    .ok_or("rotary sweep tolerance must be between 0.001 and 1 mm")?;
    let bounds = d["bounds_mm"].as_array().filter(|b| b.len() == 2).ok_or("invalid stock bounds")?;
    let lo = v3(&floats(&bounds[0])?);
    let hi = v3(&floats(&bounds[1])?);
    let desc = Descriptor {
        d,
        rows: d["segments"].as_array().ok_or("invalid trace segments")?.iter().map(row).collect::<R<_>>()?,
        margins: d.get("path_tolerances_mm").filter(|m| !m.is_null()).map(floats).transpose()?.filter(|m| !m.is_empty()),
    };
    let mut frames = Frames {
        frames: d.get("frames").and_then(Value::as_array).cloned().unwrap_or_default(),
        lo,
        hi,
        cache: HashMap::new(),
    };
    let blank: Shared = Rc::new(Shape::make_box(lo, sub(hi, lo))?);
    let blank_volume = volume(&blank)?;
    let volume_tolerance = (blank_volume * 1e-8).max(1e-8);
    let mut stock = blank.clone();
    let mut owners: Vec<i64> = vec![-1; stock.count(Kind::Face)];
    let mut contacts: Vec<Value> = Vec::new();
    let mut prior_sweeps: Vec<Shared> = Vec::new();
    let mut outer_batches: Vec<Vec<Shared>> = Vec::new();
    let mut shell_volume = 0.0;
    let mut error: f64 = 0.0;
    let mut subdivisions: i64 = 0;
    let mut visited: HashSet<String> = HashSet::new();
    let trimmed = trim_segments(&desc, step, sweep_mm)?;
    let count = trimmed.len();
    for (k, Trimmed { row: seg, fraction, margin }) in trimmed.into_iter().enumerate() {
        axiscam::methods::report_progress("boolean", k as f64, count as f64);
        let tool = desc.tool(seg.n)?;
        let r = num(&tool["radius_mm"], "tool radius")?;
        let h = num(&tool["flute_mm"], "flute length")?;
        let rotary = seg.a.len() == 5;
        let before = volume(&stock)?;
        let tools: Vec<Shared>;
        let mut next_stock;
        if rotary {
            if tool["shape"] == "v" || tool["shape"] == "bull" || tool.get("neck_diameter_mm").is_some() {
                return Err("profiled cutter exact replay requires a fixed tool axis".into());
            }
            let axes = &d["rotary_axes"][seg.n as usize];
            let sweep = |extra: f64| {
                rotary_sweeps(&seg.a, &seg.b, tool, axes, lo, hi, sweep_mm, 4096 - subdivisions, margin, fraction, extra)
            };
            let mut found = sweep(0.0)?;
            let mut inner = shared(std::mem::take(&mut found.inner));
            next_stock = incremental_cut(&stock, &inner, before, volume_tolerance);
            if next_stock.is_none() && found.error + 1e-7 < sweep_mm {
                // Move the two envelopes away from coincident seams while staying within the
                // requested spatial error budget.
                let spare = sweep_mm - found.error;
                for share in [0.25, 0.5, 0.9] {
                    found = sweep(spare * share)?;
                    inner = shared(std::mem::take(&mut found.inner));
                    next_stock = incremental_cut(&stock, &inner, before, volume_tolerance);
                    if next_stock.is_some() {
                        break;
                    }
                }
            }
            if !found.outer.is_empty() {
                outer_batches.push(shared(std::mem::take(&mut found.outer)));
                shell_volume += found.allowance + volume_tolerance;
            }
            subdivisions += found.count as i64;
            error = error.max(found.error);
            tools = inner;
        } else {
            let (frame, matrix, local_lo, local_hi) = frames.at(seg.idx)?;
            let (a, b) = (&seg.a, &seg.b);
            if a[2].min(b[2]) >= local_hi[2] || a[2].max(b[2]) + h <= local_lo[2] {
                continue;
            }
            let arc = seg.cutting && tool.get("arc_center").is_some() && a[2] == b[2] && a[..2] != b[..2];
            if !arc && (0..2).any(|k| a[k].min(b[k]) - r >= local_hi[k] || a[k].max(b[k]) + r <= local_lo[k]) {
                continue;
            }
            let mut ends = [a.clone(), b.clone()];
            ends.sort_by(|x, y| x.partial_cmp(y).unwrap_or(std::cmp::Ordering::Equal));
            let key = json!([
                tool["shape"], r, h, tool["angle_deg"], tool.get("tip_radius_mm"), tool.get("end_radius_mm"),
                tool.get("corner_radius_mm"), tool.get("neck_diameter_mm"), tool.get("stickout_mm"),
                tool.get("sections"), if arc { tool["arc_center"].clone() } else { json!([]) }, frame, ends
            ])
            .to_string();
            if !visited.insert(key) {
                continue;
            }
            if let Some(diameter) = tool["neck_diameter_mm"].as_f64() {
                let mut neck = closed_flat_sweep(add(v3(a), mul(Z,h)), add(v3(b), mul(Z,h)),
                    diameter / 2.0, num(&tool["stickout_mm"], "stickout")? - h)?;
                if let Some(m) = matrix {
                    neck = neck.transformed(&m.flat())?;
                }
                if volume(&stock.common(&neck)?)? > volume_tolerance {
                    return Err(format!("T-slot neck intersects remaining stock at trace step {}", seg.idx));
                }
            }
            let mut solids = cutter(v3(a), v3(b), tool, arc)?;
            if let Some(m) = matrix {
                solids = solids.iter().map(|s| s.transformed(&m.flat())).collect::<R<_>>()?;
            }
            tools = shared(solids);
            next_stock = incremental_cut(&stock, &tools, before, volume_tolerance);
        }
        if tools.is_empty() {
            continue;
        }
        let next = match next_stock {
            Some(s) => s,
            None => {
                // Coincident seams can invalidate an incremental cut. Splitting the original
                // blank against all sweeps gives the same set difference.
                let all: Vec<&Shape> = prior_sweeps.iter().chain(&tools).map(|t| &**t).collect();
                Rc::new(blank.cut(&all).map_err(|e| format!("{e} at trace step {}", seg.idx))?)
            }
        };
        if !next.is_valid() {
            return Err(format!("invalid Boolean result at trace step {}", seg.idx as i64));
        }
        let removed = before - volume(&next)?;
        if removed < -volume_tolerance {
            return Err(format!("Boolean increased stock at trace step {}", seg.idx as i64));
        }
        // Re-cutting an existing boundary can change OCCT mass integration slightly. Keep the
        // previous stock if the reported change is negative.
        if removed <= 1e-10 {
            continue;
        }
        prior_sweeps.extend(tools.iter().cloned());
        if !rotary {
            outer_batches.push(tools.clone());
        }
        if !seg.cutting {
            contacts.push(json!(seg.idx as i64));
        }
        let previous = stock.faces()?;
        let mut identities: HashMap<i64, Vec<usize>> = HashMap::new();
        for (i, face) in previous.iter().enumerate() {
            identities.entry(face.hash()).or_default().push(i);
        }
        let owner = seg.owner as i64;
        let colored: Vec<(usize, Option<crate::brep::Bounds>)> =
            (0..previous.len()).filter(|&i| owners[i] != owner).map(|i| (i, previous[i].bounds())).collect();
        let mut next_owners = Vec::new();
        for f in next.faces()? {
            let mut old = identities
                .get(&f.hash())
                .and_then(|list| list.iter().find(|&&i| f.is_same(&previous[i])))
                .map(|&i| owners[i]);
            if old.is_none() {
                // A cut may trim an older face without changing its supporting surface.
                if let Some(bounds) = f.bounds() {
                    let area = f.area()?;
                    for (i, box_) in &colored {
                        if box_.is_some_and(|b| intersect(&b, &bounds))
                            && f.common(&previous[*i]).and_then(|c| c.area()).is_ok_and(|a| a >= area * (1.0 - 1e-7))
                        {
                            old = Some(owners[*i]);
                            break;
                        }
                    }
                }
            }
            next_owners.push(old.unwrap_or(owner));
        }
        owners = next_owners;
        stock = next;
        if solids_of(&stock) == 0 {
            break;
        }
    }
    let (target, state) = target_shape(d.get("cad").unwrap_or(&json!({})), &d["setup"])?;
    let mut faces = Vec::new();
    let mut ntri = 0;
    for (i, (f, owner)) in stock.faces()?.iter().zip(&owners).enumerate() {
        let triangles = preview(f, tol)?;
        ntri += triangles.len();
        if ntri > 200_000 {
            return Err("display mesh too large; increase display chord tolerance".into());
        }
        let color: Vec<i64> = if *owner < 0 {
            vec![146, 159, 161]
        } else {
            hsv((0.08 + *owner as f64 * 0.381966).rem_euclid(1.0), 0.60, 0.95).iter().map(|v| round_even(v * 255.0)).collect()
        };
        faces.push(json!({"id": format!("Face{}", i + 1), "surface": f.surface_type(),
            "triangles_mm": triangles_json(&triangles), "rgb": color, "pass_index": owner}));
    }
    let remaining = volume(&stock)?;
    let mut result = Map::new();
    result.insert("kernel".into(), json!("Open CASCADE B-rep"));
    result.insert("step".into(), step_value.clone());
    result.insert("last_step".into(), d["last_step"].clone());
    result.insert("bounds_mm".into(), d["bounds_mm"].clone());
    result.insert("bounds_source".into(), d["bounds_source"].clone());
    result.insert("stock_mm3".into(), json!(blank_volume));
    result.insert("remaining_mm3".into(), json!(remaining));
    result.insert("removed_mm3".into(), json!(blank_volume - remaining));
    result.insert("passes".into(), d["passes"].clone());
    result.insert("positioning_contact_steps".into(), json!(contacts));
    result.insert("target_status".into(), json!(state));
    result.insert("display_mm".into(), d["display_mm"].clone());
    result.insert("faces".into(), json!(faces));
    let mut bound_stock = stock.clone();
    let mut extra_volume = 0.0;
    if subdivisions > 0 || desc.rows.iter().any(|r| r.a.len() == 5) {
        let lower = blank_volume - remaining;
        let mut upper = lower;
        let mut bounds_method = "solid_difference";
        if shell_volume != 0.0 && solids_of(&stock) > 0 {
            let mut candidate = Some(blank.clone());
            for batch in &outer_batches {
                let Some(current) = candidate.as_ref() else { break };
                let before = volume(current)?;
                candidate = incremental_cut(current, batch, before, volume_tolerance);
                if candidate.as_ref().is_none_or(|s| solids_of(s) == 0) {
                    break;
                }
            }
            match candidate {
                Some(s) if volume(&s)? <= remaining + volume_tolerance => {
                    upper = blank_volume - volume(&s)?;
                    bound_stock = s;
                }
                _ => {
                    // The excess of a union of outer sweeps over the paired inner union is
                    // bounded by the sum of the individual shell volumes.
                    extra_volume = remaining.min(shell_volume);
                    upper = lower + extra_volume;
                    bounds_method = "analytic_shell_volume";
                }
            }
        }
        result.insert("rotary_sweep".into(), json!({"tolerance_mm": sweep_mm, "error_mm": error,
            "removed_mm3_range": [lower, lower.max(upper)], "subdivisions": subdivisions,
            "bounds_method": bounds_method}));
    }
    if step == 0.0 {
        // The viewer needs the sequence only once, including air cuts and repeats.
        let mut samples = Vec::new();
        for r in &desc.rows {
            if !r.cutting || (r.a.len() == 3 && r.a[2].min(r.b[2]) >= frames.at(r.idx)?.3[2]) {
                continue;
            }
            let len = r.a[..3].iter().zip(&r.b[..3]).map(|(p, q)| (q - p).abs()).fold(0.0, f64::max);
            let turning: f64 = r.a[3..].iter().zip(&r.b[3..]).map(|(p, q)| (q - p).abs()).sum();
            let radius = num(&desc.tool(r.n)?["radius_mm"], "tool radius")?;
            let count = (turning / 5.0).max(len / radius.max(1.0)).ceil().clamp(1.0, 8.0) as usize;
            samples.extend((1..=count).map(|j| json!(r.idx - 1.0 + j as f64 / count as f64)));
        }
        result.insert("playback_steps".into(), json!(samples));
    }
    if let Some(target) = target {
        let describe = |s: &Shape| {
            format!("{} solids, {}, {:.3} mm3", solids_of(s), if s.is_valid() { "valid" } else { "invalid" },
                s.volume().unwrap_or(0.0))
        };
        let compared = stock.cut(&[&target]).and_then(|excess| Ok((excess, target.cut(&[&stock])?)));
        let (excess, missing) = compared.map_err(|e| {
            format!("cannot compare the stock with the CAD target: {e} (stock {}; target {})", describe(&stock), describe(&target))
        })?;
        let target_in_blank = volume(&blank.common(&target)?)?;
        let residual = volume(&excess)?;
        let missing_mm3 = volume(&missing)?;
        let gouge = (target_in_blank - volume(&stock.common(&target)?)?).max(0.0);
        result.insert("residual_mm3".into(), json!(residual));
        result.insert("missing_mm3".into(), json!(missing_mm3));
        result.insert("gouge_mm3".into(), json!(gouge));
        result.insert("residual_triangles".into(), triangles_json(&preview(&excess, tol)?));
        result.insert("missing_triangles".into(), triangles_json(&preview(&missing, tol)?));
        if let Some(rotary) = result.get_mut("rotary_sweep") {
            let (min_excess, max_missing, max_gouge) = if extra_volume != 0.0 {
                (
                    (residual - extra_volume).max(0.0),
                    volume(&target)?.min(missing_mm3 + extra_volume),
                    target_in_blank.min(gouge + extra_volume),
                )
            } else if !Rc::ptr_eq(&bound_stock, &stock) {
                (
                    volume(&bound_stock.cut(&[&target])?)?,
                    volume(&target.cut(&[&bound_stock])?)?,
                    (target_in_blank - volume(&bound_stock.common(&target)?)?).max(0.0),
                )
            } else {
                (residual, missing_mm3, gouge)
            };
            rotary["residual_mm3_range"] = json!([min_excess.min(residual), residual]);
            rotary["missing_mm3_range"] = json!([missing_mm3, max_missing.max(missing_mm3)]);
            rotary["gouge_mm3_range"] = json!([gouge, max_gouge.max(gouge)]);
        }
    }
    Ok(Value::Object(result))
}
