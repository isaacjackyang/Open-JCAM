use serde_json::{json, Value};

/// STEP, IGES and B-rep work needs Open CASCADE linked in; there is no other CAD kernel.
#[cfg_attr(feature = "occt", allow(dead_code))]
pub const NO_OCCT: &str = "this engine was built without Open CASCADE (cargo build --features occt)";

/// Reads a STEP or IGES file with the linked Open CASCADE. Every tessellation goes to the native
/// mesh cache, as a large STL does, so all mesh methods run natively; small parts also keep
/// their triangles inline.
pub fn import(path: Option<&str>, request: &Value) -> Result<Value, String> {
    #[cfg(feature = "occt")]
    {
        let deflection = request["deflection_mm"].as_f64().unwrap_or(0.05);
        let solid = request["solid"].as_u64().unwrap_or(0) as u32;
        match path {
            Some(file) => {
                use std::io::Read;
                let mut data = Vec::new();
                std::fs::File::open(file)
                    .and_then(|f| f.take(crate::occt::MAX_BYTES as u64 + 1).read_to_end(&mut data))
                    .map_err(|e| e.to_string())?;
                let name = std::path::Path::new(file).file_name().and_then(|n| n.to_str()).unwrap_or("model.step");
                crate::occt::import(&data, name, deflection, solid, true)
            }
            None => {
                let encoded = request["step_base64"].as_str().ok_or("missing STEP base64")?;
                if encoded.len() > 4 * ((crate::occt::MAX_BYTES + 2) / 3) {
                    return Err("STEP payload exceeds 32 MiB".into());
                }
                let data = axiscam::stl::base64_decode(encoded).map_err(|_| "invalid STEP base64")?;
                let name = request["source_name"].as_str().unwrap_or("model.step");
                if request["display_only"] == true && solid == 0 {
                    return crate::occt::import_display(&data, name, deflection);
                }
                crate::occt::import(&data, name, deflection, solid, request["include_original"].as_bool().unwrap_or(true))
            }
        }
    }
    #[cfg(not(feature = "occt"))]
    {
        let _ = (path, request);
        Err(NO_OCCT.into())
    }
}

pub fn prepare_native(request: &Value) -> Result<Value, String> {
    #[cfg(feature = "occt")]
    return prepare_native_face(request);
    #[cfg(not(feature = "occt"))]
    {
        let _ = request;
        Err(NO_OCCT.into())
    }
}

#[cfg(feature = "occt")]
fn prepare_native_face(request: &Value) -> Result<Value, String> {
    use axiscam::{asset_store, methods};

    let digest = request["asset_sha256"].as_str().ok_or("invalid CAD asset sha256")?;
    let data = asset_store::read_asset(digest)?;
    let mut prepared = crate::native_face::sample(&data, request)?;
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
    let mut descriptor = axiscam::methods::progress_span(0.0, 0.3, || axiscam::run("exact-stock-descriptor", request))?;
    if let Some(exchange) = axiscam::asset_store::exchange_asset(&descriptor["cad"])? {
        descriptor["cad"]["exchange_base64"] = Value::String(exchange);
    }
    #[cfg(feature = "occt")]
    return axiscam::methods::progress_span(0.3, 1.0, || crate::exact::run(&descriptor));
    #[cfg(not(feature = "occt"))]
    Err(NO_OCCT.into())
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
    #[cfg(feature = "occt")]
    return crate::rebind::compare(&descriptor);
    #[cfg(not(feature = "occt"))]
    Err(NO_OCCT.into())
}
