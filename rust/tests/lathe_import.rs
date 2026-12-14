//! A110: turned parts from models. Revolved STL meshes (made here) give back the profile they
//! were revolved from, and `import-lathe` builds a lathe job that plans and cuts that profile.
//! The STEP and IGES path through Open CASCADE runs when the engine is built with it.
mod common;
use axiscam::lathe::geom::from_bulge;
use common::*;
use serde_json::{json, Value};
use std::f64::consts::PI;
use std::path::PathBuf;

/// A profile's points [z, diameter, bulge] as a meridian polyline (z, radius), arcs in chords
/// of `deg` degrees.
fn polyline(points: &Value, deg: f64) -> Vec<[f64; 2]> {
    let pts: Vec<([f64; 2], f64)> = points
        .as_array()
        .unwrap()
        .iter()
        .map(|p| ([num(&p[0]), num(&p[1]) / 2.0], p.get(2).map(num).unwrap_or(0.0)))
        .collect();
    let mut out = vec![pts[0].0];
    for w in pts.windows(2) {
        let s = from_bulge(w[0].0, w[1].0, w[1].1);
        let n = ((s.sweep().abs().to_degrees() / deg).ceil() as usize).max(1);
        out.extend((1..=n).map(|k| s.at(k as f64 / n as f64)));
    }
    out
}

/// A binary STL of the closed meridian loop revolved in `n` steps, each point placed by
/// `place(z, r, angle)`.
fn revolve(meridian: &[[f64; 2]], n: usize, place: impl Fn(f64, f64, f64) -> [f64; 3]) -> Vec<u8> {
    let at = |p: [f64; 2], k: usize| place(p[0], p[1], 2.0 * PI * (k % n) as f64 / n as f64);
    let mut tris: Vec<[[f64; 3]; 3]> = Vec::new();
    for i in 0..meridian.len() {
        let (p, q) = (meridian[i], meridian[(i + 1) % meridian.len()]);
        for k in 0..n {
            if p[1] > 1e-12 {
                tris.push([at(p, k), at(p, k + 1), at(q, k + 1)]);
            }
            if q[1] > 1e-12 {
                tris.push([at(p, k), at(q, k + 1), at(q, k)]);
            }
        }
    }
    let mut out = vec![0u8; 80];
    out.extend((tris.len() as u32).to_le_bytes());
    for t in tris {
        out.extend([0u8; 12]);
        for v in t {
            for c in v {
                out.extend((c as f32).to_le_bytes());
            }
        }
        out.extend([0u8; 2]);
    }
    out
}

fn write(tmp: &Temp, name: &str, data: &[u8]) -> PathBuf {
    let path = tmp.path().join(name);
    std::fs::write(&path, data).unwrap();
    path
}

fn run(args: &[&str]) -> Value {
    cli_in(args, None, None, &[]).unwrap_or_else(|e| panic!("{args:?}: {e}"))
}

fn same_points(got: &Value, want: &Value, tol: f64) {
    let (g, w) = (got.as_array().unwrap(), want.as_array().unwrap());
    assert_eq!(g.len(), w.len(), "{got} vs {want}");
    for (a, b) in g.iter().zip(w) {
        let (a, b) = (a.as_array().unwrap(), b.as_array().unwrap());
        assert_eq!(a.len(), b.len(), "{got} vs {want}");
        for k in 0..b.len() {
            assert!((num(&a[k]) - num(&b[k])).abs() <= tol, "{got} vs {want}");
        }
    }
}

fn rel(a: f64, b: f64) -> f64 {
    (a - b).abs() / b.abs().max(1e-12)
}

fn shaft() -> Value {
    fixture("lathe-shaft.lathe.json")
}

#[test]
fn an_stl_shaft_gives_back_its_drawn_profile_and_job() {
    let tmp = Temp::new();
    let job = shaft();
    let od = &job["profile"]["od"];
    // The meridian closed along the axis: front face, outside, back face.
    let mut loop_ = vec![[0.0, 0.0]];
    loop_.extend(polyline(od, 7.5));
    loop_.push([-50.0, 0.0]);
    // The axis along x through (7, 1, -2), the front face toward -x.
    let stl = revolve(&loop_, 72, |z, r, a| [7.0 - z, 1.0 + r * a.cos(), -2.0 + r * a.sin()]);
    let file = write(&tmp, "shaft.stl", &stl);
    let p = run(&["lathe-profile", file.to_str().unwrap(), "--stl-unit", "mm"]);
    assert_eq!(p["kind"], "lathe-profile");
    assert_eq!(p["bore"], "none");
    assert!(p["warnings"].as_array().unwrap().is_empty(), "{}", p["warnings"]);
    assert_eq!(p["axis"]["front"], json!([-1.0, 0.0, 0.0]));
    let point = p["axis"]["point_mm"].as_array().unwrap();
    for (g, w) in point.iter().zip([7.0, 1.0, -2.0]) {
        assert!((num(g) - w).abs() < 1e-4, "{point:?}");
    }
    assert!((num(&p["length_mm"]) - 50.0).abs() < 1e-4 && (num(&p["max_diameter_mm"]) - 46.0).abs() < 1e-4);
    // Both fillets come back as arcs; the corners stay where they are.
    assert_eq!(p["elements"]["arcs"], json!(2));
    same_points(&p["profile"]["od"], od, 1e-4);
    // The job it builds turns the drawing.
    let built = run(&["import-lathe", file.to_str().unwrap(), "--stl-unit", "mm"]);
    let project = &built["project"];
    let ops: Vec<&str> = project["operations"].as_array().unwrap().iter().map(|o| o["id"].as_str().unwrap()).collect();
    assert_eq!(ops, ["face", "rough", "finish", "part"]);
    assert_eq!(project["operations"][3]["z_mm"], json!(-50.0));
    assert_eq!(project["stock"]["od_mm"], json!(48.0));
    assert!(num(&project["chuck"]["z_mm"]) < -53.0);
    let r = ok("simulate", project);
    let cmp = &r["simulation"]["compare"];
    assert!(rel(num(&cmp["drawn_mm3"]), 28127.145896) < 1e-6, "{cmp}");
    assert!(num(&cmp["overcut_mm"]) <= 1e-4 && num(&cmp["left_mm"]) <= 1e-3, "{cmp}");
    assert!(r["simulation"]["collisions"].as_array().unwrap().is_empty(), "{}", r["simulation"]["collisions"]);
    // Written out, the job plans as saved.
    let out = tmp.path().join("shaft.lathe.json");
    let summary = run(&["import-lathe", file.to_str().unwrap(), "--stl-unit", "mm", "--out", out.to_str().unwrap()]);
    assert_eq!(summary["bore"], "none");
    let saved: Value = serde_json::from_str(&std::fs::read_to_string(&out).unwrap()).unwrap();
    assert_eq!(&saved, project);
    // The browser workbench reads the same bytes in the library and gets the same job.
    let page = axiscam::run("import-lathe", &json!({"stl_base64": axiscam::asset_store::encode(&stl), "name": "shaft.stl", "unit": "mm"})).unwrap();
    assert_eq!(&page["project"], project);
    assert_eq!(page["profile"], built["profile"]);
    let err = axiscam::run("import-lathe", &json!({"stl_base64": "", "name": "shaft.step", "unit": "mm"})).unwrap_err();
    assert!(err.contains("native engine"), "{err}");
    let err = axiscam::run("import-lathe", &json!({"stl_base64": axiscam::asset_store::encode(&stl), "name": "shaft.stl"})).unwrap_err();
    assert!(err.contains("unit"), "{err}");
}

#[test]
fn a_through_bore_gets_a_drill_and_a_boring_bar() {
    let tmp = Temp::new();
    let od = json!([[0, 40], [-40, 40]]);
    let id = json!([[0, 22], [-1, 20], [-40, 20]]);
    let mut loop_ = polyline(&od, 7.5);
    loop_.extend(polyline(&id, 7.5).into_iter().rev());
    let file = write(&tmp, "tube.stl", &revolve(&loop_, 64, |z, r, a| [r * a.cos(), r * a.sin(), z]));
    let built = run(&["import-lathe", file.to_str().unwrap(), "--stl-unit", "mm"]);
    let (profile, project) = (&built["profile"], &built["project"]);
    assert_eq!(profile["bore"], "through");
    assert_eq!(profile["min_bore_diameter_mm"], json!(20.0));
    same_points(&profile["profile"]["od"], &od, 1e-4);
    same_points(&profile["profile"]["id"], &id, 1e-4);
    let ops: Vec<&str> = project["operations"].as_array().unwrap().iter().map(|o| o["id"].as_str().unwrap()).collect();
    assert_eq!(ops, ["face", "rough", "finish", "drill", "bore", "bore-finish", "part"]);
    let tools = project["tools"].as_array().unwrap();
    let drill = tools.iter().find(|t| t["type"] == "drill").unwrap();
    assert_eq!(drill["diameter_mm"], json!(19.0));
    let bar = tools.iter().find(|t| t["side"] == "id").unwrap();
    assert_eq!(bar["holder"]["bar_d_mm"], json!(14.0));
    // The drill reaches full diameter past the parting cut, in front of the jaws.
    let tip = num(&project["operations"][3]["z_mm"]);
    assert!(tip + 9.5 / 59f64.to_radians().tan() < -43.0 && tip > num(&project["chuck"]["z_mm"]), "{tip}");
    let r = ok("simulate", project);
    let cmp = &r["simulation"]["compare"];
    assert!(num(&cmp["overcut_mm"]) <= num(&r["simulation"]["sweep_error_mm"]) + 1e-4, "{cmp}");
    assert!(num(&cmp["left_mm"]) <= 1e-3, "{cmp}");
    assert!(r["simulation"]["collisions"].as_array().unwrap().is_empty(), "{}", r["simulation"]["collisions"]);
}

#[test]
fn a_blind_drilled_hole_takes_its_drill_and_the_bar_stops_at_it() {
    let tmp = Temp::new();
    let h = 6.0 / 59f64.to_radians().tan();
    let od = json!([[0, 36], [-35, 36]]);
    let id = json!([[0, 22], [-10, 22], [-10, 12], [-20, 12], [-20.0 - h, 0]]);
    let mut loop_ = polyline(&od, 7.5);
    loop_.push([-35.0, 0.0]);
    loop_.extend(polyline(&id, 7.5).into_iter().rev());
    let file = write(&tmp, "cup.stl", &revolve(&loop_, 64, |z, r, a| [r * a.cos(), z, r * a.sin()]));
    let p = run(&["lathe-profile", file.to_str().unwrap(), "--stl-unit", "mm", "--axis", "y"]);
    assert_eq!(p["bore"], "blind");
    // The open end of the bore is the front, though it is the larger end.
    assert_eq!(p["axis"]["front"], json!([0.0, 1.0, 0.0]));
    same_points(&p["profile"]["id"], &id, 1e-4);
    let built = run(&["import-lathe", file.to_str().unwrap(), "--stl-unit", "mm"]);
    let project = &built["project"];
    let tools = project["tools"].as_array().unwrap();
    assert_eq!(tools.iter().find(|t| t["type"] == "drill").unwrap()["diameter_mm"], json!(12.0));
    let ops = project["operations"].as_array().unwrap();
    let drill = ops.iter().find(|o| o["id"] == "drill").unwrap();
    assert!((num(&drill["z_mm"]) + 20.0 + h).abs() < 0.02, "{drill}");
    let finish = ops.iter().find(|o| o["id"] == "bore-finish").unwrap();
    assert_eq!(finish["z_to_mm"], json!(-10.0));
    let r = ok("simulate", project);
    let cmp = &r["simulation"]["compare"];
    assert!(num(&cmp["overcut_mm"]) <= 0.02, "{cmp}");
    assert!(r["simulation"]["collisions"].as_array().unwrap().is_empty(), "{}", r["simulation"]["collisions"]);
}

#[test]
fn what_is_not_a_turned_part_is_refused_or_flagged() {
    let tmp = Temp::new();
    // A groove leaning toward the front: an undercut.
    let od = json!([[0, 30], [-10, 30], [-8, 24], [-14, 24], [-14, 30], [-30, 30]]);
    let mut loop_ = vec![[0.0, 0.0]];
    loop_.extend(polyline(&od, 7.5));
    loop_.push([-30.0, 0.0]);
    let file = write(&tmp, "undercut.stl", &revolve(&loop_, 48, |z, r, a| [r * a.cos(), r * a.sin(), z]));
    let e = cli_in(&["lathe-profile", file.to_str().unwrap(), "--stl-unit", "mm", "--front", "+"], None, None, &[]).unwrap_err();
    assert!(e.contains("undercut") && e.contains("z -10.000"), "{e}");
    // A box is not revolved: few vertices around any axis.
    let cube = revolve(&[[0.0, 0.0], [0.0, 10.0], [-10.0, 10.0], [-10.0, 0.0]], 4, |z, r, a| [r * a.cos(), r * a.sin(), z]);
    let file = write(&tmp, "box.stl", &cube);
    let p = run(&["lathe-profile", file.to_str().unwrap(), "--stl-unit", "mm"]);
    assert!(p["warnings"].as_array().unwrap().iter().any(|w| w.as_str().unwrap().contains("vertices around the axis")), "{}", p["warnings"]);
    // STL needs its unit; options are checked.
    let e = cli_in(&["lathe-profile", file.to_str().unwrap()], None, None, &[]).unwrap_err();
    assert!(e.contains("unit"), "{e}");
    let e = cli_in(&["lathe-profile", file.to_str().unwrap(), "--stl-unit", "mm", "--axis", "w"], None, None, &[]).unwrap_err();
    assert!(e.contains("axis"), "{e}");
}

#[test]
fn the_step_example_gives_its_exact_profile() {
    if !linked_occt() {
        return;
    }
    let step = root().join("examples/lathe-shaft.step");
    let p = run(&["lathe-profile", step.to_str().unwrap()]);
    assert_eq!(p["source"]["format"], "step");
    assert!(p["warnings"].as_array().unwrap().is_empty(), "{}", p["warnings"]);
    // Exact lines and arcs: the drawing to the micrometre and the bulges to 1e-9.
    same_points(&p["profile"]["od"], &shaft()["profile"]["od"], 1e-9);
    let built = run(&["import-lathe", step.to_str().unwrap()]);
    let r = ok("simulate", &built["project"]);
    let cmp = &r["simulation"]["compare"];
    assert!(rel(num(&cmp["drawn_mm3"]), 28127.145896) < 1e-9, "{cmp}");
    assert!(r["simulation"]["collisions"].as_array().unwrap().is_empty());
    // The STL unit is for STL only.
    let e = cli_in(&["lathe-profile", step.to_str().unwrap(), "--stl-unit", "mm"], None, None, &[]).unwrap_err();
    assert!(e.contains("STL files only"), "{e}");
}


#[test]
fn an_agent_turns_a_model_through_mcp() {
    let tmp = Temp::new();
    let mut loop_ = vec![[0.0, 0.0]];
    loop_.extend(polyline(&shaft()["profile"]["od"], 7.5));
    loop_.push([-50.0, 0.0]);
    let stl = revolve(&loop_, 72, |z, r, a| [r * a.cos(), r * a.sin(), z]);
    let mut mcp = Mcp::start(tmp.path());
    let names: Vec<String> = mcp.tools().iter().map(|t| t["name"].as_str().unwrap().to_string()).collect();
    assert!(names.iter().any(|n| n == "import_lathe") && names.iter().any(|n| n == "lathe_schema"));
    assert_eq!(mcp.ok("lathe_schema", json!({}))["title"], ok("lathe-schema", &Value::Null)["title"]);
    let built = mcp.ok("import_lathe", json!({"format": "stl", "data_base64": b64(&stl), "unit": "mm", "name": "shaft.stl"}));
    assert_eq!(built["profile"]["bore"], "none");
    let mut project = built["project"].clone();
    assert_eq!(project["name"], "shaft");
    let plan = mcp.ok("plan_toolpath", json!({"project": project}));
    assert_eq!(plan["operations"].as_array().unwrap().len(), 4);
    let sim = mcp.ok("simulate", json!({"project": project}));
    assert!(sim["simulation"]["collisions"].as_array().unwrap().is_empty());
    project["machine"]["controller"] = json!("fanuc");
    let post = mcp.ok("postprocess", json!({"project": project}));
    assert_eq!(post["post"], "fanuc");
    assert_eq!(post["readback"]["readback"]["matches_plan"], json!(true), "{}", post["readback"]["readback"]["differences"]);
    let nc = post["nc"].as_str().unwrap();
    for tool in ["verify_nc", "simulate_nc_stock", "replay_rotary_nc"] {
        let v = mcp.ok(tool, json!({"project": project, "nc": nc}));
        assert_eq!(v["readback"]["matches_plan"], json!(true), "{tool}");
    }
    let e = mcp.call("import_lathe", json!({"format": "stl", "data_base64": b64(&stl)})).unwrap_err();
    assert!(e.contains("unit"), "{e}");
}
