//! Reading lathe NC back, independently of the posts: the LinuxCNC lathe and FANUC 0i-TF
//! subsets they write, plus what hand edits commonly add (U and W incremental words, N numbers,
//! comments, dwells). Every programmed point is the imaginary tool tip of the tool called last;
//! the project's tool of that station turns it back into the reference point the simulation
//! sweeps. Anything the replay cannot model — control-side nose compensation, unsupported cycles,
//! machine-coordinate moves, inch units, feed per minute — is refused with its line.

use super::geom::*;
use super::paths::{Move, MoveKind, Speed};
use super::post::Dialect;
use super::Job;
#[path = "cycles.rs"]
mod cycles;

type R<T> = Result<T, String>;

/// The moves of one tool call.
pub struct Section {
    pub tool: usize,
    pub line: usize,
    pub moves: Vec<Move>,
    /// The NC line of each move.
    pub lines: Vec<usize>,
}

pub struct Readback {
    pub sections: Vec<Section>,
    pub warnings: Vec<String>,
    pub cycles: Vec<serde_json::Value>,
}

fn words(line: &str) -> R<Vec<(char, f64, String)>> {
    let mut out = Vec::new();
    let chars: Vec<char> = line.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() {
            i += 1;
            continue;
        }
        if !c.is_ascii_alphabetic() {
            return Err(format!("unexpected '{c}'"));
        }
        let letter = c.to_ascii_uppercase();
        i += 1;
        let start = i;
        while i < chars.len() && (chars[i].is_ascii_digit() || chars[i] == '.' || chars[i] == '-' || chars[i] == '+') {
            i += 1;
        }
        let text: String = chars[start..i].iter().collect();
        let v: f64 = text.parse().map_err(|_| format!("{letter} needs a number"))?;
        out.push((letter, v, text));
    }
    Ok(out)
}

/// Text before any comment: parentheses and semicolons.
fn strip(line: &str) -> R<String> {
    let mut out = String::new();
    let mut depth = 0;
    for c in line.chars() {
        match c {
            '(' => depth += 1,
            ')' if depth > 0 => depth -= 1,
            ')' => return Err("unbalanced ')'".into()),
            ';' if depth == 0 => break,
            _ if depth == 0 => out.push(c),
            _ => {}
        }
    }
    if depth > 0 {
        return Err("unclosed comment".into());
    }
    Ok(out)
}

/// The arc's centre from its radius word: the shorter arc for R > 0, the longer for R < 0.
fn centre_from_r(a: P, b: P, r: f64, ccw: bool) -> R<P> {
    let d = dist(a, b);
    let rr = r.abs();
    if d < 1e-12 || d > 2.0 * rr + 1e-6 {
        return Err(format!("radius {rr} cannot join the arc's end points {d:.4} mm apart"));
    }
    let h = (rr * rr - d * d / 4.0).max(0.0).sqrt();
    let m = mul(add(a, b), 0.5);
    let u = mul(sub(b, a), 1.0 / d);
    let left = [-u[1], u[0]];
    // A counter-clockwise arc shorter than half a turn has its centre on the chord's left.
    let side = if (r > 0.0) == ccw { 1.0 } else { -1.0 };
    Ok(add(m, mul(left, side * h)))
}

pub fn read(job: &Job, text: &str, d: Dialect) -> R<Readback> {
    let mut sections: Vec<Section> = Vec::new();
    let mut warnings = Vec::new();
    // Modal state.
    let mut diameter = d == Dialect::Fanuc;
    let mut mode_seen = d == Dialect::Fanuc;
    let mut absolute = true;
    let mut motion: Option<u32> = None;
    let mut per_rev = false;
    let mut feed: Option<f64> = None;
    let mut css: Option<f64> = None;
    let mut rpm: Option<f64> = None;
    let mut max_rpm = job.part.max_rpm;
    let mut spindle = false;
    let mut selected: Option<u32> = None;
    let mut current: Option<usize> = None;
    let mut at: Option<P> = None; // programmed tip, part coordinates (z, radius)
    let mut ended = false;
    let lines: Vec<_> = text.lines().collect();
    let mut cycle_state = cycles::Cycles::default();
    let mut cycles = Vec::new();
    let mut last = 0;
    for (k, raw) in lines.iter().enumerate() {
        let line = k + 1;
        if line <= last { continue; }
        let err = |m: String| format!("line {line}: {m}");
        let body = strip(raw).map_err(err)?;
        let body = body.trim();
        if body.is_empty() || body == "%" {
            continue;
        }
        if ended {
            warnings.push(format!("line {line}: ignored after the program end"));
            break;
        }
        let w = words(body).map_err(err)?;
        let get = |c: char| w.iter().find(|x| x.0 == c).map(|x| x.1);
        let gs: Vec<f64> = w.iter().filter(|x| x.0 == 'G').map(|x| x.1).collect();
        let ms: Vec<u32> = w.iter().filter(|x| x.0 == 'M').map(|x| x.1 as u32).collect();
        if w.first().is_some_and(|x| x.0 == 'O') {
            continue;
        }
        if d == Dialect::Fanuc {
            if let Some(g) = gs.iter().find(|&&g| g == 70. || g == 71. || g == 76.) {
                let invalid = |reason: &str| err(format!("canned cycle G{g}: {reason}"));
                let start = at.ok_or_else(|| invalid("position both axes after a tool call first"))?;
                let idx = current.ok_or_else(|| invalid("select a tool before the cycle"))?;
                let speed = match (css, rpm) {
                    (Some(v), _) if v > 0. && v.is_finite() => Speed::Css(v),
                    (None, Some(n)) if n > 0. && n.is_finite() => Speed::Rpm(n.min(max_rpm)),
                    _ => return Err(invalid("requires positive spindle speed")),
                };
                if !spindle || !per_rev || max_rpm <= 0. || start.iter().any(|v| !v.is_finite() || v.abs() > 1e6) {
                    return Err(invalid("requires a running spindle, G99 and valid start position"));
                }
                let section = sections.last_mut().ok_or_else(|| invalid("missing tool section"))?;
                let count = section.moves.len();
                last = cycle_state.expand(*g as u32, &w, line, &lines, start, &job.tools[idx], speed, feed, section)
                    .map_err(|msg| invalid(&msg))?;
                cycles.push(serde_json::json!({"code": format!("G{g}"), "line": line, "last_line": last, "moves": section.moves.len() - count}));
                // The slide returns to the cycle start. Do not inherit a
                // profile motion mode or a threading lead as an ordinary F.
                motion = None;
                feed = None;
                continue;
            }
        }
        let mut thread_k = None;
        let mut new_motion = None;
        let mut dwell = false;
        let mut g50 = false;
        for &g in &gs {
            let code = (g * 10.0).round() as u32;
            match code {
                0 | 10 | 20 | 30 | 320 | 330 => new_motion = Some(code / 10),
                40 => dwell = true,
                70 if d == Dialect::LinuxCnc => {
                    diameter = true;
                    mode_seen = true;
                }
                80 if d == Dialect::LinuxCnc => {
                    diameter = false;
                    mode_seen = true;
                }
                180 | 210 | 400 | 800 | 540 | 550 | 560 | 570 | 580 | 590 | 640 | 610 => {}
                430 if d == Dialect::LinuxCnc => {}
                170 | 190 => return Err(err("only the XZ plane (G18) is read".into())),
                200 => return Err(err("inch programs (G20) are not read; post in mm".into())),
                410 | 420 => return Err(err("control-side nose radius compensation (G41/G42) is not modelled; post with G40 and CAM compensation".into())),
                280 | 300 | 530 => return Err(err("machine-coordinate moves (G28, G30, G53) cannot be replayed in part coordinates".into())),
                // FANUC system A: G90, G92 and G94 are turning, threading and facing cycles.
                700..=760 | 900 | 920 | 940 if d == Dialect::Fanuc => {
                    return Err(err(format!("canned cycle G{} is not read; post the cycle as moves", g)));
                }
                900 if d == Dialect::LinuxCnc => absolute = true,
                910 if d == Dialect::LinuxCnc => absolute = false,
                950 | 990 => per_rev = true,
                940 | 980 => per_rev = false,
                960 => {
                    css = Some(get('S').ok_or_else(|| err("G96 needs S".into()))?);
                    rpm = None;
                    if d == Dialect::LinuxCnc {
                        if let Some(dmax) = get('D') {
                            max_rpm = dmax.min(job.part.max_rpm);
                        }
                    }
                }
                970 => {
                    css = None;
                    if let Some(s) = get('S') {
                        rpm = Some(s);
                    }
                }
                500 if d == Dialect::Fanuc => {
                    if get('X').is_some() || get('Z').is_some() {
                        return Err(err("G50 with X or Z sets the coordinate system; set work offsets instead".into()));
                    }
                    g50 = true;
                    if let Some(s) = get('S') {
                        max_rpm = s.min(job.part.max_rpm);
                    }
                }
                760 | 810..=890 => return Err(err(format!("canned cycle G{} is not read; post the cycle as moves", g))),
                _ => return Err(err(format!("G{g} is not in the lathe subset"))),
            }
        }
        if let Some(s) = get('S') {
            if !g50 && !gs.iter().any(|g| (*g - 96.0).abs() < 1e-9 || (*g - 97.0).abs() < 1e-9) {
                if css.is_some() {
                    css = Some(s);
                } else {
                    rpm = Some(s);
                }
            }
        }
        if let Some(f) = get('F') {
            feed = Some(f);
        }
        if d == Dialect::LinuxCnc {
            thread_k = get('K');
        }
        if let Some(t) = w.iter().find(|x| x.0 == 'T') {
            let n = t.1 as u32;
            let (station, offset) = match d {
                Dialect::Fanuc if t.2.len() >= 3 => (n / 100, Some(n % 100)),
                _ => (n, None),
            };
            selected = Some(station);
            if d == Dialect::Fanuc || ms.contains(&6) {
                let idx = job.tools.iter().position(|tool| tool.station == station).ok_or_else(|| err(format!("no tool of the project sits in station {station}")))?;
                if let Some(o) = offset {
                    if o == 0 {
                        return Err(err("T with offset 00 cancels the tool offset; the replay needs the tool's offset".into()));
                    }
                    if o != job.tools[idx].offset {
                        warnings.push(format!("line {line}: offset {o} for tool {} whose offset is {}", job.tools[idx].id, job.tools[idx].offset));
                    }
                }
                current = Some(idx);
                at = None;
                sections.push(Section { tool: idx, line, moves: Vec::new(), lines: Vec::new() });
            }
        } else if ms.contains(&6) {
            let station = selected.ok_or_else(|| err("M6 with no tool selected".into()))?;
            let idx = job.tools.iter().position(|tool| tool.station == station).ok_or_else(|| err(format!("no tool of the project sits in station {station}")))?;
            current = Some(idx);
            at = None;
            sections.push(Section { tool: idx, line, moves: Vec::new(), lines: Vec::new() });
        }
        for &m in &ms {
            match m {
                3 | 4 => spindle = true,
                5 => spindle = false,
                2 | 30 => ended = true,
                0 | 1 | 6 | 8 | 9 => {}
                other => warnings.push(format!("line {line}: M{other} is not modelled")),
            }
        }
        if let Some(m) = new_motion {
            motion = Some(m);
        }
        let has_axis = w.iter().any(|x| matches!(x.0, 'X' | 'Z' | 'U' | 'W'));
        if !dwell && !has_axis && matches!(motion, Some(2 | 3)) && w.iter().any(|x| matches!(x.0, 'I' | 'K' | 'R')) {
            return Err(err("a full-circle arc must be split into arcs with distinct endpoints".into()));
        }
        if dwell || !has_axis {
            continue;
        }
        let Some(mo) = motion else { return Err(err("a move with no motion mode".into())) };
        let Some(ti) = current else { return Err(err("a move before any tool call".into())) };
        if !mode_seen {
            warnings.push(format!("line {line}: no G7 or G8 before the first move; X is read as a diameter"));
            diameter = true;
            mode_seen = true;
        }
        let scale = if diameter { 0.5 } else { 1.0 };
        let base = at.unwrap_or([0.0, 0.0]);
        let mut p = base;
        if let Some(x) = get('X') {
            p[1] = if absolute { x * scale } else { base[1] + x * scale };
        }
        if let Some(z) = get('Z') {
            p[0] = if absolute { z } else { base[0] + z };
        }
        if let Some(u) = get('U') {
            if d == Dialect::LinuxCnc {
                return Err(err("U is not an axis word here".into()));
            }
            p[1] = base[1] + u * scale;
        }
        if let Some(wz) = get('W') {
            if d == Dialect::LinuxCnc {
                return Err(err("W is not an axis word here".into()));
            }
            p[0] = base[0] + wz;
        }
        let Some(a) = at else {
            // The first position after a tool call is where the turret stands.
            if (get('X').is_none() && get('U').is_none()) || (get('Z').is_none() && get('W').is_none()) {
                return Err(err("the first move after a tool call must give both X and Z".into()));
            }
            if mo != 0 {
                warnings.push(format!("line {line}: the first move after the tool call cuts from an unknown position; it is taken as reached"));
            }
            at = Some(p);
            continue;
        };
        let tool = &job.tools[ti];
        let tip = tool.tip;
        let refp = |q: P| sub(q, tip);
        let speed = match (css, rpm) {
            (Some(vc), _) => Speed::Css(vc),
            (None, Some(n)) => Speed::Rpm(n.min(max_rpm)),
            _ => Speed::Rpm(0.0),
        };
        if mo != 0 && !spindle {
            return Err(err("a cutting move with the spindle stopped".into()));
        }
        let mv = match mo {
            0 => Move { kind: MoveKind::Rapid, seg: Seg::Line { a: refp(a), b: refp(p) }, feed: 0.0, speed },
            1 => {
                if !per_rev {
                    return Err(err("feed per minute is not read; use G95/G99".into()));
                }
                let f = feed.ok_or_else(|| err("a feed move with no F".into()))?;
                Move { kind: MoveKind::Feed, seg: Seg::Line { a: refp(a), b: refp(p) }, feed: f, speed }
            }
            2 | 3 => {
                if !per_rev {
                    return Err(err("feed per minute is not read; use G95/G99".into()));
                }
                let f = feed.ok_or_else(|| err("a feed move with no F".into()))?;
                let ccw = mo == 3;
                if dist(a, p) < EPS {
                    return Err(err("a full-circle arc must be split into arcs with distinct endpoints".into()));
                }
                let c = if let Some(r) = get('R') {
                    if get('I').is_some() || get('K').is_some() {
                        return Err(err("an arc cannot use both R and centre offsets".into()));
                    }
                    centre_from_r(a, p, r, ccw).map_err(err)?
                } else {
                    // I and K: radius values from the start point.
                    let (i, kk) = (get('I').unwrap_or(0.0), get('K').unwrap_or(0.0));
                    if get('I').is_none() && get('K').is_none() {
                        return Err(err("an arc needs R or I and K".into()));
                    }
                    [a[0] + kk, a[1] + i]
                };
                let (r0, r1) = (dist(c, a), dist(c, p));
                if (r0 - r1).abs() > 0.002 {
                    return Err(err(format!("the arc's end points are {:.4} and {:.4} mm from its centre", r0, r1)));
                }
                Move { kind: MoveKind::Feed, seg: Seg::Arc { a: refp(a), b: refp(p), c: refp(c), r: 0.5 * (r0 + r1), ccw }, feed: f, speed }
            }
            32 | 33 => {
                let lead = match d {
                    Dialect::LinuxCnc => thread_k.ok_or_else(|| err("G33 needs K, the distance per revolution".into()))?,
                    Dialect::Fanuc => feed.ok_or_else(|| err("G32 needs F, the lead".into()))?,
                };
                if css.is_some() {
                    return Err(err("threading needs a fixed spindle speed (G97)".into()));
                }
                Move { kind: MoveKind::Thread, seg: Seg::Line { a: refp(a), b: refp(p) }, feed: lead, speed }
            }
            _ => unreachable!(),
        };
        let s = sections.last_mut().unwrap();
        s.moves.push(mv);
        s.lines.push(line);
        at = Some(p);
    }
    if !ended {
        warnings.push("the program has no M30 or M2".into());
    }
    Ok(Readback { sections, warnings, cycles })
}

/// Fraction along an element at the point nearest to q, and distance to q.
pub(super) fn project(q: P, s: &Seg) -> (f64, f64) {
    match *s {
        Seg::Line { a, b } => {
            let t = sub(b, a);
            let l2 = dot(t, t);
            if l2 < 1e-24 {
                return (0., dist(q, a));
            }
            let u = (dot(sub(q, a), t) / l2).clamp(0.0, 1.0);
            (u, dist(q, add(a, mul(t, u))))
        }
        Seg::Arc { a, b, c, r, .. } => {
            // On the arc's sweep: the radial distance; else the nearer end.
            let t0 = (a[1] - c[1]).atan2(a[0] - c[0]);
            let t = (q[1] - c[1]).atan2(q[0] - c[0]);
            let sw = s.sweep();
            let mut dt = t - t0;
            if sw > 0.0 {
                while dt < 0.0 {
                    dt += 2.0 * std::f64::consts::PI;
                }
            } else {
                while dt > 0.0 {
                    dt -= 2.0 * std::f64::consts::PI;
                }
            }
            if sw != 0. && dt.abs() <= sw.abs() {
                (dt / sw, (dist(q, c) - r).abs())
            } else if dist(q, a) <= dist(q, b) {
                (0., dist(q, a))
            } else {
                (1., dist(q, b))
            }
        }
    }
}

/// How far a point lies from an element.
pub fn distance(q: P, s: &Seg) -> f64 {
    project(q, s).1
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn radius_words_pick_the_centre_side() {
        // A quarter circle of radius 5 from (5, 0) to (0, 5): counter-clockwise about the origin.
        let c = centre_from_r([5.0, 0.0], [0.0, 5.0], 5.0, true).unwrap();
        assert!(dist(c, [0.0, 0.0]) < 1e-12);
        let c = centre_from_r([5.0, 0.0], [0.0, 5.0], 5.0, false).unwrap();
        assert!(dist(c, [5.0, 5.0]) < 1e-12);
        assert!(centre_from_r([0.0, 0.0], [20.0, 0.0], 5.0, true).is_err());
    }

    #[test]
    fn comments_and_words() {
        assert_eq!(strip("G1 X10 (finish) Z-2 ; tail").unwrap().trim(), "G1 X10  Z-2");
        assert!(strip("G1 (open").is_err());
        let w = words("G01X20.Z-1.5F.25").unwrap();
        assert_eq!(w.len(), 4);
        assert_eq!(w[3].1, 0.25);
    }
}
