//! Part-level feed scheduling, including the generated NC and controller readback.
mod common;
use common::*;
use serde_json::{json, Value};

fn rectangle() -> Value {
    let mut p = fixture("sloped-plate.part.json");
    p.as_object_mut().unwrap().remove("cad");
    p["operations"] = json!([{
        "id":"OP1","setup":"top","tool":"T1","job":example("rect_profile"),
        "links":{"plunge":{"mode":"vertical","feed_mm_min":83},
            "lead_in":{"mode":"line","distance_mm":0.4,"feed_mm_min":71},
            "lead_out":{"mode":"line","distance_mm":0.4,"feed_mm_min":77}}
    }]);
    p["machine"]["max_cutting_feed_mm_min"] = json!(200);
    p
}

fn settings() -> Value {
    json!({"angle_deg":30,"min_feed_percent":50,"distance_mm":2})
}

#[test]
fn cap_before_slowdown_and_restore_after_corner() {
    let mut p = rectangle();
    let base = ok("post", &p);
    let time = ok("estimate-time", &p);
    p["operations"][0]["corner_slowdown"] = settings();
    let result = ok("plan", &p);
    let report = &result["operations"][0]["plan"]["corner_slowdown"];
    assert_eq!(report["corners"], 6);
    assert_eq!(report["slowed_segments"], 48);
    assert_eq!(num(&report["nominal_feed_mm_min"]), 200.);
    assert_eq!(num(&report["min_feed_mm_min"]), 100.);
    let post = ok("post", &p);
    let nc = post["nc"].as_str().unwrap();
    // Each subdivided edge stays in LinuxCNC exact path mode through
    // its last movement. Original vertices restore the exact stop mode.
    assert_eq!(nc.lines().filter(|l| *l == "G61").count(), 8);
    assert_eq!(nc.lines().filter(|l| *l == "G61.1000000").count(), 8);
    assert!(nc.contains("F100.0000000\nG61.1000000\nG61\nG1"));
    let feeds: Vec<_> = nc
        .lines()
        .flat_map(|l| l.split_whitespace())
        .filter(|w| w.starts_with('F'))
        .collect();
    for word in ["F83.0000000", "F71.0000000", "F77.0000000"] {
        assert!(feeds.contains(&word), "missing {word}");
    }
    let first = feeds.iter().position(|w| *w == "F200.0000000").unwrap();
    let mut sequence = Vec::from(&feeds[first..]);
    sequence.dedup();
    assert!(
        sequence.starts_with(&[
            "F200.0000000",
            "F184.3750000",
            "F150.0000000",
            "F115.6250000",
            "F100.0000000",
            "F115.6250000",
            "F150.0000000",
            "F184.3750000",
            "F200.0000000"
        ]),
        "{sequence:?}"
    );
    ok("verify", &json!({"project":p,"nc":nc}));
    assert!(
        num(&ok("estimate-time", &p)["programmed_motion_s"]) > num(&time["programmed_motion_s"])
    );
    p["operations"][0]["corner_slowdown"]["angle_deg"] = json!(100);
    assert_eq!(ok("post", &p)["nc"], base["nc"]);
}

#[test]
fn reject_out_of_bounds_incomplete_and_incompatible_settings() {
    let mut p = rectangle();
    for (field, n) in [
        ("angle_deg", 0.),
        ("angle_deg", 181.),
        ("min_feed_percent", 0.),
        ("min_feed_percent", 100.),
        ("distance_mm", 0.),
        ("distance_mm", 1000.1),
    ] {
        let mut cfg = settings();
        cfg[field] = json!(n);
        p["operations"][0]["corner_slowdown"] = cfg;
        assert!(fails("plan", &p).contains(field));
    }
    p["operations"][0]["corner_slowdown"] = json!({"angle_deg":30});
    assert!(fails("plan", &p).contains("corner_slowdown"));
    let mut holes = fixture("sloped-plate.part.json");
    let ops = holes["operations"].as_array_mut().unwrap();
    let drill = ops.iter_mut().find(|op| op["id"] == "holes").unwrap();
    drill["corner_slowdown"] = settings();
    assert!(fails("plan", &holes).contains("fixed-axis milling"));
}
