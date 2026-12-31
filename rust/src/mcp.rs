use axiscam::asset_store;
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
use std::sync::Mutex;
use crate::mcp_jobs::Jobs;
use crate::retained_jobs::COMMANDS;
const CAPS: &str = include_str!("../../data/capabilities.json");
const JOB_RESULT_MODES: &[&str] = &["inline", "summary", "assets"];
const TOOLS: &[(&str, &str, Option<&str>)] = &[
    ("factory_scan", "Identify A/B plate holes from a STEP topology. Inspect unresolved geometry before planning.", Some("cad")),
    ("factory_fixture", "Preview local fixture envelopes for a plate setup using request.side, request.blank and request.guard. Geometry only, no clearance verdict.", Some("request")),
    ("factory_program", "Post and verify an ordered XYZ hole project per setup, replaying stock. Pass request.project and optionally request.programs to check supplied NC. Virtual only.", Some("request")),
    ("factory_order", "Evaluate a factory work order. Pass request.order, motion_s, flips, snapshot and optionally previous, measurements and checks. Does not authorize a machine.", Some("request")),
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
        "Return reversible XYZ stock events. Optional playback uses the workbench sampling path. preview_pitch_mm changes only the display grid.",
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
        "Get the ordered part and machine profile contract including dual channels, spindle geometry and mill-turn tool mounting.",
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
        "Verify and replay NC including virtual dual-channel programs. For stock playback set preview_grid [radial, axial] on chuck parts or preview_pitch_mm on milling parts. Check simulation and readback before using results.",
        Some("project"),
    ),
    (
        "replay_gcode",
        "Execute arbitrary 3/4/5-axis G-code (outside CAM or hand edited) on the project's virtual machine; return collisions, overtravel, stock findings and warnings by NC line.",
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
        "inspect_part",
        "Plan and inspect a part, optionally including the full trace. Set summary_only=true for a compact part or standalone lathe diagnostic with project identity, event counts, coverage gaps and optional NC comparison. A completed inspection is not authorization to run a machine.",
        Some("project"),
    ),
    (
        "plan_toolpath",
        "Compute feature, centerline or mesh tool locations, joint angles and synchronized phases.",
        Some("project"),
    ),
    (
        "simulate",
        "Simulate material removal and applicable interference checks. Standalone lathe jobs accept preview_pitch_mm for section resolution. For kind=part use inspect_part to include the plan.",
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
    (
        "postprocess_traced",
        "Post and verify like postprocess, applying measured offsets and lengths from the physical tool library, and keep the project, the NC program, the engine and recipe versions and the planned tool usage in the local revision library. The result adds a trace with the revision number and the project and NC SHA-256.",
        None,
    ),
    (
        "trace_nc",
        "Find the library revisions, post, engine and recipes that produced an NC program. With project, also report what has changed since: geometry, operations, tools or settings.",
        None,
    ),
    (
        "verify_traced",
        "Read a traced NC program back against the revision that produced it and list the tools it calls with their library state. If trace_nc lists multiple matching revisions, specify revision.",
        None,
    ),
    (
        "record_run",
        "Charge a traced NC program's planned cutting minutes to the physical tools after it ran on the machine. For a new run, specify revision if trace_nc lists multiple matching revisions. Repeating a run identifier charges nothing. Use operations to limit an interrupted run to the named operations.",
        None,
    ),
    (
        "tool_library",
        "Read the physical tool library: remaining life, offset number, gauge length and stickout of each measured tool. With update, set fields of tools by id or remove tools first.",
        None,
    ),
    (
        "toolpath_report",
        "Report a feature job's planned toolpath: move counts, cut and rapid length, descents and the steepest descent angle, and where it applies the stock removed, left and gouged, hole, edge or ruled-surface checks, or the ball finishing stock with previous ball operations. A surface project with tool axes returns its tool axis report.",
        None,
    ),
    (
        "import_stl",
        "Import a binary or ASCII STL from base64 or a stored asset (up to 32 MiB) in mm or inch. Small meshes return faces for picking; larger ones are cached by the native mesh engine and return a preview with the cache handle.",
        None,
    ),
    (
        "import_surface_project",
        "Convert an STL (unit mm or inch required), STEP or IGES model, given as base64 or a stored asset, into a standalone ball finishing surface project (ball_parallel) of at most 20000 facets, with the stock top and bottom at the model's highest and lowest points and the other settings from the crown example or a given template. STEP and IGES are tessellated at the chord tolerance.",
        None,
    ),
    (
        "import_lathe",
        "Find the revolved profile of a turned part in an STL (unit mm or inch required), STEP or IGES model, given as base64 or a stored asset: its spindle axis (or the one along x, y or z), the front face, the outside and bore chains as lathe profile points [z, diameter, bulge] with exact lines and arcs from STEP or IGES and lines and arcs fitted to an STL section, and a lathe job (kind lathe) around it with stock, chuck, tools and operations from the shaft example or a given template. Plan, simulate, post and verify the job with plan_toolpath, simulate, postprocess and verify_nc.",
        None,
    ),
    (
        "lathe_schema",
        "Get the two-axis XZ lathe job schema (kind lathe): stock, chuck, revolved profile, inserts, holders, drills and turning operations.",
        None,
    ),
    (
        "import_hypermill",
        "Read a hyperMILL job list from a DWG drawing (R14 to 2000, 2004, or 2010 to 2018) given as base64 or a stored asset: the jobs, their tools and the operations they list, as the workbench imports them.",
        None,
    ),
    (
        "migrate_project",
        "Bring a part, project or job saved by an earlier Open-JCAM release to the current format. Returns the migrated document and the steps applied; a document from a newer release is refused.",
        None,
    ),
    (
        "commission_machine",
        "Check a machine commissioning record: controller identity, axis directions, measured travel, rotary centre probe points, work zero checks, OEM M codes and I/O, measured tool offsets, and dry runs and test cuts of programs from the revision library posted for this machine. Returns each item as pass, fail or missing, the measured machine profile and the tool library update; with save and no failed item, stores the record and updates the machine and tool libraries.",
        None,
    ),
];
fn import_stl(args: &Value) -> Result<Value, String> {
    let inline = args.get("stl_base64").filter(|value| !value.is_null());
    let asset = args.get("asset_sha256").filter(|value| !value.is_null());
    let raw = match (inline, asset) {
        (Some(value), None) => {
            let text = value.as_str().ok_or("invalid STL base64")?;
            if text.len() > 4 * (32usize << 20).div_ceil(3) {
                return Err("STL must contain 1 byte to 32 MiB".into());
            }
            axiscam::stl::base64_decode(text).map_err(|_| "invalid STL base64")?
        }
        (None, Some(value)) => asset_store::read_asset(value.as_str().ok_or("invalid STL asset sha256")?)?,
        _ => return Err("provide exactly one of stl_base64 or asset_sha256".into()),
    };
    let name = match args.get("name") {
        None | Some(Value::Null) => "model.stl",
        Some(name) => name.as_str().ok_or("invalid STL display name")?,
    };
    let mut options = axiscam::bigmesh::Options::default();
    if let Some(unit) = args.get("unit").filter(|value| !value.is_null()) {
        options.unit = unit.as_str().ok_or("STL unit must be mm or inch")?.to_owned();
    }
    if let Some(count) = args.get("preview_triangles").filter(|value| !value.is_null()) {
        options.preview_triangles = count.as_u64().filter(|n| (1000..=2_000_000).contains(n))
            .ok_or("preview triangles must be 1000 to 2000000")? as usize;
    }
    // As import-stl: small meshes keep the inline document, larger ones go to the mesh cache.
    if raw.len() <= axiscam::stl::MAX_BYTES {
        match axiscam::stl::import_bytes(&raw, name, &options.unit) {
            Err(e) if e.starts_with("STL exceeds") => {}
            other => return other,
        }
    }
    let path = std::env::temp_dir().join(format!(
        "open-jcam-mcp-{}-{}.stl",
        std::process::id(),
        axiscam::stl::sha256_hex(&raw)
    ));
    std::fs::write(&path, &raw).map_err(|e| e.to_string())?;
    let report = axiscam::bigmesh::import_file(&path, name, &options);
    let _ = std::fs::remove_file(&path);
    report
}

/// The NC bytes of a request that names inline `nc` text or an `nc_asset_sha256`.
fn nc_bytes(args: &Value) -> Result<Vec<u8>, String> {
    asset_store::nc_text(args).map(String::into_bytes)
}

fn trace_revision(args: &Value) -> Result<Option<i64>, String> {
    args.get("revision")
        .map(|v| v.as_i64().filter(|n| *n > 0).ok_or_else(|| "revision requires a positive integer".to_owned()))
        .transpose()
}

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

fn inspect_part(args: &Value) -> Result<Value, String> {
    let full = args.get("include_trace").map(|v| v.as_bool().ok_or("include_trace must be a boolean"))
        .transpose()?.unwrap_or(false);
    let project = &args["project"];
    let summary = args.get("summary_only").map(|v| v.as_bool().ok_or("summary_only must be a boolean"))
        .transpose()?.unwrap_or(false);
    let has_nc = !args["nc"].is_null() || !args["nc_asset_sha256"].is_null();
    if summary {
        if full { return Err("summary_only cannot include a trace".into()); }
        if !has_nc { return axiscam::run("inspect-summary", project); }
        return axiscam::run("inspect-summary", &json!({"project":project,"nc":asset_store::nc_text(args)?}));
    }
    if has_nc { return Err("optional NC requires summary_only".into()); }
    if project["kind"] != "part" {
        return Err("inspect_part requires kind=part".into());
    }
    let mut report = axiscam::run("inspect-part", project)?;
    if !full {
        // Keep every issue, clearance and schedule. Omit the large per-operation
        // paths, sampled grids and motion rows from the default chat response.
        let plan = &mut report["plan"];
        let count = plan["trace"].as_array().ok_or("missing trace")?.len();
        plan.as_object_mut().unwrap().remove("trace");
        plan["trace_count"] = json!(count);
        for op in plan["operations"].as_array_mut().ok_or("missing operations")? {
            *op = json!({"id":op["id"], "setup":op["setup"], "tool":op["tool"], "method":op["job"]["method"]});
        }
    }
    Ok(report)
}

fn call(name: &str, args: &Value) -> Result<Value, String> {
    match name {
        "factory_scan" => axiscam::run("factory-scan", &args["cad"]),
        "factory_fixture" => axiscam::run("factory-fixture", &args["request"]),
        "factory_program" => axiscam::run("factory-program", &args["request"]),
        "factory_order" => axiscam::run("factory-order", &args["request"]),
        "store_asset" => asset_store::store_encoded(args["data_base64"].as_str().ok_or("missing asset base64")?),
        "get_asset" => asset_store::get_asset(args),
        "machining_materials" => axiscam::run("materials", &Value::Null),
        "recommend_cutting_data" => axiscam::run("cutting-data", &args["project"]),
        "inspect_part" => inspect_part(args),
        "stock_history" => {
            let mut request = json!({"project":args["project"]});
            if let Some(value) = args.get("playback") {
                request["playback"] = json!(value.as_bool().ok_or("playback must be a boolean")?);
            }
            if let Some(pitch) = args.get("preview_pitch_mm") {
                request["preview_pitch_mm"] = pitch.clone();
            }
            axiscam::run("stock-history", &request)
        }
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
        "replay_gcode" => {
            let mut request = json!({"project":args["project"],"nc":asset_store::nc_text(args)?});
            for key in ["setup", "tool", "dialect"] {
                if let Some(value) = args[key].as_str() {
                    request[key] = json!(value);
                }
            }
            let mut report = axiscam::run("replay-gcode", &request)?;
            if !args["include_trace"].as_bool().unwrap_or(false) {
                // The findings and checks without the per-sample motion and stock frames.
                let data = report.as_object_mut().unwrap();
                data.remove("plan");
                if let Some(stock) = data.get_mut("milling_replay") {
                    let events = stock["events"].as_array().map_or(0, Vec::len);
                    let removed: u64 = stock["events"].as_array().into_iter().flatten()
                        .flat_map(|e| e[1].as_array().cloned().unwrap_or_default().chunks(2)
                            .map(|r| r[1].as_u64().unwrap_or(0).saturating_sub(r[0].as_u64().unwrap_or(0))).collect::<Vec<_>>())
                        .sum();
                    *stock = json!({
                        "events": events, "removed_cells": removed, "shape": stock["initial"]["shape"],
                        "bounds_mm": stock["initial"]["bounds_mm"], "rapid_samples": stock["rapid_samples"],
                    });
                }
            }
            Ok(report)
        }
        "verify_nc" | "simulate_nc_stock" | "replay_rotary_nc" => {
            let command = match name {
                "verify_nc" => "verify",
                "simulate_nc_stock" => "simulate-nc",
                _ => "replay-nc",
            };
            let mut request = json!({"project":args["project"],"nc":asset_store::nc_text(args)?});
            let preview = name == "replay_rotary_nc"
                && (args.get("preview_grid").is_some() || args.get("preview_pitch_mm").is_some());
            if preview {
                let project = &args["project"];
                if project["kind"] != "part" {
                    return Err("stock replay settings require kind=part".into());
                }
                let chuck = !project["machine"]["turn_blank"].is_null();
                let (key, other) = if chuck { ("preview_grid", "preview_pitch_mm") }
                    else { ("preview_pitch_mm", "preview_grid") };
                if args.get(other).is_some() {
                    return Err(format!("use only {key} for this stock"));
                }
                request["fine_preview"] = json!(true);
                request[key] = args[key].clone();
            }
            let mut report = axiscam::run(command, &request)?;
            if preview {
                for key in ["chuck_replay_error", "milling_replay_error"] {
                    if let Some(error) = report[key].as_str() { return Err(error.into()); }
                }
                if report.get("chuck_replay").is_none() && report.get("milling_replay").is_none() {
                    return Err("project has no rotary or voxel stock, use stock_history for XYZ".into());
                }
            }
            if args["project"]["kind"] == "lathe" {
                // The lathe readback carries its own replayed simulation.
                return Ok(report);
            }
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
        "postprocess_traced" => {
            let project = args.get("project").filter(|v| v.is_object()).ok_or("missing project")?;
            let store = args.get("store_nc").map(|v| v.as_bool().ok_or("store_nc must be a boolean"))
                .transpose()?.unwrap_or(false);
            let mut result = crate::trace_store::post_traced(project, None)?;
            if result.get("readback").is_none() {
                result["readback"] = axiscam::run("verify", &json!({"project":project,"nc":result["nc"]}))?;
            }
            if store {
                let data = result.as_object_mut().ok_or("missing NC result")?;
                let nc = data.remove("nc").ok_or("missing NC text")?;
                data.insert("nc_asset".into(), asset_store::store_asset(nc.as_str().ok_or("invalid NC text")?.as_bytes())?);
            }
            Ok(result)
        }
        "trace_nc" => {
            let current = args.get("project").filter(|v| !v.is_null());
            crate::trace_store::trace_nc(&nc_bytes(args)?, current)
        }
        "verify_traced" => crate::trace_store::verify_traced(&nc_bytes(args)?, trace_revision(args)?),
        "record_run" => {
            let run = args["run"].as_str().filter(|run| !run.trim().is_empty())
                .ok_or("record_run requires a run identifier")?;
            let operations = match args.get("operations").filter(|v| !v.is_null()) {
                None => None,
                Some(list) => Some(list.as_array().ok_or("operations lists operation names")?.iter()
                    .map(|op| op.as_str().map(str::to_owned).ok_or("operations lists operation names"))
                    .collect::<Result<Vec<_>, _>>()?),
            };
            crate::trace_store::record_run(&nc_bytes(args)?, run, operations, trace_revision(args)?)
        }
        "tool_library" => match args.get("update").filter(|v| !v.is_null()) {
            None => crate::trace_store::read_library(),
            Some(update) => crate::trace_store::update_library(update),
        },
        "toolpath_report" => {
            let mut request = args.clone();
            if let Some(fields) = request.as_object_mut() {
                fields.retain(|_, value| !value.is_null());
            }
            if !request["project"].is_object() {
                return Err("missing project".into());
            }
            axiscam::run("toolpath-report", &request)
        }
        "import_stl" => import_stl(args),
        "import_surface_project" => crate::surface_import::mcp(args),
        "import_lathe" => crate::lathe_cad::mcp(args),
        "lathe_schema" => Ok(serde_json::from_str(axiscam::lathe::SCHEMA).unwrap()),
        "import_hypermill" => {
            let inline = args.get("dwg_base64").filter(|value| !value.is_null());
            let asset = args.get("asset_sha256").filter(|value| !value.is_null());
            let raw = match (inline, asset) {
                (Some(value), None) => {
                    let text = value.as_str().ok_or("invalid DWG base64")?;
                    if text.len() > 4 * (32usize << 20).div_ceil(3) {
                        return Err("DWG must contain 1 byte to 32 MiB".into());
                    }
                    axiscam::stl::base64_decode(text).map_err(|_| "invalid DWG base64")?
                }
                (None, Some(value)) => asset_store::read_asset(value.as_str().ok_or("invalid DWG asset sha256")?)?,
                _ => return Err("provide exactly one of dwg_base64 or asset_sha256".into()),
            };
            let name = match args.get("name") {
                None | Some(Value::Null) => "drawing.dwg",
                Some(name) => name.as_str().ok_or("invalid DWG display name")?,
            };
            axiscam::hypermill::import_bytes(&raw, name)
        }
        "migrate_project" => axiscam::migrate::migrate(args.get("document").filter(|v| v.is_object()).ok_or("missing document")?),
        "commission_machine" => {
            let save = args.get("save").map(|v| v.as_bool().ok_or("save must be a boolean"))
                .transpose()?.unwrap_or(false);
            crate::commission::commission(&args["record"], save)
        }
        "simulate" => {
            if let Some(pitch) = args.get("preview_pitch_mm") {
                if args["project"]["kind"] != "lathe" {
                    return Err("simulate preview_pitch_mm requires kind=lathe".into());
                }
                return axiscam::run("simulate", &json!({"project":args["project"],"preview_pitch_mm":pitch}));
            }
            let mut v = axiscam::run("simulate", &args["project"])?;
            if args["project"]["kind"] == "part" || args["project"]["kind"] == "lathe" {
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
                    "inspect_part" => json!({
                        "type":"object","properties":{"project":{"type":"object"},"include_trace":{"type":"boolean","default":false},
                            "summary_only":{"type":"boolean","default":false},"nc":{"type":"string"},"nc_asset_sha256":{"type":"string"}},
                        "required":["project"],"additionalProperties":false,
                    }),
                    "stock_history" => json!({
                        "type":"object","properties":{"project":{"type":"object"},"playback":{"type":"boolean","default":false},
                            "preview_pitch_mm":{"type":"number","minimum":0.001,"maximum":100}},
                        "required":["project"],"additionalProperties":false,
                    }),
                    "simulate" => json!({
                        "type":"object","properties":{"project":{"type":"object"},
                            "preview_pitch_mm":{"type":"number","minimum":0.0005,"maximum":1}},
                        "required":["project"],"additionalProperties":false,
                    }),
                    "replay_rotary_nc" => json!({
                        "type":"object","properties":{
                            "project":{"type":"object"},"nc":{"type":["string","null"]},
                            "nc_asset_sha256":{"type":["string","null"]},
                            "preview_grid":{"type":"array","minItems":2,"maxItems":2,"items":{"type":"integer","minimum":2,"maximum":256},
                                "description":"[radial, axial] bins with 4 * radial^2 * axial <= 1500000"},
                            "preview_pitch_mm":{"type":"number","minimum":0.001,"maximum":100}
                        },"required":["project"],"additionalProperties":false,
                    }),
                    "verify_nc" | "simulate_nc_stock" => json!({
                        "type":"object","properties":{
                            "project":{"type":"object"},"nc":{"type":["string","null"]},
                            "nc_asset_sha256":{"type":["string","null"]},
                        },"required":["project"],"additionalProperties":false,
                    }),
                    "replay_gcode" => json!({
                        "type":"object","properties":{
                            "project":{"type":"object"},"nc":{"type":["string","null"]},
                            "nc_asset_sha256":{"type":["string","null"]},
                            "setup":{"type":["string","null"]},"tool":{"type":["string","null"]},
                            "dialect":{"type":["string","null"],"enum":["linuxcnc","fanuc","mitsubishi","siemens","grbl",null]},
                            "include_trace":{"type":"boolean","default":false},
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
                    "postprocess_traced" => json!({
                        "type":"object","properties":{"project":{"type":"object"},"store_nc":{"type":"boolean","default":false}},
                        "required":["project"],"additionalProperties":false,
                    }),
                    "trace_nc" => json!({
                        "type":"object","properties":{
                            "nc":{"type":["string","null"]},"nc_asset_sha256":{"type":["string","null"]},
                            "project":{"type":["object","null"]},
                        },"additionalProperties":false,
                    }),
                    "verify_traced" => json!({
                        "type":"object","properties":{
                            "nc":{"type":["string","null"]},"nc_asset_sha256":{"type":["string","null"]},
                            "revision":{"type":"integer","minimum":1},
                        },"additionalProperties":false,
                    }),
                    "record_run" => json!({
                        "type":"object","properties":{
                            "nc":{"type":["string","null"]},"nc_asset_sha256":{"type":["string","null"]},
                            "revision":{"type":"integer","minimum":1},
                            "run":{"type":"string","minLength":1},
                            "operations":{"type":["array","null"],"items":{"type":"string"}},
                        },"required":["run"],"additionalProperties":false,
                    }),
                    "tool_library" => json!({
                        "type":"object","properties":{"update":{"type":["object","null"],"properties":{
                            "set":{"type":"array","items":{"type":"object","properties":{
                                "id":{"type":"string","minLength":1},
                                "remaining_min":{"type":"number","minimum":0,"maximum":100000},
                                "offset":{"type":"integer","minimum":1,"maximum":999},
                                "gauge_length_mm":{"type":"number","exclusiveMinimum":0,"maximum":3000},
                                "stickout_mm":{"type":"number","exclusiveMinimum":0,"maximum":3000},
                            },"required":["id"],"additionalProperties":false}},
                            "remove":{"type":"array","items":{"type":"string"}},
                        },"additionalProperties":false}},
                        "additionalProperties":false,
                    }),
                    "toolpath_report" => json!({
                        "type":"object","properties":{
                            "project":{"type":"object"},
                            "stock_mm":{"type":["number","null"],"minimum":0,"default":0.5},
                            "previous":{"type":["array","null"],"items":{"type":"object"}},
                        },"required":["project"],"additionalProperties":false,
                    }),
                    "import_stl" => json!({
                        "type":"object","properties":{
                            "stl_base64":{"type":["string","null"]},
                            "asset_sha256":{"type":["string","null"]},
                            "name":{"type":"string","default":"model.stl"},
                            "unit":{"type":"string","enum":["mm","inch"],"default":"mm"},
                            "preview_triangles":{"type":"integer","minimum":1000,"maximum":2000000},
                        },"additionalProperties":false,
                    }),
                    "import_surface_project" => json!({
                        "type":"object","properties":{
                            "format":{"type":"string","enum":["stl","step","iges"]},
                            "data_base64":{"type":["string","null"]},
                            "asset_sha256":{"type":["string","null"]},
                            "unit":{"type":["string","null"],"enum":["mm","inch",null]},
                            "deflection_mm":{"type":"number","minimum":0.001,"maximum":1000,"default":0.05},
                            "template":{"type":["object","null"]},
                        },"required":["format"],"additionalProperties":false,
                    }),
                    "import_lathe" => json!({
                        "type":"object","properties":{
                            "format":{"type":"string","enum":["stl","step","iges"]},
                            "data_base64":{"type":["string","null"]},
                            "asset_sha256":{"type":["string","null"]},
                            "name":{"type":["string","null"]},
                            "unit":{"type":["string","null"],"enum":["mm","inch",null]},
                            "axis":{"type":"string","enum":["auto","x","y","z"],"default":"auto"},
                            "front":{"type":"string","enum":["auto","+","-"],"default":"auto"},
                            "tolerance_mm":{"type":"number","minimum":0.0001,"maximum":1,"default":0.002},
                            "template":{"type":["object","null"]},
                        },"required":["format"],"additionalProperties":false,
                    }),
                    "import_hypermill" => json!({
                        "type":"object","properties":{
                            "dwg_base64":{"type":["string","null"]},
                            "asset_sha256":{"type":["string","null"]},
                            "name":{"type":"string","default":"drawing.dwg"},
                        },"additionalProperties":false,
                    }),
                    "migrate_project" => json!({
                        "type":"object","properties":{"document":{"type":"object"}},
                        "required":["document"],"additionalProperties":false,
                    }),
                    "commission_machine" => json!({
                        "type":"object","properties":{
                            "record":{"type":"object"},"save":{"type":"boolean","default":false},
                        },"required":["record"],"additionalProperties":false,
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
