//! The local project library (`OPEN_JCAM_DATA_DIR/revisions.sqlite3`).
//!
//! * `post-traced` keeps each posted project once by its SHA-256 under a sequential revision
//!   number, and each NC program it produced by the SHA-256 of its text, with the engine version,
//!   the SHA-256 of the recipe library and the planned cutting minutes of each tracked tool.
//! * `trace-nc` finds the revision and settings behind an NC file and, given the current project,
//!   which operations changed since and which results downstream of them are stale.
//! * The physical tool table holds measured values per tool instance (remaining life, offset
//!   number, gauge length, stickout). They replace the project's values when it is posted, so a
//!   worn-out tool is swapped for a qualified sister and the NC calls the instance in the pocket.
//! * `record-run` charges the minutes of a traced NC program to the physical tools once it has
//!   run on the machine, once per run identifier. Planning, simulation and posting never do.
//!
//! Every write runs in an immediate transaction, so concurrent processes serialise on the
//! database lock and see each other's revisions and life records.

use axiscam::stl::Sha256;
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::{json, Map, Value};

type Result<T> = std::result::Result<T, String>;

const MEASURED: [&str; 4] = ["remaining_min", "offset", "gauge_length_mm", "stickout_mm"];

fn sha256(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    h.hex()
}

fn err(e: impl ToString) -> String {
    e.to_string()
}

fn open() -> Result<Connection> {
    let home = axiscam::project_store::data_directory()?;
    std::fs::create_dir_all(&home).map_err(err)?;
    let db = Connection::open(home.join("revisions.sqlite3")).map_err(err)?;
    db.busy_timeout(std::time::Duration::from_secs(30)).map_err(err)?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS revisions (
             number INTEGER PRIMARY KEY, project_sha256 TEXT NOT NULL UNIQUE,
             project TEXT NOT NULL, created_unix INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS outputs (
             nc_sha256 TEXT NOT NULL, revision INTEGER NOT NULL REFERENCES revisions(number),
             post TEXT NOT NULL, engine TEXT NOT NULL, recipes_sha256 TEXT NOT NULL,
             usage TEXT NOT NULL DEFAULT '[]', created_unix INTEGER NOT NULL,
             PRIMARY KEY (nc_sha256, revision, engine, recipes_sha256));
         CREATE TABLE IF NOT EXISTS tools (
             id TEXT PRIMARY KEY, measured TEXT NOT NULL, updated_unix INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS runs (
             run TEXT PRIMARY KEY, nc_sha256 TEXT NOT NULL, revision INTEGER NOT NULL,
             charged TEXT NOT NULL, created_unix INTEGER NOT NULL);",
    )
    .map_err(err)?;
    Ok(db)
}

fn immediate(db: &mut Connection) -> Result<Transaction<'_>> {
    db.transaction_with_behavior(TransactionBehavior::Immediate).map_err(err)
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn library(db: &Connection) -> Result<Map<String, Value>> {
    let mut query = db.prepare("SELECT id, measured FROM tools ORDER BY id").map_err(err)?;
    let rows = query
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(err)?;
    let mut out = Map::new();
    for row in rows {
        let (id, text) = row.map_err(err)?;
        out.insert(id, serde_json::from_str(&text).map_err(err)?);
    }
    Ok(out)
}

fn library_value(db: &Connection) -> Result<Value> {
    let tools = library(db)?;
    let runs: i64 = db.query_row("SELECT COUNT(*) FROM runs", [], |r| r.get(0)).map_err(err)?;
    Ok(json!({
        "tools": tools.into_iter().map(|(id, mut m)| { m["id"] = json!(id); m }).collect::<Vec<_>>(),
        "runs": runs,
    }))
}

/// The physical tool table and the number of recorded runs.
pub fn read_library() -> Result<Value> {
    library_value(&open()?)
}

fn measured_values(entry: &Value) -> Result<Map<String, Value>> {
    let mut out = Map::new();
    for (key, value) in entry.as_object().ok_or("each tool entry must be an object")? {
        if key == "id" {
            continue;
        }
        if !MEASURED.contains(&key.as_str()) {
            return Err(format!("unknown physical tool field {key}"));
        }
        let v = value.as_f64().filter(|v| v.is_finite()).ok_or(format!("{key} must be a number"))?;
        let valid = match key.as_str() {
            "remaining_min" => (0.0..=100000.0).contains(&v),
            "offset" => v.fract() == 0. && (1.0..=999.0).contains(&v),
            _ => v > 0. && v <= 3000.,
        };
        if !valid {
            return Err(format!("{key} is out of range"));
        }
        out.insert(key.clone(), value.clone());
    }
    Ok(out)
}

/// Sets measured values of physical tools (`set`, merged per instance) and removes instances
/// (`remove`); returns the table.
pub fn update_library(update: &Value) -> Result<Value> {
    let mut db = open()?;
    let tx = immediate(&mut db)?;
    for entry in update["set"].as_array().map(Vec::as_slice).unwrap_or_default() {
        let id = entry["id"].as_str().filter(|s| !s.is_empty()).ok_or("each tool entry needs an id")?;
        let values = measured_values(entry)?;
        let old: Option<String> = tx
            .query_row("SELECT measured FROM tools WHERE id = ?1", [id], |r| r.get(0))
            .optional()
            .map_err(err)?;
        let mut merged: Map<String, Value> = match old {
            Some(text) => serde_json::from_str(&text).map_err(err)?,
            None => Map::new(),
        };
        merged.extend(values);
        tx.execute(
            "INSERT INTO tools (id, measured, updated_unix) VALUES (?1, ?2, ?3)
             ON CONFLICT(id) DO UPDATE SET measured = excluded.measured, updated_unix = excluded.updated_unix",
            rusqlite::params![id, Value::Object(merged).to_string(), now()],
        )
        .map_err(err)?;
    }
    for id in update["remove"].as_array().map(Vec::as_slice).unwrap_or_default() {
        let id = id.as_str().ok_or("remove lists tool ids")?;
        if tx.execute("DELETE FROM tools WHERE id = ?1", [id]).map_err(err)? == 0 {
            return Err(format!("physical tool {id} is not in the library"));
        }
    }
    tx.commit().map_err(err)?;
    library_value(&db)
}

/// The project with the measured values of its registered tool instances, and their ids.
fn with_measured(project: &Value, tools: &Map<String, Value>) -> (Value, Vec<String>) {
    let mut project = project.clone();
    let mut used = Vec::new();
    if let Some(list) = project.get_mut("tools").and_then(Value::as_array_mut) {
        for tool in list {
            let Some(measured) = tool["id"].as_str().and_then(|id| tools.get(id)) else { continue };
            used.push(tool["id"].as_str().unwrap().to_owned());
            for (k, v) in measured.as_object().unwrap() {
                tool[k] = v.clone();
            }
        }
    }
    (project, used)
}

/// Planned cutting minutes per operation for tools whose life is tracked.
fn planned_usage(project: &Value) -> Result<Value> {
    let tracked = project["kind"] == "part"
        && project["tools"].as_array().is_some_and(|t| t.iter().any(|t| t.get("remaining_min").is_some()));
    if !tracked {
        return Ok(json!([]));
    }
    let plan = axiscam::run("plan", project)?;
    let usage: Vec<Value> = plan["operations"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
        .iter()
        .filter(|op| op.get("cut_minutes").is_some())
        .map(|op| {
            let mut u = json!({"operation": op["id"], "tool": op["tool"], "cut_minutes": op["cut_minutes"]});
            if let Some(requested) = op.get("requested_tool") {
                u["requested_tool"] = requested.clone();
            }
            u
        })
        .collect();
    Ok(Value::Array(usage))
}

/// Posts the project with the measured values of its physical tools and records it and its NC
/// program; the result carries `trace`. With `nc_path` the NC text is also written there.
pub fn post_traced(project: &Value, nc_path: Option<&str>) -> Result<Value> {
    let mut db = open()?;
    let (project, measured) = with_measured(project, &library(&db)?);
    let mut out = axiscam::run("post", &project)?;
    let nc = out["nc"].as_str().ok_or("post produced no NC text")?.to_owned();
    let usage = planned_usage(&project)?;
    // serde_json keeps object keys sorted, so equal projects serialise to the same text.
    let text = serde_json::to_string(&project).map_err(err)?;
    let project_sha256 = sha256(text.as_bytes());
    let nc_sha256 = sha256(nc.as_bytes());
    let engine = env!("CARGO_PKG_VERSION");
    let recipes = axiscam::methods::program_sha256();
    let post = out["post"].as_str().unwrap_or("").to_owned();
    let tx = immediate(&mut db)?;
    let found: Option<i64> = tx
        .query_row("SELECT number FROM revisions WHERE project_sha256 = ?1", [&project_sha256], |r| r.get(0))
        .optional()
        .map_err(err)?;
    let revision = match found {
        Some(n) => n,
        None => {
            let next: i64 = tx
                .query_row("SELECT COALESCE(MAX(number), 0) + 1 FROM revisions", [], |r| r.get(0))
                .map_err(err)?;
            tx.execute(
                "INSERT INTO revisions (number, project_sha256, project, created_unix) VALUES (?1, ?2, ?3, ?4)",
                rusqlite::params![next, project_sha256, text, now()],
            )
            .map_err(err)?;
            next
        }
    };
    tx.execute(
        "INSERT OR IGNORE INTO outputs (nc_sha256, revision, post, engine, recipes_sha256, usage, created_unix)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        rusqlite::params![nc_sha256, revision, post, engine, recipes, usage.to_string(), now()],
    )
    .map_err(err)?;
    tx.commit().map_err(err)?;
    if let Some(path) = nc_path {
        std::fs::write(path, &nc).map_err(err)?;
    }
    out["trace"] = json!({
        "revision": revision,
        "project_sha256": project_sha256,
        "nc_sha256": nc_sha256,
        "engine": engine,
        "recipes_sha256": recipes,
        "measured_tools": measured,
        "usage": usage,
    });
    Ok(out)
}

/// SHA-256 candidates of an NC file: as read, and with a final line break added or removed.
fn nc_hashes(raw: &[u8]) -> [String; 2] {
    let other = match raw.strip_suffix(b"\n") {
        Some(trimmed) => sha256(trimmed),
        None => sha256(&[raw, b"\n"].concat()),
    };
    [sha256(raw), other]
}

/// Every library record of an NC program by its SHA-256, newest first, each with the project
/// that produced it (equal programs can come from projects that differ only in settings the NC
/// does not show).
pub fn outputs(nc_sha256: &str) -> Result<Vec<Value>> {
    let db = open()?;
    let mut query = db
        .prepare(
            "SELECT o.revision, o.post, o.engine, r.project FROM outputs o JOIN revisions r ON r.number = o.revision
             WHERE o.nc_sha256 = ?1 ORDER BY o.revision DESC, o.created_unix DESC",
        )
        .map_err(err)?;
    let rows = query
        .query_map([nc_sha256], |r| {
            Ok(json!({
                "nc_sha256": nc_sha256,
                "revision": r.get::<_, i64>(0)?,
                "post": r.get::<_, String>(1)?,
                "engine": r.get::<_, String>(2)?,
                "project": serde_json::from_str::<Value>(&r.get::<_, String>(3)?).unwrap_or(Value::Null),
            }))
        })
        .map_err(err)?;
    rows.collect::<std::result::Result<Vec<_>, _>>().map_err(err)
}

/// Library records of an NC file, newest revision first.
fn outputs_for(db: &Connection, raw: &[u8]) -> Result<Vec<Value>> {
    let mut query = db
        .prepare(
            "SELECT o.nc_sha256, o.revision, o.post, o.engine, o.recipes_sha256, o.usage, r.project_sha256, r.project
             FROM outputs o JOIN revisions r ON r.number = o.revision
             WHERE o.nc_sha256 = ?1 ORDER BY o.revision DESC, o.created_unix DESC",
        )
        .map_err(err)?;
    for hash in nc_hashes(raw) {
        let rows = query
            .query_map([&hash], |r| {
                Ok(json!({
                    "nc_sha256": r.get::<_, String>(0)?,
                    "revision": r.get::<_, i64>(1)?,
                    "post": r.get::<_, String>(2)?,
                    "engine": r.get::<_, String>(3)?,
                    "recipes_sha256": r.get::<_, String>(4)?,
                    "usage": serde_json::from_str::<Value>(&r.get::<_, String>(5)?).unwrap_or(json!([])),
                    "project_sha256": r.get::<_, String>(6)?,
                    "project": serde_json::from_str::<Value>(&r.get::<_, String>(7)?).unwrap_or(Value::Null),
                }))
            })
            .map_err(err)?;
        let found = rows.collect::<std::result::Result<Vec<_>, _>>().map_err(err)?;
        if !found.is_empty() {
            return Ok(found);
        }
    }
    Err("NC program not in the revision library".into())
}

/// Different revisions can post identical text while assigning different physical tools
/// to a pocket. Only an unambiguous NC/revision pair may be verified or charged.
fn select_output(db: &Connection, raw: &[u8], revision: Option<i64>) -> Result<Value> {
    let mut found = outputs_for(db, raw)?;
    if let Some(number) = revision {
        found.retain(|row| row["revision"] == number);
        if found.is_empty() {
            return Err(format!("revision {number} did not produce this NC program"));
        }
    }
    let mut candidates: Vec<i64> = found.iter().map(|row| row["revision"].as_i64().unwrap()).collect();
    candidates.dedup(); // outputs_for groups records by revision.
    if candidates.len() > 1 {
        return Err(format!(
            "ambiguous NC program: matching revisions {candidates:?}. Inspect trace-nc or trace_nc and specify --revision (MCP: revision)"
        ));
    }
    // A project can have been posted by different engine or recipe versions. Even an
    // explicit revision cannot distinguish incompatible tool usage within that revision.
    if found.iter().skip(1).any(|row| row["usage"] != found[0]["usage"]) {
        return Err(format!("conflicting tool usage for revision {} of this NC program", candidates[0]));
    }
    Ok(found.remove(0))
}

fn by_id(list: &Value) -> Map<String, Value> {
    list.as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
        .iter()
        .filter_map(|v| Some((v["id"].as_str()?.to_owned(), v.clone())))
        .collect()
}

/// What changed between the project behind an NC program and the current one. Material and
/// machine state pass from each operation to the next, so every operation from the first changed
/// one on is stale; a change outside the operations and tools makes all of them stale.
fn staleness(old: &Value, current: &Value) -> Value {
    let mut keys: Vec<&String> = old.as_object().into_iter().flat_map(|o| o.keys()).collect();
    keys.extend(current.as_object().into_iter().flat_map(|o| o.keys()));
    keys.sort();
    keys.dedup();
    let changed: Vec<&String> = keys
        .into_iter()
        .filter(|k| !matches!(k.as_str(), "operations" | "tools" | "name") && old.get(*k) != current.get(*k))
        .collect();
    let (old_tools, new_tools) = (by_id(&old["tools"]), by_id(&current["tools"]));
    let mut changed_tools: Vec<&String> =
        old_tools.keys().chain(new_tools.keys()).filter(|id| old_tools.get(*id) != new_tools.get(*id)).collect();
    changed_tools.sort();
    changed_tools.dedup();
    let old_ops = old["operations"].as_array().map(Vec::as_slice).unwrap_or_default();
    let new_ops = current["operations"].as_array().map(Vec::as_slice).unwrap_or_default();
    let mut changed_operations = Vec::new();
    let mut first = if changed.is_empty() { None } else { Some(0) };
    for (i, op) in old_ops.iter().enumerate() {
        let same = new_ops.get(i).is_some_and(|n| n == op)
            && op["tool"].as_str().is_none_or(|t| !changed_tools.iter().any(|c| c.as_str() == t));
        if !same {
            changed_operations.push(op["id"].clone());
            first.get_or_insert(i);
        }
    }
    let added: Vec<Value> = new_ops.iter().skip(old_ops.len()).map(|op| op["id"].clone()).collect();
    let stale_operations: Vec<Value> =
        first.map(|i| old_ops[i..].iter().map(|op| op["id"].clone()).collect()).unwrap_or_default();
    // Standalone jobs have machining inputs (paths, setup, tools, etc.) but no operation
    // IDs to list. Their NC can still be stale even when stale_operations is empty.
    let stale = first.is_some() || !added.is_empty() || (old_ops.is_empty() && old.get("tools") != current.get("tools"));
    json!({
        "stale": stale,
        "changed": changed,
        "changed_tools": changed_tools,
        "changed_operations": changed_operations,
        "added_operations": added,
        "stale_operations": stale_operations,
    })
}

/// The revisions and settings that produced an NC file, newest first. The file may differ from
/// the posted text only by a final line break. With the current project each match also says
/// which of its results are stale.
pub fn trace_nc(raw: &[u8], current: Option<&Value>) -> Result<Value> {
    let mut found = outputs_for(&open()?, raw)?;
    if let Some(current) = current {
        let tools = library(&open()?)?;
        let (current, _) = with_measured(current, &tools);
        for m in &mut found {
            m["current"] = staleness(&m["project"], &current);
        }
    }
    Ok(json!({"matches": found}))
}

/// Charges the planned minutes of a traced NC program to its physical tools after it ran on the
/// machine. `operations` limits the charge to the operations that ran (an interrupted run). A
/// repeated run identifier returns the first record without charging again.
pub fn record_run(raw: &[u8], run: &str, operations: Option<Vec<String>>, selected: Option<i64>) -> Result<Value> {
    if run.trim().is_empty() {
        return Err("record-run requires a run identifier".into());
    }
    let mut db = open()?;
    // Hold the write lock while resolving the revision. A concurrent post cannot add
    // another matching revision between the ambiguity check and the tool-life charge.
    let tx = immediate(&mut db)?;
    let earlier: Option<(String, i64, String)> = tx
        .query_row("SELECT nc_sha256, revision, charged FROM runs WHERE run = ?1", [run], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .optional()
        .map_err(err)?;
    if let Some((hash, rev, charged)) = earlier {
        if !nc_hashes(raw).contains(&hash) {
            return Err(format!("run {run} is already recorded for another NC program"));
        }
        if selected.is_some_and(|number| number != rev) {
            return Err(format!("run {run} is already recorded for revision {rev}"));
        }
        return Ok(json!({"run": run, "revision": rev, "nc_sha256": hash,
            "charged": serde_json::from_str::<Value>(&charged).map_err(err)?, "repeated": true}));
    }
    let output = select_output(&tx, raw, selected)?;
    let nc_sha256 = output["nc_sha256"].as_str().unwrap().to_owned();
    let revision = output["revision"].as_i64().unwrap();
    let ops: Vec<String> = output["project"]["operations"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
        .iter()
        .filter_map(|op| op["id"].as_str().map(str::to_owned))
        .collect();
    if let Some(list) = &operations {
        if let Some(bad) = list.iter().find(|id| !ops.contains(id)) {
            return Err(format!("operation {bad} is not in revision {revision}"));
        }
    }
    let project_tools = by_id(&output["project"]["tools"]);
    let mut charged = Vec::new();
    for u in output["usage"].as_array().map(Vec::as_slice).unwrap_or_default() {
        let op = u["operation"].as_str().unwrap_or("");
        if operations.as_ref().is_some_and(|list| !list.iter().any(|id| id == op)) {
            continue;
        }
        let tool = u["tool"].as_str().unwrap_or("");
        let minutes = u["cut_minutes"].as_f64().unwrap_or(0.);
        let old: Option<String> = tx
            .query_row("SELECT measured FROM tools WHERE id = ?1", [tool], |r| r.get(0))
            .optional()
            .map_err(err)?;
        let mut measured: Map<String, Value> = match old {
            Some(text) => serde_json::from_str(&text).map_err(err)?,
            None => Map::new(),
        };
        let before = measured
            .get("remaining_min")
            .or_else(|| project_tools.get(tool).and_then(|t| t.get("remaining_min")))
            .and_then(Value::as_f64)
            .unwrap_or(0.);
        let after = (before - minutes).max(0.);
        measured.insert("remaining_min".into(), json!(after));
        tx.execute(
            "INSERT INTO tools (id, measured, updated_unix) VALUES (?1, ?2, ?3)
             ON CONFLICT(id) DO UPDATE SET measured = excluded.measured, updated_unix = excluded.updated_unix",
            rusqlite::params![tool, Value::Object(measured).to_string(), now()],
        )
        .map_err(err)?;
        charged.push(json!({"operation": op, "tool": tool, "minutes": minutes, "remaining_min": after}));
    }
    tx.execute(
        "INSERT INTO runs (run, nc_sha256, revision, charged, created_unix) VALUES (?1, ?2, ?3, ?4, ?5)",
        rusqlite::params![run, nc_sha256, revision, Value::Array(charged.clone()).to_string(), now()],
    )
    .map_err(err)?;
    tx.commit().map_err(err)?;
    Ok(json!({"run": run, "revision": revision, "nc_sha256": nc_sha256, "charged": charged, "repeated": false}))
}

/// Number of an address word such as `T5` or `H15` in an NC block, comments removed.
fn words(line: &str) -> Vec<(char, f64)> {
    let mut text = String::new();
    let mut depth = 0;
    for c in line.chars() {
        match c {
            '(' => depth += 1,
            ')' if depth > 0 => depth -= 1,
            ';' if depth == 0 => break,
            _ if depth == 0 => text.push(c),
            _ => {}
        }
    }
    text.split_whitespace()
        .filter_map(|w| {
            let mut chars = w.chars();
            let letter = chars.next()?.to_ascii_uppercase();
            let value: f64 = chars.as_str().parse().ok()?;
            letter.is_ascii_alphabetic().then_some((letter, value))
        })
        .collect()
}

/// Reads an NC program back against the project of the revision that produced it, and reads the
/// tool calls from the NC text: for each tool change the operation, line, pocket (`T`), length
/// or edge offset (`H` after `G43`, or Siemens `D`), and the physical tool in that pocket with
/// its stickout and gauge length.
pub fn verify_traced(raw: &[u8], revision: Option<i64>) -> Result<Value> {
    let output = select_output(&open()?, raw, revision)?;
    let nc = std::str::from_utf8(raw).map_err(|_| "NC program is not UTF-8 text")?;
    let project = &output["project"];
    let mut out = axiscam::run("verify", &json!({"project": project, "nc": nc}))?;
    let mut line_op = std::collections::BTreeMap::new();
    for span in out["source_map"].as_array().map(Vec::as_slice).unwrap_or_default() {
        let (Some(a), Some(b)) = (span["first_line"].as_u64(), span["last_line"].as_u64()) else { continue };
        for n in a..=b {
            line_op.insert(n, span["op"].clone());
        }
    }
    let tools = project["tools"].as_array().map(Vec::as_slice).unwrap_or_default();
    let mut calls: Vec<Value> = Vec::new();
    let mut pending: Option<f64> = None;
    for (i, line) in nc.lines().enumerate() {
        let number = i as u64 + 1;
        let w = words(line);
        if let Some(&(_, t)) = w.iter().find(|(c, _)| *c == 'T') {
            pending = Some(t);
        }
        if w.iter().any(|&(c, v)| c == 'M' && v == 6.) {
            let Some(slot) = pending.take() else { return Err(format!("line {number}: tool change without a T word")) };
            let tool = tools.iter().find(|t| t["slot"].as_f64() == Some(slot));
            calls.push(json!({
                "operation": line_op.get(&number).cloned().unwrap_or(Value::Null),
                "line": number,
                "slot": slot as i64,
                "offset": Value::Null,
                "tool": tool.map(|t| t["id"].clone()).unwrap_or(Value::Null),
                "stickout_mm": tool.map(|t| t["stickout_mm"].clone()).unwrap_or(Value::Null),
                "gauge_length_mm": tool.and_then(|t| t.get("gauge_length_mm").cloned()).unwrap_or(Value::Null),
            }));
        }
        let length = w.iter().any(|&(c, v)| c == 'G' && v == 43.);
        let offset = w.iter().find(|&&(c, v)| (c == 'H' && length) || (c == 'D' && v > 0.)).map(|&(_, v)| v);
        if let (Some(v), Some(call)) = (offset, calls.last_mut()) {
            if call["offset"].is_null() {
                call["offset"] = json!(v as i64);
            }
        }
    }
    out["trace"] = json!({
        "revision": output["revision"],
        "project_sha256": output["project_sha256"],
        "nc_sha256": output["nc_sha256"],
        "engine": output["engine"],
        "recipes_sha256": output["recipes_sha256"],
        "tool_calls": calls,
    });
    Ok(out)
}
