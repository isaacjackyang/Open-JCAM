//! Independent factory order checks. All durations in seconds unless named *_min.
use serde_json::{json, Value};

fn order() -> Value {
    json!({"order":{"qty":100,"good_qty":98,"rate":1200,"setup_min":30,
        "other_s":35,"flip_s":40,"measure_s":20,"material":90,"wear":5,"extra":200,
        "price":230,"actual_min":310},
        "motion_s":71.47,"flips":1,"alternative":{"motion_s":70.96,"flips":0}})
}

fn snapshot() -> Value {
    json!({"cad":"drawing-model-1","drawing":"D471","revision":"A","material":"6061-T6",
       "stock":{"size":[100,64,12]},"machine":{"model":"xyz"},"fixture":[{"id":"vise"}],
       "tools":[{"id":"T1","stickout_mm":15,"holder_diameter_mm":20,"holder_length_mm":30}],
       "post":"linuxcnc",
       "holes":[{"id":"H1","x":35,"y":42,"dia":6,"bottom":-12,"through":true,
         "rule":{"kind":"tap","nominal":6,"pilot":5,"pitch":1,"hand":"right","threadDepth":12}},
         {"id":"H2","x":8,"y":12,"dia":8,"bottom":-12,"through":true,"rule":{"kind":"drill"}}],
       "setups":[{"id":"A","model_origin_mm":[0,0,12],"model_axes":[[1,0,0],[0,1,0],[0,0,1]],"nc":"virtual A"},
         {"id":"B","model_origin_mm":[0,64,0],"model_axes":[[1,0,0],[0,-1,0],[0,0,-1]],"nc":"virtual B"}]})
}

fn report(v: &Value) -> Value {
    axiscam::run("factory-order", v).unwrap()
}
fn approx(v: &Value, n: f64) {
    assert!(
        (v.as_f64().unwrap() - n).abs() < 1e-7,
        "expected {n}, got {v}"
    )
}
fn blocked(v: &Value, why: &str) {
    assert_eq!(v["release"]["allowed"], false);
    assert!(
        v["release"]["blockers"].to_string().contains(why),
        "{} lacks {why}",
        v["release"]
    );
}

#[test]
fn f12_occupancy_yield_and_variance() {
    let mut input = order();
    let out = report(&input);
    let c = &out["cost"];
    assert_eq!(c["missing"], json!([]));
    approx(&c["total_s"], 18_447.);
    approx(&c["total"], 15849.);
    approx(&c["unit"], 15849. / 98.);
    approx(&c["margin"], 98. * 230. - 15849.);
    approx(&c["saved_s"], 4051.);
    approx(&c["saved_cost"], 4051. / 3.);
    approx(&c["actual_delta_s"], 153.);
    approx(&c["actual_cost"], 15900.);
    input["order"]["flip_s"] = Value::Null;
    let partial = report(&input);
    let c = &partial["cost"];
    assert_eq!(c["missing"], json!(["翻面與找正時間"]));
    approx(&c["known_s"], 14_447.);
    for field in [
        "saved_s",
        "saved_cost",
        "total_s",
        "total",
        "unit",
        "margin",
        "actual_delta_s",
    ] {
        assert!(c[field].is_null())
    }
    // The active setup needs no flip. The alternative still has an unknown interval.
    input["flips"] = json!(0);
    input["alternative"]["flips"] = json!(1);
    let r = report(&input);
    approx(&r["cost"]["total_s"], 14447.);
    assert!(r["cost"]["saved_s"].is_null());
}

#[test]
fn f12_unknown_costs_and_zero_or_invalid_yield() {
    let mut v = order();
    for x in [Value::Null, json!(0)] {
        v["order"]["good_qty"] = x;
        let r = report(&v);
        assert!(r["cost"]["unit"].is_null() && r["cost"]["margin"].is_null());
        assert!(r["cost"]["total"].is_number());
    }
    v["order"]["rate"] = Value::Null;
    let r = report(&v);
    approx(&r["cost"]["known_cost"], 9700.);
    assert!(r["cost"]["total"].is_null());
    for (k, x) in [
        ("good_qty", 101.),
        ("qty", 1.1),
        ("qty", 0.),
        ("wear", -0.01),
    ] {
        let mut invalid = order();
        invalid["order"][k] = json!(x);
        assert!(axiscam::run("factory-order", &invalid).is_err());
    }
}

#[test]
fn f11_measurement_bounds_and_no_checkbox_or_self_attestation_bypass() {
    let mut input = json!({"snapshot":snapshot(),"checks":{"tools":true,"orientation":true,"zero":true,"fixture":true,"revision":true},
       "commissioned":true,"approved":true,"measurements":[{"id":"H1","nominal":6,"min":5.99,"max":6.01,"actual":6.01}]});
    let good = report(&input);
    assert_eq!(good["inspection"]["status"], "pass");
    approx(&good["inspection"]["rows"][0]["deviation"], 0.01);
    blocked(&good, "實機調機");
    input["operator_sha256"] = json!("outdated");
    input["measurements"][0]["actual"] = Value::Null;
    let absent = report(&input);
    assert_eq!(absent["inspection"]["status"], "missing");
    blocked(&absent, "作業單識別碼");
    input["measurements"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":"Z","nominal":4,"min":3.99,"max":4.01,"actual":3.98}));
    let fail = report(&input);
    assert_eq!(fail["inspection"]["status"], "fail");
    blocked(&fail, "首件超差");
    input["measurements"][0]["id"] = json!("Z");
    assert!(axiscam::run("factory-order", &input).is_err());
}

#[test]
fn f08_f09_check_scope_holders_tapping_and_stock_dependencies() {
    let mut input = json!({"snapshot":snapshot()});
    let full = report(&input);
    let programs = full["setup_digests"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
        .map(|(i, check)| {
            json!({"id":check["id"],"nc_sha256":check["nc_sha256"],"nc":input["snapshot"]["setups"][i]["nc"],
            "stock":{"before_sha256":"before","after_sha256":"after"},
            "verified":true,"scope":{"not_checked":["machine_pairs"]}})
        })
        .collect::<Vec<_>>();
    input["programs"] = json!(programs);
    input["programs"][0]["nc"] = json!("wrong");
    input["programs"][1]["verdict"] = json!("collision");
    input["snapshot"]["fixture"] = json!([]);
    input["snapshot"]["tools"][0]["holder_length_mm"] = Value::Null;
    input["snapshot"]["post"] = json!("other");
    input["snapshot"]["holes"][1]["through"] = json!(false);
    let out = report(&input);
    for why in [
        "夾具",
        "刀柄",
        "同步攻牙",
        "盲孔",
        "回讀結果不符",
        "前序剩料",
        "碰撞檢查範圍",
        "干涉",
    ] {
        blocked(&out, why)
    }
}

#[test]
fn f10_setup_changes_expire_downstream_only_and_ignore_price() {
    let mut input = order();
    input["snapshot"] = snapshot();
    input["previous"] = snapshot();
    let first = report(&input);
    assert_eq!(first["reuse"]["complete"], true);
    assert_eq!(first["reuse"]["reverify"], json!([]));
    assert_eq!(first["snapshot_sha256"].as_str().unwrap().len(), 64);
    input["order"]["price"] = json!(299);
    assert_eq!(first["snapshot_sha256"], report(&input)["snapshot_sha256"]);
    input["snapshot"]["setups"][1]["nc"] = json!("modified");
    assert_eq!(report(&input)["reuse"]["reverify"], json!(["B"]));
    input["snapshot"] = snapshot();
    input["snapshot"]["setups"][0]["model_origin_mm"][1] = json!(1);
    let changed = report(&input);
    assert_ne!(changed["snapshot_sha256"], first["snapshot_sha256"]);
    assert_eq!(changed["reuse"]["invalidated"], true);
    assert_eq!(changed["reuse"]["reverify"], json!(["A", "B"]));
    input["snapshot"] = snapshot();
    input["snapshot"]["tools"][0]["stickout_mm"] = json!(16);
    assert_eq!(report(&input)["reuse"]["reverify"], json!(["A", "B"]));
}

#[test]
fn guard_edits_expire_all_setups_and_stale_or_missing_reports_are_blocked() {
    let mut input = json!({"snapshot":snapshot(),"previous":snapshot(),"programs":[{},{}]});
    input["previous"]["guard"] = json!({"warning_mm":1});
    input["snapshot"]["guard"] = json!({"warning_mm":1.5});
    let result = report(&input);
    assert_eq!(result["reuse"]["reverify"], json!(["A", "B"]));
    assert!(result["reuse"]["changed"].to_string().contains("防撞設定"));
    blocked(&result, "門檻已變更");
    input["programs"][0]["guard"] = json!({"status":"clear","segments":3,"side":"A",
        "warning_mm":1.5,"closest":{"clearance_mm":1.2},"bodies":[{"id":"vice"}]});
    blocked(&report(&input), "有近接風險");
    input["programs"][0]["guard"]["first"] = json!({"component":"holder"});
    blocked(&report(&input), "禁止使用本版程式");
}

#[test]
fn f10_matching_stock_alone_does_not_validate_revision_or_work_offset() {
    let mut input = json!({"snapshot":snapshot(),"programs":[]});
    let digests = report(&input)["setup_digests"].clone();
    for (i, p) in digests.as_array().unwrap().iter().enumerate() {
        input["snapshot"]["setups"][i]["wcs"] = json!(54 + i);
        input["snapshot"]["setups"][i]["origin_mm"] = json!([0, 0, 0]);
        let program = json!({"id":p["id"],"nc_sha256":p["nc_sha256"],"nc":input["snapshot"]["setups"][i]["nc"],
            "stock":{"before_sha256":"same","after_sha256":"same"},"wcs":54+i,"origin_mm":[0,0,0],
            "depends_on":"rev-a","revision":if i==0 {"rev-a"} else {"rev-b"},"verified":true});
        input["programs"].as_array_mut().unwrap().push(program);
    }
    let out = report(&input);
    let reasons = out["release"]["blockers"].to_string();
    assert!(!reasons.contains("回讀結果不符") && !reasons.contains("前序剩料"));
    input["programs"][1]["depends_on"] = json!("rev-older");
    blocked(&report(&input), "前序剩料");
    input["programs"][1]["origin_mm"][0] = json!(1);
    blocked(&report(&input), "回讀結果不符");
}

#[test]
fn f13_references_with_missing_thread_callout_or_unfinished_feature_are_not_reused() {
    let mut input = json!({"snapshot":snapshot(),"previous":snapshot()});
    for key in ["previous", "snapshot"] {
        input[key]["holes"][0]["rule"]["nominal"] = Value::Null;
        input[key]["holes"][1]["kind"] = json!("counterbore");
    }
    let out = report(&input);
    assert_eq!(out["reuse"]["reusable"], json!([]));
    blocked(&out, "H1 孔形");
    blocked(&out, "H2 孔形");
    input["snapshot"]["holes"][1]["rule"] =
        json!({"kind":"omit","reason":"other shop","reviewer":"QC"});
    assert!(!report(&input)["release"]["blockers"]
        .to_string()
        .contains("H2 孔形"));
    input["snapshot"]["holes"][1]["rule"]["reviewer"] = json!("");
    blocked(&report(&input), "H2 孔形");
}

#[test]
fn f13_suggest_only_matching_hole_rules_and_recheck_fixture_changes() {
    let mut input = json!({"snapshot":snapshot(),"previous":snapshot()});
    input["snapshot"]["holes"][0]["rule"]["pitch"] = json!(0.75);
    let changed = report(&input);
    assert_eq!(changed["reuse"]["reusable"], json!(["H2"]));
    assert!(changed["reuse"]["changed"].to_string().contains("牙規"));
    input["snapshot"] = snapshot();
    input["snapshot"]["holes"][1]["x"] = json!(9);
    assert_eq!(report(&input)["reuse"]["reusable"], json!(["H1"]));
    input["snapshot"] = snapshot();
    input["snapshot"]["holes"][1]["rule"] = json!({"kind":"review"});
    input["snapshot"]["fixture"][0]["id"] = json!("other");
    input["snapshot"]["tools"] = json!([]);
    let proposal = report(&input);
    assert_eq!(proposal["reuse"]["reusable"], json!(["H1", "H2"]));
    assert_eq!(proposal["reuse"]["candidates"][1]["rule"]["kind"], "drill");
    assert_eq!(proposal["reuse"]["reverify"], json!(["A", "B"]));
    assert_eq!(proposal["reuse"]["complete"], false);
    blocked(&proposal, "不得沿用");
    input["snapshot"]["material"] = json!("steel");
    assert_eq!(report(&input)["reuse"]["reusable"], json!([]));
    input["snapshot"]["holes"][1]["id"] = json!("H1");
    assert!(axiscam::run("factory-order", &input).is_err());
}
