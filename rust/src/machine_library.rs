//! The workbench and Python share this single-row SQLite library.
//! BEGIN IMMEDIATE serializes the revision check and the update across processes.
use axiscam::project_store::data_directory;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::{collections::HashSet, time::Duration};

fn record(update: &Value) -> Result<Value, String> {
    let profiles = update["profiles"]
        .as_array()
        .ok_or("無效的機台設定檔清單")?;
    let mut ids = HashSet::new();
    let mut names = HashSet::new();
    for p in profiles {
        if p["kind"] != "machine_profile"
            || p["version"] != 1
            || ["id", "name", "architecture", "post"]
                .iter()
                .any(|&k| p[k].as_str().is_none_or(|s| s.trim().is_empty()))
            || !p["machine"].is_object()
            || !p["options"].is_object()
            || !p["m_codes"].is_array()
        {
            return Err("無效的機台設定檔".into());
        }
        if !ids.insert(p["id"].as_str().unwrap()) || !names.insert(p["name"].as_str().unwrap()) {
            return Err("機台識別碼及名稱必須唯一".into());
        }
    }
    let selected = &update["defaultId"];
    if !selected.is_null() && selected.as_str().is_none_or(|s| !ids.contains(s)) {
        return Err("無效的預設機台".into());
    }
    Ok(json!({"profiles":profiles,"defaultId":selected}))
}

pub fn library(update: Option<&Value>) -> Result<Value, String> {
    let dir = data_directory()?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let error = |e: rusqlite::Error| e.to_string();
    let mut db = Connection::open(dir.join("machines.sqlite3")).map_err(error)?;
    db.busy_timeout(Duration::from_secs(5)).map_err(error)?;
    db.execute("CREATE TABLE IF NOT EXISTS library (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL)",[]).map_err(error)?;
    let mode = if update.is_some() {
        TransactionBehavior::Immediate
    } else {
        TransactionBehavior::Deferred
    };
    let tx = db.transaction_with_behavior(mode).map_err(error)?;
    let row: Option<(i64, String)> = tx
        .query_row("SELECT revision, data FROM library WHERE id=1", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .optional()
        .map_err(error)?;
    let (revision, data) = row.unwrap_or_else(|| (0, r#"{"profiles":[],"defaultId":null}"#.into()));
    let mut result = if let Some(update) = update {
        if update["revision"].as_i64().ok_or("無效的機台庫修訂")? != revision {
            return Err("REVISION_CONFLICT: 機台庫已被其他工作台更新，請重新載入後再編輯。".into());
        }
        let saved = record(update)?;
        tx.execute(
            "INSERT OR REPLACE INTO library VALUES (1, ?, ?)",
            (
                revision.checked_add(1).ok_or("無效的機台庫修訂")?,
                saved.to_string(),
            ),
        )
        .map_err(error)?;
        saved
    } else {
        serde_json::from_str(&data).map_err(|e| e.to_string())?
    };
    tx.commit().map_err(error)?;
    result
        .as_object_mut()
        .ok_or("無效的機台設定檔清單")?
        .insert(
            "revision".into(),
            json!(revision + i64::from(update.is_some())),
        );
    Ok(result)
}
