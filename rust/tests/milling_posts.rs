//! End-to-end milling post, readback and machine enclosure contracts.
mod common;

use axiscam::run;
use common::fixture;
use serde_json::{json, Value};

fn mill(model: &str, dialect: &str) -> Value {
    let mut part = fixture("fourth-axis.part.json");
    part["machine"]["model"] = json!(model);
    let ops = part["operations"].as_array_mut().unwrap();
    match model {
        "xyz" => ops.truncate(1),
        "xyza" => (),
        "xyzac" => {
            ops[1]["job"]["method"] = json!("index5");
            ops[1]["job"]["parameters"]["c_deg"] = json!(32.);
        }
        _ => unreachable!(),
    }
    for op in ops {
        op["job"]["post"] = json!(dialect);
    }
    part["setups"][0]["origin_mm"] = json!([2.25, -0.5, 3.75]);
    part["setups"][0]["wcs"] = json!(55);
    part["inspection_stock"] = json!({"min_mm":[-8,-8,-10],"max_mm":[30,24,0],"pitch_mm":2.});
    part
}

#[test]
fn milling_controller_matrix() {
    for model in ["xyz", "xyza", "xyzac"] {
        for dialect in ["linuxcnc", "fanuc", "siemens", "mitsubishi", "grbl"] {
            let part = mill(model, dialect);
            if dialect == "grbl" && model != "xyz" {
                assert!(run("post", &part).is_err());
                assert!(run("replay-nc", &part).is_err());
                continue;
            }
            let planned = run("plan", &part).unwrap();
            let post = run("post", &part).unwrap();
            let nc = post["nc"].as_str().unwrap();
            assert!(nc.contains("G55"));
            assert_eq!(nc.contains(" A"), model != "xyz");
            assert_eq!(nc.contains(" C"), model == "xyzac");
            assert_eq!(nc.contains("M6"), dialect != "grbl");
            let req = json!({"project":part, "nc":nc});
            assert_eq!(run("verify", &req).unwrap(), post["readback"]);
            let replay = run("replay-nc", &req).unwrap();
            assert_eq!(replay["readback"], post["readback"]);
            let actual = replay["plan"]["trace"].as_array().unwrap();
            let expected = planned["trace"].as_array().unwrap();
            assert_eq!(actual.len(), expected.len());
            for (a, e) in actual.iter().zip(expected) {
                for k in 0..5 {
                    let delta = a["q"][k].as_f64().unwrap() - e["q"][k].as_f64().unwrap();
                    assert!(delta.abs() < 1e-6, "{model}/{dialect} axis {k}: {a}");
                }
            }
            assert!(!replay["milling_replay"]["events"]
                .as_array()
                .unwrap()
                .is_empty());
            for edit in [nc.replace("G55", "G54"), nc.replacen(" X", " X9", 1)] {
                assert_ne!(nc, edit);
                let damaged = json!({"project":part,"nc":edit});
                assert!(run("verify", &damaged).is_err());
                assert!(run("replay-nc", &damaged).is_err());
            }
        }
    }
}

#[test]
fn grbl_cannot_export_a_rotary_machine_even_if_only_xyz_is_used() {
    for model in ["xyza", "xyzac"] {
        let mut p = mill(model, "grbl");
        p["operations"].as_array_mut().unwrap().truncate(1);
        for command in ["post", "estimate-time", "replay-nc"] {
            assert!(run(command, &p).is_err(), "{model} {command}");
        }
    }
}

#[test]
fn read_back_rounding_cannot_cross_machine_travel() {
    // The cutting pass is within the X limit before seven-place NC rounding.
    let mut p = mill("xyz", "linuxcnc");
    p["operations"][0]["job"]["parameters"]["holes"] = json!([[8.00000006, 6]]);
    let code = run("post", &p).unwrap()["nc"].clone();
    assert!(code.as_str().unwrap().contains("X8.0000001"));
    p["machine"]["limits"][0][1] = json!(10.25000008);
    assert_eq!(run("simulate", &p).unwrap()["issues"], json!([]));
    let req = json!({"project":p,"nc":code});
    for (command, input) in [("post", &p), ("verify", &req), ("replay-nc", &req)] {
        let error = run(command, input).expect_err("rounded cutting pass is out of travel");
        assert!(error.contains("travel"), "{command}: {error}");
    }
}

#[test]
fn fractional_tool_and_offset_numbers_are_rejected() {
    let p = mill("xyz", "linuxcnc");
    let posted = run("post", &p).unwrap();
    let code = posted["nc"].as_str().unwrap();
    for word in ["T4", "H4"] {
        let changed = code.replacen(word, &format!("{word}.00000001"), 1);
        assert_ne!(changed, code);
        let req = json!({"project":p,"nc":changed});
        assert!(run("verify", &req)
            .unwrap_err()
            .contains("invalid machine word"));
        assert!(run("replay-nc", &req).is_err());
    }
}

#[test]
fn simultaneous_tcp_controller_matrix() {
    let input: Value = serde_json::from_str(include_str!(
        "../../acceptance/inputs/recorded/9516e3f7a9032fa4.json"
    ))
    .unwrap();
    for (dialect, profile, enable) in [
        ("linuxcnc", "linuxcnc_xyzac_trt", "M428"),
        ("fanuc", "fanuc_30i_type1", "G43.4"),
        ("siemens", "siemens_840d_traori", "TRAORI"),
        ("mitsubishi", "mitsubishi_m800v_type1", "G43.4"),
    ] {
        let mut p = input["project"].clone();
        p["machine"]["tcp"] = json!(profile);
        for op in p["operations"].as_array_mut().unwrap() {
            op["job"]["post"] = json!(dialect);
        }
        for tool in p["tools"].as_array_mut().unwrap() {
            tool["gauge_length_mm"] = json!(82.5);
        }
        let output = run("post", &p).unwrap();
        assert_eq!(output["readback"]["tcp"], profile);
        let code = output["nc"].as_str().unwrap();
        assert!(code.contains(enable));
        let req = json!({"project":p,"nc":code});
        let replay = run("replay-nc", &req).unwrap();
        assert_eq!(replay["readback"], output["readback"]);
        assert_eq!(run("verify", &req).unwrap(), output["readback"]);
        let bad = json!({"project":p,"nc":code.replacen(enable,"G49",1)});
        assert!(run("verify", &bad).is_err());
        assert!(run("replay-nc", &bad).is_err());
    }
}
