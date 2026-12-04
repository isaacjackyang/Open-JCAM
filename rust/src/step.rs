use serde_json::{json, Value};
use std::io::Write;
use std::process::{Command, Stdio};

/// Removes the temporary facet file however the import ends.
struct Scratch(std::path::PathBuf);
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// The OCCT reader runs in the FreeCAD Python runtime, shared with the workbench. Every
/// tessellation comes back through a facet file and goes to the native mesh cache, as a large
/// STL does, so all mesh methods run natively; small parts also keep their triangles inline.
pub fn import(path: Option<&str>, request: &Value) -> Result<Value, String> {
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let facets = Scratch(std::env::temp_dir().join(format!("open-jcam-facets-{}-{stamp}.bin", std::process::id())));
    let mut request = request.clone();
    request["mesh_out"] = json!(facets.0.to_str().ok_or("temporary folder path is not UTF-8")?);
    let report = run_reader(path, &request, false)?;
    if report.get("mesh_facets").is_some() {
        return axiscam::bigmesh::attach_cad_mesh(report, &facets.0, &axiscam::bigmesh::Options::default());
    }
    Ok(report)
}

fn run_reader(path: Option<&str>, request: &Value, native_face: bool) -> Result<Value, String> {
    let python = std::env::var("AXISCAM_FREECAD_PYTHON")
        .unwrap_or_else(|_| if cfg!(windows) { "python" } else { "python3" }.into());
    let mut command = Command::new(python);
    command.args([
        "-c",
        concat!(
            include_str!("../../axiscam/freecad_runtime.py"),
            "\n",
            include_str!("../../axiscam/step_import.py")
        ),
    ]);
    if let Some(file) = path {
        command.arg(file).arg(
            request["deflection_mm"]
                .as_f64()
                .unwrap_or(0.05)
                .to_string(),
        );
        if let Some(out) = request["mesh_out"].as_str() {
            command.arg(out);
        }
    } else if native_face {
        command.arg("--native-face");
    }
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("STEP Python runtime unavailable: {e}"))?;
    let mut input = child.stdin.take().ok_or("missing STEP reader input")?;
    // The worker and wrapper together would approach the Windows command-line limit.
    serde_json::to_writer(&mut input, include_str!("../../axiscam/step_reader.py"))
        .map_err(|e| e.to_string())?;
    input.write_all(b"\n").map_err(|e| e.to_string())?;
    if path.is_none() {
        serde_json::to_writer(&mut input, request).map_err(|e| e.to_string())?;
        input.flush().map_err(|e| e.to_string())?;
    }
    drop(input);
    let output = child.wait_with_output().map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_owned());
    }
    serde_json::from_slice(&output.stdout).map_err(|e| e.to_string())
}

pub fn prepare_native(request: &Value) -> Result<Value, String> {
    use axiscam::{asset_store, methods};
    use serde_json::json;

    let digest = request["asset_sha256"].as_str().ok_or("invalid CAD asset sha256")?;
    let encoded = asset_store::encode(&asset_store::read_asset(digest)?);
    let mut prepared = run_reader(None, &json!({"encoded":encoded,"request":request,
        "kinematics_reader":include_str!("../../axiscam/ac_kinematics.py")}), true)?;
    let parameters = prepared.as_object_mut().and_then(|result| result.remove("parameters"))
        .ok_or("native CAD kernel returned no contact paths")?;
    let catalog: Value = serde_json::from_str(methods::CATALOG).map_err(|e| e.to_string())?;
    let mut job = catalog["rotary_example"].clone();
    job["version"] = json!(1);
    job["method"] = json!("native_ball_uv");
    job["post"] = json!("linuxcnc");
    job["parameters"] = parameters;
    if let Some(travel) = prepared["source"].get("machine_travel") {
        let origin = &travel["origin_mm"];
        for (i, axis) in ["X", "Y", "Z", "A", "C"].iter().enumerate() {
            let offset = origin[i].as_f64().unwrap_or(0.0);
            job["limits"][axis] = json!(travel["limits"][i].as_array().unwrap().iter()
                .map(|edge| edge.as_f64().unwrap() - offset).collect::<Vec<_>>());
            if i < 3 {
                job["pivot_mm"][i] = json!(travel["pivot_mm"][i].as_f64().unwrap() - offset);
            }
        }
    }
    for key in ["feed_mm_min", "entry_feed_mm_min", "spindle_rpm"] {
        job[key] = catalog["common"][key]["default"].clone();
    }
    prepared["job"] = job;
    Ok(prepared)
}

pub fn exact_stock(request: &Value) -> Result<Value, String> {
    let mut descriptor = axiscam::run("exact-stock-descriptor", request)?;
    if let Some(exchange) = axiscam::asset_store::exchange_asset(&descriptor["cad"])? {
        descriptor["cad"]["exchange_base64"] = Value::String(exchange);
    }
    run_occt(&descriptor, include_str!("../../axiscam/exact_worker.py"))
}

pub fn compare_cad(request: &Value) -> Result<Value, String> {
    if !request.is_object() {
        return Err("expected a CAD comparison request".into());
    }
    let mut descriptor = json!({"faces":request.get("faces").cloned().unwrap_or(json!([])),
                               "edges":request.get("edges").cloned().unwrap_or(json!([]))});
    for key in ["previous", "current"] {
        let cad = request.get(key).filter(|value| value.is_object()).ok_or("provide both CAD revisions")?;
        let mut revision = json!({});
        for name in ["sha256", "kind", "exchange_base64", "exchange_placement"] {
            if let Some(value) = cad.get(name) {
                revision[name] = value.clone();
            }
        }
        if let Some(exchange) = axiscam::asset_store::exchange_asset(cad)? {
            revision["exchange_base64"] = Value::String(exchange);
        }
        descriptor[key] = revision;
    }
    run_occt(&descriptor, include_str!("../../axiscam/cad_rebind_worker.py"))
}

fn run_occt(descriptor: &Value, worker: &str) -> Result<Value, String> {
    let python = std::env::var("AXISCAM_FREECAD_PYTHON")
        .unwrap_or_else(|_| if cfg!(windows) { "python" } else { "python3" }.into());
    let mut child = Command::new(python)
        .args([
            "-c",
            concat!(
                include_str!("../../axiscam/freecad_runtime.py"),
                "\n",
                include_str!("../../axiscam/exact_runner.py")
            ),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let mut input = child.stdin.take().ok_or("missing kernel input")?;
    // Carry the worker source separately from the short command line on Windows.
    serde_json::to_writer(&mut input, worker).map_err(|e| e.to_string())?;
    input.write_all(b"\n").map_err(|e| e.to_string())?;
    serde_json::to_writer(&mut input, descriptor).map_err(|e| e.to_string())?;
    drop(input);
    let output = child.wait_with_output().map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().into());
    }
    serde_json::from_slice(&output.stdout).map_err(|e| e.to_string())
}
