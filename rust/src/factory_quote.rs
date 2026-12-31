//! Factory costing uses stock before OP10 and actual tool reservations across
//! the complete chain. Commercial inputs never change the machining revision.
use crate::{factory_order::amount, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::OnceLock;

#[derive(Serialize, Deserialize)]
pub(crate) struct Usage {
    id: String,
    cutter: String,
    diameter: f64,
    minutes: f64,
}

pub(crate) fn usage(programs: &[Value]) -> Result<Vec<Usage>> {
    let mut tools = BTreeMap::new();
    for op in programs
        .iter()
        .flat_map(|p| p["ops"].as_array().into_iter().flatten())
    {
        let id = op["tool"].as_str().ok_or("缺少刀具識別碼。")?;
        let tool = tools.entry(id).or_insert(Usage {
            id: id.into(),
            cutter: op["cutter"].as_str().unwrap_or("").into(),
            diameter: op["diameter"].as_f64().ok_or("刀徑無效。")?,
            minutes: 0.,
        });
        tool.minutes += amount(op, "cut_minutes")?.ok_or("缺少切削時間。")?;
    }
    Ok(tools.into_values().collect())
}

fn density(grade: &str) -> Option<f64> {
    static MAP: OnceLock<BTreeMap<String, f64>> = OnceLock::new();
    MAP.get_or_init(|| {
        serde_json::from_str(include_str!("../../data/factory-densities.json"))
            .expect("invalid built-in material density data")
    })
    .get(grade)
    .copied()
}

fn positive(q: &Value, key: &str) -> Result<Option<f64>> {
    let n = amount(q, key)?;
    if n.is_some_and(|v| v <= 0.) {
        return Err(format!("{key} 必須大於零。"));
    }
    Ok(n)
}

// A blank override replaces its derived cost. A wear override replaces ALL
// computed wear. Neither gets added to the corresponding automatic amount.
pub(crate) fn prepare(
    order: &mut Value,
    input: &Value,
    volume: Option<f64>,
    tools: &[Usage],
    setups: usize,
) -> Result<Option<Value>> {
    if order["quote"].is_null() {
        return Ok(None);
    }
    let q = order["quote"].clone();
    if !q.is_object() {
        return Err("報價條件須為物件。".into());
    }
    let grade = input["material_id"]
        .as_str()
        .or_else(|| input["snapshot"]["material"].as_str())
        .unwrap_or("");
    let nominal = density(grade);
    let rho = positive(&q, "density")?.or(nominal);
    if rho.is_some_and(|v| v > 100.) {
        return Err("請以 g/cm³ 輸入材料密度。".into());
    }
    let volume = volume.filter(|v| *v > 0. && *v <= 1e18);
    let kg = volume.zip(rho).map(|(mm3, d)| mm3 * d / 1e6);
    let rate = amount(&q, "kg_rate")?;
    let material_override = amount(order, "material")?;
    let material = material_override.or_else(|| kg.zip(rate).map(|(k, r)| k * r));

    let price = amount(&q, "tool_price")?;
    let life = positive(&q, "life_min")?;
    let overrides = match q.get("tools") {
        None | Some(Value::Null) => &[][..],
        Some(v) => v
            .as_array()
            .filter(|v| v.len() <= 2048)
            .ok_or("逐刀費率格式無效。")?
            .as_slice(),
    };
    let direct = amount(order, "wear")?;
    let mut wear = (!tools.is_empty()).then_some(0.);
    let mut lines = Vec::new();
    for t in tools {
        if !(0.0..=1e9).contains(&t.minutes) || t.diameter <= 0. {
            return Err("刀耗時間或刀徑無效。".into());
        }
        // Slot IDs may be reused by different virtual cutters on other routes.
        let mut matched = overrides.iter().filter(|v| {
            v["id"] == t.id && v["cutter"] == t.cutter && v["diameter"].as_f64() == Some(t.diameter)
        });
        let r = matched.next().unwrap_or(&Value::Null);
        if matched.next().is_some() {
            return Err("同一刀具的計價條件重複。".into());
        }
        let tool_price = amount(r, "tool_price")?.or(price);
        let life_min = positive(r, "life_min")?.or(life);
        let cost = tool_price.zip(life_min).map(|(c, m)| t.minutes * c / m);
        wear = wear.zip(cost).map(|(a, b)| a + b);
        lines.push(json!({"id":t.id,"cutter":t.cutter,"diameter":t.diameter,
            "minutes":t.minutes,"tool_price":tool_price,"life_min":life_min,"cost":cost}));
    }
    let wear = direct.or(wear);
    let asset = amount(&q, "fixture_cost")?;
    let batches = positive(&q, "fixture_batches")?;
    if batches.is_some_and(|v| v.fract() != 0.) {
        return Err("治具分攤批數須為正整數。".into());
    }
    let amortized = if asset == Some(0.) {
        Some(0.)
    } else {
        asset.zip(batches).map(|(c, n)| c / n)
    };
    let mounting = amount(&q, "fixture_per_setup")?.map(|c| c * setups as f64);
    let fixture = amortized.zip(mounting).map(|(a, b)| a + b);

    order["material"] = json!(material);
    order["wear"] = json!(wear);
    order["fixture_batch"] = json!(fixture);
    Ok(Some(
        json!({"volume_mm3":volume,"material_id":grade,"nominal_density":nominal,"density":rho,
        "kg":kg,"kg_rate":rate,"material_each":material,"wear_each":wear,
        "material_override":material_override.is_some(),"wear_override":direct.is_some(),"tools":lines,
        "fixture_amortized":amortized,"fixture_setups":mounting,"fixture_batch":fixture,"setups":setups}),
    ))
}

// The customer-visible amount is rounded UP per good piece to a whole
// number of price increments. Keep the published unit and total in cents.
fn offer(total: f64, good: u64, target: f64, step: u64) -> Result<Value> {
    let unit = total / good as f64;
    let increments = unit * 100. / (1. - target / 100.) / step as f64;
    // Remove a last-bit overrun at exact increment boundaries (e.g. 70/0.7).
    let nearest = increments.round();
    let count = if (increments - nearest).abs() <= 4. * f64::EPSILON * increments {
        nearest
    } else {
        increments.ceil()
    };
    let unit_cents = (count.max(1.) as u64)
        .checked_mul(step)
        .ok_or("報價超出計算範圍。")?;
    let cents = unit_cents
        .checked_mul(good)
        .filter(|v| *v <= 9_007_199_254_740_991)
        .ok_or("報價超出計算範圍。")?;
    let revenue = cents as f64 / 100.;
    Ok(
        json!({"qty":good,"unit":unit_cents as f64/100.,"total":revenue,
        "gross":revenue-total,"pct":(revenue-total)/revenue*100.}),
    )
}

pub(crate) fn finish(
    cost: &mut Value,
    order: &Value,
    mut detail: Value,
    eligible: bool,
) -> Result<()> {
    let q = &order["quote"];
    let target = amount(q, "target_pct")?;
    if target.is_some_and(|x| x > 99.99) {
        return Err("目標毛利率須介於 0 與 99.99%。".into());
    }
    let step = if q.get("step").is_none() {
        Some(1.)
    } else {
        positive(q, "step")?
    };
    if step.is_some_and(|n| {
        !(0.01..=10000.).contains(&n) || ((n * 100.).round() - n * 100.).abs() > 1e-7
    }) {
        return Err("報價進位須為 0.01 至 10000 元，最多兩位小數。".into());
    }
    let qty = order["qty"].as_f64();
    let good = order["good_qty"].as_f64().filter(|g| *g > 0.);
    let machine = cost["total_s"]
        .as_f64()
        .zip(order["rate"].as_f64())
        .map(|(t, r)| t * r / 3600.);
    let batch = |key: &str| qty.zip(order[key].as_f64()).map(|(n, p)| n * p);
    detail["machine_batch"] = json!(machine);
    detail["material_batch"] = json!(batch("material"));
    detail["wear_batch"] = json!(batch("wear"));
    detail["extra_batch"] = order["extra"].clone();
    detail["target_pct"] = json!(target);
    detail["step"] = json!(step);
    detail["eligible"] = json!(eligible);
    let customer = good.zip(order["price"].as_f64()).map(|(g, p)| g * p);
    let pct = customer
        .filter(|r| *r > 0.)
        .zip(cost["margin"].as_f64())
        .map(|(r, m)| m / r * 100.);
    detail["customer_pct"] = json!(pct);
    let total = cost["total"].as_f64().filter(|t| *t > 0.);
    // Use actual grade and a complete chain. A comparison can still show
    // subtotals when information is missing, but cannot issue a quote.
    if eligible
        && detail["material_id"]
            .as_str()
            .is_some_and(|s| !s.trim().is_empty())
    {
        if let (Some(total), Some(good), Some(target), Some(step)) = (total, good, target, step) {
            let quote = offer(total, good as u64, target, (step * 100.).round() as u64)?;
            detail["offer"] = quote;
            detail["target_delta"] = json!(customer.map(|r| r - total / (1. - target / 100.)));
        }
    }
    cost["quote"] = detail;
    Ok(())
}
