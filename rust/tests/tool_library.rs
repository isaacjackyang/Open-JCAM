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

#[test]
fn rotary_fixture_checks_the_exposed_shank_only_above_the_flutes() {
    let mut p = fixture("fourth-axis.part.json");
    p["operations"] = json!([p["operations"][1]]);
    p["inspection_stock"] = json!({"min_mm":[-2,-7,-1],"max_mm":[20,1,1],"pitch_mm":1});
    p["fixture_avoidance"] = json!({"strategy":"lift","safe_z_mm":5,"clearance_mm":0.25});
    // At A90 the jaw is 4 mm from the first hole, at Z=6..7. With the tip at
    // Z=-4 the flutes end at Z=4 and the holder starts at Z=14.
    p["scene_objects"] = json!([{"id":"jaw","name":"jaw","role":"fixture",
        "min_mm":[-4.5,6,-0.4],"max_mm":[-4,7,0.4],"offset_mm":[0,0,0],
        "mesh":[[[0,0,0],[1,1,1],[1,0,1]]]}]);
    let original = ok("post", &p)["nc"].clone();
    p["tools"][3]["shank_diameter_mm"] = json!(3);
    assert_eq!(ok("post", &p)["nc"], original);

    p["tools"][3]["shank_diameter_mm"] = json!(10);
    let routed = ok("post", &p)["nc"].clone();
    assert_ne!(routed, original);
    assert!(fails("verify", &json!({"project":p,"nc":original})).contains("A90"));
    let replay = ok("replay-nc", &json!({"project":p,"nc":routed}));
    let plan = &replay["plan"];
    let routing = &plan["operations"][0]["plan"]["fixture_routing"];
    assert_eq!(num(&routing["skipped_cut_spans"]), 1.);
    let holes: Vec<_> = plan["trace"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["kind"] == "entry")
        .map(|row| num(&row["q"][0]))
        .collect();
    assert_eq!(holes, [15.]);

    // With no exposed shank, the original path must still be available.
    p["tools"][3]["flute_mm"] = json!(18);
    assert_eq!(ok("post", &p)["nc"], original);
    p["tools"][3]["flute_mm"] = json!(8);
    p["operations"][0]["job"]["parameters"]["holes"] = json!([[0, 0]]);
    for command in ["simulate", "post"] {
        assert!(fails(command, &p).contains("rotary fixture blocks every cutting pass"));
    }

    // Lower the jaw to Z=1..2, alongside only the 3 mm cutting diameter.
    p["scene_objects"][0]["offset_mm"] = json!([0, -5, 0]);
    ok("post", &p);
}
