//! A named cutter refines, but never widens, the compatible jobs of its base role.
use crate::Result;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

static TYPES: LazyLock<Value> =
    LazyLock::new(|| serde_json::from_str(include_str!("../../data/cutters.json")).unwrap());

fn field(t: &Value, k: &str) -> f64 {
    t[k].as_f64().unwrap_or(0.)
}

fn validate_tool(t: &Value) -> Result<()> {
    let d = field(t, "diameter_mm");
    let stick = field(t, "stickout_mm");
    let flute = field(t, "flute_mm");
    if t.get("overall_length_mm").is_some() && field(t, "overall_length_mm") < stick {
        return Err("overall length below stickout".into());
    }
    if t.get("insert_edge").is_some() && field(t, "insert_edge") > field(t, "insert_edges") {
        return Err("invalid insert edge".into());
    }
    for key in [
        "brand",
        "model",
        "coating",
        "insert_code",
        "insert_grade",
        "collet",
    ] {
        if t[key]
            .as_str()
            .is_some_and(|s| s.trim().is_empty() || s.chars().count() > 120)
        {
            return Err(format!("invalid {key}"));
        }
    }
    let mut materials = HashSet::new();
    for p in t["presets"].as_array().into_iter().flatten() {
        if !materials.insert(p["material_id"].as_str().unwrap_or("")) {
            return Err("duplicate material preset".into());
        }
        if p["speed_mode"] == "rpm" && field(p, "speed").fract() != 0.
            || p["feed_mode"] == "tooth" && (t.get("flutes").is_none() || t["role"] == "turn")
            || field(p, "step_mm") > d
            || field(p, "down_mm") > flute
        {
            return Err("invalid cutter preset".into());
        }
    }
    let Some(kind) = t["cutter_type"].as_str() else {
        return if t.get("special").is_none() {
            Ok(())
        } else {
            Err("special geometry needs a named cutter".into())
        };
    };
    let spec = &TYPES[kind];
    if spec["role"] != t["role"] {
        return Err("cutter type does not match tool role".into());
    }
    let s = &t["special"];
    let keys = spec["fields"]
        .as_array()
        .ok_or("missing cutter definition")?;
    if keys.len() != s.as_object().map_or(0, |o| o.len())
        || keys.iter().any(|k| s.get(k.as_str().unwrap()).is_none())
    {
        return Err("incomplete or incompatible cutter dimensions".into());
    }
    let neck = field(s, "neck_mm");
    let w = field(s, "width_mm");
    let r = field(s, "profile_radius_mm");
    if neck >= d
        || (kind != "grooving" && w > flute)
        || kind == "dovetail" && d - 2. * w * field(s, "flank_deg").to_radians().tan() < neck - 1e-8
        || kind == "corner_round" && (2. * r >= d || r > flute)
        || kind == "barrel" && 2. * r < flute
        || kind == "lens" && 2. * r < d
        || kind == "lollipop" && flute < d
    {
        return Err("invalid special cutter geometry".into());
    }
    Ok(())
}

pub(crate) fn check(part: &Value) -> Result<()> {
    let mut tools = HashMap::new();
    for t in part["tools"].as_array().into_iter().flatten() {
        let id = t["id"].as_str().ok_or("missing tool id")?;
        validate_tool(t).map_err(|e| format!("tool {id}: {e}"))?;
        tools.insert(id, t);
    }
    for op in part["operations"].as_array().into_iter().flatten() {
        let Some(&t) = tools.get(op["tool"].as_str().unwrap_or("")) else {
            continue;
        };
        let Some(kind) = t["cutter_type"].as_str() else {
            continue;
        };
        let job = &op["job"];
        let key = &job["method"];
        let methods = &TYPES[kind]["methods"];
        if methods.as_array().is_some_and(|a| !a.contains(key)) {
            return Err(format!("cutter {kind} incompatible with {key}"));
        }
        let fields: &[(&str, &str)] = match kind {
            "tap" => &[("pitch_mm", "pitch")],
            "grooving" => &[("width_mm", "tool_width")],
            "dovetail" => &[
                ("width_mm", "head_h"),
                ("neck_mm", "neck"),
                ("flank_deg", "flank"),
            ],
            _ => &[],
        };
        for &(dimension, parameter) in fields {
            if job["parameters"].get(parameter).is_some()
                && (field(&t["special"], dimension) - field(&job["parameters"], parameter)).abs()
                    > 1e-7
            {
                return Err(format!("cutter {kind} does not match {parameter}"));
            }
        }
    }
    Ok(())
}
