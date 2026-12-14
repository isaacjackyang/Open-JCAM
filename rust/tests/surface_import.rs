//! STL, STEP and IGES models to standalone surface projects (A104), the native replacement for
//! the archived FreeCAD script `legacy/scripts/import_surface.py`: `open-jcam import-surface` and
//! the MCP tool `import_surface_project`. A converted model keeps the template's settings, takes
//! the stock top and bottom from the model and plans with `open-jcam surface`.
mod common;
use common::*;
use serde_json::{json, Value};

fn cli(args: &[&str]) -> Result<Value, String> {
    cli_in(args, None, None, &[])
}

fn z_range(project: &Value) -> (f64, f64) {
    let z: Vec<f64> = project["triangles_mm"].as_array().unwrap().iter().flat_map(|t| t.as_array().unwrap().iter().map(|p| num(&p[2]))).collect();
    (z.iter().cloned().fold(f64::INFINITY, f64::min), z.iter().cloned().fold(f64::NEG_INFINITY, f64::max))
}

/// The surface planner's report for a project file.
fn plans(path: &std::path::Path) -> Value {
    cli(&["surface", path.to_str().unwrap()]).unwrap_or_else(|e| panic!("surface plan failed: {e}"))
}

#[test]
fn an_stl_becomes_the_crown_surface_project() {
    // STL carries no unit, so it must be named.
    assert_eq!(cli(&["import-surface", "examples/crown.stl"]).unwrap_err(), "STL carries no unit; give the STL unit mm or inch");
    let crown = fixture("crown.surface.json");
    let project = cli(&["import-surface", "examples/crown.stl", "--stl-unit", "mm"]).unwrap();
    // The crown example was made from this STL: the same mesh and settings, with the stock top
    // and bottom at the model's highest and lowest points.
    near_tree(&project["triangles_mm"], &crown["triangles_mm"], 0.0);
    for (key, value) in crown.as_object().unwrap() {
        if key != "triangles_mm" && key != "stock_top_mm" {
            assert_eq!(&project[key], value, "{key}");
        }
    }
    assert_eq!(z_range(&project), (num(&project["stock_bottom_mm"]), num(&project["stock_top_mm"])));
    assert_near(num(&project["stock_top_mm"]), 3.6, 1e-12);
    assert_eq!(project["stock_bottom_mm"], json!(0.0));

    let inch = cli(&["import-surface", "examples/crown.stl", "--stl-unit", "inch"]).unwrap();
    assert_near(num(&inch["stock_top_mm"]), 3.6 * 25.4, 1e-9);
    assert_near(num(&inch["triangles_mm"][0][1][0]), 4.0 * 25.4, 1e-9);

    // Written to a file in one step, with a summary; never over the model.
    let temp = Temp::new();
    let out = temp.path().join("crown.json");
    let summary = cli(&["import-surface", "examples/crown.stl", "--stl-unit", "mm", "--out", out.to_str().unwrap()]).unwrap();
    assert_eq!(summary["facets"], json!(16));
    assert_eq!(summary["source"], json!("crown.stl"));
    assert_eq!(summary["unit"], json!("mm"));
    let written: Value = serde_json::from_str(&std::fs::read_to_string(&out).unwrap()).unwrap();
    assert_eq!(written, project);
    assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 1, "no temporary file is left");
    let plan = plans(&out);
    assert!(plan["stroke_count"].as_u64().unwrap() > 0);
    assert_eq!(plan["verification"], json!("mesh_ball_swept_envelope"));
    let copy = temp.path().join("model.stl");
    std::fs::copy(root().join("examples/crown.stl"), &copy).unwrap();
    let same = cli(&["import-surface", copy.to_str().unwrap(), "--stl-unit", "mm", "--out", copy.to_str().unwrap()]);
    assert_eq!(same.unwrap_err(), "choose an output file other than the model");
    assert_eq!(std::fs::read(&copy).unwrap(), std::fs::read(root().join("examples/crown.stl")).unwrap());
}

#[test]
fn a_template_sets_the_finishing_and_is_checked() {
    let temp = Temp::new();
    let mut template = fixture("crown.surface.json");
    template["post"] = json!("fanuc");
    template["ball_diameter_mm"] = json!(4);
    template["stepover_mm"] = json!(0.5);
    let file = temp.path().join("template.json");
    std::fs::write(&file, template.to_string()).unwrap();
    let project = cli(&["import-surface", "examples/crown.stl", "--stl-unit", "mm", "--template", file.to_str().unwrap()]).unwrap();
    assert_eq!(project["post"], json!("fanuc"));
    assert_eq!(project["ball_diameter_mm"], json!(4));
    assert_near(num(&project["stock_top_mm"]), 3.6, 1e-12);

    template["post"] = json!("heidenhain");
    std::fs::write(&file, template.to_string()).unwrap();
    let refused = cli(&["import-surface", "examples/crown.stl", "--stl-unit", "mm", "--template", file.to_str().unwrap()]).unwrap_err();
    assert!(refused.starts_with("the surface template is not valid: "), "{refused}");
    assert!(refused.contains("post"), "{refused}");

    assert_eq!(
        cli(&["import-surface", "examples/slot.dxf"]).unwrap_err(),
        "expected an STL, STEP or IGES file (.stl, .step, .stp, .igs or .iges)"
    );
    let unknown = cli(&["import-surface", "examples/crown.stl", "--unit", "mm"]).unwrap_err();
    assert!(unknown.starts_with("unknown import-surface option --unit"), "{unknown}");
}

#[test]
fn step_and_iges_are_tessellated_by_open_cascade() {
    if !linked_occt() {
        eprintln!("skipped: the engine was built without Open CASCADE");
        return;
    }
    let temp = Temp::new();
    // A sloped plate from Z -9 to -1: twelve facets of its six planar faces.
    let plate = temp.path().join("plate.json");
    let summary = cli(&["import-surface", "examples/sloped-plate.step", "--out", plate.to_str().unwrap()]).unwrap();
    assert_eq!(summary["facets"], json!(12));
    assert_near(num(&summary["stock_top_mm"]), -1.0, 1e-9);
    assert_near(num(&summary["stock_bottom_mm"]), -9.0, 1e-9);
    assert!(plans(&plate)["stroke_count"].as_u64().unwrap() > 0);

    let cylinder = cli(&["import-surface", "examples/open-cylinder.igs"]).unwrap();
    assert_eq!(z_range(&cylinder), (num(&cylinder["stock_bottom_mm"]), num(&cylinder["stock_top_mm"])));
    assert_near(num(&cylinder["stock_top_mm"]), 12.0, 1e-9);

    // A finer chord tolerance gives more facets, up to the 20000 a surface project holds.
    let coarse = cli(&["import-surface", "examples/cylindrical-cap.step", "--deflection-mm", "0.05"]).unwrap();
    let fine = cli(&["import-surface", "examples/cylindrical-cap.step", "--deflection-mm", "0.002"]).unwrap();
    assert!(fine["triangles_mm"].as_array().unwrap().len() > coarse["triangles_mm"].as_array().unwrap().len());
    let refused = cli(&["import-surface", "acceptance/inputs/cad/analytic-boss.step", "--deflection-mm", "0.001"]).unwrap_err();
    assert!(refused.starts_with("the model tessellates into "), "{refused}");
    assert!(refused.ends_with(" facets at a 0.001 mm chord tolerance; a surface project holds 20000, so use a coarser chord tolerance"), "{refused}");

    assert_eq!(
        cli(&["import-surface", "examples/sloped-plate.step", "--stl-unit", "mm"]).unwrap_err(),
        "the STL unit applies to STL files only; STEP and IGES are read in mm"
    );
}

#[test]
fn the_mcp_tool_converts_inline_and_stored_models() {
    let data = Temp::new();
    let mut mcp = Mcp::start(data.path());
    let stl = std::fs::read(root().join("examples/crown.stl")).unwrap();
    let inline = mcp.ok("import_surface_project", json!({"format": "stl", "data_base64": b64(&stl), "unit": "mm"}));
    assert_eq!(inline["facets"], json!(16));
    assert_eq!(inline["project"], cli(&["import-surface", "examples/crown.stl", "--stl-unit", "mm"]).unwrap());
    assert_eq!(
        mcp.call("import_surface_project", json!({"format": "stl", "data_base64": b64(&stl)})).unwrap_err(),
        "STL carries no unit; give the STL unit mm or inch"
    );
    let stored = mcp.ok("store_asset", json!({"data_base64": b64(&stl)}));
    let both = json!({"format": "stl", "data_base64": b64(&stl), "asset_sha256": stored["sha256"], "unit": "mm"});
    assert_eq!(mcp.call("import_surface_project", both).unwrap_err(), "provide exactly one of data_base64 or asset_sha256");
    let template = json!({"version": 1, "strategy": "ball_parallel", "post": "siemens", "triangles_mm": [[[0, 0, 0], [1, 0, 0], [0, 1, 0]]],
        "ball_diameter_mm": 3, "stepover_mm": 1, "step_mm": 1, "allowance_mm": 0.1, "stock_top_mm": 0, "clearance_mm": 2,
        "feed_mm_min": 800, "entry_feed_mm_min": 200, "spindle_rpm": 9000});
    let from_asset = mcp.ok("import_surface_project", json!({"format": "stl", "asset_sha256": stored["sha256"], "unit": "inch", "template": template}));
    assert_eq!(from_asset["project"]["post"], json!("siemens"));
    assert_eq!(from_asset["project"]["triangles_mm"].as_array().unwrap().len(), 16);
    assert_near(num(&from_asset["project"]["stock_top_mm"]), 3.6 * 25.4, 1e-9);
    if linked_occt() {
        let step = std::fs::read(root().join("examples/sloped-plate.step")).unwrap();
        let plate = mcp.ok("import_surface_project", json!({"format": "step", "data_base64": b64(&step)}));
        assert_eq!(plate["facets"], json!(12));
        let iges = std::fs::read(root().join("examples/open-cylinder.igs")).unwrap();
        let cylinder = mcp.ok("import_surface_project", json!({"format": "iges", "data_base64": b64(&iges), "deflection_mm": 0.1}));
        assert_near(num(&cylinder["project"]["stock_top_mm"]), 12.0, 1e-9);
    }
}
