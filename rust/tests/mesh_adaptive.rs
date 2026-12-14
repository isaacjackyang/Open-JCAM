//! Adaptive roughing of a mesh's target heightfield (`mesh_adaptive`, SDD A105): every level is
//! an open-stock adaptive pocket, entered in the air beside the stock or by a 3° helix from the
//! level above; the stock simulation and toolpath report check it like mesh roughing.
mod common;
use common::*;
use serde_json::{json, Value};

fn plan(job: &Value) -> Value {
    ok("plan", job)
}

fn moves(result: &Value) -> Vec<(String, [f64; 3])> {
    result["moves"].as_array().unwrap().iter().map(|m| (m["kind"].as_str().unwrap().to_owned(), xyz(m))).collect()
}

/// The entry descents: from each rapid at the safe height, the entry moves that follow it.
fn descents(result: &Value) -> Vec<Vec<[f64; 3]>> {
    let list = moves(result);
    let mut out = Vec::new();
    for (k, (kind, _)) in list.iter().enumerate() {
        if kind == "rapid" {
            out.push(list[k + 1..].iter().take_while(|(kind, _)| kind == "entry").map(|(_, p)| *p).collect::<Vec<_>>());
        }
    }
    out
}

#[test]
fn a_closed_cavity_is_entered_by_helices_from_the_level_above() {
    let job = fixture("../acceptance/inputs/methods/mesh_adaptive-cavity.job.json");
    let result = plan(&job);
    assert_eq!(result["cut_direction"], json!("climb"));
    let found = descents(&result);
    // One region a level; each helix starts on the floor of the level above and keeps to 3°.
    assert_eq!(found.len(), 3);
    for (helix, (top, bottom)) in found.iter().zip([(0.0, -2.0), (-2.0, -4.0), (-4.0, -5.9)]) {
        assert!(helix.len() > 20, "a helix, not a plunge");
        assert_near(helix[0][2], top, 1e-9);
        assert_near(helix[helix.len() - 1][2], bottom, 1e-9);
        for w in helix.windows(2) {
            let run = (w[1][0] - w[0][0]).hypot(w[1][1] - w[0][1]);
            assert!(w[0][2] - w[1][2] <= run * 3f64.to_radians().tan() + 1e-9, "{w:?}");
        }
        // Inside the cavity, clear of its walls by the radius and side stock.
        let (x, y) = (helix[0][0], helix[0][1]);
        assert!(x > 8.5 + 2.2 && x < 21.5 - 2.2 && y > 5.5 + 2.2 && y < 14.5 - 2.2, "{x} {y}");
    }
    // The ring of air around the plate gets no motion: every cut stays in the cavity.
    for (kind, p) in moves(&result) {
        if kind == "cut" {
            assert!(p[0] >= 8.5 + 2.2 - 1e-6 && p[0] <= 21.5 - 2.2 + 1e-6 && p[1] >= 5.5 + 2.2 - 1e-6 && p[1] <= 14.5 - 2.2 + 1e-6, "{p:?}");
        }
    }
    let report = ok("toolpath-report", &job);
    assert_eq!(report["stock"]["gouge_mm"], json!(0.0));
}

#[test]
fn open_stock_is_entered_in_the_air_and_cleared_closer_than_raster_roughing() {
    let job = example("mesh_adaptive");
    let result = plan(&job);
    let r = 2.0;
    let mut levels = Vec::new();
    for descent in descents(&result) {
        // Straight drops: the first of each level beside the stock, a radius clear of it; the
        // later ones start passes in stock this level has already cleared (no plunge area).
        assert_eq!(descent.len(), 1, "{descent:?}");
        let [x, y, z] = descent[0];
        if levels.last() != Some(&z) {
            levels.push(z);
            let gap = (-x).max(x - 40.0).max(0.0).hypot((-y).max(y - 30.0).max(0.0));
            assert!(gap >= r - 1e-9, "entry {x} {y} is {gap} mm from the stock");
        }
    }
    assert_eq!(levels.len(), 7);
    let adaptive = &result["adaptive"];
    assert!(num(&adaptive["max_engagement_deg"]) <= 1.25 * 60.0, "{adaptive}");
    assert_eq!(adaptive["max_plunge_area_mm2"], json!(0.0));
    let rough = ok("toolpath-report", &example("mesh_rough"));
    let mine = ok("toolpath-report", &job);
    assert_eq!(mine["stock"]["gouge_mm"], json!(0.0));
    assert_eq!(mine["stock"]["vertical_plunge_mm"], json!(0.0));
    assert_eq!(mine["stock"]["to_remove_mm3"], rough["stock"]["to_remove_mm3"]);
    assert!(num(&mine["stock"]["left_mm3"]) < num(&rough["stock"]["left_mm3"]) / 10.0, "{mine} {rough}");
    // The heightfield stock simulation takes the plan like mesh roughing's.
    let stock = ok("simulate", &job);
    assert!(stock["stock_grid"].is_array(), "{}", short(&stock));
}

#[test]
fn levels_planned_on_any_number_of_threads_give_the_same_paths() {
    let job = fixture("../acceptance/inputs/methods/mesh_adaptive-cavity.job.json");
    let text = job.to_string();
    let one = cli_in(&["plan"], Some(&text), None, &[("OPEN_JCAM_THREADS", "1")]).unwrap();
    let four = cli_in(&["plan"], Some(&text), None, &[("OPEN_JCAM_THREADS", "4")]).unwrap();
    assert_eq!(one, four);
}

#[test]
fn a_part_roughs_its_cad_faces_adaptively_and_hands_the_stock_on() {
    let mut part = fixture("sloped-plate.part.json");
    part["operations"][0]["job"]["method"] = json!("mesh_adaptive");
    let planned = ok("plan", &part);
    let ops = planned["operations"].as_array().unwrap();
    let rough = &ops[0];
    assert_eq!(rough["job"]["method"], json!("mesh_adaptive"));
    assert!(rough["plan"]["adaptive"]["regions"].as_u64().unwrap() > 0, "{}", short(&rough["plan"]["adaptive"]));
    assert!(rough["target_grid"].is_array() && rough["stock_grid"].is_array());
    // The rest roughing after it starts from the stock the adaptive roughing left.
    let rest = &ops[1];
    assert_eq!(rest["job"]["parameters"]["stock_grid"], rough["stock_grid"]);
}

#[test]
fn a_stepover_up_to_the_diameter_is_refused() {
    let job = job("mesh_adaptive", None, json!({"step": 4}));
    assert_eq!(fails("plan", &job), "adaptive roughing needs a stepover below the cutter diameter");
}
