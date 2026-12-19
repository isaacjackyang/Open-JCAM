//! Planning-stage progress, safe plane and Z range, and STL surface import.
mod common;
use common::*;
use serde_json::{json, Value};

fn stages(stderr: &str) -> Vec<Value> {
    stderr
        .lines()
        .filter(|l| l.starts_with("{\"progress\""))
        .map(|l| serde_json::from_str::<Value>(l).unwrap()["progress"].clone())
        .collect()
}

/// The stage reports of a command, after checking that each carries the share of the call
/// done, rising from 0 to 1; returned without the share and without the fine-grained `stock`
/// reports of a stock replay.
fn progress(args: &[&str], env: &[(&str, &str)]) -> Vec<Value> {
    let out = std::process::Command::new(engine()).args(args).envs(env.iter().copied()).current_dir(root()).output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    serde_json::from_slice::<Value>(&out.stdout).unwrap();
    let mut seen = stages(&String::from_utf8_lossy(&out.stderr));
    let mut last = 0.0;
    for report in &mut seen {
        let share = report.as_object_mut().unwrap().remove("fraction").and_then(|f| f.as_f64()).expect("share done");
        assert!((0.0..=1.0).contains(&share) && share >= last, "{args:?}: share {share} after {last}");
        last = share;
    }
    seen.retain(|r| r["stage"] != "stock");
    seen
}

fn stage(name: &str, done: u64, total: u64) -> Value {
    json!({"stage": name, "done": done, "total": total})
}

#[test]
fn planning_reports_operations_then_trace() {
    let part = fixture("sloped-plate.part.json");
    let n = part["operations"].as_array().unwrap().len() as u64;
    for seen in [
        progress(&["plan", "examples/sloped-plate.part.json", "--progress"], &[]),
        progress(&["plan", "examples/sloped-plate.part.json"], &[("AXISCAM_PROGRESS", "1")]),
    ] {
        let want: Vec<Value> = (0..=n).map(|i| stage("operation", i, n)).chain([stage("trace", 0, 1), stage("trace", 1, 1)]).collect();
        assert_eq!(seen, want);
    }
    // Reporting progress does not change the plan.
    let quiet = cli_in(&["plan", "examples/sloped-plate.part.json"], None, None, &[]).unwrap();
    let loud = cli_in(&["plan", "examples/sloped-plate.part.json"], None, None, &[("AXISCAM_PROGRESS", "1")]).unwrap();
    assert_eq!(quiet, loud);
}

#[test]
fn machining_commands_report_their_real_stages() {
    let plan: Vec<Value> = [("operation", 0), ("trace", 0), ("trace", 1), ("trace", 0), ("trace", 1), ("operation", 1), ("trace", 0), ("trace", 1)]
        .iter()
        .map(|&(s, d)| stage(s, d, 1))
        .collect();
    let tail = |names: &[&str]| -> Vec<Value> {
        plan.iter().cloned().chain(names.iter().flat_map(|s| [stage(s, 0, 1), stage(s, 1, 1)])).collect()
    };
    for (command, last) in [
        ("simulate", tail(&["audit"])),
        ("estimate-time", tail(&["postprocess"])),
        ("post", tail(&["audit", "postprocess", "readback", "audit"])),
        ("replay-nc", tail(&["audit", "postprocess", "readback", "audit", "milling-stock"])),
    ] {
        assert_eq!(progress(&[command, "examples/indexed-side.part.json", "--progress"], &[]), last, "{command}");
    }
}

// ---- Safe plane and Z range ----

fn with_op(i: usize, fields: Value) -> Value {
    let mut part = fixture("sloped-plate.part.json");
    for (k, v) in fields.as_object().unwrap() {
        part["operations"][i][k] = v.clone();
    }
    part
}

fn moves(part: &Value, i: usize) -> Vec<Value> {
    ok("plan", part)["operations"][i]["plan"]["moves"].as_array().unwrap().clone()
}

fn z(m: &Value) -> f64 {
    num(&m["xyz"][2])
}

#[test]
fn z_range_trim_keeps_feed_inside_without_idle_plunges() {
    let out = moves(&with_op(0, json!({"z_range": {"top_mm": -1, "bottom_mm": -2}, "safe_plane_mm": 8})), 0);
    let feeds: Vec<&Value> = out.iter().filter(|m| m["kind"] == "cut" || m["kind"] == "entry").collect();
    assert!(!feeds.is_empty());
    assert!(feeds.iter().all(|m| (-2.0 - 1e-9..=-1.0 + 1e-9).contains(&z(m))));
    for (i, m) in out.iter().enumerate() {
        if m["kind"] == "entry" {
            let next = out.get(i + 1).map(|n| n["kind"].as_str().unwrap()).unwrap_or("");
            assert!(next == "cut" || next == "entry", "entry at {i} leads into {next}");
        }
    }
}

#[test]
fn z_range_clamp_raises_moves_to_the_bottom() {
    let cuts = |p: &Value| moves(p, 0).into_iter().filter(|m| m["kind"] == "cut").collect::<Vec<_>>();
    let base = cuts(&fixture("sloped-plate.part.json"));
    let clamp = cuts(&with_op(0, json!({"z_range": {"bottom_mm": -1.5, "bottom_mode": "clamp"}})));
    assert_eq!(base.len(), clamp.len());
    assert_near(clamp.iter().map(z).fold(f64::INFINITY, f64::min), -1.5, 1e-7);
}

#[test]
fn links_travel_on_the_safe_plane() {
    let out = moves(&with_op(0, json!({"safe_plane_mm": 12})), 0);
    assert_eq!(out.iter().map(z).fold(f64::NEG_INFINITY, f64::max), 12.0);
    assert!(out.iter().filter(|m| m["kind"] == "retract").all(|m| z(m) == 12.0));
}

#[test]
fn links_keep_their_feeds_after_clipping_and_posting() {
    for mode in ["vertical", "ramp", "helix"] {
        let mut part = with_op(0, json!({
            "links": {
                "plunge": {"mode":mode,"feed_mm_min":83},
                "lead_in": {"mode":"line","distance_mm":0.4,"feed_mm_min":77},
                "lead_out": {"mode":"arc","radius_mm":0.5,"feed_mm_min":237}
            },
            "safe_plane_mm":8
        }));
        for trim in [false, true] {
            if trim {
                part["operations"][0]["z_range"] = json!({"top_mm":0,"bottom_mm":-2});
            }
            let out = moves(&part, 0);
            for (role, rate) in [("plunge",83), ("lead_in",77), ("lead_out",237)] {
                assert!(out.iter().any(|m| m["segment_role"] == role), "{mode} {role}");
                for m in out.iter().filter(|m| m["segment_role"] == role) {
                    assert_eq!(num(&m["feed_mm_min"]), f64::from(rate));
                }
            }
            assert!(out.iter().filter(|m| m["kind"]=="entry").all(|m| !m["segment_role"].is_null()));
            assert!(out.iter().filter(|m| m["kind"]=="retract").all(|m| m["feed_mm_min"].is_null()));
            let post = ok("post", &part);
            let nc = post["nc"].as_str().unwrap();
            for feed in [" F83.", " F77.", " F237."] {
                assert!(nc.contains(feed), "{mode} {feed}");
            }
            ok("verify", &json!({"project":part,"nc":nc}));
        }
    }
}

#[test]
fn invalid_z_settings_are_rejected() {
    for (fields, message) in [
        (json!({"safe_plane_mm": -5}), "safe plane is below"),
        (json!({"z_range": {"top_mm": -2, "bottom_mm": -1}}), "top must be above"),
        (json!({"z_range": {"bottom_mm": 50}}), "no cutting moves"),
    ] {
        let e = fails("plan", &with_op(0, fields));
        assert!(e.contains(message), "{e}");
    }
    assert!(fails("plan", &with_op(3, json!({"z_range": {"bottom_mm": -1}}))).contains("fixed-axis milling"));
}

// ---- STL surface import ----

fn binary_stl(tris: &[[[f32; 3]; 3]]) -> Vec<u8> {
    let mut data = b"solid binary mesh".to_vec();
    data.resize(80, 0);
    data.extend((tris.len() as u32).to_le_bytes());
    for t in tris {
        data.extend([0u8; 12]);
        for v in t.iter().flatten() {
            data.extend(v.to_le_bytes());
        }
        data.extend([0u8; 2]);
    }
    data
}

fn triangles(cad: &Value) -> Vec<Value> {
    cad["faces"].as_array().unwrap().iter().flat_map(|f| f["triangles_mm"].as_array().unwrap().clone()).collect()
}

#[test]
fn stl_units_and_truncated_files() {
    let tmp = Temp::new();
    let source = tmp.path().join("plate.stl");
    std::fs::write(&source, binary_stl(&[[[0.0, 0.0, 0.0], [1.0, 0.0, 0.5], [0.0, 1.0, 0.5]]])).unwrap();
    let path = source.to_str().unwrap();
    let cad = cli_in(&["import-stl", path, "--stl-unit", "inch"], None, Some(tmp.path()), &[]).unwrap();
    near_tree(&triangles(&cad)[0][1], &json!([25.4, 0, 12.7]), 1e-5);
    let bytes = std::fs::read(&source).unwrap();
    std::fs::write(&source, &bytes[..bytes.len() - 2]).unwrap();
    assert!(cli_in(&["import-stl", path, "--stl-unit", "inch"], None, Some(tmp.path()), &[]).is_err());
}

#[test]
fn ascii_stl_fixture() {
    let tmp = Temp::new();
    let cad = cli_in(&["import-stl", "examples/crown.stl", "--stl-unit", "mm"], None, Some(tmp.path()), &[]).unwrap();
    near_tree(&json!(triangles(&cad)), &fixture("crown.surface.json")["triangles_mm"], 1e-9);
}
