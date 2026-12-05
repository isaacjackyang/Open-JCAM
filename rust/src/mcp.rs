use axiscam::asset_store;
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
use std::sync::Mutex;
use crate::mcp_jobs::Jobs;
use crate::retained_jobs::COMMANDS;
const CAPS: &str = include_str!("../../data/capabilities.json");
const JOB_RESULT_MODES: &[&str] = &["inline", "summary", "assets"];
const TOOLS: &[(&str, &str, Option<&str>)] = &[
    ("store_asset", "Store immutable binary data locally and return its SHA-256 and byte size.", None),
    ("get_asset", "Read a base64-encoded byte range from a previously stored asset.", None),
    (
        "project_revision",
        "Read the latest or a specified workpiece revision, or save a new revision with an expected base.",
        None,
    ),
    (
        "start_job",
        "Start CAM from an inline project or a saved revision. Retained requests keep their job ID across MCP sessions.",
        None,
    ),
    ("get_job", "Read CAM progress or a final result inline, as a summary, or as ordered JSON assets.", None),
    ("cancel_job", "Cancel a running local CAM job without publishing a partial result.", None),
    (
        "exact_stock",
        "Inspect remaining B-rep stock at a tool position.",
        Some("project"),
    ),
    (
        "import_iges",
        "Import IGES at a chosen chord tolerance.",
        None,
    ),
    (
        "machining_materials",
        "List workpiece grades and material profiles.",
        None,
    ),
    (
        "recommend_cutting_data",
        "Calculate cutting conditions for an ordered part.",
        Some("project"),
    ),
    (
        "stock_history",
        "Return reversible stock events.",
        Some("project"),
    ),
    (
        "estimate_machining_time",
        "Estimate motion, tool changes and waits for an ordered part.",
        Some("project"),
    ),
    (
        "import_step",
        "Read base64 STEP Part 21 bytes into named faces and edges.",
        None,
    ),
    (
        "prepare_adaptive_pocket",
        "Prepare engagement-controlled adaptive clearing for a pocket: a simple polygon boundary with optional island polygons (mm), diameter_mm, radial_step_mm, depth_mm, stepdown_mm and optional side_mm, tolerance_mm, clearance_mm, post, feed_mm_min, entry_feed_mm_min and spindle_rpm. Returns an adaptive_pocket project ready for plan_toolpath and postprocess, and a report of the replayed clearing: maximum contact angle, plunge area, wall stock, cleared and uncleared area. Supply prepared paths to check them instead.",
        Some("source"),
    ),
    (
        "prepare_native_face",
        "Prepare a five-axis ball job for a native STEP or IGES cylinder, sphere, or trimmed spline. Supply asset_sha256, face and optional source_name, model_axes, model_origin_mm, exchange_placement, dia, step, allow, chord and safe. Set rest_axial=true with tool_assembly to prepare axial links for voxel_rest. Set link_search=true with axis_search, machine_travel and optional link_side_mm and link_max_turns to plan a side exit. Set link_axis_search=true to allow one verified change of tool axis per access link. Side exits require a part with imported 3D stock or stock from earlier verified operations. With axis_search and machine_travel, supply optional fixture_bounds_mm to include clearance-expanded scene fixture bounds [minXYZ, maxXYZ] in setup coordinates.",
        Some("request"),
    ),
    (
        "compare_cad_geometry",
        "Match selected face and edge IDs between original STEP or IGES revisions.",
        Some("request"),
    ),
    (
        "part_schema",
        "Get the ordered part and machine profile contract.",
        None,
    ),
    (
        "calibrate_pivot",
        "Fit common A/C pivot from rotary measurements.",
        Some("measurements"),
    ),
    (
        "surface_motion_schema",
        "Get mesh-to-A/C input schema.",
        None,
    ),
    (
        "plan_surface_motion",
        "Generate mesh tool axes and solve XYZAC samples.",
        Some("project"),
    ),
    (
        "simulate_nc_stock",
        "Simulate ball stock from checked LinuxCNC XYZAC text.",
        Some("project"),
    ),
    (
        "machining_methods",
        "List executable feature strategies and input parameters.",
        None,
    ),
    ("surface_schema", "Get mesh surface finishing schema.", None),
    (
        "verify_nc",
        "Read back linear NC from a project and NC text.",
        Some("project"),
    ),
    (
        "replay_rotary_nc",
        "Return verified NC motion, source lines, time, and supported milling or XYZC sample stock history.",
        Some("project"),
    ),
    (
        "simulate_ball_stock",
        "Measure ball-tip volumetric swept material.",
        Some("motion"),
    ),
    (
        "audit_millturn",
        "Check XYZC tool and spindle interlocks.",
        Some("sequence"),
    ),
    (
        "millturn_schema",
        "Get the XYZC event sequence schema.",
        None,
    ),
    (
        "list_capabilities",
        "List executable virtual machining capabilities.",
        None,
    ),
    ("project_schema", "Get XYZ machining project schema.", None),
    (
        "plan_toolpath",
        "Compute feature, centerline or mesh tool locations, joint angles and synchronized phases.",
        Some("project"),
    ),
    (
        "simulate",
        "Measure removed volume in a sampled heightfield.",
        Some("project"),
    ),
    (
        "postprocess",
        "Generate and verify supported virtual milling, turning, tapping or rotary NC.",
        Some("project"),
    ),
    (
        "table_motion_schema",
        "Get virtual table kinematics input schema.",
        None,
    ),
    (
        "solve_table_motion",
        "Resolve cutter poses to virtual XYZAC axis samples.",
        Some("motion"),
    ),
];
fn exchange_topology(name: &str, args: &Value) -> Result<Value, String> {
    let (key, file) = if name == "import_step" { ("step_base64", "model.step") } else { ("iges_base64", "model.igs") };
    let inline = args.get(key).filter(|value| !value.is_null());
    let asset = args.get("asset_sha256").filter(|value| !value.is_null());
    let (encoded, digest) = match (inline, asset) {
        (Some(value), None) => (value.as_str().ok_or("invalid CAD base64")?.to_owned(), None),
        (None, Some(value)) => {
            let digest = value.as_str().ok_or("invalid CAD asset sha256")?;
            (asset_store::encode(&asset_store::read_asset(digest)?), Some(digest))
        }
        _ => return Err("provide exactly one of inline CAD data or asset_sha256".into()),
    };
    let mut report = crate::step::import(None, &json!({
        "step_base64": encoded,
        "source_name": args.get("source_name").and_then(Value::as_str).unwrap_or(file),
        "deflection_mm": args.get("deflection_mm").cloned().unwrap_or(json!(0.05)),
        "include_original": digest.is_none(),
    }))?;
    if let Some(digest) = digest {
        report["exchange_asset_sha256"] = json!(digest);
    }
    Ok(report)
}

fn call(name: &str, args: &Value) -> Result<Value, String> {
    match name {
        "store_asset" => asset_store::store_encoded(args["data_base64"].as_str().ok_or("missing asset base64")?),
        "get_asset" => asset_store::get_asset(args),
        "machining_materials" => axiscam::run("materials", &Value::Null),
        "recommend_cutting_data" => axiscam::run("cutting-data", &args["project"]),
        "stock_history" => axiscam::run("stock-history", &args["project"]),
        "estimate_machining_time" => axiscam::run("estimate-time", &args["project"]),
        "exact_stock" => crate::step::exact_stock(args),
        "import_iges" | "import_step" => exchange_topology(name, args),
        "prepare_adaptive_pocket" => axiscam::adaptive::prepare(&args["source"]),
        "prepare_native_face" => crate::step::prepare_native(&args["request"]),
        "compare_cad_geometry" => crate::step::compare_cad(&args["request"]),
        "part_schema" => axiscam::run("part-schema", &Value::Null),
        "calibrate_pivot" => axiscam::run("calibrate", &args["measurements"]),
        "machining_methods" => match args.get("method") {
            None => axiscam::run("methods", &Value::Null),
            Some(v) if v == "" => axiscam::run("methods", &Value::Null),
            Some(v) => axiscam::methods::schema(v.as_str().ok_or("expected method name")?),
        },
        "surface_motion_schema" => Ok(axiscam::orient::schema()),
        "plan_surface_motion" => axiscam::run("orient", &args["project"]),
        "surface_schema" => Ok(serde_json::from_str(axiscam::surface::SCHEMA).unwrap()),
        "simulate_ball_stock" => {
            let mut v = axiscam::run("volume", &args["motion"])?;
            let n = v
                .as_object_mut()
                .unwrap()
                .remove("removed")
                .unwrap()
                .as_array()
                .unwrap()
                .len();
            v["removed_cells"] = json!(n);
            Ok(v)
        }
        "audit_millturn" => axiscam::run("audit", &args["sequence"]),
        "millturn_schema" => Ok(serde_json::from_str(axiscam::turn::SCHEMA).unwrap()),
        "list_capabilities" => Ok(serde_json::from_str(CAPS).unwrap()),
        "project_schema" => Ok(serde_json::from_str(axiscam::SCHEMA).unwrap()),
        "table_motion_schema" => Ok(serde_json::from_str(axiscam::table::SCHEMA).unwrap()),
        "plan_toolpath" => axiscam::run("plan", &args["project"]),
        "postprocess" => {
            let store = args.get("store_nc").map(|v| v.as_bool().ok_or("store_nc must be a boolean"))
                .transpose()?.unwrap_or(false);
            let mut result = axiscam::run("post", &args["project"])?;
            if result.get("readback").is_none() {
                result["readback"] = axiscam::run(
                    "verify",
                    &json!({"project":args["project"],"nc":result["nc"]}),
                )?;
            }
            if store {
                let data = result.as_object_mut().ok_or("missing NC result")?;
                let nc = data.remove("nc").ok_or("missing NC text")?;
                let bytes = nc.as_str().ok_or("invalid NC text")?.as_bytes();
                data.insert("nc_asset".into(), asset_store::store_asset(bytes)?);
            }
            Ok(result)
        }
        "verify_nc" | "simulate_nc_stock" | "replay_rotary_nc" => {
            let command = match name {
                "verify_nc" => "verify",
                "simulate_nc_stock" => "simulate-nc",
                _ => "replay-nc",
            };
            let request = json!({"project":args["project"],"nc":asset_store::nc_text(args)?});
            let mut report = axiscam::run(command, &request)?;
            if name == "simulate_nc_stock" {
                let cells = report.as_object_mut().unwrap().remove("removed").unwrap();
                report["removed_cells"] = json!(cells.as_array().unwrap().len());
            } else if name == "replay_rotary_nc" {
                let data = report.as_object_mut().unwrap();
                let mut plan = data.remove("plan").unwrap();
                data.insert("trace".into(), plan["trace"].take());
            }
            Ok(report)
        }
        "solve_table_motion" => axiscam::run("solve", &args["motion"]),
        "simulate" => {
            let mut v = axiscam::run("simulate", &args["project"])?;
            if args["project"]["kind"] == "part" {
                return Ok(v);
            }
            if args["project"].get("method").is_some() {
                v.as_object_mut().unwrap().remove("stock_z_mm");
                return Ok(v);
            }
            if args["project"]["strategy"] == "ball_parallel" {
                let report = v.as_object_mut().unwrap();
                report.remove("stock_z_mm");
                report.remove("target_z_mm");
                return Ok(v);
            }
            Ok(
                json!({"removed_mm3":v["removed_mm3"],"verification":v["verification"],"stock_mm":v["stock_mm"],"tool_diameter_mm":v["tool_diameter_mm"],"nx":v["grid"]["nx"],"ny":v["grid"]["ny"],"move_count":v["moves"].as_array().unwrap().len()}),
            )
        }
        _ => Err("unknown tool".into()),
    }
}
fn response(req: Value, ready: &mut bool, jobs: &Mutex<Jobs>) -> Option<Value> {
    let id = req.get("id")?;
    let result = match req["method"].as_str() {
        Some("initialize") => {
            *ready = true;
            let requested = req["params"]["protocolVersion"].as_str().unwrap_or("");
            let protocol =
                if ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].contains(&requested) {
                    requested
                } else {
                    "2025-11-25"
                };
            json!({"protocolVersion":protocol,"capabilities":{"tools":{}},"serverInfo":{"name":"Open-JCAM","version":env!("CARGO_PKG_VERSION")}})
        }
        Some("ping") => json!({}),
        _ if !*ready => {
            return Some(
                json!({"jsonrpc":"2.0","id":id,"error":{"code":-32600,"message":"initialize first"}}),
            )
        }
        Some("tools/list") => {
            let list:Vec<_>=TOOLS.iter().map(|(name,desc,arg)|{
                let schema=match arg{Some(k)=>json!({"type":"object","properties":{(*k):{"type":"object"}},"required":[k],"additionalProperties":false}),None=>json!({"type":"object","properties":{},"additionalProperties":false})};
                let schema = match *name {
                    "store_asset" => json!({
                        "type":"object","properties":{"data_base64":{"type":"string"}},
                        "required":["data_base64"],"additionalProperties":false,
                    }),
                    "get_asset" => json!({
                        "type":"object","properties":{
                            "sha256":{"type":"string"},
                            "offset":{"type":"integer","minimum":0,"default":0},
                            "max_bytes":{"type":"integer","minimum":1,"maximum":asset_store::CHUNK_BYTES,"default":asset_store::CHUNK_BYTES},
                        },"required":["sha256"],"additionalProperties":false,
                    }),
                    "import_step" | "import_iges" => {
                        let (key, file) = if *name == "import_step" { ("step_base64", "model.step") } else { ("iges_base64", "model.igs") };
                        json!({"type":"object","properties":{
                            (key):{"type":["string","null"]},
                            "asset_sha256":{"type":["string","null"]},
                            "source_name":{"type":"string","default":file},
                            "deflection_mm":{"type":"number","default":0.05},
                        },"additionalProperties":false})
                    }
                    "postprocess" => json!({
                        "type":"object","properties":{"project":{"type":"object"},"store_nc":{"type":"boolean","default":false}},
                        "required":["project"],"additionalProperties":false,
                    }),
                    "verify_nc" | "simulate_nc_stock" | "replay_rotary_nc" => json!({
                        "type":"object","properties":{
                            "project":{"type":"object"},"nc":{"type":["string","null"]},
                            "nc_asset_sha256":{"type":["string","null"]},
                        },"required":["project"],"additionalProperties":false,
                    }),
                    "exact_stock" => json!({
                        "type":"object","properties":{
                            "project":{"type":"object"},"step":{"type":"number","minimum":0},
                            "display_mm":{"type":"number","default":0.05},
                            "sweep_mm":{"type":"number","minimum":0.001,"maximum":1,"default":0.05},
                        },"required":["project"],"additionalProperties":false,
                    }),
                    "machining_methods" => json!({
                        "type":"object","properties":{"method":{"type":"string","default":""}},
                        "additionalProperties":false,
                    }),
                    "start_job" => json!({
                        "type":"object",
                        "properties":{
                            "request_id":{"type":"string"},
                            "command":{"type":"string","enum":COMMANDS},
                            "project":{"type":["object","null"]},
                            "revision":{"type":["object","null"],"properties":{
                                "project_id":{"type":"string"},
                                "revision_number":{"type":"integer","minimum":1,"maximum":2147483647},
                            },"required":["project_id","revision_number"],"additionalProperties":false},
                            "retain":{"type":"boolean","default":false},
                            "result_mode":{"type":"string","enum":JOB_RESULT_MODES,"default":"inline"},
                        },
                        "required":["request_id","command"],
                        "additionalProperties":false,
                    }),
                    "get_job" => json!({
                        "type":"object","properties":{
                            "job_id":{"type":"string"},
                            "result_mode":{"type":"string","enum":JOB_RESULT_MODES,"default":"inline"},
                        },"required":["job_id"],"additionalProperties":false,
                    }),
                    "cancel_job" => json!({
                        "type":"object","properties":{"job_id":{"type":"string"}},
                        "required":["job_id"],"additionalProperties":false,
                    }),
                    "project_revision" => json!({
                        "type":"object","properties":{
                            "project_id":{"type":"string"},
                            "revision_number":{"type":["integer","null"]},
                            "expected_revision":{"type":["integer","null"]},
                            "project":{"type":["object","null"]},
                        },"required":["project_id"],"additionalProperties":false,
                    }),
                    _ => schema,
                };
                json!({"name":name,"description":desc,"inputSchema":schema})
            }).collect();
            json!({"tools":list})
        }
        Some("tools/call") => {
            let name = req["params"]["name"].as_str().unwrap_or("");
            let args = &req["params"]["arguments"];
            let result = match name {
                "start_job" | "get_job" | "cancel_job" => jobs.lock()
                    .map_err(|_| "CAM jobs are unavailable".into())
                    .and_then(|mut jobs| {
                        let mode = match args.get("result_mode") {
                            None => "inline",
                            Some(mode) => mode.as_str().filter(|m| JOB_RESULT_MODES.contains(m))
                                .ok_or("result_mode must be inline, summary or assets")?,
                        };
                        let mut report = if name == "start_job" {
                            jobs.start(args)
                        } else {
                            jobs.lookup(&args["job_id"], name == "cancel_job")
                        }?;
                        if mode != "inline" {
                            if let Some(payload) = report.as_object_mut().and_then(|fields| fields.remove("result")) {
                                if mode == "assets" {
                                    report["result_assets"] = asset_store::store_report(&payload)?;
                                }
                            }
                        }
                        Ok(report)
                    }),
                "project_revision" => {
                    let mut request = args.clone();
                    if let Some(fields) = request.as_object_mut() {
                        fields.retain(|_, value| !value.is_null());
                    }
                    axiscam::project_store::revision(&request)
                }
                _ => call(name, args),
            };
            match result {
                Ok(value) => {
                    json!({"content":[{"type":"text","text":value.to_string()}],"structuredContent":value,"isError":false})
                }
                Err(e) => json!({"content":[{"type":"text","text":e}],"isError":true}),
            }
        }
        _ => {
            return Some(
                json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"unknown method"}}),
            )
        }
    };
    Some(json!({"jsonrpc":"2.0","id":id,"result":result}))
}
fn serve_requests(jobs: &Mutex<Jobs>) -> io::Result<()> {
    let mut ready = false;
    let mut out = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let reply = match serde_json::from_str(&line?) {
            Ok(v) => response(v, &mut ready, jobs),
            Err(_) => Some(
                json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"parse error"}}),
            ),
        };
        if let Some(v) = reply {
            writeln!(out, "{v}")?;
            out.flush()?;
        }
    }
    Ok(())
}

pub fn serve() -> io::Result<()> {
    serve_requests(&Mutex::new(Jobs::default()))
}
