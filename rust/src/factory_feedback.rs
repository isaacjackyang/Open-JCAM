//! Commercial corrections only. Never modify NC, the program digest,
//! inspection, guard evidence, tool reservations or physical machine limits.
use crate::{factory_order, factory_quote, Result};
use serde_json::{json, Value};
use std::collections::BTreeSet;

fn factor(value: &Value, high: f64) -> Option<f64> {
    if value.is_null() {
        Some(1.)
    } else {
        value.as_f64().filter(|v| (0.5..=high).contains(v))
    }
}

// The UI rebuilds factors from the exact reviewed sample IDs. Validate the
// request again so malformed or sparse evidence can't change the baseline.
pub(crate) fn project(
    adjustment: &Value,
    order: &mut Value,
    raw: &Value,
    motion_s: f64,
    incomplete: bool,
) -> Result<Option<(Value, f64)>> {
    let Some(ids) = adjustment["samples"].as_array() else {
        return Ok(None);
    };
    if !(3..=2000).contains(&ids.len())
        || adjustment["approved"] != true
        || adjustment["reviewer"]
            .as_str()
            .is_none_or(|s| s.trim().is_empty())
        || order["uncalibrated"] == true
        || !raw["quote"].is_object()
        || !raw["total"].is_number()
        || !raw["total_s"].is_number()
    {
        return Ok(None);
    }
    let unique: BTreeSet<_> = ids
        .iter()
        .filter_map(|s| {
            s.as_str()
                .filter(|s| !s.is_empty() && s.trim() == *s && s.chars().count() <= 180)
        })
        .collect();
    if unique.len() != ids.len() {
        return Ok(None);
    }
    let (Some(time), Some(mut wear), Some(yield_rate)) = (
        factor(&adjustment["time"], 2.),
        factor(&adjustment["wear"], 2.),
        factor(&adjustment["yield"], 1.),
    ) else {
        return Ok(None);
    };
    let mut q = raw["quote"].clone();
    // Never overwrite a directly quoted per-blank wear cost.
    if q["wear_override"] == true {
        wear = 1.;
    }
    let original = order["qty"].as_f64();
    let good = order["good_qty"].as_f64();
    // Preserve the promised delivery. Explicit reject allowances win over
    // automatic allowances; only infer extra blanks when quantities match.
    if let (Some(n), Some(g)) = (original, good) {
        if n == g && yield_rate < 1. && order["manual_yield"] != true {
            let needed = g / yield_rate;
            let blanks = (needed - 4. * f64::EPSILON * needed).ceil();
            if blanks > 10_000_000. {
                return Err("校正後投料件數超過上限。".into());
            }
            order["qty"] = json!(blanks as u64);
        }
    }
    // Scale only variable occupancy. Setup, fixture and outside charges
    // are already per batch; they do not scale with cycle time.
    for key in ["other_s", "flip_s", "measure_s"] {
        if let Some(s) = order[key].as_f64() {
            order[key] = json!(s * time);
        }
    }
    if let Some(v) = order["wear"].as_f64() {
        order["wear"] = json!(v * wear);
        q["wear_each"] = order["wear"].clone();
    }
    let mut cost = factory_order::costs(
        &json!({"order":order,"motion_s":motion_s*time,"flips":q["setups"].as_u64().unwrap_or(1).saturating_sub(1)}),
        incomplete,
    )?;
    factory_quote::finish(&mut cost, order, q, true)?;
    cost["calibration"] = json!({"raw":raw,"time":time,"wear":wear,"yield":adjustment["yield"],
        "qty":order["qty"],"original_qty":original,"good":good,"samples":ids.len(),"reviewer":adjustment["reviewer"]});
    Ok(Some((cost, time)))
}
