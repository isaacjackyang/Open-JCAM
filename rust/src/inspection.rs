//! Shared diagnostic report for CLI, MCP and WASM. It is not a postprocessor.
//! Successful execution is independent of the engineering verdict. Preserve the
//! raw records for drill-down and distinguish unmodelled geometry from clearance.
use crate::{lathe, methods, parts, stl::sha256_hex, Result};
use serde::{Serialize, Serializer};
use serde_json::{json, Value};

// Keep the exact project_store/trace_store digest. Also fingerprint the value
// after a JavaScript JSON round trip, where 1.0 becomes 1 and -0 becomes 0.
// This second digest never selects a revision or authorizes an export.
struct NumericContent<'a>(&'a Value);
impl Serialize for NumericContent<'_> {
    fn serialize<S: Serializer>(&self, out: S) -> std::result::Result<S::Ok, S::Error> {
        match self.0 {
            Value::Object(map) => out.collect_map(map.iter().map(|(k, v)| (k, NumericContent(v)))),
            Value::Array(items) => out.collect_seq(items.iter().map(NumericContent)),
            Value::Number(n) if n.is_f64() => {
                let x = n.as_f64().unwrap();
                if x.fract() == 0.0 && x.abs() <= 9_007_199_254_740_991.0 {
                    out.serialize_i64(x as i64)
                } else {
                    n.serialize(out)
                }
            }
            value => value.serialize(out),
        }
    }
}

fn rows(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn event_kind(hit: &Value, turning: bool) -> &'static str {
    if turning && hit["kind"].is_string() {
        return "turning_contact";
    }
    match hit["state"].as_str() {
        Some("plc_interlock") => "plc_interlock",
        Some("incomplete_pairs") => "incomplete_pairs",
        Some("unsupported_machine_actions") => "unsupported_machine_actions",
        Some("undecided") => "undecided",
        Some("overtravel") if hit["axis"].is_string() => "overtravel",
        Some("channel_contact") if rows(&hit["pair"]).len() == 2 => "channel_contact",
        _ if rows(&hit["pair"]).len() == 2 => "component_contact",
        _ => "missing_data",
    }
}

fn events(sim: &Value, turning: bool) -> Value {
    let list = rows(&sim[if turning { "collisions" } else { "issues" }]);
    let mut counts = json!({});
    for hit in list {
        let key = event_kind(hit, turning);
        counts[key] = json!(counts[key].as_u64().unwrap_or(0) + 1);
    }
    // Both detailed hit buffers are bounded. Their totals already include
    // listed hits, so add only the excess, once.
    let extra = if turning {
        sim["collision_count"]
            .as_u64()
            .unwrap_or(0)
            .saturating_sub(list.len() as u64)
    } else {
        let spindle = &sim["coverage"]["spindle"];
        let listed = list
            .iter()
            .filter(|h| h["state"] == "envelope_contact")
            .count();
        spindle["contacts"]
            .as_u64()
            .unwrap_or(0)
            .saturating_sub(listed as u64)
    };
    if extra > 0 {
        let key = if turning {
            "turning_contact"
        } else {
            "component_contact"
        };
        counts[key] = json!(counts[key].as_u64().unwrap_or(0) + extra);
    }
    let first = list
        .iter()
        .min_by_key(|hit| hit["sample"].as_u64().unwrap_or(u64::MAX));
    json!({"count":list.len() as u64+extra,"listed":list.len(),"counts":counts,
           "first":first,"first_kind":first.map(|hit|event_kind(hit,turning))})
}

fn scope(project: &Value, sim: &Value, turning: bool) -> Value {
    let coverage = &sim["coverage"];
    let machine = &project["machine"];
    let mut gaps = Vec::new();
    if turning {
        if !project["chuck"].is_object() {
            gaps.push("chuck");
        }
    } else {
        if rows(&coverage["pairs"]).is_empty() {
            gaps.push("machine_pairs");
        }
        if !rows(&coverage["unpaired_components"]).is_empty() {
            gaps.push("unpaired_components");
        }
        let spindle = &coverage["spindle"];
        if rows(&spindle["operations"]).is_empty()
            || rows(&spindle["operations"])
                .iter()
                .any(|op| op["head"].is_null())
        {
            gaps.push("spindle_head");
        }
        if rows(&spindle["operations"])
            .iter()
            .any(|op| op["target"].is_null())
        {
            gaps.push("spindle_target");
        }
        let operations = rows(&coverage["operations"]);
        if operations.is_empty() || operations.iter().any(|op| op["travel_checked"] != true) {
            gaps.push("travel");
        }
        if operations.is_empty()
            || operations
                .iter()
                .any(|op| rows(&op["workpiece_envelopes"]).is_empty())
        {
            gaps.push("workpiece_envelopes");
        }
    }
    if (turning || matches!(machine["model"].as_str(), Some("xz" | "xzc" | "xyzc")))
        && (!crate::spindle::enabled(&machine["headstock"])
            || rows(&machine["headstock"]["sections"]).is_empty())
    {
        gaps.push("headstock");
    }
    let audit = &coverage["machine_audit"];
    if !rows(&audit["missing_pairs"]).is_empty() { gaps.push("incomplete_pairs"); }
    if !rows(&audit["excluded_pairs"]).is_empty() { gaps.push("excluded_pairs"); }
    if audit["not_checked"].is_string() { gaps.push("unsupported_machine_actions"); }
    let mut scope = json!({"not_checked":gaps,"pairs":coverage["pairs"],"unpaired_components":coverage["unpaired_components"],
           "operations":coverage["operations"],"fixture_clearance_bodies":coverage["fixture_clearance_bodies"],
           "spindle":coverage["spindle"],"excluded":coverage["excluded"],"virtual_only":true});
    if audit.is_object() {
        scope["machine_audit"] = json!({"missing_count":rows(&audit["missing_pairs"]).len(),
            "excluded_count":rows(&audit["excluded_pairs"]).len(),
            "tool_changes":rows(&audit["tool_changer"]["changes"]).len(),
            "changer_s":audit["tool_changer"]["total_s"],"plc_waits":audit["virtual_plc"]["count"],
            "plc_wait_s":audit["virtual_plc"]["total_wait_s"],"not_checked":audit["not_checked"]});
    }
    scope
}

fn part_readback(project: &Value, nc: &str) -> Value {
    match parts::verify(project, nc) {
        Ok(checked) => json!({"status":"matched","lines":checked["lines"],"differences":[]}),
        Err(reason) => {
            // The strict part reader stops at the first invalid block.
            let line = reason
                .strip_prefix("line ")
                .and_then(|s| s.split(':').next()?.parse::<usize>().ok());
            json!({"status":"rejected","differences":[{"line":line,"reason":reason}]})
        }
    }
}

pub(crate) fn inspect(input: &Value) -> Result<Value> {
    let project = input.get("project").unwrap_or(input);
    let nc = input
        .get("nc")
        .map(|v| v.as_str().ok_or("invalid NC text"))
        .transpose()?;
    let full = input
        .get("include_report")
        .map(|v| v.as_bool().ok_or("include_report must be a boolean"))
        .transpose()?
        .unwrap_or(false);
    if input.get("preview_pitch_mm").is_some() || input.get("preview_grid").is_some() {
        return Err("inspection requires full precision".into());
    }
    let mut result = match project["kind"].as_str() {
        Some("lathe") if nc.is_some() => lathe::verify(input)?,
        Some("lathe") => lathe::simulate(input)?,
        Some("part") => parts::inspect(project)?,
        _ => return Err("inspect-summary requires kind=part or kind=lathe".into()),
    };
    let summary = summarize(project, nc, &result)?;
    if full {
        result["inspection_summary"] = summary;
        Ok(result)
    } else {
        Ok(summary)
    }
}

// A successful lathe post already has the verified motion and both contact
// counts. Use those exact values without scheduling another simulation.
pub(crate) fn summarize(project: &Value, nc: Option<&str>, result: &Value) -> Result<Value> {
    let turning = project["kind"] == "lathe";
    let sim = &result["simulation"];
    let issues = events(sim, turning);
    let scope = scope(project, sim, turning);
    let planned = result["plan_collision_count"].as_u64().unwrap_or(0);
    let readback = match nc {
        None => json!({"status":"not_checked"}),
        Some(_) if turning => {
            let rb = &result["readback"];
            let status = if rb["matches_plan"] != true {
                "different"
            } else if !rows(&rb["warnings"]).is_empty() {
                "warning"
            } else {
                "matched"
            };
            json!({"status":status,"lines":result["nc_lines"],"difference_count":rb["difference_count"],
                   "differences":rb["differences"],"warnings":rb["warnings"]})
        }
        Some(_) if issues["count"] != 0 => {
            json!({"status":"not_checked","reason":"inspection_blocked"})
        }
        Some(text) => part_readback(project, text),
    };
    let counts = &issues["counts"];
    let verdict = if planned > 0
        || ["component_contact", "channel_contact", "turning_contact"]
            .iter()
            .any(|k| counts.get(*k).is_some())
    {
        "collision"
    } else if counts.get("overtravel").is_some() {
        "overtravel"
    } else if issues["count"] != 0 {
        "undecided"
    } else if !matches!(readback["status"].as_str(), Some("matched" | "not_checked")) {
        "readback_failed"
    } else if !rows(&scope["not_checked"]).is_empty() {
        "limited"
    } else {
        "passed"
    };
    let summary = json!({"version":1,"kind":project["kind"],"name":project["name"],
        "project_sha256":sha256_hex(&serde_json::to_vec(project).map_err(|e|e.to_string())?),
        "project_content_sha256":sha256_hex(&serde_json::to_vec(&NumericContent(project)).map_err(|e|e.to_string())?),
        "recipes_sha256":methods::program_sha256(),"engine":env!("CARGO_PKG_VERSION"),
        "nc_sha256":nc.map(|text|sha256_hex(text.as_bytes())),
        "operations":rows(&project["operations"]).iter().map(|op|&op["id"]).collect::<Vec<_>>(),
        "completed":true,"verdict":verdict,"events":issues,"plan_collisions":result["plan_collision_count"],
        "scope":scope,"readback":readback});
    Ok(summary)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn content_normalizes_only_exact_safe_integer_values() {
        let raw = json!({"id":"10.0","points":[1.0,-0.0,1.25,9_007_199_254_740_992.0]});
        let content = json!({"id":"10.0","points":[1,0,1.25,9_007_199_254_740_992.0]});
        assert_ne!(raw.to_string(), content.to_string());
        assert_eq!(
            serde_json::to_string(&NumericContent(&raw)).unwrap(),
            content.to_string()
        );
    }

    #[test]
    fn mixed_and_truncated_events_are_not_double_counted() {
        let sim = json!({"issues":[
            {"sample":8,"pair":["A","B"],"state":"envelope_contact"},
            {"sample":1,"axis":"X","state":"overtravel"},
            {"sample":2,"pair":["A","B"],"state":"channel_contact"},
            {"sample":3,"pair":["A","B"],"state":"undecided"},
            {"sample":4}],"coverage":{"spindle":{"contacts":4,"truncated":true}}});
        let report = events(&sim, false);
        assert_eq!(report["count"], 8);
        assert_eq!(report["listed"], 5);
        assert_eq!(report["first_kind"], "overtravel");
        assert_eq!(
            report["counts"],
            json!({"component_contact":4,"channel_contact":1,"overtravel":1,"undecided":1,"missing_data":1})
        );
    }
}
