mod common;
use common::*;
use serde_json::json;

#[test]
fn turning_holder_and_shank_extend_from_the_tip_along_x() {
    let mut part = fixture("xyzc-dual-turn-mill.part.json");
    part.as_object_mut().unwrap().remove("dual_channels");
    part["operations"].as_array_mut().unwrap().truncate(1);
    let machine = &mut part["machine"];
    machine["collision_pairs"]
        .as_array_mut()
        .unwrap()
        .push(json!(["holder", "stop"]));
    machine["bodies"].as_array_mut().unwrap().push(json!({
        "id":"stop","frame":"fixed","min_mm":[12,-1,9],"max_mm":[14,1,11]
    }));
    let clear = ok("inspect-part", &part);
    assert_eq!(clear["simulation"]["issues"], json!([]));
    let nc = ok("post", &part)["nc"].take();
    ok("verify", &json!({"project":part,"nc":nc}));

    // At X12 the shank spans X20..30 and the holder X30..55.
    for (component, x) in [("holder", 34), ("shank", 22)] {
        let machine = &mut part["machine"];
        let stop = machine["bodies"]
            .as_array_mut()
            .unwrap()
            .last_mut()
            .unwrap();
        stop["min_mm"] = json!([x, -1, -16]);
        stop["max_mm"] = json!([x + 2, 1, -14]);
        let pair = json!([component, "stop"]);
        *machine["collision_pairs"]
            .as_array_mut()
            .unwrap()
            .last_mut()
            .unwrap() = pair.clone();
        let result = ok("inspect-part", &part);
        let trace = &result["plan"]["trace"];
        assert!(result["simulation"]["issues"]
            .as_array()
            .unwrap()
            .iter()
            .any(|hit| {
                let row = &trace[hit["sample"].as_u64().unwrap() as usize];
                hit["pair"] == pair && row["kind"] == "cut" && row["q"][0] == 12.
            }));
        assert!(fails("post", &part).contains("stop"));
        assert!(fails("verify", &json!({"project":part,"nc":nc})).contains("stop"));
    }
}

#[test]
fn front_station_reverses_fixed_obstacles_and_keeps_both_holder_steps() {
    let mut part = fixture("xyzc-dual-turn-mill.part.json");
    part.as_object_mut().unwrap().remove("dual_channels");
    part["operations"].as_array_mut().unwrap().truncate(1);
    part["tools"][0]["mount_side"] = json!("front");
    part["tools"][0]["holder_front_step"] = json!({"diameter_mm":8,"length_mm":5});
    part["tools"][0]["holder_chamfer_mm"] = json!(1);
    let machine = &mut part["machine"];
    machine["near_mm"] = json!(0.5);
    machine["collision_pairs"].as_array_mut().unwrap().push(json!(["stop","holder"]));
    machine["bodies"].as_array_mut().unwrap().push(json!({
        "id":"stop","frame":"fixed","min_mm":[-31,-7,-16],"max_mm":[-30,-6,-14]
    }));
    // The narrow nose clears the stop. The wider rear section does not.
    ok("post", &part);
    let stop = part["machine"]["bodies"].as_array_mut().unwrap().last_mut().unwrap();
    stop["min_mm"] = json!([-42,-7,-16]);
    stop["max_mm"] = json!([-41,-6,-14]);
    let sim = ok("simulate", &part);
    assert!(sim["issues"].as_array().unwrap().iter().any(|h|
        h["pair"] == json!(["stop","holder"]) && h["state"] == "collision"));
    assert!(fails("post", &part).contains("stop"));
    part["tools"][0]["mount_side"] = json!("rear");
    ok("post", &part);
}

#[test]
fn turning_chuck_sweeps_the_second_live_head_at_any_start_angle() {
    let mut part = fixture("xyzc-dual-turn-mill.part.json");
    part["machine"]["live_axial_head"] = json!({
        "reference":"tip","position_mm":[35,0,0],
        "sections":[{"shape":"round","length_mm":8,"size_mm":[4,4]}]
    });
    part["machine"]["bodies"]
        .as_array_mut()
        .unwrap()
        .push(json!({
            "id":"stop","frame":"chuck_c","min_mm":[-1,134,-2],"max_mm":[1,136,0]
        }));
    let post = ok("post", &part);
    assert_eq!(post["extension"], "dual.jsonl");
    ok("verify", &json!({"project":part,"nc":post["nc"]}));
    let mut samples = Vec::new();
    for (x, y) in [(35, 0), (0, 35)] {
        let stop = part["machine"]["bodies"]
            .as_array_mut()
            .unwrap()
            .last_mut()
            .unwrap();
        stop["min_mm"] = json!([x - 1, y - 1, -2]);
        stop["max_mm"] = json!([x + 1, y + 1, 0]);
        let result = ok("inspect-part", &part);
        let hits: Vec<_> = result["simulation"]["issues"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|h| h["channel"] == 2 && h["pair"] == json!(["live_axial_head", "stop"]))
            .map(|h| h["sample"].clone())
            .collect();
        assert!(!hits.is_empty());
        samples.push(hits);
        assert!(fails("post", &part).contains("stop"));
        assert!(fails("verify", &json!({"project":part,"nc":post["nc"]})).contains("stop"));
        assert!(fails("replay-nc", &part).contains("stop"));
    }
    assert_eq!(samples[0], samples[1]);

    // The same live operation alone uses indexed C and clears the stop at 90°.
    part.as_object_mut().unwrap().remove("dual_channels");
    part["operations"].as_array_mut().unwrap().remove(0);
    ok("post", &part);
}

#[test]
fn paired_holder_checks_follow_the_same_spin_as_the_live_head() {
    let mut part = fixture("xyzc-dual-turn-mill.part.json");
    let m = &mut part["machine"];
    m["near_mm"] = json!(0.5);
    m["collision_pairs"].as_array_mut().unwrap().push(json!(["stop","holder"]));
    m["bodies"].as_array_mut().unwrap().push(json!({
        "id":"stop","frame":"chuck_c","min_mm":[-1,13,18],"max_mm":[1,15,20]
    }));
    let sim = ok("simulate", &part);
    assert!(sim["issues"].as_array().unwrap().iter().any(|h|
        h["channel"] == 2 && h["pair"] == json!(["stop","holder"])));
    assert!(fails("post", &part).contains("stop"));
    // The annulus has a bore. A sufficiently distant stop must clear.
    let stop = part["machine"]["bodies"].as_array_mut().unwrap().last_mut().unwrap();
    stop["min_mm"] = json!([-1,25,18]);
    stop["max_mm"] = json!([1,27,20]);
    ok("post", &part);
}

#[test]
fn left_hand_turns_towards_the_face_from_the_operator_station() {
    let mut part = fixture("xz-sleeve.part.json");
    part["tools"][0]["mount_side"] = json!("front");
    part["tools"][0]["handedness"] = json!("left");
    let post = ok("post", &part);
    assert!(post["nc"].as_str().unwrap().contains("M4"));
    let replay = ok("replay-nc", &json!({"project":part,"nc":post["nc"]}));
    let moves = replay["plan"]["operations"][0]["plan"]["moves"]
        .as_array()
        .unwrap();
    let mut cut = false;
    for pair in moves.windows(2).filter(|p| p[1]["kind"] == "cut") {
        assert!(num(&pair[1]["xyz"][2]) >= num(&pair[0]["xyz"][2]));
        cut = true;
    }
    assert!(cut);
}

// A driven tool with interpolated workpiece C is one cutting channel.
// Exercise both machine models with the two dedicated housings installed.
#[test]
fn mill_turn_replay_separates_tools_but_interpolates_z_and_c() {
    for model in ["xzc-sleeve", "sleeve"] {
        let mut part = fixture(&format!("{model}.part.json"));
        part["machine"]["live_axial_head"] = json!({
            "axis":"+Z", "position_mm":[0,0,5],
            "sections":[{"shape":"round","length_mm":25,"size_mm":[28,35]}]
        });
        part["machine"]["live_radial_head"] = json!({
            "axis":"+X", "position_mm":[3,0,0],
            "sections":[{"shape":"box","length_mm":25,"size_mm":[28,35]}]
        });
        let ops = part["operations"].clone();
        for order in [&[0usize][..], &[1], &[2], &[0, 1, 2], &[2, 1], &[1, 2, 0]] {
            part["operations"] = order.iter().map(|&i| ops[i].clone()).collect();
            let post = ok("post", &part);
            let nc = post["nc"].as_str().unwrap();
            let replay = ok("replay-nc", &json!({"project":part,"nc":nc}));
            assert_eq!(replay["simulation"]["issues"], json!([]));
            let trace = replay["plan"]["trace"].as_array().unwrap();
            let passes = replay["chuck_replay"]["passes"].as_array().unwrap();
            let mut rows = trace.iter().peekable();
            for &i in order {
                let op = &ops[i];
                let mut count = 0;
                while let Some(row) = rows.next_if(|r| r["op"] == op["id"]) {
                    assert_eq!(row["tool"], op["tool"]);
                    count += 1;
                }
                assert!(count > 0);
                assert!(passes
                    .iter()
                    .any(|p| p["operation"] == op["id"] && num(&p["removed_mm3"]) > 0.));
            }
            assert!(rows.next().is_none());
            if order != [0, 1, 2] {
                continue;
            }
            let lines: Vec<_> = nc.lines().collect();
            let mut coordinated = 0;
            for pair in trace.windows(2) {
                let (a, b) = (&pair[0], &pair[1]);
                if b["op"] != "wrap"
                    || b["kind"] != "cut"
                    || a["q"][2] == b["q"][2]
                    || a["q"][4] == b["q"][4]
                {
                    continue;
                }
                let line = b["nc_line"].as_u64().unwrap() as usize;
                let last_action = lines[..line - 1]
                    .iter()
                    .rev()
                    .find(|l| l.starts_with("M105 ") || **l == "M106");
                assert!(last_action.is_some_and(|l| l.starts_with("M105 ")));
                coordinated += 1;
            }
            assert_eq!(coordinated, 3);
            // Only modify the in-memory replay input, never the emitted file.
            let conflict = nc.replacen("M105 P3000", "M105 P3000\nM3", 1);
            let error = fails("replay-nc", &json!({"project":part,"nc":conflict}));
            assert!(
                error.contains("work spindle and C positioning are mutually exclusive"),
                "{error}"
            );
        }
    }
}

#[test]
fn chuck_replay_attributes_removed_cells_to_the_nc_pass() {
    for file in ["xz-sleeve", "xzc-sleeve", "sleeve", "reclamp-thread"] {
        let part = fixture(&format!("{file}.part.json"));
        let post = ok("post", &part);
        let replay = ok("replay-nc", &json!({"project":part,"nc":post["nc"]}));
        let stock = &replay["chuck_replay"];
        let events = stock["events"].as_array().expect("chuck events");
        let ids = stock["event_passes"].as_array().unwrap();
        let passes = stock["passes"].as_array().unwrap();
        assert_eq!(events.len(), ids.len());
        let fractions = stock["event_fractions"].as_array().unwrap();
        assert_eq!(events.len(), fractions.len());
        let mut position = -1.;
        for (event, delta) in events.iter().zip(fractions) {
            let fraction = num(delta);
            assert!(fraction > 0. && fraction <= 1.);
            let next = num(&event[0]) - 1. + fraction;
            assert!(next >= position);
            position = next;
        }
        assert!(fractions.iter().any(|f| num(f) < 1.));
        assert!(events.len() > passes.len());
        let mut cells = vec![0; passes.len()];
        for (event, id) in events.iter().zip(ids) {
            let step = event[0].as_u64().unwrap() as usize;
            let row = &replay["plan"]["trace"][step];
            let report = replay["plan"]["operations"]
                .as_array()
                .unwrap()
                .iter()
                .find(|op| op["id"] == row["op"])
                .unwrap();
            let source = row["source"].as_u64().unwrap() as usize;
            let index = id.as_u64().unwrap() as usize;
            let pass = &passes[index];
            assert_eq!(pass["operation"], row["op"]);
            assert_eq!(pass["tool"], row["tool"]);
            assert_eq!(pass["path"], report["plan"]["moves"][source]["path"]);
            assert!(
                num(&pass["first_step"]) <= step as f64 && num(&pass["last_step"]) >= step as f64
            );
            for range in event[1].as_array().unwrap().chunks_exact(2) {
                cells[index] += range[1].as_u64().unwrap() - range[0].as_u64().unwrap();
            }
        }
        let volume = num(&stock["xy_pitch_mm"]).powi(2) * num(&stock["z_pitch_mm"]);
        for (pass, count) in passes.iter().zip(cells) {
            assert_eq!(pass["removed_cells"], count);
            assert_near(num(&pass["removed_mm3"]), count as f64 * volume, 1e-8);
        }
    }
}

#[test]
fn simultaneous_slides_share_time_and_remove_each_voxel_only_once() {
    for name in ["dual-turn-mill.part.json", "dual-twin-mill.part.json"] {
        for model in ["xzc", "xyzc"] {
            let mut part = if model == "xyzc" {
                fixture(&format!("xyzc-{name}"))
            } else {
                fixture(name)
            };
            part["machine"]["model"] = json!(model);
            let post = ok("post", &part);
            assert_eq!(post["extension"], "dual.jsonl");
            let replay = ok("replay-nc", &json!({"project":part,"nc":post["nc"]}));
            let schedule = &replay["plan"]["schedule"];
            assert!(num(&schedule["elapsed_motion_s"]) < num(&schedule["serial_motion_s"]));
            assert!(num(&schedule["groups"][0]["overlap_s"]) > 5.);
            assert_eq!(replay["simulation"]["issues"], json!([]));
            let trace = replay["plan"]["trace"].as_array().unwrap();
            assert!(trace.iter().any(|m| m["peer"]["kind"] == "wait"));
            assert!(trace.iter().any(|m| m["peer"]["q"] != m["q"]));
            for m in trace {
                let peer = &m["peer"];
                assert_ne!(m["front"], peer["front"]);
                assert_eq!(m["q"][4], peer["q"][4]);
                assert_eq!(m["elapsed_motion_s"], peer["elapsed_motion_s"]);
                assert_eq!(peer["rpm"], 4800.);
                assert_eq!(m["rpm"], 3000.);
            }
            let stock = &replay["chuck_replay"];
            let mut masks = vec![0; trace.len()];
            let mut removed = std::collections::HashSet::new();
            for (i, event) in stock["events"].as_array().unwrap().iter().enumerate() {
                let pass = &stock["passes"][num(&stock["event_passes"][i]) as usize];
                masks[num(&event[0]) as usize] |= num(&pass["channel"]) as usize;
                for range in event[1].as_array().unwrap().chunks_exact(2) {
                    for cell in num(&range[0]) as usize..num(&range[1]) as usize {
                        assert!(removed.insert(cell));
                    }
                }
            }
            assert!(masks.contains(&3));
            if model == "xyzc" {
                assert!(trace.iter().zip(&masks).any(|(m, &mask)| mask == 3
                    && m["kind"] == "cut"
                    && m["peer"]["kind"] == "cut"));
            }
            assert_eq!(
                removed.len(),
                stock["passes"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|p| num(&p["removed_cells"]) as usize)
                    .sum::<usize>()
            );
            let damaged = post["nc"].as_str().unwrap().replace("4800", "4700");
            assert!(fails("replay-nc", &json!({"project":part,"nc":damaged})).contains("雙通道"));
        }
    }
}

#[test]
fn dual_clearance_and_synchronization_block_invalid_programs() {
    let mut p = fixture("dual-twin-mill.part.json");
    p["machine"]["live_axial_head"] = json!({
        "axis":"+Z","reference":"tip","position_mm":[-18,0,-5],
        "sections":[{"shape":"round","length_mm":15,"size_mm":[10,10]}]
    });
    let contact = ok("simulate", &p);
    assert!(contact["issues"]
        .as_array()
        .unwrap()
        .iter()
        .any(|hit| hit["pair"] == json!(["CH1/live_axial_head", "CH2/tool"])));
    p["machine"]
        .as_object_mut()
        .unwrap()
        .remove("live_axial_head");
    p["dual_channels"][0]["clearance_mm"] = json!(300);
    let sim = ok("simulate", &p);
    assert!(sim["issues"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v["state"] == "channel_contact"));
    assert!(fails("post", &p).contains("channel_contact"));
    p["dual_channels"][0]["delay_s"] = json!(500);
    assert!(fails("plan", &p).contains("同時進給"));
    p["dual_channels"][0]["second"] = json!("missing");
    assert!(fails("plan", &p).contains("相鄰"));
    let mut p = fixture("sleeve.part.json");
    p["dual_channels"] = json!([{"first":"bolt","second":"wrap","mode":"twin_mill"}]);
    let r = ok("replay-nc", &p);
    let s = &r["plan"]["schedule"]["groups"];
    assert_eq!(s[0]["end_s"], s[1]["start_s"]);
    let trace = r["plan"]["trace"].as_array().unwrap();
    assert!(trace
        .iter()
        .any(|m| m["kind"] == "wait" && m["peer"]["kind"] == "cut"));
    assert!(trace
        .iter()
        .filter(|m| m["op"] == "OD")
        .all(|m| m.get("peer").is_none()));
    p["operations"].as_array_mut().unwrap().remove(1);
    p["dual_channels"] = json!([{"first":"OD","second":"wrap","mode":"turn_mill"}]);
    assert!(fails("plan", &p).contains("連續 C"));
}

#[test]
fn preview_grid_refines_standard_stock_but_preserves_custom_sampling() {
    for file in ["sleeve.part.json", "xyzc-dual-twin-mill.part.json"] {
        let mut part = fixture(file);
        let replay = ok("replay-nc", &json!({"project":part,"fine_preview":true}));
        let stock = &replay["chuck_replay"];
        assert!(num(&stock["xy_pitch_mm"]) < 0.29);
        assert!(num(&stock["z_pitch_mm"]) < 0.3);
        let total = stock["shape"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| num(v) as usize)
            .product::<usize>();
        assert!(total <= 1_500_000);
        let custom = ok("replay-nc", &json!({"project":part,"fine_preview":true,"preview_grid":[48,48]}));
        assert_eq!(custom["chuck_replay"]["shape"], json!([96,96,48]));
        assert_eq!(custom["plan"]["trace"], replay["plan"]["trace"]);
        part["machine"]["turn_blank"]["axial_bins"] = json!(64);
        assert_eq!(
            ok("replay-nc", &json!({"project":part,"fine_preview":true}))["chuck_replay"]["shape"],
            json!([96, 96, 64])
        );
    }
}

#[test]
fn fine_arc_preview_improves_resolution_without_changing_rest_grid() {
    let mut part = fixture("arc.part.json");
    part["inspection_stock"] = json!({"min_mm":[-15,-15,-6],"max_mm":[15,15,0]});
    let preview = ok("replay-nc", &json!({"project":part,"fine_preview":true}));
    let regular = ok("replay-nc", &part);
    let grid = &preview["milling_replay"]["initial"]["shape"];
    assert_eq!(grid, &json!([192, 192, 39]));
    assert_eq!(
        regular["milling_replay"]["initial"]["shape"],
        json!([32, 32, 7])
    );
    assert_eq!(regular["plan"]["trace"], preview["plan"]["trace"]);
    let manual = ok("replay-nc", &json!({"project":part,"fine_preview":true,"preview_pitch_mm":0.25}));
    assert_eq!(manual["milling_replay"]["initial"]["shape"], json!([120,120,24]));
    assert_eq!(manual["plan"]["trace"], regular["plan"]["trace"]);
    part["inspection_stock"]["pitch_mm"] = json!(0.5);
    let custom = ok("replay-nc", &json!({"project":part,"fine_preview":true}));
    assert_eq!(
        custom["milling_replay"]["initial"]["shape"],
        json!([60, 60, 12])
    );
}
