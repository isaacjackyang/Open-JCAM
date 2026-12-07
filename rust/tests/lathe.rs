//! Lathe mode (SDD A108): two-axis XZ turning in diameter programming. Every operation is planned
//! from the drawn profile and the insert's real shape, then replayed on a 2D stock of revolution;
//! the removed and remaining volumes are checked against Pappus' theorem and the comparison with
//! the drawing must show no overcut and no stock left where the tool can reach.
mod common;
use common::*;
use serde_json::{json, Value};
use std::f64::consts::PI;

fn sim(job: &Value) -> Value {
    ok("simulate", job)
}

fn op<'a>(result: &'a Value, id: &str) -> &'a Value {
    result["operations"].as_array().unwrap().iter().find(|o| o["id"] == id).unwrap_or_else(|| panic!("no operation {id}"))
}

fn sim_op<'a>(result: &'a Value, id: &str) -> &'a Value {
    result["simulation"]["operations"].as_array().unwrap().iter().find(|o| o["id"] == id).unwrap_or_else(|| panic!("no operation {id}"))
}

fn rel(a: f64, b: f64) -> f64 {
    (a - b).abs() / b.abs().max(1e-12)
}

const TURN: &str = r#"{"id": "T1", "type": "turn", "insert": {"shape": "C", "ic_mm": 12.7, "nose_radius_mm": 0.8}, "holder": {"approach_deg": 95}}"#;
const FINISH: &str = r#"{"id": "T2", "type": "turn", "insert": {"shape": "V", "ic_mm": 9.525, "nose_radius_mm": 0.4}, "holder": {"approach_deg": 93}}"#;

fn tool(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

#[test]
fn facing_removes_the_front_stock_exactly() {
    let job = json!({
        "version": 1, "kind": "lathe",
        "stock": {"od_mm": 50, "length_mm": 80, "front_mm": 1.0},
        "profile": {"od": [[0, 40], [-30, 40]]},
        "tools": [tool(TURN)],
        "operations": [{"id": "face", "method": "face", "tool": "T1", "doc_mm": 0.4}],
    });
    let r = sim(&job);
    // Three passes of a third of a millimetre, each to 0.2 mm past the axis.
    let moves = op(&r, "face")["moves"].as_array().unwrap();
    let cuts: Vec<&Value> = moves.iter().filter(|m| m["kind"] == "feed" && num(&m["from"][1]) > 0.0 && num(&m["to"][1]) < 0.0).collect();
    assert_eq!(cuts.len(), 3);
    assert!((num(&cuts[2]["to"][0]) - 0.8).abs() < 1e-12 && (num(&cuts[2]["to"][1]) + 0.2).abs() < 1e-12);
    let want = PI * 25.0 * 25.0 * 1.0;
    assert!(rel(num(&sim_op(&r, "face")["removed_mm3"]), want) < 1e-9, "{}", r["simulation"]["operations"]);
    assert!(rel(num(&r["simulation"]["removed_mm3"]), want) < 1e-9);
    assert!(r["simulation"]["collisions"].as_array().unwrap().is_empty());
}

#[test]
fn a_stepped_shaft_is_turned_to_the_drawing() {
    let job = fixture("lathe-shaft.lathe.json");
    let r = sim(&job);
    // The drawn volume, worked out by hand: two frustums, three cylinders and two concave fillets.
    let want = PI
        * (0.5 * (100.0 + 85.0 + 72.25)
            + 100.0 * 17.5
            + (122.0 - 5.5 * PI - 1.0 / 3.0)
            + 10.0 / 3.0 * (144.0 + 168.0 + 196.0)
            + 196.0 * 14.0
            + (520.0 - 32.0 * PI - 8.0 / 3.0)
            + 529.0 * 4.0);
    let cmp = &r["simulation"]["compare"];
    assert!(rel(num(&cmp["drawn_mm3"]), want) < 1e-9, "{cmp}");
    // What the replay leaves over the part's length is the drawing to the dexel's midpoint rule.
    assert!(rel(num(&cmp["part_mm3"]), want) < 2e-6, "{cmp}");
    assert!(num(&cmp["overcut_mm"]) <= num(&r["simulation"]["sweep_error_mm"]) + 1e-6, "{cmp}");
    assert!(num(&cmp["left_mm"]) <= 1e-3, "{cmp}");
    assert!(r["simulation"]["collisions"].as_array().unwrap().is_empty(), "{}", r["simulation"]["collisions"]);
    for id in ["face", "rough", "finish", "part"] {
        let o = op(&r, id);
        assert!(o["unreachable"].as_array().unwrap().is_empty(), "{id}: {}", o["unreachable"]);
        assert!(o["warnings"].as_array().unwrap().is_empty(), "{id}: {}", o["warnings"]);
        // Every operation leaves from and returns to the tool change position.
        let moves = o["moves"].as_array().unwrap();
        assert_eq!(moves[0]["from"], json!([51.0, 50.0]));
        assert_eq!(moves[moves.len() - 1]["to"], json!([51.0, 50.0]));
        assert!(num(&o["minutes"]) > 0.0);
    }
    // Facing takes the front millimetre; the parting slot is 3 mm wide down to the axis, less
    // the stock the turning tools ran over past the part's end.
    assert!(rel(num(&sim_op(&r, "face")["removed_mm3"]), PI * 625.0) < 1e-9);
    let parted = num(&sim_op(&r, "part")["removed_mm3"]);
    assert!(parted < PI * 625.0 * 3.0 && parted > PI * 529.0 * 3.0, "{parted}");
    // The finishing pass of the V insert follows the drawing offset by its nose: never inside it.
    let finish = op(&r, "finish")["moves"].as_array().unwrap();
    assert!(finish.iter().any(|m| m.get("center").is_some()), "the fillets are cut as arcs");
    // The volumes add up.
    let s = &r["simulation"];
    let removed: f64 = s["operations"].as_array().unwrap().iter().map(|o| num(&o["removed_mm3"])).sum();
    assert!((removed - num(&s["removed_mm3"])).abs() < 1e-3);
    assert!(rel(num(&s["stock_mm3"]), PI * 625.0 * 80.0) < 1e-9);
    assert!(rel(num(&s["remaining_rows_mm3"]), num(&s["remaining_mm3"])) < 1e-6);
}

#[test]
fn a_groove_the_insert_cannot_reach_is_reported_and_grooved() {
    let fillet = -(PI / 8.0).tan();
    let job = json!({
        "version": 1, "kind": "lathe",
        "stock": {"od_mm": 32, "length_mm": 60, "front_mm": 0.5},
        "chuck": {"z_mm": -50},
        "profile": {"od": [[0, 28], [-24, 28], [-24, 24.4], [-24.2, 24, fillet], [-26.8, 24], [-27, 24.4, fillet], [-27, 28], [-40, 28]]},
        "tools": [tool(TURN), tool(FINISH), {"id": "T4", "type": "groove", "insert": {"width_mm": 2, "corner_radius_mm": 0.2, "max_depth_mm": 8}}],
        "operations": [
            {"id": "face", "method": "face", "tool": "T1"},
            {"id": "rough", "method": "rough", "tool": "T1", "doc_mm": 1.5},
            {"id": "finish", "method": "finish", "tool": "T2"},
            {"id": "groove", "method": "groove", "tool": "T4", "z_from_mm": -24, "z_to_mm": -27},
        ],
    });
    let r = sim(&job);
    // The C insert trails by 3 degrees: from the groove's front edge its shadow falls 3 tan 3°
    // to the far wall, so the whole groove is out of its reach, deepest past the first fillet.
    let gaps = op(&r, "rough")["unreachable"].as_array().unwrap().clone();
    assert_eq!(gaps.len(), 1, "{gaps:?}");
    assert!((num(&gaps[0]["z_from_mm"]) + 24.0).abs() < 1e-9 && (num(&gaps[0]["z_to_mm"]) + 27.0).abs() < 1e-9, "{gaps:?}");
    assert!((num(&gaps[0]["depth_mm"]) - (2.0 - 0.2 * 3f64.to_radians().tan())).abs() < 1e-3, "{gaps:?}");
    // The V insert trails by 50 degrees and reaches into the groove down to its floor.
    let gaps = op(&r, "finish")["unreachable"].as_array().unwrap().clone();
    assert_eq!(gaps.len(), 1, "{gaps:?}");
    let reach = -24.0 - 2.0 / 50f64.to_radians().tan();
    assert!((num(&gaps[0]["z_to_mm"]) - reach).abs() < 1e-6, "{gaps:?}");
    assert!(op(&r, "groove")["unreachable"].as_array().unwrap().is_empty());
    // After grooving, nothing is left and nothing is overcut.
    let cmp = &r["simulation"]["compare"];
    assert!(num(&cmp["overcut_mm"]) <= num(&r["simulation"]["sweep_error_mm"]) + 1e-6, "{cmp}");
    assert!(num(&cmp["left_mm"]) <= 1e-3, "{cmp}");
    assert!(rel(num(&cmp["part_mm3"]), num(&cmp["drawn_mm3"])) < 2e-6, "{cmp}");
    assert!(r["simulation"]["collisions"].as_array().unwrap().is_empty(), "{}", r["simulation"]["collisions"]);
}

fn bore_job(bar_d: f64, f: f64) -> Value {
    let h = 8.0 / 59f64.to_radians().tan();
    json!({
        "version": 1, "kind": "lathe",
        "stock": {"od_mm": 40, "length_mm": 60, "front_mm": 0.5},
        "chuck": {"z_mm": -45},
        "profile": {
            "od": [[0, 40], [-40, 40]],
            "id": [[0, 24], [-1, 22], [-19.5, 22], [-20, 21, (PI / 8.0).tan()], [-20, 16], [-30, 16], [-30.0 - h, 0]],
        },
        "tools": [
            tool(TURN),
            {"id": "T5", "type": "drill", "diameter_mm": 16, "point_angle_deg": 118},
            {"id": "T6", "type": "turn", "side": "id", "insert": {"shape": "D", "ic_mm": 6.35, "nose_radius_mm": 0.4}, "holder": {"approach_deg": 93, "bar_d_mm": bar_d, "f_mm": f}},
        ],
        "operations": [
            {"id": "face", "method": "face", "tool": "T1"},
            {"id": "drill", "method": "drill", "tool": "T5", "z_mm": -30.0 - h, "peck_mm": 8},
            {"id": "bore", "method": "rough", "side": "id", "tool": "T6", "start_bore_d_mm": 16, "doc_mm": 1.0},
            {"id": "bore-finish", "method": "finish", "side": "id", "tool": "T6", "start_bore_d_mm": 16, "z_to_mm": -20},
        ],
        // Cells that put z 0 and the drill's shoulder on cell boundaries.
        "simulation": {"cell_mm": 0.005},
    })
}

#[test]
fn a_bore_is_drilled_and_bored_to_the_drawing() {
    let r = sim(&bore_job(10.0, 7.0));
    let h = 8.0 / 59f64.to_radians().tan();
    // The drill removes its cylinder and cone, pecking or not.
    let drilled = PI * 64.0 * (30.0 + h / 3.0);
    assert!(rel(num(&sim_op(&r, "drill")["removed_mm3"]), drilled) < 1e-7, "{} vs {drilled}", sim_op(&r, "drill")["removed_mm3"]);
    let cmp = &r["simulation"]["compare"];
    assert!(num(&cmp["overcut_mm"]) <= num(&r["simulation"]["sweep_error_mm"]) + 1e-6, "{cmp}");
    assert!(num(&cmp["left_mm"]) <= 1e-3, "{cmp}");
    assert!(rel(num(&cmp["part_mm3"]), num(&cmp["drawn_mm3"])) < 2e-6, "{cmp}");
    assert!(r["simulation"]["collisions"].as_array().unwrap().is_empty(), "{}", r["simulation"]["collisions"]);
    // The finishing pass ends past the step's corner and stays off the axis.
    let finish = op(&r, "bore-finish")["moves"].as_array().unwrap();
    for m in finish {
        if m["kind"] == "feed" {
            assert!(num(&m["to"][1]) > 0.0);
        }
    }
    assert!(finish.iter().any(|m| m["kind"] == "feed" && (num(&m["to"][0]) + 20.0).abs() < 1e-9 && (num(&m["to"][1]) - 7.6).abs() < 1e-9));
}

#[test]
fn a_bar_too_thick_for_the_drilled_hole_hits_the_bore() {
    // A 16 mm bar 11 mm from its nose needs a 20 mm bore; the drilled hole is 16 mm.
    let r = sim(&bore_job(16.0, 11.0));
    let hits = r["simulation"]["collisions"].as_array().unwrap();
    assert!(!hits.is_empty() && hits.iter().all(|h| h["kind"] == "holder" && h["operation"].as_str().unwrap().starts_with("bore")), "{hits:?}");
    assert!(num(&sim_op(&r, "bore")["collisions"]) > 0.0);
    // The first hit is on the first pass, where the bar meets the drilled hole's far wall.
    assert!(num(&hits[0]["area_mm2"]) > 0.0);
}

#[test]
fn boring_before_drilling_drives_the_bar_into_the_stock() {
    let mut job = bore_job(10.0, 7.0);
    let ops = job["operations"].as_array_mut().unwrap();
    let drill = ops.remove(1);
    ops.push(drill);
    let r = sim(&job);
    let hits = r["simulation"]["collisions"].as_array().unwrap();
    assert!(hits.iter().any(|h| h["kind"] == "holder" && h["operation"] == "bore"), "{hits:?}");
}

/// Volume of one turn of a 60° thread groove of `depth` below the crest at radius `crest`, cut by
/// an insert of tip radius `rt`, by numerical integration across the section.
fn thread_ring(crest: f64, depth: f64, rt: f64) -> f64 {
    let beta = 30f64.to_radians();
    let apex = crest - depth;
    let centre = apex + rt / beta.sin();
    let width = |x: f64| {
        if x < centre - rt {
            0.0
        } else if x < centre - rt * beta.sin() {
            2.0 * (rt * rt - (x - centre) * (x - centre)).max(0.0).sqrt()
        } else {
            2.0 * (x - apex) * beta.tan()
        }
    };
    let (a, b) = (centre - rt, crest);
    let n = 200_000;
    let hx = (b - a) / n as f64;
    // Simpson's rule on 2 pi x w(x); the kink at the tangent points costs far less than 1e-9.
    let mut s = 0.0;
    for i in 0..=n {
        let x = a + i as f64 * hx;
        let w = if i == 0 || i == n { 1.0 } else if i % 2 == 1 { 4.0 } else { 2.0 };
        s += w * 2.0 * PI * x * width(x);
    }
    s * hx / 3.0
}

fn thread_job(z_end: f64) -> Value {
    json!({
        "version": 1, "kind": "lathe",
        "stock": {"od_mm": 20, "length_mm": 40, "front_mm": 0},
        "chuck": {"z_mm": -35},
        "profile": {"od": [[0, 20], [-34, 20]]},
        "tools": [{"id": "T7", "type": "thread", "insert": {"angle_deg": 60, "tip_radius_mm": 0.1}}],
        "operations": [{"id": "thread", "method": "thread", "tool": "T7", "pitch_mm": 1.5, "d_mm": 20, "z_start_mm": 3.75, "z_end_mm": z_end, "infeed": "radial", "rpm": 600}],
    })
}

#[test]
fn a_thread_removes_one_ring_of_its_section_per_turn() {
    let r = sim(&thread_job(-23.25));
    let moves = op(&r, "thread")["moves"].as_array().unwrap();
    let passes: Vec<&Value> = moves.iter().filter(|m| m["kind"] == "thread").collect();
    // Constant chip area: the depths grow with the square root of the pass, plus a spring pass.
    let depth = 0.61343 * 1.5;
    let first = depth / 4f64.sqrt() / 2.0;
    let mut want = Vec::new();
    let mut d = 0.0;
    let mut k = 1.0;
    while d < depth - 1e-9 {
        d = (first * f64::sqrt(k)).max(d + 0.02).min(depth);
        want.push(d);
        k += 1.0;
    }
    want.push(depth);
    assert_eq!(passes.len(), want.len());
    for (p, d) in passes.iter().zip(&want) {
        // The tip centre sits the tip radius over sin 30° above the programmed sharp V.
        assert!((num(&p["to"][1]) - (10.0 - d + 0.2)).abs() < 1e-9);
        assert_eq!(p["feed_mm_rev"], json!(1.5));
    }
    // Placements every 1.5 mm from z 3.75: the four in front of z 0.25 are in the air, the 16 from
    // z -0.75 to -23.25 cut whole rings.
    let removed = num(&sim_op(&r, "thread")["removed_mm3"]);
    let ring = thread_ring(10.0, depth, 0.1);
    assert!(rel(removed, 16.0 * ring) < 1e-5, "{removed} vs {}", 16.0 * ring);
    assert!(r["simulation"]["collisions"].as_array().unwrap().is_empty(), "{}", r["simulation"]["collisions"]);
}

#[test]
fn a_thread_run_into_the_jaws_is_a_chuck_collision() {
    let r = sim(&thread_job(-30.0));
    let hits = r["simulation"]["collisions"].as_array().unwrap();
    assert!(!hits.is_empty() && hits.iter().all(|h| h["kind"] == "chuck"), "{hits:?}");
}

#[test]
fn profiles_and_tools_are_checked() {
    let mut job = fixture("lathe-shaft.lathe.json");
    job["profile"]["od"] = json!([[0, 20], [-10, 20], [-5, 30], [-20, 30]]);
    assert!(fails("plan", &job).contains("turns back toward +z"));
    let mut job = fixture("lathe-shaft.lathe.json");
    job["profile"]["od"] = json!([[0, 20], [-10, 60]]);
    assert!(fails("plan", &job).contains("larger than the stock"));
    let mut job = fixture("lathe-shaft.lathe.json");
    job["operations"][1]["tool"] = json!("T3");
    assert!(fails("plan", &job).contains("not a turning tool"));
    let mut job = fixture("lathe-shaft.lathe.json");
    job["operations"][3]["z_mm"] = json!(-58);
    assert!(fails("plan", &job).contains("reaches the jaws"));
    let mut job = fixture("lathe-shaft.lathe.json");
    job["chuck"]["z_mm"] = json!(-45);
    assert!(fails("plan", &job).contains("into the jaws"));
    let mut job = fixture("lathe-shaft.lathe.json");
    job["operations"][0]["bogus"] = json!(1);
    assert!(!fails("plan", &job).is_empty());
    let schema = cli_in(&["lathe-schema"], None, None, &[]).unwrap();
    assert_eq!(schema["properties"]["kind"]["const"], json!("lathe"));
}
