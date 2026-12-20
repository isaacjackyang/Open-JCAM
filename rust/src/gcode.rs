//! Arbitrary G-code read into the virtual machine (SDD §12 A103).
//!
//! `parts::replay_nc` reads back only the program the part itself posts: every block has to
//! match the planned one. A program from an outside CAM system, or one edited by hand, is
//! executed here from its own words instead: modal state, units, work offsets, arcs in all
//! three planes, drilling cycles, rotary axes and controller TCP. The result is the same
//! machine-axis trace the posted-program readback produces, so the enclosure check, the
//! workpiece sweep, the Z-map against the design and the voxel stock replay run on it as they
//! run on a posted program.
//!
//! Programmed coordinates are tool tip positions (tool length compensation in effect, as CAM
//! output assumes). Without TCP, X/Y/Z are machine axes relative to the active work offset and
//! A/C are machine angles; with TCP (G43.4, TRAORI, M428 on the LinuxCNC profile) X/Y/Z are the
//! tip in the work frame that turns with the table. Words that would move the tool along a path
//! outside the supported motion, frame and macro subsets stop the
//! replay with the line; words without effect on the motion are reported as warnings.

use crate::{methods, Result};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::f64::consts::{PI, TAU};

#[path = "gcode_program.rs"]
mod program;
#[path = "gcode_contour.rs"]
mod contour;
#[path = "gcode_frame.rs"]
mod frame;

type Q = [f64; 5];

/// Samples a replay may produce; the checks downstream scale with it.
const ROW_LIMIT: usize = 500_000;
/// Chord deviation of the polyline that stands in for an arc.
const ARC_TOLERANCE_MM: f64 = 0.005;
/// Deviation of the sampled machine path of a TCP block from the controller's.
const TCP_TOLERANCE_MM: f64 = 0.002;
/// Peck clearance of G83 and chip-break retract of G73.
const PECK_CLEARANCE_MM: f64 = 0.254;
const WARNING_LIMIT: usize = 200;

/* ---------- reading blocks ---------- */

#[derive(Clone, Debug)]
struct Word {
    letter: char,
    value: f64,
    /// The number carried a decimal point.
    point: bool,
    /// Siemens IC(..) (Some(true)) or AC(..) (Some(false)) for this word only.
    incremental: Option<bool>,
}

#[derive(Default, Debug, Clone)]
struct Block {
    line: usize,
    words: Vec<Word>,
    tool_name: Option<String>,
    keywords: Vec<String>,
    swivel: Option<String>,
}

impl Block {
    fn get(&self, letter: char) -> Option<&Word> {
        self.words.iter().rev().find(|w| w.letter == letter)
    }
    fn value(&self, letter: char) -> Option<f64> {
        self.get(letter).map(|w| w.value)
    }
    fn has(&self, letter: char) -> bool {
        self.words.iter().any(|w| w.letter == letter)
    }
    /// Codes of one letter in tenths (G43.4 -> 434), in block order.
    fn codes(&self, letter: char) -> Vec<i64> {
        self.words.iter().filter(|w| w.letter == letter).map(|w| (w.value * 10.).round() as i64).collect()
    }
    fn has_code(&self, letter: char, code: i64) -> bool {
        self.codes(letter).contains(&code)
    }
    fn keyword(&self, name: &str) -> bool {
        self.keywords.iter().any(|k| k == name)
    }
}

#[derive(Debug)]
enum Lexed {
    Empty,
    Deleted,
    Block(Block),
}

fn number(chars: &[char], i: &mut usize) -> Option<(f64, bool)> {
    while *i < chars.len() && chars[*i] == ' ' {
        *i += 1;
    }
    let start = *i;
    if *i < chars.len() && matches!(chars[*i], '+' | '-') {
        *i += 1;
    }
    let mut digits = 0;
    let mut point = false;
    while *i < chars.len() && (chars[*i].is_ascii_digit() || (chars[*i] == '.' && !point)) {
        if chars[*i] == '.' {
            point = true;
        } else {
            digits += 1;
        }
        *i += 1;
    }
    if digits == 0 {
        *i = start;
        return None;
    }
    let text: String = chars[start..*i].iter().collect();
    text.parse().ok().map(|v| (v, point))
}

fn lex(line: usize, raw: &str) -> Result<Lexed> {
    let err = |m: &str| format!("line {line}: {m}");
    let text = raw.trim();
    if text.is_empty() || text == "%" {
        return Ok(Lexed::Empty);
    }
    if text.starts_with('/') {
        return Ok(Lexed::Deleted);
    }
    if text.to_ascii_uppercase().contains("BEGIN PGM") {
        return Err(err("Heidenhain plain-language programs are not G-code"));
    }
    let chars: Vec<char> = text.chars().collect();
    let mut block = Block { line, ..Default::default() };
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        match c {
            ' ' | '\t' | '\r' | '%' => i += 1,
            '(' => match chars[i..].iter().position(|&c| c == ')') {
                Some(end) => i += end + 1,
                None => break,
            },
            ';' => break,
            '#' | '[' => return Err(err("unexpected macro or expression in this block")),
            ':' if block.words.is_empty() => {
                // A FANUC program number.
                i += 1;
                while i < chars.len() && chars[i].is_ascii_digit() {
                    i += 1;
                }
            }
            c if c.is_ascii_alphabetic() => {
                let start = i;
                while i < chars.len() && chars[i].is_ascii_alphabetic() {
                    i += 1;
                }
                if i - start == 1 {
                    let letter = c.to_ascii_uppercase();
                    while i < chars.len() && chars[i] == ' ' {
                        i += 1;
                    }
                    let mut incremental = None;
                    if i < chars.len() && chars[i] == '=' {
                        i += 1;
                        while i < chars.len() && chars[i] == ' ' {
                            i += 1;
                        }
                        if letter == 'T' && i < chars.len() && chars[i] == '"' {
                            let end = chars[i + 1..].iter().position(|&c| c == '"').ok_or_else(|| err("unterminated tool name"))?;
                            block.tool_name = Some(chars[i + 1..i + 1 + end].iter().collect());
                            i += end + 2;
                            continue;
                        }
                        let head: String = chars[i..chars.len().min(i + 3)].iter().collect::<String>().to_ascii_uppercase();
                        if head == "IC(" || head == "AC(" {
                            incremental = Some(head == "IC(");
                            i += 3;
                        }
                    }
                    if letter == 'O' && i < chars.len() && chars[i] == '<' {
                        return Err(err("O-word subroutines and control flow are not interpreted"));
                    }
                    let (value, point) = number(&chars, &mut i).ok_or_else(|| err(&format!("{letter} has no numeric value")))?;
                    if !value.is_finite() {
                        return Err(err("non-finite numeric word"));
                    }
                    if incremental.is_some() {
                        while i < chars.len() && chars[i] == ' ' {
                            i += 1;
                        }
                        if i >= chars.len() || chars[i] != ')' {
                            return Err(err("unterminated IC(..) or AC(..)"));
                        }
                        i += 1;
                    }
                    let mut j = i;
                    while j < chars.len() && chars[j] == ' ' {
                        j += 1;
                    }
                    if j < chars.len() && chars[j] == '=' {
                        return Err(err(&format!(
                            "parameter assignments ({letter}{value}=..) are not interpreted; expand the program in the CAM system"
                        )));
                    }
                    block.words.push(Word { letter, value, point, incremental });
                } else {
                    while i < chars.len() && (chars[i].is_ascii_alphanumeric() || chars[i] == '_') {
                        i += 1;
                    }
                    let ident: String = chars[start..i].iter().collect::<String>().to_ascii_uppercase();
                    while i < chars.len() && chars[i] == ' ' {
                        i += 1;
                    }
                    if ident == "CR" && i < chars.len() && chars[i] == '=' {
                        i += 1;
                        let (value, point) = number(&chars, &mut i).ok_or_else(|| err("CR has no plain number"))?;
                        block.words.push(Word { letter: 'R', value, point, incremental: None });
                        continue;
                    }
                    if i < chars.len() && chars[i] == '(' {
                        // A call with arguments, such as CYCLE800(..) or MSG(..).
                        let arguments = i;
                        let mut depth = 0;
                        while i < chars.len() {
                            depth += match chars[i] {
                                '(' => 1,
                                ')' => -1,
                                _ => 0,
                            };
                            i += 1;
                            if depth == 0 {
                                break;
                            }
                        }
                        if ident == "CYCLE800" {
                            if depth != 0 {
                                return Err(err("unterminated CYCLE800"));
                            }
                            block.swivel = Some(chars[arguments + 1..i - 1].iter().collect());
                        }
                    } else if i < chars.len() && chars[i] == '=' {
                        // Siemens settings such as SOFT, or TURN=: keep the name only.
                        i += 1;
                        if number(&chars, &mut i).is_none() {
                            return Err(err(&format!("{ident}= has no plain number")));
                        }
                    }
                    block.keywords.push(ident);
                }
            }
            _ => return Err(err(&format!("unreadable character {c:?}"))),
        }
    }
    Ok(Lexed::Block(block))
}

/* ---------- the machine and the program state ---------- */

#[derive(Clone, Copy, PartialEq)]
enum Plane {
    XY,
    ZX,
    YZ,
}

impl Plane {
    /// The two plane axes in counterclockwise order about the normal, and the normal.
    fn axes(self) -> (usize, usize, usize) {
        match self {
            Plane::XY => (0, 1, 2),
            Plane::ZX => (2, 0, 1),
            Plane::YZ => (1, 2, 0),
        }
    }
    /// Arc center offset letters for the two plane axes.
    fn centers(self) -> (char, char) {
        match self {
            Plane::XY => ('I', 'J'),
            Plane::ZX => ('K', 'I'),
            Plane::YZ => ('J', 'K'),
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Motion {
    Rapid,
    Linear,
    Cw,
    Ccw,
}

#[derive(Clone, Copy, PartialEq)]
enum FeedMode {
    PerMinute,
    InverseTime,
    PerRevolution,
}

struct Setup {
    id: String,
    wcs: i64,
    origin: [f64; 3],
}

struct Tool {
    id: String,
    slot: Option<i64>,
}

struct Op {
    id: String,
    tool: usize,
    setup: usize,
    moves: Vec<Value>,
    first_line: usize,
    last_line: usize,
    cut_mm: f64,
    rapid_mm: f64,
    cut_s: f64,
    rapid_s: f64,
    /// A rotary axis moved or stood off zero during the operation.
    rotary: bool,
    tcp: bool,
    path: i64,
    cutting: bool,
}

struct Cycle {
    code: i64,
    r: f64,
    z: f64,
    q: f64,
    p: f64,
    initial: f64,
}

struct Run<'a> {
    part: &'a Value,
    model: &'a str,
    tcp_profile: &'a str,
    pivot: [f64; 3],
    linear_rate: f64,
    rotary_rate: f64,
    max_feed: Option<f64>,
    max_rpm: Option<f64>,
    setups: Vec<Setup>,
    tools: Vec<Tool>,
    macros: Vec<i64>,
    dialect: String,
    // Modal state.
    units: f64,
    absolute: bool,
    arc_absolute: bool,
    plane: Plane,
    motion: Option<Motion>,
    cycle: Option<Cycle>,
    retract_initial: bool,
    feed: f64,
    feed_mode: FeedMode,
    rpm: f64,
    spindle: f64,
    setup: usize,
    local: [f64; 3],
    tcp: bool,
    frame: Option<frame::Frame>,
    // Only the nominal pass of a compensated G17 contour uses these.
    contour_radius: f64,
    arc_center: Option<[f64; 2]>,
    length_comp: bool,
    tool: Option<usize>,
    pending: Option<usize>,
    default_tool: Option<usize>,
    tool_on_m6: bool,
    q: Q,
    // Output.
    rows: Vec<Value>,
    ops: Vec<Op>,
    elapsed: f64,
    dwell_s: f64,
    warnings: Vec<(String, usize, usize)>,
    warning_index: HashMap<String, usize>,
    findings: Vec<Value>,
    ended: Option<usize>,
    blocks: usize,
}

fn num(v: &Value) -> f64 {
    v.as_f64().unwrap_or(0.)
}
fn p3(v: &Value) -> [f64; 3] {
    std::array::from_fn(|k| num(&v[k]))
}
fn dist3(a: &[f64], b: &[f64]) -> f64 {
    ((a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2) + (a[2] - b[2]).powi(2)).sqrt()
}
fn round(v: f64) -> f64 {
    (v * 1e7).round() / 1e7
}

/// Machine pose of a tip in the turning work frame (the controller's TCP transform).
fn machine_pose(p: Q, pivot: [f64; 3], origin: [f64; 3]) -> Q {
    let (sa, ca) = p[3].to_radians().sin_cos();
    let (sc, cc) = p[4].to_radians().sin_cos();
    let x = p[0] + origin[0] - pivot[0];
    let y = p[1] + origin[1] - pivot[1];
    let z = p[2] + origin[2] - pivot[2];
    let u = x * cc - y * sc;
    let v = x * sc + y * cc;
    [pivot[0] + u, pivot[1] + v * ca - z * sa, pivot[2] + v * sa + z * ca, p[3], p[4]]
}

/// The inverse of `machine_pose`: the tip in the turning work frame.
fn work_pose(q: Q, pivot: [f64; 3], origin: [f64; 3]) -> Q {
    let (sa, ca) = q[3].to_radians().sin_cos();
    let (sc, cc) = q[4].to_radians().sin_cos();
    let x = q[0] - pivot[0];
    let y = q[1] - pivot[1];
    let z = q[2] - pivot[2];
    let v = y * ca + z * sa;
    [
        pivot[0] + x * cc + v * sc - origin[0],
        pivot[1] - x * sc + v * cc - origin[1],
        pivot[2] - y * sa + z * ca - origin[2],
        q[3],
        q[4],
    ]
}

impl<'a> Run<'a> {
    fn new(part: &'a Value, input: &Value) -> Result<Self> {
        let machine = &part["machine"];
        let model = machine["model"].as_str().unwrap_or("");
        if !matches!(model, "xyz" | "xyza" | "xyzac") {
            return Err("G-code replay requires an XYZ, XYZA or XYZAC milling machine".into());
        }
        let setups: Vec<Setup> = part["setups"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| Setup { id: s["id"].as_str().unwrap().to_owned(), wcs: s["wcs"].as_i64().unwrap(), origin: p3(&s["origin_mm"]) })
            .collect();
        let tools: Vec<Tool> = part["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| Tool { id: t["id"].as_str().unwrap().to_owned(), slot: t["slot"].as_i64() })
            .collect();
        let setup = match input["setup"].as_str() {
            Some(id) => setups.iter().position(|s| s.id == id).ok_or_else(|| format!("unknown setup {id}"))?,
            None => setups.iter().position(|s| s.wcs == 54).unwrap_or(0),
        };
        let default_tool = match input["tool"].as_str() {
            Some(id) => Some(tools.iter().position(|t| t.id == id).ok_or_else(|| format!("unknown tool {id}"))?),
            None => None,
        };
        let dialect = input["dialect"]
            .as_str()
            .or(part["operations"][0]["job"]["post"].as_str())
            .unwrap_or("linuxcnc")
            .to_owned();
        let park: Q = std::array::from_fn(|k| num(&machine["park"][k]));
        Ok(Run {
            part,
            model,
            tcp_profile: machine["tcp"].as_str().unwrap_or("cam_axes"),
            pivot: p3(&machine["pivot_mm"]),
            linear_rate: num(&machine["linear_rate"]),
            rotary_rate: num(&machine["rotary_rate"]),
            max_feed: machine["max_cutting_feed_mm_min"].as_f64(),
            max_rpm: machine["max_spindle_rpm"].as_f64(),
            setups,
            tools,
            macros: machine["macros"].as_array().map(|m| m.iter().filter_map(|m| m["code"].as_i64()).collect()).unwrap_or_default(),
            dialect,
            units: 1.,
            absolute: true,
            arc_absolute: false,
            plane: Plane::XY,
            motion: None,
            cycle: None,
            retract_initial: true,
            feed: 0.,
            feed_mode: FeedMode::PerMinute,
            rpm: 0.,
            spindle: 0.,
            setup,
            local: [0.; 3],
            tcp: false,
            frame: None,
            contour_radius: 0.,
            arc_center: None,
            length_comp: false,
            tool: None,
            pending: None,
            default_tool,
            tool_on_m6: true,
            q: park,
            rows: Vec::new(),
            ops: Vec::new(),
            elapsed: 0.,
            dwell_s: 0.,
            warnings: Vec::new(),
            warning_index: HashMap::new(),
            findings: Vec::new(),
            ended: None,
            blocks: 0,
        })
    }

    fn warn(&mut self, line: usize, message: String) {
        self.warn_count(line, message, 1);
    }

    fn warn_count(&mut self, line: usize, message: String, count: usize) {
        if let Some(&i) = self.warning_index.get(&message) {
            self.warnings[i].2 += count;
        } else if self.warnings.len() < WARNING_LIMIT {
            self.warning_index.insert(message.clone(), self.warnings.len());
            self.warnings.push((message, line, count));
        }
    }

    fn finding(&mut self, value: Value) {
        if self.findings.len() < 1000 {
            self.findings.push(value);
        }
    }

    fn origin(&self) -> [f64; 3] {
        let o = self.setups[self.setup].origin;
        std::array::from_fn(|k| o[k] + self.local[k])
    }

    /// Program coordinates of a machine pose under the active offset and TCP mode.
    fn program_of(&self, q: Q) -> Q {
        let o = self.origin();
        if let Some(f) = &self.frame {
            f.inverse(work_pose(q, self.pivot, o))
        } else if self.tcp {
            work_pose(q, self.pivot, o)
        } else {
            [q[0] - o[0], q[1] - o[1], q[2] - o[2], q[3], q[4]]
        }
    }

    fn machine_of(&self, p: Q) -> Q {
        let o = self.origin();
        if let Some(f) = &self.frame {
            machine_pose(f.apply(p), self.pivot, o)
        } else if self.tcp {
            machine_pose(p, self.pivot, o)
        } else {
            [p[0] + o[0], p[1] + o[1], p[2] + o[2], p[3], p[4]]
        }
    }

    fn resolve_slot(&self, line: usize, slot: i64) -> Result<usize> {
        self.tools.iter().position(|t| t.slot == Some(slot)).ok_or_else(|| {
            let mut slots: Vec<String> = self.tools.iter().filter_map(|t| t.slot.map(|s| s.to_string())).collect();
            slots.dedup();
            format!(
                "line {line}: T{slot} is not in the part's tool table (slots {}); add the tool with that slot",
                if slots.is_empty() { "none".into() } else { slots.join(", ") }
            )
        })
    }

    fn resolve_name(&self, line: usize, name: &str) -> Result<usize> {
        self.tools
            .iter()
            .position(|t| t.id.eq_ignore_ascii_case(name))
            .ok_or_else(|| format!("line {line}: tool \"{name}\" is not in the part's tool table"))
    }

    fn axis_word(&mut self, b: &Block, letter: char, k: usize) -> Result<Option<f64>> {
        let Some(w) = b.get(letter) else { return Ok(None) };
        let present = match k {
            3 => matches!(self.model, "xyza" | "xyzac"),
            4 => self.model == "xyzac",
            _ => true,
        };
        if !present {
            if w.value == 0. && w.incremental != Some(true) {
                return Ok(None);
            }
            return Err(format!(
                "line {}: the program moves the {letter} axis, but the machine (model {}) has none",
                b.line, self.model
            ));
        }
        if k < 3 && !w.point && w.value != 0. && matches!(self.dialect.as_str(), "fanuc" | "mitsubishi") {
            self.warn(
                b.line,
                format!(
                    "{letter}{} has no decimal point and is read as {} mm (calculator-type input); controllers set to least-increment input read it as {} mm",
                    w.value,
                    w.value * self.units,
                    w.value * self.units / 1000.
                ),
            );
        }
        Ok(Some(if k < 3 { w.value * self.units } else { w.value }))
    }

    /// The block's programmed end point in program coordinates.
    fn target(&mut self, b: &Block) -> Result<(Q, bool)> {
        if let Some(w) = b.get('B') {
            if w.value != 0. {
                return Err(format!("line {}: the program moves the B axis, but the machine (model {}) has none", b.line, self.model));
            }
        }
        for letter in ['U', 'V', 'W'] {
            if b.get(letter).is_some_and(|w| w.value != 0.) {
                return Err(format!("line {}: the program moves the {letter} axis, but the machine (model {}) has none", b.line, self.model));
            }
        }
        let mut p = self.program_of(self.q);
        let mut moved = false;
        for (k, letter) in ['X', 'Y', 'Z', 'A', 'C'].into_iter().enumerate() {
            if let Some(v) = self.axis_word(b, letter, k)? {
                let incremental = b.get(letter).unwrap().incremental.unwrap_or(!self.absolute);
                p[k] = if incremental { p[k] + v } else { v };
                moved = true;
            }
        }
        Ok((p, moved))
    }

    fn current_tool(&mut self, line: usize) -> Result<usize> {
        if let Some(t) = self.tool.or(self.default_tool) {
            return Ok(t);
        }
        if self.tools.len() == 1 {
            return Ok(0);
        }
        Err(format!(
            "line {line}: the program moves before it selects a tool and the part has several tools; select one with T or pass the tool option"
        ))
    }

    /// The operation the next sample belongs to, opening one (with its begin sample) on a tool
    /// or work offset change.
    fn op_for(&mut self, line: usize) -> Result<usize> {
        let tool = self.current_tool(line)?;
        if let Some(op) = self.ops.last() {
            if op.tool == tool && op.setup == self.setup {
                return Ok(self.ops.len() - 1);
            }
        }
        let id = format!("nc{}", self.ops.len() + 1);
        self.ops.push(Op {
            id: id.clone(),
            tool,
            setup: self.setup,
            moves: Vec::new(),
            first_line: line,
            last_line: line,
            cut_mm: 0.,
            rapid_mm: 0.,
            cut_s: 0.,
            rapid_s: 0.,
            rotary: false,
            tcp: false,
            path: 0,
            cutting: false,
        });
        let q = self.q;
        self.rows.push(json!({
            "kind": "begin", "op": id, "q": q.map(round), "source": -1, "tool": self.tools[tool].id,
            "nc_line": line, "motion_s": 0.0, "elapsed_motion_s": self.elapsed, "spindle_rpm": self.rpm * self.spindle,
        }));
        Ok(self.ops.len() - 1)
    }

    /// One sample: the machine moves to `q`; `p` is the programmed point it stands for.
    #[allow(clippy::too_many_arguments)]
    fn sample(&mut self, line: usize, q: Q, p: Q, rapid: bool, feed: f64, duration: f64, pad: Option<(&str, f64)>) -> Result<()> {
        if self.rows.len() >= ROW_LIMIT {
            return Err(format!("G-code replay exceeds the {ROW_LIMIT}-sample budget at line {line}; split the program"));
        }
        let index = self.op_for(line)?;
        let from = self.q;
        let p = self.frame.as_ref().map_or(p, |f| f.apply(p));
        let tcp = self.tcp;
        let rpm = self.rpm * self.spindle;
        let op = &mut self.ops[index];
        let previous = op.moves.last().map(|m| [num(&m["xyz"][0]), num(&m["xyz"][1]), num(&m["xyz"][2])]);
        let kind = if rapid {
            "rapid"
        } else if previous.is_some_and(|a| p[2] < a[2] - 1e-6) {
            "entry"
        } else {
            "cut"
        };
        if rapid {
            op.cutting = false;
        } else if !op.cutting {
            op.cutting = true;
            op.path += 1;
        }
        let length = dist3(&from, &q);
        if rapid {
            op.rapid_mm += length;
            op.rapid_s += duration;
        } else {
            op.cut_mm += previous.map_or(length, |a| dist3(&a, &p));
            op.cut_s += duration;
        }
        op.rotary |= q[3].abs() > 1e-9 || q[4].abs() > 1e-9 || from[3] != q[3] || from[4] != q[4];
        op.tcp |= tcp;
        op.last_line = line;
        let source = op.moves.len();
        op.moves.push(json!({
            "xyz": [round(p[0]), round(p[1]), round(p[2])], "kind": kind,
            "path": if rapid { Value::Null } else { json!(op.path) }, "nc_line": line,
        }));
        self.elapsed += duration;
        let mut row = json!({
            "kind": kind, "op": op.id, "q": q.map(round), "source": source, "tool": self.tools[op.tool].id,
            "feed_mm_min": if rapid { 0.0 } else { feed }, "nc_line": line, "motion_s": duration,
            "elapsed_motion_s": self.elapsed, "spindle_rpm": rpm,
        });
        if let Some((key, value)) = pad {
            row[key] = json!(value);
        }
        self.rows.push(row);
        self.q = q;
        Ok(())
    }

    fn rapid_time(&self, a: Q, b: Q) -> f64 {
        let linear = dist3(&a, &b) / self.linear_rate;
        let turn = (b[3] - a[3]).abs().max((b[4] - a[4]).abs()) / self.rotary_rate;
        60. * linear.max(turn)
    }

    /// Feed in mm/min and the block's duration over a programmed length (or angle).
    fn feed_time(&mut self, b: &Block, length: f64, turn: f64) -> Result<(f64, f64)> {
        let line = b.line;
        let (feed, seconds) = match self.feed_mode {
            FeedMode::InverseTime => {
                let f = b.value('F').ok_or_else(|| format!("line {line}: inverse-time feed (G93) needs F on every feed block"))?;
                if f <= 0. {
                    return Err(format!("line {line}: inverse-time feed F must be positive"));
                }
                // F is inverse minutes. A pure rotation has no linear tip feed.
                (length * f, 60. / f)
            }
            mode => {
                let feed = if mode == FeedMode::PerRevolution { self.feed * self.rpm } else { self.feed };
                if feed <= 0. {
                    return Err(if mode == FeedMode::PerRevolution {
                        format!("line {line}: feed per revolution (G95) with no feed or spindle speed")
                    } else {
                        format!("line {line}: feed move without a feed rate (F); the controller stops with an alarm")
                    });
                }
                // The Mitsubishi Type 1 profile feeds the combined linear and rotary vector
                // outside TCP; the others feed the tip path, or the rotation alone.
                let travel = if !self.tcp && self.tcp_profile == "mitsubishi_m800v_type1" {
                    length.hypot(turn)
                } else if length > 1e-9 {
                    length
                } else {
                    turn
                };
                (feed, 60. * travel / feed)
            }
        };
        if let Some(max) = self.max_feed {
            if feed > max + 1e-9 {
                self.finding(json!({"line": line, "kind": "feed_over_limit", "feed_mm_min": feed, "limit_mm_min": max}));
            }
        }
        Ok((feed, seconds))
    }

    /// A straight move to the programmed point `p`, sampled along the machine path in TCP.
    fn linear(&mut self, b: &Block, p: Q, rapid: bool) -> Result<()> {
        self.linear_segment(b, p, rapid, None)
    }

    fn linear_segment(&mut self, b: &Block, p: Q, rapid: bool, sagitta: Option<f64>) -> Result<()> {
        let start = self.program_of(self.q);
        let end_q = self.machine_of(p);
        let length = dist3(&start, &p);
        let turn = (p[3] - start[3]).hypot(p[4] - start[4]);
        if rapid {
            let t = self.rapid_time(self.q, end_q);
            return self.sample(b.line, end_q, p, true, 0., t, None);
        }
        let (feed, t) = self.feed_time(b, length, turn)?;
        let rotation = ((p[3] - start[3]).abs() + (p[4] - start[4]).abs()).to_radians();
        if self.tcp && rotation > 0. {
            let o = self.origin();
            let arm = [start, p]
                .iter()
                .map(|v| dist3(&[v[0] + o[0], v[1] + o[1], v[2] + o[2]], &self.pivot))
                .fold(0., f64::max);
            let bound = (rotation * rotation * arm + 2. * rotation * length) / 8.;
            let count = ((bound / TCP_TOLERANCE_MM).sqrt().ceil() as usize).clamp(1, 1024);
            let pad = bound / (count * count) as f64;
            for i in 1..=count {
                let s = i as f64 / count as f64;
                let point: Q = if i == count { p } else { std::array::from_fn(|k| start[k] + (p[k] - start[k]) * s) };
                self.sample(b.line, self.machine_of(point), point, false, feed, t / count as f64, Some(("rtcp_tolerance_mm", pad)))?;
            }
            return Ok(());
        }
        self.sample(b.line, end_q, p, false, feed, t, sagitta.map(|pad| ("arc_tolerance_mm", pad)))
    }

    fn arc(&mut self, b: &Block, p: Q, cw: bool) -> Result<()> {
        let line = b.line;
        let start = self.program_of(self.q);
        let (u, v, n) = self.plane.axes();
        let (cu_letter, cv_letter) = self.plane.centers();
        let (cu, cv) = if let Some(r) = b.value('R') {
            let r = r * self.units;
            let (du, dv) = (p[u] - start[u], p[v] - start[v]);
            let chord = du.hypot(dv);
            if chord < 1e-9 {
                return Err(format!("line {line}: an R arc needs an end point apart from its start"));
            }
            let half = chord / 2.;
            let h = if r.abs() >= half {
                (r * r - half * half).sqrt()
            } else if half - r.abs() < 0.01 {
                0.
            } else {
                return Err(format!("line {line}: radius R{} is too small to reach the end point", r / self.units));
            };
            let turn = if cw { -1. } else { 1. };
            let side = if r < 0. { -1. } else { 1. };
            let k = h * turn * side / chord;
            ((start[u] + p[u]) / 2. - dv * k, (start[v] + p[v]) / 2. + du * k)
        } else {
            if !b.has(cu_letter) && !b.has(cv_letter) {
                return Err(format!("line {line}: arc without a center ({cu_letter}/{cv_letter}) or radius (R)"));
            }
            let offset = |letter: char, k: usize, units: f64, absolute: bool| match b.value(letter) {
                Some(value) if absolute => value * units,
                Some(value) => start[k] + value * units,
                None if absolute => 0.,
                None => start[k],
            };
            (offset(cu_letter, u, self.units, self.arc_absolute), offset(cv_letter, v, self.units, self.arc_absolute))
        };
        let r0 = (start[u] - cu).hypot(start[v] - cv);
        let r1 = (p[u] - cu).hypot(p[v] - cv);
        if r0 < 1e-9 {
            return Err(format!("line {line}: arc of zero radius"));
        }
        if (r0 - r1).abs() > 0.01f64.max(r0 * 1e-3) {
            return Err(format!(
                "line {line}: the arc end point is not on the circle (start radius {r0:.4} mm, end radius {r1:.4} mm)"
            ));
        }
        let a0 = (start[v] - cv).atan2(start[u] - cu);
        let a1 = (p[v] - cv).atan2(p[u] - cu);
        let mut sweep = if cw { a0 - a1 } else { a1 - a0 };
        sweep = sweep.rem_euclid(TAU);
        if sweep < 1e-9 {
            sweep = TAU;
        }
        if let Some(turns) = b.value('P').filter(|_| b.value('R').is_none()) {
            if turns >= 2. && turns.fract() == 0. {
                sweep += TAU * (turns - 1.);
            }
        }
        let sweep = if cw { -sweep } else { sweep };
        // Also bound the chord error for a larger, outside offset arc.
        let r = r0.max(r1) + self.contour_radius;
        self.arc_center = Some([cu, cv]);
        let step = if r > ARC_TOLERANCE_MM { 2. * (1. - ARC_TOLERANCE_MM / r).acos() } else { PI / 2. };
        let count = ((sweep.abs() / step).ceil() as usize).clamp(1, 4096);
        let sagitta = r * (1. - (sweep.abs() / count as f64 / 2.).cos());
        let length = (sweep.abs() * (r0 + r1) / 2.).hypot(p[n] - start[n]);
        let turn = (p[3] - start[3]).hypot(p[4] - start[4]);
        let (feed, t) = self.feed_time(b, length, turn)?;
        for i in 1..=count {
            let s = i as f64 / count as f64;
            let point: Q = if i == count {
                p
            } else {
                let angle = a0 + sweep * s;
                let radius = r0 + (r1 - r0) * s;
                let mut point: Q = std::array::from_fn(|k| start[k] + (p[k] - start[k]) * s);
                point[u] = cu + radius * angle.cos();
                point[v] = cv + radius * angle.sin();
                point
            };
            self.sample(line, self.machine_of(point), point, false, feed, t / count as f64, Some(("arc_tolerance_mm", sagitta)))?;
        }
        Ok(())
    }

    /// The sticky levels and peck data of the active cycle, from this block's words.
    fn cycle_words(&mut self, b: &Block) {
        let units = self.units;
        if let Some(c) = self.cycle.as_mut() {
            if let Some(r) = b.value('R') {
                c.r = r * units;
            }
            if let Some(z) = b.value('Z') {
                c.z = z * units;
            }
            if let Some(q) = b.value('Q') {
                c.q = q.abs() * units;
            }
            if let Some(p) = b.get('P') {
                c.p = if p.point || !matches!(self.dialect.as_str(), "fanuc" | "mitsubishi") { p.value } else { p.value / 1000. };
            }
        }
    }

    /// One drilling cycle block: every repetition rapids over the hole, drills it and retracts.
    fn drill(&mut self, b: &Block) -> Result<()> {
        let line = b.line;
        let c = self.cycle.as_ref().unwrap();
        let (code, r, z, q, dwell, initial) = (c.code, c.r, c.z, c.q, c.p, c.initial);
        if self.plane != Plane::XY {
            return Err(format!("line {line}: drilling cycles are read in the G17 plane only"));
        }
        if matches!(code, 870 | 880) {
            return Err(format!("line {line}: G{} back boring is not interpreted", code / 10));
        }
        if self.feed <= 0. && self.feed_mode != FeedMode::InverseTime {
            return Err(format!("line {line}: drilling cycle without a feed rate (F)"));
        }
        if matches!(code, 830 | 730) && q <= 0. {
            return Err(format!("line {line}: G{} needs a positive peck depth Q", code / 10));
        }
        // R and Z are levels in G90; in G91 R is measured from the initial level and Z from R.
        let r_level = if self.absolute { r } else { initial + r };
        let z_level = if self.absolute { z } else { r_level + z };
        let repeats = b.value('L').or(b.value('K')).unwrap_or(1.).max(0.).round() as usize;
        let mut words = Block { line, ..Default::default() };
        for letter in ['X', 'Y', 'A', 'C'] {
            if let Some(w) = b.get(letter) {
                words.words.push(w.clone());
            }
        }
        let feed = Block { line, words: vec![Word { letter: 'F', value: self.feed, point: true, incremental: None }], ..Default::default() };
        let to = |run: &mut Self, level: f64, rapid: bool| -> Result<()> {
            let mut point = run.program_of(run.q);
            point[2] = level;
            run.linear(&feed, point, rapid)
        };
        for _ in 0..repeats {
            let (mut at, _) = self.target(&words)?;
            let here = self.program_of(self.q)[2];
            if here < r_level {
                to(self, r_level, true)?;
            }
            at[2] = here.max(r_level);
            self.linear(&words, at, true)?;
            to(self, r_level, true)?;
            match code {
                830 | 730 => {
                    let mut depth = r_level;
                    while depth > z_level + 1e-9 {
                        if code == 830 && depth < r_level {
                            to(self, depth + PECK_CLEARANCE_MM, true)?;
                        }
                        depth = (depth - q).max(z_level);
                        to(self, depth, false)?;
                        if depth > z_level + 1e-9 {
                            to(self, if code == 830 { r_level } else { depth + PECK_CLEARANCE_MM }, true)?;
                        }
                    }
                    to(self, r_level, true)?;
                }
                850 | 890 | 840 | 740 | 842 | 843 => {
                    to(self, z_level, false)?;
                    if code == 890 {
                        self.dwell_s += dwell;
                    }
                    to(self, r_level, false)?;
                }
                _ => {
                    // G81, G82, G86 and G76: feed down, rapid out.
                    if code == 760 {
                        self.warn(line, "G76 fine boring is replayed without its tool shift".into());
                    }
                    to(self, z_level, false)?;
                    if code == 820 {
                        self.dwell_s += dwell;
                    }
                    to(self, r_level, true)?;
                }
            }
            if self.retract_initial && initial > r_level {
                to(self, initial, true)?;
            }
        }
        Ok(())
    }

    fn dwell_seconds(&self, p: f64, point: bool) -> f64 {
        if matches!(self.dialect.as_str(), "fanuc" | "mitsubishi") && !point {
            p / 1000.
        } else {
            p
        }
    }

    fn set_setup(&mut self, line: usize, wcs: i64) -> Result<()> {
        if let Some(i) = self.setups.iter().position(|s| s.wcs == wcs) {
            self.setup = i;
            return Ok(());
        }
        if self.setups.len() == 1 {
            self.warn(line, format!("G{wcs} is not the work offset of the part's setup (G{}); the replay uses that setup", self.setups[0].wcs));
            return Ok(());
        }
        let offsets: Vec<String> = self.setups.iter().map(|s| format!("G{}", s.wcs)).collect();
        Err(format!("line {line}: G{wcs} is not the work offset of any setup ({})", offsets.join(", ")))
    }

    fn set_tcp(&mut self, line: usize, on: bool, word: &str) -> Result<()> {
        if on {
            if self.model == "xyz" {
                return Err(format!("line {line}: {word} enables TCP on a machine without rotary axes"));
            }
            if self.tcp_profile == "cam_axes" {
                return Err(format!(
                    "line {line}: {word} enables controller TCP, but the machine profile has none (tcp cam_axes); set the machine's TCP profile or post with machine angles"
                ));
            }
        }
        self.tcp = on;
        Ok(())
    }

    fn block(&mut self, b: &Block) -> Result<()> {
        let line = b.line;
        if let Some(end) = self.ended {
            if ['X', 'Y', 'Z', 'A', 'C'].iter().any(|&l| b.has(l)) {
                self.warn(line, format!("blocks after the program end at line {end} are not executed"));
            }
            return Ok(());
        }
        self.blocks += 1;
        if self.frame_block(b)? {
            return Ok(());
        }
        const FATAL: &[&str] = &[
            "CYCLE800", "TRANS", "ATRANS", "ROT", "AROT", "SCALE", "ASCALE", "MIRROR", "AMIRROR", "MCALL", "CALL", "PCALL",
            "GOTO", "GOTOF", "GOTOB", "GOTOC", "IF", "WHILE", "FOR", "REPEAT", "LOOP", "DEF", "PROC", "TRACYL", "TRANSMIT",
            "SUB", "ENDSUB", "RETURN", "DO", "END", "ELSE", "ENDIF", "ENDWHILE", "CUT3DC", "CUT3DF", "ORIVECT", "ORIEULER",
            "ORIRPY", "ORICONCW", "ORICONCCW",
        ];
        for k in &b.keywords {
            if FATAL.contains(&k.as_str()) || (k.starts_with("CYCLE") && k != "CYCLE832") || k.starts_with("POCKET") || k.starts_with("SLOT") {
                return Err(format!("line {line}: {k} is not interpreted; post the program as plain G0/G1/G2/G3 motion"));
            }
        }
        // Feed mode, feed, spindle speed and tool selection come first in a block.
        for g in b.codes('G') {
            match g {
                930 => self.feed_mode = FeedMode::InverseTime,
                940 => self.feed_mode = FeedMode::PerMinute,
                950 => self.feed_mode = FeedMode::PerRevolution,
                200 | 700 | 7000 => self.units = 25.4,
                210 | 710 | 7100 => self.units = 1.,
                _ => (),
            }
        }
        if let Some(f) = b.value('F') {
            if self.feed_mode != FeedMode::InverseTime {
                self.feed = f * self.units;
            }
        }
        if let Some(s) = b.value('S') {
            if !b.has_code('G', 40) {
                self.rpm = s.abs();
                if let Some(max) = self.max_rpm {
                    if self.rpm > max + 1e-9 {
                        self.finding(json!({"line": line, "kind": "spindle_over_limit", "rpm": self.rpm, "limit_rpm": max}));
                    }
                }
            }
        }
        if let Some(name) = &b.tool_name {
            let t = self.resolve_name(line, name)?;
            if self.tool_on_m6 { self.pending = Some(t) } else { self.tool = Some(t) }
        }
        if let Some(t) = b.value('T') {
            let slot = t.round() as i64;
            if slot <= 0 {
                self.warn(line, "T0 is ignored; the replay keeps the last tool's geometry".into());
            } else {
                let t = self.resolve_slot(line, slot)?;
                if self.tool_on_m6 { self.pending = Some(t) } else { self.tool = Some(t) }
            }
        }
        let mut end = false;
        for m in b.codes('M') {
            match m {
                60 => {
                    if let Some(t) = self.pending {
                        self.tool = Some(t);
                    } else if self.tool.is_none() {
                        self.warn(line, "M6 without a selected tool (T) is ignored".into());
                    }
                }
                30 => self.spindle = 1.,
                40 => self.spindle = -1.,
                50 | 190 => self.spindle = 0.,
                70 | 80 | 90 | 0 | 10 | 480 | 490 => (),
                4280 if self.tcp_profile == "linuxcnc_xyzac_trt" => self.set_tcp(line, true, "M428")?,
                4290 if self.tcp_profile == "linuxcnc_xyzac_trt" => self.set_tcp(line, false, "M429")?,
                1280 => self.set_tcp(line, true, "M128")?,
                1290 => self.set_tcp(line, false, "M129")?,
                20 | 300 => end = true,
                990 => {
                    self.warn(line, "M99 in the main program ends this replay".into());
                    end = true;
                }
                980 => return Err(format!("line {line}: unexpected unexpanded M98 call")),
                m if m % 10 == 0 && self.macros.contains(&(m / 10)) => (),
                m => self.warn(line, format!("M{} is not interpreted", fmt_code(m))),
            }
        }
        if b.keyword("TRAORI") {
            self.set_tcp(line, true, "TRAORI")?;
        }
        if b.keyword("TRAFOOF") {
            self.set_tcp(line, false, "TRAFOOF")?;
        }
        for k in &b.keywords {
            if !matches!(
                k.as_str(),
                "TRAORI" | "TRAFOOF" | "SUPA" | "ORIWKS" | "ORIMKS" | "ORIAXES" | "ORIAXESFR" | "SOFT" | "BRISK" | "FFWON" | "FFWOF" | "CFC"
                    | "CFTCP" | "CFIN" | "COMPCAD" | "COMPOF" | "COMPCURV" | "COMPSURF" | "STOPRE" | "MSG" | "WAITM" | "DIAMOF"
                    | "CYCLE832" | "SPATH" | "UPATH" | "G"
            ) {
                self.warn(line, format!("{k} is not interpreted"));
            }
        }
        // Modal groups, then the motion of the block.
        let mut motion_word = None;
        let mut non_modal = None;
        let mut cycle_word = None;
        for g in b.codes('G') {
            match g {
                0 => motion_word = Some(Motion::Rapid),
                10 => motion_word = Some(Motion::Linear),
                20 => motion_word = Some(Motion::Cw),
                30 => motion_word = Some(Motion::Ccw),
                40 => non_modal = Some(40),
                170 => self.plane = Plane::XY,
                180 => self.plane = Plane::ZX,
                190 => self.plane = Plane::YZ,
                400 => (),
                410 | 420 => return Err(format!("line {line}: incomplete compensation contour")),
                430 | 440 => self.length_comp = true,
                434 => {
                    self.set_tcp(line, true, "G43.4")?;
                    self.length_comp = true;
                }
                490 => {
                    if self.tcp {
                        self.set_tcp(line, false, "G49")?;
                    }
                    self.length_comp = false;
                }
                540 | 550 | 560 | 570 | 580 | 590 => self.set_setup(line, g / 10)?,
                // Siemens settable frames past G57: G505 and G506 hold work offsets 58 and 59.
                5050 | 5060 => self.set_setup(line, g / 10 - 447)?,
                5000 => self.warn(line, "G500 is ignored; the replay keeps the active setup".into()),
                280 | 300 | 530 | 520 | 920 | 100 => non_modal = Some(g),
                921 | 922 => self.local = [0.; 3],
                800 => {
                    self.cycle = None;
                }
                730 | 740 | 760 | 810 | 820 | 830 | 840 | 842 | 843 | 850 | 860 | 870 | 880 | 890 => cycle_word = Some(g),
                900 => self.absolute = true,
                910 => self.absolute = false,
                901 => self.arc_absolute = true,
                911 => self.arc_absolute = false,
                980 => self.retract_initial = true,
                990 => self.retract_initial = false,
                930 | 940 | 950 | 200 | 210 | 700 | 710 | 7000 | 7100 => (),
                // Path control, look-ahead, cancel codes and the like do not change the path.
                50 | 51 | 80 | 90 | 270 | 600 | 610 | 611 | 620 | 630 | 640 | 6410 | 6420 | 6430 | 6440 | 6450 | 150 | 131
                | 1130 | 500 | 501 | 690 | 970 | 110 => (),
                310 | 383 | 382 | 384 | 385 => {
                    self.warn(line, format!("probing move G{} is replayed as a feed move", fmt_code(g)));
                    motion_word = Some(Motion::Linear);
                }
                435 => return Err(format!("line {line}: G43.5 tool vector programming is not interpreted")),
                541 => return Err(format!("line {line}: extended work offsets (G54.1) have no setup; use G54 to G59")),
                680 | 682 | 683 | 684 | 160 | 510 | 511 | 71 | 1070 | 121 | 1120 | 412 | 422 | 650 | 660 | 670 | 330 | 120 | 130 => {
                    return Err(format!(
                        "line {line}: G{} changes the path in a way this replay does not interpret; post the program without it",
                        fmt_code(g)
                    ))
                }
                g => self.warn(line, format!("G{} is not interpreted", fmt_code(g))),
            }
        }
        if let Some(m) = motion_word {
            self.motion = Some(m);
            self.cycle = None;
        }
        let supa = b.keyword("SUPA");
        match non_modal {
            Some(40) => {
                let seconds = b.value('X').or(b.value('U')).or(b.value('F')).unwrap_or_else(|| {
                    b.get('P').map_or(0., |w| self.dwell_seconds(w.value, w.point))
                });
                self.dwell_s += seconds;
                return self.finish(end, line);
            }
            Some(100) => {
                self.warn(line, "G10 offset data is ignored; the replay uses the part's setups".into());
                return self.finish(end, line);
            }
            Some(920) | Some(520) => {
                let program = self.program_of(self.q);
                for (k, letter) in ['X', 'Y', 'Z'].into_iter().enumerate() {
                    if let Some(v) = b.value(letter) {
                        let v = v * self.units;
                        self.local[k] = if non_modal == Some(920) { self.local[k] + program[k] - v } else { v };
                    }
                }
                if b.has('A') || b.has('C') {
                    self.warn(line, "rotary axis offsets in G92/G52 are ignored".into());
                }
                return self.finish(end, line);
            }
            Some(280) | Some(300) => {
                if self.tcp {
                    return Err(format!("line {line}: reference return with TCP active"));
                }
                let (via, named) = self.target(b)?;
                if named {
                    self.linear(b, via, true)?;
                }
                let park: Q = std::array::from_fn(|k| num(&self.part["machine"]["park"][k]));
                let mut q = self.q;
                for (k, letter) in ['X', 'Y', 'Z', 'A', 'C'].into_iter().enumerate() {
                    if !named || b.has(letter) {
                        q[k] = park[k];
                    }
                }
                let t = self.rapid_time(self.q, q);
                let p = self.program_of(q);
                self.sample(line, q, p, true, 0., t, None)?;
                return self.finish(end, line);
            }
            _ => (),
        }
        if non_modal == Some(530) || supa {
            // Machine coordinates for this block only.
            if self.tcp {
                return Err(format!("line {line}: machine coordinates (G53) with TCP active"));
            }
            let mut q = self.q;
            let mut named = false;
            for (k, letter) in ['X', 'Y', 'Z', 'A', 'C'].into_iter().enumerate() {
                if let Some(v) = self.axis_word(b, letter, k)? {
                    q[k] = v;
                    named = true;
                }
            }
            if named {
                let rapid = self.motion != Some(Motion::Linear);
                let p = self.program_of(q);
                if rapid {
                    let t = self.rapid_time(self.q, q);
                    self.sample(line, q, p, true, 0., t, None)?;
                } else {
                    let length = dist3(&self.q, &q);
                    let (feed, t) = self.feed_time(b, length, 0.)?;
                    self.sample(line, q, p, false, feed, t, None)?;
                }
            }
            return self.finish(end, line);
        }
        if let Some(code) = cycle_word {
            match self.cycle.as_mut() {
                Some(c) => c.code = code,
                None => {
                    // G98 returns to the level the tool stands at as the cycles start.
                    let z = self.program_of(self.q)[2];
                    self.cycle = Some(Cycle { code, r: z, z, q: 0., p: 0., initial: z });
                }
            }
        }
        if self.cycle.is_some() && motion_word.is_none() {
            self.cycle_words(b);
            if b.has('X') || b.has('Y') || cycle_word.is_some() {
                self.drill(b)?;
            }
            return self.finish(end, line);
        }
        let (p, moved) = self.target(b)?;
        if moved {
            match self.motion {
                None => return Err(format!("line {line}: axis words without a motion mode (G0, G1, G2 or G3)")),
                Some(Motion::Rapid) => self.linear(b, p, true)?,
                Some(Motion::Linear) => self.linear(b, p, false)?,
                Some(m) => self.arc(b, p, m == Motion::Cw)?,
            }
        } else if matches!(motion_word, Some(Motion::Cw | Motion::Ccw)) && (b.has('I') || b.has('J') || b.has('K')) {
            // A full circle programmed with its center only.
            self.arc(b, p, motion_word == Some(Motion::Cw))?;
        }
        self.finish(end, line)
    }

    fn finish(&mut self, end: bool, line: usize) -> Result<()> {
        if end {
            self.ended = Some(line);
            self.spindle = 0.;
            if self.tcp {
                self.warn(line, "TCP was still active at the program end".into());
            }
        }
        Ok(())
    }
}

fn fmt_code(code: i64) -> String {
    if code % 10 == 0 {
        (code / 10).to_string()
    } else {
        format!("{}.{}", code / 10, code % 10)
    }
}

/* ---------- the replay ---------- */

struct Interpreted {
    trace: Vec<Value>,
    ops: Vec<Op>,
    setups: Vec<String>,
    tools: Vec<String>,
    warnings: Vec<Value>,
    findings: Vec<Value>,
    summary: Value,
}

fn interpret(part: &Value, nc: &str, input: &Value) -> Result<Interpreted> {
    let mut run = Run::new(part, input)?;
    let lines: Vec<&str> = nc.lines().collect();
    let total = lines.len();
    let (blocks, deleted) = program::read(&lines, &mut run)?;
    // A program with M6 changes tools there; one without changes them at the T word.
    run.tool_on_m6 = blocks.iter().any(|b| b.has_code('M', 60));
    if run.default_tool.is_none() {
        for b in &blocks {
            if let Some(name) = &b.tool_name {
                run.default_tool = Some(run.resolve_name(b.line, name)?);
                break;
            }
            if let Some(t) = b.value('T').filter(|t| *t >= 1.) {
                run.default_tool = Some(run.resolve_slot(b.line, t.round() as i64)?);
                break;
            }
        }
    }
    let count = blocks.len().max(1);
    let mut skip = 0;
    for (i, b) in blocks.iter().enumerate() {
        if i < skip {
            continue;
        }
        if i % 512 == 0 {
            methods::report_progress("readback", i as f64, count as f64);
        }
        if run.ended.is_none() && (b.has_code('G', 410) || b.has_code('G', 420)) {
            skip = i + run.contour(&blocks[i..])?;
        } else {
            run.block(b)?;
        }
    }
    methods::report_progress("readback", 1., 1.);
    if run.frame.is_some() {
        return Err(format!("line {total}: missing indexed frame cancellation"));
    }
    if run.ops.is_empty() {
        return Err("the G-code program has no motion".into());
    }
    if run.ended.is_none() {
        run.warn(total, "the program has no end (M2 or M30)".into());
    }
    if !run.length_comp && run.tool_on_m6 && matches!(run.dialect.as_str(), "fanuc" | "mitsubishi" | "linuxcnc") {
        run.warn(1, "the program never enables tool length compensation (G43); Z is read as the tool tip".into());
    }
    let warnings = run
        .warnings
        .iter()
        .map(|(message, line, count)| json!({"line": line, "message": message, "count": count}))
        .collect();
    let cut_mm: f64 = run.ops.iter().map(|o| o.cut_mm).sum();
    let rapid_mm: f64 = run.ops.iter().map(|o| o.rapid_mm).sum();
    let summary = json!({
        "lines": total, "blocks": run.blocks, "deleted_blocks": deleted, "samples": run.rows.len(),
        "dialect": run.dialect, "cut_mm": cut_mm, "rapid_mm": rapid_mm, "motion_s": run.elapsed, "dwell_s": run.dwell_s,
        "end_line": run.ended,
    });
    Ok(Interpreted {
        trace: run.rows,
        ops: run.ops,
        setups: run.setups.into_iter().map(|s| s.id).collect(),
        tools: run.tools.into_iter().map(|t| t.id).collect(),
        warnings,
        findings: run.findings,
        summary,
    })
}

/// Execute `input.nc` on `input.project`'s machine and run the checks a posted program gets.
fn prepare_replay(input: &Value) -> Result<Value> {
    let part = input.get("project").ok_or("missing project")?;
    let nc = input["nc"].as_str().ok_or("missing NC")?;
    crate::validate(&serde_json::from_str(crate::parts::SCHEMA).unwrap(), part, "$")?;
    let mut run = methods::progress_span(0.0, 0.3, || interpret(part, nc, input))?;
    let trace = Value::Array(std::mem::take(&mut run.trace));
    let mut ops_summary = Vec::new();
    let mut reports = Vec::new();
    for op in &mut run.ops {
        let coordinates = if op.rotary || op.tcp { "XYZAC" } else { "XYZ" };
        ops_summary.push(json!({
            "id": op.id, "tool": run.tools[op.tool], "setup": run.setups[op.setup], "first_line": op.first_line,
            "last_line": op.last_line, "cut_mm": op.cut_mm, "rapid_mm": op.rapid_mm, "cut_s": op.cut_s, "rapid_s": op.rapid_s,
            "coordinates": coordinates,
        }));
        reports.push(json!({
            "id": op.id, "setup": run.setups[op.setup], "tool": run.tools[op.tool],
            "job": {"method": "nc_program", "parameters": {}},
            "plan": {"coordinates": coordinates, "moves": std::mem::take(&mut op.moves), "nc_lines": [op.first_line, op.last_line]},
        }));
    }
    let operations = Value::Array(reports);
    // The enclosure check, in its verification mode: every overtravel and contact is listed.
    let mut checked = part.clone();
    if checked["machine"]["near_mm"].is_null() {
        checked["machine"]["near_mm"] = json!(0.0);
    }
    let twin_ops: Vec<Value> = operations
        .as_array()
        .unwrap()
        .iter()
        .map(|r| json!({"id": r["id"], "setup": r["setup"], "tool": r["tool"], "job": r["job"], "plan": {"coordinates": "NC"}}))
        .collect();
    let mut simulation = methods::progress_span(0.3, 0.55, || {
        methods::report_progress("audit", 0., 1.);
        let report = methods::workflow_owned("check_twin", vec![checked, json!(twin_ops), trace.clone()]);
        methods::report_progress("audit", 1., 1.);
        report
    })?;
    // The tool assembly against the workpiece, for operations without rotary motion.
    let flat: Vec<Value> = operations.as_array().unwrap().iter().filter(|r| r["plan"]["coordinates"] == "XYZ").cloned().collect();
    if !flat.is_empty() {
        let hits = methods::progress_span(0.55, 0.6, || crate::access::check(part, &json!(flat), &trace))?;
        simulation["issues"].as_array_mut().unwrap().extend(hits);
    }
    crate::spindle::audit(part, &operations, &trace, &mut simulation)?;
    crate::parts::external_audit(part, &trace, &mut simulation)?;
    #[allow(unused_mut)]
    let mut findings = std::mem::take(&mut run.findings);
    #[cfg(not(target_arch = "wasm32"))]
    match methods::progress_span(0.6, 0.8, || crate::zmap::verify_any(part, &operations, &trace)) {
        Ok(Some(stock)) => {
            if let Some(hit) = stock["rapid_into_stock"].as_object() {
                let sample = hit["sample"].as_u64().unwrap_or(0) as usize;
                findings.push(json!({"kind": "rapid_into_stock", "line": trace[sample]["nc_line"], "sample": sample, "op": hit["op"], "source": "z_map"}));
            }
            simulation["mesh_stock"] = stock;
        }
        Ok(None) => (),
        Err(error) => simulation["mesh_stock_error"] = json!(error),
    }
    let mut result = json!({"verification":"gcode_interpreter_replay","plan":{},
        "elapsed_motion_s":run.summary["motion_s"]});
    result["plan"]["operations"] = operations;
    result["plan"]["trace"] = trace;
    result["simulation"] = simulation;
    let mut gcode = run.summary;
    gcode["operations"] = Value::Array(ops_summary);
    gcode["warnings"] = json!(run.warnings);
    gcode["findings"] = Value::Array(findings);
    result["gcode"] = gcode;
    Ok(result)
}

pub fn replay(input: &Value) -> Result<Value> {
    let part = input.get("project").ok_or("missing project")?;
    let mut result = crate::preview_cache::prepared("gcode", Some(input), || prepare_replay(input))?;
    let mut findings = result["gcode"]["findings"].take();
    let findings = findings.as_array_mut().ok_or("invalid findings")?;
    methods::report_progress("milling-stock", 0., 1.);
    let stock = methods::progress_span(0.8, 1.0, || {
        let display = crate::milling_stock::preview_part(part, input)?;
        crate::milling_stock::replay_all(&display, &result["plan"]["operations"], &result["plan"]["trace"])
    });
    match stock {
        Ok(stock) => {
            let rows = result["plan"]["trace"].as_array().unwrap();
            if let Some(&sample) = stock["rapid_samples"].as_array().and_then(|s| s.first()).and_then(|s| s.as_u64()).as_ref() {
                let row = &rows[sample as usize];
                findings.push(json!({"kind": "rapid_into_stock", "line": row["nc_line"], "sample": sample, "op": row["op"], "source": "voxels"}));
            }
            if let Some(events) = stock["events"].as_array() {
                if let Some(sample) = events.iter().filter_map(|e| e[0].as_u64()).find(|&s| num(&rows[s as usize]["spindle_rpm"]) == 0.) {
                    let row = &rows[sample as usize];
                    findings.push(json!({"kind": "spindle_stopped", "line": row["nc_line"], "sample": sample, "op": row["op"]}));
                }
            }
            result["milling_replay"] = stock;
        }
        Err(error) => result["milling_replay_error"] = json!(error),
    }
    methods::report_progress("milling-stock", 1., 1.);
    result["gcode"]["findings"] = Value::Array(std::mem::take(findings));
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn words_comments_and_siemens_forms_are_read() {
        let Lexed::Block(b) = lex(3, "N10 G01 X1.5 y-2 (note) Z=IC(3) CR=4 ; tail").unwrap() else { panic!() };
        assert_eq!(b.value('N'), Some(10.));
        assert_eq!(b.codes('G'), vec![10]);
        assert_eq!(b.value('Y'), Some(-2.));
        assert!(!b.get('Y').unwrap().point);
        assert_eq!(b.get('Z').unwrap().incremental, Some(true));
        assert_eq!(b.value('R'), Some(4.));
        assert!(matches!(lex(1, "/G0 X1").unwrap(), Lexed::Deleted));
        // The program reader resolves assignments before lexing a motion block.
        assert_eq!(lex(2, "#100=5").unwrap_err(), "line 2: unexpected macro or expression in this block");
        assert_eq!(lex(3, "G1 X#100").unwrap_err(), "line 3: X has no numeric value");
        assert!(lex(2, "R1=5").unwrap_err().contains("parameter assignments"));
        let Lexed::Block(b) = lex(4, "T=\"Mill 6\" G43.4 H1 TRAORI CYCLE800(1,2)").unwrap() else { panic!() };
        assert_eq!(b.tool_name.as_deref(), Some("Mill 6"));
        assert_eq!(b.codes('G'), vec![434]);
        assert_eq!(b.keywords, vec!["TRAORI", "CYCLE800"]);
        assert_eq!(b.swivel.as_deref(), Some("1,2"));
    }

    #[test]
    fn the_tcp_transform_round_trips() {
        let pivot = [10., -5., 30.];
        let origin = [1., 2., 3.];
        let p = [12., 7., -4., 35., -120.];
        let q = machine_pose(p, pivot, origin);
        let back = work_pose(q, pivot, origin);
        for k in 0..5 {
            assert!((back[k] - p[k]).abs() < 1e-9);
        }
    }
}
