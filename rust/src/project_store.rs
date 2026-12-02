//! Immutable workpiece snapshots shared with the Python workbench.

use crate::{parts, validate, Result};
use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

const MAX_REVISION: u64 = 2147483647;

fn path(folder: &Path, number: u64) -> PathBuf {
    folder.join(format!("r{number}.part.json"))
}

fn latest(folder: &Path) -> Result<u64> {
    let entries = match fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(e.to_string()),
    };
    let mut number = 0;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name();
        if let Some(value) = name
            .to_str()
            .and_then(|s| s.strip_prefix('r')?.strip_suffix(".part.json"))
            .filter(|s| !s.starts_with('0') && s.bytes().all(|c| c.is_ascii_digit()))
            .and_then(|s| s.parse::<u64>().ok())
            .filter(|&n| n <= MAX_REVISION)
        {
            number = number.max(value);
        }
    }
    Ok(number)
}

pub fn data_directory() -> Result<PathBuf> {
    std::env::var_os("OPEN_JCAM_DATA_DIR")
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::home_dir().map(|home| home.join(".open-jcam")))
        .ok_or_else(|| "no local Open-JCAM data directory".into())
}

/// Atomically publish an immutable JSON file without replacing an existing record.
pub fn publish_json(target: &Path, value: &Value) -> std::io::Result<()> {
    publish_bytes(target, value.to_string().as_bytes())
}

/// Atomically publish an immutable binary file.
pub fn publish_bytes(target: &Path, data: &[u8]) -> std::io::Result<()> {
    let folder = target.parent().ok_or_else(|| {
        std::io::Error::new(
            ErrorKind::InvalidInput,
            "publication requires a parent directory",
        )
    })?;
    fs::create_dir_all(folder)?;
    let clock = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let temporary = folder.join(format!(".{}-{}.tmp", std::process::id(), clock.as_nanos()));
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary)?;
    let write = file.write_all(data).and_then(|()| file.sync_all());
    drop(file);
    let attempt = write.and_then(|()| fs::hard_link(&temporary, target));
    let _ = fs::remove_file(&temporary);
    attempt
}

pub fn revision(request: &Value) -> Result<Value> {
    let id = request["project_id"]
        .as_str()
        .filter(|id| {
            !id.is_empty()
                && id.len() <= 64
                && id.bytes().all(|c| {
                    c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'-' | b'_')
                })
        })
        .ok_or(
            "project_id must use 1–64 lowercase ASCII letters, digits, hyphens or underscores",
        )?;
    let folder = data_directory()?
        .join("projects")
        .join(format!("project-{id}"));
    if let Some(project) = request.get("project") {
        let expected = request["expected_revision"]
            .as_u64()
            .filter(|&n| n < MAX_REVISION && request.get("revision_number").is_none())
            .ok_or("save requires a valid expected_revision (0 for a new project)")?;
        validate(&serde_json::from_str(parts::SCHEMA).unwrap(), project, "$")?;
        if expected > 0 && !path(&folder, expected).is_file() {
            return Err("REVISION_CONFLICT: base revision does not exist".into());
        }
        publish_json(&path(&folder, expected + 1), project).map_err(|e| {
            if e.kind() == ErrorKind::AlreadyExists {
                "REVISION_CONFLICT: project already has a newer revision".into()
            } else {
                e.to_string()
            }
        })?;
        return Ok(json!({"project_id":id,"revision":expected+1,"project":project}));
    }
    if request.get("expected_revision").is_some() {
        return Err("expected_revision is only used when saving".into());
    }
    let number = match request.get("revision_number") {
        Some(value) => value.as_u64().unwrap_or(0),
        None => latest(&folder)?,
    };
    if !(1..=MAX_REVISION).contains(&number) {
        return Err("project revision not found".into());
    }
    let content = fs::read(path(&folder, number)).map_err(|e| {
        if e.kind() == ErrorKind::NotFound {
            "project revision not found".into()
        } else {
            e.to_string()
        }
    })?;
    let project: Value = serde_json::from_slice(&content).map_err(|e| e.to_string())?;
    Ok(json!({"project_id":id,"revision":number,"project":project}))
}
