//! Factory order estimates, first-article review and comparison of manufacturing snapshots.
//! Browser input is evidence for review only. No UI checkbox, saved snapshot or supplied
//! commissioning flag can authorize dispatch to a physical machine.
use crate::stl::sha256_hex;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

type Result<T> = std::result::Result<T, String>;

fn number(v: &Value, key: &str) -> Result<Option<f64>> {
    if v[key].is_null() {
        Ok(None)
    } else {
        v[key]
            .as_f64()
            .filter(|n| n.is_finite() && n.abs() <= 1e12)
            .map(Some)
            .ok_or_else(|| format!("{key} 必須是有效數值或 null"))
    }
}

fn quantity(v: &Value, key: &str, min: f64) -> Result<Option<f64>> {
    let n = number(v, key)?;
    if n.is_some_and(|x| x.fract() != 0. || !(min..=10_000_000.).contains(&x)) {
        return Err(format!("{key} 必須是 {min} 至 10000000 的整數"));
    }
    Ok(n)
}

pub(crate) fn amount(v: &Value, key: &str) -> Result<Option<f64>> {
    let n = number(v, key)?;
    if n.is_some_and(|x| x < 0.) {
        return Err(format!("{key} 不得小於零"));
    }
    Ok(n)
}

fn rows(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn cycle(v: &Value, flip: Option<f64>) -> Result<Option<f64>> {
    let motion = amount(v, "motion_s")?;
    let count = quantity(v, "flips", 0.)?;
    Ok(match (motion, count) {
        (Some(m), Some(0.)) => Some(m),
        (Some(m), Some(n)) => flip.map(|s| m + s * n),
        _ => None,
    })
}

// All times are non-overlapping machine occupancy. Setup and extra costs accrue
// once per batch. Charge raw material and wear to all blanks, including rejects.
pub(crate) fn costs(input: &Value, incomplete: bool) -> Result<Value> {
    let order = &input["order"];
    let mut missing = Vec::new();
    let qty = quantity(order, "qty", 1.)?;
    let good = quantity(order, "good_qty", 0.)?;
    if matches!((qty,good),(Some(n),Some(g)) if g>n) {
        return Err("合格交貨件數不得超過投料件數".into());
    }
    let setup = amount(order, "setup_min")?;
    let other = amount(order, "other_s")?;
    let measure = amount(order, "measure_s")?;
    let flip = amount(order, "flip_s")?;
    let motion = amount(input, "motion_s")?;
    let flips = quantity(input, "flips", 0.)?;
    let rate = amount(order, "rate")?;
    let material = amount(order, "material")?;
    let wear = amount(order, "wear")?;
    let extra = amount(order, "extra")?;
    let fixture = if order["quote"].is_object() {
        amount(order, "fixture_batch")?
    } else {
        Some(0.)
    };
    let price = amount(order, "price")?;
    let actual = amount(order, "actual_min")?.map(|m| m * 60.);
    let flip_total = if flips == Some(0.) {
        Some(0.)
    } else {
        flips.zip(flip).map(|(n, s)| n * s)
    };
    for (val, label) in [
        (qty, "投料件數"),
        (setup, "整批架機時間"),
        (motion, "程式運動時間"),
        (
            other,
            if order.get("load_s").is_some() {
                "每件裝卸時間"
            } else {
                "每件換刀與裝卸時間"
            },
        ),
        (measure, "每件量測占機時間"),
        (flips, "翻面次數"),
    ] {
        if val.is_none() {
            missing.push(label)
        }
    }
    if flips.is_some_and(|n| n > 0.) && flip.is_none() {
        missing.push("翻面與找正時間")
    }
    if incomplete {
        missing.push("未計時的機台動作");
    }
    let known_s = setup.unwrap_or_default() * 60.
        + qty.unwrap_or_default()
            * [motion, other, measure, flip_total]
                .into_iter()
                .flatten()
                .sum::<f64>();
    let total_s = missing.is_empty().then_some(known_s);
    for (val, label) in [
        (rate, "機台費率"),
        (material, "單件材料"),
        (wear, "單件刀耗"),
        (fixture, "整批治具分攤"),
        (extra, "整批其他成本"),
    ] {
        if val.is_none() {
            missing.push(label)
        }
    }
    let fixed = extra.unwrap_or_default()
        + fixture.unwrap_or_default()
        + qty.unwrap_or_default() * (material.unwrap_or_default() + wear.unwrap_or_default());
    let known_cost = fixed + known_s * rate.unwrap_or_default() / 3600.;
    let total = missing.is_empty().then_some(known_cost);
    let delivered = good.filter(|g| *g > 0.);
    if delivered.is_none() {
        missing.push("合格交貨件數")
    }
    if price.is_none() && !order["quote"].is_object() {
        missing.push("未稅單價")
    }
    let unit = total.zip(delivered).map(|(sum, n)| sum / n);
    let margin = total
        .zip(delivered)
        .zip(price)
        .map(|((sum, n), p)| n * p - sum);
    // Setup, handling and inspection are common assumptions for the alternatives.
    // Subtract only comparable figures. Never turn a missing flip time into zero.
    let alternative = &input["alternative"];
    let saved_s = cycle(input, flip)?
        .zip(cycle(alternative, flip)?)
        .zip(qty)
        .map(|((t1, t2), n)| (t1 - t2) * n);
    let saved_cost = saved_s.zip(rate).map(|(s, r)| s * r / 3600.);
    let actual_delta_s = actual
        .zip(total_s)
        .map(|(observed, predicted)| observed - predicted);
    let actual_cost = if [rate, qty, material, wear, extra, fixture]
        .iter()
        .all(Option::is_some)
    {
        actual.zip(rate).map(|(t, r)| fixed + t * r / 3600.)
    } else {
        None
    };
    Ok(
        json!({"known_s":known_s,"total_s":total_s,"known_cost":known_cost,"total":total,
        "unit":unit,"margin":margin,"missing":missing,"saved_s":saved_s,"saved_cost":saved_cost,
        "actual_s":actual,"actual_delta_s":actual_delta_s,"actual_cost":actual_cost}),
    )
}

fn item_id(v: &Value) -> Result<&str> {
    v["id"]
        .as_str()
        .filter(|id| !id.trim().is_empty() && id.len() <= 256)
        .ok_or_else(|| "每項必須有不重複的文字識別碼".into())
}

fn inspection(data: &Value) -> Result<Value> {
    let mut ids = BTreeSet::new();
    let mut report = Vec::new();
    let mut status = if rows(data).is_empty() {
        "missing"
    } else {
        "pass"
    };
    for row in rows(data) {
        let id = item_id(row)?;
        if !ids.insert(id) {
            return Err(format!("重複的量測項目 {id}"));
        }
        let nominal = number(row, "nominal")?;
        let min = number(row, "min")?;
        let max = number(row, "max")?;
        let actual = number(row, "actual")?;
        let verdict = match (min, max, actual) {
            (Some(lo), Some(hi), _) if lo > hi => return Err(format!("{id} 下限不得高於上限")),
            (Some(lo), Some(hi), Some(x)) if x < lo || x > hi => "fail",
            (Some(_), Some(_), Some(_)) if nominal.is_some() => "pass",
            _ => "missing",
        };
        if verdict == "fail" || (status == "pass" && verdict == "missing") {
            status = verdict
        }
        let deviation = actual.zip(nominal).map(|(x, target)| x - target);
        report.push(json!({"id":id,"status":verdict,"deviation":deviation}));
    }
    Ok(json!({"status":status,"rows":report}))
}

const BASIS: [(&str, &str); 9] = [
    ("cad", "CAD 模型"),
    ("drawing", "圖號"),
    ("revision", "圖面版次"),
    ("material", "材質"),
    ("stock", "毛坯"),
    ("machine", "機台"),
    ("fixture", "夾具"),
    ("tools", "刀具與刀補"),
    ("post", "後處理"),
];

fn present(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::String(t) => !t.trim().is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::Object(o) => !o.is_empty(),
        _ => true,
    }
}

// The same content digest can identify a printout. It is not a signature.
fn fingerprint(s: &Value) -> Result<Option<String>> {
    if s.is_null() {
        return Ok(None);
    }
    let obj = s.as_object().ok_or("工藝快照必須是物件")?;
    for key in ["holes", "setups"] {
        if let Some(v) = obj.get(key).filter(|v| !v.is_null()) {
            if !v.is_array() {
                return Err(format!("工藝快照 {key} 必須是陣列"));
            }
            let mut ids = BTreeSet::new();
            for item in rows(v) {
                let id = item_id(item)?;
                if !ids.insert(id) {
                    return Err(format!("工藝快照 {key} 有重複識別碼 {id}"));
                }
            }
        }
    }
    Ok(Some(sha256_hex(
        &serde_json::to_vec(s).map_err(|e| e.to_string())?,
    )))
}

fn recognized(h: &Value) -> bool {
    ["x", "y"].iter().all(|k| h[*k].is_number())
        && (h["top"].is_null() || h["top"].is_number())
        && h["bottom"]
            .as_f64()
            .is_some_and(|z| z < h["top"].as_f64().unwrap_or_default())
        && h["dia"].as_f64().is_some_and(|d| d > 0.)
        && h["through"].is_boolean()
}

fn reviewed_exclusion(h: &Value) -> bool {
    let r = &h["rule"];
    r["kind"] == "omit"
        && ["reason", "reviewer"]
            .iter()
            .all(|key| r[*key].as_str().is_some_and(|s| !s.trim().is_empty()))
}

fn usable_rule(h: &Value) -> bool {
    let r = &h["rule"];
    if (!h["kind"].is_null() && h["kind"] != "hole")
        || h["top"].as_f64().unwrap_or_default().abs() > 1e-5
    {
        return false;
    }
    if !h["side"].is_null()
        && !(r["entry"] == h["side"]
            || (h["through"] == true && matches!(r["entry"].as_str(), Some("A" | "B" | "either"))))
    {
        return false;
    }
    match r["kind"].as_str() {
        Some("drill" | "peck") => true,
        Some("tap") => {
            let positive = |key: &str| r[key].as_f64().filter(|n| *n > 0.);
            let d = h["dia"].as_f64().unwrap_or_default();
            let deep =
                h["top"].as_f64().unwrap_or_default() - h["bottom"].as_f64().unwrap_or_default();
            positive("nominal").is_some_and(|n| (n - d).abs() <= 1e-5)
                && positive("pilot").is_some_and(|p| p < d)
                && positive("pitch").is_some_and(|p| p < d)
                && positive("threadDepth").is_some_and(|p| {
                    if h["through"] == true {
                        p <= deep
                    } else {
                        p < deep
                    }
                })
                && matches!(r["hand"].as_str(), Some("left" | "right"))
        }
        _ => false,
    }
}

fn valid_frame(t: &Value) -> bool {
    let vector = |v: &Value| rows(v).len() == 3 && rows(v).iter().all(Value::is_number);
    vector(&t["model_origin_mm"])
        && rows(&t["model_axes"]).len() == 3
        && rows(&t["model_axes"]).iter().all(vector)
}

fn same_geometry(old: &Value, new: &Value) -> bool {
    let geometry = |v: &Value| {
        let mut item = v.clone();
        if let Some(m) = item.as_object_mut() {
            m.remove("rule");
        }
        item
    };
    recognized(old) && recognized(new) && geometry(old) == geometry(new)
}

fn nc_hash(s: &Value) -> Option<String> {
    s["nc"]
        .as_str()
        .filter(|v| !v.trim().is_empty())
        .map(|nc| sha256_hex(nc.as_bytes()))
}

fn reuse(input: &Value, digest: &Option<String>) -> Result<Value> {
    let s = &input["snapshot"];
    let p = &input["previous"];
    let prev = fingerprint(p)?;
    let compared = prev.is_some() && digest.is_some();
    let invalidated = prev.is_some() && &prev != digest;
    let present_all = |v: &Value| BASIS.iter().all(|(k, _)| present(&v[*k]));
    let setups = rows(&s["setups"]);
    let complete = present_all(s)
        && !rows(&s["holes"]).is_empty()
        && !setups.is_empty()
        && rows(&s["holes"])
            .iter()
            .all(|h| reviewed_exclusion(h) || (recognized(h) && usable_rule(h)))
        && setups
            .iter()
            .all(|t| valid_frame(t) && nc_hash(t).is_some());
    let mut changed = Vec::<String>::new();
    let mut unchanged = Vec::<String>::new();
    let mut details = Vec::new();
    let mut reusable = Vec::new();
    let mut candidates = Vec::new();
    let mut first = setups.len();
    if compared {
        for (key, label) in BASIS {
            if p[key] != s[key] {
                changed.push(label.to_owned());
                first = 0
            } else if present(&s[key]) {
                unchanged.push(label.to_owned())
            }
        }
        for (key, label) in [("guard", "夾持與防撞設定"), ("equipment", "設備組合")] {
            if p[key] != s[key] {
                changed.push(label.to_owned());
                first = 0;
            } else if present(&s[key]) {
                unchanged.push(label.to_owned());
            }
        }
        let mut previous: BTreeMap<_, _> = rows(&p["holes"])
            .iter()
            .map(|h| (h["id"].as_str().unwrap(), h))
            .collect();
        // Recipes describe machining intent only, never a prior tool, NC or approval.
        // A tool/fixture change requires fresh planning even with transferable intent.
        let compatible = ["cad", "drawing", "material", "machine", "post", "stock"]
            .iter()
            .all(|k| present(&s[*k]) && present(&p[*k]))
            && ["drawing", "material", "machine", "post", "stock"]
                .iter()
                .all(|k| s[*k] == p[*k]);
        for h in rows(&s["holes"]) {
            let id = item_id(h)?;
            let old = previous.remove(id);
            let reason = match old {
                None => "新增孔位",
                Some(o) if !recognized(o) || !recognized(h) => "缺少孔位或孔深資料",
                Some(o) if !same_geometry(o, h) => "孔位、尺寸或進刀面變更",
                Some(o) if o["rule"] != h["rule"] => "加工要求或牙規變更",
                Some(_) => "",
            };
            if reason.is_empty() {
                unchanged.push(format!("{id} 孔位與要求"))
            } else {
                changed.push(format!("{id} {reason}"));
                first = 0;
            }
            let unassigned = h["rule"].is_null() || h["rule"]["kind"] == "review";
            let candidate = old.filter(|o| {
                compatible
                    && same_geometry(o, h)
                    && usable_rule(o)
                    && (o["rule"] == h["rule"] || unassigned)
            });
            if let Some(o) = candidate {
                reusable.push(id);
                candidates.push(json!({"id":id,"rule":o["rule"]}));
            }
            let detail = if candidate.is_some() {
                "可帶入工法草稿，須重新核對刀具、裝夾與圖面"
            } else if !reason.is_empty() {
                reason
            } else if !compatible {
                "工法適用條件不同或缺漏"
            } else {
                "原工法未完整指定"
            };
            details.push(json!({"id":id,"reason":detail}));
        }
        for id in previous.keys() {
            changed.push(format!("{id} 孔位移除"));
            details.push(json!({"id":id,"reason":"孔位移除"}));
            first = 0;
        }
        let prior = rows(&p["setups"]);
        for (index, t) in setups.iter().enumerate() {
            let id = item_id(t)?;
            let old = prior.get(index);
            let reason = match old {
                None => "新增裝夾",
                Some(o) if o["id"] != t["id"] => "裝夾次序或方向變更",
                Some(o) if o["nc"] != t["nc"] => "NC 變更",
                Some(o) if o != t => "裝夾、零點或刀具設定變更",
                _ => "",
            };
            if !reason.is_empty() {
                changed.push(format!("{id} {reason}"));
                first = first.min(index);
            } else if present(&t["nc"]) {
                unchanged.push(format!("{id} 裝夾及 NC"))
            }
        }
        for removed in prior.iter().skip(setups.len()) {
            changed.push(format!("{} 裝夾移除", item_id(removed)?));
        }
        // Include unrecognised extension fields in the dependency analysis.
        if p.as_object()
            .unwrap()
            .keys()
            .chain(s.as_object().unwrap().keys())
            .any(|k| {
                !["holes", "setups", "guard", "equipment"].contains(&k.as_str())
                    && !BASIS.iter().any(|(name, _)| name == k)
                    && p[k] != s[k]
            })
            || (invalidated && changed.is_empty())
        {
            changed.push("其他工藝資料變更".into());
            first = 0;
        }
    }
    if !compared || !complete {
        first = 0
    }
    let reverify = setups[first..].iter().map(|t| &t["id"]).collect::<Vec<_>>();
    Ok(
        json!({"compared":compared,"invalidated":invalidated,"previous_sha256":prev,"complete":complete,
        "changed":changed,"unchanged":unchanged,"reverify":reverify,"reusable":reusable,
        "details":details,"candidates":candidates}),
    )
}

fn release(
    input: &Value,
    digest: &Option<String>,
    inspection: &Value,
    reuse: &Value,
) -> Result<Value> {
    let s = &input["snapshot"];
    let mut blockers = Vec::new();
    for b in rows(&input["blockers"]) {
        let text = b.as_str().ok_or("待處理事項必須為文字陣列")?;
        if !text.trim().is_empty() {
            blockers.push(text.to_string())
        }
    }
    if reuse["invalidated"] == true {
        blockers.push("工藝版本不同，舊版作業單與下游驗證不得沿用".into())
    }
    if let Some(operator) = input.get("operator_sha256").filter(|v| !v.is_null()) {
        if digest.is_none() || operator.as_str() != digest.as_deref() {
            blockers.push("作業單識別碼不符，停止並通知負責人".into());
        }
    }
    for (key, label) in BASIS {
        if !present(&s[key]) {
            blockers.push(format!("未核對{label}"))
        }
    }
    let tools = rows(&s["tools"]);
    if tools.is_empty()
        || tools.iter().any(|t| {
            ["holder_length_mm", "holder_diameter_mm", "stickout_mm"]
                .iter()
                .any(|k| !t[*k].as_f64().is_some_and(|v| v > 0.))
        })
    {
        blockers.push("未檢查刀柄外形或實際伸出量".into())
    }
    if rows(&s["holes"]).is_empty() {
        blockers.push("尚未指定孔加工要求".into())
    }
    for h in rows(&s["holes"]) {
        let id = item_id(h)?;
        if reviewed_exclusion(h) {
            continue;
        }
        if !recognized(h) || !usable_rule(h) {
            blockers.push(format!("{id} 孔形或加工要求待核對"));
        } else if h["rule"]["kind"] == "tap" && s["post"] != "linuxcnc" {
            blockers.push(format!("{id} 同步攻牙後處理尚未支援"));
        }
        if h["through"] == false {
            blockers.push(format!("{id} 盲孔全徑深度與孔底形狀待核對"))
        }
    }
    let programs = rows(&input["programs"]);
    let setups = rows(&s["setups"]);
    if programs.len() != setups.len() || setups.is_empty() {
        blockers.push("未取得每一面對應的 NC 回讀結果".into())
    }
    for (i, setup) in setups.iter().enumerate() {
        let id = item_id(setup)?;
        if !valid_frame(setup) {
            blockers.push(format!("{id} 尚未確認裝夾方向及原點"));
        }
        let Some(p) = programs.get(i) else { continue };
        let hash = nc_hash(setup);
        if p["id"] != id
            || hash.is_none()
            || p["nc_sha256"].as_str() != hash.as_deref()
            || p["nc"] != setup["nc"]
            || p["origin_mm"] != setup["origin_mm"]
            || p["wcs"] != setup["wcs"]
            || p["verified"] != true
        {
            blockers.push(format!("{id} NC、順序或回讀結果不符"));
        }
        if i > 0 {
            let predecessor = &programs[i - 1];
            if !present(&predecessor["stock"]["after_sha256"])
                || p["stock"]["before_sha256"] != predecessor["stock"]["after_sha256"]
                || !present(&predecessor["revision"])
                || p["depends_on"] != predecessor["revision"]
            {
                blockers.push(format!("{id} 前序剩料不明或版本不符"));
            }
        }
        let scope = &p["scope"];
        if !s["guard"].is_null() {
            let report = &p["guard"];
            let threshold = s["guard"]["warning_mm"].as_f64();
            let minimum = report["closest"]["clearance_mm"].as_f64();
            let valid = report["side"] == setup["id"]
                && report["segments"].as_u64().is_some_and(|n| n > 0)
                && threshold.is_some_and(|mm| (0.1..=10.).contains(&mm))
                && report["warning_mm"].as_f64() == threshold;
            if !valid || minimum.is_none() {
                blockers.push(format!("{id} 防撞軌跡缺漏或門檻已變更，必須重新回讀"));
            } else if !report["first"].is_null()
                || report["status"] == "collision"
                || minimum.is_some_and(|mm| mm <= 0.)
            {
                blockers.push(format!("{id} 刀具組件或機件干涉，禁止使用本版程式"));
            } else if report["status"] == "near" || minimum <= threshold {
                blockers.push(format!("{id} 有近接風險，須覆核刀具與夾持"));
            } else if report["status"] != "clear" || rows(&report["bodies"]).is_empty() {
                blockers.push(format!("{id} 防撞檢查缺少治具或判定結果"));
            }
        }
        if !scope["not_checked"].is_array() || !rows(&scope["not_checked"]).is_empty() {
            blockers.push(format!("{id} 碰撞檢查範圍不完整"));
        }
        if p["events"]["count"].as_u64().is_some_and(|n| n > 0)
            || matches!(
                p["verdict"].as_str(),
                Some("collision" | "undecided" | "overtravel" | "readback_failed")
            )
        {
            blockers.push(format!("{id} 發生干涉、超程、未判定事件或回讀異常"));
        }
    }
    for (key, label) in [
        ("revision", "版次"),
        ("orientation", "工件朝向"),
        ("tools", "實刀與刀補"),
        ("fixture", "夾持與靠邊"),
        ("zero", "原點與找正"),
    ] {
        if input["checks"][key] != true {
            blockers.push(format!("待核對{label}"))
        }
    }
    match inspection["status"].as_str() {
        Some("fail") => blockers.push("首件超差，停止並通知負責人".into()),
        Some("pass") => {}
        _ => blockers.push("首件量測尚未完成".into()),
    }
    // Supplied records can identify discrepancies, but cannot authenticate a
    // commissioning session, an operator or an approval. Never accept a bypass flag.
    blockers.push("僅供虛擬覆核，未驗證實機調機紀錄、受控試切與量產授權".into());
    let mut seen = BTreeSet::new();
    blockers.retain(|b| seen.insert(b.clone()));
    Ok(json!({"allowed":false,"virtual_only":true,"blockers":blockers}))
}

pub fn run(input: &Value) -> Result<Value> {
    if !input.is_object() {
        return Err("請提供工單物件".into());
    }
    for k in ["order", "checks", "alternative"] {
        if !input[k].is_null() && !input[k].is_object() {
            return Err(format!("{k} 必須是物件"));
        }
    }
    for k in ["measurements", "blockers", "programs"] {
        if !input[k].is_null() && !input[k].is_array() {
            return Err(format!("{k} 必須是陣列"));
        }
    }
    let strategies = crate::factory_strategy::compare(input)?;
    let cost = if strategies["rows"].is_array() {
        let active = input["active"].as_u64().unwrap_or(0) as usize;
        if strategies["rows"][active]["cost"].is_object() {
            strategies["rows"][active]["cost"].clone()
        } else {
            costs(&json!({"order":input["order"]}), true)?
        }
    } else {
        costs(input, false)?
    };
    let inspection = inspection(&input["measurements"])?;
    let digest = fingerprint(&input["snapshot"])?;
    let comparison = reuse(input, &digest)?;
    let release = release(input, &digest, &inspection, &comparison)?;
    let setup_digests = rows(&input["snapshot"]["setups"])
        .iter()
        .map(|s| json!({"id":s["id"],"nc_sha256":nc_hash(s)}))
        .collect::<Vec<_>>();
    let mut report = json!({"cost":cost,"strategies":strategies,"inspection":inspection,"release":release,"reuse":comparison,
        "snapshot_sha256":digest,"setup_digests":setup_digests});
    if !input["floor"].is_null() {
        report["floor"] = crate::factory_floor::evaluate(input, &report);
    }
    Ok(report)
}
