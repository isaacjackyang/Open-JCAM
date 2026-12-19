//! Part-workflow contracts from the archived test_lathe.py. The separate
//! lathe editor uses a different project format and controller profiles.
mod common;

use axiscam::run;
use common::{assert_near, example, fixture, near_tree, num};
use serde_json::{json, Value};

const POSTS: [&str; 4] = ["linuxcnc", "siemens", "fanuc", "mitsubishi"];

fn single(file: &str, method: &str, tool: &str) -> Value {
    let mut part = fixture(file);
    part["operations"] = json!([{
        "id": method, "tool": tool, "setup": "top", "job": example(method)
    }]);
    part
}

fn reject_edit(part: &Value, nc: &str, from: &str, to: &str) {
    let edited = nc.replacen(from, to, 1);
    assert_ne!(edited, nc);
    let input = json!({"project":part, "nc":edited});
    for command in ["verify", "replay-nc"] {
        assert!(run(command, &input).is_err(), "{command} accepted {to}");
    }
}

#[test]
fn turning_models_and_posts() {
    for name in ["xz-sleeve", "xzc-sleeve", "sleeve"] {
        let mut part = fixture(&format!("{name}.part.json"));
        let blank = &mut part["machine"]["turn_blank"];
        blank["axial_bins"] = json!(16);
        blank["radial_bins"] = json!(12);
        blank["grip_mm"] = json!(8);
        let plan = run("plan", &part).unwrap();
        for dialect in POSTS {
            for op in part["operations"].as_array_mut().unwrap() {
                op["job"]["post"] = json!(dialect);
            }
            let post = run("post", &part).unwrap();
            let nc = post["nc"].as_str().unwrap();
            let moves: Vec<_> = nc.lines().filter(|line| line.starts_with("G1 ")).collect();
            assert!(!moves.is_empty(), "{name} {dialect}");
            let model = &part["machine"]["model"];
            assert_eq!(moves.iter().any(|m| m.contains(" Y")), model == "xyzc");
            assert_eq!(moves.iter().any(|m| m.contains(" C")), model != "xz");
            if matches!(dialect, "fanuc" | "mitsubishi") {
                assert!(nc.lines().any(|line| line == "T101"));
                assert!(moves[0].starts_with("G1 X76."));
            } else {
                assert!(moves[0].starts_with("G1 X38."));
                let mode = if dialect == "siemens" { "DIAMOF" } else { "G8" };
                assert!(nc.lines().any(|line| line == mode));
            }
            if model != "xz" && dialect != "linuxcnc" {
                assert!(nc.contains("JCAM_WAIT P0 L1 Q5."));
                assert!(!nc.contains("M66 "));
                reject_edit(&part, nc, "WAIT P0", "WAIT P1");
            }
            let input = json!({"project":part, "nc":nc});
            assert_eq!(run("verify", &input).unwrap(), post["readback"]);
            let replay = run("replay-nc", &input).unwrap();
            let before = plan["trace"].as_array().unwrap();
            let after = replay["plan"]["trace"].as_array().unwrap();
            assert_eq!(before.len(), after.len());
            for (a, b) in before.iter().zip(after) {
                near_tree(&a["q"], &b["q"], 1e-7);
            }
            assert!(!replay["chuck_replay"]["events"]
                .as_array()
                .unwrap()
                .is_empty());
            reject_edit(&part, nc, "G1 X", "G1 X1");
        }
    }
}

#[test]
fn reject_missing_axes_and_grip() {
    let mut live = single("xzc-sleeve.part.json", "live_axial", "T2");
    live["machine"]["model"] = json!("xz");
    live["machine_profile_architecture"] = json!("xz");
    let pocket = single("xzc-sleeve.part.json", "live_face_pocket", "T2");
    let mut with_y = pocket.clone();
    with_y["machine"]["model"] = json!("xyzc");
    with_y["machine_profile_architecture"] = json!("xyzc");
    let plan = run("plan", &with_y).unwrap();
    assert!(plan["trace"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| num(&r["q"][1]) != 0.));

    let mut grip = fixture("xz-sleeve.part.json");
    grip["machine"]["turn_blank"]["grip_mm"] = json!(21);
    for (part, reason) in [
        (live, "incompatible"),
        (pocket, "absent axis"),
        (grip, "grip"),
    ] {
        for command in ["plan", "post"] {
            let error = run(command, &part).unwrap_err();
            assert!(error.contains(reason), "{command}: {error}");
        }
    }
    let mut grbl = fixture("xz-sleeve.part.json");
    grbl["operations"][0]["job"]["post"] = json!("grbl");
    assert!(run("post", &grbl).unwrap_err().contains("GRBL"));
}

#[test]
fn tool_change_count() {
    // The same T101 denotes station 101 with M6, or station 1 + offset 1.
    // Only the latter counts as a tool change by itself.
    let mut part = fixture("xz-sleeve.part.json");
    part["machine"]["timing"] = json!({"tool_change_s": 7.5});
    for dialect in POSTS {
        let combined = matches!(dialect, "fanuc" | "mitsubishi");
        part["tools"][0]["slot"] = json!(if combined { 1 } else { 101 });
        part["operations"][0]["job"]["post"] = json!(dialect);
        let post = run("post", &part).unwrap();
        let words: Vec<_> = post["nc"].as_str().unwrap().split_whitespace().collect();
        assert!(words.contains(&"T101"));
        assert_eq!(words.contains(&"M6"), !combined);
        let timing = run("estimate-time", &part).unwrap();
        let op = &timing["operations"][0];
        let changes = op["events"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| e["id"] == "tool_change_s")
            .count();
        assert_eq!(changes, 1, "{dialect}");
        assert_eq!(op["tool_change_s"], 7.5);
    }
}

#[test]
fn synchronized_feed() {
    let mut part = single("xz-sleeve.part.json", "turn_thread", "T1");
    let job = &mut part["operations"][0]["job"];
    job["spindle_rpm"] = json!(250);
    job["parameters"]["hand"] = json!("left");
    job["parameters"]["starts"] = json!(2);
    job["parameters"]["pitch"] = json!(1.25);
    for (dialect, block, lead) in [
        ("linuxcnc", "G33 Z", "K"),
        ("siemens", "G33 Z", "K"),
        ("fanuc", "G32 Z", "F"),
        ("mitsubishi", "G33 Z", "F"),
    ] {
        part["operations"][0]["job"]["post"] = json!(dialect);
        let post = run("post", &part).unwrap();
        let nc = post["nc"].as_str().unwrap();
        let lines: Vec<_> = nc.lines().collect();
        let input = json!({"project":part, "nc":nc});
        let replay = run("replay-nc", &input).unwrap();
        let trace = replay["plan"]["trace"].as_array().unwrap();
        let mut passes = 0;
        for pair in trace.windows(2) {
            let row = &pair[1];
            let Some(sync) = row.get("spindle_sync") else {
                continue;
            };
            let line = lines[row["nc_line"].as_u64().unwrap() as usize - 1];
            assert!(line.starts_with(block) && line.ends_with(&format!("{lead}2.5000000")));
            assert_eq!(num(&sync["direction"]), -1.);
            assert_eq!(num(&sync["lead_mm"]), 2.5);
            assert_eq!(num(&sync["nominal_rpm"]), 250.);
            let distance = num(&pair[0]["q"][2]) - num(&row["q"][2]);
            assert!(distance > 0.);
            assert_near(num(&sync["signed_revolutions"]), -distance / 2.5, 1e-8);
            assert_near(num(&row["motion_s"]), 60. * distance / 625., 1e-8);
            passes += 1;
        }
        assert_eq!(passes, 8, "{dialect} should cut four depths per start");
        reject_edit(
            &part,
            nc,
            &format!("{lead}2.5000000"),
            &format!("{lead}1.2500000"),
        );
    }
}
