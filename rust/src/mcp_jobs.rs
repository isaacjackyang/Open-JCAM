//! Local MCP job processes. Files decouple large results from the stdio transport.

use axiscam::project_store::{data_directory, publish_json};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{BufRead, BufReader, ErrorKind, Seek, SeekFrom},
    path::PathBuf,
    process::{Child, Command, Stdio},
    time::{SystemTime, UNIX_EPOCH},
};

pub const COMMANDS: &[&str] = &["plan", "simulate", "estimate-time", "post", "replay-nc"];
const RESULT_KIND: &str = "open-jcam-job-result";

fn is_saved_id(id: &str) -> bool {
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

fn archived_report(id: &str) -> Result<Value, String> {
    let path = data_directory()?.join("jobs").join(format!("{id}.json"));
    let bytes = fs::read(path).map_err(|error| {
        if error.kind() == ErrorKind::NotFound {
            "retained job result is not available".into()
        } else {
            error.to_string()
        }
    })?;
    let mut data: Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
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
    Ok(report)
}

enum State {
    Running(Child),
    Completed(Value),
    Failed(String),
    Cancelled,
}

struct Job {
    command: String,
    payload: Value,
    output: PathBuf,
    errors: PathBuf,
    archive: Option<PathBuf>,
    archived: bool,
    source_revision: Option<Value>,
    progress: Option<Value>,
    log_offset: u64,
    diagnostics: Vec<String>,
    state: State,
}

impl Job {
    fn read_updates(&mut self, final_read: bool) -> std::io::Result<()> {
        let mut log = BufReader::new(File::open(&self.errors)?);
        log.seek(SeekFrom::Start(self.log_offset))?;
        let mut line = Vec::new();
        while log.read_until(b'\n', &mut line)? != 0 {
            if !final_read && !line.ends_with(b"\n") {
                break;
            }
            self.log_offset += line.len() as u64;
            let text = String::from_utf8_lossy(&line);
            let text = text.trim();
            let progress = if text.starts_with("{\"progress\"") {
                serde_json::from_str::<Value>(text)
                    .ok()
                    .and_then(|value| value.get("progress").cloned())
            } else {
                None
            };
            if let Some(progress) = progress {
                self.progress = Some(progress);
            } else if !text.is_empty() {
                self.diagnostics.push(text.into());
            }
            line.clear();
        }
        Ok(())
    }

    fn refresh(&mut self) -> std::io::Result<()> {
        let State::Running(child) = &mut self.state else {
            return Ok(());
        };
        let status = child.try_wait()?;
        self.read_updates(status.is_some())?;
        let Some(status) = status else {
            return Ok(());
        };
        self.state = if status.success() {
            fs::read(&self.output)
                .ok()
                .and_then(|raw| serde_json::from_slice(&raw).ok())
                .map(State::Completed)
                .unwrap_or_else(|| {
                    State::Failed("CAM process returned an unreadable result".into())
                })
        } else {
            State::Failed(if self.diagnostics.is_empty() {
                "CAM process failed".into()
            } else {
                self.diagnostics.join("\n")
            })
        };
        Ok(())
    }

    fn cancel(&mut self) -> std::io::Result<()> {
        self.refresh()?;
        if let State::Running(child) = &mut self.state {
            // The process may exit just after try_wait; the result is discarded
            // if it has not been read by refresh before cancellation.
            if let Err(error) = child.kill() {
                if child.try_wait()?.is_none() {
                    return Err(error);
                }
            }
            child.wait()?;
            self.read_updates(true)?;
            self.state = State::Cancelled;
        }
        Ok(())
    }

    fn saved_id(&self) -> Option<&str> {
        self.archive.as_ref()?.file_stem()?.to_str()
    }

    fn report(&mut self, request_id: &str) -> Result<Value, String> {
        let id = self.saved_id().unwrap_or(request_id);
        let mut result = json!({"job_id": id, "command": self.command});
        if self.archive.is_some() {
            result["retain"] = json!(true);
            result["engine"] = json!("rust");
        }
        if let Some(source) = &self.source_revision {
            result["source_revision"] = source.clone();
        }
        if let Some(progress) = &self.progress {
            result["progress"] = progress.clone();
        }
        result["state"] = json!(match &self.state {
            State::Running(_) => "running",
            State::Completed(value) => {
                result["result"] = value.clone();
                "completed"
            }
            State::Failed(error) => {
                result["error"] = json!(error);
                "failed"
            }
            State::Cancelled => "cancelled",
        });
        if let Some(path) = &self.archive {
            if !matches!(self.state, State::Running(_)) && !self.archived {
                let archive = json!({"kind": RESULT_KIND, "version": 1, "report": &result});
                publish_json(path, &archive).map_err(|e| e.to_string())?;
                self.archived = true;
            }
        }
        Ok(result)
    }
}

#[derive(Default)]
pub struct Jobs {
    directory: Option<PathBuf>,
    items: HashMap<String, Job>,
}

impl Jobs {
    pub fn archive_finished_jobs(&mut self) {
        for (id, job) in &mut self.items {
            if job.archive.is_some()
                && !job.archived
                && job.refresh().is_ok()
                && !matches!(job.state, State::Running(_))
            {
                // Querying the job still returns publication errors to the caller.
                let _ = job.report(id);
            }
        }
    }

    fn launch(
        &mut self,
        command: &str,
        project: &Value,
        source_revision: Option<Value>,
        archive: Option<PathBuf>,
    ) -> std::io::Result<Job> {
        if self.directory.is_none() {
            let time = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default();
            let path = std::env::temp_dir().join(format!(
                "open-jcam-{}-{}",
                std::process::id(),
                time.as_nanos()
            ));
            let mut directory = fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                directory.mode(0o700);
            }
            directory.create(&path)?;
            self.directory = Some(path);
        }
        let dir = self.directory.as_ref().unwrap();
        let number = self.items.len();
        let input = dir.join(format!("{number}.input"));
        let output = dir.join(format!("{number}.output"));
        let errors = dir.join(format!("{number}.error"));
        fs::write(&input, project.to_string())?;
        let process = Command::new(std::env::current_exe()?)
            .arg(command)
            .arg("--progress")
            .stdin(Stdio::from(File::open(&input)?))
            .stdout(Stdio::from(File::create(&output)?))
            .stderr(Stdio::from(File::create(&errors)?))
            .spawn()?;
        Ok(Job {
            command: command.into(),
            payload: project.clone(),
            output,
            errors,
            archive,
            archived: false,
            source_revision,
            progress: None,
            log_offset: 0,
            diagnostics: Vec::new(),
            state: State::Running(process),
        })
    }

    pub fn start(&mut self, args: &Value) -> Result<Value, String> {
        let request_id = args["request_id"]
            .as_str()
            .filter(|id| !id.trim().is_empty() && id.chars().count() <= 80)
            .ok_or("request_id must contain 1 to 80 characters")?;
        if is_saved_id(request_id) {
            return Err("request_id cannot use the reserved saved-job form".into());
        }
        let command = args["command"]
            .as_str()
            .filter(|name| COMMANDS.contains(name))
            .ok_or("unsupported CAM job command")?;
        let source = args.get("revision").filter(|value| !value.is_null());
        let inline = args.get("project").filter(|value| !value.is_null());
        let retain = args
            .get("retain")
            .map(|value| value.as_bool().ok_or("retain must be a boolean"))
            .transpose()?
            .unwrap_or(false);
        if inline.is_some() == source.is_some() {
            return Err("provide exactly one of project or revision".into());
        }
        if retain && source.is_none() {
            return Err("retain requires a saved project revision".into());
        }
        let stored;
        let project = if let Some(reference) = source {
            let fields = reference.as_object().ok_or("invalid revision reference")?;
            if fields.len() != 2
                || !reference["project_id"].is_string()
                || !reference["revision_number"]
                    .as_u64()
                    .is_some_and(|revision| revision > 0)
            {
                return Err("revision requires project_id and a positive revision_number".into());
            }
            stored = axiscam::project_store::revision(reference)?;
            &stored["project"]
        } else {
            inline.unwrap()
        };
        if !project.is_object() {
            return Err("expected a project object".into());
        }
        if let Some(job) = self.items.get_mut(request_id) {
            if job.command != command
                || &job.payload != project
                || job.source_revision.as_ref() != source
                || job.archive.is_some() != retain
            {
                return Err("JOB_REQUEST_CONFLICT: request_id already has another input".into());
            }
            job.refresh().map_err(|e| e.to_string())?;
            return job.report(request_id);
        }
        let mut running = 0;
        for (id, job) in &mut self.items {
            job.refresh().map_err(|e| e.to_string())?;
            if matches!(job.state, State::Running(_)) {
                running += 1;
            } else if job.archive.is_some() && !job.archived {
                job.report(id)?;
            }
        }
        if running >= 2 {
            return Err("two CAM jobs are already running".into());
        }
        let archive = if retain {
            let time = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default();
            let folder = data_directory()?.join("jobs");
            fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
            Some(folder.join(format!(
                "saved-job-{}-{}-{}.json",
                std::process::id(),
                time.as_nanos(),
                self.items.len()
            )))
        } else {
            None
        };
        let mut job = self
            .launch(command, project, source.cloned(), archive)
            .map_err(|e| e.to_string())?;
        let summary = job.report(request_id)?;
        self.items.insert(request_id.into(), job);
        Ok(summary)
    }

    pub fn lookup(&mut self, id: &Value, cancel: bool) -> Result<Value, String> {
        let id = id.as_str().ok_or("missing job_id")?;
        let job = if is_saved_id(id) {
            match self
                .items
                .values_mut()
                .find(|job| job.saved_id() == Some(id))
            {
                Some(job) => job,
                None => return archived_report(id),
            }
        } else {
            self.items
                .get_mut(id)
                .filter(|job| job.archive.is_none())
                .ok_or("unknown job_id in this MCP session")?
        };
        if cancel { job.cancel() } else { job.refresh() }.map_err(|e| e.to_string())?;
        job.report(id)
    }
}

impl Drop for Jobs {
    fn drop(&mut self) {
        for (id, job) in &mut self.items {
            if job.archive.is_some() && job.cancel().is_ok() {
                let _ = job.report(id);
            }
            if let State::Running(child) = &mut job.state {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        if let Some(directory) = &self.directory {
            let _ = fs::remove_dir_all(directory);
        }
    }
}
