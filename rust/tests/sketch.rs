//! Editable sketches become ordinary operations with the same posting and clipping checks.
mod common;
use common::*;
use serde_json::{json, Value};

#[test]
fn centerline_follows_point_order_and_finishes_the_last_partial_layer() {
    let path = [[2., 2.], [10., 6.], [5., 11.], [2., 2.]];
    let j = job("centerline", Some("climb"), json!({"path":path, "depth":3.5, "down":1.5}));
    let plan = ok("plan", &j);
    let strokes = passes(&plan);
    assert_eq!(strokes.len(), 3);
    for (stroke, z) in strokes.iter().zip([-1.5, -3., -3.5]) {
        assert_eq!(*stroke, path.map(|[x, y]| [x, y, z]));
    }
    let post = ok("post", &j);
    ok("verify", &json!({"project":j,"nc":post["nc"]}));
    for method in ["centerline", "mesh_trace"] {
        let bad = job(method, None, json!({"path":[[1,1],[1,1],[2,3]]}));
        assert!(fails("plan", &bad).contains("distinct"));
    }
}

#[test]
fn partial_open_path_uses_the_same_regional_clip_and_nc_as_other_milling_operations() {
    let mut part = fixture("sloped-plate.part.json");
    let path = [[2, 4], [22, 4], [22, 16]];
    let j = job("centerline", None, json!({"path":path,"depth":1}));
    part["operations"] = json!([{
        "id":"trace","setup":"top","tool":"T1","job":j,
        "drawing":[{"kind":"path","shape":"polyline","nodes":path,"closed":false}],
        "machining_region":{"source":"sketch","side":"left","tool_reference":"envelope",
                            "points_mm":[[12,0],[12,4]]}
    }]);
    let result = ok("plan", &part);
    let cut = passes(&result["operations"][0]["plan"]);
    assert_eq!(cut.len(), 1);
    assert_eq!(cut[0][0], [2., 4., -1.]);
    assert_near(cut[0].last().unwrap()[0], 10., 0.002);
    assert!(num(&ok("post", &part)["readback"]["lines"]) > 0.);
}

fn patch(x0: f64, x1: f64, z: f64) -> [Value; 2] {
    [json!([[x0,0,z],[x1,0,z],[x1,6,z]]),json!([[x0,0,z],[x1,6,z],[x0,6,z]])]
}

#[test]
fn trace_lifts_across_gaps_and_height_jumps_even_at_a_sketch_vertex() {
    let mut mesh = patch(0., 5., -2.).to_vec();
    mesh.extend(patch(8., 14., -2.));
    mesh.extend(patch(14., 20., -1.));
    mesh.extend(patch(0., 20., -9.)); // check surface must not bridge the gap
    for path in [json!([[-1,3],[21,3]]), json!([[-1,3],[12,3],[14,3],[21,3]])] {
        let j = job("mesh_trace", None, json!({"surface_mesh":mesh,"cad_drive_count":6,"path":path}));
        let result = ok("plan", &j);
        let strokes = passes(&result);
        assert_eq!(strokes.len(), 3);
        for (stroke, (a, b)) in strokes.iter().zip([(0., 5.), (8., 14.), (14., 20.)]) {
            assert_near(stroke[0][0], a, 1e-8);
            assert_near(stroke.last().unwrap()[0], b, 1e-8);
            assert!(stroke.iter().all(|p| (p[1] - 3.).abs() < 1e-9));
        }
        let post = ok("post", &j);
        ok("verify", &json!({"project":j,"nc":post["nc"]}));
    }
    let miss = job("mesh_trace", None, json!({"path":[[42,2],[60,3]]}));
    assert!(fails("plan", &miss).contains("no reachable"));
}

#[test]
fn projected_face_uses_the_setup_frame_and_checked_nc() {
    let mut part = fixture("sloped-plate.part.json");
    let mut op = part["operations"][2].clone();
    op["job"] = job("mesh_trace", None, json!({"path":[[2,2],[15,12],[16,18]]}));
    op["limit_to_faces"] = json!(true);
    part["operations"] = json!([op]);
    part["setups"][0]["model_origin_mm"] = json!([2,2,0]);
    let report = ok("plan", &part);
    let rows = passes(&report["operations"][0]["plan"]);
    assert_eq!(rows.len(), 1);
    for point in &rows[0] {
        // The CAD plane is z = -1 - y / 12. Include ball and NC rounding allowance.
        let expected = -1. - (point[1] + 2.) / 12. + 2.001 * (145_f64 / 144.).sqrt() - 2.;
        assert_near(point[2], expected, 1e-6);
    }
    assert!(num(&ok("post", &part)["readback"]["lines"]) > 0.);
}
