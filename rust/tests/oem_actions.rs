//! Machine-specific actions (A13, SDD §12 G6): the same action maps to different M codes on two
//! OEM pairings, and NC read back against a machine names the action and line when a code is
//! unknown, a core code takes an action's place, a completion wait or its timeout abort is
//! missing, or the work spindle and C positioning are held at once.
mod common;
use common::*;
use serde_json::{json, Value};

/// The operation and source the sleeve's first actions belong to, as the word readback names them.
const SUFFIX: &str = " (operation bolt, source -1.0)";

fn verify(part: &Value, nc: &str) -> Result<Value, String> {
    let data = Temp::new();
    let path = data.path().join("part.ngc");
    std::fs::write(&path, nc).unwrap();
    let project = data.path().join("part.json");
    std::fs::write(&project, part.to_string()).unwrap();
    cli_in(&["verify", project.to_str().unwrap(), "--nc", path.to_str().unwrap()], None, Some(data.path()), &[])
}

fn post(part: &Value) -> String {
    ok("post", part)["nc"].as_str().unwrap().to_owned()
}

/// The sleeve with its OEM action codes moved to another range, as a second machine maps them.
fn other_pairing() -> Value {
    let mut part = fixture("sleeve.part.json");
    for m in part["machine"]["macros"].as_array_mut().unwrap() {
        m["code"] = json!(m["code"].as_i64().unwrap() + 50);
    }
    part
}

fn line_of(nc: &str, text: &str) -> usize {
    nc.lines().position(|l| l == text).unwrap_or_else(|| panic!("no line {text}"))
}

fn edit(nc: &str, f: impl Fn(&mut Vec<String>)) -> String {
    let mut lines: Vec<String> = nc.lines().map(str::to_owned).collect();
    f(&mut lines);
    lines.join("\n") + "\n"
}

#[test]
fn one_action_maps_to_each_pairings_code() {
    let (a, b) = (fixture("sleeve.part.json"), other_pairing());
    let (nc_a, nc_b) = (post(&a), post(&b));
    // The same motion, with each pairing's numbers for the same actions.
    assert_eq!(nc_a.lines().count(), nc_b.lines().count());
    for (la, lb) in nc_a.lines().zip(nc_b.lines()) {
        match (la.strip_prefix("M1"), lb.strip_prefix("M1")) {
            (Some(x), Some(y)) if x.len() >= 2 && y.len() >= 2 && x[..2].parse::<i64>().is_ok() => {
                let (ca, cb) = (100 + x[..2].parse::<i64>().unwrap(), 100 + y[..2].parse::<i64>().unwrap());
                assert_eq!(cb, ca + 50, "{la} / {lb}");
            }
            _ => assert_eq!(la, lb),
        }
    }
    assert!(verify(&a, &nc_a).is_ok());
    assert!(verify(&b, &nc_b).is_ok());
    // A program for one pairing is refused on the other, at the first action call.
    let e = verify(&b, &nc_a).unwrap_err();
    let first = line_of(&nc_a, "M101") + 1;
    assert_eq!(e, format!("line {first}: M101 is not a configured machine action; action orient (M151) is expected{SUFFIX}"));
}

#[test]
fn action_deviations_name_the_action_and_line() {
    let part = fixture("sleeve.part.json");
    let nc = post(&part);
    let orient = line_of(&nc, "M101");
    let (no, call) = (orient + 1, orient + 1);
    let cases: Vec<(String, String)> = vec![
        (
            edit(&nc, |l| l[orient] = "M177".into()),
            format!("line {no}: M177 is not a configured machine action; action orient (M101) is expected{SUFFIX}"),
        ),
        (
            edit(&nc, |l| l[orient] = "M105".into()),
            format!("line {no}: action live_start (M105) where action orient (M101) is expected{SUFFIX}"),
        ),
        (
            edit(&nc, |l| l[orient] = "M8".into()),
            format!("line {no}: M8 is a core code where action orient (M101) is expected; OEM actions cannot override core codes{SUFFIX}"),
        ),
        (edit(&nc, |l| { l.remove(orient); }), format!("line {no}: action orient (M101) is missing{SUFFIX}")),
        (
            edit(&nc, |l| { l.remove(orient + 1); }),
            format!("line {}: the completion wait M66 P0 L3 Q5.0000000 of action orient (M101) at line {call} is missing or altered; blocks that depend on the signal would run without it{SUFFIX}", no + 1),
        ),
        (
            edit(&nc, |l| { l.drain(orient + 2..orient + 5); }),
            format!("line {}: the timeout abort after the wait of action orient (M101) at line {call} is missing or altered; blocks that depend on the signal would run after a timeout{SUFFIX}", no + 2),
        ),
        (
            edit(&nc, |l| l[orient + 3] = "(msg,continue)".into()),
            format!("line {}: the timeout abort after the wait of action orient (M101) at line {call} is missing or altered; blocks that depend on the signal would run after a timeout{SUFFIX}", no + 3),
        ),
    ];
    for (tampered, expected) in cases {
        assert_eq!(verify(&part, &tampered).unwrap_err(), expected);
        // The rotary replay reads the program the same way.
        let data = Temp::new();
        let path = data.path().join("part.ngc");
        std::fs::write(&path, &tampered).unwrap();
        let project = data.path().join("part.json");
        std::fs::write(&project, part.to_string()).unwrap();
        let replay = cli_in(&["replay-nc", project.to_str().unwrap(), "--nc", path.to_str().unwrap()], None, Some(data.path()), &[]);
        assert_eq!(replay.unwrap_err(), expected);
    }
}

#[test]
fn the_work_spindle_and_c_positioning_exclude_each_other() {
    let part = fixture("sleeve.part.json");
    let nc = post(&part);
    let engage = line_of(&nc, "M102");
    // The work spindle started while engage_c holds the C axis.
    let started = edit(&nc, |l| l.insert(engage + 5, "M3 S500".into()));
    assert_eq!(
        verify(&part, &started).unwrap_err(),
        format!(
            "line {}: M3 turns the work spindle while action engage_c (M102) at line {} holds the C axis; the work spindle and C positioning are mutually exclusive",
            engage + 6,
            engage + 1
        )
    );
    // engage_c while the work spindle still turns: the spindle stop before it removed.
    let stop = (0..engage).rev().find(|&i| nc.lines().nth(i) == Some("M5")).unwrap();
    let turning = edit(&nc, |l| l[stop] = "G4 P0.1".into());
    let e = verify(&part, &turning).unwrap_err();
    assert!(
        e.starts_with(&format!("line {}: action engage_c (M102) engages the C axis while the work spindle turns (M3 at line", engage + 1)),
        "{e}"
    );
    assert!(e.ends_with("the work spindle and C positioning are mutually exclusive"), "{e}");
}
