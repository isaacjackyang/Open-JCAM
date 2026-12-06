//! A12 dialect read-back (SDD §11, §12 G6). A small G-code interpreter written here, apart from
//! the post and its word tables, reads the NC that each controller dialect prints for the same
//! XYZ part (a 270° arc pocket and a slot under a shifted work offset) and checks it against the
//! planned machine trace: every planned point lies on the interpreted path in order and every
//! block ends on a planned point, lengths are in millimetres, arcs are in the XY plane, feed is
//! per minute in the selected work offset, and each block's feed is the planned one.
mod common;
use common::*;
use serde_json::Value;

const TOL: f64 = 1e-5;

#[derive(Debug, Clone, Copy, PartialEq)]
enum Motion {
    Rapid,
    Line,
    Cw,
    Ccw,
}

#[derive(Debug)]
struct Block {
    line: usize,
    motion: Motion,
    from: [f64; 3],
    to: [f64; 3],
    center: [f64; 3],
    feed: f64,
    plane: u32,
    wcs: u32,
}

#[derive(Debug, Default)]
struct Modal {
    metric: Option<bool>,
    plane: u32,
    absolute: bool,
    per_minute: bool,
    wcs: u32,
    arc_absolute: bool,
}

/// The words of one block, after comments and program framing are removed.
fn words(text: &str) -> Result<Vec<(char, f64)>, String> {
    let mut out = Vec::new();
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c.is_whitespace() {
            continue;
        }
        if !c.is_ascii_alphabetic() {
            return Err(format!("unexpected '{c}'"));
        }
        let mut number = String::new();
        while let Some(&d) = chars.peek() {
            if d.is_ascii_digit() || d == '.' || d == '-' || d == '+' {
                number.push(d);
                chars.next();
            } else {
                break;
            }
        }
        let value = number.parse::<f64>().map_err(|_| format!("word {c} has no number"))?;
        out.push((c.to_ascii_uppercase(), value));
    }
    Ok(out)
}

fn strip(line: &str) -> String {
    let mut out = String::new();
    let mut depth = 0;
    for c in line.chars() {
        match c {
            '(' => depth += 1,
            ')' => depth -= 1,
            ';' if depth == 0 => break,
            _ if depth == 0 => out.push(c),
            _ => {}
        }
    }
    out
}

fn interpret(nc: &str, dialect: &str) -> Result<(Vec<Block>, Modal), String> {
    let mut m = Modal { plane: 17, absolute: true, per_minute: true, ..Default::default() };
    let mut pos: Option<[f64; 3]> = None;
    let mut motion = Motion::Rapid;
    let mut feed = 0.0;
    let mut blocks = Vec::new();
    for (i, raw) in nc.lines().enumerate() {
        let no = i + 1;
        let text = strip(raw);
        let text = text.trim();
        if text.is_empty() || text == "%" || (text.starts_with('O') && text[1..].chars().all(|c| c.is_ascii_digit())) {
            continue;
        }
        let ws = words(text).map_err(|e| format!("line {no}: {e}"))?;
        let mut target = [None; 3];
        let mut offset = [0.0; 3];
        let mut moved = false;
        for &(letter, v) in &ws {
            match letter {
                'G' => match (v * 10.0).round() as i64 {
                    0 => motion = Motion::Rapid,
                    10 => motion = Motion::Line,
                    20 => motion = Motion::Cw,
                    30 => motion = Motion::Ccw,
                    170 => m.plane = 17,
                    180 => m.plane = 18,
                    190 => m.plane = 19,
                    200 if dialect != "siemens" => m.metric = Some(false),
                    210 if dialect != "siemens" => m.metric = Some(true),
                    700 | 7000 if dialect == "siemens" => m.metric = Some(false),
                    710 | 7100 if dialect == "siemens" => m.metric = Some(true),
                    900 => m.absolute = true,
                    910 => m.absolute = false,
                    901 if dialect == "linuxcnc" => m.arc_absolute = true,
                    911 if dialect == "linuxcnc" => m.arc_absolute = false,
                    930 => m.per_minute = false,
                    940 => m.per_minute = true,
                    // Cutter radius and length compensation off or on, cycle cancel, constant
                    // spindle speed and the exact-stop or path modes leave the path unchanged.
                    400 | 490 | 430 | 800 | 970 | 600 | 610 | 611 | 640 => {}
                    g @ 540..=590 if g % 10 == 0 => m.wcs = (g / 10) as u32,
                    _ => return Err(format!("line {no}: G{v} is not in the XYZ subset")),
                },
                'X' | 'Y' | 'Z' => {
                    let k = (letter as u8 - b'X') as usize;
                    target[k] = Some(v);
                    moved = true;
                }
                'I' | 'J' | 'K' => offset[(letter as u8 - b'I') as usize] = v,
                'F' => feed = v,
                'M' => match v as i64 {
                    2 | 3 | 4 | 5 | 6 | 8 | 9 | 30 => {}
                    _ => return Err(format!("line {no}: M{v} is not in the XYZ subset")),
                },
                'T' | 'S' | 'H' => {}
                'D' if dialect == "siemens" => {}
                _ => return Err(format!("line {no}: word {letter} is not in the XYZ subset")),
            }
        }
        if !moved {
            continue;
        }
        let scale = match m.metric {
            Some(true) => 1.0,
            Some(false) => 25.4,
            None => return Err(format!("line {no}: motion before the units are set")),
        };
        let from = pos.unwrap_or([f64::NAN; 3]);
        let mut to = from;
        for k in 0..3 {
            if let Some(v) = target[k] {
                to[k] = if m.absolute { v * scale } else { from[k] + v * scale };
            }
        }
        if to.iter().any(|v| v.is_nan()) {
            return Err(format!("line {no}: first motion does not name every axis"));
        }
        let center = if matches!(motion, Motion::Cw | Motion::Ccw) {
            let mut c = [0.0; 3];
            for k in 0..3 {
                c[k] = if m.arc_absolute { offset[k] * scale } else { from[k] + offset[k] * scale };
            }
            c
        } else {
            [0.0; 3]
        };
        blocks.push(Block { line: no, motion, from, to, center, feed: feed * scale, plane: m.plane, wcs: m.wcs });
        pos = Some(to);
    }
    Ok((blocks, m))
}

fn distance(a: [f64; 3], b: [f64; 3]) -> f64 {
    ((a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2) + (a[2] - b[2]).powi(2)).sqrt()
}

/// Whether `p` lies on the block between its ends (XY-plane arcs, as the subset prints them).
fn on_block(b: &Block, p: [f64; 3]) -> bool {
    match b.motion {
        Motion::Rapid | Motion::Line => {
            let d: Vec<f64> = (0..3).map(|k| b.to[k] - b.from[k]).collect();
            let len2: f64 = d.iter().map(|v| v * v).sum();
            if len2 == 0.0 {
                return distance(p, b.from) < TOL;
            }
            let t = ((0..3).map(|k| (p[k] - b.from[k]) * d[k]).sum::<f64>() / len2).clamp(0.0, 1.0);
            distance(p, [b.from[0] + t * d[0], b.from[1] + t * d[1], b.from[2] + t * d[2]]) < TOL
        }
        Motion::Cw | Motion::Ccw => {
            let r = (b.from[0] - b.center[0]).hypot(b.from[1] - b.center[1]);
            if ((p[0] - b.center[0]).hypot(p[1] - b.center[1]) - r).abs() > TOL {
                return false;
            }
            let angle = |q: [f64; 3]| (q[1] - b.center[1]).atan2(q[0] - b.center[0]);
            let tau = std::f64::consts::TAU;
            let sweep = |a: f64| {
                let s = if b.motion == Motion::Ccw { a - angle(b.from) } else { angle(b.from) - a };
                s.rem_euclid(tau)
            };
            let mut total = sweep(angle(b.to));
            if total < 1e-9 {
                total = tau;
            }
            let at = sweep(angle(p));
            let along = if at > total + TOL / r { return false } else { at / total };
            // Helical blocks would move Z with the angle; the subset keeps Z fixed on arcs.
            (p[2] - (b.from[2] + along * (b.to[2] - b.from[2]))).abs() < TOL
        }
    }
}

struct Expected {
    point: [f64; 3],
    kind: String,
    feed: f64,
}

fn planned(part: &Value) -> Vec<Expected> {
    let plan = ok("plan", part);
    let origin: Vec<f64> = part["setups"][0]["origin_mm"].as_array().unwrap().iter().map(num).collect();
    let job = |op: &str| {
        part["operations"].as_array().unwrap().iter().find(|o| o["id"] == op).unwrap()["job"].clone()
    };
    let rapid = num(&part["machine"]["linear_rate"]);
    plan["trace"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["kind"] != "begin")
        .map(|row| {
            let q: Vec<f64> = row["q"].as_array().unwrap().iter().map(num).collect();
            let kind = row["kind"].as_str().unwrap().to_string();
            let j = job(row["op"].as_str().unwrap());
            let explicit = row["feed_mm_min"].as_f64().unwrap_or(0.0);
            let feed = match kind.as_str() {
                "cut" if explicit > 0.0 => explicit,
                "cut" => num(&j["feed_mm_min"]),
                "entry" => num(&j["entry_feed_mm_min"]),
                _ => rapid,
            };
            Expected { point: [q[0] - origin[0], q[1] - origin[1], q[2] - origin[2]], kind, feed }
        })
        .collect()
}

fn a12_part(dialect: &str) -> Value {
    let mut part: Value =
        serde_json::from_str(&std::fs::read_to_string(root().join("acceptance/inputs/verification/a12.part.json")).unwrap())
            .unwrap();
    for op in part["operations"].as_array_mut().unwrap() {
        op["job"]["post"] = dialect.into();
    }
    part
}

/// The first difference between the NC and the planned trace, or none.
fn compare(part: &Value, nc: &str, dialect: &str) -> Result<(), String> {
    let (blocks, modal) = interpret(nc, dialect)?;
    if modal.metric != Some(true) {
        return Err("lengths are not in millimetres".into());
    }
    if !modal.per_minute {
        return Err("feed is not per minute".into());
    }
    let wcs = part["setups"][0]["wcs"].as_u64().unwrap() as u32;
    if let Some(b) = blocks.iter().find(|b| b.wcs != wcs) {
        return Err(format!("line {}: work offset G{} differs from the setup", b.line, b.wcs));
    }
    let arcs = blocks.iter().filter(|b| matches!(b.motion, Motion::Cw | Motion::Ccw)).count();
    if arcs < 6 {
        return Err(format!("the arc pocket is not printed as arcs ({arcs})"));
    }
    if let Some(b) = blocks.iter().find(|b| matches!(b.motion, Motion::Cw | Motion::Ccw) && b.plane != 17) {
        return Err(format!("line {}: arc in plane G{}", b.line, b.plane));
    }
    let expected = planned(part);
    let mut next = 0;
    for b in &blocks {
        // The planned points this block passes through, ending on one planned point.
        let start = next;
        while next < expected.len() && on_block(b, expected[next].point) && distance(expected[next].point, b.to) > TOL {
            next += 1;
        }
        if !(next < expected.len() && distance(expected[next].point, b.to) < TOL) {
            return Err(format!(
                "line {}: block ends at {:?}, planned {:?}",
                b.line,
                b.to,
                expected.get(next).map(|e| e.point)
            ));
        }
        let row = &expected[next];
        let rapid_block = b.motion == Motion::Rapid;
        if !(rapid_block && !matches!(row.kind.as_str(), "cut" | "entry")) && (b.feed - row.feed).abs() > 1e-6 {
            return Err(format!("line {}: feed {} for a {} move, planned {}", b.line, b.feed, row.kind, row.feed));
        }
        if let Some(e) = expected[start..next].iter().find(|e| !on_block(b, e.point)) {
            return Err(format!("line {}: planned point {:?} off the block", b.line, e.point));
        }
        next += 1;
    }
    if next != expected.len() {
        return Err(format!("the NC stops {} planned points early", expected.len() - next));
    }
    Ok(())
}

fn check(dialect: &str) {
    let part = a12_part(dialect);
    let nc = ok("post", &part)["nc"].as_str().unwrap().to_string();
    compare(&part, &nc, dialect).unwrap_or_else(|e| panic!("{dialect}: {e}"));
}

#[test]
fn siemens_reads_back() {
    check("siemens");
}

#[test]
fn fanuc_reads_back() {
    check("fanuc");
}

#[test]
fn mitsubishi_reads_back() {
    check("mitsubishi");
}

#[test]
fn grbl_reads_back() {
    check("grbl");
}

#[test]
fn linuxcnc_reads_back() {
    check("linuxcnc");
}

/// The interpreter itself: inch units scale, incremental moves add up and a block outside the
/// subset is refused, so a dialect that printed one would fail above.
#[test]
fn interpreter_follows_modal_state() {
    let (b, m) = interpret("G20 G90 G17 G54\nG1 X1 Y0 Z0 F10\nG91 G1 X1\nG90 G2 X3 Y0 I0.5 J0\n", "fanuc").unwrap();
    assert_eq!(m.metric, Some(false));
    assert!((b[1].to[0] - 50.8).abs() < 1e-9 && (b[0].feed - 254.0).abs() < 1e-9);
    assert!((b[2].center[0] - 63.5).abs() < 1e-9);
    // Clockwise from the left end of the circle passes over the top (+Y) to the right end.
    assert!(on_block(&b[2], [63.5, 12.7, 0.0]) && !on_block(&b[2], [63.5, -12.7, 0.0]), "a clockwise half circle");
    assert!(interpret("G21\nG1 X0 Y0 Z0 F1\nG81 X1 Y1 Z-1 R1\n", "fanuc").unwrap_err().contains("G81"));
    assert!(interpret("G21\nM100\n", "grbl").unwrap_err().contains("M100"));
}

/// Each kind of difference A12 names is caught: a changed position, an arc turned the other way,
/// inch units, another plane, a wrong feed, another work offset and a missing block.
#[test]
fn tampered_programs_are_refused() {
    let part = a12_part("fanuc");
    let nc = ok("post", &part)["nc"].as_str().unwrap().to_string();
    let first = |from: &str, to: &str| {
        assert!(nc.contains(from), "{from} not in the program");
        nc.replacen(from, to, 1)
    };
    let arc = nc.lines().find(|l| l.starts_with("G3 ")).unwrap().to_string();
    let cases = [
        (first("X12.0000000 Y0.0000000 Z-2.0000000", "X12.0000000 Y0.0010000 Z-2.0000000"), "block ends"),
        // The planned points of a reversed arc are not on it, so the block ends unplanned.
        (first(&arc, &arc.replacen("G3 ", "G2 ", 1)), "block ends"),
        (first("G21 ", "G20 "), "millimetres"),
        (first("G54 G17", "G54 G18"), "plane"),
        (first("F240.0000000", "F250.0000000"), "feed 250"),
        (first("G54 G17", "G55 G17"), "work offset"),
        // The slot's first cut along X: the next block then starts somewhere unplanned.
        (first("G1 X32.0000000 Y0.0000000 Z-2.0000000 F240.0000000\n", ""), "block ends"),
    ];
    for (tampered, reason) in cases {
        let error = compare(&part, &tampered, "fanuc").expect_err(reason);
        assert!(error.contains(reason), "expected '{reason}', got '{error}'");
    }
}
