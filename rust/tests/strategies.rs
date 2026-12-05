//! Cutting direction and automatic rest-corner cleanup on catalog methods.
mod common;
use common::*;
use serde_json::{json, Value};

fn plan(project: &Value) -> Value {
    ok("plan", project)
}

/// Uncut side lies right of travel, i.e. climb milling with an M3 spindle.
fn material_right(path: &[[f64; 3]], uncut: [f64; 2]) -> bool {
    let d = [path[path.len() - 1][0] - path[0][0], path[path.len() - 1][1] - path[0][1]];
    d[0] * uncut[1] - d[1] * uncut[0] < 0.0
}

#[test]
fn face_rows_follow_the_mode() {
    // Face rows step over in +Y, so the uncut stock lies in +Y.
    for (mode, right) in [("climb", true), ("conventional", false)] {
        for row in passes(&plan(&job("face", Some(mode), json!({})))) {
            assert_eq!(material_right(&row, [0.0, 1.0]), right, "{mode}");
        }
    }
    let signs: Vec<bool> = passes(&plan(&job("face", Some("zigzag"), json!({})))).iter().map(|r| r[r.len() - 1][0] > r[0][0]).collect();
    assert!(signs.windows(2).all(|w| w[0] != w[1]));
}

#[test]
fn profiles_follow_the_material_side() {
    for (offset, mode, ccw) in [("inside", "climb", true), ("inside", "conventional", false), ("outside", "climb", false), ("outside", "conventional", true)] {
        for path in passes(&plan(&job("rect_profile", Some(mode), json!({"offset": offset})))) {
            assert_eq!(area(&path) > 0.0, ccw, "{offset} {mode}");
        }
    }
}

#[test]
fn dome_waterlines_climb_clockwise() {
    let loops: Vec<_> = passes(&plan(&job("waterline", Some("climb"), json!({})))).into_iter().filter(|p| area(p).abs() > 1.0).collect();
    assert!(!loops.is_empty());
    assert!(loops.iter().all(|p| area(p) < 0.0));
}

#[test]
fn planned_and_exempt_jobs_stay_unchanged() {
    for method in ["face", "drill", "helix_bore", "trochoid", "turn_od"] {
        let base = plan(&job(method, None, json!({})));
        let modes: &[&str] = if method == "face" { &["planned"] } else { &["planned", "climb"] };
        for mode in modes {
            assert_eq!(plan(&job(method, Some(mode), json!({})))["moves"], base["moves"], "{method} {mode}");
        }
    }
    assert!(plan(&job("face", Some("planned"), json!({}))).get("reversed_passes").is_none());
}

#[test]
fn climb_and_conventional_are_complementary() {
    for method in ["pocket", "poly_pocket", "zrough", "mesh_radial", "surface_equidistant"] {
        let a = num(&plan(&job(method, Some("climb"), json!({})))["reversed_passes"]);
        let b = num(&plan(&job(method, Some("conventional"), json!({})))["reversed_passes"]);
        let decided = passes(&plan(&job(method, None, json!({})))).iter().filter(|p| p.len() > 1).count();
        assert_eq!(a + b, decided as f64, "{method}");
    }
}

#[test]
fn unknown_direction_is_rejected() {
    assert!(fails("plan", &job("face", Some("both"), json!({}))).contains("cut_direction"));
}

// ---- Rest-material corner cleanup ----

fn quad(a: [f64; 3], b: [f64; 3], c: [f64; 3], d: [f64; 3]) -> Vec<Value> {
    vec![json!([a, b, c]), json!([a, c, d])]
}

fn pocket() -> Value {
    let (w, h, depth, rim) = (40.0, 30.0, 10.0, 10.0);
    let mut m = quad([0.0, 0.0, -depth], [w, 0.0, -depth], [w, h, -depth], [0.0, h, -depth]);
    m.extend(quad([0.0, 0.0, 0.0], [w, 0.0, 0.0], [w, 0.0, -depth], [0.0, 0.0, -depth]));
    m.extend(quad([w, 0.0, 0.0], [w, h, 0.0], [w, h, -depth], [w, 0.0, -depth]));
    m.extend(quad([w, h, 0.0], [0.0, h, 0.0], [0.0, h, -depth], [w, h, -depth]));
    m.extend(quad([0.0, h, 0.0], [0.0, 0.0, 0.0], [0.0, 0.0, -depth], [0.0, h, -depth]));
    m.extend(quad([-rim, -rim, 0.0], [w + rim, -rim, 0.0], [w, 0.0, 0.0], [0.0, 0.0, 0.0]));
    m.extend(quad([w + rim, -rim, 0.0], [w + rim, h + rim, 0.0], [w, h, 0.0], [w, 0.0, 0.0]));
    m.extend(quad([w + rim, h + rim, 0.0], [-rim, h + rim, 0.0], [0.0, h, 0.0], [w, h, 0.0]));
    m.extend(quad([-rim, h + rim, 0.0], [-rim, -rim, 0.0], [0.0, 0.0, 0.0], [0.0, h, 0.0]));
    json!(m)
}

fn rest(params: Value) -> Value {
    plan(&job("mesh_rest_corner", None, params))
}

fn feed_points(result: &Value) -> Vec<[f64; 3]> {
    result["moves"].as_array().unwrap().iter().filter(|m| m["kind"] == "entry" || m["kind"] == "cut").map(xyz).collect()
}

#[test]
fn v_valley_pencil_follows_the_bottom() {
    let result = rest(json!({}));
    // A ball of radius R in a V with 26.57° flanks stops R(1/cos - 1) above the vertex.
    assert_near(num(&result["max_rest_mm"]), 3.0 * (5f64.sqrt() / 2.0 - 1.0), 1e-5);
    assert_eq!(result["rest_passes"], 1);
    let cuts = feed_points(&result);
    assert!(cuts.iter().all(|p| (p[0] - 10.0).abs() < 1e-9));
    assert_near(cuts[0][2], -6.0 + 2.001 * 5f64.sqrt() / 2.0 - 2.0, 1e-9);
    assert_eq!((cuts[0][1], cuts[cuts.len() - 1][1]), (0.0, 20.0));
}

#[test]
fn multi_covers_the_rest_band_both_ways() {
    let result = rest(json!({"rest_mode": "multi"}));
    let xs: Vec<f64> = feed_points(&result).iter().map(|p| p[0]).collect();
    let span = xs.iter().cloned().fold(f64::NEG_INFINITY, f64::max) - xs.iter().cloned().fold(f64::INFINITY, f64::min);
    assert!(span <= 4.0 + 1e-6);
    assert!(num(&result["rest_passes"]) > 10.0);
    let lines: std::collections::BTreeSet<String> = result["moves"].as_array().unwrap().iter().map(|m| m["path"].to_string()).collect();
    assert_eq!(lines.len() as f64, num(&result["rest_passes"]));
}

#[test]
fn pocket_corners_are_cleaned_at_the_wall_foot() {
    let result = rest(json!({"surface_mesh": pocket(), "dia": 4, "previous_dia": 12}));
    let floor: Vec<[f64; 3]> = feed_points(&result).into_iter().filter(|p| p[2] < -9.9).collect();
    assert!(!floor.is_empty());
    // Floor passes stay where the 4 mm ball still touches the floor next to a wall.
    for [x, y, _] in floor {
        let near = x.min(40.0 - x).min(y).min(30.0 - y);
        assert!((2.0..=6.0).contains(&near), "{x} {y}");
    }
    for m in result["moves"].as_array().unwrap() {
        if m["kind"] == "rapid" || m["kind"] == "retract" {
            assert!(xyz(m)[2] > 0.0);
        }
    }
}

#[test]
fn rest_corner_rejections() {
    let flat = json!(quad([0.0, 0.0, -1.0], [20.0, 0.0, -1.0], [20.0, 20.0, -1.0], [0.0, 20.0, -1.0]));
    for (params, message) in [
        (json!({"previous_dia": 4}), "reference tool must be larger"),
        (json!({"surface_mesh": flat}), "no rest material"),
        (json!({"surface_step": 5}), "stepover exceeds"),
    ] {
        let e = fails("plan", &job("mesh_rest_corner", None, params));
        assert!(e.contains(message), "{e}");
    }
}

#[test]
fn rest_corner_reports_progress() {
    let tmp = Temp::new();
    let path = tmp.path().join("job.json");
    std::fs::write(&path, job("mesh_rest_corner", None, json!({})).to_string()).unwrap();
    let out = std::process::Command::new(engine()).args(["plan", path.to_str().unwrap(), "--progress"]).output().unwrap();
    assert!(out.status.success());
    let last: Value = String::from_utf8_lossy(&out.stderr)
        .lines()
        .filter(|l| l.starts_with("{\"progress\""))
        .map(|l| serde_json::from_str::<Value>(l).unwrap()["progress"].clone())
        .filter(|p| p["stage"] == "rest")
        .last()
        .expect("rest progress");
    assert_eq!(last["done"], last["total"]);
}
