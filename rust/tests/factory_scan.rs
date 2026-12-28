//! Independently specified drawing dimensions for the three factory trial pieces.
use axiscam::factory_scan::scan;
use serde_json::json;

#[test]
fn rejects_previews_assemblies_and_empty_topology() {
    for bad in [
        json!({}),
        json!({"kind":"step_topology","components":[{},{}]}),
        json!({"kind":"step_topology","components":[{}],"mesh":{"exact_faces":false}}),
        json!({"kind":"step_topology","components":[{}],"bounds_mm":[[0,0,0],[1,1,1]],"faces":[],"edges":[]}),
    ] {
        assert!(scan(&bad).is_err());
    }
}

#[cfg(feature = "occt")]
mod common;

#[cfg(feature = "occt")]
mod native {
    use super::*;
    use common::{cli_in, Temp};
    use serde_json::Value;
    fn cad(name: &str) -> Value {
        let dir = Temp::new();
        cli_in(&["import-step", name], None, Some(dir.path()), &[]).unwrap()
    }
    fn holes(scan: &Value, side: usize) -> &[Value] {
        scan["setups"][side]["holes"].as_array().unwrap()
    }
    fn checked(model: &Value) -> Value {
        let result = scan(model).unwrap();
        assert_eq!(result["warnings"], json!([]), "{result}");
        assert_eq!(result["unresolved"], json!([]));
        result
    }
    #[test]
    fn f01_offset_single_face() {
        let r = checked(&cad("examples/drill-plate.step"));
        assert_eq!(r["setups"][0]["model_origin_mm"], json!([10.0, 20.0, 0.0]));
        assert!(holes(&r, 1).is_empty());
        let mut centres = Vec::new();
        for h in holes(&r, 0) {
            assert_eq!(h["dia"], 4.0);
            assert_eq!(h["bottom"], -3.0);
            assert_eq!(h["through"], false);
            assert_eq!(h["y"], 8.0);
            centres.push(h["x"].as_f64().unwrap());
        }
        centres.sort_by(f64::total_cmp);
        assert_eq!(centres, [6.0, 18.0]);
    }
    #[test]
    fn f02_two_blind_holes_never_join_even_if_a_floor_is_missing() {
        let mut model = cad("docs/demos/factory/opposed-blind-holes.step");
        let r = checked(&model);
        for s in 0..2 {
            assert_eq!(holes(&r, s).len(), 1);
            let h = &holes(&r, s)[0];
            assert_eq!(h["through"], false);
            assert_eq!(h["dia"], 4.0);
            assert_eq!(h["bottom"], -3.0);
            assert_eq!(h["web"], 4.0);
            assert!(h["reverse"].is_null());
            assert_eq!(h["x"], 12.0);
            assert_eq!(h["y"], [10.0, 15.0][s]);
        }
        assert_ne!(holes(&r, 0)[0]["id"], holes(&r, 1)[0]["id"]);
        let floor = model["faces"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|f| f["edges"].as_array().unwrap().len() == 1)
            .unwrap();
        floor["triangles_mm"] = json!([]);
        let bad = scan(&model).unwrap();
        assert!(holes(&bad, 0).is_empty() && holes(&bad, 1).is_empty());
        assert!(!bad["unresolved"].as_array().unwrap().is_empty());
        assert_eq!(bad["shared"], 0);
    }
    #[test]
    fn f03_f04_f06_reverse_reference_and_identity() {
        let mut model = cad("docs/demos/factory/two-side.step");
        let r = checked(&model);
        assert_eq!(r["shared"], 6);
        assert_eq!(holes(&r, 0).len(), 6);
        assert_eq!(holes(&r, 1).len(), 2);
        assert_eq!(holes(&r, 0).iter().filter(|h| h["dia"] == 8.0).count(), 4);
        assert_eq!(holes(&r, 0).iter().filter(|h| h["dia"] == 6.0).count(), 2);
        let mut ids = std::collections::BTreeSet::new();
        for h in holes(&r, 0) {
            let rev = &h["reverse"];
            assert!(ids.insert(h["id"].as_str().unwrap()));
            assert!(h["thread"].is_null());
            assert_eq!(h["through"], true);
            assert_eq!(h["bottom"], -12.0);
            assert_eq!(h["id"], rev["id"]);
            assert_ne!(h["opening"], rev["opening"]);
            assert_eq!(h["x"], rev["x"]);
            assert_eq!(h["y"].as_f64().unwrap() + rev["y"].as_f64().unwrap(), 64.0);
        }
        for h in holes(&r, 1) {
            assert!(ids.insert(h["id"].as_str().unwrap()));
            assert_eq!(h["dia"], 10.0);
            assert_eq!(h["bottom"], -5.0);
            assert_eq!(h["y"], 45.0);
            assert_eq!(
                r["setups"][1]["model_origin_mm"][1].as_f64().unwrap() - h["y"].as_f64().unwrap(),
                19.0
            );
        }
        for f in model["faces"].as_array_mut().unwrap() {
            f["id"] = json!(format!("new-{}", f["id"]));
            for id in f["edges"].as_array_mut().unwrap() {
                *id = json!(format!("new-{id}"));
            }
        }
        for edge in model["edges"].as_array_mut().unwrap() {
            edge["id"] = json!(format!("new-{}", edge["id"]));
        }
        model["edges"].as_array_mut().unwrap().reverse();
        let reloaded = checked(&model);
        for h in holes(&reloaded, 0).iter().chain(holes(&reloaded, 1)) {
            assert!(ids.remove(h["id"].as_str().unwrap()));
        }
        assert!(ids.is_empty());
    }
    #[test]
    fn reversed_counterbore_and_side_hole() {
        let dir = Temp::new();
        let edit = |r: Value| {
            cli_in(&["manufacturing-model"], Some(&r.to_string()), Some(dir.path()), &[]).unwrap()["cad"].clone()
        };
        let plate = edit(json!({"op":"box","mode":"new","size_mm":[50,25,10]}));
        let through =
            edit(json!({"op":"cylinder","mode":"subtract","cad":plate,"origin_mm":[10,10,-1],"size_mm":[2,0,12]}));
        let shoulder =
            edit(json!({"op":"cylinder","mode":"subtract","cad":through,"origin_mm":[10,10,-1],"size_mm":[4,0,4]}));
        let r = checked(&shoulder);
        assert!(holes(&r, 0).is_empty());
        let h = &holes(&r, 1)[0];
        assert_eq!(h["kind"], "counterbore");
        assert_eq!(h["dia"], 4.0);
        assert_eq!(h["bore"], 8.0);
        assert_eq!(h["step"], -3.0);
        assert_eq!(h["through"], true);
        assert!(h["reverse"].is_null());
        let side = edit(json!({"op":"cylinder","mode":"subtract","cad":plate,
            "origin_mm":[20,-1,5],"axes":[[1,0,0],[0,0,-1],[0,1,0]],"size_mm":[2,0,27]}));
        let r = scan(&side).unwrap();
        assert!(holes(&r, 0).is_empty() && holes(&r, 1).is_empty());
        assert!(!r["warnings"].as_array().unwrap().is_empty());
    }
}
