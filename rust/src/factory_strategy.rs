//! Economic comparisons are projections of verified virtual setup chains.
//! They carry no toolpaths and never grant permission to run a machine.
use crate::{factory_order, factory_quote, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Default, Serialize, Deserialize)]
struct Timing {
    changes: u64,
    change_s: f64,
    auxiliary_s: f64,
    missing: BTreeMap<String, u64>,
}

fn seconds(v: &Value) -> Result<f64> {
    v.as_f64()
        .filter(|n| (0.0..=1e12).contains(n))
        .ok_or_else(|| "機台時間或費率無效。".to_string())
}

// Use the exact event list used by estimate_cycle, including the initial M6
// of every independent setup. A change is counted even if it isn't timed.
pub(crate) fn timing(time: &Value) -> Result<Value> {
    let mut t = Timing::default();
    for op in time["operations"].as_array().ok_or("缺少逐工序時間。")? {
        for event in op["events"].as_array().ok_or("缺少機台動作。")? {
            let id = event["id"].as_str().ok_or("機台動作名稱無效。")?;
            let machine = event["kind"] == "machine";
            let change = machine && id == "tool_change_s";
            t.changes += u64::from(change);
            if event["seconds"].is_null() {
                let key = if machine {
                    id.to_owned()
                } else {
                    format!("macro/{id}")
                };
                *t.missing.entry(key).or_default() += 1;
            } else if change {
                t.change_s += seconds(&event["seconds"])?;
            } else {
                t.auxiliary_s += seconds(&event["seconds"])?;
            }
        }
    }
    if time["untimed_count"].as_f64() != Some(t.missing.values().sum::<u64>() as f64)
        || (seconds(&time["programmed_motion_s"])? + t.change_s + t.auxiliary_s
            - seconds(&time["known_total_s"])?)
        .abs()
            > 1e-5
    {
        return Err("工序時間與整支程式不一致。".into());
    }
    Ok(json!(t))
}

#[derive(Serialize, Deserialize)]
struct Strategy {
    #[serde(default)]
    blank_mm3: Option<f64>,
    #[serde(default)]
    tools: Vec<factory_quote::Usage>,
    verified: bool,
    setups: usize,
    motion_s: f64,
    timing: Timing,
    issues: BTreeSet<String>,
    minimum_mm: Option<f64>,
    warning_mm: f64,
}

// Called only after per-program readback and the cross-setup stock replay.
pub(crate) fn summarize(programs: &[Value]) -> Result<Value> {
    let mut out = Strategy {
        blank_mm3: programs
            .first()
            .and_then(|p| p["stock"]["initial_mm3"].as_f64()),
        tools: factory_quote::usage(programs)?,
        verified: true,
        setups: programs.len(),
        motion_s: 0.,
        timing: Timing::default(),
        issues: BTreeSet::new(),
        minimum_mm: None,
        warning_mm: 0.,
    };
    for p in programs {
        let t: Timing = serde_json::from_value(p["timing"].clone()).map_err(|e| e.to_string())?;
        out.motion_s += seconds(&p["motion_s"])?;
        out.timing.changes += t.changes;
        out.timing.change_s += t.change_s;
        out.timing.auxiliary_s += t.auxiliary_s;
        for (key, count) in t.missing {
            *out.timing.missing.entry(key).or_default() += count;
        }
        let guard = &p["guard"];
        let mm = guard["closest"]["clearance_mm"].as_f64();
        if let Some(d) = mm {
            out.minimum_mm = Some(out.minimum_mm.map_or(d, |m| m.min(d)));
        }
        let warning = guard["warning_mm"].as_f64().unwrap_or(0.);
        out.warning_mm = out.warning_mm.max(warning);
        let mut flag = |key: &str| {
            out.issues.insert(key.to_owned());
        };
        if p["verified"] != true
            || guard["side"] != p["id"]
            || !guard["first"].is_null()
            || guard["bodies"].as_array().is_none_or(Vec::is_empty)
            || guard["segments"].as_u64().unwrap_or(0) == 0
            || mm.is_none()
            || !(0.1..=10.).contains(&warning)
            || !matches!(guard["status"].as_str(), Some("clear" | "near"))
        {
            flag("guard");
        }
        if guard["status"] == "near"
            || mm.is_some_and(|d| d <= warning + 1e-6)
            || p["machine_near"] != false
        {
            flag("near");
        }
        if guard["shank_assumed"] != false {
            flag("shank");
        }
        if p["scope"]["not_checked"]
            .as_array()
            .is_none_or(|g| !g.is_empty())
        {
            flag("scope");
        }
    }
    Ok(json!(out))
}

fn price(s: Strategy, input: &Value, adjustment: &Value) -> Result<Value> {
    let mut order = input["order"].clone();
    if order.is_null() {
        order = json!({});
    }
    let mut issues = s.issues;
    if !s.verified
        || !(1..=2).contains(&s.setups)
        || !(0.1..=10.).contains(&s.warning_mm)
        || s.minimum_mm.is_none_or(|v| v <= 0.)
    {
        issues.insert("guard".into());
    }
    if s.minimum_mm.is_some_and(|v| v <= s.warning_mm + 1e-6) {
        issues.insert("near".into());
    }
    if input["complete_intent"] != true {
        issues.insert("intent".into());
    }
    let mut t = s.timing;
    if !(0.0..=1e12).contains(&s.motion_s)
        || s.motion_s == 0.
        || !(0.0..=1e12).contains(&t.change_s)
        || !(0.0..=1e12).contains(&t.auxiliary_s)
        || t.changes > 10_000_000
        || t.missing.get("tool_change_s").copied().unwrap_or(0) > t.changes
    {
        return Err("方案工時資料無效。".into());
    }
    let mut estimated = 0;
    // An override applies only to actions the selected machine didn't time.
    // Timed actions (including an explicit zero) are never counted twice.
    for (id, n) in &mut t.missing {
        if *n > 10_000_000 {
            return Err("機台動作次數無效。".into());
        }
        let v = &order["timing"][id];
        if id.starts_with("macro/") || v.is_null() {
            continue;
        }
        let per = seconds(v)?;
        if per > 86400. {
            return Err("每次機台動作時間超出範圍。".into());
        }
        let total = per * *n as f64;
        if id == "tool_change_s" {
            t.change_s += total;
        } else {
            t.auxiliary_s += total;
        }
        estimated += *n;
        *n = 0;
    }
    t.missing.retain(|_, n| *n > 0);
    let flips = s.setups.saturating_sub(1);
    let flip_s = if flips == 0 {
        Some(0.)
    } else if order["flip_s"].is_null() {
        None
    } else {
        Some(seconds(&order["flip_s"])? * flips as f64)
    };
    let known_s = s.motion_s + t.change_s + t.auxiliary_s;
    let cycle_s = flip_s.filter(|_| t.missing.is_empty()).map(|f| known_s + f);
    let change_s = (!t.missing.contains_key("tool_change_s")).then_some(t.change_s);
    // Older orders combined handling and changes in other_s. Never combine
    // that value with event-based costing or treat it as handling only.
    let load = order["load_s"].clone();
    order["load_s"] = load.clone();
    order["other_s"] = load;
    let quote = factory_quote::prepare(&mut order, input, s.blank_mm3, &s.tools, s.setups)?;
    let mut cost = factory_order::costs(
        &json!({"order":order,"motion_s":known_s,"flips":flips}),
        !t.missing.is_empty(),
    )?;
    let mut time_factor = 1.;
    if let Some(detail) = quote {
        let quotable = issues.is_empty() && input["quote_scope_confirmed"] != false;
        factory_quote::finish(&mut cost, &order, detail, quotable)?;
        if quotable {
            if let Some((corrected, factor)) = crate::factory_feedback::project(
                adjustment,
                &mut order,
                &cost,
                known_s,
                !t.missing.is_empty(),
            )? {
                cost = corrected;
                time_factor = factor;
            }
        }
    }
    let per_s = order["rate"].as_f64().map(|r| r / 3600.);
    let per_batch = per_s
        .zip(order["qty"].as_f64())
        .map(|(v, q)| v * q * time_factor);
    Ok(
        json!({"eligible":issues.is_empty(),"issues":issues,"minimum_mm":s.minimum_mm,
        "motion_s":s.motion_s,"known_s":known_s,"cycle_s":cycle_s.map(|v|v*time_factor),"changes":t.changes,
        "change_s":change_s,"change_cost":change_s.zip(per_batch).map(|(s,k)|s*k),
        "flips":flips,"flip_s":flip_s,"flip_cost":flip_s.zip(per_batch).map(|(s,k)|s*k),
        "auxiliary_s":t.auxiliary_s,"missing_events":t.missing,"estimated_events":estimated,
        "cost":cost}),
    )
}

pub(crate) fn compare(input: &Value) -> Result<Value> {
    if input["strategies"].is_null() {
        return Ok(Value::Null);
    }
    let list = input["strategies"]
        .as_array()
        .filter(|v| v.len() <= 32)
        .ok_or("比較方案數量無效。")?;
    if list.is_empty() {
        return Ok(Value::Null);
    }
    let mut rows = Vec::new();
    for (i, v) in list.iter().enumerate() {
        if v.is_null() {
            rows.push(json!({"eligible":false,"issues":["blocked"]}));
            continue;
        }
        let s = serde_json::from_value(v.clone()).map_err(|_| "缺少方案防撞或工時資料。")?;
        rows.push(price(s, input, &input["calibrations"][i])?);
    }
    let mut valid: Vec<_> = (0..rows.len())
        .filter(|i| rows[*i]["eligible"] == true)
        .collect();
    let basis = if valid.is_empty() {
        "blocked"
    } else if valid.iter().any(|&i| rows[i]["cycle_s"].is_null()) {
        "incomplete"
    } else if valid.iter().all(|&i| rows[i]["cost"]["margin"].is_number()) {
        "margin"
    } else if valid.iter().all(|&i| rows[i]["cost"]["total"].is_number()) {
        "cost"
    } else {
        "time"
    };
    let score = |i: usize| match basis {
        "margin" => -rows[i]["cost"]["margin"].as_f64().unwrap_or_default(),
        "cost" => rows[i]["cost"]["total"].as_f64().unwrap_or_default(),
        _ => rows[i]["cycle_s"].as_f64().unwrap_or_default(),
    };
    let mut best = None;
    let mut delta = None;
    if matches!(basis, "margin" | "cost" | "time") {
        valid.sort_by(|&a, &b| {
            score(a).total_cmp(&score(b)).then_with(|| {
                for k in ["cycle_s", "changes", "flips"] {
                    let cmp = rows[a][k]
                        .as_f64()
                        .partial_cmp(&rows[b][k].as_f64())
                        .unwrap_or(std::cmp::Ordering::Equal);
                    if !cmp.is_eq() {
                        return cmp;
                    }
                }
                a.cmp(&b)
            })
        });
        best = Some(valid[0]);
        if valid.len() > 1 {
            delta = Some(score(valid[1]) - score(valid[0]));
        }
    }
    Ok(
        json!({"basis":basis,"best":best,"delta":delta,"eligible_count":valid.len(),
        "rows":rows,"virtual_only":true}),
    )
}
