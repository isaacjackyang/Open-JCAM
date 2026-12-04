//! The local workbench's machine profiles, kept across ports and sessions in
//! `OPEN_JCAM_DATA_DIR/machines.sqlite3` (the file the Python host wrote, read unchanged).

use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::HashSet;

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

/// The current library with its revision.
pub fn read() -> Result<Value, Refusal> {
    let db = open()?;
    let row: Option<(i64, String)> =
        db.query_row("SELECT revision, data FROM library WHERE id=1", [], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
    let (revision, data) = row.unwrap_or((0, EMPTY.into()));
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
    let mut db = open()?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let row: Option<(i64, String)> =
        tx.query_row("SELECT revision, data FROM library WHERE id=1", [], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
    let revision = row.map(|r| r.0).unwrap_or(0);
    let given = update.get("revision").filter(|v| v.is_i64() || v.is_u64()).and_then(Value::as_i64);
    let Some(given) = given else {
        return Err(invalid("無效的機台庫修訂"));
    };
    if given != revision {
        return Err(Refusal::Conflict("機台庫已被其他工作台更新，請重新載入後再編輯。".into()));
    }
    let profiles = update.get("profiles").and_then(Value::as_array).ok_or_else(|| invalid("無效的機台設定檔清單"))?;
    let (mut ids, mut names) = (HashSet::new(), HashSet::new());
    for profile in profiles {
        if !valid_profile(profile) {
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
    let record = json!({"profiles": profiles, "defaultId": selected});
    let text = record.to_string();
    tx.execute("INSERT OR REPLACE INTO library VALUES (1, ?1, ?2)", rusqlite::params![revision + 1, text])?;
    tx.commit()?;
    with_revision(&text, revision + 1)
}
