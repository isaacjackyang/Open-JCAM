//! Project format migration.
//!
//! Each document kind carries a format `version`. A migration brings a document saved by an
//! earlier release to the current format: first the version steps in `STEPS`, in order, then the
//! field renames that the current version still reads but no longer writes. The input is never
//! changed; the caller keeps the original file. A document from a newer release is refused
//! rather than read with fields this engine does not know.
use serde_json::{json, Value};

type Result<T> = std::result::Result<T, String>;

/// The current format version of each document kind.
pub const FORMATS: &[(&str, u64)] = &[("part", 1), ("project", 1), ("job", 1), ("lathe", 1)];

/// One version step: rewrites a document of `kind` at version `from` to `from + 1`, recording
/// each change. A release that raises a format version adds its step here, with old documents
/// in `acceptance/migrations/` that must recompute to the same result.
type Step = fn(&mut Value, &mut Vec<Value>) -> Result<()>;
const STEPS: &[(&str, u64, Step)] = &[];

/// The document's kind, as `FORMATS` names it.
fn kind(doc: &Value) -> Result<&'static str> {
    if doc["kind"] == "part" {
        Ok("part")
    } else if doc["kind"] == "lathe" {
        Ok("lathe")
    } else if doc.get("kind").is_some() {
        Err(format!("cannot migrate documents of kind {}", doc["kind"]))
    } else if doc.get("setup").is_some() {
        Ok("project")
    } else if doc.get("method").is_some() {
        Ok("job")
    } else {
        Err("not an Open-JCAM part, project or job document".into())
    }
}

/// Field renames within the current version: a part tool's `thread_mill_sections` became
/// `cutting_sections` (A63), which the engine reads identically.
fn rename_fields(kind: &str, doc: &mut Value, changes: &mut Vec<Value>) -> Result<()> {
    if kind != "part" {
        return Ok(());
    }
    for (i, tool) in doc["tools"].as_array_mut().into_iter().flatten().enumerate() {
        let Some(map) = tool.as_object_mut() else { continue };
        if let Some(sections) = map.remove("thread_mill_sections") {
            if map.contains_key("cutting_sections") {
                return Err(format!("/tools/{i}: holds both thread_mill_sections and cutting_sections"));
            }
            map.insert("cutting_sections".into(), sections);
            changes.push(json!({"path": format!("/tools/{i}"), "change": "thread_mill_sections renamed cutting_sections"}));
        }
    }
    Ok(())
}

/// Migrates one document to the current format and reports what changed.
pub fn migrate(doc: &Value) -> Result<Value> {
    let kind = kind(doc)?;
    let current = FORMATS.iter().find(|(k, _)| *k == kind).map(|&(_, v)| v).unwrap();
    let from = doc["version"].as_u64().ok_or("missing or invalid format version")?;
    if from > current {
        return Err(format!(
            "this {kind} is format version {from}, made by a newer Open-JCAM; this engine reads up to version {current}"
        ));
    }
    let mut out = doc.clone();
    let mut changes = Vec::new();
    let mut version = from;
    while version < current {
        let step = STEPS
            .iter()
            .find(|(k, v, _)| *k == kind && *v == version)
            .ok_or_else(|| format!("no migration for {kind} format version {version}"))?;
        (step.2)(&mut out, &mut changes)?;
        version += 1;
        out["version"] = json!(version);
        changes.push(json!({"path": "/version", "change": format!("format version {} to {version}", version - 1)}));
    }
    rename_fields(kind, &mut out, &mut changes)?;
    Ok(json!({
        "kind": kind,
        "from_version": from,
        "to_version": current,
        "migrated": !changes.is_empty(),
        "changes": changes,
        "document": out,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renames_legacy_sections_and_keeps_input() {
        let doc = json!({"kind": "part", "version": 1, "tools": [{"id": "T1"}, {"id": "T2", "thread_mill_sections": [1]}]});
        let r = migrate(&doc).unwrap();
        assert_eq!(r["migrated"], true);
        assert_eq!(r["document"]["tools"][1]["cutting_sections"], json!([1]));
        assert!(r["document"]["tools"][1].get("thread_mill_sections").is_none());
        assert!(doc["tools"][1].get("thread_mill_sections").is_some());
        let again = migrate(&r["document"]).unwrap();
        assert_eq!(again["migrated"], false);
        assert_eq!(again["document"], r["document"]);
    }

    #[test]
    fn refuses_newer_and_conflicting_documents() {
        assert!(migrate(&json!({"kind": "part", "version": 2})).unwrap_err().contains("newer Open-JCAM"));
        let both = json!({"kind": "part", "version": 1, "tools": [{"thread_mill_sections": [], "cutting_sections": []}]});
        assert!(migrate(&both).unwrap_err().contains("both"));
        assert!(migrate(&json!({"kind": "cut"})).is_err());
    }
}
