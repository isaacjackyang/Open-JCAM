//! The operator guide is virtual even when the entire ordered chain matches.
use axiscam::stl::sha256_hex;
use serde_json::{json, Value};

fn run(input: &Value) -> Value {
    let result = axiscam::run("factory-order", input).unwrap();
    assert_eq!(result["release"]["allowed"], false);
    assert_eq!(result["release"]["virtual_only"], true);
    result
}

fn sample() -> Value {
    let mut input = json!({
      "complete_intent":true,
      "snapshot":{"drawing":"P3-5","revision":"B2","material":"6061-T6","guard":{"warning_mm":1},
          "tools":[{"id":"T1","slot":1,"diameter_mm":8,"stickout_mm":17,"holder_length_mm":40,"holder_diameter_mm":30},
                   {"id":"M6","slot":3,"diameter_mm":6,"stickout_mm":20,"holder_length_mm":40,"holder_diameter_mm":30}],
          "setups":[]},
      "programs":[],
      "measurements":[{"id":"width","side":"A","min":9.95,"max":10.05,"nominal":10,"actual":10.05},
                      {"id":"hole","side":"B","min":5.99,"max":6.01,"nominal":6,"actual":6}],
      "floor":{"index":1,"entries":{}}
    });
    let hash = |s: &str| sha256_hex(s.as_bytes());
    for (i, id) in ["A", "B"].iter().copied().enumerate() {
        let nc = format!("virtual {id}");
        let code = hash(&nc);
        let axes = if i == 0 {
            json!([[1, 0, 0], [0, 1, 0], [0, 0, 1]])
        } else {
            json!([[1, 0, 0], [0, -1, 0], [0, 0, -1]])
        };
        let wcs = 54 + i;
        input["snapshot"]["setups"].as_array_mut().unwrap().push(json!({
            "id":id,"model_axes":axes,"model_origin_mm":[0,0,0],"origin_mm":[10,12,30],"wcs":wcs,"nc":nc
        }));
        let mut ops = json!([{"tool":"T1","method":"drill","diameter":8,"slot":1},{"tool":"T1","method":"drill","diameter":8,"slot":1}]);
        let mut tools = json!(["T1"]);
        if i == 1 {
            ops.as_array_mut()
                .unwrap()
                .push(json!({"tool":"M6","method":"tap","diameter":6,"slot":3}));
            tools.as_array_mut().unwrap().push(json!("M6"));
        }
        input["programs"].as_array_mut().unwrap().push(json!({
          "id":id,"verified":true,"origin_mm":[10,12,30],"wcs":wcs,"nc":nc,"nc_sha256":code,
          "depends_on":hash(&format!("r{i}")),"revision":hash(&format!("r{}",i+1)),
          "stock":{"before_sha256":hash(&format!("s{i}")),"after_sha256":hash(&format!("s{}",i+1))},
          "machine_near":false,"scope":{"not_checked":[]},"ops":ops,
          "guard":{"side":id,"status":"clear","segments":76,"warning_mm":1,"closest":{"clearance_mm":2},
              "shank_assumed":false,"bodies":[{"id":"vise"}]}
        }));
        input["floor"]["entries"][id] = json!({
           "side":id,"rev":"B2","code":&code[..12],"fixture":true,"zero":true,"wcs":wcs,
           "tools":true,"tool_ids":tools,"flip":i==1,"threads":i==1
        });
    }
    input
}

#[test]
fn guide_is_optional_and_has_no_authority_over_release() {
    let mut input = sample();
    let result = run(&input);
    let floor = &result["floor"];
    assert_eq!(floor["can_advance"], true, "{floor}");
    assert_eq!(floor["virtual_only"], true);
    assert_eq!(floor["training_only"], false);
    assert_eq!(floor["rows"][1]["complete"], true);
    input["floor"]["entries"]["A"]["ticket"] =
        json!(&result["snapshot_sha256"].as_str().unwrap()[..12]);
    assert_eq!(run(&input)["floor"]["can_advance"], true);
    input.as_object_mut().unwrap().remove("floor");
    let plain = run(&input);
    assert!(plain.get("floor").is_none());
    for key in [
        "cost",
        "release",
        "inspection",
        "snapshot_sha256",
        "setup_digests",
    ] {
        assert_eq!(plain[key], result[key]);
    }
}

#[test]
fn entries_require_real_tool_ids_offset_revision_and_rechecked_predecessors() {
    for (side, key, value, issue) in [
        ("A", "side", json!("B"), "orientation"),
        ("A", "rev", json!("B1"), "revision"),
        ("A", "ticket", json!("wrong"), "revision"),
        ("B", "code", json!("old"), "program"),
        ("B", "wcs", json!(54), "zero"),
        ("B", "wcs", json!("55"), "zero"),
        ("A", "zero", json!(false), "zero"),
        ("B", "flip", json!(false), "flip"),
        ("A", "fixture", json!(false), "fixture"),
        ("A", "tools", json!(false), "tools"),
        ("B", "tool_ids", json!(["T1"]), "tools"),
        ("B", "tool_ids", json!(["T1", "T3"]), "tools"),
        ("B", "tool_ids", json!(["T1", "M6", "T1"]), "tools"),
        ("B", "threads", json!(false), "inspection"),
    ] {
        let mut input = sample();
        input["floor"]["entries"][side][key] = value;
        let row = if side == "A" { 0 } else { 1 };
        let report = run(&input);
        let f = &report["floor"];
        assert_eq!(f["rows"][row]["checks"][issue], false, "{key}");
        assert_eq!(f["rows"][1]["complete"], false);
        assert_eq!(f["can_advance"], false);
        assert_eq!(f["training_ready"], false);
    }
}
#[test]
fn hold_invalidates_the_chain_and_manual_inspection_requires_location() {
    let mut input = sample();
    input["floor"]["entries"]["B"]["paused"] = json!(true);
    let blocked = run(&input);
    assert_eq!(blocked["floor"]["can_advance"], false);
    assert_eq!(blocked["floor"]["rows"][0]["complete"], false);
    input["floor"]["entries"]["B"]["paused"] = json!(false);
    input["measurements"][1]["manual"] = json!(true);
    assert_eq!(run(&input)["floor"]["can_advance"], false);
    input["measurements"][1]["location"] = json!("drawing 4");
    assert_eq!(run(&input)["floor"]["can_advance"], true);
    input["measurements"][1]["nominal"] = json!(7);
    assert_eq!(run(&input)["floor"]["can_advance"], false);
}
#[test]
fn measurements_are_local_to_the_setup_and_all_must_pass() {
    let mut input = sample();
    input["measurements"][0]
        .as_object_mut()
        .unwrap()
        .remove("side");
    input["measurements"][1]["actual"] = Value::Null;
    input["floor"]["index"] = json!(0);
    assert_eq!(run(&input)["floor"]["can_advance"], true);
    input["floor"]["index"] = json!(1);
    assert_eq!(run(&input)["floor"]["can_advance"], false);
    input["measurements"][1]["actual"] = json!(6.02);
    assert_eq!(run(&input)["floor"]["can_advance"], false);
    input["measurements"][1]["actual"] = json!(6.01);
    assert_eq!(run(&input)["floor"]["can_advance"], true);
    input["measurements"][0]["actual"] = json!(10.2);
    assert_eq!(run(&input)["floor"]["can_advance"], false);
    input["measurements"].as_array_mut().unwrap().pop();
    assert_eq!(
        run(&input)["floor"]["rows"][1]["checks"]["inspection"],
        false
    );
}
#[test]
fn invalid_downstream_readback_blocks_normal_progress_on_the_first_side() {
    for (path, value, reason) in [
        ("/programs/1/verified", json!(false), "program"),
        ("/programs/1/nc", json!("other"), "program"),
        ("/programs/1/id", json!("A"), "program"),
        ("/programs/1/guard/status", json!("collision"), "collision"),
        ("/programs/1/guard/closest/clearance_mm", json!(1), "near"),
        ("/programs/1/guard/warning_mm", json!(0.1), "guard"),
        ("/programs/1/guard/bodies", json!([]), "guard"),
        ("/programs/1/guard/shank_assumed", json!(true), "shank"),
        ("/programs/1/machine_near", json!(true), "near"),
        ("/programs/1/scope/not_checked", json!(["travel"]), "scope"),
        ("/programs/1/depends_on", json!("stale"), "stock"),
        ("/programs/1/stock/before_sha256", json!("stale"), "stock"),
        ("/programs/1/ops/0/diameter", json!(5), "tool"),
        ("/complete_intent", json!(false), "intent"),
    ] {
        let mut input = sample();
        input["floor"]["index"] = json!(0);
        *input.pointer_mut(path).unwrap() = value;
        let f = run(&input)["floor"].clone();
        assert_eq!(f["training_only"], true, "{path}");
        assert_eq!(f["can_advance"], false, "{path}");
        assert!(
            f["rows"][1]["safety"]
                .as_array()
                .unwrap()
                .contains(&json!(reason)),
            "{path}"
        );
    }
}

#[test]
fn malformed_sequence_never_completes_or_reuses_an_old_result() {
    let mut input = sample();
    input["floor"]["index"] = json!(2);
    let f = run(&input)["floor"].clone();
    assert_eq!(f["can_advance"], false);
    assert_eq!(f["training_ready"], false);
    assert_eq!(f["rows"][1]["complete"], false);
    input["floor"]["index"] = json!(0);
    input["programs"].as_array_mut().unwrap().pop();
    assert_eq!(run(&input)["floor"]["can_advance"], false);
    input["floor"] = json!("ready");
    assert_eq!(run(&input)["floor"]["can_advance"], false);
}
