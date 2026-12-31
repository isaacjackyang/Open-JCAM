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
            "setups":2,"motion_s":40,"timing":{"changes":1,"change_s":5,"auxiliary_s":0,"missing":{}}}]
    })
}
fn run(v: &Value) -> Value {
    axiscam::run("factory-order", v).unwrap()
}
fn approx(v: &Value, n: f64) {
    assert!((v.as_f64().unwrap() - n).abs() < 1e-7, "{v} != {n}");
}

#[test]
fn first_stock_and_feed_time_to_margin() {
    let i = example();
    let out = run(&i);
    let cost = &out["cost"];
    let q = &cost["quote"];
    approx(&q["kg"], 0.27);
    approx(&q["material_batch"], 270.);
    approx(&q["wear_batch"], 30.);
    approx(&q["fixture_batch"], 140.);
    approx(&q["machine_batch"], 760.);
    approx(&cost["total"], 1250.);
    approx(&cost["unit"], 1250. / 9.);
    approx(&q["offer"]["unit"], 199.);
    approx(&q["offer"]["total"], 1791.);
    approx(&q["offer"]["gross"], 541.);
    approx(&q["customer_pct"], (1800. - 1250.) / 1800. * 100.);
    assert_eq!(out["release"]["allowed"], false);
}
#[test]
fn price_is_rounded_up_only_after_yield_and_margin() {
    let mut i = example();
    i["order"]["quote"]["step"] = json!(0.01);
    i["order"]["price"] = Value::Null;
    let c = run(&i)["cost"].clone();
    approx(&c["quote"]["offer"]["unit"], 198.42);
    approx(&c["quote"]["offer"]["total"], 1785.78);
    assert!(c["margin"].is_null());
    i["order"]["quote"]["target_pct"] = json!(0);
    i["order"]["quote"]["step"] = json!(5);
    approx(&run(&i)["cost"]["quote"]["offer"]["unit"], 140.);
    i["order"]["quote"]["target_pct"] = json!(100);
    assert!(axiscam::run("factory-order", &i).is_err());
}
#[test]
fn manual_overrides_replace_costs_and_per_tool_rates_are_specific() {
    let mut i = example();
    i["order"]["quote"]["tools"] = json!([
        {"id":"D","cutter":"drill","diameter":4,"life_min":50,"tool_price":800},
        {"id":"D","cutter":"drill","diameter":5,"life_min":10,"tool_price":1000}]);
    approx(&run(&i)["cost"]["quote"]["wear_batch"], 80.);
    i["order"]["material"] = json!(15);
    i["order"]["wear"] = json!(2);
    let q = run(&i)["cost"]["quote"].clone();
    approx(&q["material_batch"], 150.);
    approx(&q["wear_batch"], 20.);
    assert_eq!(q["wear_override"], true);
    assert_eq!(q["material_override"], true);
}
#[test]
fn no_offer_on_missing_or_unsafe_input() {
    let mut scoped = example();
    scoped["quote_scope_confirmed"] = json!(false);
    let out = run(&scoped);
    assert!(out["cost"]["quote"]["offer"].is_null());
    approx(&out["cost"]["total"], 1250.);
    assert_eq!(out["strategies"]["best"], 0);
    for path in [
        "/order/quote/kg_rate",
        "/order/quote/life_min",
        "/order/quote/fixture_batches",
        "/order/quote/fixture_per_setup",
        "/order/quote/target_pct",
        "/order/measure_s",
        "/order/extra",
        "/strategies/0/blank_mm3",
        "/order/good_qty",
    ] {
        let mut i = example();
        *i.pointer_mut(path).unwrap() = Value::Null;
        assert!(run(&i)["cost"]["quote"]["offer"].is_null(), "{path}");
    }
    let mut i = example();
    i["strategies"][0]["minimum_mm"] = json!(1);
    assert!(run(&i)["cost"]["quote"]["offer"].is_null());
    i = example();
    i["material_id"] = json!("unknown");
    assert!(run(&i)["cost"]["quote"]["offer"].is_null());
    i["order"]["quote"]["density"] = json!(2.7);
    approx(&run(&i)["cost"]["quote"]["offer"]["unit"], 199.);
    i["order"]["good_qty"] = json!(0);
    assert!(run(&i)["cost"]["quote"]["offer"].is_null());
}
#[test]
fn repeated_batches_and_setup_fees_can_change_route_ranking() {
    let mut i = example();
    let mut b = i["strategies"][0].clone();
    b["setups"] = json!(1);
    b["motion_s"] = json!(62);
    i["strategies"].as_array_mut().unwrap().push(b);
    i["order"]["quote"]["fixture_per_setup"] = json!(30);
    assert_eq!(run(&i)["strategies"]["best"], 1);
    i["order"]["quote"]["fixture_per_setup"] = json!(0);
    assert_eq!(run(&i)["strategies"]["best"], 0);
}
