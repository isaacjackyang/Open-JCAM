//! F07–10. A program is a setup, never a slice of another program's text.
use axiscam::factory_program::run;
use serde_json::json;

#[test]
fn fixture_layout_respects_active_wcs_allowance_and_rejects_ambiguous_clamps() {
    use axiscam::factory_guard::preview;
    let mut input = json!({"blank":{"kind":"box","width":100,"height":64,"thickness":12,"allowance":1.5,"grip":3,
        "support":{"grip":3,"jawWidth":125,"jawHeight":40,"opening":150,"length":100,"width":5,"height":37}},
        "side":"A","guard":{"jaw_depth_mm":12,"base_thickness_mm":20,"clamps":[
            {"id":"strap","side":"B","min_mm":[-20,30,0],"max_mm":[-10,35,10]}]}});
    let a = preview(&input).unwrap();
    let bodies = a["bodies"].as_array().unwrap();
    assert_eq!(bodies.len(), 5);
    assert_eq!(bodies[0]["min_mm"], json!([-12.5, -13.5, -70.5]));
    assert_eq!(bodies[1]["max_mm"], json!([112.5, -1.5, -10.5]));
    assert_eq!(bodies[3]["max_mm"], json!([100., 3.5, -13.5]));
    input["side"] = json!("B");
    let b = preview(&input).unwrap();
    assert_eq!(b["bodies"].as_array().unwrap().len(), 6);
    assert_eq!(b["bodies"][3]["max_mm"], json!([100., 5., -12.]));
    for (path, value) in [
        ("/side", json!("C")),
        ("/guard/clamps/0/id", json!("jaw-low")),
        ("/guard/clamps/0/min_mm", json!([-1, 2, 3])),
        ("/guard/clamps/0/side", json!("left")),
        ("/guard/jaw_depth_mm", json!(-1)),
        ("/blank/support/height", json!(30)),
    ] {
        let mut invalid = input.clone();
        *invalid.pointer_mut(path).unwrap() = value;
        assert!(preview(&invalid).is_err(), "{path}");
    }
    input["guard"]["warning_mm"] = json!(0);
    assert!(preview(&input).is_err());
}

#[test]
fn invalid_or_empty_jobs_cannot_issue_verified_programs() {
    for input in [
        json!({}),
        json!({"project":{"kind":"part","machine":{"model":"xyz"},"setups":[]}}),
        json!({"project":{"kind":"part","machine":{"model":"xzc"},"setups":[{}]}}),
        json!({"project":{"kind":"part","machine":{"model":"xyz"},"setups":[{}],"dual_channels":[]}}),
    ] {
        assert!(run(&input).is_err());
    }
}

#[cfg(feature = "occt")]
mod common;

#[test]
fn facing_from_positive_stock_top_requires_absolute_clearance() {
    let mut job: serde_json::Value = serde_json::from_str(include_str!(
        "../../acceptance/inputs/methods/face.job.json"
    ))
    .unwrap();
    job["parameters"]["stock_top_mm"] = json!(1.5);
    job["parameters"]["depth"] = json!(1.5);
    let plan = axiscam::run("plan", &job).unwrap();
    let cuts: Vec<_> = plan["moves"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["kind"] == "cut")
        .collect();
    assert!(!cuts.is_empty() && cuts.iter().all(|m| m["xyz"][2].as_f64() == Some(0.)));
    job["parameters"]["safe"] = json!(1.5);
    assert!(axiscam::run("plan", &job)
        .unwrap_err()
        .contains("clearance"));
}

#[cfg(feature = "occt")]
mod native {
    use super::*;
    use crate::common::{cli_in, fixture, Temp};
    use axiscam::factory_scan::scan;
    use serde_json::Value;

    fn job() -> Value {
        let dir = Temp::new();
        let mut cad = cli_in(
            &["import-step", "docs/demos/factory/opposed-blind-holes.step"],
            None,
            Some(dir.path()),
            &[],
        )
        .unwrap();
        assert_eq!(cad["mesh"]["exact_faces"], true);
        cad.as_object_mut().unwrap().remove("mesh");
        let scan = scan(&cad).unwrap();
        let mut part = fixture("arc.part.json");
        part["cad"] = cad;
        part["inspection_stock"] = json!({"min_mm":[0,0,-10],"max_mm":[40,25,0],"pitch_mm":0.5});
        let mut tool = part["tools"][3].clone();
        tool["diameter_mm"] = json!(4);
        tool["point_angle_deg"] = json!(118);
        tool["cutter_type"] = json!("twist_drill");
        part["tools"] = json!([tool]);
        part["setups"] = json!([]);
        part["operations"] = json!([]);
        let drill: Value = serde_json::from_str(include_str!(
            "../../acceptance/inputs/methods/drill.job.json"
        ))
        .unwrap();
        for (i, s) in scan["setups"].as_array().unwrap().iter().enumerate() {
            let h = &s["holes"][0];
            part["setups"].as_array_mut().unwrap().push(json!({"id":s["id"],"wcs":54+i,
                "origin_mm":[i,0,0],"escape":"Z","model_origin_mm":s["model_origin_mm"],"model_axes":s["model_axes"]}));
            let mut op = json!({"id":format!("hole{i}"),"setup":s["id"],"tool":"T4","job":drill,
                "source_sha256":part["cad"]["sha256"],"hole_edges":[h["opening"]]});
            op["job"]["parameters"]["holes"] = json!([[h["x"], h["y"]]]);
            op["job"]["parameters"]["depth"] = json!(3);
            part["operations"].as_array_mut().unwrap().push(op);
        }
        json!({"project":part})
    }

    #[test]
    fn composition_binds_dependencies_and_replays_all_bytes() {
        use axiscam::factory_program::compose;
        let mut input = job();
        let standard = run(&input).unwrap();
        input["extensions"] = json!([]);
        assert_ne!(standard["revision"], compose(&input).unwrap()["revision"]);
        let mut extra = input["project"]["operations"][0].clone();
        for k in ["hole_edges", "source_sha256"] {
            extra.as_object_mut().unwrap().remove(k);
        }
        extra["id"] = json!("P9-001");
        extra["job"]["parameters"]["holes"] = json!([[12, 8]]);
        input["project"]["operations"]
            .as_array_mut()
            .unwrap()
            .insert(1, extra);
        input["extensions"] = json!([{"id":"P9-001","side":"A","tool":"T4","method":"drill","stage":"pilot","feature":"A-F12","dependsOn":[]}]);
        assert!(run(&input).is_err());
        let result = compose(&input).unwrap();
        assert_eq!(result["allowed"], false);
        assert_eq!(
            result["programs"][1]["depends_on"],
            result["programs"][0]["revision"]
        );
        for (key, bad) in [
            ("dependsOn", json!(["P9-001"])),
            ("tool", json!("T3")),
            ("method", json!("tap")),
            ("side", json!("B")),
        ] {
            let mut altered = input.clone();
            altered["extensions"][0][key] = bad;
            assert!(compose(&altered).is_err());
        }
        input["programs"] = result["programs"].clone();
        assert_eq!(compose(&input).unwrap()["revision"], result["revision"]);
        input["programs"][0]["nc"] = json!("M30");
        assert!(compose(&input).is_err());
    }
    #[test]
    fn programs_start_independently_and_transfer_actual_material() {
        let mut input = job();
        let out = run(&input).unwrap();
        let a = &out["programs"][0];
        let b = &out["programs"][1];
        for (program, wcs) in [(a, "G54"), (b, "G55")] {
            let nc = program["nc"].as_str().unwrap();
            assert!(nc.contains(wcs) && nc.contains("T4") && nc.contains("M6"));
            assert_eq!(program["verified"], true);
            assert_eq!(program["timing"]["changes"], 1);
            assert_eq!(program["timing"]["missing"]["tool_change_s"], 1);
            assert!(program["stock"]["removed_mm3"].as_f64().unwrap() > 0.);
        }
        assert_eq!(b["stock"]["before_sha256"], a["stock"]["after_sha256"]);
        assert_eq!(out["strategy"]["timing"]["changes"], 2);
        assert_eq!(out["strategy"]["setups"], 2);
        assert_eq!(b["depends_on"], a["revision"]);
        let stock = &out["stock"];
        let cells = stock["occupied"].as_array().unwrap();
        let occupied = |cell: usize| {
            cells.chunks_exact(2).any(|r| {
                r[0].as_u64().unwrap() <= cell as u64 && (cell as u64) < r[1].as_u64().unwrap()
            })
        };
        for z in 0..20 {
            // Sample near X=12,Y=10 at the two ends and within the 4 mm web.
            if !(6..14).contains(&z) && z != 0 && z != 19 {
                continue;
            }
            assert_eq!(occupied((z * 50 + 20) * 80 + 24), (6..14).contains(&z));
        }
        assert!(out["blockers"].to_string().contains("平底"));
        assert!(out["blockers"].to_string().contains("治具"));
        input["programs"] = out["programs"].clone();
        assert_eq!(run(&input).unwrap()["revision"], out["revision"]);
        for pointer in [
            "/project/tools/0/stickout_mm",
            "/project/setups/0/origin_mm/0",
        ] {
            let mut stale = input.clone();
            *stale.pointer_mut(pointer).unwrap() = json!(19);
            assert!(run(&stale).is_err());
        }
        input["programs"][0]["nc"] = json!("M30");
        assert!(run(&input).unwrap_err().contains("OP10"));
    }

    #[test]
    fn swept_clamps_stop_mid_move_holder_and_shank_without_leaking_nc() {
        for (min, max, which) in [
            // At X6 Y5 the approach passes a 0.1 mm wide clamp. Both
            // endpoints at X0 Y0 and X12 Y10 are clear.
            ([5.95, 4.95, 42.], [6.05, 5.05, 43.], "cutter"),
            ([18., 9., 17.], [19., 11., 20.], "holder"),
            ([14.5, 9., 9.], [15., 11., 10.], "shank"),
        ] {
            let mut p = job();
            if which == "shank" {
                p["project"]["tools"][0]["shank_diameter_mm"] = json!(6);
            }
            p["guard"] = json!({"clamps":[{"id":"strap","side":"A","min_mm":min,"max_mm":max}]});
            let reason = run(&p).unwrap_err();
            assert!(reason.contains("strap"), "{reason}");
            p["diagnostics"] = json!(true);
            let diag = run(&p).unwrap();
            assert_eq!(diag["verified"], false);
            assert!(diag.get("programs").is_none() && diag.get("nc").is_none());
            let event = &diag["guard"]["first"];
            assert_eq!(event["status"], "collision");
            assert_eq!(event["component"], which);
            assert_eq!(event["body"], "strap");
            assert_eq!(event["side"], "A");
            assert_eq!(event["op"], "hole0");
            assert_eq!(event["tool"], "T4");
            assert!(event["nc_line"].as_f64().unwrap() > 0.);
            assert!(event["clearance_mm"].as_f64().unwrap() < 1e-6);
            if which == "cutter" {
                let x = event["tip_mm"][0].as_f64().unwrap();
                assert!(x > 0. && x < 12.);
            }
        }
    }

    #[test]
    fn near_miss_is_local_to_b_and_repositioning_revokes_saved_validation() {
        let mut p = job();
        p["guard"] = json!({"warning_mm":1,"clamps":[{"id":"strap","side":"B","min_mm":[14.5,14,1],"max_mm":[15.,16,2]}]});
        let result = run(&p).unwrap();
        assert_eq!(result["programs"][0]["guard"]["status"], "unknown");
        let guard = &result["programs"][1]["guard"];
        assert_eq!(guard["status"], "near", "{guard}");
        let event = &guard["closest"];
        assert_eq!(event["side"], "B");
        assert_eq!(event["component"], "cutter");
        assert!((event["clearance_mm"].as_f64().unwrap() - 0.5).abs() < 1e-6);
        assert!(result["blockers"].to_string().contains("近接"));
        p["programs"] = result["programs"].clone();
        p["guard"]["clamps"][0]["min_mm"][0] = json!(14.6);
        assert!(run(&p).unwrap_err().contains("版本"));
    }

    #[test]
    fn collision_and_wrong_depth_stop_generation() {
        let mut p = job();
        // Exceed the 3 mm blind-hole depth while staying within T4's 8 mm flute.
        p["project"]["operations"][0]["job"]["parameters"]["depth"] = json!(4);
        let err = run(&p).unwrap_err();
        assert!(err.contains("鑽尖深度"), "{err}");
        let mut q = job();
        q["project"]["machine"]["bodies"][0]["min_mm"] = json!([11, 9, 17]);
        q["project"]["machine"]["bodies"][0]["max_mm"] = json!([13, 11, 20]);
        let err = run(&q).unwrap_err();
        assert!(
            err.contains("vise") && err.contains("holder") && err.contains("sample"),
            "{err}"
        );
        q["diagnostics"] = json!(true);
        let d = run(&q).unwrap();
        assert_eq!(d["verified"], false);
        assert_eq!(d["guard"]["first"]["component"], "holder");
        assert_eq!(d["guard"]["first"]["body"], "vise");
        assert!(d["guard"]["first"]["nc_line"].is_null());
    }
}
