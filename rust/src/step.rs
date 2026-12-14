use serde_json::{json, Value};
use std::io::Write;
use std::process::{Command, Stdio};

fn python_command() -> Command {
    let program = std::env::var_os("OPEN_JCAM_BRIDGE_PYTHON")
        .or_else(|| std::env::var_os("AXISCAM_FREECAD_PYTHON"))
        .unwrap_or_else(|| if cfg!(windows) { "python".into() } else { "python3".into() });
    let mut cmd = Command::new(program);
    cmd.env("PYTHONUTF8", "1");
    cmd
}

pub fn check_runtime() -> Result<(), String> {
    let status = python_command().arg("-c").arg(concat!(
        include_str!("../../axiscam/freecad_runtime.py"),
        "\ntry:\n    python, lib = resolve_runtime()\nexcept ValueError as e:\n    sys.exit(str(e))\n",
        "print(f'FreeCAD and Part OK\\nPython: {python}\\nModules: {lib}')"
    )).status().map_err(|e| e.to_string())?;
    if status.success() { Ok(()) } else { Err("FreeCAD runtime unavailable".into()) }
}

/// The OCCT reader runs in the FreeCAD Python runtime, shared with the workbench.
pub fn import(path: Option<&str>, request: &Value) -> Result<Value, String> {
    run_reader(path, request, false)
}

fn run_reader(path: Option<&str>, request: &Value, native_face: bool) -> Result<Value, String> {
    let mut command = python_command();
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
    let mut request = request.clone();
    let encoded = match request.as_object_mut().and_then(|r| r.remove("exchange_base64")) {
        None | Some(Value::Null) => asset_store::encode(&asset_store::read_asset(digest)?),
        Some(Value::String(text)) if text.len() <= 4 * (32usize * 1024 * 1024).div_ceil(3) => {
            let bytes = axiscam::stl::base64_decode(&text)?;
            if axiscam::stl::sha256_hex(&bytes) != digest {
                return Err("native CAD revision mismatch".into());
            }
            text
        }
        _ => return Err("CAD payload exceeds 32 MiB".into()),
    };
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
    let mut child = python_command()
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
