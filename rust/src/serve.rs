//! `open-jcam serve`: the local workbench host. It serves the offline page on 127.0.0.1 with a
//! per-session key, and runs STEP/IGES/STL import, exact stock, native face sampling, CAD
//! comparison, hyperMILL import, workpiece revisions, the machine library and long engine
//! commands for the page. Heavy commands run in a child process of this executable, so a
//! failure or the memory of one request never reaches the host or another request.

use crate::machine_library::{self, Refusal};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

#[path = "shop_feed.rs"]
pub(crate) mod shop_feed;

const CAD_BYTES: usize = 32 * 1024 * 1024;
const STL_LIMIT: u64 = 8 * 1024 * 1024 * 1024;
const NATIVE_LIMIT: usize = 1024 * 1024 * 1024;
const HEADER_LIMIT: usize = 64 * 1024;
const MAX_CONNECTIONS: usize = 24;
const MAX_RUNNING: usize = 2;
const MAX_WAITING: usize = 6;

// Reserve room for saving revisions, cancelling work and other lightweight requests.
static CONNECTIONS: AtomicUsize = AtomicUsize::new(0);
struct ConnectionSlot;
impl Drop for ConnectionSlot {
    fn drop(&mut self) {
        CONNECTIONS.fetch_sub(1, Ordering::Relaxed);
    }
}

// Admit heavy requests in arrival order, before buffering their potentially large bodies.
// A job stays in the list until its child has been reaped and scratch space released.
struct Job {
    id: String,
    cancelled: AtomicBool,
    peer: TcpStream,
}
static JOBS: Mutex<Vec<Arc<Job>>> = Mutex::new(Vec::new());
static CHANGED: Condvar = Condvar::new();
thread_local! {
    static ACTIVE: std::cell::RefCell<Option<Arc<Job>>> = const { std::cell::RefCell::new(None) };
}

struct Permit(Arc<Job>);
impl Drop for Permit {
    fn drop(&mut self) {
        ACTIVE.with_borrow_mut(|slot| *slot = None);
        JOBS.lock().unwrap().retain(|job| !Arc::ptr_eq(job, &self.0));
        CHANGED.notify_all();
    }
}

fn admit(stream: &mut TcpStream, id: &str) -> std::io::Result<Option<Permit>> {
    let mut jobs = JOBS.lock().unwrap();
    if jobs.len() >= MAX_RUNNING + MAX_WAITING || (!id.is_empty() && jobs.iter().any(|j| j.id == id)) {
        drop(jobs);
        busy(stream)?;
        return Ok(None);
    }
    let job = Arc::new(Job { id: id.into(), cancelled: AtomicBool::new(false), peer: stream.try_clone()? });
    jobs.push(job.clone());
    let permit = Permit(job.clone());
    while !jobs.iter().take(MAX_RUNNING).any(|j| Arc::ptr_eq(j, &job)) && !job.cancelled.load(Ordering::Acquire) {
        jobs = CHANGED.wait(jobs).unwrap();
    }
    drop(jobs);
    if job.cancelled.load(Ordering::Acquire) {
        return Ok(None);
    }
    ACTIVE.with_borrow_mut(|slot| *slot = Some(job));
    Ok(Some(permit))
}

fn cancel(id: &str) -> bool {
    let jobs = JOBS.lock().unwrap();
    let Some(job) = jobs.iter().find(|j| !id.is_empty() && j.id == id) else { return false };
    job.cancelled.store(true, Ordering::Release);
    // Wake an upload blocked reading its body, or a child blocked writing progress.
    let _ = job.peer.shutdown(std::net::Shutdown::Both);
    CHANGED.notify_all();
    true
}

fn busy(stream: &mut TcpStream) -> std::io::Result<()> {
    send(stream, 503, "application/json", br#"{"error":"Workbench busy, retry shortly"}"#)
}
/// Engine commands the page may hand to the native engine for parts on a cached large mesh,
/// which the in-page WebAssembly core cannot read.
const NATIVE_COMMANDS: &[&str] = &[
    "factory-scan", "factory-fixture", "factory-program", "factory-compose", "factory-order", "factory-prove", "factory-watch",
    "plan", "post", "simulate", "inspect-part", "inspect-summary", "verify", "audit", "estimate-time", "replay-nc", "replay-gcode", "simulate-nc", "stock-history",
    "volume", "cutting-data", "orient", "surface", "solve",
];
const POSTS: &[&str] = &[
    "/commission-check", "/factory-library", "/factory-history", "/factory-monitor", "/factory-fleet", "/factory-schedule", "/factory-proof",
    "/step", "/iges", "/stl", "/native", "/hypermill", "/exact-stock", "/machine-library", "/project-revision", "/recovery",
    "/prepare-native-face", "/compare-cad", "/manufacturing-model", "/lathe",
];

struct Host {
    page: Vec<u8>,
    token: String,
    port: u16,
}

struct Request {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
}

impl Request {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }
}

enum Failure {
    /// 422 with the message, as the page shows it.
    Invalid(String),
    /// 409: another workbench saved a newer revision.
    Conflict(String),
}

impl From<String> for Failure {
    fn from(message: String) -> Self {
        if message.starts_with("REVISION_CONFLICT") {
            Failure::Conflict(message)
        } else {
            Failure::Invalid(message)
        }
    }
}

impl From<&str> for Failure {
    fn from(message: &str) -> Self {
        Failure::Invalid(message.into())
    }
}

impl From<Refusal> for Failure {
    fn from(r: Refusal) -> Self {
        match r {
            Refusal::Conflict(m) => Failure::Conflict(m),
            Refusal::Invalid(m) => Failure::Invalid(m),
        }
    }
}

/// A temporary folder removed however the request ends.
struct Scratch(PathBuf);

impl Scratch {
    fn new(kind: &str) -> Result<Self, String> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        let path = std::env::temp_dir().join(format!(
            "open-jcam-{kind}-{}-{}-{stamp}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&path).map_err(|e| e.to_string())?;
        Ok(Scratch(path))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn engine() -> Result<PathBuf, String> {
    std::env::current_exe().map_err(|e| e.to_string())
}

/// The last line an engine run wrote to stderr, as its error.
fn last_line(stderr: &str) -> String {
    stderr.lines().map(str::trim).filter(|l| !l.is_empty()).last().unwrap_or("native engine failed").to_owned()
}

thread_local! {
    /// Where a streamed request sends the engine's progress lines (see `streamed`).
    static EMIT: std::cell::RefCell<Option<Box<dyn Fn(&str)>>> = const { std::cell::RefCell::new(None) };
}

/// Runs one engine command in a child process and returns its JSON output. Its progress lines
/// go to the streamed request this thread is answering, if any.
fn run(args: &[&std::ffi::OsStr]) -> Result<Vec<u8>, String> {
    let folder = Scratch::new("run")?;
    let result = folder.0.join("result.json");
    let child = shop_feed::child_command(engine()?)
        .args(args)
        .arg("--progress")
        .stdin(Stdio::null())
        .stdout(std::fs::File::create(&result).map_err(|e| e.to_string())?)
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    finish_child(child, &|line| EMIT.with_borrow(|emit| if let Some(emit) = emit { emit(line) }))?;
    std::fs::read(&result).map_err(|e| e.to_string())
}

/// The request body is complete. Probe for disconnects without a receive timeout:
/// a timed-out Winsock read can invalidate the connection used to send the result.
/// This thread also sends progress, so restore blocking mode before any further I/O.
fn peer_closed(peer: &TcpStream) -> std::io::Result<bool> {
    peer.set_nonblocking(true)?;
    let probe = peer.peek(&mut [0]);
    peer.set_nonblocking(false)?;
    match probe {
        Ok(n) => Ok(n == 0),
        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => Ok(false),
        Err(e) => Err(e),
    }
}

/// A silent child must also stop after cancellation or disconnect. Read stderr on a
/// bounded channel and always kill and wait on early exit, even after an I/O error.
fn finish_child(mut child: std::process::Child, emit: &dyn Fn(&str)) -> Result<(), String> {
    use std::sync::mpsc::{sync_channel, RecvTimeoutError};
    let stderr = child.stderr.take().unwrap();
    let (tx, rx) = sync_channel(16);
    let pump = std::thread::Builder::new().spawn(move || {
        for line in BufReader::new(stderr).lines() {
            if tx.send(line).is_err() { break; }
        }
    });
    let result = (|| {
        if let Err(e) = &pump { return Err(e.to_string()); }
        let job = ACTIVE.with_borrow(Clone::clone);
        let mut last = String::new();
        let mut check = std::time::Instant::now();
        loop {
            if let Some(job) = &job {
                if job.cancelled.load(Ordering::Acquire) { return Err("Cancelled".into()); }
                if check.elapsed() >= Duration::from_millis(150) {
                    if peer_closed(&job.peer).map_err(|e| e.to_string())? {
                        return Err("Client disconnected".into());
                    }
                    check = std::time::Instant::now();
                }
            }
            match rx.recv_timeout(Duration::from_millis(75)) {
                Ok(line) => {
                    let line = line.map_err(|e| e.to_string())?;
                    if line.starts_with("{\"progress\"") { emit(&line); }
                    else if !line.trim().is_empty() { last = line; }
                }
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => {
                    if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
                        return if status.success() { Ok(()) } else { Err(last_line(&last)) };
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
            }
        }
    })();
    drop(rx);
    if result.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    if let Ok(pump) = pump { let _ = pump.join(); }
    result
}

/// The requests a page may ask to stream: progress lines, then the result or the error.
const STREAMED: &[&str] = &["/step", "/iges", "/stl", "/hypermill", "/exact-stock", "/compare-cad", "/manufacturing-model", "/prepare-native-face", "/lathe"];

// Send an explicit end of message. A close-delimited response can lose its
// final result when the browser sees a connection reset instead of EOF.
fn start_lines(out: &mut TcpStream) -> std::io::Result<()> {
    out.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nTransfer-Encoding: chunked\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n")
}

fn write_line(out: &mut TcpStream, parts: &[&[u8]]) -> std::io::Result<()> {
    let len = 1 + parts.iter().map(|p| p.len()).sum::<usize>();
    write!(out, "{len:x}\r\n")?;
    for part in parts {
        out.write_all(part)?;
    }
    out.write_all(b"\n\r\n")?;
    out.flush()
}

fn finish_lines(out: &mut TcpStream) -> std::io::Result<()> {
    out.write_all(b"0\r\n\r\n")?;
    out.flush()?;
    out.shutdown(std::net::Shutdown::Write)
}

/// Answers a request as JSON lines: the engine's progress lines as they come, then
/// {"value": result} or {"error": message, "status": code}. The response starts with the first
/// line, after the request body has been read.
fn streamed(stream: &TcpStream, request: &Request, reader: &mut BufReader<TcpStream>) -> std::io::Result<()> {
    struct Lines {
        out: TcpStream,
        started: bool,
    }
    impl Lines {
        fn line(&mut self, text: &[u8]) -> std::io::Result<()> {
            if !self.started {
                self.started = true;
                start_lines(&mut self.out)?;
            }
            write_line(&mut self.out, &[text])
        }
    }
    let sink = Arc::new(Mutex::new(Lines { out: stream.try_clone()?, started: false }));
    let lines = sink.clone();
    EMIT.with_borrow_mut(|emit| {
        *emit = Some(Box::new(move |line: &str| {
            let _ = lines.lock().unwrap().line(line.as_bytes());
        }))
    });
    let result = post(request, reader);
    EMIT.with_borrow_mut(|emit| *emit = None);
    let mut out = sink.lock().unwrap();
    match result {
        Ok(body) => out.line(&[b"{\"value\":", body.trim_ascii(), b"}"].concat()),
        Err(failure) => {
            let (status, message) = match failure {
                Failure::Conflict(m) => (409, m),
                Failure::Invalid(m) => (422, m),
            };
            out.line(json!({"error": message, "status": status}).to_string().as_bytes())
        }
    }?;
    finish_lines(&mut out.out)
}

/// Runs a command whose input is one JSON document.
fn run_json(command: &str, input: &Value) -> Result<Vec<u8>, String> {
    let folder = Scratch::new("serve")?;
    let source = folder.0.join("request.json");
    std::fs::write(&source, serde_json::to_vec(input).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    run(&[command.as_ref(), source.as_os_str()])
}

fn parse(bytes: &[u8]) -> Result<Value, Failure> {
    serde_json::from_slice(bytes).map_err(|e| Failure::Invalid(e.to_string()))
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Some(v) = std::str::from_utf8(&bytes[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn send(stream: &mut TcpStream, status: u16, kind: &str, body: &[u8]) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        403 => "Forbidden",
        404 => "Not Found",
        409 => "Conflict",
        500 => "Internal Server Error",
        503 => "Service Unavailable",
        _ => "Unprocessable Entity",
    };
    write!(
        stream,
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n",
        body.len()
    )?;
    stream.write_all(body)?;
    stream.flush()
}

fn send_error(stream: &mut TcpStream, status: u16) -> std::io::Result<()> {
    send(stream, status, "text/plain; charset=utf-8", if status == 403 { b"Forbidden" } else { b"Not Found" })
}

fn send_failure(stream: &mut TcpStream, failure: Failure) -> std::io::Result<()> {
    let (status, message) = match failure {
        Failure::Conflict(m) => (409, m),
        Failure::Invalid(m) => (422, m),
    };
    send(stream, status, "application/json", json!({"error": message}).to_string().as_bytes())
}

fn read_head(reader: &mut BufReader<TcpStream>) -> Result<Request, String> {
    let mut lines = Vec::new();
    let mut total = 0;
    loop {
        let mut line = String::new();
        let n = reader.take((HEADER_LIMIT - total + 1) as u64).read_line(&mut line).map_err(|e| e.to_string())?;
        total += n;
        if n == 0 || total > HEADER_LIMIT {
            return Err("bad request".into());
        }
        let line = line.trim_end_matches(['\r', '\n']).to_owned();
        if line.is_empty() {
            break;
        }
        lines.push(line);
    }
    let mut first = lines.first().ok_or("bad request")?.split(' ');
    let (method, path) = (first.next().unwrap_or("").to_owned(), first.next().unwrap_or("").to_owned());
    let headers = lines[1..]
        .iter()
        .filter_map(|l| l.split_once(':').map(|(k, v)| (k.trim().to_owned(), v.trim().to_owned())))
        .collect();
    Ok(Request { method, path, headers })
}

fn content_length(request: &Request) -> u64 {
    request.header("Content-Length").and_then(|v| v.parse().ok()).unwrap_or(0)
}

fn read_body(reader: &mut BufReader<TcpStream>, size: u64, limit: usize, message: &str) -> Result<Vec<u8>, Failure> {
    if size == 0 || size > limit as u64 {
        return Err(Failure::Invalid(message.into()));
    }
    let mut data = vec![0; size as usize];
    reader.read_exact(&mut data).map_err(|_| Failure::Invalid("incomplete STEP upload".into()))?;
    Ok(data)
}

/// Copies a large STL upload to disk in pieces and imports it with the native mesh engine.
fn receive_stl(reader: &mut BufReader<TcpStream>, size: u64, name: &str, unit: &str) -> Result<Vec<u8>, Failure> {
    if size == 0 || size > STL_LIMIT {
        return Err("STL file exceeds 8 GB or is empty".into());
    }
    let folder = Scratch::new("stl")?;
    let path = folder.0.join("upload.stl");
    {
        let mut out = std::io::BufWriter::new(std::fs::File::create(&path).map_err(|e| e.to_string())?);
        let copied = std::io::copy(&mut reader.take(size), &mut out).map_err(|e| e.to_string())?;
        if copied != size {
            return Err("incomplete STL upload".into());
        }
        out.flush().map_err(|e| e.to_string())?;
    }
    Ok(run(&["import-stl".as_ref(), path.as_os_str(), "--stl-unit".as_ref(), unit.as_ref(), "--name".as_ref(), name.as_ref()])?)
}

fn import_cad(request: &Request, data: Vec<u8>) -> Result<Vec<u8>, Failure> {
    let mut data = data;
    let mut digest = None;
    if request.header("Content-Type") == Some("application/vnd.open-jcam.asset-sha256") {
        let text = String::from_utf8(data).map_err(|_| "invalid asset reference")?;
        data = axiscam::asset_store::read_asset(&text)?;
        digest = Some(text);
    }
    let solid: i64 = request.header("X-AxisCAM-Solid").unwrap_or("0").parse().map_err(|_| "invalid solid index")?;
    let deflection: f64 =
        request.header("X-AxisCAM-Deflection").unwrap_or("0.05").parse().map_err(|_| "invalid chord tolerance")?;
    if data.is_empty() || data.len() > CAD_BYTES {
        return Err("expected an IGES or STEP Part 21 file within 32 MiB".into());
    }
    let name = if request.path == "/iges" { "model.igs" } else { "model.step" };
    let display = request.header("X-AxisCAM-Display") == Some("1") && solid == 0;
    let out = run_json(
        "import-cad",
        &json!({"step_base64": axiscam::asset_store::encode(&data), "source_name": name,
                "deflection_mm": deflection, "solid": solid, "include_original": digest.is_none() && !display,
                "display_only": display}),
    )?;
    match digest {
        Some(digest) if solid == 0 && !display => {
            let mut topology = parse(&out)?;
            if let Some(map) = topology.as_object_mut() {
                map.insert("exchange_asset_sha256".into(), json!(digest));
            }
            Ok(topology.to_string().into_bytes())
        }
        _ => Ok(out),
    }
}

/// A turned part's profile and lathe job from a STEP, IGES or STL model (`import-lathe`). The
/// model is the body or a stored asset; the name, STL unit, axis, front and fitting tolerance
/// come in headers.
fn import_lathe(request: &Request, data: Vec<u8>) -> Result<Vec<u8>, Failure> {
    let mut data = data;
    if request.header("Content-Type") == Some("application/vnd.open-jcam.asset-sha256") {
        let text = String::from_utf8(data).map_err(|_| "invalid asset reference")?;
        data = axiscam::asset_store::read_asset(&text)?;
    }
    let name = percent_decode(request.header("X-AxisCAM-Name").unwrap_or("model.step"));
    let lower = name.to_ascii_lowercase();
    let ext = ["stl", "step", "stp", "igs", "iges"]
        .into_iter()
        .find(|e| lower.ends_with(&format!(".{e}")))
        .ok_or("choose an STL, STEP or IGES model")?;
    let pick = |header: &str, allowed: &[&'static str]| -> Result<&'static str, Failure> {
        let text = request.header(header).unwrap_or("auto");
        allowed.iter().copied().find(|a| *a == text).ok_or_else(|| Failure::Invalid(format!("invalid {header}: {text}")))
    };
    let axis = pick("X-AxisCAM-Axis", &["auto", "x", "y", "z"])?;
    let front = pick("X-AxisCAM-Front", &["auto", "+", "-"])?;
    let tolerance: f64 = request.header("X-AxisCAM-Tolerance").unwrap_or("0.002").parse().map_err(|_| "invalid fitting tolerance")?;
    let folder = Scratch::new("lathe")?;
    let file = folder.0.join(format!("model.{ext}"));
    std::fs::write(&file, &data).map_err(|e| e.to_string())?;
    let tolerance = tolerance.to_string();
    let mut args: Vec<&std::ffi::OsStr> = vec![
        "import-lathe".as_ref(), file.as_os_str(), "--axis".as_ref(), axis.as_ref(),
        "--front".as_ref(), front.as_ref(), "--tolerance-mm".as_ref(), tolerance.as_ref(),
    ];
    let unit;
    if ext == "stl" {
        unit = pick("X-AxisCAM-Unit", &["mm", "inch"])?;
        args.extend::<[&std::ffi::OsStr; 2]>(["--stl-unit".as_ref(), unit.as_ref()]);
    }
    let mut built = parse(&run(&args)?)?;
    // The job and profile carry the uploaded name, not the scratch file's.
    built["project"]["name"] = json!(axiscam::lathe::extract::stem(&name));
    built["profile"]["source"]["name"] = json!(name);
    Ok(built.to_string().into_bytes())
}

fn prepare_native_face(data: &[u8]) -> Result<Vec<u8>, Failure> {
    let mut request = parse(data)?;
    let map = request.as_object_mut().ok_or("Expected native face options")?;
    if let Some(inline) = map.remove("exchange_base64") {
        let text = inline.as_str().ok_or("CAD payload exceeds 32 MiB")?;
        let stored = axiscam::asset_store::store_encoded(text)?;
        if stored.get("sha256") != map.get("asset_sha256") {
            return Err("native CAD revision mismatch".into());
        }
    }
    Ok(run_json("prepare-native-face", &request)?)
}

fn post(request: &Request, reader: &mut BufReader<TcpStream>) -> Result<Vec<u8>, Failure> {
    let size = content_length(request);
    if request.path == "/stl" {
        let name = percent_decode(request.header("X-AxisCAM-Name").unwrap_or("model.stl"));
        return receive_stl(reader, size, &name, request.header("X-AxisCAM-Unit").unwrap_or("mm"));
    }
    let limit = match request.path.as_str() {
        "/factory-fleet" => 1024,
        "/commission-check" | "/factory-library" | "/factory-history" | "/factory-monitor" | "/factory-schedule" | "/factory-proof" => 4 * 1024 * 1024,
        "/exact-stock" | "/project-revision" | "/prepare-native-face" | "/recovery" => 2 * CAD_BYTES,
        "/compare-cad" | "/manufacturing-model" => 8 * ((CAD_BYTES + 2) / 3) + 1024 * 1024,
        _ => CAD_BYTES,
    };
    let data = read_body(reader, size, limit, "STEP file exceeds size limit or is empty")?;
    match request.path.as_str() {
        "/factory-fleet" => Ok(crate::fleet::control(&parse(&data)?)?.to_string().into_bytes()),
        "/commission-check" => Ok(crate::commission::commission(&parse(&data)?, false)?.to_string().into_bytes()),
        "/machine-library" | "/factory-library" | "/factory-history" | "/factory-monitor" | "/factory-schedule" | "/factory-proof" | "/project-revision" | "/recovery" => {
            let update = parse(&data)?;
            if !update.is_object() {
                return Err("Invalid local workbench request".into());
            }
            let value = if request.path == "/machine-library" {
                machine_library::update(&update)?
            } else if request.path == "/factory-library" {
                machine_library::update_factory(&update)?
            } else if request.path == "/factory-history" {
                machine_library::update_history(&update)?
            } else if request.path == "/factory-monitor" {
                machine_library::update_monitor(&update)?
            } else if request.path == "/factory-proof" {
                machine_library::update_proof(&update)?
            } else if request.path == "/factory-schedule" {
                machine_library::update_schedule(&update)?
            } else if request.path == "/recovery" {
                crate::recovery::request(&update)?
            } else {
                axiscam::project_store::revision(&update)?
            };
            Ok(value.to_string().into_bytes())
        }
        "/hypermill" => {
            let name = percent_decode(request.header("X-AxisCAM-Name").unwrap_or("drawing.dwg"));
            let folder = Scratch::new("dwg")?;
            let file = folder.0.join("drawing.dwg");
            std::fs::write(&file, data).map_err(|e| e.to_string())?;
            let mut result = parse(&run(&["import-hypermill".as_ref(), file.as_os_str()])?)?;
            result["source"] = json!(name);
            Ok(result.to_string().into_bytes())
        }
        "/exact-stock" => Ok(run_json("exact-stock", &parse(&data)?)?),
        "/compare-cad" => Ok(run_json("compare-cad", &parse(&data)?)?),
        "/manufacturing-model" => Ok(run_json("manufacturing-model", &parse(&data)?)?),
        "/prepare-native-face" => prepare_native_face(&data),
        "/lathe" => import_lathe(request, data),
        _ => import_cad(request, data),
    }
}

/// Streams progress lines, then the result or the error, as JSON lines.
fn native(stream: &mut TcpStream, request: &Request, reader: &mut BufReader<TcpStream>) -> std::io::Result<()> {
    let job = (|| -> Result<Value, Failure> {
        let data = read_body(reader, content_length(request), NATIVE_LIMIT, "native engine request exceeds size limit or is empty")
            .map_err(|f| match f {
                Failure::Invalid(m) if m.starts_with("incomplete") => Failure::Invalid("incomplete native engine request".into()),
                other => other,
            })?;
        let job = parse(&data)?;
        if !job.is_object() {
            return Err("Invalid native engine request".into());
        }
        Ok(job)
    })();
    let job = match job {
        Ok(job) => job,
        Err(failure) => return send_failure(stream, failure),
    };
    start_lines(stream)?;
    stream.flush()?;
    let sink = Arc::new(Mutex::new(stream.try_clone()?));
    let emit = |line: &str| {
        let mut out = sink.lock().unwrap();
        let _ = write_line(&mut out, &[line.as_bytes()]);
    };
    match run_native(&job, &emit) {
        Ok(value) => write_line(stream, &[b"{\"value\":", value.trim_ascii(), b"}"])?,
        Err(message) => write_line(stream, &[json!({"error": message}).to_string().as_bytes()])?,
    }
    finish_lines(stream)
}

fn run_native(job: &Value, emit: &dyn Fn(&str)) -> Result<Vec<u8>, String> {
    let command = job.get("command").and_then(Value::as_str).filter(|c| NATIVE_COMMANDS.contains(c));
    let command = command.ok_or("unsupported native engine command")?;
    let folder = Scratch::new("native")?;
    let source = folder.0.join("project.json");
    let project = &job["project"];
    std::fs::write(&source, serde_json::to_vec(&project).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    let result = folder.0.join("result.json");
    // Child isolation is unchanged. Pass one bounded opaque preview through
    // the private scratch directory, never through a browser-supplied path.
    static LAST_PREVIEW: Mutex<Vec<u8>> = Mutex::new(Vec::new());
    let cache = folder.0.join("preview.bin");
    let preview = matches!(command,"stock-history"|"replay-nc"|"replay-gcode") && project["reuse_preview"]==true;
    let mut process = shop_feed::child_command(engine()?);
    if preview {
        let bytes = std::mem::take(&mut *LAST_PREVIEW.lock().unwrap());
        if !bytes.is_empty() { let _ = std::fs::write(&cache,bytes); }
        process.env("OPEN_JCAM_PREVIEW_BUFFER",&cache);
    }
    let child = process
        .args([command.as_ref(), source.as_os_str(), "--progress".as_ref()])
        .stdin(Stdio::null())
        .stdout(std::fs::File::create(&result).map_err(|e| e.to_string())?)
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    finish_child(child, emit)?;
    if preview {
        if let Ok(bytes) = std::fs::read(&cache) {
            *LAST_PREVIEW.lock().unwrap() = bytes;
        }
    }
    std::fs::read(&result).map_err(|e| e.to_string())
}

fn handle(host: &Host, stream: TcpStream) -> std::io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(10)))?;
    stream.set_write_timeout(Some(Duration::from_secs(30)))?;
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut stream = stream;
    let Ok(request) = read_head(&mut reader) else {
        return Ok(());
    };
    let origin = format!("127.0.0.1:{}", host.port);
    let same_host = request.header("Host") == Some(origin.as_str());
    let keyed = request.header("X-AxisCAM-Key") == Some(host.token.as_str());
    match request.method.as_str() {
        "GET" => {
            if request.path == "/factory-fleet" && same_host && keyed {
                let (status, value) = match crate::fleet::status() {
                    Ok(v) => (200, v),
                    Err(e) => (500, json!({"error": e})),
                };
                return send(&mut stream, status, "application/json", value.to_string().as_bytes());
            }
            if matches!(request.path.as_str(), "/factory-feed/cnc" | "/factory-feed/mes" | "/factory-feed/erp" | "/factory-feed/station") && same_host && keyed {
                if content_length(&request) != 0 || request.header("Transfer-Encoding").is_some() {
                    return send_error(&mut stream, 403);
                }
                let (status, body) = match shop_feed::read(&request.path, &stream) {
                    Ok(text) => (200, json!({"text":text})),
                    Err((code, message)) => (code, json!({"error":message})),
                };
                return send(&mut stream, status, "application/json", body.to_string().as_bytes());
            }
            if matches!(request.path.as_str(), "/machine-library" | "/factory-library" | "/factory-history" | "/factory-monitor" | "/factory-schedule" | "/factory-proof") && same_host && keyed {
                let result = match request.path.as_str() {
                    "/factory-library" => machine_library::read_factory(),
                    "/factory-history" => machine_library::read_history(),
                    "/factory-monitor" => machine_library::read_monitor(),
                    "/factory-schedule" => machine_library::read_schedule(),
                    "/factory-proof" => machine_library::read_proof(),
                    _ => machine_library::read(),
                };
                return match result {
                    Ok(value) => send(&mut stream, 200, "application/json", value.to_string().as_bytes()),
                    Err(Refusal::Conflict(m) | Refusal::Invalid(m)) => {
                        send(&mut stream, 500, "application/json", json!({"error": m}).to_string().as_bytes())
                    }
                };
            }
            if request.path != "/" || !same_host {
                return send_error(&mut stream, 404);
            }
            let meta = format!("<meta name=\"axiscam-step\" content=\"{}\">", host.token);
            let page = match host.page.windows(7).position(|w| w == b"</head>") {
                Some(at) => [&host.page[..at], meta.as_bytes(), &host.page[at..]].concat(),
                None => host.page.clone(),
            };
            send(&mut stream, 200, "text/html; charset=utf-8", &page)
        }
        "POST" => {
            if (!POSTS.contains(&request.path.as_str()) && request.path != "/cancel")
                || !same_host
                || request.header("Origin") != Some(format!("http://{origin}").as_str())
                || !keyed
            {
                return send_error(&mut stream, 403);
            }
            let id = request.header("X-AxisCAM-Job").unwrap_or("");
            if request.path == "/cancel" {
                return send(&mut stream, 200, "application/json", json!({"cancelled": cancel(id)}).to_string().as_bytes());
            }
            stream.set_read_timeout(Some(Duration::from_secs(60)))?;
            let _permit = if request.path == "/native" || STREAMED.contains(&request.path.as_str()) {
                let Some(permit) = admit(&mut stream, id)? else { return Ok(()) };
                Some(permit)
            } else { None };
            if request.path == "/native" {
                return native(&mut stream, &request, &mut reader);
            }
            if request.header("X-AxisCAM-Progress") == Some("1") && STREAMED.contains(&request.path.as_str()) {
                return streamed(&stream, &request, &mut reader);
            }
            match post(&request, &mut reader) {
                Ok(body) => send(&mut stream, 200, "application/json", &body),
                Err(failure) => send_failure(&mut stream, failure),
            }
        }
        _ => send_error(&mut stream, 404),
    }
}

/// 192 bits from the operating system's randomness, as URL-safe base64.
fn token() -> String {
    use std::hash::{BuildHasher, Hasher};
    let mut bytes = Vec::with_capacity(24);
    for i in 0..3u64 {
        // Each RandomState is keyed from OS randomness; hashing distinct inputs under it is a
        // keyed PRF, so the output is unpredictable without the key.
        let mut h = std::collections::hash_map::RandomState::new().build_hasher();
        h.write_u64(i);
        h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
        bytes.extend_from_slice(&h.finish().to_le_bytes());
    }
    axiscam::asset_store::encode(&bytes).replace('+', "-").replace('/', "_").trim_end_matches('=').to_owned()
}

/// The shipped workbench page: next to the executable, in a parent folder (the repository when
/// run from rust/target/release), or in the current folder.
fn find_page() -> Option<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        roots.extend(exe.ancestors().skip(1).map(Path::to_path_buf));
    }
    if let Ok(cwd) = std::env::current_dir() {
        roots.push(cwd);
    }
    roots.into_iter().find_map(|root| {
        ["Open-JCAM-Workbench.html", "dist/Open-JCAM-Setup.html"].into_iter().map(|p| root.join(p)).find(|p| p.is_file())
    })
}

fn open_browser(url: &str) {
    let result = if cfg!(windows) {
        shop_feed::child_command("cmd").args(["/C", "start", "", url]).spawn()
    } else if cfg!(target_os = "macos") {
        shop_feed::child_command("open").arg(url).spawn()
    } else {
        shop_feed::child_command("xdg-open").arg(url).stdout(Stdio::null()).stderr(Stdio::null()).spawn()
    };
    if result.is_err() {
        eprintln!("Open {url} in a browser.");
    }
}

/// Reports which CAD kernel the engine uses for STEP, IGES and exact stock.
fn check() -> Result<String, String> {
    let out = run(&["occt-version".as_ref()]);
    match out {
        Ok(text) => {
            let v: Value = serde_json::from_slice(&text).map_err(|e| e.to_string())?;
            Ok(format!("Open CASCADE {} linked in: STEP, IGES and exact stock are available", v["occt"].as_str().unwrap_or("?")))
        }
        Err(e) => Err(format!("{e}\nSTEP/IGES and exact stock are unavailable in this build")),
    }
}

// A custom Windows ephemeral range can include ports browsers reject for HTTP.
// Honour an explicit CLI port. For automatic selection keep rejected listeners
// bound until another port is chosen, so the OS cannot hand it straight back.
fn browser_blocks_port(port: u16) -> bool {
    matches!(port, 1719 | 1720 | 1723 | 2049 | 3659 | 4045 | 5060 | 5061 | 6000 | 6566 | 6665..=6669 | 6697 | 10080)
}

fn workbench_listener(requested: u16) -> std::io::Result<TcpListener> {
    let mut skipped = Vec::new();
    loop {
        let listener = TcpListener::bind(("127.0.0.1", requested))?;
        if requested != 0 || !browser_blocks_port(listener.local_addr()?.port()) {
            return Ok(listener);
        }
        skipped.push(listener);
    }
}

#[test]
fn disconnect_probes_preserve_the_response_stream() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let mut client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (mut stream, _) = listener.accept().unwrap();
    let peer = stream.try_clone().unwrap();
    client.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    for i in 0..16 {
        assert!(!peer_closed(&peer).unwrap());
        stream.write_all(&[i]).unwrap();
        let mut byte = [0];
        client.read_exact(&mut byte).unwrap();
        assert_eq!(byte, [i]);
    }
    client.shutdown(std::net::Shutdown::Write).unwrap();
    let start = std::time::Instant::now();
    while !peer_closed(&peer).unwrap() {
        assert!(start.elapsed() < Duration::from_secs(5));
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn automatic_ports_avoid_browser_restrictions() {
    assert!(browser_blocks_port(5060));
    assert!(browser_blocks_port(5061));
    assert!(!browser_blocks_port(5062));
    let port = workbench_listener(0).unwrap().local_addr().unwrap().port();
    assert_ne!(port, 0);
    assert!(!browser_blocks_port(port));
}

pub fn main(args: &[String]) -> Result<(), String> {
    let (mut port, mut browser, mut page) = (0u16, true, None);
    let mut rest = args.iter();
    while let Some(flag) = rest.next() {
        match flag.as_str() {
            "--no-browser" => browser = false,
            "--check" => {
                println!("{}", check()?);
                return Ok(());
            }
            "--port" => port = rest.next().and_then(|v| v.parse().ok()).ok_or("--port requires a port number")?,
            "--page" => page = Some(PathBuf::from(rest.next().ok_or("--page requires an HTML file")?)),
            other => return Err(format!("unknown serve option {other}")),
        }
    }
    let page = page.or_else(find_page).ok_or("The workbench HTML is missing. Restore the project files or rebuild the UI.")?;
    let page = std::fs::read(&page).map_err(|e| format!("cannot read {}: {e}", page.display()))?;
    let listener = workbench_listener(port).map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let host = Arc::new(Host { page, token: token(), port });
    let url = format!("http://127.0.0.1:{port}/");
    println!("{url}");
    std::io::stdout().flush().ok();
    if browser {
        open_browser(&url);
    }
    for stream in listener.incoming() {
        let Ok(mut stream) = stream else { continue };
        if CONNECTIONS.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| (n < MAX_CONNECTIONS).then_some(n + 1)).is_err() {
            let _ = stream.set_write_timeout(Some(Duration::from_millis(100)));
            let _ = busy(&mut stream);
            continue;
        }
        let slot = ConnectionSlot;
        let host = host.clone();
        let _ = std::thread::Builder::new().spawn(move || {
            let _slot = slot;
            let _ = handle(&host, stream);
        });
    }
    Ok(())
}
