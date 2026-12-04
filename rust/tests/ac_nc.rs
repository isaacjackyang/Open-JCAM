//! LinuxCNC XYZAC inverse-time post: read-back, interpolation, stock removal and limits.
mod common;
use common::*;
use serde_json::{json, Value};

fn axes(line: &str) -> Vec<f64> {
    "XYZAC"
        .chars()
        .map(|k| {
            let at = line.find(&format!(" {k}")).unwrap_or_else(|| panic!("{k} missing in {line}")) + 2;
            let end = line[at..].find(' ').map_or(line.len(), |e| at + e);
            line[at..end].parse().unwrap()
        })
        .collect()
}

fn feed(line: &str) -> f64 {
    line.split(" F").nth(1).unwrap().parse().unwrap()
}

fn with(mut p: Value, patch: Value) -> Value {
    for (k, v) in patch.as_object().unwrap() {
        p[k] = v.clone();
    }
    p
}

fn project() -> Value {
    fixture("freeform.orientation.json")
}

fn nc(out: &Value) -> Vec<String> {
    out["nc"].as_str().unwrap().lines().map(str::to_owned).collect()
}

#[test]
fn readback_and_stock() {
    let p = project();
    let out = ok("post", &p);
    let code = out["nc"].as_str().unwrap();
    let summary = ok("verify", &json!({"project": p, "nc": code}));
    assert_eq!(summary["feed_blocks"], 1020);
    assert!(num(&summary["max_interpolation_bound_mm"]) <= 0.00045);
    assert!(num(&summary["max_endpoint_tip_mm"]) < 1e-7);
    let seconds: f64 = code.lines().filter(|l| l.starts_with("G1 ")).map(|l| 60.0 / feed(l)).sum();
    assert_near(seconds, num(&summary["programmed_seconds"]), 1e-8);
    let solid = ok("simulate-nc", &json!({"project": p, "nc": format!("\n{code}")}));
    assert_eq!(solid["removed_mm3"], json!(338.75));
    assert_eq!(solid["position_contact_lines"], json!([112, 113, 237, 238, 239, 530, 531]));
    let initial: Vec<f64> = out["readback"]["initial_xyzac"].as_array().unwrap().iter().map(num).collect();
    assert_eq!(axes(&nc(&out)[2]), initial);
}

#[test]
fn speed_and_entry() {
    let mut p = with(
        project(),
        json!({"max_tilt_deg": 0, "pivot_mm": [8, 9, 2],
               "ac_post": {"linear_mm_min": 95, "rotary_deg_min": 60, "min_block_s": 0.03, "link_mm_min": 70}}),
    );
    p["surface"]["entry_feed_mm_min"] = json!(43);
    p["surface"]["feed_mm_min"] = json!(80);
    let code = nc(&ok("post", &p));
    let mut start = axes(&code[2]);
    for (i, line) in code[5..code.len() - 3].iter().enumerate() {
        let end = axes(line);
        let minutes = 1.0 / feed(line);
        assert!(minutes + 1e-10 >= 0.03 / 60.0);
        let peak = (0..3).map(|k| (end[k] - start[k]).abs()).fold(0.0, f64::max);
        assert!(peak / minutes <= 95.00001, "{line}");
        if i == 0 {
            let chord = (0..3).map(|k| (end[k] - start[k]).powi(2)).sum::<f64>().sqrt();
            assert_near(chord / minutes, 43.0, 1e-5);
        }
        start = end;
    }
}

#[test]
fn axis_velocity_and_acceleration_limits() {
    // G61.1 stops every block, so each axis must fit a rest-to-rest trapezoid (or triangle)
    // inside the programmed block time.
    let base = ok("post", &project());
    let p = with(
        project(),
        json!({"ac_post": {"axis_velocity": {"X": 2000, "C": 3600},
                            "axis_acceleration": {"X": 400, "Y": 500, "Z": 300, "A": 900, "C": 1800}}}),
    );
    let (vel, acc) = ([2000.0, 3000.0, 3000.0, 900.0, 3600.0], [400.0, 500.0, 300.0, 900.0, 1800.0]);
    let out = ok("post", &p);
    let report = &out["readback"]["motion_limits"];
    assert_eq!(report["model"], "rest_to_rest_exact_stop");
    for (peak, limit) in report["max_axis_peak_velocity"].as_array().unwrap().iter().zip(vel) {
        assert!(num(peak) <= limit * (1.0 + 1e-9));
    }
    let code = nc(&out);
    let mut start = axes(&code[2]);
    for line in &code[5..code.len() - 3] {
        let end = axes(line);
        let seconds = 60.0 / feed(line);
        for k in 0..5 {
            let (d, v, a) = ((end[k] - start[k]).abs(), vel[k] / 60.0, acc[k]);
            let need = if d * a <= v * v { 2.0 * (d / a).sqrt() } else { d / v + v / a };
            assert!(seconds * (1.0 + 1e-8) + 1e-9 >= need, "{line} axis {k}");
        }
        start = end;
    }
    assert!(num(&out["readback"]["programmed_seconds"]) > num(&base["readback"]["programmed_seconds"]));
    assert_eq!(base["readback"]["motion_limits"]["model"], "average_velocity");
}

#[test]
fn uniform_axis_velocity_matches_default_limits() {
    let p = with(project(), json!({"ac_post": {"axis_velocity": {"X": 3000, "Y": 3000, "Z": 3000, "A": 900, "C": 900}}}));
    assert_eq!(ok("post", &p)["nc"], ok("post", &project())["nc"]);
}

#[test]
fn singularity_report_and_reject() {
    // A 1 degree side tilt keeps the tool near the C axis, so C turns while A is inside the
    // default 2 degree singular cone.
    let p = with(fixture("cavity.orientation.json"), json!({"side_deg": 1}));
    let report = ok("post", &p)["readback"]["motion_limits"].clone();
    assert!(num(&report["singular_cut_blocks"]) > 0.0);
    assert!(num(&report["max_singular_c_step_deg"]) > 0.0);
    assert!(num(&report["max_axis_peak_velocity"][4]) <= 900.0 * (1.0 + 1e-9));
    let strict = with(p, json!({"ac_post": {"singularity_policy": "reject"}}));
    assert!(fails("post", &strict).contains("C-axis singularity"));
    let clean = ok("post", &project())["readback"]["motion_limits"].clone();
    assert_eq!(clean["singular_blocks"], 0);
    assert_eq!(num(&clean["singularity_cone_deg"]), 2.0);
}

#[test]
fn readback_rejects_tampered_program() {
    let p = project();
    let code = ok("post", &p)["nc"].as_str().unwrap().to_owned();
    let first = code.lines().nth(5).unwrap().to_owned();
    let head = first.split(" F").next().unwrap();
    for corrupt in [
        code.replace("G93", "G94"),
        code.replace("G61.1", "G64"),
        code.replace("M3 S6000", "M3 S5999"),
        code.replace(&first, &format!("{first} C0")),
        code.replace(&first, &format!("{head} F0")),
        code.replace(&first, &first.replace(" A", " A9")),
        code.replace("M5\n", ""),
        code.replace(&first, &first.replace("G1", "G0")),
    ] {
        assert_ne!(corrupt, code);
        fails("verify", &json!({"project": p, "nc": corrupt}));
    }
    for post in ["siemens", "fanuc", "mitsubishi", "grbl"] {
        let mut q = p.clone();
        q["surface"]["post"] = json!(post);
        assert!(fails("post", &q).contains("LinuxCNC"), "{post}");
    }
    fails("post", &with(p, json!({"ac_post": {"interpolation_mm": 1}})));
}

/// Canonical motion from the LinuxCNC standalone interpreter; runs when RS274 names it.
#[test]
fn linuxcnc_canonical_motion() {
    let Ok(rs274) = std::env::var("RS274") else { return };
    let tmp = Temp::new();
    std::fs::write(tmp.path().join("tool.tbl"), "T1 P1 Z0 D4\n").unwrap();
    let code = ok("post", &project())["nc"].as_str().unwrap().to_owned();
    std::fs::write(tmp.path().join("part.ngc"), &code).unwrap();
    let out = std::process::Command::new(rs274)
        .args(["-g", "-t", "tool.tbl", "-v", "sim.var", "part.ngc"])
        .current_dir(tmp.path())
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    assert!(stdout.contains("PROGRAM_END()") && stdout.contains("CANON_EXACT_STOP"));
    let actual: Vec<(bool, Vec<f64>)> = stdout
        .lines()
        .filter_map(|l| {
            let rest = l.split("STRAIGHT_").nth(1)?;
            let open = rest.find('(')?;
            let args = &rest[open + 1..rest.find(')')?];
            Some((rest.starts_with("TRAVERSE"), args.split(',').map(|v| v.trim().parse().unwrap()).collect()))
        })
        .collect();
    let expected: Vec<&str> = code.lines().filter(|l| l.starts_with("G0 ") || l.starts_with("G1 ")).collect();
    assert_eq!(actual.len(), expected.len());
    for ((traverse, v), line) in actual.iter().zip(expected) {
        assert_eq!(v[4], 0.0);
        assert_eq!(*traverse, line.starts_with("G0"));
        let want = axes(line);
        let got = [v[0], v[1], v[2], v[3], v[5]];
        assert!((0..5).all(|k| (got[k] - want[k]).abs() <= 0.00005001), "{line}");
    }
}
