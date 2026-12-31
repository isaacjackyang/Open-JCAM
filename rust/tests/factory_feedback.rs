use serde_json::{json, Value};

fn example() -> Value {
    json!({
        "material_id":"6061-T6","active":0,"complete_intent":true,
        "order":{"quote":{"kg_rate":100,"tool_price":600,"life_min":100,
            "fixture_cost":300,"fixture_batches":3,"fixture_per_setup":20,"target_pct":30,"step":1},
            "qty":10,"good_qty":9,"setup_min":1,"flip_s":20,"rate":3600,"load_s":4,"measure_s":1,
            "extra":50,"price":200},
        "strategies":[{"verified":true,"minimum_mm":2,"warning_mm":1,"issues":[],
            "blank_mm3":100000,"tools":[{"id":"D","cutter":"drill","diameter":4,"minutes":0.5}],
            "setups":2,"motion_s":40,"timing":{"changes":1,"change_s":5,"auxiliary_s":0,"missing":{}}}],
        "calibrations":[{"approved":true,"reviewer":"Lin","samples":["B1","B2","B3"],
            "time":1.25,"wear":1.5,"yield":0.8}]
    })
}

fn run(v: &Value) -> Value {
    axiscam::run("factory-order", v).unwrap()
}

fn approx(v: &Value, n: f64) {
    assert!((v.as_f64().unwrap() - n).abs() < 1e-7, "{v} != {n}");
}

#[test]
fn variable_occupancy_and_wear_change_but_setup_and_fixed_costs_do_not() {
    let input = example();
    let out = run(&input);
    let cost = &out["cost"];
    let q = &cost["quote"];
    let calibration = &cost["calibration"];
    assert_eq!(calibration["samples"], 3);
    assert_eq!(calibration["reviewer"], "Lin");
    // Preserve the original allowance for one reject, even at a projected 80%.
    approx(&calibration["qty"], 10.);
    approx(&calibration["good"], 9.);
    approx(&q["machine_batch"], 60. + 10. * 70. * 1.25);
    approx(&q["wear_batch"], 45.);
    approx(&q["material_batch"], 270.);
    approx(&q["extra_batch"], 50.);
    approx(&q["fixture_batch"], 140.);
    approx(&cost["total"], 1440.);
    approx(&q["offer"]["unit"], 229.);
    let row = &out["strategies"]["rows"][0];
    approx(&row["cycle_s"], 65. * 1.25);
    approx(&row["motion_s"], 40.);
    approx(&row["change_cost"], 62.5);
    approx(&row["flip_cost"], 250.);

    let mut unadjusted = input.clone();
    unadjusted["order"]["uncalibrated"] = json!(true);
    let original = run(&unadjusted);
    assert_eq!(calibration["raw"], original["cost"]);
    approx(&original["cost"]["total"], 1250.);
    for key in ["release", "inspection", "snapshot_sha256", "setup_digests"] {
        assert_eq!(original[key], out[key]);
    }
    assert_eq!(out["release"]["allowed"], false);
}

#[test]
fn yield_rounds_blanks_up_and_preserves_delivery_without_scaling_fixed_items() {
    let mut i = example();
    i["order"]["good_qty"] = json!(10);
    let out = run(&i);
    let q = &out["cost"]["quote"];
    approx(&out["cost"]["calibration"]["qty"], 13.);
    approx(&q["material_batch"], 351.);
    approx(&q["wear_batch"], 58.5);
    approx(&q["machine_batch"], 60. + 13. * 70. * 1.25);
    approx(&q["fixture_batch"], 140.);
    approx(&out["cost"]["total"], 1797.);
    approx(&q["offer"]["qty"], 10.);
    approx(&q["offer"]["unit"], 257.);

    i["order"]["manual_yield"] = json!(true);
    i["order"]["wear"] = json!(2);
    i["order"]["material"] = json!(15);
    let cost = run(&i)["cost"].clone();
    approx(&cost["calibration"]["qty"], 10.);
    approx(&cost["calibration"]["wear"], 1.);
    approx(&cost["quote"]["wear_batch"], 20.);
    approx(&cost["quote"]["material_batch"], 150.);
    approx(&cost["quote"]["machine_batch"], 935.);
}

#[test]
fn sparse_duplicate_unreviewed_or_out_of_bounds_evidence_keeps_the_original_quote() {
    let mut original = example();
    original["calibrations"] = Value::Null;
    let expected = run(&original);
    for (key, value) in [
        ("approved", json!(false)),
        ("reviewer", json!(" ")),
        ("samples", json!(["B1", "B2"])),
        ("samples", json!(["B1", "B2", "B1"])),
        ("samples", json!(["B1", "B2", ""])),
        ("samples", json!(["B1", "B2", " B1"])),
        ("samples", json!(["B1", "B2", "x".repeat(181)])),
        ("samples", json!(["B1", "B2", 42])),
        ("time", json!(0.499)),
        ("time", json!(2.01)),
        ("wear", json!(0.49)),
        ("wear", json!(2.01)),
        ("wear", json!("1.5")),
        ("yield", json!(1.01)),
        ("yield", json!(0.49)),
    ] {
        let mut i = example();
        i["calibrations"][0][key] = value;
        assert_eq!(run(&i)["cost"], expected["cost"], "{key}");
    }

    let mut i = example();
    i["order"]["good_qty"] = json!(10);
    i["calibrations"][0]["time"] = json!(0.5);
    i["calibrations"][0]["wear"] = json!(2);
    i["calibrations"][0]["yield"] = json!(0.5);
    let out = run(&i);
    approx(&out["cost"]["calibration"]["qty"], 20.);
    approx(&out["cost"]["quote"]["wear_batch"], 120.);
    approx(&out["cost"]["quote"]["machine_batch"], 760.);
}

#[test]
fn approved_adjustments_cannot_rescue_collisions_or_unverified_routes() {
    for (key, value) in [
        ("verified", json!(false)),
        ("minimum_mm", json!(-0.1)),
        ("minimum_mm", json!(1)),
        ("issues", json!(["collision"])),
    ] {
        let mut i = example();
        i["strategies"][0][key] = value;
        let out = run(&i);
        assert!(out["cost"]["calibration"].is_null());
        assert!(out["cost"]["quote"]["offer"].is_null());
        assert!(out["strategies"]["best"].is_null());
        assert_eq!(out["strategies"]["basis"], "blocked");
        assert_eq!(out["release"]["allowed"], false);
    }
    let mut i = example();
    i["quote_scope_confirmed"] = json!(false);
    let out = run(&i);
    assert!(out["cost"]["calibration"].is_null());
    assert!(out["cost"]["quote"]["offer"].is_null());
    let mut missing = example();
    missing["order"]["measure_s"] = Value::Null;
    let out = run(&missing);
    assert!(out["cost"]["calibration"].is_null());
    assert!(out["cost"]["quote"]["offer"].is_null());
}

#[test]
fn only_the_matched_route_can_change_the_plan_ranking() {
    let mut i = example();
    let mut alternative = i["strategies"][0].clone();
    alternative["motion_s"] = json!(45);
    i["strategies"].as_array_mut().unwrap().push(alternative);
    let out = run(&i);
    assert_eq!(out["strategies"]["best"], 1);
    assert!(out["strategies"]["rows"][1]["cost"]["calibration"].is_null());
    i["order"]["uncalibrated"] = json!(true);
    assert_eq!(run(&i)["strategies"]["best"], 0);
}
