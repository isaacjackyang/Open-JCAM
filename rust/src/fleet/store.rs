//! One lease for the whole data directory. A superseded worker may never
//! advance a checkpoint, even if its last HTTP response arrives very late.
use super::{now, Config, Journal, Machine, State};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::time::Duration;
pub(super) type Result<T> = std::result::Result<T, String>;
fn err(e: rusqlite::Error) -> String {
    e.to_string()
}
const LEASE_MS: i64 = 15000;
fn open() -> Result<Connection> {
    let path = axiscam::project_store::data_directory()?;
    std::fs::create_dir_all(&path).map_err(|e| e.to_string())?;
    let db = Connection::open(path.join("fleet.sqlite3")).map_err(err)?;
    db.busy_timeout(Duration::from_secs(5)).map_err(err)?;
    Ok(db)
}
pub(super) fn init() -> Result<()> {
    open()?.execute_batch("PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS service (id INTEGER PRIMARY KEY, owner TEXT, born INTEGER, pulse INTEGER, enabled INTEGER);
    CREATE TABLE IF NOT EXISTS machines (id TEXT PRIMARY KEY, payload TEXT NOT NULL, visible INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY,machine TEXT,at INTEGER,kind TEXT,detail TEXT);
    CREATE INDEX IF NOT EXISTS recent ON events(machine,id DESC);
    CREATE INDEX IF NOT EXISTS expiry ON events(at);
    CREATE TABLE IF NOT EXISTS alerts (id INTEGER PRIMARY KEY AUTOINCREMENT,machine TEXT,at INTEGER,kind TEXT,detail TEXT,ack INTEGER DEFAULT 0,resolved INTEGER);
    CREATE UNIQUE INDEX IF NOT EXISTS one_open ON alerts(machine,kind) WHERE resolved IS NULL;").map_err(err)
}
fn lease(db: &Connection) -> Result<Option<(String, i64, i64)>> {
    db.query_row(
        "SELECT owner,born,pulse FROM service WHERE id=1 AND enabled=1",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )
    .optional()
    .map_err(err)
}
pub(super) fn owner() -> Result<Option<String>> {
    Ok(lease(&open()?)?
        .filter(|r| now() - r.2 < LEASE_MS)
        .map(|r| r.0))
}
pub(super) fn acquire(owner: &str, cfg: &Config) -> Result<()> {
    let mut db = open()?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(err)?;
    if lease(&tx)?.is_some_and(|r| now() - r.2 < LEASE_MS) {
        return Err("已有背景採集程序。".into());
    }
    tx.execute(
        "INSERT OR REPLACE INTO service VALUES (1,?1,?2,?2,1)",
        params![owner, now()],
    )
    .map_err(err)?;
    tx.execute("UPDATE machines SET visible=0", [])
        .map_err(err)?;
    for m in &cfg.machines {
        tx.execute(
            "INSERT INTO machines VALUES (?1,?2,1) ON CONFLICT(id) DO UPDATE SET visible=1",
            params![m.id, json!(State::new(m)).to_string()],
        )
        .map_err(err)?;
    }
    tx.commit().map_err(err)
}
pub(super) fn pulse(owner: &str) -> Result<bool> {
    Ok(open()?
        .execute(
            "UPDATE service SET pulse=?1 WHERE id=1 AND owner=?2 AND enabled=1",
            params![now(), owner],
        )
        .map_err(err)?
        == 1)
}
pub(super) fn expire(days: i64) -> Result<()> {
    let db = open()?;
    let cut = now() - days * 86400000;
    db.execute("DELETE FROM events WHERE at<?1", [cut])
        .map_err(err)?;
    db.execute("DELETE FROM alerts WHERE resolved<?1", [cut])
        .map_err(err)?;
    Ok(())
}
pub(super) fn stop() -> Result<()> {
    open()?
        .execute("UPDATE service SET enabled=0 WHERE id=1", [])
        .map_err(err)?;
    Ok(())
}
pub(super) fn ack(id: i64) -> Result<()> {
    let count=open()?.execute("UPDATE alerts SET ack=1,resolved=CASE WHEN kind='gap' THEN COALESCE(resolved,?1) ELSE resolved END WHERE id=?2",params![now(),id]).map_err(err)?;
    if count == 0 {
        return Err("找不到通知紀錄。".into());
    }
    Ok(())
}
pub(super) fn load(m: &Machine) -> Result<State> {
    let raw: String = open()?
        .query_row("SELECT payload FROM machines WHERE id=?1", [&m.id], |r| {
            r.get(0)
        })
        .map_err(err)?;
    let mut s: State = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    s.name = m.name.clone();
    s.reconnecting = s.next > 0;
    Ok(s)
}
pub(super) fn save(owner: &str, s: &State, journal: Journal) -> Result<Vec<String>> {
    let mut db = open()?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(err)?;
    if !lease(&tx)?.is_some_and(|r| r.0 == owner) {
        return Err("背景採集已停止。".into());
    }
    tx.execute(
        "UPDATE machines SET payload=?1 WHERE id=?2",
        params![json!(s).to_string(), s.id],
    )
    .map_err(err)?;
    {
        let mut stmt = tx
            .prepare("INSERT INTO events(machine,at,kind,detail) VALUES (?1,?2,?3,?4)")
            .map_err(err)?;
        for (at, kind, detail) in journal.events {
            stmt.execute(params![s.id, at, kind, detail]).map_err(err)?;
        }
    }
    let mut notifications = Vec::new();
    for (at, kind, msg) in journal.alerts {
        if let Some(detail) = msg {
            let existing: Option<String> = tx
                .query_row(
                    "SELECT detail FROM alerts WHERE machine=?1 AND kind=?2 AND resolved IS NULL",
                    params![s.id, kind],
                    |r| r.get(0),
                )
                .optional()
                .map_err(err)?;
            if existing.as_ref() == Some(&detail) {
                continue;
            }
            if existing.is_some() {
                tx.execute("UPDATE alerts SET resolved=?1 WHERE machine=?2 AND kind=?3 AND resolved IS NULL",params![at,s.id,kind]).map_err(err)?;
            }
            tx.execute(
                "INSERT INTO alerts(machine,at,kind,detail) VALUES (?1,?2,?3,?4)",
                params![s.id, at, kind, detail],
            )
            .map_err(err)?;
            notifications.push(format!("{} · {}", s.name, detail));
        } else {
            tx.execute(
                "UPDATE alerts SET resolved=?1 WHERE machine=?2 AND kind=?3 AND resolved IS NULL",
                params![at, s.id, kind],
            )
            .map_err(err)?;
        }
    }
    tx.commit().map_err(err)?;
    Ok(notifications)
}
pub(super) fn status(configured: bool) -> Result<Value> {
    let mut db = open()?;
    let tx = db.transaction().map_err(err)?;
    let lease = lease(&tx)?;
    let running = lease.as_ref().is_some_and(|r| now() - r.2 < LEASE_MS);
    let mut machines = Vec::new();
    let mut stmt = tx
        .prepare("SELECT payload FROM machines WHERE visible=1 ORDER BY id")
        .map_err(err)?;
    let mut recent = tx
        .prepare("SELECT at,kind,detail FROM events WHERE machine=?1 ORDER BY id DESC LIMIT 80")
        .map_err(err)?;
    for raw in stmt.query_map([], |r| r.get::<_, String>(0)).map_err(err)? {
        let s: State = serde_json::from_str(&raw.map_err(err)?).map_err(|e| e.to_string())?;
        let mut machine = s.report();
        let events = recent
            .query_map([&s.id], |r| {
                Ok(json!({"at":r.get::<_,i64>(0)?,"kind":r.get::<_,String>(1)?,
            "detail":r.get::<_,String>(2)?}))
            })
            .map_err(err)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(err)?;
        machine["events"] = Value::Array(events);
        machines.push(machine);
    }
    let mut stmt=tx.prepare("SELECT a.id,machine,kind,at,detail,ack,resolved FROM alerts a JOIN machines m ON m.id=a.machine WHERE m.visible=1 ORDER BY (resolved IS NULL) DESC,ack ASC,a.id DESC LIMIT 200").map_err(err)?;
    let alerts=stmt.query_map([],|r|Ok(json!({"id":r.get::<_,i64>(0)?,"machine":r.get::<_,String>(1)?,"kind":r.get::<_,String>(2)?,
        "at":r.get::<_,i64>(3)?,"detail":r.get::<_,String>(4)?,"ack":r.get::<_,bool>(5)?,"resolved":r.get::<_,Option<i64>>(6)?})))
        .map_err(err)?.collect::<rusqlite::Result<Vec<_>>>().map_err(err)?;
    Ok(
        json!({"running":running,"configured":configured,"started":lease.as_ref().map(|r|r.1),
        "heartbeat":lease.as_ref().map(|r|r.2),"machines":machines,"alerts":alerts}),
    )
}
