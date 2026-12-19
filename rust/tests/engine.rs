//! Release qualification of the native engine with independent analytic checks; port of the
//! former tests/test_engine.py.

mod common;
use common::*;
use serde_json::{json, Value};

const DIALECTS: [&str; 5] = ["siemens", "fanuc", "mitsubishi", "grbl", "linuxcnc"];

#[test]
fn straight_slot() {
    let job = fixture("slot.project.json");
    let expected = (40.0 * 6.0 + std::f64::consts::PI * 9.0) * 2.0;
    let n = ok("simulate", &job);
    // The 0.1 mm grid gave 536.560 mm³ in both former engines.
    assert_near(num(&n["removed_mm3"]), 536.56, 1e-8);
    assert!((num(&n["removed_mm3"]) / expected - 1.0).abs() < 0.02);
    near_tree(&n["moves"][0]["xyz"], &json!([10, 15, 5]), 0.0);
    near_tree(&n["moves"].as_array().unwrap().last().unwrap()["xyz"], &json!([50, 15, 5]), 0.0);
    assert_eq!(num(&n["grid"]["depth_mm"][0]), 0.0);
}

#[test]
fn overlap_and_allowance() {
    let mut j = fixture("slot.project.json");
    j["setup"]["options"]["entry"] = json!("plunge");
    j["setup"]["options"]["floor_stock"] = json!(0.5);
    let paths = j["paths"].as_array().unwrap().clone();
    let mut doubled = paths.clone();
    doubled.extend(paths);
    doubled.push(json!({"points": [[30, 6], [30, 24]], "depth_mm": 3}));
    j["paths"] = json!(doubled);
    let n = ok("simulate", &j);
    assert_near(num(&n["removed_mm3"]), 689.12, 1e-8);
    let nx = n["grid"]["nx"].as_u64().unwrap() as usize;
    assert_eq!(num(&n["grid"]["depth_mm"][150 * nx + 300]), 2.5);
    assert_eq!(num(&n["grid"]["depth_mm"][150 * nx + 120]), 1.5);
    assert_eq!(n["moves"][2]["kind"], json!("entry"));
}

#[test]
fn reject_invalid_projects() {
    let job = fixture("slot.project.json");
    for (key, value) in [
        ("tool_id", json!("absent")),
        ("stock_mm", json!([11, 10, 1])),
        ("paths", json!([{"points": [[10, 10], [10, 10]], "depth_mm": 2}])),
    ] {
        let mut j = job.clone();
        j[key] = value;
        fails("simulate", &j);
    }
    for options in [
        json!({"entry": "helix"}),
        json!({"entry": "plunge", "ramp_angle": 3}),
        json!({"voxel": 0.001}),
        json!({"floor_stock": 2}),
    ] {
        let mut j = job.clone();
        j["setup"]["options"] = options;
        fails("simulate", &j);
    }
}

#[test]
fn dialect_roundtrip_and_tamper() {
    let job = fixture("slot.project.json");
    for dialect in DIALECTS {
        for unit in ["inch", "mm"] {
            let mut j = job.clone();
            j["setup"]["post"] = json!(dialect);
            j["setup"]["options"]["nc_units"] = json!(unit);
            j["setup"]["options"]["sequence"] = json!("numbered");
            let program = ok("post", &j)["nc"].as_str().unwrap().to_owned();
            assert_eq!(ok("verify", &json!({"project": j, "nc": program}))["moves_checked"], json!(6), "{dialect} {unit}");
            for (from, to) in [("M3 S6000", "M3 S5000"), ("G1 X", "G0 X"), ("M30", "M99"), ("G54", "G55"), ("M5", "")] {
                assert!(program.contains(from), "{dialect} {unit}: {from}");
                let bad = if from == "G1 X" { program.replacen(from, to, 1) } else { program.replace(from, to) };
                fails("verify", &json!({"project": j, "nc": bad}));
            }
        }
    }
}

fn rotate_back(xyzac: &[f64], pivot: &[f64]) -> [f64; 3] {
    let (ar, cr) = (xyzac[3].to_radians(), xyzac[4].to_radians());
    let (x, y, z) = (xyzac[0] - pivot[0], xyzac[1] - pivot[1], xyzac[2] - pivot[2]);
    let v = y * ar.cos() + z * ar.sin();
    let w = -y * ar.sin() + z * ar.cos();
    [x * cr.cos() + v * cr.sin() + pivot[0], -x * cr.sin() + v * cr.cos() + pivot[1], w + pivot[2]]
}

#[test]
fn kinematics_roundtrip() {
    let mut m = fixture("five-axis.motion.json");
    m["pivot_mm"] = json!([1.2, -2, 4.1]);
    let samples = ok("solve", &m)["samples"].as_array().unwrap().clone();
    assert!(!samples.is_empty());
    let pivot = [1.2, -2.0, 4.1];
    for s in samples {
        let q: Vec<f64> = s["xyzac"].as_array().unwrap().iter().map(num).collect();
        // Undo the two rotations on the commanded translation to recover the TCP.
        let tcp = rotate_back(&q, &pivot);
        let tip: Vec<f64> = s["tip_mm"].as_array().unwrap().iter().map(num).collect();
        let d = ((tcp[0] - tip[0]).powi(2) + (tcp[1] - tip[1]).powi(2) + (tcp[2] - tip[2]).powi(2)).sqrt();
        assert!(d < 1e-7, "{d}");
        let (a, c) = (q[3].to_radians(), q[4].to_radians());
        // Tool axis in the work frame for an outer A about X and inner C about Z.
        let axis = [a.sin() * c.sin(), a.sin() * c.cos(), a.cos()];
        let n: Vec<f64> = s["axis"].as_array().unwrap().iter().map(num).collect();
        let d = ((axis[0] - n[0]).powi(2) + (axis[1] - n[1]).powi(2) + (axis[2] - n[2]).powi(2)).sqrt();
        assert!(d < 1e-7, "axis {axis:?} != {n:?}");
    }
}

#[test]
fn index_interlock_and_limits() {
    let mut m = fixture("five-axis.motion.json");
    m["machine"] = json!("xyz_ac");
    m["operation"] = json!("index5");
    fails("solve", &m);
    for p in m["poses"].as_array_mut().unwrap() {
        p["kind"] = json!("position");
    }
    let mut last = m["poses"].as_array().unwrap().last().unwrap().clone();
    last["kind"] = json!("cut");
    last["tip_mm"] = json!([36, 21, 0]);
    m["poses"].as_array_mut().unwrap().push(last);
    let s = ok("solve", &m)["samples"].as_array().unwrap().clone();
    let n = s.len();
    assert_eq!(s[n - 1]["xyzac"].as_array().unwrap()[3..], s[n - 2]["xyzac"].as_array().unwrap()[3..]);
    m["limits"]["X"] = json!([0, 1]);
    fails("solve", &m);
}

#[test]
fn internal_ball_sweep() {
    let mut m = fixture("five-axis.motion.json");
    m["stock"] = json!({"origin_mm": [0, 0, 0], "size_mm": [18, 12, 12], "pitch_mm": 0.2, "ball_diameter_mm": 4});
    m["poses"] = json!([3, 15].map(|x| json!({"kind": "cut", "tip_mm": [x, 6, 3], "axis": [0, 0, 1]})));
    let r = ok("volume", &m);
    let pi = std::f64::consts::PI;
    let analytic = pi * 4.0 * 12.0 + 4.0 * pi * 8.0 / 3.0;
    assert!((num(&r["removed_mm3"]) / analytic - 1.0).abs() < 0.025);
    let dims: Vec<u64> = r["dimensions"].as_array().unwrap().iter().map(|v| v.as_u64().unwrap()).collect();
    let (nx, ny) = (dims[0], dims[1]);
    let removed: Vec<u64> = r["removed"].as_array().unwrap().iter().map(|v| v.as_u64().unwrap()).collect();
    assert!(removed.contains(&((25 * ny + 30) * nx + 45)));
    assert!(!removed.contains(&((55 * ny + 30) * nx + 45)));
    m["poses"][0]["kind"] = json!("position");
    assert!(ok("volume", &m)["position_contact_poses"].as_array().unwrap().contains(&json!(0)));
}

#[test]
fn millturn_interlocks() {
    let mut sequence = fixture("xyzc.sequence.json");
    sequence["machine"] = json!("xz");
    fails("audit", &sequence);
    for model in ["xzc", "xyzc"] {
        sequence["machine"] = json!(model);
        ok("audit", &sequence);
        for skip in [3, 4, 8, 13, 16] {
            let mut bad = sequence.clone();
            bad["events"].as_array_mut().unwrap().remove(skip);
            fails("audit", &bad);
        }
    }
    let mut seq = sequence.clone();
    seq["m_codes"] =
        json!([{"code": "M250", "phase": "idle", "action": "test", "completion": "signal", "signal": "done", "mutex": "fixture"}]);
    seq["events"] = json!([{"action": "begin_aux", "ref": "test"}, {"action": "finish_aux", "ref": "test", "ack": "done"}]);
    ok("audit", &seq);
    seq["events"][1]["ack"] = json!("wrong");
    fails("audit", &seq);
}

#[test]
fn command_json_is_utf8_without_locale_defaults() {
    let data = Temp::new();
    let env = [("LC_ALL", "C"), ("LANG", "C")];
    let catalog = cli_in(&["methods"], None, Some(data.path()), &env).unwrap();
    assert!(catalog.to_string().contains('銑'));
    let mut project = fixture("indexed-side.part.json");
    project["operations"][0]["id"] = json!("銑輪廓");
    let plan = cli_in(&["plan"], Some(&project.to_string()), Some(data.path()), &env).unwrap();
    assert_eq!(plan["operations"][0]["id"], json!("銑輪廓"));
}

fn many_drills(count: usize, prefix: &str) -> Value {
    let mut large = fixture("sloped-plate.part.json");
    let drill = large["operations"].as_array().unwrap().last().unwrap().clone();
    large["operations"] = (0..count)
        .map(|i| {
            let mut d = drill.clone();
            d["id"] = json!(format!("{prefix}{i}"));
            d
        })
        .collect();
    large
}

#[test]
fn mcp_inspection_keeps_full_checks_and_dual_schedule() {
    let data = Temp::new();
    let mut s = Mcp::start(data.path());
    let caps = s.ok("list_capabilities", json!({}));
    assert_eq!(caps["workbench"]["part_inspection"], "inspect_part");
    let part = fixture("xyzc-dual-turn-mill.part.json");
    let full = ok("inspect-part", &part);
    let compact = s.ok("inspect_part", json!({"project":part}));
    assert_eq!(compact["simulation"], full["simulation"]);
    assert_eq!(compact["plan"]["schedule"], full["plan"]["schedule"]);
    assert_eq!(compact["plan"]["operations"][0]["method"], "turn_od");
    assert!(compact["plan"].get("trace").is_none());
    assert_eq!(compact["plan"]["trace_count"], full["plan"]["trace"].as_array().unwrap().len());
    assert_eq!(s.ok("inspect_part", json!({"project":part,"include_trace":true})), full);
    let job = s.ok("start_job", json!({"request_id":"check-dual","command":"inspect-part","project":part}));
    assert_eq!(s.wait_job(job, 30)["result"], full);
    let collision = fixture("sleeve-collision.part.json");
    let report = s.ok("inspect_part", json!({"project":collision}));
    assert!(!report["simulation"]["issues"].as_array().unwrap().is_empty());
    assert!(s.call("postprocess", json!({"project":collision})).is_err());
    assert!(s.call("inspect_part", json!({"project":part,"include_trace":1})).is_err());
}

#[test]
fn mcp_preview_settings_are_checked_for_each_machine() {
    let data = Temp::new();
    let mut s = Mcp::start(data.path());
    let mut arc = fixture("arc.part.json");
    arc["inspection_stock"] = json!({"min_mm":[-10,-10,-4],"max_mm":[10,10,0],"pitch_mm":2});
    let grid = s.ok("stock_history", json!({"project":arc,"preview_pitch_mm":0.5,"playback":true}));
    assert_eq!(grid["cell_mm"], json!([0.5,0.5]));
    assert!(s.call("stock_history", json!({"project":arc,"preview_pitch_mm":0})).is_err());
    let lathe = fixture("lathe-shaft.lathe.json");
    let section = s.ok("simulate", json!({"project":lathe,"preview_pitch_mm":0.05}));
    assert_near(num(&section["simulation"]["playback"]["pitch_mm"]), 0.05, 1e-8);
    assert!(s.call("simulate", json!({"project":arc,"preview_pitch_mm":0.05})).is_err());
    let part = fixture("xyzc-dual-turn-mill.part.json");
    let nc = ok("post", &part)["nc"].clone();
    let replay = s.ok("replay_rotary_nc", json!({"project":part,"nc":nc,"preview_grid":[32,40]}));
    assert_eq!(replay["chuck_replay"]["shape"], json!([64,64,40]));
    assert_eq!(replay["trace"], ok("replay-nc", &json!({"project":part,"nc":nc}))["plan"]["trace"]);
    assert!(s.call("replay_rotary_nc", json!({"project":part,"nc":nc,"preview_grid":[256,256]})).is_err());
    assert!(s.call("replay_rotary_nc", json!({"project":part,"nc":nc,"preview_pitch_mm":0.5})).is_err());
    assert!(s.call("replay_rotary_nc", json!({"project":part,"nc":"invalid","preview_grid":[32,40]})).is_err());
}

#[test]
fn stdio_server_with_a_real_client() {
    let data = Temp::new();
    let mut s = Mcp::start(data.path());
    assert_eq!(s.tools().len(), 50);
    if linked_occt() {
        let file = std::fs::read(root().join("examples/sloped-plate.step")).unwrap();
        let topology = s.ok("import_step", json!({"step_base64": b64(&file), "source_name": "sloped-plate.step"}));
        assert_eq!(topology["faces"].as_array().unwrap().len(), 6);
        let iges = std::fs::read(root().join("examples/open-cylinder.igs")).unwrap();
        let r = s.ok("import_iges", json!({"iges_base64": b64(&iges), "deflection_mm": 0.01}));
        assert_eq!(r["kind"], json!("iges_topology"));
        let digest = s.ok("store_asset", json!({"data_base64": b64(&iges)}))["sha256"].clone();
        let comparison = s.ok(
            "compare_cad_geometry",
            json!({"request": {"previous": r, "current": {"kind": "iges_topology", "sha256": digest, "exchange_asset_sha256": digest}, "faces": ["Face1"]}}),
        );
        assert_eq!(comparison["faces"]["Face1"], json!({"status": "matched", "id": "Face1"}));
        let (c, sn) = (12f64.to_radians().cos(), 12f64.to_radians().sin());
        let prepared = s.ok(
            "prepare_native_face",
            json!({"request": {"asset_sha256": digest, "source_name": "open-cylinder.igs", "face": "Face1", "step": 1.5, "safe": 1,
                    "model_axes": [[1, 0, 0], [0, c, -sn], [0, sn, c]], "model_origin_mm": [0, 0, 12]}}),
        );
        assert_eq!(prepared["job"]["method"], json!("native_ball_uv"));
        s.ok("postprocess", json!({"project": prepared["job"]}));
        let exact = s.ok("exact_stock", json!({"project": fixture("arc.part.json"), "step": 0}));
        assert_near(num(&exact["removed_mm3"]), 0.0, 1e-7);
    }
    assert!(s.call("postprocess", json!({"project": fixture("sleeve-collision.part.json")})).is_err());
    let data_job = fixture("slot.project.json");
    let ac = fixture("freeform.orientation.json");
    let indexed = fixture("indexed-side.part.json");
    let g93 = ok("post", &ac)["nc"].clone();
    let indexed_nc = ok("post", &indexed)["nc"].clone();
    let slot_nc = ok("post", &data_job)["nc"].clone();
    let mut arc_stock = fixture("arc.part.json");
    arc_stock["inspection_stock"] = json!({"min_mm": [-10, -10, -4], "max_mm": [10, 10, 0], "pitch_mm": 2});
    let mut arc_material = fixture("arc.part.json");
    arc_material["material_id"] = json!("7075-T6");
    let calls = vec![
        ("replay_rotary_nc", json!({"project": indexed, "nc": indexed_nc})),
        ("postprocess", json!({"project": ac})),
        ("verify_nc", json!({"project": ac, "nc": g93})),
        ("simulate_nc_stock", json!({"project": ac, "nc": g93})),
        ("list_capabilities", json!({})),
        ("machining_methods", json!({})),
        ("machining_materials", json!({})),
        ("stock_history", json!({"project": arc_stock})),
        ("recommend_cutting_data", json!({"project": arc_material})),
        ("part_schema", json!({})),
        ("estimate_machining_time", json!({"project": fixture("arc.part.json")})),
        ("calibrate_pivot", json!({"measurements": fixture("virtual-pivot.calibration.json")})),
        ("postprocess", json!({"project": fixture("sleeve.part.json")})),
        ("machining_methods", json!({"method": "index5_pocket"})),
        ("machining_methods", json!({"method": "surface_equidistant"})),
        ("plan_toolpath", json!({"project": fixture("equidistant.method.json")})),
        ("plan_toolpath", json!({"project": fixture("turn_thread.method.json")})),
        ("postprocess", json!({"project": fixture("poly_pocket.method.json")})),
        ("simulate", json!({"project": fixture("zrough.method.json")})),
        ("project_schema", json!({})),
        ("surface_schema", json!({})),
        ("surface_motion_schema", json!({})),
        ("plan_surface_motion", json!({"project": fixture("freeform.orientation.json")})),
        ("plan_toolpath", json!({"project": fixture("crown.surface.json")})),
        ("simulate", json!({"project": fixture("crown.surface.json")})),
        ("postprocess", json!({"project": fixture("crown.surface.json")})),
        ("plan_toolpath", json!({"project": data_job})),
        ("simulate", json!({"project": data_job})),
        ("postprocess", json!({"project": data_job})),
        ("verify_nc", json!({"project": data_job, "nc": slot_nc})),
        ("simulate_ball_stock", json!({"motion": fixture("five-axis.motion.json")})),
        ("table_motion_schema", json!({})),
        ("solve_table_motion", json!({"motion": fixture("five-axis.motion.json")})),
        ("millturn_schema", json!({})),
        ("audit_millturn", json!({"sequence": fixture("xyzc.sequence.json")})),
    ];
    for (name, params) in calls {
        let result = s.ok(name, params.clone());
        if name == "simulate" {
            let project = &params["project"];
            if project.get("strategy") == Some(&json!("ball_parallel")) {
                assert_eq!(num(&result["max_gouge_mm"]), 0.0);
                assert!(result.get("target_z_mm").is_none());
            } else if project.get("method").is_some() {
                assert!(num(&result["removed_mm3"]) > 0.0);
                assert!(result.get("stock_grid").is_some());
            } else {
                assert_near(num(&result["removed_mm3"]), 536.56, 1e-5);
            }
        }
    }
    assert!(s.call("simulate", json!({"project": {}})).is_err());

    let request = json!({"request_id": "slot-test", "command": "simulate", "project": data_job});
    let job = s.ok("start_job", request.clone());
    assert_eq!(s.ok("start_job", request.clone())["job_id"], job["job_id"]);
    let mut changed = request.clone();
    changed["command"] = json!("plan");
    assert!(s.call("start_job", changed).unwrap_err().contains("JOB_REQUEST_CONFLICT"));
    let job = s.wait_job(job, 20);
    assert_eq!(job["state"], json!("completed"), "{}", short(&job));
    assert_near(num(&job["result"]["removed_mm3"]), 536.56, 1e-5);
    assert_eq!(s.ok("cancel_job", json!({"job_id": job["job_id"]})), job);

    s.ok("start_job", json!({"request_id": "cancel-test", "command": "plan", "project": many_drills(64, "drill-")}));
    let cancelled = s.ok("cancel_job", json!({"job_id": "cancel-test"}));
    assert_eq!(cancelled["state"], json!("cancelled"), "{}", short(&cancelled));
    assert!(cancelled.get("result").is_none());
    assert_eq!(s.ok("get_job", json!({"job_id": "cancel-test"})), cancelled);

    let saved = s.ok("project_revision", json!({"project_id": "fixture-part", "expected_revision": 0, "project": indexed}));
    assert_eq!(saved["revision"], json!(1));
    assert_eq!(s.ok("project_revision", json!({"project_id": "fixture-part"})), saved);
    assert_eq!(s.ok("project_revision", json!({"project_id": "fixture-part", "revision_number": 1})), saved);
    let pinned = json!({"project_id": "fixture-part", "revision_number": 1});
    let request = json!({"request_id": "pinned-post", "command": "post", "revision": pinned});
    let job = s.ok("start_job", request.clone());
    assert_eq!(job["source_revision"], pinned);
    let mut updated = indexed.clone();
    updated["operations"][0]["id"] = json!("changed-id");
    s.ok("project_revision", json!({"project_id": "fixture-part", "expected_revision": 1, "project": updated}));
    let job = s.wait_job(job, 20);
    assert_eq!(job["state"], json!("completed"), "{}", short(&job));
    assert_eq!(job["source_revision"], pinned);
    // Posting now ends with an audit of the rounded, read-back NC positions.
    assert_eq!(job["progress"], json!({"stage": "audit", "done": 1, "total": 1, "fraction": 1.0}));
    let mapping = job["result"]["readback"]["source_map"].as_array().unwrap();
    assert!(mapping.iter().any(|e| e["op"] == indexed["operations"][0]["id"]));
    assert!(!mapping.iter().any(|e| e["op"] == "changed-id"));
    assert_eq!(s.ok("start_job", request.clone()), job);
    let mut other = request.clone();
    other["revision"]["revision_number"] = json!(2);
    assert!(s.call("start_job", other).unwrap_err().contains("JOB_REQUEST_CONFLICT"));
    let mut inline = request.clone();
    inline["project"] = indexed.clone();
    let mut partial = request.clone();
    partial["revision"] = json!({"project_id": "fixture-part"});
    let mut missing = request.clone();
    missing["revision"]["revision_number"] = json!(999);
    for invalid in [inline, partial, missing] {
        assert!(s.call("start_job", invalid).is_err());
    }
}

#[test]
fn asset_references_are_shared_by_cli_and_mcp() {
    let data = Temp::new();
    let raw = std::fs::read(root().join("examples/sloped-plate.step")).unwrap();
    let cad = cli_in(&["asset-put", "examples/sloped-plate.step"], None, Some(data.path()), &[]).unwrap();
    assert_eq!(cad, json!({"sha256": sha256_hex(&raw), "size_bytes": raw.len()}));
    let mut s = Mcp::start(data.path());
    assert_eq!(s.ok("store_asset", json!({"data_base64": b64(&raw)})), cad);
    let chunk = s.ok("get_asset", json!({"sha256": cad["sha256"], "offset": 3, "max_bytes": 11}));
    assert_eq!(b64_decode(chunk["data_base64"].as_str().unwrap()), raw[3..14]);
    assert_eq!(chunk["next_offset"], json!(14));
    let eof = s.ok("get_asset", json!({"sha256": cad["sha256"], "offset": raw.len()}));
    assert_eq!(eof["next_offset"], Value::Null);
    assert_eq!(eof["data_base64"], json!(""));
    for (digest, offset) in [(json!("../bad"), 0), (cad["sha256"].clone(), raw.len() + 1)] {
        assert!(s.call("get_asset", json!({"sha256": digest, "offset": offset})).is_err());
    }

    let part = fixture("arc.part.json");
    let draft = s.ok("postprocess", json!({"project": part, "store_nc": true}));
    let reference = draft["nc_asset"].clone();
    assert!(draft.get("nc").is_none());
    let code = ok("post", &part)["nc"].as_str().unwrap().to_owned();
    assert_eq!(reference, json!({"sha256": sha256_hex(code.as_bytes()), "size_bytes": code.len()}));
    let request = json!({"project": part, "nc_asset_sha256": reference["sha256"]});
    assert_eq!(s.ok("verify_nc", request.clone()), draft["readback"]);
    let timeline = s.ok("replay_rotary_nc", request.clone());
    assert_eq!(timeline["readback"], draft["readback"]);
    let readback = cli_in(
        &["verify", "examples/arc.part.json", "--nc-asset", reference["sha256"].as_str().unwrap()],
        None,
        Some(data.path()),
        &[],
    )
    .unwrap();
    assert_eq!(readback, draft["readback"]);

    if linked_occt() {
        let step = json!({"asset_sha256": cad["sha256"], "source_name": "sloped-plate.step"});
        let topology = s.ok("import_step", step);
        assert!(topology.get("exchange_base64").is_none());
        assert_eq!(topology["exchange_asset_sha256"], cad["sha256"]);
        let mut project = fixture("sloped-plate.part.json");
        project["cad"] = topology;
        let exact = s.ok("exact_stock", json!({"project": project, "step": 0}));
        assert_near(num(&exact["removed_mm3"]), 0.0, 1e-7);
        let iges = std::fs::read(root().join("examples/open-cylinder.igs")).unwrap();
        let asset = s.ok("store_asset", json!({"data_base64": b64(&iges)}));
        let parsed = s.ok("import_iges", json!({"asset_sha256": asset["sha256"], "source_name": "open-cylinder.igs"}));
        assert_eq!(parsed["kind"], json!("iges_topology"));
    }

    std::fs::write(data.path().join("assets").join(format!("{}.bin", reference["sha256"].as_str().unwrap())), b"changed").unwrap();
    assert!(s.call("verify_nc", request).unwrap_err().contains("does not match its content"));
}

#[test]
fn retained_jobs_reopen_in_a_new_mcp_service() {
    let data = Temp::new();
    let project = fixture("indexed-side.part.json");
    let revision = json!({"project_id": "retained", "revision_number": 1});
    let request = json!({"request_id": "post-1", "command": "post", "revision": revision, "retain": true});
    let completed = {
        let mut s = Mcp::start(data.path());
        s.ok("project_revision", json!({"project_id": "retained", "expected_revision": 0, "project": project}));
        let started = s.ok("start_job", request.clone());
        assert!(started["job_id"].as_str().unwrap().starts_with("saved-job-"));
        wait_for(&data.path().join("jobs").join(format!("{}.json", started["job_id"].as_str().unwrap())), 20);
        assert_eq!(s.ok("start_job", request.clone())["job_id"], started["job_id"]);
        let completed = s.ok("get_job", json!({"job_id": started["job_id"]}));
        assert_eq!(completed["state"], json!("completed"));
        assert_eq!(completed["engine"], json!("rust"));
        assert_eq!(completed["source_revision"], revision);
        assert!(completed["result"].get("nc").is_some());
        assert!(s
            .call("start_job", json!({"request_id": "inline", "command": "plan", "project": project, "retain": true}))
            .is_err());
        completed
    };
    let (failed, cancelled) = {
        let mut s = Mcp::start(data.path());
        let handle = json!({"job_id": completed["job_id"]});
        assert_eq!(s.ok("get_job", handle.clone()), completed);
        assert_eq!(s.ok("cancel_job", handle), completed);
        s.ok(
            "project_revision",
            json!({"project_id": "retained", "expected_revision": 1, "project": fixture("sleeve-collision.part.json")}),
        );
        let mut second = request.clone();
        second["request_id"] = json!("post-2");
        second["revision"]["revision_number"] = json!(2);
        let failing = s.ok("start_job", second);
        wait_for(&data.path().join("jobs").join(format!("{}.json", failing["job_id"].as_str().unwrap())), 20);
        let failed = s.ok("get_job", json!({"job_id": failing["job_id"]}));
        assert_eq!(failed["state"], json!("failed"));
        assert_eq!(failed["engine"], json!("rust"));
        assert!(failed["error"].as_str().unwrap().contains("collision"));
        assert!(failed.get("result").is_none());
        s.ok("project_revision", json!({"project_id": "retained", "expected_revision": 2, "project": many_drills(64, "drill-")}));
        let mut third = request.clone();
        third["request_id"] = json!("cancel-3");
        third["command"] = json!("plan");
        third["revision"]["revision_number"] = json!(3);
        let pending = s.ok("start_job", third);
        let cancelled = s.ok("cancel_job", json!({"job_id": pending["job_id"]}));
        assert_eq!(cancelled["state"], json!("cancelled"));
        assert!(cancelled.get("result").is_none());
        (failed, cancelled)
    };
    let mut s = Mcp::start(data.path());
    for job in [&failed, &completed, &cancelled] {
        assert_eq!(&s.ok("get_job", json!({"job_id": job["job_id"]})), job);
    }
    drop(s);
    let saved = std::fs::read_dir(data.path().join("jobs"))
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with("saved-job-") && e.file_name().to_string_lossy().ends_with(".json"))
        .count();
    assert_eq!(saved, 3);
}

#[test]
fn running_retained_jobs_survive_restart_and_recover_a_lost_worker() {
    let data = Temp::new();
    let project = many_drills(96, "Hole-");
    let source = json!({"project_id": "session-restart", "revision_number": 1});
    let request = json!({"command": "plan", "retain": true, "revision": source});
    for index in 0..2 {
        let mut job_request = request.clone();
        job_request["request_id"] = json!(format!("restart-{index}"));
        let started = {
            let mut s = Mcp::start(data.path());
            if index == 0 {
                s.ok("project_revision", json!({"project_id": "session-restart", "expected_revision": 0, "project": project}));
            }
            let started = s.ok("start_job", job_request.clone());
            assert_eq!(started["state"], json!("running"));
            assert_eq!(started["engine"], json!("rust"));
            started
        };
        let target = data.path().join("jobs").join(format!("{}.json", started["job_id"].as_str().unwrap()));
        if !cfg!(windows) {
            // Detached workers finish without a running MCP service.
            wait_for(&target, 30);
        }
        let mut s = Mcp::start(data.path());
        let retried = s.ok("start_job", job_request.clone());
        assert_eq!(retried["job_id"], started["job_id"]);
        let retried = s.wait_job(retried, 30);
        assert_eq!(retried["state"], json!("completed"));
        assert_eq!(retried["source_revision"], source);
        assert_eq!(retried["result"]["operations"].as_array().unwrap().len(), 96);
        let mut conflict = job_request.clone();
        conflict["command"] = json!("post");
        assert!(s.call("start_job", conflict).unwrap_err().contains("JOB_REQUEST_CONFLICT"));
    }
    if cfg!(windows) {
        return;
    }
    let handle = {
        let mut s = Mcp::start(data.path());
        let mut lost = request.clone();
        lost["request_id"] = json!("lost-worker");
        let started = s.ok("start_job", lost);
        let id = started["job_id"].as_str().unwrap().to_owned();
        let jobs = data.path().join("jobs");
        let attempt = jobs.join("pending").join(&id).join("attempt.json");
        wait_for(&attempt, 30);
        let log: Value = serde_json::from_slice(&std::fs::read(&attempt).unwrap()).unwrap();
        // The test owns this detached process group and its calculation process.
        let pid = log["log"].as_str().unwrap().split('-').nth(1).unwrap().to_owned();
        std::process::Command::new("kill").args(["-KILL", &format!("-{pid}")]).status().unwrap();
        assert!(!jobs.join(format!("{id}.json")).exists());
        json!({"job_id": id})
    };
    let mut s = Mcp::start(data.path());
    let first = s.ok("get_job", handle);
    let recovered = s.wait_job(first, 30);
    assert_eq!(recovered["state"], json!("completed"));
    assert_eq!(recovered["engine"], json!("rust"));
    assert_eq!(recovered["source_revision"], source);
    assert_eq!(recovered["result"]["operations"].as_array().unwrap().len(), 96);
}

#[test]
fn mcp_job_assets_reassemble_in_another_service() {
    let data = Temp::new();
    let mut project = fixture("indexed-side.part.json");
    project["operations"][0]["id"] = json!("銑輪廓");
    let mut engine = Mcp::start(data.path());
    let mut other = Mcp::start(data.path());
    let request = json!({"request_id": "plan-assets", "command": "plan", "project": project});
    let started = engine.ok("start_job", request.clone());
    let handle = json!({"job_id": started["job_id"], "result_mode": "summary"});
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    let summary = loop {
        let summary = engine.ok("get_job", handle.clone());
        if summary["state"] != "running" {
            break summary;
        }
        assert!(std::time::Instant::now() < deadline);
        std::thread::sleep(std::time::Duration::from_millis(20));
    };
    assert_eq!(summary["state"], json!("completed"));
    assert!(summary.get("result").is_none());
    let mut assets = request.clone();
    assets["result_mode"] = json!("assets");
    let completed = engine.ok("start_job", assets);
    assert!(completed.get("result").is_none());
    let manifest = &completed["result_assets"];
    assert_eq!(manifest["media_type"], json!("application/json"));
    let mut data_bytes = Vec::new();
    for item in manifest["assets"].as_array().unwrap() {
        let mut payload = Vec::new();
        let mut offset = json!(0);
        while !offset.is_null() {
            let chunk = other.ok("get_asset", json!({"sha256": item["sha256"], "offset": offset, "max_bytes": 1024}));
            payload.extend(b64_decode(chunk["data_base64"].as_str().unwrap()));
            offset = chunk["next_offset"].clone();
        }
        assert_eq!(payload.len() as u64, item["size_bytes"].as_u64().unwrap());
        assert_eq!(json!(sha256_hex(&payload)), item["sha256"]);
        data_bytes.extend(payload);
    }
    assert_eq!(data_bytes.len() as u64, manifest["size_bytes"].as_u64().unwrap());
    let inline = engine.ok("get_job", json!({"job_id": started["job_id"]}));
    assert_eq!(serde_json::from_slice::<Value>(&data_bytes).unwrap(), inline["result"]);
    assert!(String::from_utf8(data_bytes).unwrap().contains("銑輪廓"));
}

#[test]
fn project_revisions_have_one_winner() {
    let data = Temp::new();
    let project = fixture("indexed-side.part.json");
    let invoke = |request: Value| {
        let mut r = json!({"project_id": "workpiece-a"});
        r.as_object_mut().unwrap().extend(request.as_object().unwrap().clone());
        cli_in(&["project-revision"], Some(&r.to_string()), Some(data.path()), &[])
    };
    let initial = invoke(json!({"expected_revision": 0, "project": project})).unwrap();
    assert_eq!(invoke(json!({})).unwrap(), initial);
    // Concurrent saves based on the same revision must have one winner.
    let path = data.path().to_path_buf();
    let children: Vec<_> = ["first", "second"]
        .into_iter()
        .map(|name| {
            let mut snapshot = project.clone();
            snapshot["name"] = json!(name);
            let request = json!({"project_id": "workpiece-a", "project": snapshot, "expected_revision": 1}).to_string();
            let path = path.clone();
            std::thread::spawn(move || cli_in(&["project-revision"], Some(&request), Some(&path), &[]))
        })
        .collect();
    let results: Vec<_> = children.into_iter().map(|c| c.join().unwrap()).collect();
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    assert!(results.iter().any(|r| r.as_ref().is_err_and(|e| e.contains("REVISION_CONFLICT"))));
    assert_eq!(invoke(json!({"revision_number": 1})).unwrap()["project"], project);
    assert_eq!(invoke(json!({})).unwrap()["revision"], json!(2));
}

#[test]
fn mcp_traces_revisions_reports_toolpaths_and_imports_stl() {
    // The revision library, toolpath report and STL import over MCP give what the CLI gives.
    let data = Temp::new();
    let mut s = Mcp::start(data.path());
    let text = std::fs::read_to_string(root().join("acceptance/inputs/project/magazine.part.json")).unwrap();
    let project: Value = serde_json::from_str(&text).unwrap();
    let posted = s.ok("postprocess_traced", json!({"project": project}));
    assert_eq!(posted["trace"]["revision"], json!(1));
    assert!(posted["readback"].is_object());
    let nc = posted["nc"].as_str().unwrap().to_owned();
    assert_eq!(posted["trace"]["nc_sha256"], json!(sha256_hex(nc.as_bytes())));
    // The same project is the same revision; the stored NC asset is the same program.
    let stored = s.ok("postprocess_traced", json!({"project": project, "store_nc": true}));
    assert_eq!(stored["trace"]["revision"], json!(1));
    assert!(stored.get("nc").is_none());
    let digest = stored["nc_asset"]["sha256"].clone();
    assert_eq!(digest, posted["trace"]["nc_sha256"]);
    let traced = s.ok("trace_nc", json!({"nc_asset_sha256": digest}));
    assert_eq!(traced["matches"][0]["revision"], json!(1));
    let mut changed = project.clone();
    changed["operations"][0]["job"]["feed_mm_min"] = json!(123);
    let stale = s.ok("trace_nc", json!({"nc": nc, "project": changed}));
    assert_eq!(stale["matches"][0]["current"]["stale"], json!(true));
    let fresh = s.ok("trace_nc", json!({"nc": nc, "project": project}));
    assert_eq!(fresh["matches"][0]["current"]["stale"], json!(false));
    assert!(s.call("trace_nc", json!({"nc": nc, "nc_asset_sha256": digest})).unwrap_err().contains("exactly one"));
    let verified = s.ok("verify_traced", json!({"nc": nc}));
    assert_eq!(verified["trace"]["revision"], json!(1));
    // A run charges once per identifier; the library shows the charge.
    let first = s.ok("record_run", json!({"nc": nc, "run": "shift-1"}));
    assert_eq!(first["repeated"], json!(false));
    let again = s.ok("record_run", json!({"nc_asset_sha256": digest, "run": "shift-1"}));
    assert_eq!(again["repeated"], json!(true));
    assert!(s.call("record_run", json!({"nc": nc, "run": " "})).is_err());
    let library = s.ok("tool_library", json!({}));
    let charged = first["charged"].as_array().unwrap();
    assert!(!charged.is_empty());
    let tool = charged[0]["tool"].as_str().unwrap().to_owned();
    let entry = |library: &Value| library["tools"].as_array().unwrap().iter().find(|t| t["id"] == tool.as_str()).cloned().unwrap();
    assert!(entry(&library)["remaining_min"].is_number());
    let updated = s.ok("tool_library", json!({"update": {"set": [{"id": tool, "gauge_length_mm": 101.5}]}}));
    assert_eq!(entry(&updated)["gauge_length_mm"], json!(101.5));
    assert!(s.call("tool_library", json!({"update": {"set": [{"id": tool, "colour": 1}]}})).is_err());
    let cli_library = cli_in(&["tool-library"], None, Some(data.path()), &[]).unwrap();
    assert_eq!(cli_library, s.ok("tool_library", json!({})));

    // The toolpath report, direct and as a job.
    let job = fixture("poly_pocket.method.json");
    let report = s.ok("toolpath_report", json!({"project": job, "stock_mm": null}));
    assert_eq!(report, ok("toolpath-report", &job));
    assert!(report["cut_length_mm"].as_f64().unwrap() > 0.0);
    let started = s.ok("start_job", json!({"request_id": "report-1", "command": "toolpath-report", "project": job}));
    let finished = s.wait_job(started, 60);
    assert_eq!(finished["state"], json!("completed"));
    assert_eq!(finished["result"], report);
    assert!(s.call("toolpath_report", json!({})).unwrap_err().contains("missing project"));

    // STL: a small mesh inline and from an asset, and a large one through the mesh cache.
    let crown = std::fs::read(root().join("examples/crown.stl")).unwrap();
    let inline = s.ok("import_stl", json!({"stl_base64": b64(&crown), "name": "crown.stl"}));
    let asset = s.ok("store_asset", json!({"data_base64": b64(&crown)}))["sha256"].clone();
    assert_eq!(s.ok("import_stl", json!({"asset_sha256": asset, "name": "crown.stl"})), inline);
    let path = root().join("examples/crown.stl");
    assert_eq!(cli_in(&["import-stl", path.to_str().unwrap()], None, Some(data.path()), &[]).unwrap(), inline);
    let inch = s.ok("import_stl", json!({"stl_base64": b64(&crown), "name": "crown.stl", "unit": "inch"}));
    assert_ne!(inch, inline);
    assert!(s.call("import_stl", json!({"stl_base64": b64(&crown), "unit": "cm"})).unwrap_err().contains("mm or inch"));
    assert!(s.call("import_stl", json!({})).unwrap_err().contains("exactly one"));
    let large = std::fs::read(root().join("examples/TEST.stl")).unwrap();
    let asset = s.ok("store_asset", json!({"data_base64": b64(&large)}))["sha256"].clone();
    let cached = s.ok("import_stl", json!({"asset_sha256": asset, "name": "TEST.stl"}));
    assert!(cached["mesh"]["cache"].is_string(), "a large mesh is cached");
    assert!(inline["mesh"]["cache"].is_null(), "a small mesh stays inline");
    let path = root().join("examples/TEST.stl");
    assert_eq!(cli_in(&["import-stl", path.to_str().unwrap()], None, Some(data.path()), &[]).unwrap(), cached);
}

#[test]
fn mcp_imports_hypermill_jobs_and_migrates_projects_like_the_cli() {
    let data = Temp::new();
    let mut s = Mcp::start(data.path());
    let path = root().join("tests/browser/fixtures/jobs.dwg");
    let dwg = std::fs::read(&path).unwrap();
    let cli = cli_in(&["import-hypermill", path.to_str().unwrap()], None, Some(data.path()), &[]).unwrap();
    let inline = s.ok("import_hypermill", json!({"dwg_base64": b64(&dwg), "name": "jobs.dwg"}));
    assert_eq!(inline, cli);
    let asset = s.ok("store_asset", json!({"data_base64": b64(&dwg)}))["sha256"].clone();
    assert_eq!(s.ok("import_hypermill", json!({"asset_sha256": asset, "name": "jobs.dwg"})), cli);
    assert!(s.call("import_hypermill", json!({"dwg_base64": b64(b"not a drawing")})).unwrap_err().contains("not a supported DWG"));
    assert!(s.call("import_hypermill", json!({})).unwrap_err().contains("exactly one"));

    // The migration cases keep the saved document under "document".
    let saved = |name: &str| -> Value {
        let text = std::fs::read_to_string(root().join("acceptance/migrations").join(name)).unwrap();
        serde_json::from_str::<Value>(&text).unwrap()["document"].clone()
    };
    for name in ["thread-mill-sections-external.json", "thread-mill-sections-internal.json"] {
        let doc = saved(name);
        let path = data.path().join("saved.json");
        std::fs::write(&path, doc.to_string()).unwrap();
        let cli = cli_in(&["migrate", path.to_str().unwrap()], None, Some(data.path()), &[]).unwrap();
        let migrated = s.ok("migrate_project", json!({"document": doc}));
        assert_eq!(migrated, cli, "{name}");
        assert_ne!(migrated["document"], doc, "{name} was migrated");
    }
    let mut newer = saved("thread-mill-sections-external.json");
    newer["version"] = json!(99);
    assert!(s.call("migrate_project", json!({"document": newer})).unwrap_err().contains("newer Open-JCAM"));
    assert!(s.call("migrate_project", json!({})).unwrap_err().contains("missing document"));
}
