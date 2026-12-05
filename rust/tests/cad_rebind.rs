//! CAD revisions: native geometry survives renumbering, and revised selections stay blocked.
//! Needs the engine built with Open CASCADE (`--features occt`); otherwise the tests return.
mod common;
use common::*;
use serde_json::{json, Value};
use std::path::Path;

fn cad_model(name: &str) -> std::path::PathBuf {
    root().join("acceptance/inputs/cad").join(name)
}

fn import(path: &Path, deflection: f64, data: &Path) -> Value {
    let command = if path.extension().is_some_and(|e| e == "igs") { "import-iges" } else { "import-step" };
    cli_in(&[command, path.to_str().unwrap(), "--deflection-mm", &deflection.to_string()], None, Some(data), &[])
        .unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

fn in_data(command: &str, input: &Value, data: &Path) -> Result<Value, String> {
    cli_in(&[command], Some(&input.to_string()), Some(data), &[])
}

fn points(face: &Value) -> impl Iterator<Item = &Value> {
    face["triangles_mm"].as_array().unwrap().iter().flat_map(|t| t.as_array().unwrap().iter())
}

fn top_face(cad: &Value) -> Value {
    cad["faces"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| points(f).all(|p| num(&p[2]) == 0.0) && points(f).map(|p| num(&p[0])).fold(f64::INFINITY, f64::min) == 0.0)
        .unwrap()
        .clone()
}

fn without_exchange(cad: &Value) -> Value {
    let mut c = cad.clone();
    c.as_object_mut().unwrap().remove("exchange_base64");
    c
}

#[test]
fn native_geometry_remaps_by_coverage_and_rejects_changed_or_duplicate_shapes() {
    if !linked_occt() {
        return;
    }
    let tmp = Temp::new();
    let data = tmp.path();
    let old = import(&cad_model("base.step"), 0.05, data);
    let new = import(&cad_model("renumbered.step"), 0.1, data);
    let old_top = top_face(&old);
    let id = old_top["id"].as_str().unwrap();
    let request = json!({"previous": old, "current": new, "faces": [id], "edges": old_top["edges"]});
    let result = in_data("compare-cad", &request, data).unwrap();
    let mapped = &result["faces"][id];
    assert_eq!(mapped, &json!({"status": "matched", "id": top_face(&new)["id"]}));
    assert_ne!(mapped["id"], old_top["id"]);
    let mapped_edges: std::collections::BTreeSet<String> =
        result["edges"].as_object().unwrap().values().map(|r| r["id"].as_str().unwrap().to_owned()).collect();
    let new_edges: std::collections::BTreeSet<String> =
        top_face(&new)["edges"].as_array().unwrap().iter().map(|e| e.as_str().unwrap().to_owned()).collect();
    assert_eq!(mapped_edges, new_edges);

    // Stored exchange files give the same answer as inline ones.
    let mut compact = json!({"previous": without_exchange(&old), "current": without_exchange(&new),
                             "faces": request["faces"], "edges": request["edges"]});
    for (key, name) in [("previous", "base.step"), ("current", "renumbered.step")] {
        let stored = cli_in(&["asset-put", cad_model(name).to_str().unwrap()], None, Some(data), &[]).unwrap();
        compact[key]["exchange_asset_sha256"] = stored["sha256"].clone();
    }
    assert_eq!(in_data("compare-cad", &compact, data).unwrap(), result);

    for (file, status) in [("bored.step", "changed"), ("duplicate.step", "ambiguous")] {
        let mut d = request.clone();
        d["current"] = import(&cad_model(file), 0.05, data);
        assert_eq!(in_data("compare-cad", &d, data).unwrap()["faces"][id], json!({"status": status}), "{file}");
    }
    let mut placed = request.clone();
    placed["current"]["exchange_placement"] = json!({"rotation": [[1, 0, 0], [0, 1, 0], [0, 0, 1]], "offset_mm": [0, 0, 1]});
    assert_eq!(in_data("compare-cad", &placed, data).unwrap()["faces"][id], json!({"status": "changed"}));
    let mut forged = compact.clone();
    forged["current"]["sha256"] = old["sha256"].clone();
    assert!(in_data("compare-cad", &forged, data).unwrap_err().contains("disagrees"));
}

fn bound_part(cad: &Value) -> Value {
    let mut p = fixture("indexed-side.part.json");
    p["name"] = json!("CAD 換版驗收");
    p["machine"]["bodies"] = json!([]);
    p["machine"]["collision_pairs"] = json!([]);
    p["cad"] = cad.clone();
    let f = top_face(cad);
    let (sha, defl) = (cad["sha256"].clone(), cad["deflection_mm"].clone());
    let mut surface = example("mesh_radial");
    surface["parameters"]["dia"] = json!(4);
    surface["parameters"]["pattern_center"] = json!([6, 4]);
    p["operations"] = json!([
        {"id": "Finish", "setup": "top", "tool": "T3", "job": surface, "faces": [f["id"]],
         "source_sha256": sha, "source_deflection_mm": defl,
         "machining_region": {"source": "faces", "side": "inside", "tool_reference": "center", "ids": [f["id"]],
                              "source_sha256": sha, "source_deflection_mm": defl}},
        {"id": "Profile", "setup": "top", "tool": "T1", "job": example("poly_profile"), "boundary_edges": f["edges"],
         "source_sha256": sha, "source_deflection_mm": defl},
    ]);
    p
}

#[test]
fn pending_geometry_and_region_block_planning_even_at_same_hash() {
    if !linked_occt() {
        return;
    }
    let tmp = Temp::new();
    let p = bound_part(&import(&cad_model("base.step"), 0.05, tmp.path()));
    assert!(!in_data("post", &p, tmp.path()).unwrap()["nc"].as_str().unwrap().is_empty());
    for (key, message) in [(None, "CAD reference belongs to another revision"), (Some("machining_region"), "select the machining region again")] {
        let mut changed = p.clone();
        let target = match key {
            None => &mut changed["operations"][0],
            Some(k) => &mut changed["operations"][0][k],
        };
        target["geometry_rebind_required"] = json!(true);
        let e = in_data("plan", &changed, tmp.path()).unwrap_err();
        assert!(e.contains(message), "{e}");
    }
}

fn revision(name: &str) -> Value {
    let data = std::fs::read(root().join("examples").join(name)).unwrap();
    json!({"kind": if name.ends_with(".igs") { "iges_topology" } else { "step_topology" },
           "sha256": sha256_hex(&data), "exchange_base64": b64(&data)})
}

#[test]
fn identical_revisions_match_in_place_and_moved_ones_change() {
    if !linked_occt() {
        return;
    }
    for (name, faces, edges) in [("drill-plate.step", 10, 18), ("cylindrical-cap.step", 5, 9), ("open-cylinder.igs", 1, 4)] {
        let same = revision(name);
        let ids = json!({"faces": (1..faces + 2).map(|i| format!("Face{i}")).collect::<Vec<_>>(),
                         "edges": (1..edges + 2).map(|i| format!("Edge{i}")).collect::<Vec<_>>()});
        let mut request = json!({"previous": same, "current": same});
        request["faces"] = ids["faces"].clone();
        request["edges"] = ids["edges"].clone();
        let result = ok("compare-cad", &request);
        for (key, count) in [("faces", faces), ("edges", edges)] {
            let names = ids[key].as_array().unwrap();
            for n in &names[..count] {
                let r = &result[key][n.as_str().unwrap()];
                assert_eq!((&r["status"], &r["id"]), (&json!("matched"), n), "{name}");
            }
            assert_eq!(result[key][names[count].as_str().unwrap()], json!({"status": "changed"}), "{name}");
        }
        let mut moved = same.clone();
        moved["exchange_placement"] = json!({"rotation": [[1, 0, 0], [0, 1, 0], [0, 0, 1]], "offset_mm": [0, 0, 1]});
        let mut r = request.clone();
        r["current"] = moved.clone();
        let result = ok("compare-cad", &r);
        for key in ["faces", "edges"] {
            assert!(result[key].as_object().unwrap().values().all(|v| v["status"] == "changed"), "{name}");
        }
        let result = ok("compare-cad", &json!({"previous": moved, "current": moved, "faces": ["Face1"]}));
        assert_eq!(result["faces"]["Face1"], json!({"status": "matched", "id": "Face1"}));
    }
}

#[test]
fn invalid_rebind_requests_are_refused() {
    if !linked_occt() {
        return;
    }
    let same = revision("drill-plate.step");
    let mut flipped = same.clone();
    flipped["exchange_placement"] = json!({"rotation": [[1, 0, 0], [0, 1, 0], [0, 0, -1]], "offset_mm": [0, 0, 0]});
    let mut forged = same.clone();
    forged["sha256"] = json!("0".repeat(64));
    for (request, message) in [
        (json!({"previous": same, "current": same, "faces": ["Face0"]}), "invalid CAD entity IDs"),
        (json!({"previous": same, "current": flipped}), "preserve orientation"),
        (json!({"previous": same, "current": forged}), "hash mismatch"),
    ] {
        let e = fails("compare-cad", &request);
        assert!(e.contains(message), "{e}");
    }
}

#[test]
fn native_face_from_a_stored_or_inline_exchange_file() {
    if !linked_occt() {
        return;
    }
    let same = revision("cylindrical-cap.step");
    let tmp = Temp::new();
    let data = b64_decode(same["exchange_base64"].as_str().unwrap());
    let path = tmp.path().join("cylindrical-cap.step");
    std::fs::write(&path, &data).unwrap();
    let stored = cli_in(&["asset-put", path.to_str().unwrap()], None, Some(tmp.path()), &[]).unwrap();
    let face = json!({"asset_sha256": stored["sha256"], "source_name": "cylindrical-cap.step",
                      "face": "Face1", "dia": 2, "step": 1, "chord": 0.02, "safe": 2});
    let prepared = in_data("prepare-native-face", &face, tmp.path()).unwrap();
    assert_eq!(prepared["source"]["surface_type"], "Part::GeomCylinder");
    assert!(prepared["job"]["parameters"]["native_contact_rows"].as_array().unwrap().len() > 1);
}
