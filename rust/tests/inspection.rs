//! Exercise the CLI, the MCP surface and the same obstacles as the WASM tests.
mod common;
use common::*;
use serde_json::{json, Value};

fn cases() -> Value {
    serde_json::from_str(include_str!("../../tests/fixtures/inspection.json")).unwrap()
}

#[test]
fn completed_does_not_mean_passed() {
    let data = Temp::new();
    let mut client = Mcp::start(data.path());
    let mut p = fixture("arc.part.json");
    let nc = ok("post", &p)["nc"].clone();
    let plain = ok("inspect-summary", &p);
    assert_eq!(plain["verdict"], "limited");
    assert_eq!(plain["readback"]["status"], "not_checked");
    assert_eq!(plain["scope"]["virtual_only"], true);
    let with_nc = ok("inspect-summary", &json!({"project":p,"nc":nc}));
    assert_eq!(with_nc["readback"]["status"], "matched");
    assert_eq!(
        with_nc["nc_sha256"],
        sha256_hex(nc.as_str().unwrap().as_bytes())
    );
    assert_eq!(
        with_nc,
        client.ok(
            "inspect_part",
            json!({"project":p,"summary_only":true,"nc":nc})
        )
    );
    let wrong = ok(
        "inspect-summary",
        &json!({"project":p,"nc":"G0 X123\nM30\n"}),
    );
    assert_eq!(wrong["readback"]["status"], "rejected");
    assert_eq!(wrong["verdict"], "readback_failed");
    assert!(client
        .call("inspect_part", json!({"project":p,"summary_only":"true"}))
        .is_err());
    assert!(client
        .call("inspect_part", json!({"project":p,"nc":nc}))
        .is_err());
    p["machine"]["near_mm"] = json!(0.1);
    p["machine"]["limits"][0][1] = json!(10);
    let changed = ok("inspect-summary", &json!({"project":p,"nc":nc}));
    assert_ne!(changed["project_sha256"], plain["project_sha256"]);
    assert_eq!(changed["completed"], true);
    assert_eq!(changed["verdict"], "overtravel");
    assert_eq!(changed["events"]["counts"]["overtravel"], 21);
    assert_eq!(changed["events"]["first"]["sample"], 1);
    assert_eq!(changed["readback"]["reason"], "inspection_blocked");
    assert_eq!(
        changed,
        client.ok(
            "inspect_part",
            json!({"project":p,"summary_only":true,"nc":nc})
        )
    );
}

#[test]
fn turning_first_difference_and_full_count() {
    let data = Temp::new();
    let mut client = Mcp::start(data.path());
    let job = &cases()["thread"];
    let blocked = ok("inspect-summary", job);
    assert_eq!(
        blocked,
        client.ok("inspect_part", json!({"project":job,"summary_only":true}))
    );
    assert_eq!(blocked["verdict"], "collision");
    assert_eq!(blocked["events"]["count"], 85);
    assert_eq!(blocked["events"]["listed"], 50);
    let mut p = fixture("lathe-shaft.lathe.json");
    p["machine"]["controller"] = json!("linuxcnc");
    let output = ok("post", &json!({"project":p,"include_report":true}));
    let nc_check = ok("inspect-summary", &json!({"project":p,"nc":output["nc"]}));
    assert_eq!(output["report"]["inspection_summary"], nc_check);
    assert_eq!(output["report"]["export_allowed"], true);
    assert!(fails(
        "inspect-summary",
        &json!({"project":p,"preview_pitch_mm":0.5})
    )
    .contains("full precision"));
    assert!(fails("post", &json!({"project":job,"include_report":true})).contains("collision"));
    let nc = ok("post", &p)["nc"].as_str().unwrap().replacen(
        "G2 X31.2 Z-46. R1.6",
        "G3 X31.2 Z-46. R1.6",
        1,
    );
    let report = ok(
        "inspect-summary",
        &json!({"project":p,"nc":nc,"include_report":true}),
    );
    let brief = &report["inspection_summary"];
    assert_eq!(
        brief,
        &client.ok(
            "inspect_part",
            json!({"project":p,"summary_only":true,"nc":nc})
        )
    );
    assert_eq!(brief["readback"]["status"], "different");
    assert_eq!(brief["readback"]["differences"][0]["line"], 111);
    assert_eq!(report["export_allowed"], false);
}

#[test]
fn radial_holder_and_rotating_jaws() {
    let cases = cases();
    let mut dual = fixture("xyzc-dual-turn-mill.part.json");
    let scope = ok("inspect-summary", &dual);
    assert_eq!(scope["verdict"], "limited");
    assert_eq!(
        scope["scope"]["not_checked"],
        json!(["workpiece_envelopes"])
    );
    let mut fallback = dual.clone();
    fallback["machine"]["live_axial_head"]["enabled"] = json!(false);
    let result = ok("inspect-summary", &fallback);
    assert_eq!(
        result["scope"]["spindle"]["operations"][1]["head"],
        "spindle_head"
    );
    let mut complete = fixture("lathe-shaft.lathe.json");
    complete["machine"]["headstock"] = dual["machine"]["headstock"].clone();
    assert_eq!(ok("inspect-summary", &complete)["verdict"], "passed");
    let mut turn = dual.clone();
    turn.as_object_mut().unwrap().remove("dual_channels");
    turn["operations"]
        .as_array_mut()
        .unwrap()
        .retain(|op| op["id"] == "OD");
    turn["machine"]["collision_pairs"]
        .as_array_mut()
        .unwrap()
        .push(json!(["holder", "stop"]));
    for bounds in cases["holder"].as_array().unwrap() {
        let mut p = turn.clone();
        p["machine"]["bodies"].as_array_mut().unwrap().push(json!({"id":"stop","frame":"fixed","min_mm":bounds["min_mm"],"max_mm":bounds["max_mm"]}));
        let summary = ok("inspect-summary", &p);
        assert_eq!(summary["verdict"] == "collision", bounds["contact"]);
        if bounds["contact"] == true {
            assert_eq!(
                summary["events"]["first"]["pair"],
                json!(["holder", "stop"])
            );
        }
    }
    dual["machine"]["live_axial_head"] = cases["live_axial_head"].clone();
    let mut counts = vec![];
    for center in cases["jaws"].as_array().unwrap() {
        let (x, y) = (num(&center[0]), num(&center[1]));
        let mut p = dual.clone();
        p["machine"]["bodies"].as_array_mut().unwrap().push(
            json!({"id":"stop","frame":"chuck_c","min_mm":[x-1.,y-1.,-2],"max_mm":[x+1.,y+1.,0]}),
        );
        let summary = ok("inspect-summary", &p);
        let count = num(&summary["events"]["count"]);
        if count > 0. {
            assert_eq!(summary["events"]["first"]["channel"], 2);
        }
        counts.push(count);
    }
    assert!(counts[0] > 0.);
    assert_eq!(counts[0], counts[1]);
    assert_eq!(counts[2], 0.);
}
