//! Optional whole-machine checks driven by the same NC auxiliary events as replay.
//! The arm follows a closed, piecewise linear path at a stationary tool-change
//! pose. Virtual I/O specifies deterministic responses, never live controller I/O.
use super::{call, read_motion, Result};
use crate::spindle::box_contact;
use serde_json::{json, Value};
use std::collections::HashSet;

type P = [f64; 3];
fn rows(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}
fn n(v: &Value) -> f64 {
    v.as_f64().unwrap_or(0.)
}
fn point(v: &Value) -> P {
    std::array::from_fn(|i| n(&v[i]))
}
fn key<'a>(a: &'a str, b: &'a str) -> (&'a str, &'a str) {
    if a < b {
        (a, b)
    } else {
        (b, a)
    }
}
pub(super) fn enabled(m: &Value) -> bool {
    [
        "require_complete_pairs",
        "excluded_pairs",
        "tool_changer",
        "virtual_plc",
    ]
    .iter()
    .any(|field| m.get(*field).is_some())
}

fn missing_pairs(m: &Value) -> Result<Vec<Value>> {
    let ids: Vec<_> = rows(&m["bodies"])
        .iter()
        .map(|v| v["id"].as_str().unwrap())
        .collect();
    let valid = |id: &str| ids.contains(&id) || matches!(id, "holder" | "shank");
    let mut covered = HashSet::new();
    for field in ["collision_pairs", "excluded_pairs"] {
        for pair in rows(&m[field]) {
            let a = pair[0].as_str().unwrap();
            let b = pair[1].as_str().unwrap();
            if !valid(a) || !valid(b) || a == b || !covered.insert(key(a, b)) {
                return Err(format!(
                    "unknown, duplicate or conflicting {field} entry: {pair}"
                ));
            }
        }
    }
    let mut missing = Vec::new();
    for (i, &a) in ids.iter().enumerate() {
        for b in ids[i + 1..].iter().copied().chain(["holder", "shank"]) {
            if !covered.contains(&key(a, b)) {
                missing.push(json!([a, b]));
            }
        }
    }
    Ok(missing)
}

// The caller has already validated the JSON schema, including array lengths.
pub(super) fn validate(m: &Value) -> Result<()> {
    if !enabled(m) {
        return Ok(());
    }
    missing_pairs(m)?;
    if let Some(changer) = m.get("tool_changer") {
        let path = rows(&changer["path_mm"]);
        let times = rows(&changer["segment_s"]);
        if (0..3).any(|i| n(&changer["min_mm"][i]) >= n(&changer["max_mm"][i])) {
            return Err("invalid tool_changer bounds".into());
        }
        if times.len() + 1 != path.len() || point(&path[0]) != point(&path[path.len() - 1]) {
            return Err("tool_changer requires a closed path with one duration per segment".into());
        }
        let mut seen = HashSet::new();
        for id in rows(&changer["bodies"]) {
            if !seen.insert(id.as_str().unwrap())
                || !rows(&m["bodies"]).iter().any(|v| v["id"] == *id)
            {
                return Err(format!("unknown or duplicate tool_changer body {id}"));
            }
        }
        if rows(&m["bodies"]).iter().any(|v| v["id"] == "tool_changer") {
            return Err("reserved tool_changer component id".into());
        }
    }
    let mut seen = HashSet::new();
    for response in rows(&m["virtual_plc"]) {
        let id = &response["id"];
        if !seen.insert(id.as_str().unwrap())
            || !rows(&m["macros"])
                .iter()
                .any(|v| v["id"] == *id && n(&v["input"]) >= 0.)
        {
            return Err(format!(
                "unknown, unwaited or duplicate virtual_plc action {id}"
            ));
        }
    }
    Ok(())
}

// Transform the existing machine geometry with exactly the table/spindle
// kinematics used for toolpath collisions. The arm stays in the machine frame.
fn obstacle(m: &Value, b: &Value, q: &Value, front: bool) -> Result<Vec<P>> {
    let mut body = b.clone();
    body["axis_factors"] = call("linear_frame", [b["frame"].clone(), m["layout"].clone()])?;
    let vertices = b
        .get("convex_vertices_mm")
        .cloned()
        .unwrap_or_else(|| json!([]));
    let raw = call(
        "transformed_vertices",
        [body, q.clone(), m["pivot_mm"].clone(), vertices],
    )?;
    let pivot = point(&m["pivot_mm"]);
    let mut points: Vec<P> = serde_json::from_value(raw).map_err(|e| e.to_string())?;
    if front && b["frame"] != "fixed" {
        for p in &mut points {
            for j in 0..2 {
                p[j] = 2. * pivot[j] - p[j];
            }
        }
    }
    Ok(points)
}

fn sweep(m: &Value, q: &Value, front: bool) -> Result<Vec<Value>> {
    let changer = &m["tool_changer"];
    let lo = point(&changer["min_mm"]);
    let hi = point(&changer["max_mm"]);
    let near = n(&m["near_mm"]);
    let mut contacts = Vec::new();
    for id in rows(&changer["bodies"]) {
        let body = rows(&m["bodies"])
            .iter()
            .find(|v| v["id"] == *id)
            .ok_or("missing changer target")?;
        let pts = obstacle(m, body, q, front)?;
        let mut elapsed = 0.;
        let mut close = None;
        for (i, seg) in rows(&changer["path_mm"]).windows(2).enumerate() {
            let (a, b) = (point(&seg[0]), point(&seg[1]));
            let seconds = n(&changer["segment_s"][i]);
            if box_contact(lo, hi, &pts, a, b, 0.) {
                // Prefix overlap is monotone. Locate the first contact, even
                // when neither endpoint touches the obstacle.
                let (mut low, mut high) = (0., 1.);
                for _ in 0..28 {
                    let t = (low + high) / 2.;
                    let p = std::array::from_fn(|k| a[k] + (b[k] - a[k]) * t);
                    if box_contact(lo, hi, &pts, a, p, 0.) {
                        high = t;
                    } else {
                        low = t;
                    }
                }
                close = Some(json!({"pair":["tool_changer",id],"state":"changer_contact",
                    "segment":i+1,"offset_s":elapsed+seconds*high,"fraction":high}));
                break;
            }
            if near > 0. && close.is_none() && box_contact(lo, hi, &pts, a, b, near) {
                close = Some(json!({"pair":["tool_changer",id],"state":"changer_near",
                    "segment":i+1,"threshold_mm":near}));
            }
            elapsed += seconds;
        }
        if let Some(hit) = close {
            contacts.push(hit);
        }
    }
    contacts.sort_by(|a, b| n(&a["offset_s"]).total_cmp(&n(&b["offset_s"])));
    Ok(contacts)
}

fn issue(report: &mut Value, row: &Value, sample: usize, mut hit: Value) -> Result<()> {
    let issues = report["issues"]
        .as_array_mut()
        .ok_or("missing twin issues")?;
    if issues.len() >= 1000 {
        return Err("machine audit exceeds the 1000 event limit".into());
    }
    hit["op"] = row["op"].clone();
    hit["source"] = row["source"].clone();
    hit["sample"] = json!(sample);
    issues.push(hit);
    Ok(())
}

fn events(part: &Value, trace: &Value, report: &mut Value, details: &mut Value) -> Result<()> {
    let m = &part["machine"];
    let diameter = super::lathe(part)
        && matches!(
            part["operations"][0]["job"]["post"].as_str(),
            Some("fanuc" | "mitsubishi")
        );
    let mut changes = Vec::new();
    let mut waits = Vec::new();
    let mut near = Vec::new();
    let (mut wait_count, mut waited) = (0, 0.);
    let mut geometry = None;
    for (sample, row) in rows(trace).iter().enumerate() {
        for action in rows(&row["nc_auxiliary"]) {
            let words = rows(&action["words"]);
            let code = words
                .iter()
                .find(|w| w[0] == "M")
                .and_then(|w| w[1].as_f64());
            let tool_change = code == Some(6.) || (diameter && words.iter().any(|w| w[0] == "T"));
            if m["tool_changer"].is_object() && tool_change {
                let front = super::lathe(part)
                    && rows(&part["tools"])
                        .iter()
                        .any(|t| t["id"] == row["tool"] && t["mount_side"] == "front");
                let q = &row["q"];
                let (prev, side, contacts) =
                    geometry.get_or_insert_with(|| (Value::Null, false, Vec::new()));
                if *prev != *q || *side != front {
                    *contacts = sweep(m, q, front)?;
                    *prev = q.clone();
                    *side = front;
                }
                changes.push(json!({"sample":sample,"op":row["op"],"tool":row["tool"],"line":action["line"]}));
                for mut hit in contacts.iter().cloned() {
                    hit["line"] = action["line"].clone();
                    if hit["state"] == "changer_near" {
                        hit["sample"] = json!(sample);
                        hit["op"] = row["op"].clone();
                        if near.len() < 1000 {
                            near.push(hit);
                        }
                    } else {
                        issue(report, row, sample, hit)?;
                    }
                }
            }
            if !m["virtual_plc"].is_array() {
                continue;
            }
            let Some(mac) = rows(&m["macros"])
                .iter()
                .find(|v| v["code"].as_f64() == code && n(&v["input"]) >= 0.)
            else {
                continue;
            };
            let response = rows(&m["virtual_plc"])
                .iter()
                .find(|v| v["id"] == mac["id"]);
            let reason = match response {
                None => Some("missing_response"),
                Some(r) if n(&r["input"]) != n(&mac["input"]) => Some("wrong_input"),
                Some(r) if n(&r["level"]) != n(&mac["level"]) => Some("wrong_level"),
                Some(r) if n(&r["delay_s"]) > n(&mac["timeout_s"]) => Some("timeout"),
                _ => None,
            };
            let delay = if reason.is_some() {
                n(&mac["timeout_s"])
            } else {
                n(&response.unwrap()["delay_s"])
            };
            wait_count += 1;
            waited += delay;
            let mut event = json!({"action":mac["id"],"line":action["line"],"sample":sample,"op":row["op"],
                "input":mac["input"],"level":mac["level"],"timeout_s":mac["timeout_s"],
                "response":response,"wait_s":delay,"reason":reason});
            if let Some(problem) = reason {
                event["state"] = json!("plc_interlock");
                event["reason"] = json!(problem);
                issue(report, row, sample, event.clone())?;
            }
            if waits.len() < 1000 {
                waits.push(event);
            }
        }
    }
    if let Some(changer) = m.get("tool_changer") {
        let seconds: f64 = rows(&changer["segment_s"]).iter().map(n).sum();
        details["tool_changer"] = json!({"bodies":changer["bodies"],"changes":changes,
            "cycle_s":seconds,"total_s":seconds*changes.len() as f64,"near":near});
    }
    if m["virtual_plc"].is_array() {
        details["virtual_plc"] = json!({"waits":waits,"count":wait_count,"total_wait_s":waited});
    }
    Ok(())
}

pub(super) fn audit(
    part: &Value,
    plan: Option<&Value>,
    trace: &Value,
    report: &mut Value,
) -> Result<()> {
    let m = &part["machine"];
    if !enabled(m) {
        return Ok(());
    }
    if plan.is_none() {
        validate(m)?;
    }
    let missing = missing_pairs(m)?;
    if m["require_complete_pairs"] == true && !missing.is_empty() {
        issue(
            report,
            &trace[0],
            0,
            json!({"state":"incomplete_pairs","missing_count":missing.len(),"first_missing":missing[0]}),
        )?;
    }
    let mut details = json!({"missing_pairs":missing,"excluded_pairs":rows(&m["excluded_pairs"]),
        "strict":m["require_complete_pairs"]==true,"virtual_only":true});
    if m["tool_changer"].is_object() || m["virtual_plc"].is_array() {
        match plan {
            Some(p) if p["opposed_slides"] != true => {
                // Plans lacking NC annotations are read back once. This avoids
                // guessing at M6, controller-specific T words, or user hooks.
                let decoded;
                let actual = if trace[0]["nc_auxiliary"].is_array() {
                    trace
                } else {
                    decoded = read_motion(part, p, None, true)?.1;
                    if rows(&decoded).len() != rows(trace).len() {
                        return Err("unmatched machine event trace".into());
                    }
                    &decoded
                };
                events(part, actual, report, &mut details)?;
                if m["tool_changer"].is_object() {
                    if let Some(excluded) = report["coverage"]["excluded"].as_array_mut() {
                        excluded.retain(|item| item != "internal_toolchange_motion");
                        excluded.push(json!("unmodelled_tool_changer_components"));
                    }
                }
            }
            _ => {
                details["not_checked"] = json!(if plan.is_none() {
                    "external_nc_actions"
                } else {
                    "opposed_slide_actions"
                });
                if plan.is_some() {
                    issue(
                        report,
                        &trace[0],
                        0,
                        json!({"state":"unsupported_machine_actions"}),
                    )?;
                }
            }
        }
    }
    report["coverage"]["machine_audit"] = details;
    report["issues"]
        .as_array_mut()
        .unwrap()
        .sort_by_key(|v| n(&v["sample"]) as usize);
    Ok(())
}
