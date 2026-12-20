//! Native five-axis ball finishing on planes, cones and tori read by the linked Open CASCADE
//! (A76): the faces of a real STEP solid are sectioned, every contact lies on the true surface
//! with its outward normal, concave tori need the tool assembly and a ball that fits, and the
//! prepared job posts and reads back. Needs the engine built with `--features occt`.
//!
//! `acceptance/inputs/cad/analytic-boss.step` is a solid revolved about Z from this profile
//! (radius, Z): bottom plane Z0 to R30, cylinder R30 to Z5, flange plane Z5 from R30 to R22, a
//! concave R4 fillet (tube centre R22 Z9) to a 60 degree cone flank, a convex R5 fillet (tube
//! centre R5.256842 Z20) and the top plane Z25. OCCT keeps each as a plane, cylinder, cone or torus.
mod common;
use common::*;
use serde_json::{json, Value};
use std::path::Path;

const S60: f64 = 0.866_025_403_784_438_6;
/// The cone flank's lower end (the concave fillet's tangent point) and its slope dr/dz.
const FLANK: (f64, f64) = (18.535_898_384_862_25, 7.0);
/// Convex fillet tube centre radius (Z20), concave fillet tube centre (R22, Z9).
const CONVEX_MAJOR: f64 = 5.256_842_013_250_55;

struct Model {
    data: Temp,
    sha256: String,
}

fn model() -> Model {
    let data = Temp::new();
    let path = root().join("acceptance/inputs/cad/analytic-boss.step");
    let stored = cli_in(&["asset-put", path.to_str().unwrap()], None, Some(data.path()), &[]).unwrap();
    Model { sha256: stored["sha256"].as_str().unwrap().to_owned(), data }
}

fn prepare(m: &Model, face: &str, extra: Value) -> Result<Value, String> {
    let mut request = json!({"asset_sha256": m.sha256, "source_name": "analytic-boss.step", "face": face,
                             "dia": 4, "step": 2, "chord": 0.05, "safe": 2});
    for (k, v) in extra.as_object().unwrap() {
        request[k] = v.clone();
    }
    cli_in(&["prepare-native-face"], Some(&request.to_string()), Some(m.data.path()), &[])
}

fn holder() -> Value {
    json!({"stickout_mm": 30, "holder_diameter_mm": 20, "holder_length_mm": 40})
}

/// Each contact as (point, outward normal).
fn contacts(prepared: &Value) -> Vec<([f64; 3], [f64; 3])> {
    let rows = prepared["job"]["parameters"]["native_contact_rows"].as_array().unwrap();
    assert!(rows.len() > 1, "{}", short(prepared));
    let v3 = |v: &Value| [num(&v[0]), num(&v[1]), num(&v[2])];
    rows.iter().flat_map(|r| r.as_array().unwrap().iter()).map(|c| (v3(&c[0]), v3(&c[1]))).collect()
}

fn radius(p: [f64; 3]) -> f64 {
    p[0].hypot(p[1])
}

/// The unit radial direction of a point off the Z axis.
fn radial(p: [f64; 3]) -> [f64; 3] {
    let r = radius(p);
    [p[0] / r, p[1] / r, 0.0]
}

fn near3(a: [f64; 3], b: [f64; 3], tol: f64) -> bool {
    (0..3).all(|k| (a[k] - b[k]).abs() <= tol)
}

/// Points and normals on a torus about Z: tube centre circle (major, z0), tube radius minor;
/// convex faces point away from the tube centre, concave ones toward it.
fn on_torus(c: &[([f64; 3], [f64; 3])], major: f64, z0: f64, minor: f64, convex: bool) {
    for &(p, n) in c {
        let e = radial(p);
        let centre = [e[0] * major, e[1] * major, z0];
        let d = [p[0] - centre[0], p[1] - centre[1], p[2] - centre[2]];
        let len = (d[0] * d[0] + d[1] * d[1] + d[2] * d[2]).sqrt();
        assert!((len - minor).abs() < 1e-6, "{p:?} is {len} from the tube centre");
        let sign = if convex { 1.0 } else { -1.0 };
        assert!(near3(n, d.map(|x| sign * x / len), 1e-6), "{p:?}: normal {n:?}");
    }
}

#[test]
fn the_kernel_keeps_the_analytic_surfaces() {
    if !linked_occt() {
        return;
    }
    let m = model();
    let path = root().join("acceptance/inputs/cad/analytic-boss.step");
    let cad = cli_in(&["import-step", path.to_str().unwrap()], None, Some(m.data.path()), &[]).unwrap();
    let kinds: Vec<&str> = cad["faces"].as_array().unwrap().iter().map(|f| f["surface"].as_str().unwrap()).collect();
    assert_eq!(
        kinds,
        ["Part::GeomPlane", "Part::GeomCylinder", "Part::GeomPlane", "Part::GeomToroid", "Part::GeomCone", "Part::GeomToroid", "Part::GeomPlane"]
    );
}

#[test]
fn planes_cones_and_convex_tori_are_finished_on_the_true_surface() {
    if !linked_occt() {
        return;
    }
    let m = model();
    // The top disc and the flange annulus: every contact on the plane, normal +Z, inside the trim.
    for (face, z, inner, outer) in [("Face7", 25.0, 0.0, CONVEX_MAJOR), ("Face3", 5.0, 22.0, 30.0)] {
        let prepared = prepare(&m, face, json!({})).unwrap();
        assert_eq!(prepared["source"]["surface_type"], "Part::GeomPlane");
        let c = contacts(&prepared);
        for &(p, n) in &c {
            assert!((p[2] - z).abs() < 1e-9 && near3(n, [0.0, 0.0, 1.0], 1e-9), "{face} {p:?} {n:?}");
            assert!(radius(p) >= inner - 1e-6 && radius(p) <= outer + 1e-6, "{face} {p:?} lies off the trimmed face");
        }
        // The annulus is split by its hole: rows that cross it leave the hole uncut.
        if face == "Face3" {
            assert!(c.iter().any(|(p, _)| p[1].abs() < 2.0 && p[0] > 22.0) && c.iter().any(|(p, _)| p[1].abs() < 2.0 && p[0] < -22.0));
        }
    }
    // The cone flank: r falls by tan 30 degrees per mm of Z; the normal leans 60 degrees outward.
    let prepared = prepare(&m, "Face5", json!({})).unwrap();
    assert_eq!(prepared["source"]["surface_type"], "Part::GeomCone");
    let c = contacts(&prepared);
    for &(p, n) in &c {
        let expected = FLANK.0 - (p[2] - FLANK.1) * 0.5 / S60;
        assert!((radius(p) - expected).abs() < 1e-6, "{p:?} is off the cone");
        assert!((7.0 - 1e-6..=22.5 + 1e-6).contains(&p[2]), "{p:?} lies off the trimmed cone");
        let e = radial(p);
        assert!(near3(n, [e[0] * S60, e[1] * S60, 0.5], 1e-6), "{p:?}: normal {n:?}");
    }
    // The cone face carries no concave contact: it needs no tool assembly.
    assert!(prepared["source"].get("cavity_tool").is_none());
    // The convex fillet: a plane through a torus is a quartic that OCCT approximates; contacts
    // still lie on the torus itself.
    let prepared = prepare(&m, "Face6", json!({})).unwrap();
    assert_eq!(prepared["source"]["surface_type"], "Part::GeomToroid");
    let c = contacts(&prepared);
    on_torus(&c, CONVEX_MAJOR, 20.0, 5.0, true);
    assert!(prepared["source"].get("cavity_tool").is_none());
    // The planes and the cone post and their NC reads back.
    for face in ["Face7", "Face3", "Face5"] {
        let job = prepare(&m, face, json!({})).unwrap()["job"].clone();
        let posted = ok("post", &job);
        verify(&job, posted["nc"].as_str().unwrap(), m.data.path());
    }
    // The fillet meets the top plane where its normal turns vertical: leaving that edge the table
    // would have to turn C by the change of azimuth in one step, which the post refuses by name.
    assert_eq!(fails("post", &prepared["job"]), "rotary branch change exceeds posting limit");
}

fn verify(job: &Value, nc: &str, data: &Path) {
    let dir = Temp::new();
    let (project, program) = (dir.path().join("job.json"), dir.path().join("job.ngc"));
    std::fs::write(&project, job.to_string()).unwrap();
    std::fs::write(&program, nc).unwrap();
    cli_in(&["verify", project.to_str().unwrap(), "--nc", program.to_str().unwrap()], None, Some(data), &[])
        .unwrap_or_else(|e| panic!("read-back: {e}"));
}

#[test]
fn a_concave_torus_needs_the_tool_assembly_and_a_ball_that_fits() {
    if !linked_occt() {
        return;
    }
    let m = model();
    assert_eq!(prepare(&m, "Face4", json!({})).unwrap_err(), "concave native finishing requires the selected tool assembly");
    // A 6 mm ball on 6 mm rows keeps the cavity search within its budget.
    let prepared = prepare(&m, "Face4", json!({"tool_assembly": holder(), "dia": 6, "step": 6, "chord": 0.2})).unwrap();
    assert_eq!(prepared["source"]["surface_type"], "Part::GeomToroid");
    assert_eq!(prepared["source"]["cavity_tool"], holder());
    let c = contacts(&prepared);
    on_torus(&c, 22.0, 9.0, 4.0, false);
    // This fillet meets the flange where its normal turns vertical too; the C turn at that edge
    // cannot be sampled within the post's axis sample limit.
    assert_eq!(fails("post", &prepared["job"]), "axis sample limit exceeded");
    // A 7 mm ball with a 0.6 mm chord reserve reaches 4.1 mm from the fillet: wider than its R4.
    let e = prepare(&m, "Face4", json!({"tool_assembly": holder(), "dia": 7, "step": 3, "chord": 0.6})).unwrap_err();
    assert_eq!(e, "ball radius and allowances exceed the concave face radius");
    // A 10 mm ball cannot stand in the fillet at all.
    let e = prepare(&m, "Face4", json!({"tool_assembly": holder(), "dia": 10})).unwrap_err();
    assert_eq!(e, "native spline ball clearance is blocked by the source model");
}

#[test]
fn trimmed_extrusion_uses_exact_contacts_and_requires_clearance() {
    if !linked_occt() {
        return;
    }
    // A quadratic profile z = 1 - x²/16 swept from Y0 to Y4.
    let data = Temp::new();
    let path = root().join("acceptance/inputs/cad/extrusion.step");
    let stored = cli_in(&["asset-put", path.to_str().unwrap()], None, Some(data.path()), &[]).unwrap();
    let prepare = |r: &Value| cli_in(&["prepare-native-face"], Some(&r.to_string()), Some(data.path()), &[]);
    let mut request = json!({"asset_sha256":stored["sha256"],"source_name":"extrusion.step",
        "face":"Face1", "dia":3, "step":2.5, "safe":2, "chord":0.1, "allow":0.1});
    assert!(prepare(&request).unwrap_err().contains("tool assembly"));
    request["tool_assembly"] = json!({"stickout_mm":4,"holder_diameter_mm":5,"holder_length_mm":3});
    let result = prepare(&request).unwrap();
    assert_eq!(result["source"]["surface_type"], "Part::GeomSurfaceOfExtrusion");
    assert_eq!(result["source"]["cavity_tool"], request["tool_assembly"]);
    let points = contacts(&result);
    assert!(points.len() > 4);
    for ([x, y, z], [nx, ny, nz]) in points {
        assert!(x.abs() <= 4.00001 && (0.0..=4.0).contains(&y));
        assert!((z - (1.0 - x * x / 16.0)).abs() < 1e-6);
        assert!(nz > 0.0 && ny.abs() < 1e-6 && (nx / nz - x / 8.0).abs() < 1e-6);
    }
    let posted = ok("post", &result["job"]);
    verify(&result["job"], posted["nc"].as_str().unwrap(), data.path());
    request["model_axes"] = json!([[1,0,0],[0,-1,0],[0,0,-1]]);
    assert!(prepare(&request).unwrap_err().contains("setup +Z"));
}

#[test]
fn the_pose_budget_bounds_a_fine_scan_of_a_wide_face() {
    if !linked_occt() {
        return;
    }
    let m = model();
    // 1 mm rows and a 0.02 mm chord over the 37 mm cone flank need more than 1024 poses.
    let e = prepare(&m, "Face5", json!({"step": 1, "chord": 0.02})).unwrap_err();
    assert_eq!(e, "native spline exceeds the 1024-pose budget");
}
