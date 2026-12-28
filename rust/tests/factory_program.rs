//! F07–10. A program is a setup, never a slice of another program's text.
use axiscam::factory_program::run;
use serde_json::json;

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
    fn programs_start_independently_and_transfer_actual_material() {
        let mut input = job();
        let out = run(&input).unwrap();
        let a = &out["programs"][0];
        let b = &out["programs"][1];
        for (program, wcs) in [(a, "G54"), (b, "G55")] {
            let nc = program["nc"].as_str().unwrap();
            assert!(nc.contains(wcs) && nc.contains("T4") && nc.contains("M6"));
            assert_eq!(program["verified"], true);
            assert!(program["stock"]["removed_mm3"].as_f64().unwrap() > 0.);
        }
        assert_eq!(b["stock"]["before_sha256"], a["stock"]["after_sha256"]);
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
    }
}
