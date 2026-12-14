//! The tool library drives planning, NC replay and the linked kernel.
mod common;
use common::*;
use serde_json::{json, Value};

fn groove(role: &str, r: f64) -> Value {
    let mut p = fixture("arc.part.json");
    p["inspection_stock"] = json!({"min_mm":[0,-4,-6],"max_mm":[8,4,0],"pitch_mm":0.25});
    p["operations"][0]["job"] = job(
        "slot",
        None,
        json!({"length":8,"depth":1,"down":1,"channel":4}),
    );
    match role {
        "bull" => {
            p["tools"][0]["role"] = json!("bull");
            p["tools"][0]["corner_radius_mm"] = json!(r);
        }
        "v" => {
            p["tools"][0]["role"] = json!("v");
            p["tools"][0]["v_angle_deg"] = json!(90);
            p["tools"][0]["tip_radius_mm"] = json!(r);
            p["operations"][0]["job"] =
                job("engrave", None, json!({"width_path":[[-2,0,2],[10,0,2]]}));
        }
        "t_slot" => {
            p["tools"][0]["diameter_mm"] = json!(3);
            p["operations"][0]["job"] = job(
                "slot",
                None,
                json!({"length":8,"channel":3,"depth":4,"down":4}),
            );
            let t = &mut p["tools"][1];
            t["role"] = json!("t_slot");
            t["diameter_mm"] = json!(4);
            t["neck_diameter_mm"] = json!(2);
            t["head_thickness_mm"] = json!(2);
            let finish = job("t_slot", None, json!({"length":8,"neck":1,"head_h":1}));
            p["operations"]
                .as_array_mut()
                .unwrap()
                .push(json!({"id":"finish","tool":"T2","setup":"top","job":finish}));
        }
        _ => unreachable!(),
    }
    p
}

#[test]
fn replay_profiled_grooves() {
    for (role, r) in [("bull", 0.5), ("v", 0.), ("v", 0.2), ("t_slot", 0.)] {
        let p = groove(role, r);
        let plan = ok("plan", &p);
        if role == "v" {
            let z = num(&plan["operations"][0]["plan"]["moves"][1]["xyz"][2]);
            assert!((z + 1. - r * (2_f64.sqrt() - 1.)).abs() < 1e-8);
        } else if role == "t_slot" {
            let params = &plan["operations"][1]["job"]["parameters"];
            assert_eq!(num(&params["neck"]), 2.);
            assert_eq!(num(&params["head_h"]), 2.);
        }
        let replay = ok("replay-nc", &p);
        assert!(!replay["milling_replay"]["events"]
            .as_array()
            .unwrap()
            .is_empty());
    }
    fails("plan", &groove("bull", 2.));
    fails("plan", &groove("v", -0.1));
}

#[test]
fn exact_groove_volumes_and_pre_slot() {
    if !linked_occt() {
        return;
    }
    let corner = 1. - std::f64::consts::FRAC_PI_4;
    for (role, r, area) in [
        ("bull", 0.5, 4. - 0.5 * corner),
        ("v", 0., 1.),
        ("v", 0.2, 1. - 0.04 * corner),
        ("t_slot", 0., 14.),
    ] {
        let result = ok("exact-stock", &json!({"project": groove(role,r)}));
        let removed = num(&result["removed_mm3"]);
        assert!(
            (removed - 8. * area).abs() < 1e-5,
            "{role} R{r} removed {removed}"
        );
    }
    let mut p = groove("t_slot", 0.);
    p["operations"].as_array_mut().unwrap().remove(0);
    assert!(fails("exact-stock", &json!({"project":p})).contains("neck intersects"));
}

#[test]
fn zigzag_retract_is_explicit_and_keeps_legacy_paths() {
    let mut p = job("face", Some("zigzag"), json!({}));
    let old = ok("plan", &p);
    p["zigzag_retract"] = json!(true);
    let lift = ok("plan", &p);
    p["zigzag_retract"] = json!(false);
    let stay = ok("plan", &p);
    assert_eq!(passes(&old).len(), passes(&lift).len());
    assert!(passes(&stay).len() < passes(&lift).len());
}
