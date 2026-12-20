//! Arbitrary G-code replay (A103, SDD §12): a program from an outside CAM system or edited by
//! hand executes on the part's virtual machine. On the programs the part posts itself, the
//! interpreter lands on the same machine positions and motion time as the posted-program
//! readback, for three, four and five axes and every controller TCP profile; on a hand-edited
//! program it follows modal state, arcs, drilling cycles and offsets, re-runs the stock, and
//! names the line of every problem it finds or cannot interpret.
mod common;
use common::*;
use serde_json::{json, Value};
use std::collections::BTreeMap;

fn replay(part: &Value, nc: &str) -> Value {
    ok("replay-gcode", &json!({"project": part, "nc": nc}))
}

fn refused(part: &Value, nc: &str) -> String {
    fails("replay-gcode", &json!({"project": part, "nc": nc}))
}

fn post(part: &Value) -> String {
    ok("post", part)["nc"].as_str().unwrap().to_owned()
}

/// The machine position each NC line ends at.
fn ends(result: &Value) -> BTreeMap<u64, Vec<f64>> {
    let mut ends = BTreeMap::new();
    for row in result["plan"]["trace"].as_array().unwrap() {
        if let Some(line) = row["nc_line"].as_u64().filter(|&l| l > 0) {
            ends.insert(line, row["q"].as_array().unwrap().iter().map(num).collect());
        }
    }
    ends
}

/// The interpreter and the posted-program readback agree on every block of the part's program.
fn agrees_with_readback(part: &Value) -> Value {
    let nc = post(part);
    let interpreted = replay(part, &nc);
    let readback = ok("replay-nc", &json!({"project": part, "nc": nc}));
    let (a, b) = (ends(&interpreted), ends(&readback));
    assert_eq!(a.keys().collect::<Vec<_>>(), b.keys().collect::<Vec<_>>());
    for (line, q) in &a {
        for k in 0..5 {
            assert!((q[k] - b[line][k]).abs() < 1e-6, "line {line}: {q:?} / {:?}", b[line]);
        }
    }
    assert_near(num(&interpreted["elapsed_motion_s"]), num(&readback["elapsed_motion_s"]), 1e-6);
    assert!(interpreted["gcode"]["warnings"].as_array().unwrap().is_empty(), "{}", interpreted["gcode"]["warnings"]);
    interpreted
}

fn trim5(tcp: &str, post: &str) -> Value {
    let input: Value = serde_json::from_str(
        &std::fs::read_to_string(root().join("acceptance/inputs/recorded/9516e3f7a9032fa4.json")).unwrap(),
    )
    .unwrap();
    let mut part = input["project"].clone();
    part["machine"]["tcp"] = json!(tcp);
    for op in part["operations"].as_array_mut().unwrap() {
        op["job"]["post"] = json!(post);
    }
    part
}

#[test]
fn posted_programs_replay_to_the_readback_positions() {
    // Three axes with arcs, a fourth axis, an indexed five-axis side and four tools on a CAD part.
    for name in ["arc.part.json", "fourth-axis.part.json", "indexed-side.part.json", "sloped-plate.part.json"] {
        agrees_with_readback(&fixture(name));
    }
    let plate = agrees_with_readback(&fixture("sloped-plate.part.json"));
    let ops: Vec<&str> = plate["gcode"]["operations"].as_array().unwrap().iter().map(|o| o["tool"].as_str().unwrap()).collect();
    assert_eq!(ops, ["T1", "T2", "T3", "T4"]);
    // The design is compared on a Z-map: the drilled holes, absent from the CAD, read as gouges there.
    let stock = &plate["simulation"]["mesh_stock"];
    assert_eq!(stock["method"], "z_map");
    let worst = stock["gouge_worst_mm"].as_array().unwrap();
    assert!((num(&worst[0]) - 8.).abs() < 0.1 && (num(&worst[1]) - 6.).abs() < 0.1, "{worst:?}");
    assert!(plate["milling_replay"]["events"].as_array().unwrap().len() > 10);
}

#[test]
fn controller_tcp_programs_replay_through_the_tcp_transform() {
    for (tcp, post) in [
        ("linuxcnc_xyzac_trt", "linuxcnc"),
        ("mitsubishi_m800v_type1", "mitsubishi"),
        ("siemens_840d_traori", "siemens"),
        ("cam_axes", "linuxcnc"),
    ] {
        let part = trim5(tcp, post);
        let result = agrees_with_readback(&part);
        let nc = post_text(&part);
        if tcp != "cam_axes" {
            assert!(nc.contains("M428") || nc.contains("G43.4") || nc.contains("TRAORI"), "{tcp}");
        }
        assert!(result["gcode"]["operations"].as_array().unwrap().iter().all(|o| o["coordinates"] == "XYZAC"));
    }
    // A machine without controller TCP refuses a program that enables it.
    let e = refused(&trim5("cam_axes", "siemens"), &post_text(&trim5("siemens_840d_traori", "siemens")));
    assert!(e.contains("TRAORI enables controller TCP, but the machine profile has none"), "{e}");
}

fn post_text(part: &Value) -> String {
    post(part)
}

fn blank_part() -> Value {
    let mut part = fixture("arc.part.json");
    part["inspection_stock"] = json!({"min_mm": [-20, -20, -10], "max_mm": [20, 20, 0], "pitch_mm": 1.0});
    let mut second = part["setups"][0].clone();
    second["id"] = json!("second");
    second["wcs"] = json!(55);
    second["origin_mm"] = json!([50, 0, 0]);
    part["setups"].as_array_mut().unwrap().push(second);
    part
}

const HAND: &str = "%
O1234 (HAND EDITED)
N10 G21 G90 G17 G40 G49 G80
N20 T1 M6
N30 G54 G43 H1 S2000 M3
N40 G0 X-15. Y0. Z5.
N50 G1 Z-1. F200.
N60 G2 X15. Y0. R15. F400.
N70 G3 X-15. Y0. I-15. J0.
N80 G0 Z5.
N90 G91 G1 X5. F300.
N100 G90 G0 Z20.
N110 T4 M6
N120 G43 H4
N130 G99 G81 X5. Y5. Z-4. R2. F100.
N140 X-5.
N150 G98 G83 X-5. Y-5. Z-6. R2. Q2. F80.
N160 G80
N170 M5
N180 G1 X0 Y0 Z-2. F100.
N190 G0 Z20.
N200 G18 G2 X10. Z20. I5. K0. F500.
N210 G17 G0 X0 Y0 Z-3.
N220 G28 G91 Z0.
N230 G90 G55 G0 X0 Y0
N240 G53 G0 Z30.
N250 M30
%
";

#[test]
fn a_hand_edited_program_follows_its_modal_state() {
    let part = blank_part();
    let result = replay(&part, HAND);
    let at = ends(&result);
    let q = |line: u64| at[&line].clone();
    assert_eq!(q(8), [15., 0., -1., 0., 0.]); // R arc
    assert_eq!(q(9), [-15., 0., -1., 0., 0.]); // IJ arc back
    assert_eq!(q(11), [-10., 0., 5., 0., 0.]); // G91 X5
    assert_eq!(q(15), [5., 5., 2., 0., 0.]); // G99: back to R
    assert_eq!(q(16), [-5., 5., 2., 0., 0.]);
    assert_eq!(q(17), [-5., -5., 20., 0., 0.]); // G98: back to the level the cycles started from
    assert_eq!(q(22), [10., 0., 20., 0., 0.]); // a half circle in the ZX plane
    assert_eq!(q(24), [0., 0., 40., 0., 0.]); // G91 G28 Z0: Z to the machine's park
    assert_eq!(q(25), [50., 0., 40., 0., 0.]); // G55 is the second setup
    assert_eq!(q(26), [50., 0., 30., 0., 0.]); // G53: machine coordinates
    // G2 in G18 turns clockwise seen from +Y, so the half circle dips to Z15; it is sampled
    // within the arc tolerance.
    let arc: Vec<&Value> = result["plan"]["trace"].as_array().unwrap().iter().filter(|r| r["nc_line"] == 22).collect();
    assert!(arc.len() > 20 && arc.iter().all(|r| num(&r["arc_tolerance_mm"]) <= 0.005));
    let lowest = arc.iter().map(|r| num(&r["q"][2])).fold(f64::INFINITY, f64::min);
    assert!((lowest - 15.).abs() < 0.01, "{lowest}");
    // Every G83 peck goes back to R and the drill feeds two millimetres each time.
    let pecks: Vec<f64> = result["plan"]["trace"].as_array().unwrap().iter()
        .filter(|r| r["nc_line"] == 17 && r["kind"] != "rapid").map(|r| num(&r["q"][2])).collect();
    assert_eq!(pecks, [0., -2., -4., -6.]);
    let gcode = &result["gcode"];
    let ops: Vec<(&str, &str)> = gcode["operations"].as_array().unwrap().iter()
        .map(|o| (o["tool"].as_str().unwrap(), o["setup"].as_str().unwrap())).collect();
    assert_eq!(ops, [("T1", "top"), ("T4", "top"), ("T4", "second")]);
    // The stock re-runs; cutting after M5 and the rapid into the stock are named by line.
    let findings: Vec<(String, u64)> = gcode["findings"].as_array().unwrap().iter()
        .map(|f| (f["kind"].as_str().unwrap().to_owned(), f["line"].as_u64().unwrap())).collect();
    assert!(findings.contains(&("spindle_stopped".into(), 20)), "{findings:?}");
    assert!(findings.contains(&("rapid_into_stock".into(), 23)), "{findings:?}");
    assert!(!result["milling_replay"]["events"].as_array().unwrap().is_empty());
    assert!(result["simulation"]["issues"].as_array().unwrap().is_empty());
}

#[test]
fn units_offsets_and_siemens_forms_are_read() {
    let part = blank_part();
    // Inch words, an incremental Siemens word, a CR radius and a dwell.
    let nc = "G20 G90 G54\nT1 M6\nS1000 M3\nG0 X0.5 Y0 Z0.2\nG1 Z=IC(-0.1) F10\nG2 X-0.5 Y0 CR=0.5\nG4 P0.5\nG0 Z1\nM30\n";
    let result = replay(&part, nc);
    let at = ends(&result);
    assert_eq!(at[&4], [12.7, 0., 5.08, 0., 0.]);
    assert!((at[&5][2] - 2.54).abs() < 1e-9);
    assert!((at[&6][0] + 12.7).abs() < 1e-9);
    assert_eq!(result["gcode"]["dwell_s"], 0.5);
    // A feed in inches per minute.
    let row = result["plan"]["trace"].as_array().unwrap().iter().find(|r| r["nc_line"] == 5).unwrap();
    assert_near(num(&row["feed_mm_min"]), 254., 1e-9);
    // Without M6 the T word changes the tool; G92 shifts the program origin.
    let shifted = replay(&part, "T3\nG0 X0 Y0 Z10\nG92 X100\nG0 X101\nM2\n");
    let rows = shifted["plan"]["trace"].as_array().unwrap();
    assert_eq!(rows[0]["tool"], "T3");
    assert_eq!(ends(&shifted)[&4][0], 1.);
}

#[test]
fn problems_are_named_by_line() {
    let part = blank_part();
    let cases = [
        ("T1 M6\nG1 X1 Y1 Z1\n", "line 2: feed move without a feed rate (F); the controller stops with an alarm"),
        ("T7 M6\n", "line 1: T7 is not in the part's tool table (slots 1, 2, 3, 4); add the tool with that slot"),
        ("T1 M6\nG0 X0 Y0\nG1 X10 F100 A30\n", "line 3: the program moves the A axis, but the machine (model xyz) has none"),
        ("T1 M6\nG68 X0 Y0 R30\n", "line 2: G68 changes the path in a way this replay does not interpret; post the program without it"),
        ("T1 M6\nG0 X0 Y0 Z1\nG2 X10 Y0 I3 J0 F100\n", "line 3: the arc end point is not on the circle (start radius 3.0000 mm, end radius 7.0000 mm)"),
        ("G0 X#1\n", "line 1: undefined macro variable #1"),
        ("T1 M6\nM98 P100\n", "line 2: M98 cannot find O100 in this file"),
        ("T1 M6\nG59 G0 X0\n", "line 2: G59 is not the work offset of any setup (G54, G55)"),
        ("T1 M6\nCYCLE800(1,\"TABLE\",0,57,0,0,0,0,0,0,0,0,0,1)\n", "line 2: indexing requires an absolute XYZAC setup with TCP, cycles and previous frames cancelled"),
        ("G0 X0 Y0 Z5\n", "line 1: the program moves before it selects a tool and the part has several tools; select one with T or pass the tool option"),
        ("T1 M6\nG43.4 H1\n", "line 2: G43.4 enables TCP on a machine without rotary axes"),
        ("T1 M6\nG0 X0 Y0 Z5\nG83 X0 Y0 Z-5 R1 F50\n", "line 3: G83 needs a positive peck depth Q"),
        ("BEGIN PGM 1 MM\n", "line 1: Heidenhain plain-language programs are not G-code"),
    ];
    for (nc, expected) in cases {
        assert_eq!(refused(&part, nc), expected, "{nc}");
    }
    // What the replay passes over is reported, once per kind, with its first line.
    let result = replay(&part, "T1 M6\nG40\nM8\nM77\nG0 X0 Y0 Z5\n/G0 Z-50\nG1 X1 F100\n");
    let warnings: Vec<(u64, &str)> = result["gcode"]["warnings"].as_array().unwrap().iter()
        .map(|w| (w["line"].as_u64().unwrap(), w["message"].as_str().unwrap())).collect();
    assert!(refused(&part, "T1 M6\nG41 D1\nG1 X5 F200").contains("explicit G40"));
    assert!(warnings.contains(&(4, "M77 is not interpreted")), "{warnings:?}");
    assert!(warnings.contains(&(6, "block-delete lines (/) are skipped, as with the block-delete switch on")), "{warnings:?}");
    assert!(warnings.contains(&(7, "the program has no end (M2 or M30)")), "{warnings:?}");
    // Mill-turn programs are outside this reader.
    let e = refused(&fixture("sleeve.part.json"), "G0 X0\n");
    assert_eq!(e, "G-code replay requires an XYZ, XYZA or XYZAC milling machine");
}

#[test]
fn inverse_time_and_normal_feed_use_the_same_linear_limit() {
    let mut part = blank_part();
    part["machine"]["max_cutting_feed_mm_min"] = json!(1000);
    let data = Temp::new();
    let mut mcp = Mcp::start(data.path());
    for (motion, exceeded) in [
        ("G93 G1 X10. F500.", true), ("G94 G1 X10. F5000.", true),
        ("G93 G1 X10. F100.", false), ("G93 G1 X1. F500.", false),
    ] {
        let nc = format!("T1 M6\nS1200 M3\nG0 G43 H1 X0. Y0. Z5.\n{motion}\nM30\n");
        let result = replay(&part, &nc);
        let findings = &result["gcode"]["findings"];
        assert_eq!(findings.as_array().unwrap().len(), usize::from(exceeded), "{motion}: {findings}");
        if exceeded {
            assert_eq!(findings[0]["kind"], "feed_over_limit");
            assert_eq!(findings[0]["line"], 4);
            assert_eq!(num(&findings[0]["feed_mm_min"]), 5000.);
            assert_eq!(num(&findings[0]["limit_mm_min"]), 1000.);
        }
        let reply = mcp.ok("replay_gcode", json!({"project": part, "nc": nc}));
        assert_eq!(&reply["gcode"]["findings"], findings);
    }
}

#[test]
fn machine_limits_and_collisions_are_listed_not_fatal() {
    let mut part = blank_part();
    part["machine"]["max_cutting_feed_mm_min"] = json!(1000);
    part["machine"]["max_spindle_rpm"] = json!(8000);
    let limits = part["machine"]["limits"].clone();
    let x_max = num(&limits[0][1]);
    let nc = format!("T1 M6\nS12000 M3\nG0 X0 Y0 Z5\nG1 X10 F5000\nG0 X{}\nM30\n", x_max + 50.);
    let result = replay(&part, &nc);
    let kinds: Vec<(String, u64)> = result["gcode"]["findings"].as_array().unwrap().iter()
        .map(|f| (f["kind"].as_str().unwrap().to_owned(), f["line"].as_u64().unwrap())).collect();
    assert!(kinds.contains(&("spindle_over_limit".into(), 2)), "{kinds:?}");
    assert!(kinds.contains(&("feed_over_limit".into(), 4)), "{kinds:?}");
    let issues = result["simulation"]["issues"].as_array().unwrap();
    let over = issues.iter().find(|i| i["state"] == "overtravel").expect("overtravel listed");
    assert_eq!(over["axis"], "X");
    let row = &result["plan"]["trace"][over["sample"].as_u64().unwrap() as usize];
    assert_eq!(row["nc_line"], 5);
}

#[test]
fn the_mcp_tool_returns_the_checks_without_the_motion_unless_asked() {
    let data = Temp::new();
    let mut s = Mcp::start(data.path());
    let part = blank_part();
    let cli = replay(&part, HAND);
    let summary = s.ok("replay_gcode", json!({"project": part, "nc": HAND}));
    assert!(summary.get("plan").is_none());
    assert_eq!(summary["gcode"], cli["gcode"]);
    assert_eq!(summary["simulation"], cli["simulation"]);
    let stock = &summary["milling_replay"];
    assert_eq!(stock["events"], cli["milling_replay"]["events"].as_array().unwrap().len());
    assert!(stock["removed_cells"].as_u64().unwrap() > 0);
    // The program as a stored asset, with the full motion.
    let sha = s.ok("store_asset", json!({"data_base64": b64(HAND.as_bytes())}))["sha256"].clone();
    let full = s.ok("replay_gcode", json!({"project": part, "nc_asset_sha256": sha, "include_trace": true}));
    assert_eq!(full["plan"]["trace"], cli["plan"]["trace"]);
    let e = s.call("replay_gcode", json!({"project": part, "nc": "T9 M6\n"})).unwrap_err();
    assert!(e.contains("line 1: T9 is not in the part's tool table"), "{e}");
}

#[test]
fn macro_arithmetic_and_subprograms_preserve_source_lines() {
    let part = blank_part();
    let r = replay(
        &part,
        "O1\n#1=2\nT1 M6\nG0 X0 Y0 Z4\nM98 P12 L3\nM30\nO12\n#1=[#1+2]\nG1 X[#1*2-1] Y[SIN[30]*2] F100\nM99",
    );
    assert_eq!(ends(&r)[&9][..3], [15., 1., 4.]);
    assert_eq!(
        r["plan"]["trace"].as_array().unwrap().iter().filter(|v| v["nc_line"] == 9).count(),
        3
    );
    let r = replay(
        &part,
        "T1 M6\nG0 X0 Y0 Z4\n#1=0\nWHILE [#1 LT 3] DO1\n#1=#1+1\nG1 X-#1 Y[#1*2] F100\nEND1\nM30",
    );
    assert_eq!(ends(&r)[&6][..3], [-3., 6., 4.]);
    assert!(refused(&part, "WHILE [1 EQ 1] DO1\nEND1").contains("10000 iterations"));
    assert!(refused(&part, "WHILE [1 EQ 0] DO1\nEND2").contains("matched WHILE"));
    for (nc, why) in [
        ("M98 P2\nM30\nO2\nM98 P2\nM99", "recursive"),
        ("#1=[1/0]", "non-finite"),
        ("M98 P3\nM30\nO3\nG0 X1", "missing M99"),
        ("M98 P3 L9999999", "repeat count"),
    ] {
        assert!(refused(&part, nc).contains(why), "{nc}");
    }
}

#[test]
fn cutter_radius_compensation_moves_the_tool_and_trims_the_inside_corner() {
    let p = blank_part();
    for (code, sign) in [(41, 1.), (42, -1.)] {
        let r = replay(
            &p,
            &format!(
                "T1 M6\nG0 X0 Y0 Z5\nG1 G{code} D1 X10 F100\nY{}\nG40 G1 X15 Y{}\nM30",
                sign * 10.,
                sign * 10.
            ),
        );
        let q = ends(&r);
        assert_eq!(q[&3][..2], [8., 2. * sign]);
        assert_eq!(q[&4][..2], [8., 10. * sign]);
        assert_eq!(q[&5][..2], [15., 10. * sign]);
    }
    let arc = replay(&p, "T1 M6\nG0 X-5 Y0 Z5\nG1 G41 D1 X0 F100\nG3 X10 Y10 I0 J10\nG40 G1 X15 Y15\nM30");
    assert_near(ends(&arc)[&4][0], 8., 1e-6);
    assert_near(ends(&arc)[&4][1], 10., 1e-6);
    let outside = replay(&p, "T1 M6\nG0 X0 Y0 Z5\nG41 G1 D1 X10 F100\nY-10\nG40 G1 X15 Y-10\nM30");
    assert_eq!(ends(&outside)[&3][..2], [12., 0.]);
    for (result, line) in [(&arc, 4), (&outside, 3)] {
        let rows = result["plan"]["trace"].as_array().unwrap();
        let pads: Vec<f64> = rows
            .iter()
            .filter(|r| r["nc_line"] == line)
            .filter_map(|r| r["arc_tolerance_mm"].as_f64())
            .collect();
        assert!(pads.len() > 2 && pads.iter().all(|&s| s > 0. && s <= 0.005001), "{pads:?}");
    }
    assert!(refused(&p, "T1 M6\nG0 X0 Y0 Z5\nG41 G1 D1 D2 X10 F100\nG40").contains("unsupported word"));
    assert!(refused(&p, "T1 M6\nG0 X0 Y0 Z5\nG41 G1 D1 X10 F100\nG40 M6").contains("use G40 alone"));
    assert!(refused(&p, "T1 M6\nG0 X-5 Y0 Z5\nG41 G1 X0 F100\nG3 X1 Y1 I0 J1\nG40").contains("collapses"));
    assert!(refused(&p, "T1 M6\nG0 X0 Y0 Z5\nG41 G1 X1 F100\nG40").contains("entry"));
    assert!(refused(&p, "T1 M6\nG0 X0 Y0 Z5\nG41 G1 X10 F100\nY1\nX0\nG40").contains("inside corner"));
}

#[test]
fn cutter_radius_compensation_g90_exit_overrides_g91_and_stays_absolute() {
    let p = blank_part();
    let nc = "T1 M6\nG0 X2 Y3 Z5\nG91 G41 G1 D1 X8 F100\nY7\nG40 G90 G1 X15 Y10\nX17\nM30";
    let q = ends(&replay(&p, nc));
    assert_eq!(q[&3][..3], [8., 5., 5.]); // Y3 plus the 2 mm tool radius
    assert_eq!(q[&4][..3], [8., 10., 5.]);
    assert_eq!(q[&5][..3], [15., 10., 5.]);
    assert_eq!(q[&6][..3], [17., 10., 5.]);
}

#[test]
fn cutter_radius_compensation_single_axis_exits_restore_the_programmed_axis() {
    let p = blank_part();
    // The omitted axis differs from the tool center on both contours.
    for (entry, exit, offset, target) in [
        ("G41 G1 X10", "G40 G90 G1 X20", [13., 6.], [20., 4.]),
        ("G42 G1 Y10", "G90 G40 Y20", [5., 14.], [3., 20.]), // modal G1
    ] {
        let nc = format!("T1 M6\nG0 X3 Y4 Z5\nG91 {entry} D1 F100\n{exit}\nM30");
        let q = ends(&replay(&p, &nc));
        assert_eq!(q[&3][..2], offset, "{nc}");
        assert_eq!(q[&4][..2], target, "{nc}");
    }
}

#[test]
fn cutter_radius_compensation_g40_without_motion_holds_the_offset_position() {
    let p = blank_part();
    for (exit, x) in [("G40", 13.), ("G40 G90", 3.)] {
        let nc = format!("T1 M6\nG0 X0 Y0 Z5\nG91 G41 G1 X10 F100\n{exit}\nX3\nM30");
        let r = replay(&p, &nc);
        let q = ends(&r);
        assert!(!q.contains_key(&4));
        assert_eq!(q[&5][..2], [x, 2.], "{nc}");
        assert!(r["gcode"]["warnings"].as_array().unwrap().iter().any(|w| {
            w["line"] == 4 && w["message"] == "G40 without an XY lead-out holds the compensated tool position"
        }));
    }
}

#[test]
fn cutter_radius_compensation_rejects_invalid_exit_modes() {
    let p = blank_part();
    let absolute = "line 4: expected absolute G1 exit";
    let unsupported = "line 4: use G40 alone or with an absolute G1 XY exit";
    for (mode, exit, expected) in [
        ("G91", "G40 G1 X15 Y10", absolute),
        ("G90", "G40 G91 G1 X15 Y10", unsupported),
        ("G91", "G40 G91 G90 G1 X15 Y10", unsupported),
        ("G91", "G40 G90 G1 X=IC(5) Y10", absolute),
        ("G90", "G40 G90 G1 X15 Y=IC(5)", absolute),
        ("G91", "G40 G90 G0 X15 Y10", unsupported),
        ("G91", "G40 G90 G1 X15 Z6", unsupported),
    ] {
        let nc = format!("T1 M6\nG0 X0 Y0 Z5\n{mode} G41 G1 X10 F100\n{exit}\nM30");
        assert_eq!(refused(&p, &nc), expected, "{nc}");
    }
}

#[test]
fn cutter_radius_compensation_g90_exit_after_an_arc_requires_g1() {
    let p = blank_part();
    let arc = "T1 M6\nG0 X-5 Y0 Z5\nG91 G41 G1 X5 F100\nG3 X10 Y10 I0 J10";
    assert_eq!(refused(&p, &format!("{arc}\nG40 G90 X15 Y15\nM30")), "line 5: expected absolute G1 exit");
    let q = ends(&replay(&p, &format!("{arc}\nG40 G90 G1 X15 Y15\nM30")));
    assert_near(q[&4][0], 8., 1e-6);
    assert_near(q[&4][1], 10., 1e-6);
    assert_eq!(q[&5][..2], [15., 15.]);
}

#[test]
fn cutter_radius_compensation_g90_exit_checks_the_swept_holder() {
    let mut p = blank_part();
    let nc = "T1 M6\nG0 X0 Y0 Z5\nG91 G41 G1 D1 X10 F100\nG40 G90 G1 X44 Y0\nM30";
    assert_eq!(replay(&p, nc)["simulation"]["issues"], json!([]));

    // Both ends (10, 2) and (44, 0) clear the vise. The holder crosses it midway.
    p["machine"]["bodies"][0]["min_mm"] = json!([26, 0, 25]);
    p["machine"]["bodies"][0]["max_mm"] = json!([28, 2, 30]);
    let r = replay(&p, nc);
    let issues = r["simulation"]["issues"].as_array().unwrap();
    let hit = issues
        .iter()
        .find(|i| i["state"] == "collision" && i["pair"] == json!(["holder", "vise"]))
        .expect("holder must hit the vise on the lead-out");
    let sample = hit["sample"].as_u64().unwrap() as usize;
    assert_eq!(r["plan"]["trace"][sample]["nc_line"], 4);
}

#[test]
fn virtual_tilted_frames_index_the_table_before_any_cut() {
    let mut p = fixture("indexed-side.part.json");
    p["machine"]["pivot_mm"] = json!([0., 0., 0.]);
    p["setups"][0]["origin_mm"] = json!([0., 0., 0.]);
    let t = p["tools"][0]["slot"].as_i64().unwrap();
    for (frame, cancel, n) in [
        ("G68.2 P0 I0 J-30 K0\nG53.1", "G69", 5),
        ("CYCLE800(0,\"OPEN_JCAM\",0,57,0,0,0,-30,0,0,0,0,0,1)", "CYCLE800()", 4),
    ] {
        let r = replay(&p, &format!("T{t} M6\nG0 X0 Y0 Z10\n{frame}\nG1 X1 Y2 Z3 F100\n{cancel}\nM30"));
        let q = ends(&r);
        for (a, b) in q[&n].iter().zip([1., 2., 3., 30., 0.]) {
            assert_near(*a, b, 1e-6);
        }
    }
    assert!(refused(&p, "G68.2 I0 J30 K0\nG1 X1").contains("G53.1"));
    assert!(refused(&p, "G68.2 I0 J30 K0\nG69").contains("G53.1"));
    assert!(refused(&p, &format!("T{t} M6\nG68.2 I0 J30 K0\nG53.1\nG53.1")).contains("already indexed"));
}
