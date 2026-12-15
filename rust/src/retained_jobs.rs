//! Retained CAM jobs shared across MCP sessions and native/Python engines.

use axiscam::{
    project_store::{data_directory, publish_json, revision},
    stl::sha256_hex,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    env,
    fs::{self, File, OpenOptions, TryLockError},
    io::{BufRead, BufReader, ErrorKind, Write},
    path::{Path, PathBuf},
    process::{self, Child, Command, Stdio},
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

type Result<T> = std::result::Result<T, String>;

pub const COMMANDS: &[&str] = &[
    "plan",
    "inspect-part",
    "simulate",
    "estimate-time",
    "post",
    "replay-nc",
    "exact-stock",
    "toolpath-report",
];
const REQUEST_KIND: &str = "open-jcam-job-request";
const RESULT_KIND: &str = "open-jcam-job-result";

pub fn is_saved_id(id: &str) -> bool {
    let Some(suffix) = id.strip_prefix("saved-job-") else {
        return false;
    };
    let mut fields = suffix.split('-');
    [20, 39, 20].into_iter().all(|max| {
        fields.next().is_some_and(|field| {
            !field.is_empty() && field.len() <= max && field.bytes().all(|c| c.is_ascii_digit())
        })
    }) && fields.next().is_none()
}

fn paths(id: &str) -> Result<(PathBuf, PathBuf)> {
    if !is_saved_id(id) {
        return Err("invalid retained job ID".into());
    }
    let root = data_directory()?.join("jobs");
    Ok((
        root.join("pending").join(id),
        root.join(format!("{id}.json")),
    ))
}

fn optional_json(path: &Path) -> Result<Option<Value>> {
    match fs::read(path) {
        Ok(file) => serde_json::from_slice(&file)
            .map(Some)
            .map_err(|e| e.to_string()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

fn read_request(dir: &Path, id: &str) -> Result<Value> {
    let request =
        optional_json(&dir.join("request.json"))?.ok_or("retained job result is not available")?;
    if request["kind"] != REQUEST_KIND
        || request["version"] != 1
        || request["job_id"] != id
        || !request["command"]
            .as_str()
            .is_some_and(|cmd| COMMANDS.contains(&cmd))
        || !matches!(request["engine"].as_str(), Some("python" | "rust"))
        || !request["source_revision"]["project_id"].is_string()
        || request["source_revision"]["revision_number"]
            .as_u64()
            .is_none()
    {
        return Err("invalid retained job request".into());
    }
    Ok(request)
}

fn terminal_report(target: &Path, id: &str) -> Result<Option<Value>> {
    let Some(mut data) = optional_json(target)? else {
        return Ok(None);
    };
    let report = data
        .get_mut("report")
        .map(Value::take)
        .ok_or("invalid retained job result")?;
    if data["kind"] != RESULT_KIND
        || data["version"] != 1
        || report["job_id"] != id
        || !matches!(
            report["state"].as_str(),
            Some("completed" | "failed" | "cancelled")
        )
    {
        return Err("invalid retained job result".into());
    }
    Ok(Some(report))
}

fn publish_report(target: &Path, report: Value) -> Result<Value> {
    match publish_json(
        target,
        &json!({"kind": RESULT_KIND, "version": 1, "report": &report}),
    ) {
        Ok(()) => Ok(report),
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {
            terminal_report(target, report["job_id"].as_str().unwrap())?
                .ok_or_else(|| "retained job result is not available".into())
        }
        Err(error) => Err(error.to_string()),
    }
}

fn lock_worker(dir: &Path) -> Result<Option<File>> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join("worker.lock"))
        .map_err(|e| e.to_string())?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Error(error)) => Err(error.to_string()),
    }
}

fn read_updates(path: &Path) -> Result<(Option<Value>, Vec<String>)> {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok((None, Vec::new())),
        Err(e) => return Err(e.to_string()),
    };
    let mut log = BufReader::new(file);
    let mut line = Vec::new();
    let mut progress = None;
    let mut errors = Vec::new();
    while log
        .read_until(b'\n', &mut line)
        .map_err(|e| e.to_string())?
        > 0
    {
        if !line.ends_with(b"\n") {
            break;
        }
        let text = String::from_utf8_lossy(&line);
        let text = text.trim();
        let update = if text.starts_with("{\"progress\"") {
            serde_json::from_str::<Value>(text)
                .ok()
                .and_then(|mut v| v.get_mut("progress").map(Value::take))
        } else {
            None
        };
        if let Some(update) = update {
            progress = Some(update);
        } else if !text.is_empty() {
            errors.push(text.to_owned());
        }
        line.clear();
    }
    Ok((progress, errors))
}

fn update_from_attempt(dir: &Path) -> Result<Option<(String, Option<Value>)>> {
    let Some(attempt) = optional_json(&dir.join("attempt.json"))? else {
        return Ok(None);
    };
    let engine = attempt["engine"]
        .as_str()
        .filter(|name| matches!(*name, "python" | "rust"))
        .ok_or("invalid retained job attempt engine")?;
    let name = attempt["log"]
        .as_str()
        .ok_or("invalid retained job attempt log")?;
    let path = name
        .strip_prefix("attempt-")
        .and_then(|name| name.strip_suffix(".log"));
    if !path
        .and_then(|name| name.split_once('-'))
        .is_some_and(|(pid, time)| {
            [pid, time]
                .into_iter()
                .all(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        })
    {
        return Err("invalid retained job attempt log".into());
    }
    Ok(Some((engine.to_owned(), read_updates(&dir.join(name))?.0)))
}

fn report_for(request: &Value, engine: &str, state: &str, progress: Option<Value>) -> Value {
    let mut report = json!({
        "job_id":request["job_id"], "command":request["command"], "engine":engine,
        "state":state, "retain":true, "source_revision":request["source_revision"]
    });
    if let Some(value) = progress {
        report["progress"] = value;
    }
    report
}

#[derive(Default)]
pub struct RetainedJobs {
    launches: HashMap<String, Child>,
}

impl RetainedJobs {
    pub fn submit(&mut self, key: &str, command: &str, source: &Value) -> Result<String> {
        let project_id = source["project_id"]
            .as_str()
            .ok_or("missing retained project identifier")?;
        let hash = sha256_hex(format!("{project_id}\0{key}").as_bytes());
        let digest = u128::from_str_radix(&hash[..32], 16).map_err(|e| e.to_string())?;
        let id = format!("saved-job-0-{digest}-0");
        let (work, _) = paths(&id)?;
        let new = json!({"version":1, "kind":REQUEST_KIND, "job_id":id, "request_id":key,
                         "source_revision":source, "command":command, "engine":"rust"});
        if let Err(error) = publish_json(&work.join("request.json"), &new) {
            if error.kind() != ErrorKind::AlreadyExists {
                return Err(error.to_string());
            }
            let old = read_request(&work, &id)?;
            if ["request_id", "command", "source_revision"]
                .into_iter()
                .any(|field| old[field] != new[field])
            {
                return Err(
                    "JOB_REQUEST_CONFLICT: request_id already has another retained input".into(),
                );
            }
        }
        Ok(id)
    }

    pub fn lookup(&mut self, id: &str, cancel: bool) -> Result<Value> {
        self.launches
            .retain(|_, child| matches!(child.try_wait(), Ok(None)));
        let (work, target) = paths(id)?;
        if let Some(report) = terminal_report(&target, id)? {
            return Ok(report);
        }
        let request = read_request(&work, id)?;
        let available = lock_worker(&work)?.is_some();
        let mut engine = request["engine"].as_str().unwrap().to_owned();
        let mut progress = None;
        if !available {
            if let Some((active, last)) = update_from_attempt(&work)? {
                engine = active;
                progress = last;
            }
        }
        if cancel {
            return publish_report(
                &target,
                report_for(&request, &engine, "cancelled", progress),
            );
        }
        if available && !self.launches.contains_key(id) && !target.exists() {
            let mut cmd = Command::new(env::current_exe().map_err(|e| e.to_string())?);
            cmd.arg("retained-worker")
                .arg(id)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            #[cfg(unix)]
            {
                use std::os::unix::process::CommandExt;
                cmd.process_group(0);
            }
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                const DETACHED_PROCESS: u32 = 0x00000008;
                const CREATE_NEW_PROCESS_GROUP: u32 = 0x00000200;
                cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
            }
            self.launches
                .insert(id.to_owned(), cmd.spawn().map_err(|e| e.to_string())?);
            engine = "rust".into();
        }
        Ok(terminal_report(&target, id)?
            .unwrap_or_else(|| report_for(&request, &engine, "running", progress)))
    }
}

fn private_file(path: &Path) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

fn calculate(
    work: &Path,
    target: &Path,
    request: &Value,
    prefix: &str,
    report: &mut Value,
) -> Result<()> {
    let saved = revision(&request["source_revision"])?;
    let input = work.join(format!("{prefix}.input"));
    let output = work.join(format!("{prefix}.output"));
    let log_name = format!("{prefix}.log");
    let errors = work.join(&log_name);
    private_file(&input)
        .and_then(|mut file| file.write_all(saved["project"].to_string().as_bytes()))
        .map_err(|e| e.to_string())?;
    let attempt = work.join(format!("{prefix}.json"));
    let mut metadata = private_file(&attempt).map_err(|e| e.to_string())?;
    metadata
        .write_all(
            json!({"engine":"rust", "log":log_name})
                .to_string()
                .as_bytes(),
        )
        .map_err(|e| e.to_string())?;
    drop(metadata);
    let stdout = private_file(&output).map_err(|e| e.to_string())?;
    let stderr = private_file(&errors).map_err(|e| e.to_string())?;
    fs::rename(attempt, work.join("attempt.json")).map_err(|e| e.to_string())?;
    let mut child = Command::new(env::current_exe().map_err(|e| e.to_string())?)
        .arg(request["command"].as_str().unwrap())
        .arg("--progress")
        .stdin(Stdio::from(File::open(&input).map_err(|e| e.to_string())?))
        .stdout(Stdio::from(stdout))
        .stderr(Stdio::from(stderr))
        .spawn()
        .map_err(|e| e.to_string())?;
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            break status;
        }
        if target.exists() {
            let _ = child.kill();
            let _ = child.wait();
            return Ok(());
        }
        thread::sleep(Duration::from_millis(100));
    };
    let (progress, diagnostics) = read_updates(&errors)?;
    if let Some(progress) = progress {
        report["progress"] = progress;
    }
    if status.success() {
        let raw = fs::read(output).map_err(|e| e.to_string())?;
        report["result"] = serde_json::from_slice(&raw)
            .map_err(|_| "CAM process returned an unreadable result")?;
        report["state"] = json!("completed");
    } else {
        let diagnostic = if diagnostics.is_empty() {
            format!("CAM process exited with {status}")
        } else {
            diagnostics.join("\n")
        };
        report["error"] = json!(diagnostic);
    }
    Ok(())
}

pub fn run_worker(id: &str) -> Result<()> {
    let (work, target) = paths(id)?;
    let request = read_request(&work, id)?;
    let Some(_lock) = lock_worker(&work)? else {
        return Ok(());
    };
    if target.exists() {
        return Ok(());
    }
    for entry in fs::read_dir(&work).map_err(|e| e.to_string())?.flatten() {
        let path = entry.path();
        let old_attempt = path
            .file_stem()
            .and_then(|name| name.to_str())
            .and_then(|name| name.strip_prefix("attempt-"))
            .and_then(|name| name.split_once('-'))
            .is_some_and(|(pid, time)| {
                [pid, time]
                    .into_iter()
                    .all(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
            });
        if old_attempt
            && matches!(
                path.extension().and_then(|s| s.to_str()),
                Some("log" | "input" | "output" | "json")
            )
        {
            // Windows may still be closing an old calculation's spool handles.
            let _ = fs::remove_file(path);
        }
    }
    let time = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_nanos();
    let prefix = format!("attempt-{}-{time}", process::id());
    let mut report = report_for(&request, "rust", "failed", None);
    if let Err(error) = calculate(&work, &target, &request, &prefix, &mut report) {
        report["error"] = json!(error);
    }
    let finished = if target.exists() {
        Ok(())
    } else {
        publish_report(&target, report).map(|_| ())
    };
    for extension in ["log", "input", "output", "json"] {
        let _ = fs::remove_file(work.join(format!("{prefix}.{extension}")));
    }
    finished
}
