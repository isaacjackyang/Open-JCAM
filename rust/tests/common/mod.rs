//! Helpers shared by the integration tests: fixtures, the native executable and an MCP client.
#![allow(dead_code)]

use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

pub fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_path_buf()
}

pub fn engine() -> &'static str {
    env!("CARGO_BIN_EXE_open-jcam")
}

pub fn fixture(name: &str) -> Value {
    let path = root().join("examples").join(name);
    serde_json::from_str(
        &std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display())),
    )
    .unwrap()
}

pub fn linked_occt() -> bool {
    Command::new(engine())
        .arg("occt-version")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// A temporary folder, removed when dropped; also used as OPEN_JCAM_DATA_DIR.
pub struct Temp(pub PathBuf);
impl Temp {
    pub fn new() -> Self {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "open-jcam-test-{}-{}-{stamp}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&path).unwrap();
        Temp(path)
    }
    pub fn path(&self) -> &Path {
        &self.0
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Runs the executable with arguments, stdin and a data directory; Err holds stderr.
pub fn cli_in(
    args: &[&str],
    input: Option<&str>,
    data: Option<&Path>,
    env: &[(&str, &str)],
) -> Result<Value, String> {
    let mut command = Command::new(engine());
    command
        .args(args)
        .current_dir(root())
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        });
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    if let Some(data) = data {
        command.env("OPEN_JCAM_DATA_DIR", data);
    }
    for (k, v) in env {
        command.env(k, v);
    }
    let mut child = command.spawn().unwrap();
    if let Some(text) = input {
        let mut stdin = child.stdin.take().unwrap();
        let text = text.to_owned();
        std::thread::spawn(move || {
            let _ = stdin.write_all(text.as_bytes());
        });
    }
    let out = child.wait_with_output().unwrap();
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_owned();
        return Err(if stderr.is_empty() {
            format!("exited with {} and no message", out.status)
        } else {
            stderr
        });
    }
    let text = String::from_utf8_lossy(&out.stdout);
    Ok(serde_json::from_str(text.trim()).unwrap_or_else(|_| Value::String(text.into_owned())))
}

/// `open-jcam <command>` with the JSON on stdin, in a fresh data directory.
pub fn run(command: &str, input: &Value) -> Result<Value, String> {
    let data = Temp::new();
    cli_in(&[command], Some(&input.to_string()), Some(data.path()), &[])
}

pub fn ok(command: &str, input: &Value) -> Value {
    run(command, input).unwrap_or_else(|e| panic!("{command} failed: {e}"))
}

pub fn fails(command: &str, input: &Value) -> String {
    match run(command, input) {
        Ok(v) => panic!("{command} should fail, got {}", short(&v)),
        Err(e) => e,
    }
}

pub fn short(v: &Value) -> String {
    let s = v.to_string();
    s.chars().take(300).collect()
}

pub fn num(v: &Value) -> f64 {
    v.as_f64()
        .unwrap_or_else(|| panic!("expected a number, got {}", short(v)))
}

pub fn assert_near(a: f64, b: f64, tol: f64) {
    assert!((a - b).abs() <= tol, "{a} != {b} (±{tol})");
}

pub fn dist(a: &Value, b: &Value) -> f64 {
    a.as_array()
        .unwrap()
        .iter()
        .zip(b.as_array().unwrap())
        .map(|(x, y)| (num(x) - num(y)).powi(2))
        .sum::<f64>()
        .sqrt()
}

/// Deep comparison with an absolute tolerance on numbers.
pub fn near_tree(a: &Value, b: &Value, tol: f64) {
    fn walk(a: &Value, b: &Value, tol: f64, at: &str) {
        match (a, b) {
            (Value::Object(x), Value::Object(y)) => {
                let (kx, ky): (Vec<_>, Vec<_>) = (x.keys().collect(), y.keys().collect());
                assert_eq!(kx, ky, "{at}");
                for (k, v) in x {
                    walk(v, &y[k], tol, &format!("{at}/{k}"));
                }
            }
            (Value::Array(x), Value::Array(y)) => {
                assert_eq!(x.len(), y.len(), "{at}");
                for (i, (v, w)) in x.iter().zip(y).enumerate() {
                    walk(v, w, tol, &format!("{at}/{i}"));
                }
            }
            (Value::Number(x), Value::Number(y)) => {
                let (x, y) = (x.as_f64().unwrap(), y.as_f64().unwrap());
                assert!((x - y).abs() <= tol, "{at}: {x} != {y}");
            }
            _ => assert_eq!(a, b, "{at}"),
        }
    }
    walk(a, b, tol, "");
}

/// A stdio MCP session with `open-jcam mcp`.
pub struct Mcp {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next: u64,
}

impl Mcp {
    pub fn start(data: &Path) -> Self {
        let mut child = Command::new(engine())
            .arg("mcp")
            .current_dir(root())
            .env("OPEN_JCAM_DATA_DIR", data)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        let mut session = Mcp {
            child,
            stdin,
            stdout,
            next: 0,
        };
        let init = session.request(
            "initialize",
            json!({"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"tests","version":"1"}}),
        );
        assert!(init.get("result").is_some(), "{}", short(&init));
        session.notify("notifications/initialized");
        session
    }

    fn notify(&mut self, method: &str) {
        writeln!(self.stdin, "{}", json!({"jsonrpc":"2.0","method":method})).unwrap();
        self.stdin.flush().unwrap();
    }

    pub fn request(&mut self, method: &str, params: Value) -> Value {
        self.next += 1;
        let id = self.next;
        writeln!(
            self.stdin,
            "{}",
            json!({"jsonrpc":"2.0","id":id,"method":method,"params":params})
        )
        .unwrap();
        self.stdin.flush().unwrap();
        loop {
            let mut line = String::new();
            assert!(
                self.stdout.read_line(&mut line).unwrap() > 0,
                "MCP server closed"
            );
            let reply: Value = serde_json::from_str(&line).unwrap();
            if reply.get("id") == Some(&json!(id)) {
                return reply;
            }
        }
    }

    pub fn tools(&mut self) -> Vec<Value> {
        self.request("tools/list", json!({}))["result"]["tools"]
            .as_array()
            .unwrap()
            .clone()
    }

    /// A tool call: Ok(parsed result) or Err(error text).
    pub fn call(&mut self, name: &str, arguments: Value) -> Result<Value, String> {
        let reply = self.request("tools/call", json!({"name":name,"arguments":arguments}));
        let result = &reply["result"];
        let text = result["content"][0]["text"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        if result["isError"] == json!(true) || reply.get("error").is_some() {
            return Err(if text.is_empty() {
                reply.to_string()
            } else {
                text
            });
        }
        Ok(serde_json::from_str(&text).unwrap_or(Value::String(text)))
    }

    pub fn ok(&mut self, name: &str, arguments: Value) -> Value {
        self.call(name, arguments.clone())
            .unwrap_or_else(|e| panic!("{name} failed: {e}"))
    }

    pub fn wait_job(&mut self, mut job: Value, seconds: u64) -> Value {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(seconds);
        while job["state"] == "running" {
            assert!(
                std::time::Instant::now() < deadline,
                "job still running: {}",
                short(&job)
            );
            std::thread::sleep(std::time::Duration::from_millis(20));
            job = self.ok("get_job", json!({"job_id": job["job_id"]}));
        }
        job
    }
}

impl Drop for Mcp {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub fn wait_for(path: &Path, seconds: u64) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(seconds);
    while !path.is_file() {
        assert!(
            std::time::Instant::now() < deadline,
            "{} did not appear",
            path.display()
        );
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

pub fn sha256_hex(data: &[u8]) -> String {
    axiscam::stl::sha256_hex(data)
}

pub fn b64(data: &[u8]) -> String {
    axiscam::asset_store::encode(data)
}

pub fn b64_decode(text: &str) -> Vec<u8> {
    axiscam::stl::base64_decode(text).unwrap()
}

/// The catalog example job of a machining method (methods.example, recorded in acceptance/).
pub fn example(method: &str) -> Value {
    let path = root()
        .join("acceptance/inputs/methods")
        .join(format!("{method}.job.json"));
    serde_json::from_str(
        &std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display())),
    )
    .unwrap()
}

/// `example(method)` with parameter changes and an optional cut direction.
pub fn job(method: &str, mode: Option<&str>, params: Value) -> Value {
    let mut project = example(method);
    for (k, v) in params.as_object().unwrap() {
        project["parameters"][k] = v.clone();
    }
    if let Some(mode) = mode {
        project["cut_direction"] = json!(mode);
    }
    project
}

pub fn xyz(m: &Value) -> [f64; 3] {
    [num(&m["xyz"][0]), num(&m["xyz"][1]), num(&m["xyz"][2])]
}

/// Each feed pass: an entry and the cuts after it.
pub fn passes(result: &Value) -> Vec<Vec<[f64; 3]>> {
    let (mut out, mut cur): (Vec<Vec<[f64; 3]>>, Option<Vec<[f64; 3]>>) = (Vec::new(), None);
    for m in result["moves"].as_array().unwrap() {
        if m["kind"] == "entry" {
            cur = Some(vec![xyz(m)]);
        } else if m["kind"] == "cut" && cur.is_some() {
            cur.as_mut().unwrap().push(xyz(m));
        } else if let Some(c) = cur.take() {
            out.push(c);
        }
    }
    out
}

/// Signed XY area of a polyline that returns to its start (positive counter-clockwise).
pub fn area(pts: &[[f64; 3]]) -> f64 {
    pts.windows(2)
        .map(|w| w[0][0] * w[1][1] - w[1][0] * w[0][1])
        .sum::<f64>()
        / 2.0
}
