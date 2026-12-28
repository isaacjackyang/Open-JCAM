//! Robustness (SDD §12 G10). Mutated STL, large-mesh, DWG, NC and project inputs never panic the
//! engine; the command line either prints a whole result and exits 0 or prints nothing on stdout
//! and exits 2; mutated STEP and IGES files never crash the Open CASCADE reader; and the same input
//! gives the same output bytes with one worker thread and with several.
//!
//! Each fuzz test runs `OPEN_JCAM_FUZZ_ITERATIONS` mutations (default 150) from a fixed seed, or
//! from `OPEN_JCAM_FUZZ_SEED`; the scheduled fuzz workflow runs many more. A failing input is
//! written to the system temporary folder and its path is in the panic message.
use serde_json::{json, Value};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("..")
}

fn iterations(default: usize) -> usize {
    std::env::var("OPEN_JCAM_FUZZ_ITERATIONS").ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}

/// xorshift64*: a small deterministic generator, so a seed reproduces a run on every platform.
struct Rng(u64);
impl Rng {
    fn new(salt: u64) -> Rng {
        let seed = std::env::var("OPEN_JCAM_FUZZ_SEED").ok().and_then(|v| v.parse().ok()).unwrap_or(0x5eed_0f_a11);
        Rng((seed ^ salt.wrapping_mul(0x9e37_79b9_7f4a_7c15)) | 1)
    }
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }
    fn below(&mut self, n: usize) -> usize {
        if n == 0 { 0 } else { (self.next() % n as u64) as usize }
    }
}

/// Byte-level mutations: bit flips, overwritten, inserted, deleted and duplicated runs,
/// truncation, and boundary values written over 4-byte words.
fn mutate(rng: &mut Rng, data: &[u8]) -> Vec<u8> {
    let mut d = data.to_vec();
    for _ in 0..1 + rng.below(4) {
        let n = d.len();
        match rng.below(8) {
            0 if n > 0 => {
                let i = rng.below(n);
                d[i] ^= 1 << rng.below(8);
            }
            1 if n > 0 => {
                let i = rng.below(n);
                d[i] = rng.next() as u8;
            }
            2 => {
                let i = rng.below(n + 1);
                let extra: Vec<u8> = (0..1 + rng.below(16)).map(|_| rng.next() as u8).collect();
                d.splice(i..i, extra);
            }
            3 if n > 0 => {
                let i = rng.below(n);
                let j = (i + 1 + rng.below(64)).min(n);
                d.drain(i..j);
            }
            4 if n > 0 => {
                let i = rng.below(n);
                let j = (i + 1 + rng.below(64)).min(n);
                let run = d[i..j].to_vec();
                let k = rng.below(n + 1);
                d.splice(k..k, run);
            }
            5 => d.truncate(rng.below(n + 1)),
            6 if n >= 4 => {
                let i = rng.below(n - 3);
                let words: [[u8; 4]; 6] = [
                    0u32.to_le_bytes(),
                    u32::MAX.to_le_bytes(),
                    0x7fff_ffffu32.to_le_bytes(),
                    f32::NAN.to_le_bytes(),
                    f32::INFINITY.to_le_bytes(),
                    1e30f32.to_le_bytes(),
                ];
                d[i..i + 4].copy_from_slice(&words[rng.below(words.len())]);
            }
            _ if n > 0 => {
                // A digit or sign in text formats.
                let i = rng.below(n);
                d[i] = b"0123456789-+.eE "[rng.below(16)];
            }
            _ => {}
        }
    }
    d
}

/// Line and number mutations for text formats such as NC programs.
fn mutate_text(rng: &mut Rng, text: &str) -> String {
    let mut lines: Vec<String> = text.lines().map(str::to_owned).collect();
    for _ in 0..1 + rng.below(4) {
        let n = lines.len();
        if n == 0 {
            lines.push("G1 X1".into());
            continue;
        }
        let i = rng.below(n);
        match rng.below(7) {
            0 => {
                lines.remove(i);
            }
            1 => {
                let copy = lines[i].clone();
                lines.insert(rng.below(n + 1), copy);
            }
            2 => {
                let j = rng.below(n);
                lines.swap(i, j);
            }
            3 => {
                let values = ["1e308", "-1e308", "NaN", "inf", "-0", "99999999999999999999", "", ".", "--1", "0x10"];
                let words: Vec<String> = lines[i].split(' ').map(str::to_owned).collect();
                if !words.is_empty() {
                    let mut words = words;
                    let k = rng.below(words.len());
                    if let Some(letter) = words[k].chars().next() {
                        words[k] = format!("{letter}{}", values[rng.below(values.len())]);
                    }
                    lines[i] = words.join(" ");
                }
            }
            4 => {
                let codes = ["G2", "G3", "G33", "G93", "G43 H99", "M6", "T999 M6", "M66 P0 L3 Q5", "G54.1 P300", "(", ")", "%", "N", "A1e9 C-1e9"];
                lines.insert(rng.below(n + 1), codes[rng.below(codes.len())].into());
            }
            5 => {
                let cut = rng.below(lines[i].len() + 1);
                let mut s = lines[i].clone();
                while !s.is_char_boundary(cut.min(s.len())) {
                    s.pop();
                }
                s.truncate(cut.min(s.len()));
                lines[i] = s;
            }
            _ => lines.truncate(rng.below(n + 1)),
        }
    }
    lines.join("\n") + "\n"
}

/// A random value of any JSON type, including the boundary values a schema must refuse.
fn random_value(rng: &mut Rng, depth: usize) -> Value {
    match rng.below(if depth > 1 { 9 } else { 11 }) {
        0 => Value::Null,
        1 => json!(rng.below(2) == 0),
        2 => json!(-1),
        3 => json!(0),
        4 => json!(1e300),
        5 => json!(-1e-300),
        6 => json!(rng.below(1000) as f64 / 7.0),
        7 => json!(""),
        8 => json!("x".repeat(rng.below(40))),
        9 => Value::Array((0..rng.below(4)).map(|_| random_value(rng, depth + 1)).collect()),
        _ => json!({"x": random_value(rng, depth + 1)}),
    }
}

/// Every JSON pointer inside a document.
fn pointers(v: &Value, at: String, out: &mut Vec<String>) {
    out.push(at.clone());
    match v {
        Value::Object(m) => m.iter().for_each(|(k, x)| pointers(x, format!("{at}/{}", k.replace('~', "~0").replace('/', "~1")), out)),
        Value::Array(a) => a.iter().enumerate().for_each(|(i, x)| pointers(x, format!("{at}/{i}"), out)),
        _ => {}
    }
}

/// Structural mutations of a project: values replaced by other types or boundary values, members
/// removed, list items removed or duplicated.
fn mutate_json(rng: &mut Rng, doc: &Value) -> Value {
    let mut d = doc.clone();
    for _ in 0..1 + rng.below(3) {
        let mut all = Vec::new();
        pointers(&d, String::new(), &mut all);
        let at = all[rng.below(all.len())].clone();
        if at.is_empty() {
            continue;
        }
        let (head, last) = at.rsplit_once('/').unwrap();
        let replacement = random_value(rng, 0);
        let choice = rng.below(4);
        let Some(parent) = d.pointer_mut(head) else { continue };
        match (parent, choice) {
            (Value::Object(m), 0) => {
                m.remove(&last.replace("~1", "/").replace("~0", "~"));
            }
            (Value::Array(a), 0) => {
                let i: usize = last.parse().unwrap();
                a.remove(i);
            }
            (Value::Array(a), 1) => {
                let i: usize = last.parse().unwrap();
                let copy = a[i].clone();
                a.insert(i, copy);
            }
            (parent, _) => {
                if let Some(slot) = parent.pointer_mut(&format!("/{last}")) {
                    *slot = replacement;
                }
            }
        }
    }
    d
}

fn keep(name: &str, data: &[u8]) -> PathBuf {
    let path = std::env::temp_dir().join(format!("open-jcam-fuzz-{}-{name}", std::process::id()));
    std::fs::write(&path, data).unwrap();
    path
}

/// Runs `f`; a panic fails the test with the offending input saved for reproduction.
fn no_panic<T>(name: &str, input: &[u8], f: impl FnOnce() -> T) -> T {
    match catch_unwind(AssertUnwindSafe(f)) {
        Ok(v) => v,
        Err(e) => {
            let message = e.downcast_ref::<String>().cloned().or_else(|| e.downcast_ref::<&str>().map(|s| s.to_string())).unwrap_or_default();
            let path = keep(name, input);
            panic!("{name}: the engine panicked ({message}); input kept at {}", path.display());
        }
    }
}

fn binary_cube() -> Vec<u8> {
    let v = |x: f32, y: f32, z: f32| [x, y, z];
    let p = [v(0., 0., 0.), v(10., 0., 0.), v(10., 10., 0.), v(0., 10., 0.), v(0., 0., 10.), v(10., 0., 10.), v(10., 10., 10.), v(0., 10., 10.)];
    let faces = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]];
    let mut out = vec![0u8; 80];
    out.extend((faces.len() as u32).to_le_bytes());
    for f in faces {
        out.extend([0u8; 12]);
        for i in f {
            for c in p[i] {
                out.extend(c.to_le_bytes());
            }
        }
        out.extend([0u8; 2]);
    }
    out
}

#[test]
fn mutated_stl_never_panics() {
    let seeds = [std::fs::read(root().join("examples/crown.stl")).unwrap(), binary_cube()];
    let mut rng = Rng::new(1);
    let dir = std::env::temp_dir().join(format!("open-jcam-fuzz-stl-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let (mut ok, mut refused) = (0, 0);
    for i in 0..iterations(150) {
        let input = mutate(&mut rng, &seeds[i % seeds.len()]);
        match no_panic("stl", &input, || axiscam::stl::import_bytes(&input, "fuzz.stl", if i % 3 == 0 { "in" } else { "mm" })) {
            Ok(_) => ok += 1,
            Err(_) => refused += 1,
        }
        // The streaming large-mesh reader takes a file.
        if i % 4 == 0 {
            let path = dir.join("fuzz.stl");
            std::fs::write(&path, &input).unwrap();
            let _ = no_panic("bigmesh", &input, || axiscam::bigmesh::read(&path, "mm").map(|_| ()));
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
    assert!(ok > 0 && refused > 0, "mutations should both pass and fail: {ok} read, {refused} refused");
}

#[test]
fn mutated_dwg_never_panics() {
    let seed = std::fs::read(root().join("tests/browser/fixtures/jobs.dwg")).unwrap();
    let mut rng = Rng::new(2);
    for _ in 0..iterations(150) {
        let input = mutate(&mut rng, &seed);
        let _ = no_panic("dwg", &input, || axiscam::hypermill::import_bytes(&input, "fuzz.dwg"));
    }
}

fn load(path: &str) -> Value {
    serde_json::from_str(&std::fs::read_to_string(root().join(path)).unwrap()).unwrap()
}

#[test]
fn mutated_nc_never_panics() {
    let projects = [
        load("acceptance/inputs/methods/drill.job.json"),
        load("acceptance/inputs/project/magazine.part.json"),
        load("acceptance/inputs/project/side-slot.part.json"),
    ];
    let programs: Vec<String> =
        projects.iter().map(|p| axiscam::run("post", p).unwrap()["nc"].as_str().unwrap().to_owned()).collect();
    let mut rng = Rng::new(3);
    let mut refused = 0;
    for i in 0..iterations(150) {
        let k = i % projects.len();
        let nc = mutate_text(&mut rng, &programs[k]);
        let request = json!({"project": projects[k], "nc": nc});
        if no_panic("nc", nc.as_bytes(), || axiscam::run("verify", &request)).is_err() {
            refused += 1;
        }
    }
    assert!(refused > 0, "read-back should refuse some mutated programs");
}

#[test]
fn mutated_projects_never_panic() {
    let projects = [
        load("acceptance/inputs/methods/drill.job.json"),
        load("acceptance/inputs/project/magazine.part.json"),
        load("acceptance/inputs/project/side-slot.part.json"),
        load("acceptance/inputs/strategies/pocket-island.job.json"),
    ];
    let mut rng = Rng::new(4);
    for i in 0..iterations(150) {
        let doc = mutate_json(&mut rng, &projects[i % projects.len()]);
        let text = doc.to_string();
        let command = ["plan", "post", "simulate"][rng.below(3)];
        let _ = no_panic(&format!("project-{command}.json"), text.as_bytes(), || axiscam::run(command, &doc));
    }
}

fn engine(args: &[&str], env: &[(&str, &str)]) -> std::process::Output {
    let mut c = Command::new(env!("CARGO_BIN_EXE_open-jcam"));
    c.args(args).stdin(Stdio::null());
    for (k, v) in env {
        c.env(k, v);
    }
    c.output().unwrap()
}

/// A crash ends the process by a signal (or an abort code on Windows): neither 0 nor 2.
fn clean_exit(name: &str, input: &[u8], out: &std::process::Output) {
    let code = out.status.code();
    if code != Some(0) && code != Some(2) {
        let path = keep(name, input);
        panic!("{name}: the engine ended with {:?}; input kept at {}\n{}", out.status, path.display(), String::from_utf8_lossy(&out.stderr));
    }
    if code == Some(2) {
        assert!(out.stdout.is_empty(), "{name}: a refused command printed a partial result");
        assert!(!out.stderr.is_empty(), "{name}: a refused command gave no reason");
    } else {
        serde_json::from_slice::<Value>(&out.stdout).unwrap_or_else(|e| panic!("{name}: incomplete result ({e})"));
    }
}

#[test]
fn refused_commands_print_no_partial_result() {
    let dir = std::env::temp_dir().join(format!("open-jcam-fuzz-cli-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let data = dir.join("data");
    let projects = [load("acceptance/inputs/project/magazine.part.json"), load("acceptance/inputs/methods/drill.job.json")];
    let mut rng = Rng::new(5);
    for i in 0..iterations(150) / 5 {
        let doc = mutate_json(&mut rng, &projects[i % projects.len()]);
        let path = dir.join("p.json");
        // Some inputs are not even JSON any more.
        let text = if i % 4 == 3 { mutate(&mut rng, doc.to_string().as_bytes()) } else { doc.to_string().into_bytes() };
        std::fs::write(&path, &text).unwrap();
        for command in ["plan", "post", "post-traced"] {
            let out = engine(&[command, path.to_str().unwrap()], &[("OPEN_JCAM_DATA_DIR", data.to_str().unwrap())]);
            clean_exit(&format!("cli-{command}.json"), &text, &out);
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn mutated_step_and_iges_never_crash_the_reader() {
    if engine(&["occt-version"], &[]).status.code() != Some(0) {
        eprintln!("skipped: the engine was built without Open CASCADE");
        return;
    }
    let dir = std::env::temp_dir().join(format!("open-jcam-fuzz-cad-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let data = dir.join("data");
    let seeds = [
        ("step", "import-step", std::fs::read(root().join("acceptance/inputs/cad/cap.step")).unwrap()),
        ("igs", "import-iges", std::fs::read(root().join("acceptance/inputs/cad/cap.igs")).unwrap()),
    ];
    let mut rng = Rng::new(6);
    for i in 0..iterations(150) / 5 {
        let (ext, command, seed) = &seeds[i % seeds.len()];
        let input = if i % 2 == 0 { mutate(&mut rng, seed) } else { mutate_text(&mut rng, &String::from_utf8_lossy(seed)).into_bytes() };
        let path = dir.join(format!("fuzz.{ext}"));
        std::fs::write(&path, &input).unwrap();
        let out = engine(&[command, path.to_str().unwrap()], &[("OPEN_JCAM_DATA_DIR", data.to_str().unwrap())]);
        clean_exit(&format!("cad.{ext}"), &input, &out);
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// The cap as a 24 m part with one placement lost: Open CASCADE's mesher never finishes its
/// sphere and takes more memory all the time (found by the nightly fuzz run, seed 15).
fn endless_step() -> String {
    let text = std::fs::read_to_string(root().join("acceptance/inputs/cad/cap.step")).unwrap();
    let out = text.replace("#45 = AXIS2_PLACEMENT_3D", "#45 = AXIS2_PLACEQENT_3D").replace("SI_UNIT(.MILLI.,.METRE.)", "SI_UNIT($,.METRE.)");
    assert!(out.contains("PLACEQENT") && out.contains("SI_UNIT($,.METRE.)"));
    out
}

#[test]
fn an_endless_cad_import_is_given_up_and_never_outlives_its_parent() {
    if engine(&["occt-version"], &[]).status.code() != Some(0) {
        eprintln!("skipped: the engine was built without Open CASCADE");
        return;
    }
    let dir = std::env::temp_dir().join(format!("open-jcam-stall-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("endless.step");
    std::fs::write(&path, endless_step()).unwrap();
    let (file, data) = (path.to_str().unwrap(), dir.join("data"));
    let out = engine(&["import-step", file], &[("OPEN_JCAM_CAD_STALL_S", "2"), ("OPEN_JCAM_DATA_DIR", data.to_str().unwrap())]);
    assert_eq!(out.status.code(), Some(2));
    assert!(out.stdout.is_empty());
    let message = String::from_utf8_lossy(&out.stderr).into_owned();
    assert!(message.contains("made no progress on this file for 2 s"), "{message}");

    // The reader ends when the process that started it goes away, here by closing its input.
    let (component, facets) = (dir.join("component.step"), dir.join("facets.bin"));
    let mut reader = Command::new(env!("CARGO_BIN_EXE_open-jcam"))
        .args(["occt-read-worker", "import", file, "0", "0.05", "0", component.to_str().unwrap(), facets.to_str().unwrap()])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    std::thread::sleep(std::time::Duration::from_secs(2));
    let running = reader.try_wait().unwrap().is_none();
    drop(reader.stdin.take());
    let mut ended = None;
    for _ in 0..100 {
        ended = reader.try_wait().unwrap();
        if ended.is_some() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    if ended.is_none() {
        let _ = reader.kill();
        let _ = reader.wait();
    }
    let _ = std::fs::remove_dir_all(&dir);
    assert!(running, "the reader ended before its parent did");
    assert!(ended.is_some(), "the reader ran on without its parent");
}

#[test]
fn malformed_iges_sections_are_refused_before_the_reader() {
    if engine(&["occt-version"], &[]).status.code() != Some(0) {
        eprintln!("skipped: the engine was built without Open CASCADE");
        return;
    }
    // Open CASCADE's IGES reader writes past its directory when the sections disagree, so the
    // fixed form is checked first: a cut directory record, a lost Terminate record and a
    // parameter pointer beyond the Parameter section are each refused with the line.
    let seed = String::from_utf8(std::fs::read(root().join("acceptance/inputs/cad/cap.igs")).unwrap()).unwrap();
    let lines: Vec<&str> = seed.lines().collect();
    let cut = {
        let mut l: Vec<String> = lines.iter().map(|s| s.to_string()).collect();
        l[9].truncate(50);
        l.join("\n") + "\n"
    };
    let unterminated = lines[..lines.len() - 1].join("\n") + "\n";
    let pointer = {
        let mut l: Vec<String> = lines.iter().map(|s| s.to_string()).collect();
        let d = l.iter().position(|s| s.as_bytes()[72] == b'D').unwrap();
        l[d].replace_range(8..16, "     999");
        l.join("\n") + "\n"
    };
    let dir = std::env::temp_dir().join(format!("open-jcam-iges-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    for (text, expected) in [
        (cut, "malformed IGES at line 10: every record must have 80 columns"),
        (unterminated, "malformed IGES at line 52: the file needs a Start section and one Terminate record at its end"),
        (pointer, "malformed IGES at line 6: a directory entry's parameter data must lie inside the Parameter section"),
    ] {
        let path = dir.join("bad.igs");
        std::fs::write(&path, &text).unwrap();
        let out = engine(&["import-iges", path.to_str().unwrap()], &[("OPEN_JCAM_DATA_DIR", dir.join("data").to_str().unwrap())]);
        assert_eq!(out.status.code(), Some(2), "{expected}");
        assert!(out.stdout.is_empty());
        assert_eq!(String::from_utf8_lossy(&out.stderr).trim(), expected);
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn same_input_gives_the_same_bytes() {
    let dir = std::env::temp_dir().join(format!("open-jcam-repro-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    // The ball Z-map replay of toolpath-report runs on the worker threads.
    let report = dir.join("report.json");
    std::fs::write(&report, json!({"project": load("acceptance/inputs/strategies/frustum.job.json"), "stock_mm": 0.5}).to_string()).unwrap();
    let cases: Vec<(&str, PathBuf)> = vec![
        ("post", root().join("acceptance/inputs/methods/drill.job.json")),
        ("post", root().join("acceptance/inputs/project/magazine.part.json")),
        ("replay-nc", root().join("acceptance/inputs/project/side-slot.part.json")),
        ("plan", root().join("acceptance/inputs/strategies/frustum.job.json")),
        ("toolpath-report", report),
        ("plan", root().join("acceptance/inputs/strategies/height-grid-boss.job.json")),
    ];
    for (command, path) in cases {
        let path = path.to_str().unwrap();
        let first = engine(&[command, path], &[("OPEN_JCAM_THREADS", "1")]);
        assert_eq!(first.status.code(), Some(0), "{command} {path}: {}", String::from_utf8_lossy(&first.stderr));
        for threads in ["1", "3", "8"] {
            let again = engine(&[command, path], &[("OPEN_JCAM_THREADS", threads)]);
            assert!(again.stdout == first.stdout, "{command} {path}: output differs with {threads} threads");
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}
