//! Integration coverage for non-destructive edits, stock and checked NC.
mod common;
use common::*;
use serde_json::{json, Value};

fn project() -> Value {
    let mut part = fixture("sloped-plate.part.json");
    let settings = job(
        "centerline",
        None,
        json!({
            "path":[[4,4],[22,4],[22,16],[4,16],[4,4]], "depth":1, "down":1
        }),
    );
    part["operations"] = json!([{"id":"outline","setup":"top","tool":"T1","job":settings}]);
    part
}

fn editable(part: &mut Value) -> Value {
    part["operations"][0]["path_edits"] = json!({"actions":[]});
    let mut index = ok("plan", part)["operations"][0]["plan"]["path_edit"].take();
    part["operations"][0]["path_edits"]["source"] = index["source"].take();
    index["segments"].take()
}

fn with(part: &mut Value, actions: Value) -> Value {
    part["operations"][0]["path_edits"]["actions"] = actions;
    ok("plan", part)["operations"][0]["plan"].take()
}

fn replay(part: &Value) -> String {
    let nc = ok("post", part)["nc"].as_str().unwrap().to_owned();
    ok("verify", &json!({"project":part,"nc":nc}));
    nc
}

#[test]
fn stroke_order_trim_and_explicit_retracts_survive_posting() {
    let mut p = project();
    let mut source = ok("plan", &p)["operations"][0]["plan"].take();
    let spans = editable(&mut p);
    assert_eq!(spans.as_array().unwrap().len(), 4);
    assert_eq!(
        passes(&source),
        passes(&ok("plan", &p)["operations"][0]["plan"])
    );
    source = with(
        &mut p,
        json!([
            {"kind":"start","first":2,"last":2,"at":0.5},
            {"kind":"reverse","first":1,"last":4}
        ]),
    );
    assert_eq!(
        passes(&source),
        vec![vec![
            [22., 10., -1.],
            [22., 4., -1.],
            [4., 4., -1.],
            [4., 16., -1.],
            [22., 16., -1.],
            [22., 10., -1.]
        ]]
    );
    replay(&p);
    source = with(
        &mut p,
        json!([
            {"kind":"delete","first":2,"last":2},
            {"kind":"trim","first":1,"last":1,"from":0.25,"to":0.75},
            {"kind":"split","first":3,"last":3,"at":0.5},
            {"kind":"via","first":4,"last":4,"via_mm":[8,9]}
        ]),
    );
    let rows = passes(&source);
    assert_eq!(
        rows,
        vec![
            vec![[8.5, 4., -1.], [17.5, 4., -1.]],
            vec![[22., 16., -1.], [13., 16., -1.]],
            vec![[13., 16., -1.], [4., 16., -1.]],
            vec![[4., 16., -1.], [4., 4., -1.]]
        ]
    );
    let way = source["moves"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["link_role"] == "waypoint")
        .unwrap();
    assert_eq!(way["kind"], "rapid");
    assert_near(num(&way["xyz"][0]), 8., 1e-9);
    assert_near(num(&way["xyz"][1]), 9., 1e-9);
    assert!(num(&way["xyz"][2]) > 0.);
    replay(&p);
}

#[test]
fn local_feed_is_a_ceiling_across_corner_splits_and_regenerated_links() {
    let mut p = project();
    p["operations"][0]["links"] = json!({"lead_in":{"mode":"line","distance_mm":1}});
    p["operations"][0]["corner_slowdown"] =
        json!({"angle_deg":20,"min_feed_percent":35,"distance_mm":1});
    p["operations"][0]["safe_plane_mm"] = json!(9.);
    editable(&mut p);
    let plan = with(
        &mut p,
        json!([
            {"kind":"feed","first":2,"last":2,"feed_mm_min":25},
            {"kind":"feed","first":1,"last":3,"feed_mm_min":30}
        ]),
    );
    let mut count = 0;
    for movement in plan["moves"].as_array().unwrap() {
        let xy = &movement["xyz"];
        if movement["kind"] == "cut" && num(&xy[0]) == 22. && num(&xy[1]) > 4. {
            assert!(num(&movement["feed_mm_min"]) <= 25.);
            count += 1;
        }
    }
    assert!(count > 1);
    assert!(replay(&p).contains("F25"));
}

#[test]
fn spindle_limits_are_modal_only_over_the_selected_cuts() {
    let mut p = project();
    p["operations"][0]["safe_plane_mm"] = json!(9);
    editable(&mut p);
    let plan = with(
        &mut p,
        json!([
            {"kind":"spindle","first":2,"last":3,"spindle_rpm":1500},
            {"kind":"feed","first":2,"last":2,"feed_mm_min":75}
        ]),
    );
    let cuts: Vec<_> = plan["moves"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["kind"] == "cut")
        .collect();
    assert_near(num(&cuts[1]["feed_mm_min"]), 75., 1e-6);
    assert_near(num(&cuts[2]["feed_mm_min"]), 120., 1e-6);
    for post in ["linuxcnc", "fanuc", "mitsubishi", "siemens", "grbl"] {
        p["operations"][0]["job"]["post"] = json!(post);
        let nc = replay(&p);
        assert_eq!(nc.matches("S1500").count(), 1, "{nc}");
        assert!(nc.split_once("S1500").unwrap().1.contains("S3000"), "{nc}");
        let changed = nc.replace("S1500", "S1600");
        fails("verify", &json!({"project":p,"nc":changed}));
    }
    p["operations"][0]["job"]["spindle_rpm"] = json!(1000);
    assert!(fails("post", &p).contains("spindle limit exceeds"));
}

#[test]
fn edits_are_bound_to_the_computed_geometry_and_setup() {
    let mut p = project();
    editable(&mut p);
    with(&mut p, json!([{"kind":"delete","first":1,"last":1}]));
    let mut stale = p.clone();
    stale["operations"][0]["job"]["parameters"]["path"][1][0] = json!(21);
    assert!(fails("post", &stale).contains("stale path edits"));
    stale = p.clone();
    stale["setups"][0]["model_origin_mm"][0] = json!(1);
    assert!(fails("plan", &stale).contains("stale path edits"));
    p["operations"][0]["path_edits"]["actions"][0]["last"] = json!(4);
    assert!(fails("plan", &p).contains("removed all"));
    p["operations"][0]["path_edits"]["actions"][0]["last"] = json!(5);
    assert!(fails("plan", &p).contains("invalid path edit selection"));
    p["operations"][0]["path_edits"]["actions"] =
        json!([{"kind":"split","first":1,"last":1,"at":0}]);
    assert!(fails("plan", &p).contains("inside the segment"));
    let mut drill = fixture("sloped-plate.part.json");
    drill["operations"] = json!([drill["operations"][3]]);
    drill["operations"][0]["path_edits"] = json!({"actions":[]});
    assert!(fails("plan", &drill).contains("path edits require"));
}

#[test]
fn editing_a_roughing_pass_changes_the_stock_seen_by_the_rest_tool() {
    let mut p = fixture("sloped-plate.part.json");
    let before = ok("plan", &p);
    let segments = editable(&mut p);
    let to = segments.as_array().unwrap().len();
    with(&mut p, json!([{"kind":"delete","first":2,"last":to}]));
    let after = ok("plan", &p);
    assert_ne!(
        before["operations"][0]["stock_grid"],
        after["operations"][0]["stock_grid"]
    );
    assert_ne!(
        before["operations"][1]["plan"]["moves"],
        after["operations"][1]["plan"]["moves"]
    );
    replay(&p);
}
