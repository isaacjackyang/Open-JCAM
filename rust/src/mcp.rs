use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
use std::{
    sync::{mpsc, Mutex},
    thread,
    time::Duration,
};
use crate::mcp_jobs::{Jobs, COMMANDS};
const CAPS: &str = include_str!("../../axiscam/capabilities.json");
const TOOLS: [(&str, &str, Option<&str>); 30] = [
    (
        "project_revision",
        "Read the latest or a specified workpiece revision, or save a new revision with an expected base.",
        None,
    ),
    (
        "start_job",
        "Start CAM with an inline project or an explicit saved revision. Reuse request_id to retry the same input.",
        None,
    ),
    ("get_job", "Return a local CAM job's state, available engine progress, and its result once complete.", None),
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
        "Verify a virtual milling or LinuxCNC XYZC program and return axes, source lines and programmed motion time.",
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
fn call(name: &str, args: &Value) -> Result<Value, String> {
    match name {
        "machining_materials" => axiscam::run("materials", &Value::Null),
        "recommend_cutting_data" => axiscam::run("cutting-data", &args["project"]),
        "stock_history" => axiscam::run("stock-history", &args["project"]),
        "estimate_machining_time" => axiscam::run("estimate-time", &args["project"]),
        "exact_stock" => crate::step::exact_stock(args),
        "import_iges" => crate::step::import(
            None,
            &json!({"step_base64":args["iges_base64"],"source_name":args.get("source_name").and_then(Value::as_str).unwrap_or("model.igs"),"deflection_mm":args.get("deflection_mm").cloned().unwrap_or(json!(0.05))}),
        ),
        "import_step" => crate::step::import(None, args),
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
            let mut result = axiscam::run("post", &args["project"])?;
            if result.get("readback").is_some() {
                return Ok(result);
            }
            result["readback"] = axiscam::run(
                "verify",
                &json!({"project":args["project"],"nc":result["nc"]}),
            )?;
            Ok(result)
        }
        "simulate_nc_stock" => {
            let mut r = axiscam::run("simulate-nc", args)?;
            let cells = r.as_object_mut().unwrap().remove("removed").unwrap();
            r["removed_cells"] = json!(cells.as_array().unwrap().len());
            Ok(r)
        }
        "verify_nc" => axiscam::run("verify", args),
        "replay_rotary_nc" => {
            let mut report = axiscam::run("replay-nc", args)?;
            let data = report.as_object_mut().unwrap();
            let mut plan = data.remove("plan").unwrap();
            data.insert("trace".into(), plan["trace"].take());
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
                let schema=if *name=="exact_stock"{json!({"type":"object","properties":{"project":{"type":"object"},"step":{"type":"integer","minimum":0},"display_mm":{"type":"number","default":0.05}},"required":["project"],"additionalProperties":false})}else if *name=="import_iges"{json!({"type":"object","properties":{"iges_base64":{"type":"string"},"source_name":{"type":"string","default":"model.igs"},"deflection_mm":{"type":"number","default":0.05}},"required":["iges_base64"],"additionalProperties":false})}else if *name=="import_step"{json!({"type":"object","properties":{"step_base64":{"type":"string"},"source_name":{"type":"string","default":"model.step"},"deflection_mm":{"type":"number","default":0.05}},"required":["step_base64"],"additionalProperties":false})}else if *name=="machining_methods"{json!({"type":"object","properties":{"method":{"type":"string","default":""}},"additionalProperties":false})}else if matches!(*name,"verify_nc"|"simulate_nc_stock"|"replay_rotary_nc"){json!({"type":"object","properties":{"project":{"type":"object"},"nc":{"type":"string"}},"required":["project","nc"],"additionalProperties":false})}else{schema};
                let schema = match *name {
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
                        },
                        "required":["request_id","command"],
                        "additionalProperties":false,
                    }),
                    "get_job" | "cancel_job" => json!({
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
                        if name == "start_job" {
                            jobs.start(args)
                        } else {
                            jobs.lookup(&args["job_id"], name == "cancel_job")
                        }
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
    let jobs = Mutex::new(Jobs::default());
    let (shutdown, timer) = mpsc::channel::<()>();
    thread::scope(|scope| {
        let registry = &jobs;
        scope.spawn(move || {
            while let Err(mpsc::RecvTimeoutError::Timeout) = timer.recv_timeout(Duration::from_millis(250)) {
                let Ok(mut jobs) = registry.lock() else { break };
                jobs.archive_finished_jobs();
            }
        });
        let result = serve_requests(&jobs);
        drop(shutdown);
        result
    })
}
