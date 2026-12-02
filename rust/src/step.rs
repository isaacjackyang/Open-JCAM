use serde_json::Value;
use std::io::Write;
use std::process::{Command, Stdio};

/// The OCCT reader runs in the FreeCAD Python runtime, shared with the workbench.
pub fn import(path: Option<&str>, request: &Value) -> Result<Value, String> {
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
        include_str!("../../axiscam/step_reader.py"),
    ]);
    if let Some(file) = path {
        command.arg(file).arg(
            request["deflection_mm"]
                .as_f64()
                .unwrap_or(0.05)
                .to_string(),
        );
    }
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("STEP Python runtime unavailable: {e}"))?;
    let mut input = child.stdin.take().ok_or("missing STEP reader input")?;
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

pub fn exact_stock(request: &Value) -> Result<Value, String> {
    let mut descriptor = axiscam::run("exact-stock-descriptor", request)?;
    if let Some(exchange) = axiscam::asset_store::exchange_asset(&descriptor["cad"])? {
        descriptor["cad"]["exchange_base64"] = Value::String(exchange);
    }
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
            include_str!("../../axiscam/exact_worker.py"),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    serde_json::to_writer(
        child.stdin.take().ok_or("missing kernel input")?,
        &descriptor,
    )
    .map_err(|e| e.to_string())?;
    let output = child.wait_with_output().map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().into());
    }
    serde_json::from_slice(&output.stdout).map_err(|e| e.to_string())
}
