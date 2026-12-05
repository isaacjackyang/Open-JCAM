//! Runs the language-neutral acceptance files in `acceptance/` against the native executable.
//! The format is described in `acceptance/README.md`.

use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf()
}

fn engine() -> &'static str {
    env!("CARGO_BIN_EXE_open-jcam")
}

fn linked_occt() -> bool {
    Command::new(engine()).arg("occt-version").output().map(|o| o.status.success()).unwrap_or(false)
}

fn files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut entries: Vec<_> = entries.flatten().map(|e| e.path()).collect();
    entries.sort();
    for path in entries {
        if path.is_dir() {
            if path.file_name().is_some_and(|n| n != "golden" && n != "inputs" && n != "migrations") {
                files(&path, out);
            }
        } else if path.extension().is_some_and(|e| e == "json") {
            out.push(path);
        }
    }
}

struct Scratch(PathBuf);
impl Scratch {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = std::env::temp_dir()
            .join(format!("open-jcam-acceptance-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        std::fs::create_dir_all(&path).unwrap();
        Scratch(path)
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

type R<T> = Result<T, String>;

fn read_file(path: &str) -> R<Vec<u8>> {
    std::fs::read(root().join(path)).map_err(|e| format!("{path}: {e}"))
}

fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let n = (chunk[0] as u32) << 16 | (*chunk.get(1).unwrap_or(&0) as u32) << 8 | *chunk.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(T[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// Context of one case: its scratch folder and data directory.
struct Case<'a> {
    scratch: &'a Path,
    env: Vec<(String, String)>,
}

/// Replaces `$file`, `$text`, `$base64`, `$run`, `$replace` and `$path` objects.
fn resolve(value: &Value, case: &Case) -> R<Value> {
    match value {
        Value::Object(map) if map.len() >= 1 && map.keys().next().is_some_and(|k| k.starts_with('$')) => {
            let (key, arg) = map.iter().next().unwrap();
            match key.as_str() {
                "$file" => {
                    let text = read_file(arg.as_str().ok_or("$file takes a path")?)?;
                    let parsed: Value = serde_json::from_slice(&text).map_err(|e| e.to_string())?;
                    let mut parsed = resolve(&parsed, case)?;
                    if let Some(patch) = map.get("patch") {
                        apply_patch(&mut parsed, patch, case)?;
                    }
                    Ok(parsed)
                }
                "$text" => Ok(Value::String(
                    String::from_utf8(read_file(arg.as_str().ok_or("$text takes a path")?)?).map_err(|e| e.to_string())?,
                )),
                "$base64" => Ok(Value::String(base64(&read_file(arg.as_str().ok_or("$base64 takes a path")?)?))),
                "$path" => Ok(Value::String(root().join(arg.as_str().ok_or("$path takes a path")?).display().to_string())),
                "$run" => {
                    let out = run(arg, case)?.map_err(|e| format!("$run failed: {e}"))?;
                    let pointer = arg.get("pointer").and_then(Value::as_str).unwrap_or("");
                    out.pointer(pointer).cloned().ok_or_else(|| format!("$run result has no {pointer}"))
                }
                "$replace" => {
                    let parts = arg.as_array().filter(|a| a.len() >= 3).ok_or("$replace takes [text, from, to, count?]")?;
                    let text = resolve(&parts[0], case)?;
                    let text = text.as_str().ok_or("$replace needs text")?;
                    let (from, to) = (parts[1].as_str().ok_or("from")?, parts[2].as_str().ok_or("to")?);
                    if !text.contains(from) {
                        return Err(format!("$replace: {from:?} not found"));
                    }
                    Ok(Value::String(match parts.get(3).and_then(Value::as_u64) {
                        Some(n) => text.replacen(from, to, n as usize),
                        None => text.replace(from, to),
                    }))
                }
                _ => {
                    let mut out = Map::new();
                    for (k, v) in map {
                        out.insert(k.clone(), resolve(v, case)?);
                    }
                    Ok(Value::Object(out))
                }
            }
        }
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                out.insert(k.clone(), resolve(v, case)?);
            }
            Ok(Value::Object(out))
        }
        Value::Array(items) => items.iter().map(|v| resolve(v, case)).collect::<R<Vec<_>>>().map(Value::Array),
        other => Ok(other.clone()),
    }
}

fn parent<'v>(doc: &'v mut Value, pointer: &str) -> R<(&'v mut Value, String)> {
    let (head, last) = pointer.rsplit_once('/').ok_or_else(|| format!("bad pointer {pointer}"))?;
    let target = if head.is_empty() { doc } else { doc.pointer_mut(head).ok_or_else(|| format!("no {head}"))? };
    Ok((target, last.replace("~1", "/").replace("~0", "~")))
}

fn merge(target: &mut Value, value: &Value) {
    match (target, value) {
        (Value::Object(t), Value::Object(v)) => {
            for (k, x) in v {
                match t.get_mut(k) {
                    Some(slot) if slot.is_object() && x.is_object() => merge(slot, x),
                    _ => {
                        t.insert(k.clone(), x.clone());
                    }
                }
            }
        }
        (t, v) => *t = v.clone(),
    }
}

/// `set`, `merge`, `remove`, `append` and `extend` operations at JSON pointers.
fn apply_patch(doc: &mut Value, patch: &Value, case: &Case) -> R<()> {
    for op in patch.as_array().ok_or("patch must be a list")? {
        let path = op.get("path").and_then(Value::as_str).unwrap_or("");
        let value = op.get("value").map(|v| resolve(v, case)).transpose()?.unwrap_or(Value::Null);
        match op.get("op").and_then(Value::as_str).unwrap_or("set") {
            "set" if path.is_empty() => *doc = value,
            "set" => {
                let (target, key) = parent(doc, path)?;
                match target {
                    Value::Object(m) => {
                        m.insert(key, value);
                    }
                    Value::Array(a) => {
                        let i: usize = key.parse().map_err(|_| format!("bad index {key}"))?;
                        *a.get_mut(i).ok_or_else(|| format!("no index {i}"))? = value;
                    }
                    _ => return Err(format!("cannot set {path}")),
                }
            }
            "merge" => merge(doc.pointer_mut(path).ok_or_else(|| format!("no {path}"))?, &value),
            "remove" => {
                let (target, key) = parent(doc, path)?;
                match target {
                    Value::Object(m) => {
                        m.remove(&key).ok_or_else(|| format!("no {path}"))?;
                    }
                    Value::Array(a) => {
                        a.remove(key.parse().map_err(|_| format!("bad index {key}"))?);
                    }
                    _ => return Err(format!("cannot remove {path}")),
                }
            }
            "append" => doc.pointer_mut(path).and_then(Value::as_array_mut).ok_or_else(|| format!("no list {path}"))?.push(value),
            "extend" => {
                let list = doc.pointer_mut(path).and_then(Value::as_array_mut).ok_or_else(|| format!("no list {path}"))?;
                list.extend(value.as_array().ok_or("extend takes a list")?.iter().cloned());
            }
            other => return Err(format!("unknown patch op {other}")),
        }
    }
    Ok(())
}

/// Runs a command; Ok(Err(stderr)) when the engine refused it.
fn run(spec: &Value, case: &Case) -> R<Result<Value, String>> {
    let mut input = spec.get("input").map(|v| resolve(v, case)).transpose()?;
    if let (Some(doc), Some(patch)) = (input.as_mut(), spec.get("patch")) {
        apply_patch(doc, patch, case)?;
    }
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let file = case.scratch.join(format!("input-{}.json", NEXT.fetch_add(1, Ordering::Relaxed)));
    if let Some(doc) = &input {
        std::fs::write(&file, serde_json::to_vec(doc).unwrap()).map_err(|e| e.to_string())?;
    }
    let args: Vec<String> = match spec.get("args") {
        Some(Value::Array(a)) => a
            .iter()
            .map(|v| {
                let v = resolve(v, case)?;
                let text = v.as_str().map(str::to_owned).unwrap_or_else(|| v.to_string());
                Ok(match text.as_str() {
                    "$input" => file.display().to_string(),
                    t if t.starts_with("$root/") => root().join(&t[6..]).display().to_string(),
                    t if t.starts_with("$scratch/") => case.scratch.join(&t[9..]).display().to_string(),
                    _ => text,
                })
            })
            .collect::<R<_>>()?,
        _ => {
            let command = spec.get("command").and_then(Value::as_str).ok_or("case needs command or args")?;
            if input.is_some() { vec![command.into(), file.display().to_string()] } else { vec![command.into()] }
        }
    };
    let mut command = Command::new(engine());
    command.args(&args).current_dir(root());
    for (k, v) in &case.env {
        command.env(k, v);
    }
    for (k, v) in spec.get("env").and_then(Value::as_object).into_iter().flatten() {
        let v = resolve(v, case)?;
        command.env(k, v.as_str().map(str::to_owned).unwrap_or_else(|| v.to_string()));
    }
    let out = command.output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
        return Ok(Err(if stderr.trim().is_empty() { format!("exited with {} and no message", out.status) } else { stderr }));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let value = serde_json::from_str(text.trim()).unwrap_or(Value::String(text.into_owned()));
    Ok(Ok(value))
}

/// Every value a pointer with `*` segments selects.
fn select<'v>(doc: &'v Value, pointer: &str) -> Vec<(String, &'v Value)> {
    let mut found = vec![(String::new(), doc)];
    for segment in pointer.split('/').skip(1) {
        let segment = segment.replace("~1", "/").replace("~0", "~");
        let mut next = Vec::new();
        for (at, value) in found {
            match (segment.as_str(), value) {
                ("*", Value::Array(a)) => next.extend(a.iter().enumerate().map(|(i, v)| (format!("{at}/{i}"), v))),
                ("*", Value::Object(m)) => next.extend(m.iter().map(|(k, v)| (format!("{at}/{k}"), v))),
                (s, Value::Array(a)) => {
                    let i = if let Some(back) = s.strip_prefix('-') {
                        back.parse::<usize>().ok().and_then(|b| a.len().checked_sub(b))
                    } else {
                        s.parse::<usize>().ok()
                    };
                    if let Some(v) = i.and_then(|i| a.get(i)) {
                        next.push((format!("{at}/{s}"), v));
                    }
                }
                (s, Value::Object(m)) => {
                    if let Some(v) = m.get(s) {
                        next.push((format!("{at}/{s}"), v));
                    }
                }
                _ => {}
            }
        }
        found = next;
    }
    found
}

fn near(a: &Value, b: &Value, tol: f64, rel: f64, at: &str) -> R<()> {
    match (a, b) {
        (Value::Object(x), Value::Object(y)) => {
            let (kx, ky): (Vec<_>, Vec<_>) = (x.keys().collect(), y.keys().collect());
            if kx != ky {
                return Err(format!("{at}: keys {kx:?} != {ky:?}"));
            }
            x.iter().try_for_each(|(k, v)| near(v, &y[k], tol, rel, &format!("{at}/{k}")))
        }
        (Value::Array(x), Value::Array(y)) => {
            if x.len() != y.len() {
                return Err(format!("{at}: length {} != {}", x.len(), y.len()));
            }
            x.iter().zip(y).enumerate().try_for_each(|(i, (v, w))| near(v, w, tol, rel, &format!("{at}/{i}")))
        }
        (Value::Number(x), Value::Number(y)) => {
            let (x, y) = (x.as_f64().unwrap(), y.as_f64().unwrap());
            if (x - y).abs() <= tol.max(rel * y.abs()) {
                Ok(())
            } else {
                Err(format!("{at}: {x} != {y} (tol {tol}, rel {rel})"))
            }
        }
        _ if a == b => Ok(()),
        (Value::String(x), Value::String(y)) => near_text(x, y, tol, rel).map_err(|e| format!("{at}: {e}")),
        _ => Err(format!("{at}: {} != {}", short(a), short(b))),
    }
}

/// Text such as NC compares word for word; its numbers may differ by `tol`, `rel` or one unit in
/// their last printed digit, the rounding a last-bit difference of the platform's maths library
/// can flip.
fn near_text(a: &str, b: &str, tol: f64, rel: f64) -> R<()> {
    fn tokens(s: &str) -> Vec<(bool, &str)> {
        let bytes = s.as_bytes();
        let (mut out, mut i, mut start) = (Vec::new(), 0, 0);
        while i < bytes.len() {
            let sign = bytes[i] == b'-' && bytes.get(i + 1).is_some_and(u8::is_ascii_digit);
            if bytes[i].is_ascii_digit() || sign {
                if start < i {
                    out.push((false, &s[start..i]));
                }
                let begin = i;
                i += 1;
                while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
                    i += 1;
                }
                out.push((true, &s[begin..i]));
                start = i;
            } else {
                i += 1;
            }
        }
        if start < bytes.len() {
            out.push((false, &s[start..]));
        }
        out
    }
    let (x, y) = (tokens(a), tokens(b));
    let differ = |i: usize| {
        let around = |t: &[(bool, &str)]| t[i.saturating_sub(3)..(i + 3).min(t.len())].iter().map(|t| t.1).collect::<String>();
        Err(format!("text differs at {:?} != {:?}", around(&x), around(&y)))
    };
    if x.len() != y.len() {
        return differ(x.iter().zip(&y).position(|(p, q)| p.1 != q.1).unwrap_or(x.len().min(y.len())));
    }
    for (i, (p, q)) in x.iter().zip(&y).enumerate() {
        if p == q {
            continue;
        }
        let parsed = (p.0 && q.0).then(|| (p.1.parse::<f64>(), q.1.parse::<f64>()));
        let Some((Ok(u), Ok(v))) = parsed else { return differ(i) };
        let digits = q.1.split_once('.').map_or(0, |(_, d)| d.len()) as i32;
        if (u - v).abs() > tol.max(rel * v.abs()).max(10f64.powi(-digits) * 1.000001) {
            return differ(i);
        }
    }
    Ok(())
}

fn short(v: &Value) -> String {
    let s = v.to_string();
    if s.len() > 160 { format!("{}…", &s[..s.char_indices().nth(160).map(|c| c.0).unwrap_or(s.len())]) } else { s }
}

fn number(v: &Value, at: &str) -> R<f64> {
    v.as_f64().ok_or_else(|| format!("{at}: expected a number, got {}", short(v)))
}

fn check(doc: &Value, c: &Value, case: &Case) -> R<()> {
    let path = c.get("path").and_then(Value::as_str).unwrap_or("");
    let found = select(doc, path);
    if let Some(exists) = c.get("exists").and_then(Value::as_bool) {
        return if found.is_empty() != exists { Ok(()) } else { Err(format!("{path}: exists != {exists}")) };
    }
    if found.is_empty() {
        return Err(format!("{path}: not found"));
    }
    if let Some(n) = c.get("count") {
        let n = n.as_u64().ok_or("count")? as usize;
        if found.len() != n {
            return Err(format!("{path}: {} matches, expected {n}", found.len()));
        }
    }
    let tol = c.get("tol").and_then(Value::as_f64).unwrap_or(1e-7);
    let rel = c.get("rel").and_then(Value::as_f64).unwrap_or(0.0);
    for (at, v) in found {
        if let Some(e) = c.get("equals") {
            if v != e {
                return Err(format!("{at}: {} != {}", short(v), short(e)));
            }
        }
        if let Some(e) = c.get("near") {
            near(v, &resolve(e, case)?, tol, rel, &at)?;
        }
        if let Some(g) = c.get("golden").and_then(Value::as_str) {
            if std::env::var("ACCEPTANCE_RECORD").as_deref() == Ok("1") {
                let target = root().join(g);
                std::fs::create_dir_all(target.parent().unwrap()).map_err(|e| e.to_string())?;
                std::fs::write(&target, serde_json::to_string(v).unwrap() + "\n").map_err(|e| e.to_string())?;
                continue;
            }
            let mut golden: Value = serde_json::from_slice(&read_file(g)?).map_err(|e| e.to_string())?;
            let mut actual = v.clone();
            ignore(c, &mut [&mut actual, &mut golden])?;
            near(&actual, &golden, tol, rel, &at)?;
        }
        if let Some(g) = c.get("fingerprint").and_then(Value::as_str) {
            let print = fingerprint(v);
            if std::env::var("ACCEPTANCE_RECORD").as_deref() == Ok("1") {
                let target = root().join(g);
                std::fs::create_dir_all(target.parent().unwrap()).map_err(|e| e.to_string())?;
                std::fs::write(&target, serde_json::to_string(&print).unwrap() + "\n").map_err(|e| e.to_string())?;
            } else {
                let mut golden: Value = serde_json::from_slice(&read_file(g)?).map_err(|e| e.to_string())?;
                let mut print = print;
                ignore(c, &mut [&mut print, &mut golden])?;
                near(&print, &golden, c.get("tol").and_then(Value::as_f64).unwrap_or(1e-6), c.get("rel").and_then(Value::as_f64).unwrap_or(1e-8), &at)?;
            }
        }
        if let Some(m) = c.get("min") {
            let (x, m) = (number(v, &at)?, number(m, "min")?);
            if x < m - tol {
                return Err(format!("{at}: {x} < {m}"));
            }
        }
        if let Some(m) = c.get("max") {
            let (x, m) = (number(v, &at)?, number(m, "max")?);
            if x > m + tol {
                return Err(format!("{at}: {x} > {m}"));
            }
        }
        let length = || -> R<usize> {
            match v {
                Value::Array(a) => Ok(a.len()),
                Value::String(s) => Ok(s.chars().count()),
                Value::Object(m) => Ok(m.len()),
                _ => Err(format!("{at}: no length")),
            }
        };
        if let Some(n) = c.get("len").and_then(Value::as_u64) {
            if length()? != n as usize {
                return Err(format!("{at}: length {} != {n}", length()?));
            }
        }
        if let Some(n) = c.get("len_min").and_then(Value::as_u64) {
            if length()? < n as usize {
                return Err(format!("{at}: length {} < {n}", length()?));
            }
        }
        if let Some(n) = c.get("len_max").and_then(Value::as_u64) {
            if length()? > n as usize {
                return Err(format!("{at}: length {} > {n}", length()?));
            }
        }
        for (key, want) in [("contains", true), ("excludes", false)] {
            if let Some(e) = c.get(key) {
                let has = match (v, e) {
                    (Value::String(s), Value::String(t)) => s.contains(t.as_str()),
                    (Value::Array(a), e) => a.contains(e),
                    (Value::Object(m), Value::String(k)) => m.contains_key(k),
                    _ => return Err(format!("{at}: cannot test {key} on {}", short(v))),
                };
                if has != want {
                    return Err(format!("{at}: {} {key} {} is false", short(v), short(e)));
                }
            }
        }
        if let Some(t) = c.get("type").and_then(Value::as_str) {
            let kind = match v {
                Value::Null => "null",
                Value::Bool(_) => "boolean",
                Value::Number(n) if n.is_i64() || n.is_u64() => "integer",
                Value::Number(_) => "number",
                Value::String(_) => "string",
                Value::Array(_) => "array",
                Value::Object(_) => "object",
            };
            if kind != t && !(t == "number" && kind == "integer") {
                return Err(format!("{at}: type {kind} != {t}"));
            }
        }
    }
    Ok(())
}

fn run_case(spec: &Value, occt: bool) -> R<bool> {
    if spec.get("basis").and_then(Value::as_str).is_none_or(str::is_empty) {
        return Err("every case names its basis".into());
    }
    let requires: Vec<&str> =
        spec.get("requires").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).collect();
    if requires.contains(&"occt") && !occt {
        return Ok(false);
    }
    let scratch = Scratch::new();
    let data = scratch.0.join("data");
    let case = Case { scratch: &scratch.0, env: vec![("OPEN_JCAM_DATA_DIR".into(), data.display().to_string())] };
    for step in spec.get("before").and_then(Value::as_array).into_iter().flatten() {
        run(step, &case)?.map_err(|e| format!("before step failed: {e}"))?;
    }
    let result = run(spec, &case)?;
    match (spec.get("error"), result) {
        (Some(want), Err(stderr)) => {
            let want = want.as_str().unwrap_or("");
            if stderr.contains(want) { Ok(true) } else { Err(format!("error {:?} lacks {want:?}", stderr.trim())) }
        }
        (Some(want), Ok(out)) => Err(format!("expected error {want}, got {}", short(&out))),
        (None, Err(stderr)) => Err(format!("engine failed: {}", stderr.trim())),
        (None, Ok(out)) => {
            let mut failures = Vec::new();
            for c in spec.get("expect").and_then(Value::as_array).into_iter().flatten() {
                if let Err(e) = check(&out, c, &case) {
                    failures.push(e);
                }
            }
            if failures.is_empty() { Ok(true) } else { Err(failures.join("; ")) }
        }
    }
}

#[test]
fn acceptance_files() {
    let filter = std::env::var("ACCEPTANCE").unwrap_or_default();
    let mut paths = Vec::new();
    files(&root().join("acceptance"), &mut paths);
    let mut cases = Vec::new();
    for path in &paths {
        let text = std::fs::read_to_string(path).unwrap();
        let doc: Value = serde_json::from_str(&text).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
        let rel = path.strip_prefix(root()).unwrap().display().to_string();
        let list = match doc.get("cases") {
            Some(Value::Array(list)) => {
                let shared = doc.get("basis").cloned();
                list.iter()
                    .map(|c| {
                        let mut c = c.clone();
                        if let (Some(b), Some(m)) = (&shared, c.as_object_mut()) {
                            m.entry("basis").or_insert(b.clone());
                        }
                        c
                    })
                    .collect()
            }
            _ => vec![doc],
        };
        for (i, c) in list.into_iter().enumerate() {
            let id = c.get("id").and_then(Value::as_str).map(str::to_owned).unwrap_or_else(|| i.to_string());
            let name = format!("{rel}#{id}");
            if name.contains(&filter) {
                cases.push((name, c));
            }
        }
    }
    assert!(!cases.is_empty() || !filter.is_empty(), "no acceptance files found");
    let occt = linked_occt();
    let next = AtomicUsize::new(0);
    let failures = Mutex::new(Vec::new());
    let (passed, skipped) = (AtomicUsize::new(0), AtomicUsize::new(0));
    let workers = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2).min(8);
    std::thread::scope(|s| {
        for _ in 0..workers {
            s.spawn(|| loop {
                let i = next.fetch_add(1, Ordering::Relaxed);
                let Some((name, spec)) = cases.get(i) else { break };
                match run_case(spec, occt) {
                    Ok(true) => {
                        passed.fetch_add(1, Ordering::Relaxed);
                    }
                    Ok(false) => {
                        skipped.fetch_add(1, Ordering::Relaxed);
                    }
                    Err(e) => failures.lock().unwrap().push(format!("{name}: {e}")),
                }
            });
        }
    });
    let failures = failures.into_inner().unwrap();
    eprintln!(
        "acceptance: {} passed, {} skipped (no Open CASCADE), {} failed",
        passed.into_inner(),
        skipped.into_inner(),
        failures.len()
    );
    assert!(failures.is_empty(), "\n{}", failures.join("\n"));
}

/// A compact, order-sensitive summary of a large result: arrays longer than eight elements
/// become their length, the count, sum, absolute sum, index-weighted mean, minimum and maximum
/// of their numbers, a digest of their text, booleans and nulls, and summaries of their first
/// and last elements; objects and short arrays keep their shape.
/// `ignore`: object members left out of a golden or fingerprint comparison, e.g. a move list whose
/// subdivision legitimately differs between platform maths libraries, or the triangles of an
/// exact stock, which follow the platform's floating point through the Boolean and the mesher.
fn ignore(c: &Value, docs: &mut [&mut Value]) -> R<()> {
    for skip in c.get("ignore").and_then(Value::as_array).into_iter().flatten() {
        let skip = skip.as_str().ok_or("ignore holds JSON pointers")?;
        let (parent, key) = skip.rsplit_once('/').ok_or("ignore holds JSON pointers")?;
        for doc in docs.iter_mut() {
            if let Some(Value::Object(m)) = doc.pointer_mut(parent) {
                m.remove(key);
            }
        }
    }
    Ok(())
}

fn fingerprint(v: &Value) -> Value {
    fn leaves(v: &Value, nums: &mut Vec<f64>, text: &mut String) {
        match v {
            Value::Number(n) => nums.push(n.as_f64().unwrap_or(0.0)),
            Value::String(s) => {
                text.push_str(s);
                text.push('\u{1f}');
            }
            Value::Array(a) => a.iter().for_each(|x| leaves(x, nums, text)),
            Value::Object(m) => m.iter().for_each(|(k, x)| {
                text.push_str(k);
                text.push(':');
                leaves(x, nums, text)
            }),
            other => {
                text.push_str(&other.to_string());
                text.push('\u{1f}');
            }
        }
    }
    match v {
        Value::Array(a) if a.len() > 8 => {
            let (mut nums, mut text) = (Vec::new(), String::new());
            leaves(v, &mut nums, &mut text);
            let n = nums.len().max(1) as f64;
            json!({
                "$len": a.len(),
                "$numbers": nums.len(),
                "$sum": nums.iter().sum::<f64>(),
                "$abs": nums.iter().map(|x| x.abs()).sum::<f64>(),
                "$moment": nums.iter().enumerate().map(|(i, x)| (i + 1) as f64 * x).sum::<f64>() / n,
                "$min": nums.iter().cloned().fold(f64::INFINITY, f64::min).min(f64::MAX),
                "$max": nums.iter().cloned().fold(f64::NEG_INFINITY, f64::max).max(f64::MIN),
                "$text": axiscam::stl::sha256_hex(text.as_bytes()),
                "$first": fingerprint(&a[0]),
                "$last": fingerprint(&a[a.len() - 1]),
            })
        }
        Value::Array(a) => Value::Array(a.iter().map(fingerprint).collect()),
        Value::Object(m) => Value::Object(m.iter().map(|(k, x)| (k.clone(), fingerprint(x))).collect()),
        other => other.clone(),
    }
}
