//! Open CASCADE, linked into the native engine with the `occt` feature (see build.rs and
//! occt/bridge.cpp). STEP and IGES files are read and tessellated here without a FreeCAD
//! runtime; the bridge returns JSON documents, so the boundary stays a few C calls.
use serde_json::{json, Value};
use std::ffi::{c_char, CStr, CString};
use std::path::Path;

pub mod manufacturing;

extern "C" {
    fn ojc_occt_version() -> *mut c_char;
    fn ojc_import(
        path: *const c_char,
        iges: i32,
        deflection: f64,
        solid: i32,
        solid_out: *const c_char,
        facets_out: *const c_char,
    ) -> *mut c_char;
    fn ojc_free(p: *mut c_char);
    fn ojc_set_progress(sink: Option<extern "C" fn(*const c_char, f64, f64)>);
}

/// The internal command under which the engine reads a STEP or IGES file in a child process.
pub const READ_WORKER: &str = "occt-read-worker";
/// Marks a progress line on the reader child's standard error.
const PROGRESS: &str = "\u{1}progress\t";
/// How long a STEP or IGES import may go without any progress before it is given up. Damaged
/// geometry can keep Open CASCADE's mesher on one face forever, taking more memory all the time.
/// `OPEN_JCAM_CAD_STALL_S` sets another limit in seconds.
const STALL_S: u64 = 300;
/// Seconds since the reader child started, at its latest progress report.
static LAST_PROGRESS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Ends the reader child at once, whatever its main thread is doing in Open CASCADE.
fn quit(code: i32) -> ! {
    extern "C" {
        fn _exit(code: i32) -> !;
    }
    unsafe { _exit(code) }
}

/// The parent holds the other end of the child's standard input and never writes to it: its end
/// means the parent was cancelled or killed, so the child must not run on alone.
fn quit_with_parent() {
    std::thread::spawn(|| {
        use std::io::Read;
        let mut byte = [0u8; 1];
        loop {
            match std::io::stdin().read(&mut byte) {
                Ok(1..) => {}
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                _ => quit(2),
            }
        }
    });
}

/// Refuses an import that reports no progress for the stall limit.
fn quit_when_stalled() {
    use std::sync::atomic::Ordering;
    let limit = std::env::var("OPEN_JCAM_CAD_STALL_S").ok().and_then(|v| v.parse().ok()).filter(|&s| s > 0).unwrap_or(STALL_S);
    let start = STARTED.get_or_init(std::time::Instant::now);
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_millis(250));
        if start.elapsed().as_secs().saturating_sub(LAST_PROGRESS.load(Ordering::Relaxed)) >= limit {
            eprintln!("Open CASCADE made no progress on this file for {limit} s; check its length unit and geometry, or use a larger chord tolerance");
            quit(2);
        }
    });
}
static STARTED: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();

/// In the reader child: writes the bridge's import progress to standard error for the parent.
extern "C" fn worker_progress(stage: *const c_char, done: f64, total: f64) {
    if stage.is_null() {
        return;
    }
    if let Some(start) = STARTED.get() {
        LAST_PROGRESS.store(start.elapsed().as_secs(), std::sync::atomic::Ordering::Relaxed);
    }
    let stage = unsafe { CStr::from_ptr(stage) }.to_string_lossy();
    eprintln!("{PROGRESS}{stage}\t{done}\t{total}");
}

/// The reader child (`open-jcam occt-read-worker ...`): `import <source> <iges> <deflection>
/// <solid> <component> <facets>` prints the bridge's import JSON; `read <path> <iges>` reads the
/// shape. Returns the exit code: 0, or 2 with the message on standard error.
pub fn worker(args: &[String]) -> i32 {
    let arg = |i: usize| args.get(i).map(String::as_str).unwrap_or("");
    quit_with_parent();
    match arg(0) {
        "manufacture" => match manufacturing::worker(Path::new(arg(1))) {
            Ok(result) => {
                print!("{result}");
                0
            }
            Err(message) => {
                eprintln!("{message}");
                2
            }
        },
        "import" => {
            let (Ok(source), Ok(component), Ok(facets)) = (c_path(Path::new(arg(1))), c_path(Path::new(arg(5))), c_path(Path::new(arg(6))))
            else {
                eprintln!("invalid Open CASCADE reader paths");
                return 2;
            };
            let (deflection, solid) = (arg(3).parse().unwrap_or(f64::NAN), arg(4).parse().unwrap_or(0));
            unsafe { ojc_set_progress(Some(worker_progress)) };
            quit_when_stalled();
            let raw = unsafe { ojc_import(source.as_ptr(), (arg(2) == "1") as i32, deflection, solid, component.as_ptr(), facets.as_ptr()) };
            if raw.is_null() {
                eprintln!("Open CASCADE bridge returned nothing");
                return 2;
            }
            print!("{}", unsafe { CStr::from_ptr(raw) }.to_string_lossy());
            unsafe { ojc_free(raw) };
            0
        }
        "read" => match crate::brep::Shape::read_unchecked(Path::new(arg(1)), arg(2) == "1") {
            Ok(_) => 0,
            Err(e) => {
                eprintln!("{e}");
                2
            }
        },
        _ => {
            eprintln!("unknown Open CASCADE reader request");
            2
        }
    }
}

/// Runs an Open CASCADE read in a child process of this executable. Its STEP and IGES readers
/// can fault on malformed data (a null entity reference, a write past a sized table); then only
/// the child ends and the file is refused. Progress reports are forwarded as they arrive. The
/// child ends with this process, so stopping an import also stops its reader.
pub fn isolated(args: &[&str], kind: &str) -> Result<String, String> {
    use std::io::{BufRead, BufReader, Read};
    use std::process::{Command, Stdio};
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut child = Command::new(exe)
        .arg(READ_WORKER)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("cannot start the Open CASCADE reader: {e}"))?;
    // Kept open until the child has ended; see quit_with_parent.
    let alive = child.stdin.take();
    let mut stdout = child.stdout.take().ok_or("no reader output")?;
    let out = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stdout.read_to_end(&mut bytes);
        String::from_utf8_lossy(&bytes).into_owned()
    });
    let mut message = Vec::new();
    for line in BufReader::new(child.stderr.take().ok_or("no reader messages")?).lines().map_while(Result::ok) {
        match line.strip_prefix(PROGRESS) {
            Some(rest) => {
                let f: Vec<&str> = rest.split('\t').collect();
                if let [stage, done, total] = f[..] {
                    if let (Ok(done), Ok(total)) = (done.parse(), total.parse()) {
                        axiscam::methods::report_progress(stage, done, total);
                    }
                }
            }
            None => message.push(line),
        }
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    drop(alive);
    let text = out.join().unwrap_or_default();
    match status.code() {
        Some(0) => Ok(text),
        Some(2) if !message.is_empty() => Err(message.join("\n").trim().to_owned()),
        _ => Err(format!("Open CASCADE stopped while reading this {kind} file; the file is malformed or not supported")),
    }
}

/// The largest STEP or IGES file a project carries.
pub const MAX_BYTES: usize = 32 * 1024 * 1024;
/// The finest CAD chord tolerance: the 0.001 mm NC resolution.
pub const MIN_DEFLECTION_MM: f64 = 0.001;

/// The bridge's JSON document, or its error.
fn parse_bridge(text: &str) -> Result<Value, String> {
    let mut value: Value = serde_json::from_str(text).map_err(|e| format!("Open CASCADE bridge: {e}"))?;
    match value.get_mut("error").map(Value::take) {
        Some(Value::String(message)) => Err(message),
        Some(_) => Err("Open CASCADE failed".into()),
        None => Ok(value),
    }
}

fn c_path(path: &Path) -> Result<CString, String> {
    CString::new(path.to_str().ok_or("temporary folder path is not UTF-8")?).map_err(|e| e.to_string())
}

/// The Open CASCADE version the engine was built with.
pub fn version() -> String {
    let p = unsafe { ojc_occt_version() };
    let v = unsafe { CStr::from_ptr(p) }.to_string_lossy().into_owned();
    unsafe { ojc_free(p) };
    v
}

/// Whether the data is an IGES file (by name) holding a start section, or a STEP Part 21 file,
/// within the size limit. Mirrors axiscam.step_import.exchange_suffix.
pub fn is_iges(data: &[u8], name: &str) -> Result<bool, String> {
    let lower = name.to_ascii_lowercase();
    let iges = lower.ends_with(".igs") || lower.ends_with(".iges");
    let valid = if iges {
        let head = &data[..data.len().min(256)];
        let first = head.split(|&b| b == b'\n' || b == b'\r').next().unwrap_or(&[]);
        first.len() >= 80 && first[72] == b'S'
    } else {
        let start = data.iter().position(|b| !b.is_ascii_whitespace()).unwrap_or(data.len());
        data[start..].starts_with(b"ISO-10303-21;")
    };
    if data.is_empty() || data.len() > MAX_BYTES || !valid {
        return Err("expected an IGES or STEP Part 21 file within 32 MiB".into());
    }
    // Both supported exchange formats are text. A valid header alone does
    // not make a binary-damaged record safe to pass to the native reader.
    if data.iter().any(|&c| c.is_ascii_control() && !matches!(c, b'\t' | b'\r' | b'\n' | 0x0c)) {
        return Err("invalid control character in STEP or IGES data".into());
    }
    if iges {
        check_iges(data)?;
    }
    Ok(iges)
}

#[test]
fn reject_non_text_exchange_before_calling_the_reader() {
    assert!(is_iges(b"ISO-10303-21;\r\nHEADER;\t", "model.step").is_ok());
    assert!(is_iges(b"ISO-10303-21;\r\nHEADER;\x13", "model.step").is_err());
    let mut iges = [b' '; 80];
    iges[72] = b'S';
    iges[78] = 0;
    assert!(is_iges(&iges, "model.igs").is_err());
}

/// The fixed ASCII form of an IGES file, checked before Open CASCADE reads it: its reader sizes
/// the directory from the file and writes past it when the sections disagree (a truncated
/// directory entry corrupts the heap). Each record has 80 columns with the section letter in
/// column 73 and its sequence number in 74 to 80; sections run Start, Global, Directory,
/// Parameter, Terminate; the terminate record counts them; directory entries come in pairs whose
/// parameter data lies inside the parameter section.
pub fn check_iges(data: &[u8]) -> Result<(), String> {
    let bad = |line: usize, what: &str| Err(format!("malformed IGES at line {line}: {what}"));
    let mut lines: Vec<&[u8]> = data.split(|&b| b == b'\n').map(|l| l.strip_suffix(b"\r").unwrap_or(l)).collect();
    while lines.last().is_some_and(|l| l.iter().all(u8::is_ascii_whitespace)) {
        lines.pop();
    }
    const ORDER: &[u8] = b"SGDPT";
    let mut counts = [0usize; 5];
    let mut section = 0;
    for (i, l) in lines.iter().enumerate() {
        let n = i + 1;
        if l.len() < 80 || !l[80..].iter().all(|&b| b == b' ' || b == b'\t') {
            return bad(n, "every record must have 80 columns");
        }
        let Some(k) = ORDER.iter().position(|&s| s == l[72]) else {
            return bad(n, "column 73 must hold the section letter S, G, D, P or T");
        };
        if k < section {
            return bad(n, "sections must run Start, Global, Directory, Parameter, Terminate");
        }
        section = k;
        counts[k] += 1;
        if field(&l[73..80]) != Some(counts[k] as i64) {
            return bad(n, "sequence numbers must count each section from 1");
        }
    }
    if counts[0] == 0 || counts[4] != 1 {
        return bad(lines.len(), "the file needs a Start section and one Terminate record at its end");
    }
    let terminate = lines[lines.len() - 1];
    for (k, &letter) in ORDER[..4].iter().enumerate() {
        let entry = &terminate[8 * k..8 * k + 8];
        if entry[0] != letter || field(&entry[1..]) != Some(counts[k] as i64) {
            return bad(lines.len(), "the Terminate record must count the Start, Global, Directory and Parameter lines");
        }
    }
    let (directory, parameters) = (counts[0] + counts[1], counts[0] + counts[1] + counts[2]);
    if counts[2] % 2 != 0 {
        return bad(parameters, "directory entries take two lines each");
    }
    for d in (directory..parameters).step_by(2) {
        let (a, b) = (lines[d], lines[d + 1]);
        let kind = field(&a[..8]);
        if kind.is_none_or(|k| k < 0) || field(&b[..8]) != kind {
            return bad(d + 1, "a directory entry must name its entity type on both lines");
        }
        let start = field(&a[8..16]).unwrap_or(0);
        let length = field(&b[24..32]).unwrap_or(0);
        if start < 1 || length < 1 || start + length - 1 > counts[3] as i64 {
            return bad(d + 1, "a directory entry's parameter data must lie inside the Parameter section");
        }
    }
    for p in parameters..parameters + counts[3] {
        let back = field(&lines[p][64..72]).unwrap_or(0);
        if back < 1 || back % 2 == 0 || back > counts[2] as i64 {
            return bad(p + 1, "a parameter record must point back to a directory entry");
        }
    }
    Ok(())
}

/// An IGES integer field: blank (None) or a right-justified integer.
fn field(text: &[u8]) -> Option<i64> {
    std::str::from_utf8(text).ok()?.trim().parse().ok()
}

/// Removes a temporary folder however the import ends.
struct Scratch(std::path::PathBuf);
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Import STEP or IGES bytes as an Open-JCAM CAD topology. Every tessellation goes to the
/// native mesh cache; within the inline limits the faces also keep their exact triangles.
pub fn import(data: &[u8], name: &str, deflection: f64, solid: u32, include_original: bool) -> Result<Value, String> {
    read_model(data, name, deflection, solid, include_original, false)
}

/// Viewport refinement does not create a second machining mesh on disk.
pub fn import_display(data: &[u8], name: &str, deflection: f64) -> Result<Value, String> {
    read_model(data, name, deflection, 0, false, true)
}

fn read_model(data: &[u8], name: &str, deflection: f64, solid: u32, include_original: bool, display: bool) -> Result<Value, String> {
    if !(deflection.is_finite() && (MIN_DEFLECTION_MM..=1000.0).contains(&deflection)) {
        return Err("CAD chord tolerance must be between 0.001 and 1000 mm".into());
    }
    if name.is_empty() || name.len() > 255 {
        return Err("invalid STEP display name".into());
    }
    let iges = is_iges(data, name)?;
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let folder = Scratch(std::env::temp_dir().join(format!("open-jcam-occt-{}-{stamp}", std::process::id())));
    std::fs::create_dir_all(&folder.0).map_err(|e| e.to_string())?;
    let source = folder.0.join(if iges { "model.igs" } else { "model.step" });
    std::fs::write(&source, data).map_err(|e| e.to_string())?;
    let component = folder.0.join("component.step");
    let facets = folder.0.join("facets.bin");
    // The Open CASCADE read and tessellation, in the reader child, take the first 60 % of the
    // import, the mesh cache and preview the rest.
    let text = |p: &Path| p.to_str().map(str::to_owned).ok_or("temporary folder path is not UTF-8");
    let (source_s, component_s, facets_s) = (text(&source)?, text(&component)?, text(&facets)?);
    let (deflection_s, solid_s) = (deflection.to_string(), solid.to_string());
    let request = ["import", &source_s, if iges { "1" } else { "0" }, &deflection_s, &solid_s, &component_s, &facets_s];
    let output = axiscam::methods::progress_span(0.0, 0.6, || isolated(&request, if iges { "IGES" } else { "STEP" }))?;
    let mut report = parse_bridge(&output)?;
    let (bytes, kind, source_name) = if solid > 0 {
        let bytes = std::fs::read(&component).map_err(|e| e.to_string())?;
        if bytes.len() > MAX_BYTES {
            return Err("exported solid exceeds the exchange size limit".into());
        }
        let stem = Path::new(name).file_stem().and_then(|s| s.to_str()).unwrap_or("model");
        (bytes, "step_topology", format!("{stem}-Solid{solid}.step"))
    } else {
        (data.to_vec(), if iges { "iges_topology" } else { "step_topology" }, name.to_owned())
    };
    report["kind"] = json!(kind);
    report["source"] = json!(source_name);
    report["sha256"] = json!(axiscam::stl::sha256_hex(&bytes));
    report["deflection_mm"] = json!(deflection);
    if solid > 0 || include_original {
        report["exchange_base64"] = json!(axiscam::asset_store::encode(&bytes));
    }
    axiscam::methods::progress_span(0.6, 1.0, || {
        if display {
            axiscam::bigmesh::display_cad_mesh(report, &facets)
        } else {
            axiscam::bigmesh::attach_cad_mesh(report, &facets, &axiscam::bigmesh::Options::default())
        }
    })
}
