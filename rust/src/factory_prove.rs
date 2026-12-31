//! Read-only G6 comparison. A snapshot, a hash chain or a report reference
//! cannot prove who took measurements, who approved them or what a CNC ran.
//! There is deliberately no transition from this review to physical release.
use crate::stl::sha256_hex;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

const FRESH_MS: u64 = 300_000;
const STAGES: [&str; 4] = ["baseline", "trial", "first", "approval"];
const META: [&str; 5] = ["machine", "controller", "firmware", "fixture", "post"];

fn digest(v: &Value) -> String {
    sha256_hex(v.to_string().as_bytes())
}

fn hash(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        s.len() == 64
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

fn label(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| {
        !s.is_empty() && s.len() <= 1024 && s.trim() == *s && !s.chars().any(char::is_control)
    })
}

fn finite(v: &Value) -> Option<f64> {
    v.as_f64().filter(|n| n.is_finite() && n.abs() <= 1e6)
}

fn xyz(v: &Value) -> Option<[f64; 3]> {
    if v.as_array()?.len() != 3 {
        return None;
    }
    Some([finite(&v[0])?, finite(&v[1])?, finite(&v[2])?])
}

fn array(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn exact_keys(v: &Value, names: &[&str]) -> bool {
    v.as_object()
        .is_some_and(|obj| obj.len() == names.len() && names.iter().all(|k| obj.contains_key(*k)))
}

#[derive(Default)]
struct Issues(Vec<Value>);

impl Issues {
    fn add(&mut self, code: &str, path: &str, message: &str) {
        if self.0.len() < 256 {
            self.0
                .push(json!({"code":code,"path":path,"message":message}));
        } else if self.0.len() == 256 {
            self.0.push(
                json!({"code":"limit","path":"","message":"差異超過顯示上限，請修正後重新核對。"}),
            );
        }
    }

    fn compare<T: PartialEq>(&mut self, field: &str, a: Option<T>, b: Option<T>) {
        if a.is_none() {
            self.add(
                "missing",
                &format!("expected.{field}"),
                "預期值缺漏或無效。",
            );
        }
        if b.is_none() {
            self.add(
                "missing",
                &format!("actual.{field}"),
                "現場讀值缺漏或無效。",
            );
        }
        if a.is_some() && b.is_some() && a != b {
            self.add(
                "mismatch",
                &format!("actual.{field}"),
                "現場值與預期值不同。",
            );
        }
    }
}

// Reordering the magazine export has no effect, but duplicate IDs/slots,
// or substitute tools are discrepancies even on otherwise unused slots.
type Tools<'a> = BTreeMap<&'a str, &'a Value>;
fn index_tools<'a>(data: &'a Value, side: &str, issues: &mut Issues) -> Tools<'a> {
    let mut map = Tools::new();
    let mut slots = BTreeSet::new();
    let rows = array(&data["tools"]);
    if rows.is_empty() || rows.len() > 1024 {
        issues.add(
            "tools",
            &format!("{side}.tools"),
            "請提供本工單實際使用的刀具清單。",
        );
        return map;
    }
    for (i, t) in rows.iter().enumerate() {
        let path = format!("{side}.tools[{i}]");
        let slot = t["slot"].as_u64().filter(|n| (1..=65535).contains(n));
        if !slot.is_some_and(|n| slots.insert(n)) {
            issues.add("slot", &format!("{path}.slot"), "刀位無效或重複。");
        }
        if !label(&t["id"]).is_some_and(|id| map.insert(id, t).is_none()) {
            issues.add("tool_id", &format!("{path}.id"), "實刀識別碼缺漏或重複。");
        }
    }
    map
}

fn compare_tools(a: &Tools, b: &Tools, issues: &mut Issues) {
    for (id, t) in a {
        let path = format!("tools[{id}]");
        let Some(actual) = b.get(id) else {
            issues.add(
                "tool_missing",
                &format!("actual.{path}"),
                "現場刀表缺少指定刀具。",
            );
            continue;
        };
        issues.compare(
            &format!("{path}.slot"),
            t["slot"].as_u64(),
            actual["slot"].as_u64(),
        );
        for field in ["length_mm", "diameter_mm", "offset_mm"] {
            let read = |v: &Value| finite(&v[field]).filter(|n| field == "offset_mm" || *n > 0.);
            issues.compare(&format!("{path}.{field}"), read(t), read(actual));
        }
    }
}

fn expected_program(
    p: &Value,
    prev: Option<&Value>,
    tools: &Tools,
    path: &str,
    issues: &mut Issues,
) {
    let field = |key: &str| format!("expected.{path}.{key}");
    let sum = p["nc"].as_str().map(|s| sha256_hex(s.as_bytes()));
    if p["verified"] != true || sum.is_none() || sum.as_deref() != p["nc_sha256"].as_str() {
        issues.add(
            "readback",
            &field("nc_sha256"),
            "NC 缺回讀驗證或原文與摘要不一致。",
        );
    }
    // Check the same revision/stock chain returned by factory-program.
    let stock = &p["stock"];
    let guard = &p["guard"];
    if !hash(&p["depends_on"])
        || !hash(&p["revision"])
        || !hash(&stock["before_sha256"])
        || !hash(&stock["after_sha256"])
        || prev.is_some_and(|q| {
            p["depends_on"] != q["revision"] || stock["before_sha256"] != q["stock"]["after_sha256"]
        })
    {
        issues.add(
            "chain",
            &field("revision"),
            "工序版本或前後面剩料銜接不符。",
        );
    }
    let warning = finite(&guard["warning_mm"]).filter(|n| (0.1..=10.).contains(n));
    let clearance = finite(&guard["closest"]["clearance_mm"]);
    if guard["status"] != "clear"
        || guard["side"] != p["id"]
        || guard["shank_assumed"] != false
        || !guard["first"].is_null()
        || guard["segments"].as_u64().unwrap_or(0) == 0
        || array(&guard["bodies"]).is_empty()
        || !warning
            .zip(clearance)
            .is_some_and(|(limit, gap)| gap > limit)
        || p["machine_near"] != false
        || !p["scope"]["not_checked"]
            .as_array()
            .is_some_and(Vec::is_empty)
    {
        issues.add(
            "coverage",
            &field("guard"),
            "干涉、近接、推估刀桿或防撞覆蓋不完整。",
        );
    }
    let ops = array(&p["ops"]);
    if ops.is_empty()
        || ops.iter().any(|op| {
            let Some(t) = label(&op["tool"]).and_then(|id| tools.get(id)) else {
                return true;
            };
            op["slot"] != t["slot"]
                || finite(&op["diameter"]).is_none()
                || finite(&op["diameter"]) != finite(&t["diameter_mm"])
        })
    {
        issues.add(
            "operation_tools",
            &field("ops"),
            "工序使用的實刀、刀位或直徑與預期刀表不符。",
        );
    }
}

fn compare_programs(a: &Value, b: &Value, tools: &Tools, issues: &mut Issues) {
    let planned = array(&a["programs"]);
    let actual = array(&b["programs"]);
    if planned.is_empty() || planned.len() > 64 {
        issues.add(
            "programs",
            "expected.programs",
            "須有完整且依序排列的分面回讀程式。",
        );
        return;
    }
    if planned.len() != actual.len() {
        issues.add("program_count", "actual.programs", "載入程式數量不符。");
    }
    let mut seen = BTreeSet::new();
    for (i, p) in planned.iter().enumerate() {
        let path = format!("programs[{i}]");
        if !label(&p["id"]).is_some_and(|id| seen.insert(id)) {
            issues.add(
                "setup_id",
                &format!("expected.{path}.id"),
                "裝夾面代號缺漏或重複。",
            );
        }
        expected_program(
            p,
            i.checked_sub(1).map(|k| &planned[k]),
            tools,
            &path,
            issues,
        );
        let Some(live) = actual.get(i) else {
            continue;
        };
        issues.compare(&format!("{path}.id"), label(&p["id"]), label(&live["id"]));
        let wcs = |v: &Value| v["wcs"].as_u64().filter(|n| (54..=59).contains(n));
        issues.compare(&format!("{path}.wcs"), wcs(p), wcs(live));
        issues.compare(
            &format!("{path}.origin_mm"),
            xyz(&p["origin_mm"]),
            xyz(&live["origin_mm"]),
        );
        let nc = |v: &Value| {
            v["nc"]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty() && !s.contains('\0'))
        };
        if !nc(p) || !nc(live) || p["nc"] != live["nc"] {
            issues.add(
                "nc",
                &format!("actual.{path}.nc"),
                "載入的 NC 原文缺漏或不同，須重新回讀。",
            );
        }
    }
}

// Use the ordered job tool set instead of export row order. A re-read of
// identical values refreshes the time window without rewriting event history.
fn fingerprint(plan: &Value, data: &Value, tools: &Tools) -> String {
    let mut copy = data.clone();
    if let Some(obj) = copy.as_object_mut() {
        obj.remove("captured_at");
        obj.insert("tools".into(), json!(tools.values().collect::<Vec<_>>()));
    }
    digest(&json!(["factory-prove/1", plan, copy]))
}

struct History {
    head: String,
    accepted: usize,
    status: &'static str,
}

fn history(input: &Value, binding: &str, now: u64, issues: &mut Issues) -> History {
    let mut log = History {
        head: digest(&json!(["factory-prove/history/1", binding])),
        accepted: 0,
        status: STAGES[0],
    };
    let Some(events) = input.get("history") else {
        return log;
    };
    let Some(events) = events.as_array().filter(|e| e.len() <= 512) else {
        issues.add("history", "history", "紀錄格式錯誤或筆數超限。");
        return log;
    };
    let mut last = 0;
    let mut references = BTreeSet::new();
    for (i, event) in events.iter().enumerate() {
        let path = format!("history[{i}]");
        let Some(kind) = label(&event["kind"]) else {
            issues.add("history", &path, "紀錄階段無效。");
            break;
        };
        let at = event["at"].as_u64().unwrap_or(0);
        let revoke = kind == "revoke";
        if event["binding"] != binding || event["previous"] != log.head {
            issues.add("stale", &path, "版本或前序紀錄不同，舊紀錄不得沿用。");
            break;
        }
        if !exact_keys(
            event,
            &["kind", "at", "by", "ref", "passed", "previous", "binding"],
        ) || at == 0
            || at > now
            || at < last
            || label(&event["by"]).is_none()
            || !label(&event["ref"]).is_some_and(|r| references.insert(r))
            || !event["passed"].is_boolean()
            || (revoke && event["passed"] != false)
            || matches!(log.status, "revoked" | "failed")
            || (!revoke && (!STAGES.contains(&kind) || kind != log.status))
        {
            issues.add(
                "history",
                &path,
                "請核對紀錄順序、時間、人員與獨立報告編號。",
            );
            break;
        }
        log.head = digest(event);
        log.accepted += 1;
        last = at;
        log.status = if revoke {
            "revoked"
        } else if event["passed"] == false {
            "failed"
        } else {
            STAGES.get(log.accepted).copied().unwrap_or("review")
        };
        if revoke || event["passed"] == false {
            issues.add(
                if revoke { "revoked" } else { "failed" },
                &path,
                "紀錄已撤回或未通過，請交回工程人員覆核。",
            );
        }
    }
    log
}

#[cfg(not(target_arch = "wasm32"))]
pub(super) fn clock_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .and_then(|d| u64::try_from(d.as_millis()).ok())
        .unwrap_or(0)
}
#[cfg(target_arch = "wasm32")]
pub(super) fn clock_ms() -> u64 {
    0
}

/// Called by the native host. Timestamps in the input cannot set this clock.
pub fn run(input: &Value) -> crate::Result<Value> {
    if !input.is_object() {
        return Err("實機核對需要 JSON 物件。".into());
    }
    let now = clock_ms();
    let a = &input["expected"];
    let b = &input["actual"];
    let mut issues = Issues::default();
    if input["version"] != 1 || !hash(&input["plan_sha256"]) {
        issues.add("plan", "plan_sha256", "缺少有效工單版本或資料格式不符。");
    }
    if input.as_object().unwrap().keys().any(|k| {
        !matches!(
            k.as_str(),
            "version" | "plan_sha256" | "expected" | "actual" | "history" | "lot" | "qty"
        )
    }) {
        issues.add("schema", "", "僅接受核對資料，禁止夾帶授權或控制欄位。");
    }
    if input.get("lot").is_some_and(|v| label(v).is_none()) {
        issues.add("lot", "lot", "批次代號無效。");
    }
    if input
        .get("qty")
        .is_some_and(|v| !v.as_u64().is_some_and(|n| (1..=10_000_000).contains(&n)))
    {
        issues.add("qty", "qty", "批量必須為有效正整數。");
    }
    for key in META {
        issues.compare(key, label(&a[key]), label(&b[key]));
    }
    if a.get("fixture_origin_mm").is_some() || b.get("fixture_origin_mm").is_some() {
        issues.compare(
            "fixture_origin_mm",
            xyz(&a["fixture_origin_mm"]),
            xyz(&b["fixture_origin_mm"]),
        );
    }
    let captured = b["captured_at"].as_u64().unwrap_or(0);
    let expires = captured.saturating_add(FRESH_MS);
    if now == 0 || captured == 0 || captured > now || now >= expires {
        issues.add(
            "freshness",
            "actual.captured_at",
            "現場快照缺漏、時間超前或已超過五分鐘，請重新讀取。",
        );
    }
    let expected = index_tools(a, "expected", &mut issues);
    let mut actual = index_tools(b, "actual", &mut issues);
    actual.retain(|id, _| expected.contains_key(*id));
    compare_tools(&expected, &actual, &mut issues);
    compare_programs(a, b, &expected, &mut issues);
    let binding = digest(&json!([
        input["lot"],
        input["qty"],
        fingerprint(&input["plan_sha256"], a, &expected),
        fingerprint(&input["plan_sha256"], b, &actual)
    ]));
    let matched = issues.0.is_empty();
    let log = history(input, &binding, now, &mut issues);
    let status = if matches!(log.status, "failed" | "revoked") {
        log.status
    } else if issues.0.is_empty() {
        log.status
    } else {
        "blocked"
    };
    let next = STAGES.contains(&status).then_some(status);
    Ok(
        json!({"version":1,"allowed":false,"virtual_only":true,"status":status,"matched":matched,
        "issues":issues.0,"binding":binding,"head":log.head,"accepted":log.accepted,"next":next,
        "expires_at":(captured>0 && captured<=now).then_some(expires)}),
    )
}
