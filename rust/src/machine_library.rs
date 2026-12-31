//! The local workbench's machine profiles, kept across ports and sessions in
//! `OPEN_JCAM_DATA_DIR/machines.sqlite3` (the file the Python host wrote, read unchanged).

use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::HashSet;

#[path = "schedule_store.rs"]
mod schedule_store;
#[path = "station_store.rs"]
mod station_store;

/// Why an update was refused: a newer revision was saved elsewhere, or the request is invalid.
pub enum Refusal {
    Conflict(String),
    Invalid(String),
}

impl From<rusqlite::Error> for Refusal {
    fn from(e: rusqlite::Error) -> Self {
        Refusal::Invalid(e.to_string())
    }
}

fn invalid(message: &str) -> Refusal {
    Refusal::Invalid(message.into())
}

fn open() -> Result<Connection, Refusal> {
    let home = axiscam::project_store::data_directory().map_err(Refusal::Invalid)?;
    std::fs::create_dir_all(&home).map_err(|e| Refusal::Invalid(e.to_string()))?;
    let db = Connection::open(home.join("machines.sqlite3"))?;
    db.busy_timeout(std::time::Duration::from_secs(5))?;
    db.execute(
        "CREATE TABLE IF NOT EXISTS library (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL)",
        [],
    )?;
    Ok(db)
}

fn with_revision(data: &str, revision: i64) -> Result<Value, Refusal> {
    let mut record: Value = serde_json::from_str(data).map_err(|e| Refusal::Invalid(e.to_string()))?;
    let map = record.as_object_mut().ok_or_else(|| invalid("無效的機台庫"))?;
    map.insert("revision".into(), json!(revision));
    Ok(record)
}

const EMPTY: &str = r#"{"profiles": [], "defaultId": null}"#;
// Distinct rows and optimistic revisions keep equipment changes independent
// of the existing machine profile and commissioning records.
const MACHINES: i64 = 1;
const EQUIPMENT: i64 = 2;
const HISTORY: i64 = 3;
const MONITOR: i64 = 4;
const SCHEDULE: i64 = 5;
const PROOF: i64 = 6;
const EMPTY_MONITOR: &str = r#"{"stations":[],"plans":[]}"#;
const EMPTY_HISTORY: &str = r#"{"batches":[],"drafts":[],"decisions":[]}"#;

/// The current library with its revision.
pub fn read() -> Result<Value, Refusal> {
    read_collection(MACHINES)
}

pub fn read_factory() -> Result<Value, Refusal> {
    read_collection(EQUIPMENT)
}

pub fn read_history() -> Result<Value, Refusal> {
    let record = read_collection(HISTORY)?;
    check_history(&record)?;
    Ok(record)
}

fn read_collection(id: i64) -> Result<Value, Refusal> {
    read_from(&open()?, id)
}

fn read_from(db: &Connection, id: i64) -> Result<Value, Refusal> {
    let row: Option<(i64, String)> =
        db.query_row("SELECT revision, data FROM library WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
    let empty = match id {
        HISTORY => EMPTY_HISTORY,
        MONITOR => EMPTY_MONITOR,
        SCHEDULE => schedule_store::EMPTY,
        PROOF => station_store::EMPTY,
        _ => EMPTY,
    };
    let (revision, data) = row.unwrap_or_else(|| (0, empty.into()));
    with_revision(&data, revision)
}

fn valid_profile(profile: &Value) -> bool {
    let text = |k: &str| profile.get(k).and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty());
    profile.get("kind").and_then(Value::as_str) == Some("machine_profile")
        && profile.get("version").and_then(Value::as_i64) == Some(1)
        && profile.get("version").is_some_and(|v| v.is_i64() || v.is_u64())
        && ["id", "name", "architecture", "post"].into_iter().all(text)
        && profile.get("machine").is_some_and(Value::is_object)
        && profile.get("options").is_some_and(Value::is_object)
        && profile.get("m_codes").is_some_and(Value::is_array)
}

/// Saves the profiles when `revision` is the one stored, and returns the new record.
pub fn update(update: &Value) -> Result<Value, Refusal> {
    save_collection(MACHINES, update)
}

pub fn update_factory(update: &Value) -> Result<Value, Refusal> {
    save_collection(EQUIPMENT, update)
}

pub fn update_history(update: &Value) -> Result<Value, Refusal> {
    check_history(update)?;
    save_collection(HISTORY, update)
}

// The observer is a separate collection. It stores identities and time
// intervals, never a destination to fetch or a machine control payload.
pub fn read_monitor() -> Result<Value, Refusal> {
    let data = read_collection(MONITOR)?;
    check_monitor(&data)?;
    Ok(data)
}

pub fn update_monitor(data: &Value) -> Result<Value, Refusal> {
    check_monitor(data)?;
    save_collection(MONITOR, data)
}

pub fn read_schedule() -> Result<Value, Refusal> {
    let data = read_collection(SCHEDULE)?;
    schedule_store::check(&data)?;
    Ok(data)
}

pub fn update_schedule(data: &Value) -> Result<Value, Refusal> {
    schedule_store::check(data)?;
    save_collection(SCHEDULE, data)
}

pub fn read_proof() -> Result<Value, Refusal> {
    let data = read_collection(PROOF)?;
    station_store::check(&data)?;
    Ok(data)
}

pub fn update_proof(data: &Value) -> Result<Value, Refusal> {
    station_store::check(data)?;
    save_collection(PROOF, data)
}

fn monitor_fields(v: &Value) -> bool {
    match v {
        Value::Object(fields) => fields.iter().all(|(k, child)| {
            !["url", "token", "password", "cookie", "authorization", "secret"]
                .iter()
                .any(|field| k.to_ascii_lowercase().contains(field))
                && monitor_fields(child)
        }),
        Value::Array(items) => items.iter().all(monitor_fields),
        _ => true,
    }
}

fn check_monitor(data: &Value) -> Result<(), Refusal> {
    let bad = || invalid("機台監看紀錄格式無效。");
    if data.as_object().is_none_or(|m| m.len() != 3)
        || !data["revision"].as_u64().is_some_and(|r| r < 9_007_199_254_740_991)
        || !history_fields(data, 0)
        || !monitor_fields(data)
    {
        return Err(bad());
    }
    for (key, limit) in [("plans", 256), ("stations", 128)] {
        let rows = data[key].as_array().filter(|v| v.len() <= limit).ok_or_else(bad)?;
        let mut ids = HashSet::new();
        for row in rows {
            if row["demo"] != false
                || !row["id"].as_str().is_some_and(|s| !s.is_empty() && s.trim() == s && s.len() <= 512 && ids.insert(s))
                || !row["at"].as_str().is_some_and(history_time)
            {
                return Err(bad());
            }
            if key == "plans" {
                if !row["routes"].as_array().is_some_and(|v| (1..=64).contains(&v.len()))
                    || row["base"]["demo"] != false || row["base"]["id"] != row["id"]
                    || !row["base"]["job"].as_str().is_some_and(|s|
                        s.len() == 64 && s.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)))
                {
                    return Err(bad());
                }
            } else if !row["segments"].as_array().is_some_and(|v| v.len() <= 8192)
                || !row["batches"].as_array().is_some_and(|v| v.len() <= 1024)
                || !row["stats"].is_object() || !row["device"].is_string()
            {
                return Err(bad());
            }
        }
    }
    Ok(())
}

// The records describe shop observations. Machine instructions, geometry and
// production authorizations must never be restored from the feedback history.
fn history_fields(v: &Value, depth: usize) -> bool {
    if depth > 32 {
        return false;
    }
    match v {
        Value::Array(rows) => rows.iter().all(|r| history_fields(r, depth + 1)),
        Value::Object(map) => map.iter().all(|(k, child)| {
            let field = k.to_ascii_lowercase();
            let key = field.replace(['-', '_', ' '], "");
            !field.split(['-', '_', ' ']).any(|part| part == "nc")
                && !key.starts_with("nc")
                && !["gcode", "program", "cad", "exchangebase64", "checks", "release", "approval"]
                    .iter().any(|keyword| key.contains(*keyword))
                && !matches!(key.as_str(), "prototype" | "proto" | "constructor")
                && history_fields(child, depth + 1)
        }),
        _ => true,
    }
}

// UTC timestamps written by the shop-floor capture UI. Check the calendar
// explicitly so a malformed local backup cannot roll into a different month.
fn history_time(s: &str) -> bool {
    let Some(s) = s.strip_suffix('Z') else { return false };
    if !s.is_ascii() || !matches!(s.len(), 19 | 23)
        || !s.bytes().zip(b"0000-00-00T00:00:00.000").all(|(c, &mark)| {
            (mark == b'0' && c.is_ascii_digit()) || c == mark
        })
    {
        return false;
    }
    let n = |i: usize| s[i..i + 2].parse::<usize>().unwrap_or(100);
    let year = n(0) * 100 + n(2);
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match n(5) {
        2 => if leap { 29 } else { 28 },
        4 | 6 | 9 | 11 => 30,
        1..=12 => 31,
        _ => 0,
    };
    (1..=days).contains(&n(8)) && n(11) < 24 && n(14) < 60 && n(17) < 60
}

fn check_history(data: &Value) -> Result<(), Refusal> {
    let bad = || invalid("實績庫資料格式無效。");
    let id_ok = |s: &str| !s.is_empty() && s.trim() == s && s.chars().count() <= 180;
    if !data["revision"].as_u64().is_some_and(|r| r < 9_007_199_254_740_991)
        || data.as_object().is_none_or(|m| m.len() != 4)
        || !history_fields(data, 0)
    {
        return Err(bad());
    }
    for (kind, max) in [("batches", 2000), ("drafts", 64), ("decisions", 1000)] {
        let rows = data[kind].as_array().filter(|a| a.len() <= max).ok_or_else(bad)?;
        let mut ids = HashSet::new();
        for row in rows {
            let fields = row.as_object().ok_or_else(bad)?;
            if !row["id"].as_str().is_some_and(|s| id_ok(s) && ids.insert(s))
                || row["demo"] != false
                || !row["at"].as_str().is_some_and(history_time)
                || !row["job"].as_str().is_some_and(|s|
                    s.len() == 64 && s.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)))
            {
                return Err(bad());
            }
            if !fields.iter().all(|(key, v)| match key.as_str() {
                "id" | "job" | "at" | "demo" => true,
                "signature" | "baseline" | "actual" | "review" | "timer" | "raw" => v.is_object(),
                "source" | "drawing" | "revision" | "material" | "machine" => v.is_string(),
                "eligibility" => v.is_boolean(),
                "enabled" if kind == "decisions" => v.is_boolean(),
                "factors" if kind == "decisions" => v.is_object(),
                "samples" if kind == "decisions" => v.as_array().is_some_and(|ids|
                    ids.len() <= 2000 && ids.iter().all(|id| id.as_str().is_some_and(id_ok))),
                _ => false,
            }) {
                return Err(bad());
            }
        }
    }
    Ok(())
}

// The UI runs its full tool/holder checks again on import and before use.
// This store accepts equipment snapshots only, never CAD, WCS, NC or approvals.
fn check_equipment(p: &Value) -> Result<(), Refusal> {
    let text = |v: &Value, n: usize| v.as_str().is_some_and(|s| !s.trim().is_empty() && s.chars().count() <= n);
    let number = |v: &Value, l: f64, h: f64| v.as_f64().is_some_and(|x| (l..=h).contains(&x));
    let only = |v: &Value, keys: &[&str]| v.as_object().is_some_and(|o| o.keys().all(|k| keys.contains(&k.as_str())));
    if !only(p, &["kind","version","id","name","machine","machine_name","post","tools","tool_name","mode","material","allowance","guard","vise","rate","handling","pricing"])
        || p["kind"] != "factory_equipment" || p["version"] != 1
        || !text(&p["id"], 80) || !p["id"].as_str().unwrap().bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        || !text(&p["name"], 100) || !text(&p["machine_name"], 100)
        || !matches!(p["post"].as_str(), Some("linuxcnc" | "fanuc" | "mitsubishi" | "siemens" | "grbl"))
        || p["machine"]["model"] != "xyz" || p["machine"].get("turn_blank").is_some()
        || p["material"].as_str().is_none_or(|v| v.len() > 100)
        || !number(&p["allowance"], 0.001, 1000.)
        || !(p["rate"].is_null() || number(&p["rate"], 0., 1e9))
        || p.get("pricing").is_some_and(|q| !only(q,&["kg_rate","density","tool_price","life_min","target_pct","step"])
            || !q.as_object().is_some_and(|a| a.iter().all(|(k,v)| match k.as_str(){
                "target_pct"=>number(v,0.,99.99),
                "step"=>number(v,0.01,10000.) && v.as_f64().is_some_and(|x|(x*100.-(x*100.).round()).abs()<1e-7),
                "density"=>number(v,0.000001,100.),
                "life_min"=>number(v,0.000001,1e6),
                _=>number(v,0.,1e9),
            })))
        || p.get("handling").is_some_and(|h| !only(h, &["flip_s","load_s","measure_s","setup_min"])
            || !h.as_object().is_some_and(|a| a.values().all(|v| number(v, 0., 86400.))))
    {
        return Err(invalid("設備組合的版本、名稱、機型或預設值無效。"));
    }
    axiscam::validate_machine(&p["machine"]).map_err(Refusal::Invalid)?;
    for i in 0..5 {
        let axis = &p["machine"]["limits"][i];
        let park = p["machine"]["park"][i].as_f64();
        if park < axis[0].as_f64() || park > axis[1].as_f64() || (i < 3 && axis[0].as_f64() == axis[1].as_f64()) {
            return Err(invalid("各軸的停機位置須在行程範圍內。"));
        }
    }
    let tools = p["tools"].as_array().ok_or_else(|| invalid("設備缺少刀庫資料。"))?;
    if p["mode"] == "library" && text(&p["tool_name"], 100) {
        axiscam::validate_tools(&p["tools"]).map_err(Refusal::Invalid)?;
        let capacity = p["machine"]["magazine_capacity"].as_u64().unwrap_or(999);
        let (mut slots, mut names) = (HashSet::new(), HashSet::new());
        for t in tools {
            let slot = t["slot"].as_u64().unwrap_or(0);
            let end = slot + t["occupied_slots"].as_u64().unwrap_or(1);
            if slot == 0 || end > capacity + 1 || !(slot..end).all(|i| slots.insert(i))
                || !names.insert(t["id"].as_str()) || t["flute_mm"].as_f64() > t["stickout_mm"].as_f64()
            {
                return Err(invalid("刀號、刀位、刃長或刀庫容量不符。"));
            }
        }
    } else if p["mode"] != "virtual" || p["tool_name"] != "" || !tools.is_empty() {
        return Err(invalid("請指定實刀庫或選擇虛擬試算。"));
    }
    let (v, g) = (&p["vise"], &p["guard"]);
    if !only(v, &["jawHeight","jawWidth","opening","pairs","assumed"])
        || !["jawHeight","jawWidth","opening"].iter().all(|k| number(&v[*k], 0.1, 10000.))
        || !v["assumed"].is_boolean() || v["pairs"].as_str().is_none_or(|s| s.len() > 16384)
        || !only(g, &["warning_mm","jaw_depth_mm","base_thickness_mm","jaw_type","clamps"])
        || !number(&g["warning_mm"], 0.1, 10.)
        || !number(&g["jaw_depth_mm"], 0.1, 1000.) || !number(&g["base_thickness_mm"], 0.1, 1000.)
        || !matches!(g["jaw_type"].as_str(), Some("hard" | "soft"))
    {
        return Err(invalid("虎鉗、鉗口尺寸或預警間隙無效。"));
    }
    let clamps = g["clamps"].as_array().filter(|c| c.len() <= 32).ok_or_else(|| invalid("壓板清單無效。"))?;
    let mut ids: HashSet<&str> = ["vise-base","parallel-low","parallel-high","jaw-low","jaw-high","stock"].into_iter().collect();
    for c in clamps {
        let id = c["id"].as_str().unwrap_or_default();
        if !only(c, &["id","side","min_mm","max_mm"]) || !text(&c["id"], 64) || id.trim()!=id || !ids.insert(id)
            || !matches!(c["side"].as_str(), Some("A" | "B" | "both"))
            || !["min_mm","max_mm"].iter().all(|k| c[*k].as_array().is_some_and(|a|
                a.len() == 3 && a.iter().all(|n| number(n, -10000., 10000.))))
            || !(0..3).all(|i| c["min_mm"][i].as_f64() < c["max_mm"][i].as_f64())
        {
            return Err(invalid("壓板名稱、方向或外框無效。"));
        }
    }
    Ok(())
}

fn save_collection(collection: i64, update: &Value) -> Result<Value, Refusal> {
    save_to(&mut open()?, collection, update)
}

fn save_to(db: &mut Connection, collection: i64, update: &Value) -> Result<Value, Refusal> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let row: Option<(i64, String)> =
        tx.query_row("SELECT revision, data FROM library WHERE id=?1", [collection], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
    let revision = row.as_ref().map(|r| r.0).unwrap_or(0);
    let given = update.get("revision").filter(|v| v.is_i64() || v.is_u64()).and_then(Value::as_i64);
    let Some(given) = given else {
        return Err(invalid("無效的機台庫修訂"));
    };
    if given != revision {
        if collection == SCHEDULE {
            return Err(Refusal::Conflict("排程已變更，請重新讀取。".into()));
        }
        if collection == MONITOR {
            return Err(Refusal::Conflict("機台監看紀錄已變更，請重新讀取。".into()));
        }
        if collection == HISTORY {
            return Err(Refusal::Conflict("實績庫已變更，請重新載入。".into()));
        }
        return Err(Refusal::Conflict("機台庫已被其他工作台更新，請重新載入後再編輯。".into()));
    }
    let record = if collection == PROOF {
        if let Some((_, old)) = row {
            station_store::preserve(&old, update)?;
        }
        json!({"profiles":update["profiles"],"logs":update["logs"]})
    } else if collection == SCHEDULE {
        // Preserve optional schedule fields, including explicit empty lists.
        // The schema is validated again before the transaction commits.
        let mut record = update.clone();
        record.as_object_mut().ok_or_else(|| invalid("排程資料格式無效。"))?.remove("revision");
        record
    } else if collection == MONITOR {
        json!({"stations":update["stations"],"plans":update["plans"]})
    } else if collection == HISTORY {
        json!({"batches":update["batches"],"drafts":update["drafts"],"decisions":update["decisions"]})
    } else {
        profile_record(collection, update)?
    };
    let text = record.to_string();
    let result = with_revision(&text, revision + 1)?;
    if collection == PROOF {
        station_store::check(&result)?;
    }
    if collection == SCHEDULE {
        schedule_store::check(&result)?;
    }
    if collection == MONITOR && result.to_string().len() > 4 * 1024 * 1024 {
        return Err(invalid("機台監看紀錄超過 4 MB，請先匯出。"));
    }
    if collection == HISTORY && result.to_string().len() > 4 * 1024 * 1024 {
        return Err(invalid("實績庫超過 4 MB，請先匯出備份。"));
    }
    tx.execute("INSERT OR REPLACE INTO library VALUES (?1, ?2, ?3)", rusqlite::params![collection, revision + 1, text])?;
    tx.commit()?;
    Ok(result)
}

fn profile_record(collection: i64, update: &Value) -> Result<Value, Refusal> {
    let profiles = update.get("profiles").and_then(Value::as_array).ok_or_else(|| invalid("無效的機台設定檔清單"))?;
    if collection == EQUIPMENT && profiles.len() > 64 {
        return Err(invalid("每個設備庫最多可儲存 64 組設備。"));
    }
    let (mut ids, mut names) = (HashSet::new(), HashSet::new());
    for profile in profiles {
        if collection == EQUIPMENT {
            check_equipment(profile)?;
        } else if !valid_profile(profile) {
            return Err(invalid("無效的機台設定檔"));
        }
        let (id, name) = (profile["id"].as_str().unwrap(), profile["name"].as_str().unwrap());
        if !ids.insert(id) || !names.insert(name) {
            return Err(invalid("機台識別碼及名稱必須唯一"));
        }
    }
    let selected = update.get("defaultId").cloned().unwrap_or(Value::Null);
    if !selected.is_null() && !selected.as_str().is_some_and(|s| ids.contains(s)) {
        return Err(invalid("無效的預設機台"));
    }
    Ok(json!({"profiles": profiles, "defaultId": selected}))
}
