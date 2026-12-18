//! Lathe post-processors: LinuxCNC in lathe diameter mode (G7) and FANUC 0i-TF (series T).
//!
//! The NC programs the imaginary tool tip (CAM-side nose compensation, G40): every reference
//! position of a move plus the tool's `tip`, X as a diameter. Arcs keep their centre shifted by
//! the same vector. LinuxCNC arcs use R (unaffected by diameter mode) and are split above 120° so
//! the centre stays well conditioned; FANUC arcs use I and K, radius values relative to the
//! start. Feeds are per revolution (G95 / G99); turning runs at constant surface speed under the
//! machine's top speed (G96 D / G50 S), threading and drilling at a fixed speed (G97).

use super::geom::*;
use super::paths::{Move, MoveKind, Speed};
use super::tools::Tool;
use super::{Job, OpResult};
use serde_json::{json, Value};

type R<T> = Result<T, String>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Dialect {
    LinuxCnc,
    Fanuc,
}

impl Dialect {
    pub fn parse(name: &str) -> R<Dialect> {
        match name {
            "linuxcnc" => Ok(Dialect::LinuxCnc),
            "fanuc" => Ok(Dialect::Fanuc),
            other => Err(format!("unknown lathe controller {other}; use linuxcnc or fanuc")),
        }
    }
    pub fn name(self) -> &'static str {
        match self {
            Dialect::LinuxCnc => "linuxcnc",
            Dialect::Fanuc => "fanuc",
        }
    }
    pub fn extension(self) -> &'static str {
        match self {
            Dialect::LinuxCnc => ".ngc",
            Dialect::Fanuc => ".nc",
        }
    }
    /// Decimal places of a coordinate: 0.0001 mm for LinuxCNC, the 0.001 mm increment of a
    /// FANUC 0i-TF (IS-B).
    pub fn digits(self) -> usize {
        match self {
            Dialect::LinuxCnc => 4,
            Dialect::Fanuc => 3,
        }
    }
}

/// A number with its decimal point (FANUC reads "20" as 20 increments), no trailing zeros and
/// no negative zero.
pub fn fmt(v: f64, digits: usize) -> String {
    let mut s = format!("{:.*}", digits, v);
    if s.contains('.') {
        while s.ends_with('0') {
            s.pop();
        }
    }
    if s == "-0." || s == "-0" {
        s = "0.".into();
    }
    if !s.contains('.') {
        s.push('.');
    }
    s
}

/// Text that is safe inside a comment: ASCII without parentheses, upper case for FANUC.
fn comment(text: &str, d: Dialect) -> String {
    let t: String = text.chars().map(|c| if c.is_ascii() && c != '(' && c != ')' && !c.is_ascii_control() { c } else { ' ' }).collect();
    let t = t.trim().to_string();
    if d == Dialect::Fanuc { t.to_uppercase() } else { t }
}

struct Writer {
    d: Dialect,
    lines: Vec<String>,
    motion: Option<&'static str>,
    feed: Option<f64>,
    at: Option<P>,
}

impl Writer {
    fn n(&self, v: f64) -> String {
        fmt(v, self.d.digits())
    }
    fn xz(&self, p: P) -> String {
        format!("X{} Z{}", self.n(2.0 * p[1]), self.n(p[0]))
    }
    fn motion(&mut self, code: &'static str) -> String {
        if self.motion == Some(code) {
            String::new()
        } else {
            self.motion = Some(code);
            format!("{code} ")
        }
    }
    fn feed(&mut self, f: f64, key: char) -> String {
        if self.feed.is_some_and(|g| (g - f).abs() < 1e-12) {
            String::new()
        } else {
            self.feed = Some(f);
            format!(" {key}{}", fmt(f, 4))
        }
    }
    fn same(&self, p: P) -> bool {
        let q = 10f64.powi(-(self.d.digits() as i32)) * 0.5;
        self.at.is_some_and(|a| (a[0] - p[0]).abs() < q && (a[1] - p[1]).abs() < q * 0.5)
    }
    fn rapid(&mut self, p: P) {
        if self.same(p) {
            return;
        }
        let g = self.motion("G0");
        let line = format!("{g}{}", self.xz(p));
        self.lines.push(line);
        self.at = Some(p);
    }
    fn mv(&mut self, m: &Move, tip: P) {
        let a = add(m.seg.start(), tip);
        let b = add(m.seg.end(), tip);
        match (m.kind, m.seg) {
            (MoveKind::Rapid, _) => self.rapid(b),
            (MoveKind::Feed, Seg::Line { .. }) => {
                if self.same(b) {
                    return;
                }
                let g = self.motion("G1");
                let f = self.feed(m.feed, 'F');
                let line = format!("{g}{}{f}", self.xz(b));
                self.lines.push(line);
                self.at = Some(b);
            }
            (MoveKind::Feed, Seg::Arc { c, r, ccw, .. }) => {
                let c = add(c, tip);
                let arc = Seg::Arc { a, b, c, r, ccw };
                let parts = if self.d == Dialect::LinuxCnc { ((arc.sweep().abs() / 120f64.to_radians()).ceil() as usize).max(1) } else { 1 };
                for k in 0..parts {
                    let (s, e) = (arc.at(k as f64 / parts as f64), arc.at((k + 1) as f64 / parts as f64));
                    // A fitted sub-increment arc can round back to its start. Emitting
                    // that block with I/K would command a full circle on the control.
                    if arc.sweep().abs() / parts as f64 <= std::f64::consts::PI && self.at.is_some_and(|p| self.xz(p) == self.xz(e)) {
                        continue;
                    }
                    let g = self.motion(if ccw { "G3" } else { "G2" });
                    let centre = match self.d {
                        Dialect::LinuxCnc => format!(" R{}", self.n(r)),
                        // Relative to the start as the control holds it, rounded to the increment.
                        Dialect::Fanuc => {
                            let q = 10f64.powi(self.d.digits() as i32);
                            let s = self.at.map(|p| [(p[0] * q).round() / q, (2.0 * p[1] * q).round() / q / 2.0]).unwrap_or(s);
                            format!(" I{} K{}", self.n(c[1] - s[1]), self.n(c[0] - s[0]))
                        }
                    };
                    let f = self.feed(m.feed, 'F');
                    let line = format!("{g}{}{centre}{f}", self.xz(e));
                    self.lines.push(line);
                    self.at = Some(e);
                }
            }
            (MoveKind::Thread, _) => {
                // The lead is the feed per revolution of a spindle-synchronised move.
                let (code, key) = match self.d {
                    Dialect::LinuxCnc => ("G33", 'K'),
                    Dialect::Fanuc => ("G32", 'F'),
                };
                let g = self.motion(code);
                let lead = if self.d == Dialect::LinuxCnc {
                    // G33 carries its pitch on every block.
                    format!(" K{}", fmt(m.feed, 4))
                } else {
                    self.feed(m.feed, key)
                };
                let line = format!("{g}{}{lead}", self.xz(b));
                self.lines.push(line);
                self.at = Some(b);
            }
        }
    }
}


fn tool_call(t: &Tool, d: Dialect) -> String {
    match d {
        Dialect::LinuxCnc => format!("T{} M6 G43", t.station),
        Dialect::Fanuc => format!("T{:02}{:02}", t.station, t.offset),
    }
}

/// The NC program for every operation of the job.
pub fn post(job: &Job, ops: &[OpResult], d: Dialect) -> R<Value> {
    for o in ops {
        if d == Dialect::Fanuc && (o.tool.station > 99 || o.tool.offset > 99) {
            return Err(format!("tool {} station and offset must be under 100 for T codes", o.tool.id));
        }
    }
    let mut w = Writer { d, lines: Vec::new(), motion: None, feed: None, at: None };
    let max = job.part.max_rpm;
    w.lines.push("%".into());
    match d {
        Dialect::LinuxCnc => {
            w.lines.push(format!("(Open-JCAM lathe {})", comment(&job.name, d)).replace(" )", ")"));
        }
        Dialect::Fanuc => {
            let number = job.machine["program_number"].as_u64().unwrap_or(1).clamp(1, 9999);
            let name = comment(&job.name, d);
            w.lines.push(if name.is_empty() { format!("O{number:04}") } else { format!("O{number:04} ({name})") });
        }
    }
    let mut seen: Vec<&str> = Vec::new();
    for o in ops {
        if !seen.contains(&o.tool.id.as_str()) {
            seen.push(&o.tool.id);
            let call = tool_call(o.tool, d);
            let label = if o.tool.label.is_empty() { o.tool.id.clone() } else { o.tool.label.clone() };
            w.lines.push(format!("({} {} R{})", call.split(' ').next().unwrap(), comment(&label, d), fmt(o.tool.radius, 3)));
        }
    }
    w.lines.push(match d {
        Dialect::LinuxCnc => "G7 G18 G21 G40 G80 G90 G95 G54".into(),
        Dialect::Fanuc => "G18 G21 G40 G80 G99".into(),
    });
    let mut index = Vec::new();
    for (k, o) in ops.iter().enumerate() {
        let spin = if o.tool.front { "M4" } else { "M3" };
        let id = o.op["id"].as_str().unwrap_or("?");
        let head = format!("({} {} {})", comment(id, d), comment(o.op["method"].as_str().unwrap_or(""), d), comment(&o.tool.id, d));
        if d == Dialect::Fanuc {
            w.lines.push(format!("N{} {head}", k + 1));
        } else {
            w.lines.push(head);
        }
        index.push(json!({"id": id, "line": w.lines.len()}));
        w.lines.push(tool_call(o.tool, d));
        // The tool call cancels nothing modal, but the controlled point is now another tool's.
        w.at = None;
        w.motion = None;
        let speed = o.plan.moves.first().map(|m| m.speed).unwrap_or(Speed::Rpm(0.0));
        match (speed, d) {
            (Speed::Css(vc), Dialect::LinuxCnc) => w.lines.push(format!("G96 D{} S{} {spin}", fmt(max, 0).trim_end_matches('.'), fmt(vc, 1).trim_end_matches('.'))),
            (Speed::Css(vc), Dialect::Fanuc) => {
                w.lines.push(format!("G50 S{}", fmt(max, 0).trim_end_matches('.')));
                w.lines.push(format!("G96 S{} {spin}", fmt(vc, 1).trim_end_matches('.')));
            }
            (Speed::Rpm(n), _) => w.lines.push(format!("G97 S{} {spin}", fmt(n.min(max).round(), 0).trim_end_matches('.'))),
        }
        let coolant = o.op.get("coolant").and_then(Value::as_bool).unwrap_or(true);
        if coolant {
            w.lines.push("M8".into());
        }
        let home = add(job.part.home, o.tool.tip);
        w.rapid(home);
        for m in &o.plan.moves {
            w.mv(m, o.tool.tip);
        }
        w.rapid(home);
        if coolant {
            w.lines.push("M9".into());
        }
        w.lines.push("M5".into());
        if d == Dialect::Fanuc && k + 1 < ops.len() {
            w.lines.push("M1".into());
        }
    }
    w.lines.push("M30".into());
    w.lines.push("%".into());
    let nc = w.lines.join("\n") + "\n";
    Ok(json!({
        "kind": "lathe",
        "post": d.name(),
        "extension": d.extension(),
        "nc": nc,
        "lines": w.lines.len(),
        "operations": index,
        "tools": job.tools.iter().map(|t| json!({"id": t.id, "station": t.station, "offset": t.offset, "tip_mm": t.tip, "call": tool_call(t, d)})).collect::<Vec<_>>(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_keep_their_decimal_point() {
        assert_eq!(fmt(20.0, 3), "20.");
        assert_eq!(fmt(-0.0001, 3), "0.");
        assert_eq!(fmt(0.25, 4), "0.25");
        assert_eq!(fmt(-12.34567, 3), "-12.346");
    }
}
