use crate::{validate, Result};
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap, HashSet};
pub const SCHEMA: &str = include_str!("../../axiscam/turn.schema.json");
pub fn audit(input: &Value) -> Result<Value> {
    validate(&serde_json::from_str(SCHEMA).unwrap(), input, "$")?;
    let rules: Value =
        serde_json::from_str(include_str!("../../axiscam/transitions.json")).unwrap();
    let mut tools = HashMap::new();
    let mut slots = HashSet::new();
    for t in input["tools"].as_array().unwrap() {
        if tools.insert(t["id"].as_str().unwrap(), t).is_some()
            || !slots.insert(t["slot"].as_f64().unwrap().to_bits())
        {
            return Err("duplicate tool id or turret slot".into());
        }
    }
    let mut codes = HashMap::new();
    let mut used = HashSet::new();
    for m in input["m_codes"].as_array().unwrap() {
        let code = m["code"].as_str().unwrap();
        let n = code
            .strip_prefix('M')
            .and_then(|x| x.parse::<u32>().ok())
            .ok_or("invalid auxiliary code")?;
        if code != format!("M{n}")
            || n > 9999
            || [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 19, 30, 98, 99].contains(&n)
        {
            return Err("invalid auxiliary code".into());
        }
        if codes.insert(m["action"].as_str().unwrap(), m).is_some() || !used.insert(code) {
            return Err("duplicate auxiliary action or code".into());
        }
        if m["completion"] == "signal" && m["signal"].as_str().unwrap().trim().is_empty() {
            return Err("missing completion signal".into());
        }
    }
    let mut state = "idle";
    let mut clear = true;
    let mut angle = None;
    let mut tool = None;
    let mut pending = BTreeSet::new();
    let mut history = Vec::new();
    for (i, e) in input["events"].as_array().unwrap().iter().enumerate() {
        let action = e["action"].as_str().unwrap();
        let rule = &rules[action];
        let fail = |msg: &str| format!("event {} {action}: {msg}", i + 1);
        let args: Vec<&str> = match rule["arg"].as_str() {
            Some("ref_ack") => vec!["ref", "ack"],
            Some(a) => vec![a],
            None => vec![],
        };
        if e.as_object().unwrap().len() != args.len() + 1
            || args.iter().any(|&k| e.get(k).is_none())
        {
            return Err(fail("unexpected or missing argument"));
        }
        if !rule["states"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s == state)
            || (rule["clearance"] == true && !clear)
        {
            return Err(fail("state or clearance interlock"));
        }
        if !pending.is_empty() && !["begin_aux", "finish_aux"].contains(&action) {
            return Err(fail("pending auxiliary action"));
        }
        if let Some(role) = rule["role"].as_str() {
            let kind = tool
                .and_then(|k: &str| tools.get(k))
                .and_then(|t| t["type"].as_str())
                .unwrap_or("");
            if !(role == kind || role == "live" && kind.starts_with("live_")) {
                return Err(fail("incompatible tool"));
            }
        }
        if action == "load_tool" {
            let name = e["ref"].as_str().unwrap();
            if !tools
                .get(name)
                .is_some_and(|t| t["remaining_min"].as_f64().unwrap() > 0.0)
            {
                return Err(fail("tool unavailable"));
            }
            tool = Some(name);
        }
        if ["begin_aux", "finish_aux"].contains(&action) {
            let name = e["ref"].as_str().unwrap();
            let m = codes
                .get(name)
                .ok_or_else(|| fail("unknown auxiliary action"))?;
            let phase = match state {
                "idle" => "idle",
                "turning" => "turning",
                "c_index" | "c_clamped" | "live_index" => "c_indexed",
                _ => "c_interp",
            };
            if m["phase"] != phase {
                return Err(fail("auxiliary action unavailable in this state"));
            }
            if action == "begin_aux" {
                if pending.contains(name)
                    || pending
                        .iter()
                        .any(|p: &&str| m["mutex"] != "" && codes[p]["mutex"] == m["mutex"])
                {
                    return Err(fail("auxiliary resource busy"));
                }
                pending.insert(name);
            } else {
                let ack = if m["completion"] == "signal" {
                    m["signal"].as_str().unwrap()
                } else {
                    "controller_ack"
                };
                if e["ack"] != ack || !pending.remove(name) {
                    return Err(fail("missing completion acknowledgement"));
                }
            }
        }
        if let Some(v) = e.get("angle_deg") {
            angle = v.as_f64();
        }
        if action == "release_c" || action == "engage_c" {
            angle = None;
        }
        if action.starts_with("cut_") {
            clear = false;
        } else if action == "retract" {
            clear = true;
        }
        if rule["next"] != "same" {
            state = rule["next"].as_str().unwrap();
        }
        history.push(json!({"event":i+1,"action":action,"state":state,"clearance":clear,"tool":tool,"c_deg":angle,"pending":pending}));
    }
    if state != "idle" || !pending.is_empty() || !clear {
        return Err("incomplete sequence".into());
    }
    Ok(json!({"timeline":history,"verification":"virtual_event_sequence"}))
}
