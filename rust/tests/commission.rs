//! Machine commissioning records (SDD §12 G6, A101): measured data from a real machine turns a
//! machine profile into that machine's, and dry runs and test cuts count only with programs from
//! the revision library posted for the commissioned settings.
mod common;
use common::*;
use serde_json::{json, Value};
use std::path::Path;

fn record() -> Value {
    serde_json::from_str(&std::fs::read_to_string(root().join("examples/commissioning.record.json")).unwrap()).unwrap()
}

fn run(data: &Path, args: &[&str], input: Option<&Value>) -> Result<Value, String> {
    let file = data.join("input.json");
    let mut args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
    if let Some(value) = input {
        std::fs::write(&file, value.to_string()).unwrap();
        args.insert(1, file.display().to_string());
    }
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    cli_in(&args, None, Some(data), &[])
}

fn commission(data: &Path, record: &Value, save: bool) -> Result<Value, String> {
    run(data, if save { &["commission", "--save"] } else { &["commission"] }, Some(record))
}

fn status(report: &Value, id: &str) -> String {
    let check = report["checks"].as_array().unwrap().iter().find(|c| c["id"] == id);
    check.map(|c| c["status"].as_str().unwrap().to_owned()).unwrap_or_else(|| "absent".into())
}

/// The part posted on the commissioned machine.
fn part_on(machine: &Value) -> Value {
    let text = std::fs::read_to_string(root().join("acceptance/inputs/project/magazine.part.json")).unwrap();
    let mut part: Value = serde_json::from_str(&text).unwrap();
    part["machine"] = machine.clone();
    part
}

fn post_traced(data: &Path, part: &Value) -> String {
    let posted = run(data, &["post-traced"], Some(part)).unwrap();
    posted["trace"]["nc_sha256"].as_str().unwrap().to_owned()
}

#[test]
fn a_record_is_commissioned_once_its_dry_run_and_test_cut_pass() {
    let data = Temp::new();
    let first = commission(data.path(), &record(), false).unwrap();
    assert_eq!(first["commissioned"], json!(false));
    for id in ["controller", "axis_direction", "travel", "zero_pose", "macros", "tool_offsets"] {
        assert_eq!(status(&first, id), "pass", "{id}");
    }
    assert_eq!(status(&first, "pivot"), "absent", "a three-axis machine has no rotary centre");
    assert_eq!(status(&first, "dry_run"), "missing");
    assert_eq!(status(&first, "test_cut"), "missing");
    let machine = first["profile"]["machine"].clone();
    assert_eq!(machine["limits"][0], json!([-180.0, 190.0]));
    assert_eq!(machine["limits"][3], json!([-720, 720]), "axes the machine lacks keep their limits");
    assert_eq!(machine["macros"][0]["code"], json!(120));
    assert_eq!(first["saved"], json!(false));
    assert!(run(data.path(), &["tool-library"], None).unwrap()["tools"].as_array().unwrap().is_empty(), "a check saves nothing");

    // Saving keeps the measured profile and tool offsets; posting uses them.
    let saved = commission(data.path(), &record(), true).unwrap();
    assert_eq!(saved["saved"], json!(true));
    let tools = run(data.path(), &["tool-library"], None).unwrap();
    let t1 = tools["tools"].as_array().unwrap().iter().find(|t| t["id"] == "T1").unwrap().clone();
    assert_eq!(t1["gauge_length_mm"], json!(100.0));
    let asset = cli_in(&["asset-get"], Some(&json!({"sha256": saved["record_sha256"]}).to_string()), Some(data.path()), &[]).unwrap();
    assert_eq!(b64_decode(asset["data_base64"].as_str().unwrap()), serde_json::to_vec(&record()).unwrap());

    // The same record by profile id from the machine library.
    let mut by_id = record();
    by_id.as_object_mut().unwrap().remove("profile");
    by_id["profile_id"] = json!("sample-vmc");
    assert_eq!(commission(data.path(), &by_id, false).unwrap()["profile"]["machine"], machine);

    // A dry run and a test cut of a program posted for the commissioned machine.
    let nc = post_traced(data.path(), &part_on(&machine));
    let mut done = record();
    done["runs"] = json!([
        {"kind": "dry_run", "nc_sha256": nc, "result": "pass"},
        {"kind": "test_cut", "nc_sha256": nc, "result": "pass", "deviations_mm": [0.004, -0.006], "tolerance_mm": 0.01},
    ]);
    // The same program from a project that differs only in machine settings the NC does not
    // show is still the program posted for this machine.
    post_traced(data.path(), &part_on(&record()["profile"]["machine"]));
    let passed = commission(data.path(), &done, true).unwrap();
    assert_eq!(passed["commissioned"], json!(true), "{}", short(&passed["checks"]));
    assert_eq!(passed["profile"]["commissioning"]["commissioned"], json!(true));
    assert_eq!(passed["profile"]["commissioning"]["missing"], json!([]));

    // A program posted before the travel was measured, an unknown program, a failed run and a
    // test cut out of tolerance do not count.
    let mut before = part_on(&record()["profile"]["machine"]);
    before["operations"][0]["job"]["feed_mm_min"] = json!(170);
    let old = post_traced(data.path(), &before);
    let mut siemens = part_on(&machine);
    for op in siemens["operations"].as_array_mut().unwrap() {
        op["job"]["post"] = json!("siemens");
    }
    let other = post_traced(data.path(), &siemens);
    let cases = [
        (json!({"kind": "dry_run", "nc_sha256": old, "result": "pass"}), "dry_run", "different machine limits"),
        (json!({"kind": "dry_run", "nc_sha256": other, "result": "pass"}), "dry_run", "posted for siemens"),
        (json!({"kind": "dry_run", "nc_sha256": "0".repeat(64), "result": "pass"}), "dry_run", "not in the revision library"),
        (json!({"kind": "dry_run", "nc_sha256": nc, "result": "fail"}), "dry_run", "recorded as failed"),
        (
            json!({"kind": "test_cut", "nc_sha256": nc, "result": "pass", "deviations_mm": [0.02], "tolerance_mm": 0.01}),
            "test_cut",
            "deviates 0.02",
        ),
    ];
    for (run, id, why) in cases {
        let mut bad = done.clone();
        bad["runs"].as_array_mut().unwrap().push(run);
        let report = commission(data.path(), &bad, false).unwrap();
        assert_eq!(status(&report, id), "fail", "{why}");
        let detail = report["checks"].as_array().unwrap().iter().find(|c| c["id"] == id).unwrap()["detail"].as_str().unwrap().to_owned();
        assert!(detail.contains(why), "{detail}");
        assert_eq!(report["commissioned"], json!(false));
        assert!(commission(data.path(), &bad, true).unwrap_err().contains("failed"), "a failed item is not saved");
    }
}

#[test]
fn measurements_that_contradict_the_profile_fail() {
    let data = Temp::new();
    let change = |edit: &dyn Fn(&mut Value)| {
        let mut r = record();
        edit(&mut r);
        r
    };
    let cases: Vec<(Value, &str, &str)> = vec![
        (change(&|r| r["axes"][1]["observed"] = json!(-10.0)), "axis_direction", "Y moves opposite"),
        (change(&|r| r["axes"][2]["observed"] = json!(10.5)), "axis_direction", "Z moved 10.5"),
        (change(&|r| r["travel"]["Z"] = json!([0, 30])), "travel", "park position"),
        (change(&|r| r["zero_pose"][0]["measured_mm"] = json!([0.02, 0, 0])), "zero_pose", "G54 is 0.0200 mm off"),
        (change(&|r| r["controller"]["family"] = json!("siemens")), "controller", "does not match"),
    ];
    for (bad, id, why) in cases {
        let report = commission(data.path(), &bad, false).unwrap();
        assert_eq!(status(&report, id), "fail", "{id}");
        let detail = report["checks"].as_array().unwrap().iter().find(|c| c["id"] == id).unwrap()["detail"].as_str().unwrap().to_owned();
        assert!(detail.contains(why), "{detail}");
        assert!(commission(data.path(), &bad, true).is_err());
    }
    // Missing items are reported, not guessed.
    let partial = change(&|r| {
        let fields = r.as_object_mut().unwrap();
        fields.remove("axes");
        fields.remove("macros");
        r["travel"].as_object_mut().unwrap().remove("Y");
    });
    let report = commission(data.path(), &partial, false).unwrap();
    for id in ["axis_direction", "macros", "travel"] {
        assert_eq!(status(&report, id), "missing", "{id}");
    }
    // Invalid records are refused with the reason.
    let refused: Vec<(Value, &str)> = vec![
        (change(&|r| r["colour"] = json!(1)), "unknown commissioning field colour"),
        (change(&|r| r["axes"][0]["axis"] = json!("A")), "not an axis of the xyz machine"),
        (change(&|r| r["travel"]["X"] = json!([10, -10])), "min below max"),
        (change(&|r| r["macros"][0]["code"] = json!(30)), "$.machine"),
        (change(&|r| r["macros"] = json!([r["macros"][0].clone(), r["macros"][0].clone()])), "appear once"),
        (change(&|r| r["profile_id"] = json!("sample-vmc")), "exactly one of profile or profile_id"),
        (change(&|r| r["tool_offsets"][0].as_object_mut().unwrap().remove("gauge_length_mm").map(|_| ()).unwrap()), "gauge length"),
        (change(&|r| r["controller"].as_object_mut().unwrap().remove("version").map(|_| ()).unwrap()), "family, model and version"),
    ];
    for (bad, why) in refused {
        let e = commission(data.path(), &bad, false).unwrap_err();
        assert!(e.contains(why), "{why}: {e}");
    }
}

#[test]
fn rotary_centres_are_fitted_from_probe_points() {
    let data = Temp::new();
    let part: Value = fixture("indexed-side.part.json");
    let mut r = record();
    r["profile"]["machine"] = part["machine"].clone();
    r["profile"]["architecture"] = json!("sim_ac");
    r["profile"]["post"] = json!("linuxcnc");
    r["controller"]["family"] = json!("linuxcnc");
    r["axes"] = json!(["X", "Y", "Z", "A", "C"].map(|a| json!({"axis": a, "commanded": 10, "observed": 10, "tolerance": 0.01})));
    r["travel"] = json!({"A": [-120, 120], "C": [-360, 360]});
    // Probe points on circles about X through (y, z) = (2, 3) and about Z through (x, y) = (1, 2).
    let pivot = json!({
        "a_points": [[1, 7, 3], [1, 2, 8], [1, -3, 3], [1, 2, -2]],
        "c_points": [[6, 2, 3], [1, 7, 3], [-4, 2, 3], [1, -3, 3]],
        "tolerance_mm": 0.02,
    });
    r["pivot"] = pivot.clone();
    let report = commission(data.path(), &r, false).unwrap();
    assert_eq!(status(&report, "pivot"), "pass");
    let calibrated = ok("calibrate", &pivot);
    assert_eq!(report["profile"]["machine"]["pivot_mm"], calibrated["pivot_mm"], "the same fit as calibrate");
    assert_eq!(status(&report, "travel"), "missing", "X, Y and Z travel were not measured");
    // A centre that does not lie on one circle fails.
    r["pivot"]["a_points"][1] = json!([1, 2, 8.5]);
    let report = commission(data.path(), &r, false).unwrap();
    assert_eq!(status(&report, "pivot"), "fail");
    // A fourth axis about X keeps the X coordinate of the profile.
    let four: Value = fixture("fourth-axis.part.json");
    let mut r = record();
    r["profile"]["machine"] = four["machine"].clone();
    r["profile"]["post"] = json!("linuxcnc");
    r["controller"]["family"] = json!("linuxcnc");
    r["pivot"] = json!({"a_points": pivot["a_points"], "tolerance_mm": 0.02});
    let report = commission(data.path(), &r, false).unwrap();
    let x = four["machine"]["pivot_mm"][0].as_f64().unwrap();
    assert_eq!(report["profile"]["machine"]["pivot_mm"], json!([x, 2.0, 3.0]));
}

#[test]
fn mcp_commissions_like_the_cli() {
    let data = Temp::new();
    let mut s = Mcp::start(data.path());
    let report = s.ok("commission_machine", json!({"record": record()}));
    assert_eq!(report, commission(data.path(), &record(), false).unwrap());
    let saved = s.ok("commission_machine", json!({"record": record(), "save": true}));
    assert_eq!(saved["saved"], json!(true));
    assert!(s.call("commission_machine", json!({"record": record(), "save": "yes"})).is_err());
}
