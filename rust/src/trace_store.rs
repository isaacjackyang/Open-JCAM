//! The local revision library (`OPEN_JCAM_DATA_DIR/revisions.sqlite3`): each project posted with
//! `post-traced` is kept once by its SHA-256 under a sequential revision number, and each NC
//! program it produced by the SHA-256 of its text with the engine version and the SHA-256 of the
//! recipe library. `trace-nc` finds the revision and settings behind an NC file. Writes run in an
//! immediate transaction, so concurrent processes serialise on the database lock.

use axiscam::stl::Sha256;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};

type Result<T> = std::result::Result<T, String>;

fn sha256(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    h.hex()
}

fn open() -> Result<Connection> {
    let home = axiscam::project_store::data_directory()?;
    std::fs::create_dir_all(&home).map_err(|e| e.to_string())?;
    let db = Connection::open(home.join("revisions.sqlite3")).map_err(|e| e.to_string())?;
    db.busy_timeout(std::time::Duration::from_secs(30)).map_err(|e| e.to_string())?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS revisions (
             number INTEGER PRIMARY KEY, project_sha256 TEXT NOT NULL UNIQUE,
             project TEXT NOT NULL, created_unix INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS outputs (
             nc_sha256 TEXT NOT NULL, revision INTEGER NOT NULL REFERENCES revisions(number),
             post TEXT NOT NULL, engine TEXT NOT NULL, recipes_sha256 TEXT NOT NULL,
             created_unix INTEGER NOT NULL,
             PRIMARY KEY (nc_sha256, revision, engine, recipes_sha256));",
    )
    .map_err(|e| e.to_string())?;
    Ok(db)
}

fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

/// Posts the project and records it and its NC program; the result carries `trace`.
pub fn post_traced(project: &Value) -> Result<Value> {
    let mut out = axiscam::run("post", project)?;
    let nc = out["nc"].as_str().ok_or("post produced no NC text")?.to_owned();
    // serde_json keeps object keys sorted, so equal projects serialise to the same text.
    let text = serde_json::to_string(project).map_err(|e| e.to_string())?;
    let project_sha256 = sha256(text.as_bytes());
    let nc_sha256 = sha256(nc.as_bytes());
    let engine = env!("CARGO_PKG_VERSION");
    let recipes = axiscam::methods::program_sha256();
    let post = out["post"].as_str().unwrap_or("").to_owned();
    let mut db = open()?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|e| e.to_string())?;
    let found: Option<i64> = tx
        .query_row("SELECT number FROM revisions WHERE project_sha256 = ?1", [&project_sha256], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    let revision = match found {
        Some(n) => n,
        None => {
            let next: i64 = tx
                .query_row("SELECT COALESCE(MAX(number), 0) + 1 FROM revisions", [], |r| r.get(0))
                .map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO revisions (number, project_sha256, project, created_unix) VALUES (?1, ?2, ?3, ?4)",
                rusqlite::params![next, project_sha256, text, now()],
            )
            .map_err(|e| e.to_string())?;
            next
        }
    };
    tx.execute(
        "INSERT OR IGNORE INTO outputs (nc_sha256, revision, post, engine, recipes_sha256, created_unix)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        rusqlite::params![nc_sha256, revision, post, engine, recipes, now()],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    out["trace"] = json!({
        "revision": revision,
        "project_sha256": project_sha256,
        "nc_sha256": nc_sha256,
        "engine": engine,
        "recipes_sha256": recipes,
    });
    Ok(out)
}

/// The revisions and settings that produced an NC file, newest first. The file may differ from
/// the posted text only by a final line break.
pub fn trace_nc(raw: &[u8]) -> Result<Value> {
    let mut candidates = vec![sha256(raw)];
    if let Some(trimmed) = raw.strip_suffix(b"\n") {
        candidates.push(sha256(trimmed));
    } else {
        candidates.push(sha256(&[raw, b"\n"].concat()));
    }
    let db = open()?;
    let mut query = db
        .prepare(
            "SELECT o.nc_sha256, o.revision, o.post, o.engine, o.recipes_sha256, r.project_sha256, r.project
             FROM outputs o JOIN revisions r ON r.number = o.revision
             WHERE o.nc_sha256 = ?1 ORDER BY o.revision DESC, o.created_unix DESC",
        )
        .map_err(|e| e.to_string())?;
    let mut found = Vec::new();
    for hash in &candidates {
        let rows = query
            .query_map([hash], |r| {
                Ok(json!({
                    "nc_sha256": r.get::<_, String>(0)?,
                    "revision": r.get::<_, i64>(1)?,
                    "post": r.get::<_, String>(2)?,
                    "engine": r.get::<_, String>(3)?,
                    "recipes_sha256": r.get::<_, String>(4)?,
                    "project_sha256": r.get::<_, String>(5)?,
                    "project": serde_json::from_str::<Value>(&r.get::<_, String>(6)?).unwrap_or(Value::Null),
                }))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            found.push(row.map_err(|e| e.to_string())?);
        }
        if !found.is_empty() {
            break;
        }
    }
    if found.is_empty() {
        return Err("NC program not in the revision library".into());
    }
    Ok(json!({"matches": found}))
}
