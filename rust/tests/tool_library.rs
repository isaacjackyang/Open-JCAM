//! Named cutter restrictions and metadata survive independent native planning.
mod common;
use common::*;
use serde_json::{json, Value};

fn project() -> Value {
    let mut p = fixture("sloped-plate.part.json");
    p.as_object_mut().unwrap().remove("cad");
    p["operations"] = json!([{"id":"A","tool":"T1","setup":"top","job":example("rect_profile")}]);
    p
}

#[test]
fn named_tool_preserves_program_but_prohibits_an_incompatible_method() {
    let mut p = project();
    let old = ok("post", &p)["nc"].clone();
    p["tools"][0]["cutter_type"] = json!("end_mill");
    p["tools"][0]["presets"] = json!([{"material_id":"6061-T6","speed_mode":"rpm","speed":2000,"feed_mode":"tooth","feed":0.025}]);
    p["tools"][0]["flutes"] = json!(4);
    assert_eq!(ok("post", &p)["nc"], old);
    p["tools"][0]["cutter_type"] = json!("face_mill");
    assert!(fails("post", &p).contains("incompatible"));
    p["tools"][0]["cutter_type"] = json!("reamer");
    assert!(fails("plan", &p).contains("tool role"));
    p["tools"][0]["cutter_type"] = json!("tapered_mill");
    assert!(fails("plan", &p).contains("dimensions"));
    p["tools"][0]["special"] = json!({"taper_deg":5});
    assert!(fails("post", &p).contains("incompatible"));
}

#[test]
fn invalid_assembly_and_recipes_are_rejected_before_nc() {
    let preset = json!({"material_id":"6061-T6","speed_mode":"rpm","speed":1000,"feed_mode":"minute","feed":50});
    for bad in [
        json!({"presets":[preset,preset]}),
        json!({"insert_edges":2,"insert_edge":3}),
        json!({"overall_length_mm":5}),
        json!({"special":{"taper_deg":10}}),
        json!({"shank_diameter_mm":0}),
        json!({"cutter_type":"tap","role":"drill","special":{"pitch_mm":0}}),
    ] {
        let mut p = project();
        p["tools"][0]
            .as_object_mut()
            .unwrap()
            .extend(bad.as_object().unwrap().clone());
        fails("post", &p);
    }
}

#[test]
fn tap_needs_the_physical_pitch() {
    let mut p = project();
    p["tools"][0]["role"] = json!("drill");
    p["tools"][0]["cutter_type"] = json!("tap");
    p["tools"][0]["special"] = json!({"pitch_mm":1.25});
    p["operations"][0]["job"] = example("tap");
    p["operations"][0]["job"]["spindle_rpm"] = json!(400);
    assert!(fails("plan", &p).contains("pitch"));
    p["tools"][0]["special"]["pitch_mm"] = json!(1);
    let nc = ok("post", &p)["nc"].clone();
    ok("verify", &json!({"project":p,"nc":nc}));
}

#[test]
fn wider_shank_enters_a_fixture_while_cutter_and_holder_clear() {
    let mut p = project();
    p["machine"]["bodies"] = json!([{"id":"gauge","frame":"table",
        "min_mm":[10.,-1.6,8.],"max_mm":[12.,-1.4,10.]}]);
    p["machine"]["collision_pairs"] = json!([["shank", "gauge"]]);
    p["tools"][0]["shank_diameter_mm"] = json!(4);
    assert_eq!(ok("simulate", &p)["issues"], json!([]));
    p["tools"][0]["shank_diameter_mm"] = json!(8);
    let r = ok("simulate", &p);
    assert!(r["issues"]
        .as_array()
        .unwrap()
        .iter()
        .any(|i| i["pair"] == json!(["shank", "gauge"])));
    assert!(fails("post", &p).contains("gauge"));
}
