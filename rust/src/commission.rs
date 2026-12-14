//! Machine commissioning records (SDD §12 G6): the measurements taken on a real machine (X03)
//! turn a machine profile into the one that machine has, and the dry run and test cut made with
//! that profile are tied to it through the revision library.
//!
//! A record names a saved or inline machine profile and carries the controller identity, axis
//! direction checks, measured travel, rotary centre probe points, work zero checks (A06), OEM
//! M codes and I/O (A13), measured tool offsets, and the dry runs and test cuts. Each item is
//! reported as pass, fail or missing; the machine is commissioned when every item passes.

use crate::{machine_library, trace_store};
use axiscam::asset_store;
use serde_json::{json, Map, Value};

type Result<T> = std::result::Result<T, String>;

const AXES: [&str; 5] = ["X", "Y", "Z", "A", "C"];
const FIELDS: [&str; 15] = [
    "kind", "version", "profile", "profile_id", "controller", "date", "measured_by", "axes", "travel",
    "pivot", "zero_pose", "macros", "tool_offsets", "bodies", "runs",
];

/// The axes a machine model moves, as indices into the five-axis limit and park arrays.
fn model_axes(model: &str) -> Result<Vec<usize>> {
    Ok(match model {
        "xyz" => vec![0, 1, 2],
        "xyza" => vec![0, 1, 2, 3],
        "xyzac" => vec![0, 1, 2, 3, 4],
        "xyzc" => vec![0, 1, 2, 4],
        _ => return Err("unknown machine model".into()),
    })
}

fn number(v: &Value, what: &str) -> Result<f64> {
    v.as_f64().filter(|v| v.is_finite()).ok_or_else(|| format!("{what} must be a number"))
}

fn point(v: &Value, what: &str) -> Result<[f64; 3]> {
    let list = v.as_array().filter(|a| a.len() == 3).ok_or_else(|| format!("{what} must be three numbers"))?;
    Ok([number(&list[0], what)?, number(&list[1], what)?, number(&list[2], what)?])
}

struct Checks(Vec<Value>);
impl Checks {
    fn add(&mut self, id: &str, status: &str, detail: impl Into<String>, data: Value) {
        let mut entry = json!({"id": id, "status": status, "detail": detail.into()});
        if !data.is_null() {
            entry["data"] = data;
        }
        self.0.push(entry);
    }
}

/// A circle fitted to probe points on one rotary axis, as the calibrate recipe fits it:
/// [centre in the axis plane, centre, residual].
fn fit_axis(points: &[[f64; 3]], axis: char, tol: f64) -> Result<[f64; 3]> {
    if points.len() < 3 {
        return Err("three noncollinear measurements required".into());
    }
    let (i, j, k) = if axis == 'A' { (1, 2, 0) } else { (0, 1, 2) };
    let p = points[0];
    let (mut xx, mut xy, mut yy, mut bx, mut by) = (0.0, 0.0, 0.0, 0.0, 0.0);
    for q in &points[1..] {
        let (x, y) = (q[i] - p[i], q[j] - p[j]);
        let z = (x * x + y * y) / 2.0;
        xx += x * x;
        xy += x * y;
        yy += y * y;
        bx += x * z;
        by += y * z;
    }
    let det = xx * yy - xy * xy;
    if det <= 1e-8 * (xx + yy).powi(2) {
        return Err("insufficient angular spread".into());
    }
    let cx = p[i] + (bx * yy - by * xy) / det;
    let cy = p[j] + (by * xx - bx * xy) / det;
    let radius = (cx - p[i]).hypot(cy - p[j]);
    if radius <= tol {
        return Err("probe radius too small".into());
    }
    let error = points
        .iter()
        .map(|q| (radius - (q[i] - cx).hypot(q[j] - cy)).abs().max((q[k] - p[k]).abs()))
        .fold(0.0, f64::max);
    if error > tol {
        return Err(format!("rotary calibration residual {error:.4} mm exceeds {tol} mm"));
    }
    Ok([cx, cy, error])
}

fn probe_points(v: &Value, what: &str) -> Result<Vec<[f64; 3]>> {
    let list = v.as_array().filter(|a| (3..=256).contains(&a.len())).ok_or_else(|| format!("{what} needs 3 to 256 points"))?;
    list.iter().map(|p| point(p, what)).collect()
}

/// The rotary centre from probe points: both axes for XYZAC (sharing Y), one for XYZA or XYZC,
/// with the coordinate the axis does not fix kept from the profile.
fn pivot(model: &str, data: &Value, current: [f64; 3]) -> Result<([f64; 3], f64)> {
    let tol = number(&data["tolerance_mm"], "pivot tolerance_mm")?;
    if !(1e-6..=10.0).contains(&tol) {
        return Err("pivot tolerance_mm must be 0.000001 to 10".into());
    }
    let a = || -> Result<[f64; 3]> { fit_axis(&probe_points(&data["a_points"], "a_points")?, 'A', tol) };
    let c = || -> Result<[f64; 3]> { fit_axis(&probe_points(&data["c_points"], "c_points")?, 'C', tol) };
    Ok(match model {
        "xyza" => {
            let a = a()?;
            ([current[0], a[0], a[1]], a[2])
        }
        "xyzc" => {
            let c = c()?;
            ([c[0], c[1], current[2]], c[2])
        }
        _ => {
            let (a, c) = (a()?, c()?);
            let shared = (a[0] - c[1]).abs();
            if shared > tol {
                return Err(format!("rotary axes do not share a pivot: Y differs by {shared:.4} mm"));
            }
            ([c[0], (a[0] + c[1]) / 2.0, a[1]], a[2].max(c[2]).max(shared))
        }
    })
}

fn base_profile(record: &Value) -> Result<Value> {
    match (record.get("profile").filter(|v| !v.is_null()), record.get("profile_id").filter(|v| !v.is_null())) {
        (Some(profile), None) => Ok(profile.clone()),
        (None, Some(id)) => {
            let id = id.as_str().ok_or("profile_id must be a string")?;
            let library = machine_library::read().map_err(refusal)?;
            library["profiles"]
                .as_array()
                .and_then(|list| list.iter().find(|p| p["id"] == id))
                .cloned()
                .ok_or_else(|| format!("machine profile {id} is not in the machine library"))
        }
        _ => Err("provide exactly one of profile or profile_id".into()),
    }
}

fn refusal(e: machine_library::Refusal) -> String {
    match e {
        machine_library::Refusal::Conflict(m) | machine_library::Refusal::Invalid(m) => m,
    }
}

/// Whether a traced project was posted for this machine: the settings commissioning measures.
fn same_machine(posted: &Value, machine: &Value) -> Vec<&'static str> {
    ["model", "limits", "pivot_mm", "macros", "bodies"]
        .into_iter()
        .filter(|k| !close_value(&posted[*k], &machine[*k]))
        .collect()
}

fn close_value(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => (x.as_f64().unwrap() - y.as_f64().unwrap()).abs() <= 1e-9,
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(p, q)| close_value(p, q)),
        _ => a == b,
    }
}

/// Checks a commissioning record and returns the measured profile, the tool library update and
/// the status of every item. Nothing is saved unless `save` is set and no item fails.
pub fn commission(record: &Value, save: bool) -> Result<Value> {
    let fields = record.as_object().ok_or("a commissioning record must be a JSON object")?;
    if record["kind"] != "commissioning_record" || record["version"] != 1 {
        return Err("expected a commissioning_record of version 1".into());
    }
    if let Some(key) = fields.keys().find(|k| !FIELDS.contains(&k.as_str())) {
        return Err(format!("unknown commissioning field {key}"));
    }
    let mut profile = base_profile(record)?;
    if profile["kind"] != "machine_profile" || profile["version"] != 1 || !profile["machine"].is_object() {
        return Err("the base profile must be a machine_profile of version 1".into());
    }
    let post = profile["post"].as_str().ok_or("the machine profile has no post")?.to_owned();
    let model = profile["machine"]["model"].as_str().ok_or("the machine profile has no model")?.to_owned();
    let moved = model_axes(&model)?;
    let rotary = model != "xyz";
    let mut checks = Checks(Vec::new());

    // The controller: the dialect the profile posts and the version the OEM settings belong to.
    match record.get("controller").filter(|v| !v.is_null()) {
        None => checks.add("controller", "missing", "controller family, model and version are not recorded", Value::Null),
        Some(c) => {
            let text = |k: &str| c[k].as_str().map(str::trim).filter(|s| !s.is_empty());
            match (text("family"), text("model"), text("version")) {
                (Some(family), Some(_), Some(_)) if family == post => {
                    checks.add("controller", "pass", format!("{family} controller with the {post} post"), c.clone())
                }
                (Some(family), Some(_), Some(_)) => checks.add(
                    "controller",
                    "fail",
                    format!("the controller family {family} does not match the profile's {post} post"),
                    c.clone(),
                ),
                _ => return Err("controller needs family, model and version".into()),
            }
        }
    }

    // Axis direction: a commanded move and the move a dial or scale observed.
    match record.get("axes").filter(|v| !v.is_null()) {
        None => checks.add("axis_direction", "missing", "no axis direction checks", Value::Null),
        Some(list) => {
            let list = list.as_array().ok_or("axes must be a list")?;
            let mut seen = [false; 5];
            let mut wrong = Vec::new();
            for entry in list {
                let name = entry["axis"].as_str().ok_or("each axis check names its axis")?;
                let index = AXES.iter().position(|a| *a == name).filter(|i| moved.contains(i))
                    .ok_or_else(|| format!("axis {name} is not an axis of the {model} machine"))?;
                let commanded = number(&entry["commanded"], "commanded")?;
                let observed = number(&entry["observed"], "observed")?;
                let tol = number(&entry["tolerance"], "tolerance")?;
                if commanded == 0.0 || tol <= 0.0 {
                    return Err(format!("axis {name}: the commanded move and tolerance must be nonzero"));
                }
                seen[index] = true;
                if commanded.signum() != observed.signum() {
                    wrong.push(format!("{name} moves opposite to the command"));
                } else if (observed - commanded).abs() > tol {
                    wrong.push(format!("{name} moved {observed} for {commanded} (tolerance {tol})"));
                }
            }
            let absent: Vec<_> = moved.iter().filter(|i| !seen[**i]).map(|i| AXES[*i]).collect();
            if !wrong.is_empty() {
                checks.add("axis_direction", "fail", wrong.join("; "), Value::Null);
            } else if !absent.is_empty() {
                checks.add("axis_direction", "missing", format!("no check for {}", absent.join(", ")), Value::Null);
            } else {
                checks.add("axis_direction", "pass", "every axis moves as commanded", Value::Null);
            }
        }
    }

    // Travel: the measured soft limits replace the profile's.
    match record.get("travel").filter(|v| !v.is_null()) {
        None => checks.add("travel", "missing", "no measured travel", Value::Null),
        Some(travel) => {
            let travel = travel.as_object().ok_or("travel maps axes to [min, max]")?;
            let mut limits = profile["machine"]["limits"].clone();
            for (name, range) in travel {
                let index = AXES.iter().position(|a| a == name).filter(|i| moved.contains(i))
                    .ok_or_else(|| format!("axis {name} is not an axis of the {model} machine"))?;
                let pair = point_pair(range, name)?;
                limits[index] = json!(pair);
            }
            profile["machine"]["limits"] = limits;
            let park = &profile["machine"]["park"];
            let outside: Vec<_> = moved
                .iter()
                .filter(|i| {
                    let (lo, hi) = (profile["machine"]["limits"][**i][0].as_f64(), profile["machine"]["limits"][**i][1].as_f64());
                    let p = park[**i].as_f64();
                    !matches!((lo, hi, p), (Some(lo), Some(hi), Some(p)) if lo <= p && p <= hi)
                })
                .map(|i| AXES[*i])
                .collect();
            let absent: Vec<_> = moved.iter().filter(|i| !travel.contains_key(AXES[**i])).map(|i| AXES[*i]).collect();
            if !outside.is_empty() {
                checks.add("travel", "fail", format!("the park position lies outside the measured travel of {}", outside.join(", ")), Value::Null);
            } else if !absent.is_empty() {
                checks.add("travel", "missing", format!("no measured travel for {}", absent.join(", ")), Value::Null);
            } else {
                checks.add("travel", "pass", "measured travel replaces the profile limits", json!(profile["machine"]["limits"]));
            }
        }
    }

    // The rotary centre.
    if rotary {
        match record.get("pivot").filter(|v| !v.is_null()) {
            None => checks.add("pivot", "missing", "no rotary centre probe points", Value::Null),
            Some(data) => {
                let current = point(&profile["machine"]["pivot_mm"], "pivot_mm")?;
                match pivot(&model, data, current) {
                    Ok((centre, residual)) => {
                        profile["machine"]["pivot_mm"] = json!(centre);
                        checks.add("pivot", "pass", format!("rotary centre fitted, residual {residual:.4} mm"),
                            json!({"pivot_mm": centre, "max_residual_mm": residual}));
                    }
                    Err(e) => checks.add("pivot", "fail", e, Value::Null),
                }
            }
        }
    }

    // Work zero and pose (A06): the probed zero of each work offset against the expected one.
    match record.get("zero_pose").filter(|v| !v.is_null()) {
        None => checks.add("zero_pose", "missing", "no work zero checks", Value::Null),
        Some(list) => {
            let list = list.as_array().filter(|l| !l.is_empty()).ok_or("zero_pose lists at least one work offset")?;
            let mut worst = Vec::new();
            let mut wrong = Vec::new();
            for entry in list {
                let wcs = entry["wcs"].as_str().filter(|s| !s.is_empty()).ok_or("each zero check names its work offset")?;
                let (e, m) = (point(&entry["expected_mm"], "expected_mm")?, point(&entry["measured_mm"], "measured_mm")?);
                let tol = number(&entry["tolerance_mm"], "tolerance_mm")?;
                let error = (0..3).map(|k| (e[k] - m[k]).abs()).fold(0.0, f64::max);
                if error > tol {
                    wrong.push(format!("{wcs} is {error:.4} mm off (tolerance {tol})"));
                }
                worst.push(json!({"wcs": wcs, "error_mm": error}));
            }
            if wrong.is_empty() {
                checks.add("zero_pose", "pass", "every work zero is within tolerance", json!(worst));
            } else {
                checks.add("zero_pose", "fail", wrong.join("; "), json!(worst));
            }
        }
    }

    // OEM M codes and I/O (A13): they replace the profile's macros.
    match record.get("macros").filter(|v| !v.is_null()) {
        None => checks.add("macros", "missing", "the OEM M codes and I/O are not recorded (an empty list means none)", Value::Null),
        Some(list) => {
            let list = list.as_array().ok_or("macros must be a list")?;
            let mut ids = std::collections::HashSet::new();
            let mut codes = std::collections::HashSet::new();
            for m in list {
                if !ids.insert(m["id"].to_string()) || !codes.insert(m["code"].to_string()) {
                    return Err("each OEM action and M code may appear once".into());
                }
            }
            profile["machine"]["macros"] = json!(list);
            checks.add("macros", "pass", format!("{} OEM actions mapped", list.len()), Value::Null);
        }
    }

    // Machine and fixture bodies measured on the machine, if given, replace the profile's.
    if let Some(bodies) = record.get("bodies").filter(|v| !v.is_null()) {
        profile["machine"]["bodies"] = bodies.clone();
    }
    axiscam::validate_machine(&profile["machine"])?;

    // Measured tool offsets go to the physical tool library.
    let mut tool_set = Vec::new();
    match record.get("tool_offsets").filter(|v| !v.is_null()) {
        None => checks.add("tool_offsets", "missing", "no measured tool offsets", Value::Null),
        Some(list) => {
            let list = list.as_array().filter(|l| !l.is_empty()).ok_or("tool_offsets lists at least one tool")?;
            let mut offsets = std::collections::HashSet::new();
            for t in list {
                let id = t["tool"].as_str().filter(|s| !s.is_empty()).ok_or("each tool offset names its physical tool")?;
                let mut entry = Map::new();
                entry.insert("id".into(), json!(id));
                for key in ["offset", "gauge_length_mm", "stickout_mm"] {
                    if let Some(v) = t.get(key).filter(|v| !v.is_null()) {
                        entry.insert(key.into(), v.clone());
                    }
                }
                if !entry.contains_key("offset") || !entry.contains_key("gauge_length_mm") {
                    return Err(format!("tool {id} needs its offset number and gauge length"));
                }
                if !offsets.insert(entry["offset"].to_string()) {
                    return Err("each offset number may appear once".into());
                }
                tool_set.push(Value::Object(entry));
            }
            checks.add("tool_offsets", "pass", format!("{} measured tools", tool_set.len()), Value::Null);
        }
    }

    // Dry runs and test cuts: programs from the revision library, posted for this machine.
    let runs = match record.get("runs").filter(|v| !v.is_null()) {
        None => Vec::new(),
        Some(list) => list.as_array().ok_or("runs must be a list")?.clone(),
    };
    for kind in ["dry_run", "test_cut"] {
        let mut passed = Vec::new();
        let mut failed = Vec::new();
        for run in runs.iter().filter(|r| r["kind"] == kind) {
            let sha = run["nc_sha256"].as_str().ok_or("each run names the nc_sha256 of its program")?;
            let result = run["result"].as_str().filter(|r| matches!(*r, "pass" | "fail")).ok_or("a run result is pass or fail")?;
            let found = trace_store::outputs(sha)?;
            if found.is_empty() {
                failed.push(format!("{sha:.12} is not in the revision library"));
                continue;
            }
            // The program counts when any revision that produced it was posted for this machine.
            let matching = found.iter().find(|o| {
                o["post"] == post.as_str() && same_machine(&o["project"]["machine"], &profile["machine"]).is_empty()
            });
            let Some(output) = matching else {
                let o = &found[0];
                if o["post"] != post.as_str() {
                    failed.push(format!("{sha:.12} was posted for {}", o["post"].as_str().unwrap_or("?")));
                } else {
                    let differs = same_machine(&o["project"]["machine"], &profile["machine"]);
                    failed.push(format!("{sha:.12} was posted with different machine {}", differs.join(", ")));
                }
                continue;
            };
            if result == "fail" {
                failed.push(format!("{sha:.12} was recorded as failed"));
                continue;
            }
            if kind == "test_cut" {
                let tol = number(&run["tolerance_mm"], "test cut tolerance_mm")?;
                let deviations = run["deviations_mm"].as_array().filter(|d| !d.is_empty())
                    .ok_or("a test cut lists its measured deviations_mm")?;
                let worst = deviations.iter().map(|d| number(d, "deviation").map(f64::abs)).collect::<Result<Vec<_>>>()?
                    .into_iter().fold(0.0, f64::max);
                if worst > tol {
                    failed.push(format!("{sha:.12} deviates {worst} mm (tolerance {tol})"));
                    continue;
                }
            }
            passed.push(json!({"nc_sha256": sha, "revision": output["revision"]}));
        }
        let label = if kind == "dry_run" { "dry run" } else { "test cut" };
        if !failed.is_empty() {
            checks.add(kind, "fail", failed.join("; "), Value::Null);
        } else if passed.is_empty() {
            checks.add(kind, "missing", format!("no {label} with a program from the revision library"), Value::Null);
        } else {
            checks.add(kind, "pass", format!("{} {label} passed", passed.len()), json!(passed));
        }
    }

    let status = |s: &str| checks.0.iter().any(|c| c["status"] == s);
    let commissioned = !status("fail") && !status("missing");
    let raw = serde_json::to_vec(record).map_err(|e| e.to_string())?;
    let record_sha256 = axiscam::stl::sha256_hex(&raw);
    profile["commissioning"] = json!({
        "record_sha256": record_sha256,
        "controller": record.get("controller").cloned().unwrap_or(Value::Null),
        "date": record.get("date").cloned().unwrap_or(Value::Null),
        "commissioned": commissioned,
        "missing": checks.0.iter().filter(|c| c["status"] == "missing").map(|c| c["id"].clone()).collect::<Vec<_>>(),
    });
    let mut report = json!({
        "commissioned": commissioned,
        "record_sha256": record_sha256,
        "checks": checks.0,
        "profile": profile,
        "tool_updates": {"set": tool_set},
        "saved": false,
    });
    if save {
        if status("fail") {
            return Err("a commissioning item failed: correct the measurements or the machine before saving".into());
        }
        asset_store::store_asset(&raw)?;
        let library = machine_library::read().map_err(refusal)?;
        let mut profiles = library["profiles"].as_array().cloned().unwrap_or_default();
        let saved = report["profile"].clone();
        match profiles.iter_mut().find(|p| p["id"] == saved["id"]) {
            Some(slot) => *slot = saved,
            None => profiles.push(saved),
        }
        let default = library.get("defaultId").cloned().unwrap_or(Value::Null);
        let stored = machine_library::update(&json!({"revision": library["revision"], "profiles": profiles, "defaultId": default}))
            .map_err(refusal)?;
        if !report["tool_updates"]["set"].as_array().unwrap().is_empty() {
            report["tool_library"] = trace_store::update_library(&report["tool_updates"])?;
        }
        report["machine_library_revision"] = stored["revision"].clone();
        report["saved"] = json!(true);
    }
    Ok(report)
}

fn point_pair(v: &Value, name: &str) -> Result<[f64; 2]> {
    let list = v.as_array().filter(|a| a.len() == 2).ok_or_else(|| format!("travel of {name} must be [min, max]"))?;
    let (lo, hi) = (number(&list[0], "travel")?, number(&list[1], "travel")?);
    if lo >= hi {
        return Err(format!("travel of {name} must have min below max"));
    }
    Ok([lo, hi])
}
