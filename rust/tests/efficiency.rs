//! Guard the optimized display path against changes to machining and audit results.
use axiscam::run;
use serde_json::{json, Value};

fn sample(name: &str) -> Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../examples")
        .join(name);
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

#[test]
fn combined_inspection_preserves_both_independent_outputs() {
    for name in [
        "arc.part.json",
        "indexed-side.part.json",
        "xz-sleeve.part.json",
        "xyzc-dual-turn-mill.part.json",
        "xyzc-dual-twin-mill.part.json",
    ] {
        let part = sample(name);
        let inspected = run("inspect-part", &part).unwrap();
        assert_eq!(inspected["plan"], run("plan", &part).unwrap(), "{name}");
        assert_eq!(
            inspected["simulation"],
            run("simulate", &part).unwrap(),
            "{name}"
        );
    }
}

#[test]
fn same_boxes_at_zero_rotation_match_the_general_swept_solver() {
    let mut p = sample("arc.part.json");
    let baseline = run("plan", &p).unwrap();
    assert!(baseline["trace"].as_array().unwrap().len() > 10);
    for scenario in ["clear", "collision", "near", "travel", "stop"] {
        let mut machine = p["machine"].clone();
        if scenario != "stop" {
            machine["near_mm"] = json!(if scenario == "near" { 24.995 } else { 1.0 });
        }
        if scenario == "collision" {
            machine["bodies"][0]["min_mm"] = json!([-60, -60, 5]);
            machine["bodies"][0]["max_mm"] = json!([60, 60, 35]);
        }
        if scenario == "travel" {
            machine["limits"][0] = json!([-1, 1]);
        }
        p["machine"] = machine;
        let fast = run("simulate", &p).unwrap();
        match scenario {
            "collision" => assert!(fast["issues"]
                .as_array()
                .unwrap()
                .iter()
                .any(|h| h["state"] == "collision")),
            "near" => assert!(!fast["coverage"]["near"].as_array().unwrap().is_empty()),
            "travel" => assert!(fast["issues"]
                .as_array()
                .unwrap()
                .iter()
                .any(|h| h["state"] == "overtravel")),
            _ => assert!(fast["issues"].as_array().unwrap().is_empty()),
        }
        // With zero A/C and zero pivot the transformed box is identical.
        // table_ac always exercises the full rotation and subdivision code.
        p["machine"]["bodies"][0]["frame"] = json!("table_ac");
        assert_eq!(fast, run("simulate", &p).unwrap(), "{scenario}");
        p = sample("arc.part.json");
    }
}

#[test]
fn changing_lathe_pitch_reuses_exact_moves_and_invalidates_on_edit() {
    let mut project = sample("lathe-shaft.lathe.json");
    for pitch in [0.1, 0.05, 0.05] {
        let mut req = json!({"project":project,"preview_pitch_mm":pitch,"reuse_preview":true});
        let cached = run("simulate", &req).unwrap();
        req["reuse_preview"] = json!(false);
        assert_eq!(cached, run("simulate", &req).unwrap());
        if pitch == 0.05 {
            project["operations"].as_array_mut().unwrap().pop();
        }
    }
}
