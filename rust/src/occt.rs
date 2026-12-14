//! Open CASCADE, linked into the native engine with the `occt` feature (see build.rs and
//! occt/bridge.cpp). STEP and IGES files are read and tessellated here without a FreeCAD
//! runtime; the bridge returns JSON documents, so the boundary stays a few C calls.
use serde_json::{json, Value};
use std::ffi::{c_char, CStr, CString};
use std::path::Path;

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

/// Forwards the bridge's import progress to the engine's progress reports.
extern "C" fn import_progress(stage: *const c_char, done: f64, total: f64) {
    if stage.is_null() {
        return;
    }
    let stage = unsafe { CStr::from_ptr(stage) }.to_string_lossy();
    axiscam::methods::report_progress(&stage, done, total);
}

/// The largest STEP or IGES file a project carries.
pub const MAX_BYTES: usize = 32 * 1024 * 1024;
/// The finest CAD chord tolerance: the 0.001 mm NC resolution.
pub const MIN_DEFLECTION_MM: f64 = 0.001;

fn take(p: *mut c_char) -> Result<Value, String> {
    if p.is_null() {
        return Err("Open CASCADE bridge returned nothing".into());
    }
    let text = unsafe { CStr::from_ptr(p) }.to_string_lossy().into_owned();
    unsafe { ojc_free(p) };
    let mut value: Value = serde_json::from_str(&text).map_err(|e| format!("Open CASCADE bridge: {e}"))?;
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
    // The Open CASCADE read and tessellation take the first 60 % of the import, the mesh cache
    // and preview the rest.
    unsafe { ojc_set_progress(Some(import_progress)) };
    let (source, component_c, facets_c) = (c_path(&source)?, c_path(&component)?, c_path(&facets)?);
    let raw = axiscam::methods::progress_span(0.0, 0.6, || unsafe {
        ojc_import(source.as_ptr(), iges as i32, deflection, solid as i32, component_c.as_ptr(), facets_c.as_ptr())
    });
    unsafe { ojc_set_progress(None) };
    let mut report = take(raw)?;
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
    axiscam::methods::progress_span(0.6, 1.0, || axiscam::bigmesh::attach_cad_mesh(report, &facets, &axiscam::bigmesh::Options::default()))
}
