use serde_json::{json, Value};

fn strategy(motion: f64, changes: u64, setups: u64) -> Value {
    json!({"verified":true,"motion_s":motion,"setups":setups,"issues":[],
        "minimum_mm":2.,"warning_mm":1.,
        "timing":{"changes":changes,"change_s":0,"auxiliary_s":2,
           "missing":{"tool_change_s":changes}}})
}
fn order() -> Value {
    json!({"order":{"qty":10,"good_qty":9,"setup_min":1,"load_s":5,"other_s":90,
        "rate":3600,"measure_s":3,"material":12,"wear":4,"extra":5,"price":200,
        "flip_s":20,"timing":{"tool_change_s":5}},
        "strategies":[strategy(30.,4,2),strategy(40.,1,1)],"complete_intent":true,"active":1})
}
fn report(i: &Value) -> Value {
    axiscam::run("factory-order", i).unwrap()
}
#[test]
fn shorter_cut_loses_after_changes_and_flips() {
    let out = report(&order());
    let s = &out["strategies"];
    assert_eq!(s["best"], 1);
    assert_eq!(s["basis"], "margin");
    assert_eq!(s["delta"], 250.);
    assert_eq!(s["rows"][0]["flip_cost"], 200.);
    assert_eq!(s["rows"][0]["change_cost"], 200.);
    assert_eq!(s["rows"][1]["cost"], out["cost"]);
    assert_eq!(out["cost"]["total_s"], 610.);
    assert_eq!(out["cost"]["total"], 775.);
    assert_eq!(out["cost"]["margin"], 1025.);
    assert_eq!(out["release"]["allowed"], false);
}
#[test]
fn priced_actions_never_count_twice_and_losses_stay_negative() {
    let mut i = order();
    i["strategies"][1]["timing"] = json!({"changes":1,"change_s":3,"auxiliary_s":2,"missing":{}});
    i["order"]["price"] = json!(0);
    let out = report(&i);
    assert_eq!(out["strategies"]["rows"][1]["change_s"], 3.);
    assert_eq!(out["cost"]["margin"], -755.);
    i["order"]["price"] = Value::Null;
    assert_eq!(report(&i)["strategies"]["basis"], "cost");
    i["order"]["material"] = Value::Null;
    assert_eq!(report(&i)["strategies"]["basis"], "time");
}
#[test]
fn near_unchecked_and_incomplete_routes_never_win() {
    let mut i = order();
    for issue in ["scope", "near", "guard", "shank"] {
        i["strategies"][1]["issues"] = json!([issue]);
        assert_eq!(report(&i)["strategies"]["best"], 0);
    }
    i["strategies"][1]["issues"] = json!([]);
    i["strategies"][1]["minimum_mm"] = json!(1);
    i["strategies"][0] = Value::Null;
    assert_eq!(report(&i)["strategies"]["basis"], "blocked");
    i["strategies"][1] = strategy(5., 1, 1);
    i["complete_intent"] = json!(false);
    assert!(report(&i)["strategies"]["best"].is_null());
    i["complete_intent"] = json!(true);
    i["strategies"][1]["verified"] = json!(false);
    assert!(report(&i)["strategies"]["best"].is_null());
}
#[test]
fn missing_time_is_unknown_zero_is_explicit() {
    let mut i = order();
    i["order"]["flip_s"] = Value::Null;
    assert_eq!(report(&i)["strategies"]["basis"], "incomplete");
    i["order"]["flip_s"] = json!(0);
    i["order"]["timing"] = json!({});
    let out = report(&i);
    assert!(out["strategies"]["best"].is_null());
    assert!(out["cost"]["margin"].is_null());
    assert!(out["strategies"]["rows"][1]["change_cost"].is_null());
    i["order"]["timing"] = json!({"tool_change_s":0});
    assert_eq!(report(&i)["strategies"]["best"], 0);
    i["order"]["timing"] = json!({"tool_change_s":-5});
    assert!(axiscam::run("factory-order", &i).is_err());
}
