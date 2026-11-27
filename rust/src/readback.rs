use crate::{LinearOutput, Move, Result};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
fn words(text: &str) -> Result<Vec<(u8, f64)>> {
    let s = text.as_bytes();
    let mut i = 0;
    let mut out = Vec::new();
    while i < s.len() {
        if s[i].is_ascii_whitespace() {
            i += 1;
            continue;
        }
        let key = s[i];
        if !key.is_ascii_uppercase() {
            return Err("unrecognized NC syntax".into());
        }
        i += 1;
        let start = i;
        if i < s.len() && [b'+', b'-'].contains(&s[i]) {
            i += 1;
        }
        while i < s.len() && (s[i].is_ascii_digit() || s[i] == b'.') {
            i += 1;
        }
        let n = text[start..i]
            .parse::<f64>()
            .map_err(|_| "invalid NC number")?;
        if !n.is_finite() {
            return Err("nonfinite NC number".into());
        }
        out.push((key, n));
    }
    Ok(out)
}
pub(super) fn verify(job: &LinearOutput, moves: &[Move], nc: &str) -> Result<Value> {
    let dialect = job.post_name;
    let profiles: Value = serde_json::from_str(include_str!("../../axiscam/posts.json")).unwrap();
    let profile = &profiles[dialect];
    let header = profile["header"].as_array().unwrap();
    let footer = profile["footer"].as_array().unwrap();
    let lines: Vec<_> = nc
        .lines()
        .map(|s| s.trim().to_ascii_uppercase())
        .filter(|s| !s.is_empty())
        .collect();
    if lines.len() < header.len() + footer.len()
        || !header.iter().zip(&lines).all(|(a, b)| a == b)
        || !footer
            .iter()
            .rev()
            .zip(lines.iter().rev())
            .all(|(a, b)| a == b)
    {
        return Err("incorrect program envelope for dialect".into());
    }
    let inches = job.inches;
    let unit = profile[if inches { "inch" } else { "metric" }]
        .as_f64()
        .unwrap();
    let scale = if inches { 25.4 } else { 1.0 };
    let tol = if inches { 0.5e-4 * 25.4 } else { 0.5e-3 } + 1e-10;
    let mut modes = HashSet::new();
    let mut motion = None;
    let mut running = false;
    let mut ended = false;
    let (mut feed, mut speed) = (0.0, 0.0);
    let mut pos = [None; 3];
    let mut index = 0;
    let industrial = ["fanuc", "mitsubishi"].contains(&dialect);
    for (idx, line) in lines
        .iter()
        .enumerate()
        .take(lines.len() - footer.len())
        .skip(header.len())
    {
        let fail = |msg: &str| format!("line {}: {msg}", idx + 1);
        if ended {
            return Err(fail("command after program end"));
        }
        let mut values = HashMap::new();
        let mut groups = HashSet::new();
        for (key, v) in words(line).map_err(|e| fail(&e))? {
            match key {
                b'G' => {
                    let group = match v {
                        0.0 | 1.0 => {
                            motion = Some(v);
                            0
                        }
                        90.0 => 1,
                        17.0 => 2,
                        94.0 => 3,
                        54.0 => 4,
                        40.0 => 5,
                        49.0 if dialect != "siemens" => 6,
                        80.0 if industrial => 8,
                        n if n == unit => 7,
                        _ => return Err(fail("unsupported G code or units")),
                    };
                    if !groups.insert(group) {
                        return Err(fail("conflicting modal group"));
                    }
                    modes.insert(group);
                }
                b'D' if v == 0.0 && dialect == "siemens" => {
                    modes.insert(6);
                }
                k if b"XYZFSMN".contains(&k) && !values.contains_key(&k) => {
                    values.insert(k, v);
                }
                _ => return Err(fail("unsupported or repeated word")),
            }
        }
        let axes = b"XYZ".iter().any(|k| values.contains_key(k));
        if values.contains_key(&b'M') && (axes || !groups.is_empty()) {
            return Err(fail("combined motion and auxiliary block"));
        }
        if let Some(&s) = values.get(&b'S') {
            speed = s;
        }
        if let Some(&f) = values.get(&b'F') {
            if !modes.contains(&7) || f <= 0.0 {
                return Err(fail("invalid feed or units"));
            }
            feed = f * scale;
        }
        if let Some(&m) = values.get(&b'M') {
            match m {
                3.0 => running = true,
                5.0 => running = false,
                30.0 if !running => ended = true,
                _ => return Err(fail("unsupported auxiliary state")),
            }
        }
        if !axes {
            continue;
        }
        if !(1..=7).all(|k| modes.contains(&k)) || (industrial && !modes.contains(&8)) {
            return Err(fail("initial modal state incomplete"));
        }
        for (i, k) in b"XYZ".iter().enumerate() {
            if let Some(n) = values.get(k) {
                pos[i] = Some(n * scale);
            }
        }
        if index == 0 {
            if motion != Some(0.0)
                || pos[0].is_some()
                || pos[1].is_some()
                || !pos[2].is_some_and(|v| (v - job.clearance_z).abs() <= tol)
            {
                return Err(fail("expected initial clearance move"));
            }
        } else {
            let m = moves.get(index - 1).ok_or_else(|| fail("extra motion"))?;
            let rapid = matches!(m.kind, "rapid" | "retract");
            if motion != Some(if rapid { 0.0 } else { 1.0 })
                || pos
                    .iter()
                    .zip(m.xyz)
                    .any(|(p, v)| !p.is_some_and(|n| (v - n).abs() <= tol))
            {
                return Err(fail("motion differs from toolpath"));
            }
            let target = if m.kind == "entry" {
                job.entry_feed_mm_min
            } else {
                job.feed_mm_min
            };
            if !rapid && (!running || speed != job.spindle_rpm || (feed - target).abs() > tol) {
                return Err(fail("feed or spindle differs from project"));
            }
        }
        index += 1;
    }
    if !ended || index != moves.len() + 1 {
        return Err("incomplete NC program".into());
    }
    Ok(json!({"verification":"linear_nc_readback","moves_checked":moves.len(),"tolerance_mm":tol}))
}
