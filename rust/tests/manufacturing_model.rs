//! Native geometry operations are checked against the exported STEP topology.
#![cfg(feature = "occt")]
mod common;
use common::{cli_in, Temp};
use serde_json::{json, Value};
fn edit(temp: &Temp, r: Value) -> Result<Value, String> {
    cli_in(&["manufacturing-model"], Some(&r.to_string()), Some(temp.path()), &[])
}
fn volume(v: &Value, expected: f64) {
    assert_eq!(v["report"]["solids"], 1);
    assert!((v["report"]["volume_mm3"].as_f64().unwrap() - expected).abs() < 1e-5);
}
fn block(t: &Temp) -> Value {
    let b = edit(t, json!({"op":"box","mode":"new","size_mm":[40,25,10]})).unwrap();
    volume(&b, 10000.);
    b["cad"].clone()
}
#[test]
fn holes_are_filled_without_changing_the_design_and_corrupt_sources_are_refused() {
    let t = Temp::new();
    let b = block(&t);
    let cut = edit(
        &t,
        json!({"op":"cylinder","mode":"subtract","cad":b,"origin_mm":[10,10,-1],"size_mm":[3,0,12]}),
    )
    .unwrap();
    volume(&cut, 10000. - 90. * std::f64::consts::PI);
    let hole = cut["cad"]["faces"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["surface"] == "Part::GeomCylinder")
        .unwrap();
    let filled = edit(
        &t,
        json!({"op":"defeature","mode":"edit","cad":cut["cad"],"selection":[hole["id"]]}),
    )
    .unwrap();
    volume(&filled, 10000.);
    let original = edit(&t, json!({"op":"original","cad":cut["cad"]})).unwrap();
    assert_eq!(original["cad"]["exchange_base64"], cut["cad"]["exchange_base64"]);
    let mut bad = cut["cad"].clone();
    bad["sha256"] = b["sha256"].clone();
    assert!(edit(&t, json!({"op":"heal","mode":"edit","cad":bad})).is_err());
    assert!(edit(
        &t,
        json!({"op":"fillet","mode":"edit","cad":b,"selection":["Edge5000"],"amount":1})
    )
    .is_err());
    assert!(edit(
        &t,
        json!({"op":"box","mode":"subtract","cad":b,"origin_mm":[100,0,0],"size_mm":[1,1,1]})
    )
    .is_err());
}
#[test]
fn signed_extrusion_revolution_sweep_and_loft_use_the_local_sketch_frame() {
    let t = Temp::new();
    let profile = json!([[0, 0], [20, 0], [20, 12], [0, 12]]);
    let extrude = edit(
        &t,
        json!({"mode":"new","op":"extrude","profile_mm":profile,"amount":-5,"origin_mm":[0,1,0],
        "axes":[[1,0,0],[0,0,1],[0,-1,0]]}),
    )
    .unwrap();
    volume(&extrude, 1200.);
    let hi = extrude["cad"]["bounds_mm"][1][1].as_f64().unwrap();
    assert!((hi - 6.).abs() < 1e-4);
    let rev = edit(
        &t,
        json!({"mode":"new","op":"revolve","profile_mm":[[4,0],[10,0],[10,12],[4,12]],"amount":360}),
    )
    .unwrap();
    volume(&rev, 1008. * std::f64::consts::PI);
    let loft = edit(
        &t,
        json!({"mode":"new","op":"loft","profile_mm":profile,"second_mm":[[3,3,12],[17,3,12],[17,9,12],[3,9,12]]}),
    )
    .unwrap();
    volume(&loft, 1872.);
    let pipe = edit(
        &t,
        json!({"mode":"new","op":"sweep","profile_mm":profile,"second_mm":[[0,0,0],[0,0,20]]}),
    )
    .unwrap();
    volume(&pipe, 4800.);
    assert!(edit(
        &t,
        json!({"mode":"new","op":"extrude","profile_mm":[[0,0],[2,2],[0,2],[2,0]],"amount":3})
    )
    .is_err());
}
#[test]
fn editing_placed_geometry_preserves_the_split_body_and_positive_thickness() {
    let t = Temp::new();
    let mut b = block(&t);
    b["exchange_placement"] = json!({"rotation":[[1,0,0],[0,1,0],[0,0,1]],"offset_mm":[0,0,50]});
    let split = edit(&t, json!({"mode":"edit","op":"split","cad":b,"origin_mm":[0,0,55]})).unwrap();
    volume(&split, 10000.);
    assert!(split["cad"]["faces"].as_array().unwrap().len() > 6);
    let thicken = edit(
        &t,
        json!({"mode":"edit","op":"thicken","cad":b,"amount":1,"selection":["Face6"]}),
    )
    .unwrap();
    volume(&thicken, 1000.);
    assert!(thicken["cad"]["bounds_mm"][0][2].as_f64().unwrap() > 48.);
}
