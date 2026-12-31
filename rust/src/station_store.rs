//! Separate from live feeds: store equipment references and append-only
//! external report references, never a controller capture, NC or permission.
use super::{invalid, Refusal};
use serde_json::Value;
use std::collections::HashSet;

pub(super) const EMPTY: &str = r#"{"profiles":[],"logs":[]}"#;

fn keys(v: &Value, fields: &[&str]) -> bool {
    v.as_object()
        .is_some_and(|obj| obj.len() == fields.len() && fields.iter().all(|k| obj.contains_key(*k)))
}
fn text(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        !s.is_empty()
            && s.trim() == s
            && s.chars().count() <= 160
            && !s.chars().any(char::is_control)
    })
}
fn digest(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        s.len() == 64
            && s.bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    })
}
fn number(v: &Value) -> bool {
    v.as_f64().is_some_and(|n| n.abs() <= 100000.)
}
fn profile(p: &Value) -> bool {
    let mut ids = HashSet::new();
    let mut slots = HashSet::new();
    keys(
        p,
        &[
            "equipment",
            "hardware",
            "machine",
            "controller",
            "firmware",
            "post",
            "fixture",
            "fixture_origin_mm",
            "tools",
        ],
    ) && [
        "equipment",
        "machine",
        "controller",
        "firmware",
        "post",
        "fixture",
    ]
    .iter()
    .all(|k| text(&p[*k]))
        && digest(&p["hardware"])
        && p["fixture_origin_mm"]
            .as_array()
            .is_some_and(|a| a.len() == 3 && a.iter().all(number))
        && p["tools"].as_array().is_some_and(|ts| {
            !ts.is_empty()
                && ts.len() <= 512
                && ts.iter().all(|t| {
                    keys(t, &["id", "slot", "diameter_mm", "length_mm", "offset_mm"])
                        && text(&t["id"])
                        && ids.insert(t["id"].as_str())
                        && t["slot"]
                            .as_u64()
                            .is_some_and(|n| (1..=9999).contains(&n) && slots.insert(n))
                        && ["diameter_mm", "length_mm"]
                            .iter()
                            .all(|k| number(&t[*k]) && t[*k].as_f64().unwrap() > 0.)
                        && number(&t["offset_mm"])
                })
        })
}

pub(super) fn check(data: &Value) -> Result<(), Refusal> {
    let mut assets = HashSet::new();
    if !keys(data, &["revision", "profiles", "logs"])
        || data["revision"].as_u64().is_none()
        || !data["profiles"].as_array().is_some_and(|ps| {
            ps.len() <= 64
                && ps
                    .iter()
                    .all(|p| profile(p) && assets.insert(p["machine"].as_str()))
        })
        || !data["logs"].as_array().is_some_and(|logs| {
            logs.len() <= 4096
                && logs.iter().all(|e| {
                    keys(
                        e,
                        &["kind", "by", "ref", "at", "passed", "previous", "binding"],
                    ) && matches!(
                        e["kind"].as_str(),
                        Some("baseline" | "trial" | "first" | "approval" | "revoke")
                    ) && text(&e["by"])
                        && text(&e["ref"])
                        && digest(&e["binding"])
                        && digest(&e["previous"])
                        && e["at"]
                            .as_u64()
                            .is_some_and(|t| (1..=9_007_199_254_740_991).contains(&t))
                        && e["passed"].is_boolean()
                })
        })
        || data.to_string().len() > 4 * 1024 * 1024
    {
        return Err(invalid("Invalid station reference or evidence log"));
    }
    Ok(())
}

pub(super) fn preserve(old: &str, data: &Value) -> Result<(), Refusal> {
    let previous: Value =
        serde_json::from_str(old).map_err(|_| invalid("Invalid existing station records"))?;
    if !previous["logs"]
        .as_array()
        .zip(data["logs"].as_array())
        .is_some_and(|(a, b)| b.starts_with(a))
    {
        return Err(invalid("Station evidence records cannot be rewritten"));
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn station_rows_are_bounded_and_preserve_log_prefix() {
        let tool = json!({"id":"X","slot":1,"diameter_mm":8.0,"length_mm":80,"offset_mm":0});
        let p = json!({"machine":"TEST","controller":"CTRL","firmware":"A","post":"xyz","equipment":"id","hardware":"a".repeat(64),
            "fixture":"V1","fixture_origin_mm":[1,2,3],"tools":[tool]});
        let log = json!({"binding":"a".repeat(64),"previous":"b".repeat(64),"at":42,"kind":"trial","ref":"R-1","by":"QA","passed":false});
        let mut d = json!({"profiles":[p],"logs":[log],"revision":0});
        assert!(check(&d).is_ok());
        let old = d.to_string();
        d["logs"][0]["passed"] = json!(true);
        assert!(preserve(&old, &d).is_err());
        d["profiles"][0]["tools"][0]["offset_mm"] = Value::Null;
        assert!(check(&d).is_err());
        d["profiles"][0]["tools"] = json!([tool, tool]);
        assert!(check(&d).is_err());
        d["profiles"][0]["tools"] = json!([tool]);
        d["profiles"][0]["nc"] = json!("forbidden");
        assert!(check(&d).is_err());
    }
}
