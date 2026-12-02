//! Local MCP job processes. Files decouple large results from the stdio transport.

use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs::{self, File},
    path::PathBuf,
    process::{Child, Command, Stdio},
    time::{SystemTime, UNIX_EPOCH},
};

pub const COMMANDS: &[&str] = &["plan", "simulate", "estimate-time", "post", "replay-nc"];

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
    state: State,
}

impl Job {
    fn refresh(&mut self) -> std::io::Result<()> {
        let State::Running(child) = &mut self.state else {
            return Ok(());
        };
        let Some(status) = child.try_wait()? else {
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
            let bytes = fs::read(&self.errors).unwrap_or_default();
            let error = String::from_utf8_lossy(&bytes);
            let error = error.trim();
            State::Failed(if error.is_empty() {
                "CAM process failed".into()
            } else {
                error.into()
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
            self.state = State::Cancelled;
        }
        Ok(())
    }

    fn report(&self, id: &str) -> Value {
        let mut result = json!({"job_id": id, "command": self.command});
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
        result
    }
}

#[derive(Default)]
pub struct Jobs {
    directory: Option<PathBuf>,
    items: HashMap<String, Job>,
}

impl Jobs {
    fn launch(&mut self, command: &str, project: &Value) -> std::io::Result<Job> {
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
            .stdin(Stdio::from(File::open(&input)?))
            .stdout(Stdio::from(File::create(&output)?))
            .stderr(Stdio::from(File::create(&errors)?))
            .spawn()?;
        Ok(Job {
            command: command.into(),
            payload: project.clone(),
            output,
            errors,
            state: State::Running(process),
        })
    }

    pub fn start(&mut self, args: &Value) -> Result<Value, String> {
        let request_id = args["request_id"]
            .as_str()
            .filter(|id| !id.trim().is_empty() && id.chars().count() <= 80)
            .ok_or("request_id must contain 1 to 80 characters")?;
        let command = args["command"]
            .as_str()
            .filter(|name| COMMANDS.contains(name))
            .ok_or("unsupported CAM job command")?;
        let project = &args["project"];
        if !project.is_object() {
            return Err("expected a project object".into());
        }
        if let Some(job) = self.items.get_mut(request_id) {
            if job.command != command || &job.payload != project {
                return Err("JOB_REQUEST_CONFLICT: request_id already has another input".into());
            }
            job.refresh().map_err(|e| e.to_string())?;
            return Ok(job.report(request_id));
        }
        let mut running = 0;
        for job in self.items.values_mut() {
            job.refresh().map_err(|e| e.to_string())?;
            if matches!(job.state, State::Running(_)) {
                running += 1;
            }
        }
        if running >= 2 {
            return Err("two CAM jobs are already running".into());
        }
        let job = self.launch(command, project).map_err(|e| e.to_string())?;
        let summary = job.report(request_id);
        self.items.insert(request_id.into(), job);
        Ok(summary)
    }

    pub fn lookup(&mut self, id: &Value, cancel: bool) -> Result<Value, String> {
        let id = id.as_str().ok_or("missing job_id")?;
        let job = self
            .items
            .get_mut(id)
            .ok_or("unknown job_id in this MCP session")?;
        if cancel { job.cancel() } else { job.refresh() }.map_err(|e| e.to_string())?;
        Ok(job.report(id))
    }
}

impl Drop for Jobs {
    fn drop(&mut self) {
        for job in self.items.values_mut() {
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
