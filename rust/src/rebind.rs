//! CAD rebind comparison in the linked Open CASCADE: a port of `axiscam/cad_rebind_worker.py`.
//!
//! Selected faces and edges of the previous revision are matched to the current revision by
//! surface or curve type, bounds, area or length, orientation and trimmed B-rep coverage.

use crate::brep::{Bounds, Shape};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};

const DISTANCE_MM: f64 = 1e-6;
const MAX_BYTES: usize = 32 * 1024 * 1024;

type R<T> = Result<T, String>;

fn fail(message: &str) -> String {
    format!("OCCT: ValueError: {message}")
}

fn positioned(shape: Shape, placement: Option<&Value>) -> R<Shape> {
    let Some(placement) = placement.filter(|p| !p.is_null()) else {
        return Ok(shape);
    };
    let invalid = || fail("invalid CAD placement");
    let number = |v: &Value| v.as_f64().filter(|x| x.is_finite() && (v.is_i64() || v.is_u64() || v.is_f64()));
    let rows = placement.get("rotation").and_then(Value::as_array).filter(|r| r.len() == 3).ok_or_else(invalid)?;
    let mut rotation = [[0.0; 3]; 3];
    for (i, row) in rows.iter().enumerate() {
        let row = row.as_array().filter(|r| r.len() == 3).ok_or_else(invalid)?;
        for (j, v) in row.iter().enumerate() {
            rotation[i][j] = number(v).ok_or_else(invalid)?;
        }
    }
    let shift = placement.get("offset_mm").and_then(Value::as_array).filter(|r| r.len() == 3).ok_or_else(invalid)?;
    let mut offset = [0.0; 3];
    for (i, v) in shift.iter().enumerate() {
        offset[i] = number(v).ok_or_else(invalid)?;
    }
    for i in 0..3 {
        for j in 0..3 {
            let dot: f64 = (0..3).map(|k| rotation[i][k] * rotation[j][k]).sum();
            if (dot - (i == j) as u8 as f64).abs() > 1e-8 {
                return Err(fail("CAD placement requires orthonormal axes"));
            }
        }
    }
    let r = &rotation;
    let det = r[0][0] * (r[1][1] * r[2][2] - r[1][2] * r[2][1]) - r[0][1] * (r[1][0] * r[2][2] - r[1][2] * r[2][0])
        + r[0][2] * (r[1][0] * r[2][1] - r[1][1] * r[2][0]);
    if det < 0.0 {
        return Err(fail("CAD placement must preserve orientation"));
    }
    let mut m = [0.0; 12];
    for i in 0..3 {
        m[4 * i..4 * i + 3].copy_from_slice(&rotation[i]);
        m[4 * i + 3] = offset[i];
    }
    shape.transformed(&m)
}

/// Removes a temporary folder however the comparison ends.
struct Scratch(std::path::PathBuf);
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn read(revision: Option<&Value>, folder: &std::path::Path, name: &str) -> R<Shape> {
    let revision = revision.filter(|r| r.is_object()).ok_or_else(|| fail("provide both CAD revisions"))?;
    let iges = match revision.get("kind").and_then(Value::as_str) {
        Some("step_topology") => false,
        Some("iges_topology") => true,
        _ => return Err(fail("CAD comparison requires both original STEP or IGES files")),
    };
    let encoded = revision
        .get("exchange_base64")
        .and_then(Value::as_str)
        .filter(|s| s.len() <= 4 * ((MAX_BYTES + 2) / 3))
        .ok_or_else(|| fail("CAD comparison requires both original STEP or IGES files"))?;
    let data = axiscam::stl::base64_decode(encoded).map_err(|_| fail("invalid base64 CAD exchange file"))?;
    if data.is_empty()
        || data.len() > MAX_BYTES
        || Some(axiscam::stl::sha256_hex(&data).as_str()) != revision.get("sha256").and_then(Value::as_str)
    {
        return Err(fail("CAD comparison revision hash mismatch"));
    }
    let path = folder.join(format!("{name}.{}", if iges { "igs" } else { "step" }));
    std::fs::write(&path, &data).map_err(|e| e.to_string())?;
    let shape = Shape::read(&path, iges).map_err(|_| fail("cannot read original CAD for comparison"))?;
    positioned(shape, revision.get("exchange_placement"))
}

fn distance(a: [f64; 3], b: [f64; 3]) -> f64 {
    ((a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2) + (a[2] - b[2]).powi(2)).sqrt()
}

/// The machining edge reader uses the curve direction when discretising.
fn same_edge_direction(a: &Shape, b: &Shape) -> R<bool> {
    let (p, q) = (a.edge_points(7)?, b.edge_points(7)?);
    Ok(p.len() == q.len() && p.iter().zip(&q).all(|(x, y)| distance(*x, *y) <= DISTANCE_MM))
}

/// The worker samples the middle of the parameter range first, and since FreeCAD's normals are
/// unit vectors its length guard always passes: that first sample decides.
fn same_face_normal(a: &Shape, b: &Shape) -> R<bool> {
    let [u0, u1, v0, v1] = a.uv_bounds()?;
    let (u, v) = (u0 + (u1 - u0) * 0.5, v0 + (v1 - v0) * 0.5);
    let (point, left) = a.face_point(u, v)?;
    let (p, q) = b.surface_parameter(point)?;
    let (other, right) = b.face_point(p, q)?;
    if distance(point, other) > DISTANCE_MM {
        return Ok(false);
    }
    let length = |n: [f64; 3]| (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt();
    let (l, r) = (length(left), length(right));
    let dot = left[0] * right[0] + left[1] * right[1] + left[2] * right[2];
    Ok(l > 0.0 && r > 0.0 && dot / (l * r) >= 1.0 - 1e-8)
}

struct Attributes {
    kind: String,
    bounds: Bounds,
    measure: f64,
}

fn attributes(shape: &Shape, face: bool) -> R<Option<Attributes>> {
    if !face && shape.is_degenerated() {
        return Ok(None);
    }
    let kind = if face { shape.surface_type() } else { shape.curve_type() };
    let bounds = shape.bounds().ok_or_else(|| fail("cannot bound a CAD entity"))?;
    let measure = if face { shape.area()? } else { shape.length()? };
    Ok(Some(Attributes { kind, bounds, measure }))
}

fn covers(a: &Shape, b: &Shape, measure: f64, face: bool) -> bool {
    let tolerance = 1e-10f64.max(measure * 1e-9);
    let check = || -> R<bool> {
        let oriented = if face { same_face_normal(a, b)? } else { same_edge_direction(a, b)? };
        if !oriented {
            return Ok(false);
        }
        let common = a.common(b)?;
        let covered = if face { common.area()? } else { common.length()? };
        Ok((covered - measure).abs() <= tolerance)
    };
    check().unwrap_or(false)
}

fn valid_id(value: &str, prefix: &str) -> bool {
    value.strip_prefix(prefix).is_some_and(|digits| {
        (1..=6).contains(&digits.len())
            && digits.bytes().all(|c| c.is_ascii_digit())
            && !digits.starts_with('0')
    })
}

struct Candidate {
    start: f64,
    index: usize,
    bounds: Bounds,
    measure: f64,
}

fn matches(source: &[Shape], target: &[Shape], ids: Option<&Value>, face: bool) -> R<Value> {
    let prefix = if face { "Face" } else { "Edge" };
    let ids = ids
        .and_then(Value::as_array)
        .filter(|ids| ids.len() <= 100_000)
        .ok_or_else(|| fail("invalid CAD entity IDs"))?;
    let mut names = Vec::with_capacity(ids.len());
    for value in ids {
        match value.as_str() {
            Some(name) if valid_id(name, prefix) => names.push(name),
            _ => return Err(fail("invalid CAD entity IDs")),
        }
    }
    if names.is_empty() {
        return Ok(json!({}));
    }
    let mut groups: HashMap<String, Vec<Candidate>> = HashMap::new();
    for (i, shape) in target.iter().enumerate() {
        if i % 16 == 0 {
            axiscam::methods::report_progress("compare", i as f64, target.len() as f64);
        }
        if let Some(attr) = attributes(shape, face)? {
            if attr.measure > 0.0 {
                groups.entry(attr.kind).or_default().push(Candidate {
                    start: attr.bounds[0],
                    index: i + 1,
                    bounds: attr.bounds,
                    measure: attr.measure,
                });
            }
        }
    }
    for group in groups.values_mut() {
        group.sort_by(|a, b| a.start.total_cmp(&b.start));
    }
    let mut report = Map::new();
    let mut used: BTreeMap<String, Vec<&str>> = BTreeMap::new();
    let mut seen = std::collections::HashSet::new();
    for name in names.into_iter().filter(|name| seen.insert(*name)) {
        let index: usize = name[prefix.len()..].parse::<usize>().unwrap() - 1;
        let attr = match source.get(index) {
            Some(shape) => attributes(shape, face)?.filter(|a| a.measure > 0.0),
            None => None,
        };
        let Some(attr) = attr else {
            report.insert(name.into(), json!({"status":"changed"}));
            continue;
        };
        let group = groups.get(&attr.kind).map(Vec::as_slice).unwrap_or(&[]);
        let lo = group.partition_point(|c| c.start < attr.bounds[0] - DISTANCE_MM);
        let hi = group.partition_point(|c| c.start <= attr.bounds[0] + DISTANCE_MM);
        let mut found = Vec::new();
        for candidate in &group[lo..hi.max(lo)] {
            if (attr.measure - candidate.measure).abs() <= 1e-10f64.max(attr.measure * 1e-9)
                && attr.bounds.iter().zip(&candidate.bounds).all(|(x, y)| (x - y).abs() <= DISTANCE_MM)
                && covers(&source[index], &target[candidate.index - 1], attr.measure, face)
            {
                found.push(format!("{prefix}{}", candidate.index));
                if found.len() > 1 {
                    break;
                }
            }
        }
        if found.len() == 1 {
            report.insert(name.into(), json!({"status":"matched","id":found[0]}));
            used.entry(found.swap_remove(0)).or_default().push(name);
        } else {
            report.insert(name.into(), json!({"status": if found.is_empty() { "changed" } else { "ambiguous" }}));
        }
    }
    for names in used.values().filter(|names| names.len() > 1) {
        for name in names {
            report.insert((*name).into(), json!({"status":"ambiguous"}));
        }
    }
    Ok(Value::Object(report))
}

/// Compares the selected faces and edges of two prepared revisions.
pub fn compare(descriptor: &Value) -> R<Value> {
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let folder = Scratch(std::env::temp_dir().join(format!("open-jcam-rebind-{}-{stamp}", std::process::id())));
    std::fs::create_dir_all(&folder.0).map_err(|e| e.to_string())?;
    use axiscam::methods::{progress_span, report_progress};
    report_progress("cad-read", 0.0, 1.0);
    let previous = progress_span(0.0, 0.3, || read(descriptor.get("previous"), &folder.0, "previous"))?;
    let current = progress_span(0.3, 0.6, || read(descriptor.get("current"), &folder.0, "current"))?;
    let empty = json!([]);
    let ids = |key: &str| descriptor.get(key).or(Some(&empty));
    let faces = progress_span(0.6, 0.9, || matches(&previous.faces()?, &current.faces()?, ids("faces"), true))?;
    let edges = progress_span(0.9, 1.0, || matches(&previous.edges()?, &current.edges()?, ids("edges"), false))?;
    Ok(json!({"faces": faces, "edges": edges}))
}
