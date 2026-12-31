//! Virtual operator guidance, evaluated from the current ordered NC readbacks.
//! An operator entry is an observation, never an authorization or a new check
//! of the physical machine. This report cannot grant production release.
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

fn list(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn text(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| !s.trim().is_empty())
}

fn digest(v: &Value) -> bool {
    v.as_str()
        .is_some_and(|s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()))
}

fn prefix(entry: &Value, expected: &Value) -> bool {
    digest(expected) && text(entry) == text(expected).and_then(|s| s.get(..12))
}

fn matches_setup(setup: &Value, p: &Value, hash: &Value) -> bool {
    let xyz = |v: &Value| list(v).len() == 3 && list(v).iter().all(Value::is_number);
    let axes = if setup["id"] == "A" {
        [[1., 0., 0.], [0., 1., 0.], [0., 0., 1.]]
    } else {
        [[1., 0., 0.], [0., -1., 0.], [0., 0., -1.]]
    };
    let frame = list(&setup["model_axes"]);
    frame.len() == 3
        && frame.iter().zip(axes).all(|(row, axis)| {
            xyz(row)
                && list(row)
                    .iter()
                    .zip(axis)
                    .all(|(a, b)| a.as_f64() == Some(b))
        })
        && xyz(&setup["model_origin_mm"])
        && xyz(&setup["origin_mm"])
        && setup["wcs"]
            .as_u64()
            .is_some_and(|w| (54..=59).contains(&w))
        && p["verified"] == true
        && p["id"] == setup["id"]
        && p["origin_mm"] == setup["origin_mm"]
        && p["wcs"] == setup["wcs"]
        && digest(hash)
        && p["nc_sha256"] == *hash
        && p["nc"] == setup["nc"]
}

fn guard_issues(snapshot: &Value, p: &Value, safety: &mut BTreeSet<&'static str>) {
    let g = &p["guard"];
    let limit = snapshot["guard"]["warning_mm"].as_f64();
    let gap = g["closest"]["clearance_mm"].as_f64();
    if g["side"] != p["id"]
        || g["segments"].as_u64().unwrap_or(0) == 0
        || list(&g["bodies"]).is_empty()
        || gap.is_none()
        || !limit.is_some_and(|v| (0.1..=10.).contains(&v))
        || g["warning_mm"].as_f64() != limit
        || !matches!(g["status"].as_str(), Some("clear" | "near" | "collision"))
    {
        safety.insert("guard");
    }
    if !g["first"].is_null()
        || g["status"] == "collision"
        || gap.is_some_and(|d| d <= 0.)
        || p["events"]["count"].as_u64().unwrap_or(0) > 0
        || matches!(
            p["verdict"].as_str(),
            Some("collision" | "undecided" | "overtravel" | "readback_failed")
        )
    {
        safety.insert("collision");
    }
    if p["machine_near"] != false
        || g["status"] == "near"
        || gap.zip(limit).is_some_and(|(d, v)| d <= v + 1e-6)
    {
        safety.insert("near");
    }
    if g["shank_assumed"] != false {
        safety.insert("shank");
    }
    if p["scope"]["not_checked"]
        .as_array()
        .is_none_or(|a| !a.is_empty())
    {
        safety.insert("scope");
    }
}

// Compare identities, not a count or the set of occupied magazine slots. A
// shared spot drill may appear in many operations but is checked once per side.
fn check_tools(
    snapshot: &Value,
    p: &Value,
    entry: &Value,
    safety: &mut BTreeSet<&'static str>,
) -> bool {
    let mut library = BTreeMap::new();
    for t in list(&snapshot["tools"]) {
        if text(&t["id"]).is_none_or(|id| library.insert(id, t).is_some()) {
            safety.insert("tool");
        }
    }
    let mut required = BTreeSet::new();
    if list(&p["ops"]).is_empty() {
        safety.insert("tool");
    }
    for op in list(&p["ops"]) {
        let Some(id) = text(&op["tool"]) else {
            safety.insert("tool");
            continue;
        };
        required.insert(id);
        if library.get(id).is_none_or(|t| {
            t["slot"].as_u64().is_none_or(|n| n == 0)
                || op["slot"] != t["slot"]
                || op["diameter"].as_f64() != t["diameter_mm"].as_f64()
                || [
                    "stickout_mm",
                    "holder_length_mm",
                    "holder_diameter_mm",
                    "diameter_mm",
                ]
                .iter()
                .any(|k| !t[*k].as_f64().is_some_and(|x| x > 0.))
        }) {
            safety.insert("tool");
        }
    }
    let ids = list(&entry["tool_ids"]);
    let seen: BTreeSet<_> = ids.iter().filter_map(text).collect();
    entry["tools"] == true && !required.is_empty() && ids.len() == seen.len() && seen == required
}

pub(crate) fn evaluate(input: &Value, report: &Value) -> Value {
    let floor = &input["floor"];
    let snapshot = &input["snapshot"];
    let setups = list(&snapshot["setups"]);
    let index = floor["index"].as_u64().filter(|n| *n < setups.len() as u64);
    let ordered = match setups {
        [s] => matches!(s["id"].as_str(), Some("A" | "B")) && snapshot["stock"]["kind"] != "box",
        [a, b] => a["id"] == "A" && b["id"] == "B",
        _ => false,
    };
    let sequence = index.is_some() && ordered && list(&input["programs"]).len() == setups.len();
    let mut rows = Vec::new();
    let mut checked = true;
    let mut clear = sequence;
    let mut training_ready = false;
    for (i, s) in setups.iter().enumerate() {
        let id = s["id"].as_str().unwrap_or("");
        let entry = &floor["entries"][id];
        let p = &input["programs"][i];
        let hash = &report["setup_digests"][i]["nc_sha256"];
        let mut safety = BTreeSet::new();
        if !sequence {
            safety.insert("sequence");
        }
        if !matches_setup(s, p, hash) {
            safety.insert("program");
        }
        if input["complete_intent"] != true
            || text(&snapshot["drawing"]).is_none()
            || text(&snapshot["revision"]).is_none()
            || text(&snapshot["material"]).is_none()
            || !list(&snapshot["unresolved"]).is_empty()
        {
            safety.insert("intent");
        }
        if !digest(&p["revision"])
            || !digest(&p["stock"]["before_sha256"])
            || !digest(&p["stock"]["after_sha256"])
            || (i > 0
                && (p["depends_on"] != input["programs"][i - 1]["revision"]
                    || p["stock"]["before_sha256"]
                        != input["programs"][i - 1]["stock"]["after_sha256"]))
        {
            safety.insert("stock");
        }
        guard_issues(snapshot, p, &mut safety);
        let tools = check_tools(snapshot, p, entry, &mut safety);

        // Future measurements may be empty. A legacy unassigned reading can
        // never satisfy both sides. Reject a reading attached to an unknown side.
        let mut measured = false;
        let mut pass = true;
        for (j, m) in list(&input["measurements"]).iter().enumerate() {
            let side = m.get("side").unwrap_or(&setups[0]["id"]);
            if !setups.iter().any(|setup| setup["id"] == *side) {
                pass = false;
            }
            if *side == s["id"] {
                measured = true;
                let nominal_in_limits = matches!(
                    (m["min"].as_f64(), m["nominal"].as_f64(), m["max"].as_f64()),
                    (Some(lo), Some(n), Some(hi)) if lo <= n && n <= hi
                );
                pass &= nominal_in_limits
                    && (m["manual"] != true || text(&m["location"]).is_some())
                    && report["inspection"]["rows"][j]["status"] == "pass";
            }
        }
        let revision = text(&snapshot["revision"]).is_some()
            && entry["rev"] == snapshot["revision"]
            && entry
                .get("ticket")
                .is_none_or(|v| prefix(v, &report["snapshot_sha256"]));
        let threads =
            !list(&p["ops"]).iter().any(|op| op["method"] == "tap") || entry["threads"] == true;
        if entry["paused"] == true {
            safety.insert("paused");
        }
        let checks = json!({
            "orientation":entry["side"]==id, "revision":revision,
            "fixture":entry["fixture"]==true, "zero":entry["zero"]==true && p["wcs"].is_number() && entry["wcs"]==p["wcs"],
            "tools":tools, "flip":i==0 || entry["flip"]==true,
            "program":prefix(&entry["code"],hash), "inspection":measured && pass && threads
        });
        let issues: Vec<_> = checks
            .as_object()
            .unwrap()
            .iter()
            .filter(|(_, v)| **v != true)
            .map(|(k, _)| k)
            .collect();
        checked &= issues.is_empty();
        clear &= safety.is_empty();
        let complete = checked && clear;
        if index == Some(i as u64) {
            training_ready = sequence && checked;
        }
        rows.push(
            json!({"id":id,"checks":checks,"issues":issues,"safety":safety,"complete":complete}),
        );
    }
    // A downstream hazard invalidates a prior green indicator too.
    if !clear {
        for row in &mut rows {
            row["complete"] = json!(false);
        }
    }
    json!({"index":index,"rows":rows,"can_advance":training_ready && clear,"virtual_only":true,
        "training_only":!clear,"training_ready":training_ready})
}
