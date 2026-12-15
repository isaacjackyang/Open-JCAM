//! One bounded entry for the workbench's display-only operations. No plan
//! from the page is accepted. Export, verification and rest machining never
//! consult this cache. Serialize with float_roundtrip for identical coordinates.
use crate::Result;
use serde_json::Value;

const MAX: usize = 96 * 1024 * 1024;

#[cfg(any(target_arch = "wasm32", test))]
thread_local! {
    static LAST: std::cell::RefCell<Vec<u8>> = const {std::cell::RefCell::new(Vec::new())};
}

#[cfg(any(target_arch = "wasm32", test))]
fn load(key: &str) -> Option<Value> {
    LAST.with_borrow(|v| serde_json::from_slice(v.strip_prefix(key.as_bytes())?).ok())
}
#[cfg(any(target_arch = "wasm32", test))]
fn save(bytes: Vec<u8>) {
    LAST.with_borrow_mut(|v| *v = bytes);
}

#[cfg(not(any(target_arch = "wasm32", test)))]
fn load(key: &str) -> Option<Value> {
    use std::io::Read;
    let mut file = std::fs::File::open(std::env::var_os("OPEN_JCAM_PREVIEW_BUFFER")?).ok()?;
    let mut tag = [0; 64];
    file.read_exact(&mut tag).ok()?;
    if tag != key.as_bytes() {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX as u64).read_to_end(&mut bytes).ok()?;
    serde_json::from_slice(&bytes).ok()
}
#[cfg(not(any(target_arch = "wasm32", test)))]
fn save(bytes: Vec<u8>) {
    if let Some(path) = std::env::var_os("OPEN_JCAM_PREVIEW_BUFFER") {
        let _ = std::fs::write(path, bytes);
    }
}

pub(crate) fn prepared(
    kind: &str,
    request: Option<&Value>,
    build: impl FnOnce() -> Result<Value>,
) -> Result<Value> {
    let Some(input) = request.filter(|r| r["reuse_preview"] == true && r.get("project").is_some())
    else {
        return build();
    };
    #[cfg(not(any(target_arch = "wasm32", test)))]
    if std::env::var_os("OPEN_JCAM_PREVIEW_BUFFER").is_none() {
        return build();
    }
    // Include the exact NC, machine, fixture placements, stock, CAD revision,
    // tool definitions and interpreter options. Omit only raster dimensions.
    let fields: std::collections::BTreeMap<_, _> = input
        .as_object()
        .unwrap()
        .iter()
        .filter(|(key, _)| !matches!(key.as_str(), "preview_pitch_mm" | "preview_grid"))
        .collect();
    let key = crate::stl::sha256_hex(&serde_json::to_vec(&(kind, fields)).unwrap());
    if let Some(v) = load(&key) {
        return Ok(v);
    }
    let value = build()?;
    let mut bytes = key.into_bytes();
    // Avoid retaining a second unbounded copy of a long path.
    struct Limited<'a>(&'a mut Vec<u8>);
    impl std::io::Write for Limited<'_> {
        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
            if self.0.len() + b.len() > MAX {
                return Err(std::io::ErrorKind::OutOfMemory.into());
            }
            self.0.extend_from_slice(b);
            Ok(b.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    if serde_json::to_writer(Limited(&mut bytes), &value).is_ok() {
        save(bytes);
    }
    Ok(value)
}
