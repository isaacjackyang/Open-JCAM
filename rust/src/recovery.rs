//! Mutable recovery slots are isolated from immutable workpiece revisions and NC traces.
//! Keep a counter on empty slots too so another tab cannot resurrect a cleared snapshot.
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::time::Duration;

fn error(e: rusqlite::Error) -> String {
    e.to_string()
}

pub fn request(input: &Value) -> Result<Value, String> {
    let dir = axiscam::project_store::data_directory()?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let db = Connection::open(dir.join("recovery.sqlite3")).map_err(error)?;
    db.busy_timeout(Duration::from_secs(3)).map_err(error)?;
    handle(&db, input)
}

fn handle(db: &Connection, input: &Value) -> Result<Value, String> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS drafts (
            mode TEXT PRIMARY KEY, generation INTEGER NOT NULL, name TEXT, content TEXT);",
    )
    .map_err(error)?;
    let action = input["action"].as_str().ok_or("Missing recovery action")?;
    if action == "list" {
        let mut query = db
            .prepare("SELECT mode,generation,name FROM drafts")
            .map_err(error)?;
        let entries = query
            .query_map([], |row| {
                Ok(
                    json!({"mode":row.get::<_,String>(0)?, "generation":row.get::<_,i64>(1)?,
                "name":row.get::<_,Option<String>>(2)?}),
                )
            })
            .map_err(error)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(error)?;
        return Ok(json!({"entries":entries}));
    }
    let mode = input["mode"]
        .as_str()
        .filter(|m| matches!(*m, "mill" | "combined" | "lathe"))
        .ok_or("Invalid recovery mode")?;
    let expected = input["generation"]
        .as_i64()
        .filter(|g| *g >= 0 && *g < (1 << 53) - 1)
        .ok_or("Invalid recovery generation")?;
    let conflict = "REVISION_CONFLICT recovery snapshot changed";
    if action == "read" {
        let content: Option<String> = db.query_row(
            "SELECT content FROM drafts WHERE mode=?1 AND generation=?2 AND content IS NOT NULL",
            params![mode, expected], |row| row.get(0),
        ).optional().map_err(error)?;
        return Ok(json!({"content":content.ok_or(conflict)?}));
    }
    let (name, content) = match action {
        "write" => {
            let name = input["name"].as_str().ok_or("Missing recovery name")?;
            let content = input["content"]
                .as_str()
                .filter(|c| !c.is_empty())
                .ok_or("Missing recovery content")?;
            (Some(name), Some(content))
        }
        "clear" => (None, None),
        _ => return Err("Unknown recovery action".into()),
    };
    // Compare and swap in a single statement, even across two workbench servers.
    let changed = if expected == 0 {
        db.execute(
            "INSERT OR IGNORE INTO drafts VALUES (?1,1,?2,?3)",
            params![mode, name, content],
        )
    } else {
        db.execute(
            "UPDATE drafts SET generation=generation+1,name=?2,content=?3
                    WHERE mode=?1 AND generation=?4",
            params![mode, name, content, expected],
        )
    }
    .map_err(error)?;
    if changed == 0 {
        return Err(conflict.into());
    }
    Ok(json!({"generation":expected+1}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stale_tabs_cannot_replace_or_resurrect_recovery_data() {
        let db = Connection::open_in_memory().unwrap();
        let write =
            json!({"mode":"mill","action":"write","generation":0,"name":"A","content":"{}"});
        assert_eq!(handle(&db, &write).unwrap()["generation"], 1);
        assert!(handle(&db, &write).is_err());
        let read = json!({"mode":"mill","action":"read","generation":1});
        assert_eq!(handle(&db, &read).unwrap()["content"], "{}");
        let clear = json!({"mode":"mill","action":"clear","generation":1});
        assert_eq!(handle(&db, &clear).unwrap()["generation"], 2);
        assert!(handle(&db, &read).is_err());
        assert!(handle(&db, &write).is_err());
        assert!(handle(&db, &clear).is_err());
        assert!(handle(
            &db,
            &json!({"mode":"other","action":"clear","generation":0})
        )
        .is_err());
    }
}
