//! Exact B-rep stock with a corner-radius end mill (SDD A74): the cutter is a cylinder on a
//! quarter-torus corner, and its sweep along lines, ramps, plunges and arcs removes the volume
//! the analytic or numerically integrated sweep gives. A move the Boolean kernel cannot split is
//! reported instead of returning a wrong volume.
mod common;
use common::*;
use serde_json::{json, Value};
use std::f64::consts::PI;

const R: f64 = 3.0;
const RC: f64 = 1.0;
const H: f64 = 8.0;

type P = [f64; 3];

fn tool(corner: f64, arc: Option<[f64; 2]>) -> Value {
    let mut t = json!({"shape": "flat", "radius_mm": R, "flute_mm": H, "angle_deg": 90, "corner_radius_mm": corner});
    if let Some(c) = arc {
        t["arc_center"] = json!(c);
    }
    t
}

fn descriptor(tool: Value, moves: &[(P, P)], bounds: [P; 2]) -> Value {
    let segments: Vec<Value> = moves.iter().enumerate().map(|(i, (a, b))| json!([i + 1, 0, 0, a, b, true])).collect();
    json!({"bounds_mm": bounds, "bounds_source": "explicit", "tools": [tool], "passes": [], "segments": segments,
           "last_step": moves.len(), "step": moves.len(), "display_mm": 0.5, "setup": {}})
}

/// A stock large enough to hold every sweep, so the whole sweep is removed.
const ROOMY: [P; 2] = [[-40.0, -40.0, -40.0], [40.0, 40.0, 40.0]];

fn removed(desc: &Value) -> f64 {
    num(&ok("exact-run", desc)["removed_mm3"])
}

/// The cutter: a cylinder of radius r above the corner, a quarter torus of minor radius rc around
/// the flat bottom of radius r - rc.
fn cutter_volume(r: f64, rc: f64, h: f64) -> f64 {
    let m = r - rc;
    PI * r * r * (h - rc) + PI * m * m * rc + 2.0 * PI * (m + 4.0 * rc / (3.0 * PI)) * PI * rc * rc / 4.0
}

/// The cutter's shadow on a plane normal to the move, half the integral of |n·d| over its
/// surface; the torus part by the midpoint rule.
fn shadow(d: P, r: f64, rc: f64, h: f64) -> f64 {
    let len = (d[0] * d[0] + d[1] * d[1] + d[2] * d[2]).sqrt();
    let (t, dz) = (d[0].hypot(d[1]) / len, d[2] / len);
    let m = r - rc;
    let mut area = PI * m * m * dz.abs() + PI * r * r * dz.abs() + 4.0 * r * (h - rc) * t;
    let n = 1200;
    let (du, dv) = (2.0 * PI / n as f64, PI / 2.0 / n as f64);
    let mut torus = 0.0;
    for j in 0..n {
        let v = (j as f64 + 0.5) * dv;
        let (cv, sv) = (v.cos(), v.sin());
        let w = (m + rc * cv) * rc;
        for i in 0..n {
            let u = (i as f64 + 0.5) * du;
            torus += (cv * u.cos() * t - sv * dz).abs() * w;
        }
    }
    area += torus * du * dv;
    area / 2.0
}

fn swept(d: P) -> f64 {
    let len = (d[0] * d[0] + d[1] * d[1] + d[2] * d[2]).sqrt();
    cutter_volume(R, RC, H) + len * shadow(d, R, RC, H)
}

/// The section of a level sweep: the cutter's silhouette seen along the move.
fn level_section(r: f64, rc: f64, h: f64) -> f64 {
    2.0 * r * (h - rc) + 2.0 * (r - rc) * rc + PI * rc * rc / 2.0
}

#[test]
fn lines_plunges_and_ramps_remove_the_swept_volume() {
    if !linked_occt() {
        return;
    }
    let origin = [0.0, 0.0, 0.0];
    for b in [[10.0, 0.0, 0.0], [0.0, 0.0, -5.0], [0.0, 0.0, 5.0], [6.0, 4.0, -2.0], [6.0, 4.0, 2.0], [10.0, 0.0, -0.5], [0.5, 0.0, 8.0]] {
        let got = removed(&descriptor(tool(RC, None), &[(origin, b)], ROOMY));
        let want = swept(b);
        assert!((got - want).abs() <= 1e-6 * want, "{b:?}: {got} != {want}");
    }
    // The level move in closed form.
    let got = removed(&descriptor(tool(RC, None), &[(origin, [10.0, 0.0, 0.0])], ROOMY));
    let want = cutter_volume(R, RC, H) + 10.0 * level_section(R, RC, H);
    assert!((got - want).abs() <= 1e-7 * want, "{got} != {want}");
}

#[test]
fn arcs_remove_the_revolved_volume() {
    if !linked_occt() {
        return;
    }
    for (rho, deg) in [(8.0, 60.0), (8.0, -120.0), (4.0, 90.0)] {
        let t: f64 = f64::to_radians(deg);
        let (a, b) = ([rho, 0.0, -1.0], [rho * t.cos(), rho * t.sin(), -1.0]);
        let got = removed(&descriptor(tool(RC, Some([0.0, 0.0])), &[(a, b)], ROOMY));
        // Pappus: the section turns about the arc centre at the radius of the path.
        let want = cutter_volume(R, RC, H) + t.abs() * rho * level_section(R, RC, H);
        assert!((got - want).abs() <= 1e-6 * want, "{rho} {deg}: {got} != {want}");
    }
    // A corner as large as the radius is a ball end.
    let t = 60f64.to_radians();
    let got = removed(&descriptor(tool(R, Some([0.0, 0.0])), &[([8.0, 0.0, -1.0], [8.0 * t.cos(), 8.0 * t.sin(), -1.0])], ROOMY));
    let want = PI * R * R * (H - R) + 2.0 / 3.0 * PI * R.powi(3) + t * 8.0 * (2.0 * R * (H - R) + PI * R * R / 2.0);
    assert!((got - want).abs() <= 1e-6 * want, "{got} != {want}");
}

#[test]
fn a_level_move_out_of_a_plunge_cuts_from_the_torus_the_plunge_left() {
    if !linked_occt() {
        return;
    }
    // The level move starts on the plunge's corner surface; within the stock it covers it.
    let bounds = [[-20.0, -20.0, -10.0], [20.0, 20.0, 0.0]];
    let moves = [([0.0, 0.0, 2.0], [0.0, 0.0, -2.0]), ([0.0, 0.0, -2.0], [10.0, 0.0, -2.0])];
    let got = removed(&descriptor(tool(RC, None), &moves, bounds));
    let want = cutter_volume(R, RC, 2.0) + 10.0 * level_section(R, RC, 2.0);
    assert!((got - want).abs() <= 1e-6 * want, "{got} != {want}");
}

#[test]
fn ramps_after_plunges_cut_within_a_reported_offset() {
    if !linked_occt() {
        return;
    }
    // A ramp starting on the corner surface an earlier plunge left is tangent to it along a
    // curve; the sweep is offset outward by a fraction of a micrometre to separate them.
    let bounds = [[-20.0, -20.0, -10.0], [20.0, 20.0, 0.0]];
    let moves = [
        ([-12.0, -12.0, 2.0], [-12.0, -12.0, -2.0]),
        ([-12.0, -12.0, -2.0], [0.0, -12.0, -2.5]),
        ([0.0, -12.0, -2.5], [12.0, 0.0, -2.5]),
        ([12.0, 0.0, -2.5], [12.0, 0.0, -4.0]),
        ([12.0, 0.0, -4.0], [-12.0, 0.0, -4.2]),
        ([-12.0, 0.0, -4.2], [-12.0, 10.0, -4.2]),
    ];
    let result = ok("exact-run", &descriptor(tool(RC, None), &moves, bounds));
    let offset = num(&result["tangency_offset_mm"]);
    assert!(offset > 0.0 && offset <= 1e-4, "{offset}");
    // The reference is the mean of height grids of the cutter's lower envelope at 0.02, 0.01
    // and 0.007 mm pitch, which scatter by ±1.7e-4 about it.
    assert_near(num(&result["removed_mm3"]), MIXED_REFERENCE_MM3, 3e-4 * MIXED_REFERENCE_MM3);
}

const MIXED_REFERENCE_MM3: f64 = 1305.5348;

#[test]
fn arcs_whose_radius_nearly_equals_the_cutter_radius_are_refused() {
    if !linked_occt() {
        return;
    }
    for rho in [2.99, 3.00005] {
        let t = 90f64.to_radians();
        let desc = descriptor(tool(RC, Some([0.0, 0.0])), &[([rho, 0.0, -1.0], [rho * t.cos(), rho * t.sin(), -1.0])], ROOMY);
        assert!(fails("exact-run", &desc).contains("along an arc whose radius is this close to the cutter radius"), "{rho}");
    }
}

#[test]
fn a_part_with_a_corner_radius_cutter_gets_exact_stock() {
    if !linked_occt() {
        return;
    }
    let mut square = fixture("arc.part.json");
    square["inspection_stock"] = json!({"min_mm": [-10, -10, -4], "max_mm": [10, 10, 0], "pitch_mm": 0.5});
    let mut bull = square.clone();
    bull["tools"][0]["corner_radius_mm"] = json!(0.5);
    let flat = num(&ok("exact-stock", &json!({"project": square}))["removed_mm3"]);
    let rounded = num(&ok("exact-stock", &json!({"project": bull}))["removed_mm3"]);
    // The rounded corners leave material the square ones cut.
    assert!(rounded > 0.9 * flat && rounded < flat, "{rounded} {flat}");
}

#[test]
fn rotary_exact_stock_refuses_corner_radius_cutters() {
    let mut input = fixture("../acceptance/inputs/recorded/317b6a0f64466916.json");
    input["project"]["tools"][0]["corner_radius_mm"] = json!(0.2);
    assert_eq!(
        fails("exact-stock", &input),
        "exact rotary stock does not model corner-radius cutters; use voxel or height-grid replay"
    );
}
