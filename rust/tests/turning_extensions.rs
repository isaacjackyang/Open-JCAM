mod common;
use common::*;
use serde_json::{json, Value};

fn shaft() -> Value {
    let mut p = fixture("lathe-shaft.lathe.json");
    p["machine"]["controller"] = json!("fanuc");
    p["simulation"] = json!({"cell_mm":0.1});
    p["operations"].as_array_mut().unwrap().truncate(1);
    p
}

#[test]
fn stationary_supports_have_real_contact_and_export_gates() {
    let mut p = shaft();
    let nc = ok("post", &p)["nc"].clone();
    for key in ["tailstock", "sub_spindle"] {
        p["machine"][key] = json!({"z_mm":75,"length_mm":25,"od_mm":24});
        if key == "tailstock" {
            p["machine"][key]["point_mm"] = json!(8);
        }
        assert_eq!(ok("post", &p)["nc"], nc);
        p["machine"][key]["z_mm"] = json!(1);
        p["machine"][key]["clearance_mm"] = json!(1.);
        let v = ok("verify", &json!({"project":p,"nc":nc}));
        assert_eq!(v["export_allowed"], false);
        let hit = &v["simulation"]["collisions"][0];
        assert_eq!(hit["kind"], key, "{hit}");
        assert!(hit["line"].is_number() && hit["component"].is_string());
        assert!(fails("post", &p).contains(key));
        p["machine"][key]["z_mm"] = json!(-1);
        assert!(fails("plan", &p).contains("front_mm"));
        p["machine"].as_object_mut().unwrap().remove(key);
    }
}

#[test]
fn two_block_od_rough_and_finish_follow_the_profile_and_original_lines() {
    let p = shaft();
    let nc="G18 G21 G40 G99\nT0101\nG97 S750 M3\nG0 X54. Z3.\nG71 U2. R0.5\nG71 P100 Q130 U0.4 W0.1 F0.2\nN100 G0 X36.\nN110 G1 Z-10. F0.08\nN120 X42. Z-13.\nN130 Z-24.\nG70 P100 Q130\nM30";
    let verify = |nc: &str| json!({"project":p,"nc":nc});
    let result = ok("verify", &verify(nc));
    let parsed = &result["readback"]["cycles"];
    assert_eq!(parsed[0]["code"], "G71");
    assert_eq!(parsed[0]["line"], 5);
    assert!(num(&parsed[0]["moves"]) > 16.);
    assert_eq!(parsed[1]["code"], "G70");
    assert_eq!(parsed[1]["line"], 11);
    assert_eq!(parsed[1]["moves"], 5);
    assert!(num(&result["simulation"]["removed_mm3"]) > 100.);
    assert_eq!(result["export_allowed"], false);
    assert!(fails("verify", &verify(&nc.replace("N110 G1", "N110 G2"))).contains("line 5"));
    assert!(fails("verify", &verify(&nc.replace("N110 G1", "N100 G1"))).contains("N label"));
    assert!(fails("verify", &verify(&nc.replace("N120 X", "N109 X"))).contains("N label"));
    assert!(fails("verify", &verify(&nc.replace("U2.", "U0.00001"))).contains("4096"));
    assert!(fails("verify", &verify(&nc.replace("Q130", "Q135"))).contains("canned cycle"));
    assert!(fails("verify", &verify(&nc.replace("X42.", "X32."))).contains("profile"));
}

#[test]
fn radial_g76_expands_to_the_same_toolpath_and_section_as_the_g32_post() {
    let mut p = json!({
        "version":1,"kind":"lathe","machine":{"controller":"fanuc"},
        "stock":{"od_mm":20,"length_mm":40,"front_mm":0},
        "profile":{"od":[[0,20],[-34,20]]},"chuck":{"z_mm":-35},
        "tools":[{"id":"T7","type":"thread","insert":{"angle_deg":60,"tip_radius_mm":0.1}}],
        "operations":[{"id":"thread","method":"thread","tool":"T7","pitch_mm":1.5,"d_mm":20,"z_start_mm":3.75,
            "z_end_mm":-23.25,"depth_mm":0.92,"first_depth_mm":0.23,"infeed":"radial","rpm":600}]
    });
    let conventional = ok("verify", &p);
    p["operations"][0]["use_g76"] = json!(true);
    let compact = ok("post", &p);
    let text = compact["nc"].as_str().unwrap();
    assert_eq!(text.matches("G76").count(), 2, "{text}");
    let v = ok("verify", &json!({"project":p,"nc":text}));
    assert_eq!(v["export_allowed"], true);
    assert_eq!(v["readback"]["cycles"][0]["code"], "G76");
    assert_eq!(v["readback"]["matches_plan"], true);
    let a = num(&conventional["simulation"]["removed_mm3"]);
    let b = num(&v["simulation"]["removed_mm3"]);
    assert!((a - b).abs() / a < 0.002, "{a} and {b}");
    for (from, to) in [
        ("P010000", "P010100"),
        ("Q20 ", "Q0 "),
        ("F1.5", "F0.00000001"),
    ] {
        let nc = text.replace(from, to);
        assert_ne!(nc, text);
        assert!(fails("verify", &json!({"project":p,"nc":nc})).contains("G76"));
    }
    p["operations"][0]["infeed"] = json!("flank");
    assert!(fails("post", &p).contains("radial"));
    p["operations"][0]["infeed"] = json!("radial");
    p["operations"][0]["first_depth_mm"] = json!(0.000001);
    p["operations"][0]["min_depth_mm"] = json!(0.000001);
    assert!(fails("plan", &p).contains("4096"));
}

#[test]
fn channel_files_roundtrip_at_park_and_reject_wrong_clock_motion_and_ack() {
    for name in [
        "xyzc-dual-turn-mill.part.json",
        "dual-twin-mill.part.json",
        "sleeve.part.json",
    ] {
        let mut p = fixture(name);
        if name == "sleeve.part.json" {
            p["dual_channels"] = json!([{"first":"bolt","second":"wrap","mode":"twin_mill"}]);
        }
        let post = ok("post", &p);
        let pair = &post["channel_programs"];
        let request = |pair: &Value| json!({"project":p,"nc":pair.to_string()});
        let read = ok("verify", &request(pair));
        assert_eq!(read["verification"], "virtual_channel_pair_readback");
        let one = pair["ch1"].as_str().unwrap();
        let two = pair["ch2"].as_str().unwrap();
        assert_eq!(one.lines().count(), two.lines().count());
        assert_eq!(
            one.lines().count(),
            post["nc"].as_str().unwrap().lines().count()
        );
        let begin: Value = serde_json::from_str(one.lines().nth(1).unwrap()).unwrap();
        let peer: Value = serde_json::from_str(two.lines().nth(1).unwrap()).unwrap();
        assert_eq!(begin["signal"], peer["await"]);
        assert_eq!(begin["await"], peer["signal"]);
        assert_eq!(
            read["interlocks"]["barriers"],
            if name == "sleeve.part.json" { 4 } else { 2 }
        );
        if name == "sleeve.part.json" {
            assert_eq!(peer["kind"], "idle");
        }
        for needle in ["CH1.ready", "elapsed_s", "shared_c_deg", "parked"] {
            let mut bad = pair.clone();
            bad["ch2"] = json!(two.replacen(needle, "corrupt", 1));
            assert!(fails("verify", &request(&bad)).contains("CH2"));
        }
        let mut bad = pair.clone();
        bad["ch2"] = json!(one);
        assert!(fails("verify", &request(&bad)).contains("CH2"));
    }
}

#[test]
fn g71_and_optional_g70_roundtrip_verified_plan_and_reject_changed_profile() {
    let mut p = shaft();
    p["profile"]["od"] = json!([[0, 28], [-15, 28], [-15, 36], [-26, 36]]);
    p["operations"] = json!([{"id":"rough","method":"rough","tool":"T1","use_g71":true,
      "allowance_mm":0.2,"feed_mm_rev":0.25,"finish_feed_mm_rev":0.12,"doc_mm":2.0}]);
    let mut left = vec![];
    for finish in [false, true] {
        p["operations"][0]["use_g70"] = json!(finish);
        let nc = ok("post", &p)["nc"].as_str().unwrap().to_owned();
        assert_eq!(nc.matches("G71 ").count(), 2);
        assert_eq!(nc.contains("G70 "), finish);
        let result = ok("verify", &json!({"project":p,"nc":nc}));
        assert_eq!(result["export_allowed"], true);
        assert_eq!(result["readback"]["matches_plan"], true);
        assert_eq!(
            result["readback"]["cycles"].as_array().unwrap().len(),
            if finish { 2 } else { 1 }
        );
        assert_eq!(result["simulation"]["collision_count"], 0);
        assert!(num(&result["simulation"]["compare"]["overcut_mm"]) <= 0.002);
        left.push(num(&result["simulation"]["remaining_mm3"]));
        let edited = nc.replacen("G71 U2.", "G71 U1.", 1);
        assert_ne!(nc, edited);
        let checked = ok("verify", &json!({"project":p,"nc":edited}));
        assert_eq!(checked["export_allowed"], false);
        assert_eq!(checked["readback"]["matches_plan"], false);
    }
    assert!(left[1] < left[0]);
    p["operations"][0]["use_g76"] = json!(true);
    assert!(fails("plan", &p).contains("G76"));
    p["operations"][0]["use_g76"] = json!(false);
    p["operations"][0]["use_g71"] = json!(false);
    assert!(fails("plan", &p).contains("G70"));
    p["operations"][0]["use_g71"] = json!(true);
    p["profile"]["od"] = json!([[0, 28], [-15, 28], [-18, 26]]);
    assert!(fails("post", &p).contains("monotone"));
}
