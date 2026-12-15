mod common;
use common::*;
use serde_json::{json, Value};

#[test]
fn clearance_and_disable_keep_the_measured_dimensions() {
    let mut part = fixture("arc.part.json");
    let m = &mut part["machine"];
    m["spindle_head"] = head();
    m["bodies"].as_array_mut().unwrap().push(json!({
        "id":"stop","frame":"fixed","min_mm":[3.6,-0.1,83.1],"max_mm":[3.7,0.1,83.2]
    }));
    let at_park = |p: &Value| {
        ok("simulate", p)["issues"]
            .as_array()
            .unwrap()
            .iter()
            .any(|hit| hit["sample"] == 0 && hit["pair"] == json!(["spindle_head", "stop"]))
    };
    assert!(!at_park(&part));
    part["machine"]["spindle_head"]["clearance_mm"] = json!(1);
    assert!(at_park(&part));
    part["machine"]["spindle_head"]["enabled"] = json!(false);
    assert!(!at_park(&part));
}

#[test]
fn mill_heads_have_separate_mounts_and_follow_station_changes() {
    for model in ["xzc-sleeve", "sleeve"] {
        let mut part = fixture(&format!("{model}.part.json"));
        let original = ok("plan", &part);
        let m = &mut part["machine"];
        m["live_axial_head"] = json!({"reference":"tip","axis":"+X","position_mm":[15,80,10],
            "rotation_deg":[0,0,45],"sections":[{"shape":"box","size_mm":[2,4],"length_mm":25}]});
        m["live_radial_head"] = json!({"reference":"holder","axis":"-Y","position_mm":[0,-80,10],
            "sections":[{"shape":"round","size_mm":[3,5],"length_mm":25}]});
        // Reference the actual first trace pose of each live tool.
        let mut body = |tool: &str, id: &str, delta: [f64; 3]| {
            let row = original["trace"]
                .as_array()
                .unwrap()
                .iter()
                .find(|r| r["tool"] == tool)
                .unwrap();
            let q: [f64; 3] = std::array::from_fn(|k| num(&row["q"][k]) + delta[k]);
            m["bodies"]
                .as_array_mut()
                .unwrap()
                .push(json!({"id":id,"frame":"fixed",
                 "min_mm":q.map(|v|v-0.1),"max_mm":q.map(|v|v+0.1)}));
        };
        body("T2", "axial-stop", [25., 90., 10.]);
        body("T3", "radial-stop", [43., -95., 10.]);
        let result = ok("simulate", &part);
        let collision = |r: &Value, head: &str, stop: &str| {
            r["issues"]
                .as_array()
                .unwrap()
                .iter()
                .any(|h| h["pair"] == json!([head, stop]))
        };
        assert!(
            collision(&result, "live_axial_head", "axial-stop"),
            "{model} {result}"
        );
        assert!(collision(&result, "live_radial_head", "radial-stop"));
        assert!(!collision(&result, "live_axial_head", "radial-stop"));
        assert!(result["coverage"]["spindle"]["operations"][0]["head"].is_null());
        assert!(fails("post", &part).contains("live_"));
        part["machine"]["live_axial_head"]["rotation_deg"] = json!([0, 0, 0]);
        part["machine"]["live_radial_head"]["enabled"] = json!(false);
        let moved = ok("simulate", &part);
        assert!(!collision(&moved, "live_axial_head", "axial-stop"));
        assert!(!collision(&moved, "live_radial_head", "radial-stop"));
        assert_eq!(ok("plan", &part)["trace"], original["trace"]);
        part["machine"]["live_axial_head"]["axis"] = json!("bad");
        assert!(!fails("plan", &part).is_empty());
    }
}

fn head() -> Value {
    json!({"sections":[{"shape":"round","length_mm":8,"size_mm":[6,10]},
        {"shape":"box","length_mm":15,"size_mm":[20,24],"offset_mm":[5,0]}]})
}

#[test]
fn tool_side_assembly_uses_the_active_axis_and_blocks_posting() {
    for name in [
        "arc",
        "fourth-axis",
        "indexed-side",
        "xz-sleeve",
        "xzc-sleeve",
        "sleeve",
    ] {
        let mut part = fixture(&format!("{name}.part.json"));
        let m = &mut part["machine"];
        m["spindle_head"] = head();
        let mut q = [num(&m["park"][0]), num(&m["park"][1]), num(&m["park"][2])];
        let axial = matches!(m["model"].as_str(), Some("xyz" | "xyza" | "xyzac"));
        q[if axial { 2 } else { 0 }] += 54.;
        m["bodies"]
            .as_array_mut()
            .unwrap()
            .push(json!({"frame":"fixed","id":"stop",
            "min_mm":q.map(|x|x-0.2),"max_mm":q.map(|x|x+0.2)}));
        let result = ok("simulate", &part);
        assert!(
            result["issues"]
                .as_array()
                .unwrap()
                .iter()
                .any(|hit| hit["pair"] == json!(["spindle_head", "stop"]) && hit["section"] == 2),
            "{name}"
        );
        assert!(fails("post", &part).contains("spindle_head"), "{name}");
    }
}

#[test]
fn stock_and_headstock_checks_are_independent_of_rendering() {
    let mut part = fixture("arc.part.json");
    part["machine"]["spindle_head"] = head();
    part["inspection_stock"] = json!({"min_mm":[-2,-2,84],"max_mm":[2,2,87]});
    let preview = ok("replay-nc", &json!({"project":part,"fine_preview":true}));
    assert!(preview["simulation"]["issues"]
        .as_array()
        .unwrap()
        .iter()
        .any(|hit| hit["pair"] == json!(["spindle_head", "stock"])));
    part["machine"]["spindle_head"]["sections"][0]["size_mm"][0] = json!(-1);
    assert!(!fails("plan", &part).is_empty());
    let mut lathe = fixture("sleeve.part.json");
    lathe["machine"]["headstock"] = head();
    let clear = ok("simulate", &lathe);
    assert_eq!(clear["coverage"]["spindle"]["contacts"], 0);
    lathe["machine"]["headstock"]["clearance_mm"] = json!(1000);
    assert!(num(&ok("simulate", &lathe)["coverage"]["spindle"]["contacts"]) > 0.);
    lathe["machine"]["headstock"]["enabled"] = json!(false);
    assert!(ok("simulate", &lathe)["coverage"]["spindle"].is_null());

    let mut job = fixture("lathe-shaft.lathe.json");
    job["machine"]["headstock"] = head();
    assert!(ok("simulate", &job)["simulation"]["collisions"]
        .as_array()
        .unwrap()
        .is_empty());
    job["machine"]["headstock"]["clearance_mm"] = json!(1000);
    assert!(ok("simulate", &job)["simulation"]["collisions"]
        .as_array()
        .unwrap()
        .iter()
        .any(|hit| hit["kind"] == "headstock"));
    job["machine"]["headstock"]["enabled"] = json!(false);
    assert!(ok("simulate", &job)["simulation"]["collisions"]
        .as_array()
        .unwrap()
        .is_empty());
}
