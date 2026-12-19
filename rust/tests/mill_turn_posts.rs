//! The machine posts drive one slide. Paired operations always emit the
//! virtual dual program, even when the input uses a specific controller.
mod common;

use axiscam::run;
use common::{fixture, num};
use serde_json::{json, Value};

const POSTS: [&str; 4] = ["linuxcnc", "fanuc", "mitsubishi", "siemens"];

fn controller(part: &mut Value, dialect: &str) {
    for op in part["operations"].as_array_mut().unwrap() {
        op["job"]["post"] = json!(dialect);
    }
}

fn checked_replay(part: &Value, post: &Value) -> Value {
    let req = json!({"project":part,"nc":post["nc"]});
    assert_eq!(run("verify", &req).unwrap(), post["readback"]);
    let replay = run("replay-nc", &req).unwrap();
    assert_eq!(replay["readback"], post["readback"]);
    assert_eq!(replay["simulation"]["issues"], json!([]));
    assert!(!replay["chuck_replay"]["events"]
        .as_array()
        .unwrap()
        .is_empty());
    replay
}

fn reject_edit(part: &Value, original: &str, edit: String) {
    assert_ne!(original, edit);
    let req = json!({"project":part,"nc":edit});
    for command in ["verify", "replay-nc"] {
        assert!(run(command, &req).is_err(), "{command} accepted edited NC");
    }
}

#[test]
fn turning_indexed_drilling_and_continuous_c_round_trip() {
    for name in ["xzc-sleeve", "sleeve"] {
        let mut part = fixture(&format!("{name}.part.json"));
        let y_axis = part["machine"]["model"] == "xyzc";
        let radial = fixture("dual-twin-mill.part.json")["operations"][1].take();
        part["operations"].as_array_mut().unwrap().push(radial);
        part["setups"][0]["origin_mm"][2] = json!(1.25);
        let plan = run("plan", &part).unwrap();
        for dialect in POSTS {
            controller(&mut part, dialect);
            let output = run("post", &part).unwrap();
            let nc = output["nc"].as_str().unwrap();
            assert_eq!(output["post"], dialect);
            assert_eq!(nc.contains(" Y"), y_axis);
            assert_eq!(nc.contains("JCAM_WAIT"), dialect != "linuxcnc");
            assert_eq!(nc.contains("DIAMOF"), dialect == "siemens");
            assert_eq!(nc.contains("G8\n"), dialect == "linuxcnc");
            let diam = matches!(dialect, "fanuc" | "mitsubishi");
            assert_eq!(nc.contains("T101\n"), diam);
            assert!(nc.contains(if diam {
                "G1 X76.0000000"
            } else {
                "G1 X38.0000000"
            }));
            let replay = checked_replay(&part, &output);
            let actual = replay["plan"]["trace"].as_array().unwrap();
            let expected = plan["trace"].as_array().unwrap();
            assert_eq!(actual.len(), expected.len());
            for (got, want) in actual.iter().zip(expected) {
                assert_eq!(got["op"], want["op"]);
                assert_eq!(got["tool"], want["tool"]);
                for axis in 0..5 {
                    assert!((num(&got["q"][axis]) - num(&want["q"][axis])).abs() < 1e-6);
                }
            }
            reject_edit(
                &part,
                nc,
                nc.replacen("M105 P3000", "M105 P3000.00000001", 1),
            );
            reject_edit(&part, nc, nc.replacen(" C90.", " C89.", 1));
        }
    }
}

#[test]
fn signed_c_start_is_optional_and_preserves_full_turns() {
    for name in ["xzc-sleeve", "sleeve"] {
        let mut part = fixture(&format!("{name}.part.json"));
        let original = run("post", &part).unwrap();
        part["operations"][1]["job"]["parameters"]["start_c_deg"] = json!(0);
        assert_eq!(run("post", &part).unwrap()["nc"], original["nc"]);
        part["operations"][1]["job"]["parameters"]["start_c_deg"] = json!(-30.5);
        let output = run("post", &part).unwrap();
        let replay = checked_replay(&part, &output);
        let moves = replay["plan"]["operations"][1]["plan"]["moves"]
            .as_array()
            .unwrap();
        let angles: Vec<_> = moves
            .iter()
            .filter(|m| m["kind"] == "entry")
            .map(|m| num(&m["ac_deg"][1]))
            .collect();
        assert_eq!(angles, [-30.5, 59.5, 149.5, 239.5]);
        part["operations"][1]["job"]["parameters"]["start_c_deg"] = json!(670);
        assert!(run("post", &part).is_err());
    }
}

#[test]
fn opposed_slide_programs_preserve_both_sources_and_reject_an_edited_peer() {
    for prefix in ["", "xyzc-"] {
        for mode in ["turn-mill", "twin-mill"] {
            let mut part = fixture(&format!("{prefix}dual-{mode}.part.json"));
            for dialect in POSTS {
                controller(&mut part, dialect);
                let output = run("post", &part).unwrap();
                assert_eq!(output["post"], "virtual_dual");
                assert_eq!(output["extension"], "dual.jsonl");
                let nc = output["nc"].as_str().unwrap();
                let replay = checked_replay(&part, &output);
                let mut lines = nc.lines();
                let header: Value = serde_json::from_str(lines.next().unwrap()).unwrap();
                assert_eq!(header["virtual"], true);
                assert_eq!(header["schedule"], replay["plan"]["schedule"]);
                assert!(num(&header["schedule"]["groups"][0]["overlap_s"]) > 0.);
                for (i, step) in replay["plan"]["trace"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .enumerate()
                {
                    let emitted: Value = serde_json::from_str(lines.next().unwrap()).unwrap();
                    assert_eq!(emitted, *step);
                    let mapping = &output["readback"]["source_map"][i];
                    assert_eq!(mapping["first_line"], i + 2);
                    assert_eq!(mapping["op"], step["op"]);
                    assert_eq!(mapping["peer_op"], step["peer"]["op"]);
                    assert_eq!(mapping["peer_source"], step["peer"]["source"]);
                    assert_eq!(step["q"][4], step["peer"]["q"][4]);
                }
                assert!(lines.next().is_none());
                // Change only a peer motion block; the header remains intact.
                let mut blocks: Vec<_> = nc.lines().map(str::to_owned).collect();
                let mut row: Value = serde_json::from_str(&blocks[1]).unwrap();
                row["peer"]["q"][0] = json!(17.);
                blocks[1] = row.to_string();
                reject_edit(&part, nc, blocks.join("\n"));
            }
        }
    }
}

#[test]
fn rounded_nc_must_stay_out_of_reserved_grip_in_each_setup() {
    for name in [
        "xzc-sleeve",
        "sleeve",
        "dual-turn-mill",
        "xyzc-dual-turn-mill",
    ] {
        let mut part = fixture(&format!("{name}.part.json"));
        part["setups"][0]["origin_mm"][2] = json!(1.25);
        part["operations"][0]["job"]["parameters"]["profile"][3][0] = json!(19.99999996);
        part["machine"]["turn_blank"]["grip_mm"] = json!(19.9999);
        let posted = run("post", &part).unwrap();
        part["machine"]["turn_blank"]["grip_mm"] = json!(20);
        let req = json!({"project":part,"nc":posted["nc"]});
        for (command, input) in [("post", &part), ("verify", &req), ("replay-nc", &req)] {
            let err = run(command, input).expect_err("Z rounds to the start of the grip");
            assert!(
                err.contains("reserved chuck grip"),
                "{name} {command}: {err}"
            );
        }
    }
}

#[test]
fn invalid_machine_post_and_pair_settings_cannot_export() {
    for name in [
        "xzc-sleeve",
        "sleeve",
        "dual-turn-mill",
        "xyzc-dual-twin-mill",
    ] {
        let part = fixture(&format!("{name}.part.json"));
        let mut mixed = part.clone();
        mixed["operations"][1]["job"]["post"] = json!("siemens");
        let mut grbl = part.clone();
        controller(&mut grbl, "grbl");
        let mut overspeed = part.clone();
        overspeed["machine"]["max_spindle_rpm"] = json!(2500);
        let mut invalid = vec![mixed, grbl, overspeed];
        if part.get("dual_channels").is_some() {
            for field in ["delay_s", "clearance_mm"] {
                let mut bad = part.clone();
                bad["dual_channels"][0][field] = json!(-1);
                invalid.push(bad);
            }
        }
        for project in invalid {
            for command in ["post", "replay-nc"] {
                assert!(run(command, &project).is_err(), "{name} {command}");
            }
        }
    }
}
