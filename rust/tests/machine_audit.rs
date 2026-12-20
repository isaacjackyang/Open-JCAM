//! Virtual OEM handshakes, coverage and changer movement are part of the export gate.
mod common;
use common::*;
use serde_json::{json, Value};

fn changer() -> Value {
    json!({"min_mm":[-1,-1,-1],"max_mm":[1,1,1],
           "path_mm":[[0,12,-5],[100,12,-5],[0,12,-5]], "segment_s":[5,2], "bodies":["vise"]})
}

#[test]
fn arm_contact_between_clear_endpoints_blocks_nc_and_locates_first_contact() {
    let mut p = fixture("arc.part.json");
    p["machine"]["tool_changer"] = changer();
    let sim = ok("simulate", &p);
    let hit = &sim["issues"][0];
    assert_eq!(hit["state"], "changer_contact", "{sim}");
    assert_eq!(hit["pair"], json!(["tool_changer", "vise"]));
    assert_eq!(hit["sample"], 0);
    assert_eq!(hit["segment"], 1);
    assert!((hit["offset_s"].as_f64().unwrap() - 2.2).abs() < 1e-5);
    assert_eq!(
        sim["coverage"]["machine_audit"]["tool_changer"]["changes"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert!(fails("post", &p).contains("changer_contact"));
    let summary = ok("inspect-summary", &p);
    assert_eq!(summary["verdict"], "collision");
    assert_eq!(summary["events"]["first"]["line"], hit["line"]);
    p["machine"]["tool_changer"]["path_mm"] = json!([[0, 12, 2], [100, 12, 2], [0, 12, 2]]);
    p["machine"]["near_mm"] = json!(1.5);
    let clear = ok("simulate", &p);
    assert_eq!(clear["issues"], json!([]));
    assert_eq!(
        clear["coverage"]["machine_audit"]["tool_changer"]["near"][0]["pair"][1],
        "vise"
    );
    ok("post", &p);
}

#[test]
fn change_count_uses_controller_actions_and_the_parked_machine_frame() {
    let mut p = fixture("arc.part.json");
    p["machine"]["tool_changer"] = changer();
    p["machine"]["park"][0] = json!(100); // C-frame table moves to X=-55..-35.
    let mut second = p["operations"][0].clone();
    second["id"] = json!("finish");
    p["operations"].as_array_mut().unwrap().push(second);
    let sim = ok("simulate", &p);
    assert_eq!(sim["issues"], json!([]));
    assert_eq!(
        sim["coverage"]["machine_audit"]["tool_changer"]["total_s"],
        7.
    );
    p["operations"][1]["tool"] = json!("T2");
    let sim = ok("simulate", &p);
    assert_eq!(
        sim["coverage"]["machine_audit"]["tool_changer"]["total_s"],
        14.
    );
    assert_eq!(
        sim["coverage"]["machine_audit"]["tool_changer"]["changes"][1]["op"],
        "finish"
    );
}

#[test]
fn pair_matrix_counts_tool_assemblies_and_rejects_ambiguous_exemptions() {
    let mut p = fixture("arc.part.json");
    p["machine"]["require_complete_pairs"] = json!(true);
    let report = ok("simulate", &p);
    assert_eq!(report["issues"][0]["state"], "incomplete_pairs");
    assert_eq!(
        report["coverage"]["machine_audit"]["missing_pairs"],
        json!([["vise", "shank"]])
    );
    assert!(fails("post", &p).contains("incomplete_pairs"));
    p["machine"]["excluded_pairs"] = json!([["shank", "vise"]]);
    ok("post", &p);
    p["machine"]["excluded_pairs"] = json!([["vise", "holder"]]);
    assert!(fails("plan", &p).contains("conflicting excluded_pairs"));
    p["machine"]["excluded_pairs"] = json!([["bad", "holder"]]);
    assert!(fails("plan", &p).contains("excluded_pairs"));
}

#[test]
fn malformed_changer_setup_is_rejected_before_planning() {
    let mut p = fixture("arc.part.json");
    for (key, value) in [
        ("max_mm", json!([-2, 1, 1])),
        ("path_mm", json!([[0, 0, 0], [1, 1, 1], [0, 0, 1]])),
        ("segment_s", json!([0, 1])),
        ("segment_s", json!([1, 2, 3])),
        ("bodies", json!(["missing"])),
        ("bodies", json!(["vise", "vise"])),
    ] {
        p["machine"]["tool_changer"] = changer();
        p["machine"]["tool_changer"][key] = value;
        assert!(fails("plan", &p).contains("tool_changer"), "{key}");
    }
}

#[test]
fn plc_models_waited_actions_and_rejects_each_interlock_error() {
    let mut p = fixture("arc.part.json");
    p["machine"]["macros"] = json!([{"id":"door","code":130,"input":3,"level":0,"timeout_s":2}]);
    p["operations"][0]["before"] = json!(["door"]);
    p["machine"]["virtual_plc"] = json!([{"id":"door","input":3,"level":0,"delay_s":2}]);
    let report = ok("simulate", &p);
    assert_eq!(report["issues"], json!([]));
    let plc = &report["coverage"]["machine_audit"]["virtual_plc"];
    assert_eq!(plc["count"], 1);
    assert_eq!(plc["total_wait_s"], 2.);
    let program = ok("post", &p);
    let line = plc["waits"][0]["line"].as_u64().unwrap();
    assert_eq!(
        program["nc"]
            .as_str()
            .unwrap()
            .lines()
            .nth(line as usize - 1),
        Some("M130")
    );
    for (key, value, reason) in [
        ("input", json!(2), "wrong_input"),
        ("level", json!(1), "wrong_level"),
        ("delay_s", json!(2.001), "timeout"),
        ("", Value::Null, "missing_response"),
    ] {
        let mut bad = p.clone();
        if key.is_empty() {
            bad["machine"]["virtual_plc"] = json!([]);
        } else {
            bad["machine"]["virtual_plc"][0][key] = value;
        }
        let sim = ok("simulate", &bad);
        assert_eq!(sim["issues"][0]["reason"], reason);
        assert_eq!(sim["issues"][0]["line"], line);
        assert!(fails("post", &bad).contains("plc_interlock"));
    }
}

#[test]
fn live_controller_handshakes_are_checked_each_time() {
    let mut p = fixture("sleeve.part.json");
    let responses = p["machine"]["macros"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| json!({"id":m["id"],"input":m["input"],"level":m["level"],"delay_s":0.2}))
        .collect::<Vec<_>>();
    p["machine"]["virtual_plc"] = json!(responses);
    let good = ok("simulate", &p);
    assert_eq!(good["issues"], json!([]));
    let waits = &good["coverage"]["machine_audit"]["virtual_plc"]["waits"];
    assert!(waits.as_array().unwrap().len() > 7);
    p["machine"]["virtual_plc"][0]["delay_s"] = json!(9.);
    let bad = ok("simulate", &p);
    assert_eq!(bad["issues"][0]["action"], "orient");
    assert_eq!(bad["issues"][0]["op"], "bolt");
    assert!(fails("post", &p).contains("timeout"));
}
