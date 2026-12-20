//! Toolpaths of the lathe operations, as moves of each tool's reference point (the nose centre,
//! the left corner centre of a grooving insert, the tip centre of a thread insert, the point of a
//! drill) in part coordinates (z, radius).
//!
//! Turning works in a frame where the material lies below the profile: x as is for outside
//! diameters, x negated for bores. In that frame the reference point must stay on or above the
//! envelope of the reachable profile dilated by the tool radius plus allowance (geom.rs).

use super::geom::*;
use super::tools::{Kind, Side, Tool};
use serde_json::{json, Value};
#[path = "profile_cycle.rs"]
pub(super) mod profile_cycle;

type R<T> = Result<T, String>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MoveKind {
    Rapid,
    Feed,
    /// Spindle-synchronised: the feed is the lead per revolution.
    Thread,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Speed {
    /// Constant surface speed in m/min at the reference point's radius.
    Css(f64),
    Rpm(f64),
}

#[derive(Clone, Copy, Debug)]
pub struct Move {
    pub kind: MoveKind,
    pub seg: Seg,
    /// mm per revolution: the feed, or the lead of a thread.
    pub feed: f64,
    pub speed: Speed,
}

/// The job geometry shared by all operations, in part coordinates.
pub struct Part {
    pub od: Vec<Seg>,
    pub id: Vec<Seg>,
    pub stock_r: f64,
    pub bore_r: f64,
    /// z of the raw stock's front face and of its far end.
    pub front: f64,
    pub back: f64,
    /// The jaw face: tools stay in front of it.
    pub chuck_z: f64,
    pub home: P,
    pub max_rpm: f64,
}

pub struct Plan {
    pub moves: Vec<Move>,
    pub warnings: Vec<String>,
    /// Profile spans the tool cannot reach: (z_hi, z_lo, depth).
    pub unreachable: Vec<(f64, f64, f64)>,
}

fn num(v: &Value, key: &str, default: f64) -> R<f64> {
    match v.get(key) {
        Some(x) => x.as_f64().filter(|x| x.is_finite()).ok_or_else(|| format!("{key} must be a number")),
        None => Ok(default),
    }
}
fn req(v: &Value, key: &str) -> R<f64> {
    v.get(key).and_then(Value::as_f64).filter(|x| x.is_finite()).ok_or_else(|| format!("missing {key}"))
}
fn opt(v: &Value, key: &str) -> Option<f64> {
    v.get(key).and_then(Value::as_f64).filter(|x| x.is_finite())
}

fn speed(op: &Value, part: &Part, vc: f64) -> Speed {
    match opt(op, "rpm") {
        Some(n) => Speed::Rpm(n.min(part.max_rpm)),
        None => Speed::Css(num(op, "css_m_min", vc).unwrap_or(vc)),
    }
}

/// Spindle speed at radius x.
pub fn rpm(speed: Speed, x: f64, max_rpm: f64) -> f64 {
    match speed {
        Speed::Rpm(n) => n.min(max_rpm),
        Speed::Css(vc) => (1000.0 * vc / (2.0 * std::f64::consts::PI * x.abs().max(1e-6))).min(max_rpm),
    }
}

/// Maps between part coordinates and the turning frame of a side.
#[derive(Clone, Copy)]
struct Frame(Side);

impl Frame {
    fn to(&self, p: P) -> P {
        if self.0 == Side::Id { [p[0], -p[1]] } else { p }
    }
    fn seg(&self, s: &Seg) -> Seg {
        s.map(|p| self.to(p), self.0 == Side::Id)
    }
}

struct Path {
    frame: Frame,
    moves: Vec<Move>,
    at: P,
    speed: Speed,
}

impl Path {
    fn new(frame: Frame, home: P, speed: Speed) -> Self {
        Path { frame, moves: Vec::new(), at: frame.to(home), speed }
    }
    fn push(&mut self, kind: MoveKind, seg: Seg, feed: f64) {
        self.moves.push(Move { kind, seg: self.frame.seg(&seg), feed, speed: self.speed });
        self.at = seg.end();
    }
    fn rapid(&mut self, p: P) {
        if dist(self.at, p) > 1e-9 {
            self.push(MoveKind::Rapid, Seg::Line { a: self.at, b: p }, 0.0);
        }
    }
    fn feed(&mut self, p: P, f: f64) {
        if dist(self.at, p) > 1e-9 {
            self.push(MoveKind::Feed, Seg::Line { a: self.at, b: p }, f);
        }
    }
    fn segs(&mut self, segs: &[Seg], f: f64) {
        for s in merged(segs) {
            self.feed(s.start(), f);
            if s.length() > 1e-7 {
                self.push(MoveKind::Feed, s, f);
            }
        }
    }
    fn thread(&mut self, p: P, lead: f64) {
        if dist(self.at, p) > 1e-9 {
            self.push(MoveKind::Thread, Seg::Line { a: self.at, b: p }, lead);
        }
    }
    /// From the tool change position to (z, x) in the frame: along z at the home radius first, so
    /// a bore is entered from in front of the part.
    fn approach(&mut self, home: P, z: f64, x: f64) {
        let h = self.frame.to(home);
        self.rapid([z, h[1]]);
        self.rapid([z, x]);
    }
    fn leave(&mut self, home: P, z: f64) {
        let h = self.frame.to(home);
        let at = self.at;
        self.rapid([z.max(at[0]), at[1]]);
        self.rapid([z.max(at[0]), h[1]]);
        self.rapid(h);
    }
}

/// Consecutive collinear lines joined, and slivers shorter than 1e-7 mm dropped (the next
/// element starts where they ended).
fn merged(segs: &[Seg]) -> Vec<Seg> {
    let mut out: Vec<Seg> = Vec::new();
    for s in segs {
        if s.length() <= 1e-7 {
            if let Some(Seg::Line { b, .. }) = out.last_mut() {
                *b = s.end();
            }
            continue;
        }
        if let (Some(Seg::Line { a, b }), Seg::Line { a: p, b: q }) = (out.last_mut(), *s) {
            let (u, v) = (sub(*b, *a), sub(q, p));
            if dist(*b, p) < 1e-9 && cross(u, v).abs() <= 1e-9 * norm(u) * norm(v) && dot(u, v) > 0.0 {
                *b = q;
                continue;
            }
        }
        out.push(*s);
    }
    out
}

/// The part of a chain with z in [lo, hi], cutting elements at the bounds.
pub fn clip(chain: &[Seg], lo: f64, hi: f64) -> Vec<Seg> {
    let mut out = Vec::new();
    for e in chain {
        for part in split_at_vertical(e) {
            let (za, zb) = (part.start()[0], part.end()[0]);
            let (top, bot) = (za.max(zb), za.min(zb));
            if bot >= hi - 1e-12 && top > hi || top <= lo + 1e-12 && bot < lo {
                if !(top - bot < 1e-12 && top >= lo && top <= hi) {
                    continue;
                }
            }
            let param = |z: f64| -> f64 {
                if (zb - za).abs() < 1e-15 {
                    return 0.0;
                }
                let (mut a, mut b) = (0.0, 1.0);
                if let Seg::Line { .. } = part {
                    return ((z - za) / (zb - za)).clamp(0.0, 1.0);
                }
                for _ in 0..80 {
                    let m = 0.5 * (a + b);
                    if (part.at(m)[0] - z) * (zb - za) < 0.0 {
                        a = m;
                    } else {
                        b = m;
                    }
                }
                0.5 * (a + b)
            };
            let t0 = if za > hi { param(hi) } else if za < lo { param(lo) } else { 0.0 };
            let t1 = if zb < lo { param(lo) } else if zb > hi { param(hi) } else { 1.0 };
            if t1 - t0 < 1e-12 && (za - zb).abs() > 1e-12 {
                continue;
            }
            let (a, b) = (part.at(t0), part.at(t1));
            out.push(match part {
                Seg::Line { .. } => Seg::Line { a, b },
                Seg::Arc { c, r, ccw, .. } => Seg::Arc { a, b, c, r, ccw },
            });
        }
    }
    out
}

/// The side's profile in the turning frame, run on level for `overrun` past its last point off
/// the axis (into the stock that is parted off or stays in the jaws, so the last edge is
/// finished), then closed by a wall up to `wall` above the stock, so the tool cannot cut further.
fn frame_chain(part: &Part, side: Side, shift: P, wall: f64, overrun: f64) -> R<Vec<Seg>> {
    let frame = Frame(side);
    let base = if side == Side::Od { &part.od } else { &part.id };
    if base.is_empty() {
        return Err(format!("the part has no {} profile", if side == Side::Od { "outside" } else { "bore" }));
    }
    let mut chain: Vec<Seg> = base.iter().map(|s| frame.seg(s).map(|p| add(p, shift), false)).collect();
    let mut last = chain.last().unwrap().end();
    if overrun > 1e-9 && last[1].abs() > 1e-9 {
        chain.push(Seg::Line { a: last, b: [last[0] - overrun, last[1]] });
        last = [last[0] - overrun, last[1]];
    }
    if last[1] < wall {
        chain.push(Seg::Line { a: last, b: [last[0], wall] });
    }
    Ok(chain)
}

/// How far turning runs past the profile's last point: enough for the nose to finish the last
/// edge where the stock goes on beyond the part (the outside, or a bore through to the part's
/// end), short of the jaws.
fn overrun(part: &Part, side: Side, op: &Value, r: f64, allow: f64, clr: f64, warnings: &mut Vec<String>) -> R<f64> {
    let (base, end_z) = match side {
        Side::Od => (&part.od, part.od.last().map(|s| s.end()[0])),
        Side::Id => (&part.id, part.id.last().map(|s| s.end()[0])),
    };
    let Some(end) = base.last().map(|s| s.end()) else { return Ok(0.0) };
    let through = side == Side::Od || part.od.last().is_some_and(|s| (s.end()[0] - end[0]).abs() < 1e-6);
    let want = if end[1] > 1e-9 && through { r + allow + 0.2 } else { 0.0 };
    let want = num(op, "overrun_mm", want)?;
    let room = end_z.unwrap_or(0.0) + allow - part.chuck_z - clr;
    if want > room {
        let got = room.max(0.0);
        if got < r + allow - 1e-9 && end[1] > 1e-9 {
            warnings.push(format!("the profile ends {:.3} mm from the jaws; its last {:.3} mm cannot be finished", end[0] - part.chuck_z, r + allow - got));
        }
        return Ok(got);
    }
    Ok(want)
}

fn envelope(elements: &[Seg], d: f64) -> Envelope {
    Envelope::new(upper_envelope(&dilate(elements, d)), f64::INFINITY, f64::NEG_INFINITY)
}

/// The stock surface the tool comes from, in the frame: the outside diameter, or the bore.
fn frame_top(part: &Part, side: Side, op: &Value) -> R<f64> {
    Ok(match side {
        Side::Od => part.stock_r,
        Side::Id => {
            let bore = opt(op, "start_bore_d_mm").map(|d| d / 2.0).unwrap_or(part.bore_r);
            if bore <= 0.0 {
                return Err("boring needs a bore: give the stock an id_mm or the operation a start_bore_d_mm after drilling".into());
            }
            -bore
        }
    })
}

fn check_turn(tool: &Tool, side: Side) -> R<()> {
    if tool.kind != Kind::Turn {
        return Err(format!("tool {} is not a turning tool", tool.id));
    }
    if tool.side != side {
        return Err(format!("tool {} cuts the {} but the operation turns the {}", tool.id, side_name(tool.side), side_name(side)));
    }
    Ok(())
}

fn side_name(s: Side) -> &'static str {
    if s == Side::Od { "outside" } else { "bore" }
}

/// Turning: roughing passes along -z ("rough") or one contour pass ("finish").
pub fn turn(part: &Part, tool: &Tool, op: &Value, side: Side, finish: bool) -> R<Plan> {
    check_turn(tool, side)?;
    let frame = Frame(side);
    let top = frame_top(part, side, op)?;
    let r = tool.radius;
    let clr = num(op, "clearance_mm", 1.0)?;
    let allow = num(op, "allowance_mm", if finish { 0.0 } else { 0.2 })?;
    let shift = [num(op, "allowance_z_mm", 0.0)?, num(op, "allowance_x_mm", 0.0)?];
    let wall = top + r + allow + clr + 1.0;
    let mut warnings = Vec::new();
    let run = overrun(part, side, op, r, allow, clr, &mut warnings)?;
    let chain = frame_chain(part, side, shift, wall, run)?;
    let reach = shadow(&chain, tool.minor_deg, tool.major_deg);
    let unreachable: Vec<(f64, f64, f64)> = gaps(&reach, &chain, 1e-4);
    let env = envelope(&reach, r + allow);
    for g in &unreachable {
        warnings.push(format!(
            "tool {} cannot reach the profile between z {:.3} and {:.3} (up to {:.3} mm deep); finish it with a grooving or other tool",
            tool.id, g.0, g.1, g.2
        ));
    }
    let x_top = top + r;
    let x_safe = x_top + clr;
    let z_open = part.front + r + allow + clr;
    let z_hi = opt(op, "z_from_mm").map_or(z_open, |z| z.min(z_open));
    let (dom_lo, dom_hi) = env.domain();
    let z_lo = opt(op, "z_to_mm").map_or(dom_lo - 1.0, |z| z.max(part.chuck_z + r + clr));
    if z_hi <= z_lo {
        return Err("the operation's z range is empty".into());
    }
    let mut path = Path::new(frame, part.home, speed(op, part, if finish { 220.0 } else { 180.0 }));
    if finish {
        let f = num(op, "feed_mm_rev", 0.1)?;
        let first = chain[0].start();
        let floor = if z_hi >= z_open - 1e-9 { first[1] } else { f64::NEG_INFINITY };
        let (segs, _) = env.follow(z_hi, z_lo, floor, x_safe);
        if segs.is_empty() {
            return Err("nothing to finish in the operation's z range".into());
        }
        let start = segs[0].start();
        path.approach(part.home, z_hi, x_safe);
        if tool.left {
            let rev: Vec<_> = segs.iter().rev().map(Seg::reversed).collect();
            path.rapid([rev[0].start()[0], x_safe]);
            path.segs(&rev, f);
            path.feed([path.at[0], x_safe], f);
            path.leave(part.home, z_open);
            return Ok(Plan { moves: path.moves, warnings, unreachable });
        }
        if z_hi >= z_open - 1e-9 {
            // In front of the part: straight to the start.
            path.rapid(start);
        } else {
            path.rapid([z_hi, start[1] + clr]);
        }
        path.segs(&segs, f);
        let end = path.at;
        path.feed([end[0] + clr, end[1] + clr], f);
        path.rapid([path.at[0], x_safe.max(path.at[1])]);
        path.leave(part.home, z_open);
        return Ok(Plan { moves: path.moves, warnings, unreachable });
    }
    let doc = num(op, "doc_mm", 2.0)?;
    let retract = num(op, "retract_mm", 0.5)?;
    let f = num(op, "feed_mm_rev", 0.25)?;
    if !(doc > 0.0 && retract > 0.0) {
        return Err("depth of cut and retract must be positive".into());
    }
    // In front of the profile nothing bounds the tool; the deepest level is set by the profile.
    let fmin = if z_lo.max(dom_lo) < z_hi.min(dom_hi) { env.min_over(z_lo.max(dom_lo), z_hi.min(dom_hi)) } else { x_top };
    if !fmin.is_finite() || fmin >= x_top - 1e-9 {
        warnings.push("no stock above the profile in the operation's range".into());
        return Ok(Plan { moves: vec![], warnings, unreachable });
    }
    let n = ((x_top - fmin) / doc - 1e-9).ceil().max(1.0) as usize;
    let levels: Vec<f64> = (0..=n).map(|k| x_top - (x_top - fmin) * k as f64 / n as f64).collect();
    path.approach(part.home, z_hi, x_safe);
    for k in 1..=n {
        let (x_c, prev) = (levels[k], levels[k - 1]);
        let zones = env.below(prev - 1e-9, z_hi, z_lo);
        for (i, &(zh, zl)) in zones.iter().enumerate() {
            if tool.left {
                let (segs, _) = env.follow(zh, zl.max(z_lo), x_c, prev);
                let rev: Vec<_> = segs.iter().rev().map(Seg::reversed).collect();
                if let Some(first) = rev.first() {
                    path.rapid([first.start()[0], x_safe]);
                    path.segs(&rev, f);
                    path.feed([path.at[0], path.at[1] + retract], f);
                    path.rapid([path.at[0], x_safe]);
                }
                continue;
            }
            let open = i == 0 && zh >= z_hi - 1e-9;
            if open {
                path.rapid([zh, path.at[1].max(x_c)]);
                path.rapid([zh, x_c]);
            } else {
                path.rapid([path.at[0], x_safe]);
                path.rapid([zh, x_safe]);
                path.rapid([zh, prev + retract]);
                path.feed([zh, env.at(zh).min(prev).max(x_c)], f);
            }
            let (segs, _) = env.follow(zh, zl.max(z_lo), x_c, prev);
            path.segs(&segs, f);
            let e = path.at;
            path.feed([e[0] + retract, e[1] + retract], f);
            if open {
                path.rapid([zh, path.at[1]]);
            } else {
                path.rapid([path.at[0], x_safe]);
            }
        }
    }
    path.rapid([path.at[0], x_safe]);
    path.leave(part.home, z_open);
    Ok(Plan { moves: path.moves, warnings, unreachable })
}

/// Facing passes across the front at constant z, toward the axis.
pub fn face(part: &Part, tool: &Tool, op: &Value) -> R<Plan> {
    if tool.kind != Kind::Turn || tool.side != Side::Od {
        return Err(format!("facing needs an outside turning tool; {} is not one", tool.id));
    }
    let r = tool.radius;
    let z_target = num(op, "z_mm", 0.0)?;
    let allow = num(op, "allowance_mm", 0.0)?;
    let doc = num(op, "doc_mm", 1.0)?;
    let clr = num(op, "clearance_mm", 1.0)?;
    let retract = num(op, "retract_mm", 0.5)?;
    let f = num(op, "feed_mm_rev", 0.2)?;
    let f_fin = num(op, "finish_feed_mm_rev", f * 0.5)?;
    let past = num(op, "past_center_mm", 0.2)?;
    let x_end = match opt(op, "x_end_mm") {
        Some(d) => d / 2.0,
        None if part.bore_r > 0.0 => part.bore_r - r - past,
        None => -past,
    };
    let x_safe = part.stock_r + r + clr;
    let rough_to = z_target + allow;
    let total = part.front - rough_to;
    let mut levels: Vec<(f64, f64)> = Vec::new();
    if total > 1e-9 {
        let n = (total / doc - 1e-9).ceil().max(1.0) as usize;
        for k in 1..=n {
            levels.push((part.front - total * k as f64 / n as f64, f));
        }
    }
    if allow > 1e-9 {
        levels.push((z_target, f_fin));
    }
    let mut warnings = Vec::new();
    if levels.is_empty() {
        warnings.push("the front face is already at size".into());
    }
    let frame = Frame(Side::Od);
    let mut path = Path::new(frame, part.home, speed(op, part, 200.0));
    path.approach(part.home, part.front + r + clr, x_safe);
    for (z, feed) in levels {
        let zc = z + r;
        path.rapid([path.at[0], x_safe]);
        path.rapid([zc, x_safe]);
        path.feed([zc, x_end], feed);
        path.feed([zc + retract, x_end], feed);
        path.rapid([zc + retract, x_safe]);
    }
    path.leave(part.home, part.front + r + clr);
    Ok(Plan { moves: path.moves, warnings, unreachable: vec![] })
}

/// The window maximum of a chain for a flat-bottomed insert spanning `span` to the right of its
/// reference: the chain, the chain moved by -span, and each vertex and arc top held flat over
/// the span. Its dilation by the corner radius is the insert's configuration obstacle.
fn window(chain: &[Seg], span: f64) -> Vec<Seg> {
    let mut out: Vec<Seg> = Vec::new();
    for e in chain {
        out.push(*e);
        out.push(e.map(|p| [p[0] - span, p[1]], false));
        for v in [e.start(), e.end()] {
            out.push(Seg::Line { a: [v[0] - span, v[1]], b: v });
        }
        if let Seg::Arc { c, r, .. } = *e {
            for part in split_at_vertical(e) {
                let (a, b) = (part.start(), part.end());
                let mid = part.at(0.5);
                let (zl, zh) = (a[0].min(b[0]), a[0].max(b[0]));
                if mid[1] > c[1] && c[0] > zl && c[0] < zh {
                    let top = [c[0], c[1] + r];
                    out.push(Seg::Line { a: [top[0] - span, top[1]], b: top });
                }
            }
        }
    }
    out
}

/// Grooving the profile between z_to and z_from (the insert's edges stay inside), or parting off.
pub fn groove(part: &Part, tool: &Tool, op: &Value, side: Side) -> R<Plan> {
    if tool.kind != Kind::Groove {
        return Err(format!("tool {} is not a grooving tool", tool.id));
    }
    if tool.side != side {
        return Err(format!("tool {} grooves the {}, not the {}", tool.id, side_name(tool.side), side_name(side)));
    }
    let frame = Frame(side);
    let top = frame_top(part, side, op)?;
    let (r, span, w) = (tool.radius, tool.span, tool.width);
    let z_from = req(op, "z_from_mm")?;
    let z_to = req(op, "z_to_mm")?;
    let finish = op.get("finish").and_then(Value::as_bool).unwrap_or(true);
    let allow = num(op, "allowance_mm", if finish { 0.1 } else { 0.0 })?;
    let step = num(op, "step_ratio", 0.8)? * w;
    let peck = num(op, "peck_mm", 0.0)?;
    let clr = num(op, "clearance_mm", 1.0)?;
    let f = num(op, "feed_mm_rev", 0.05)?;
    let z_hi = z_from - span - r;
    let z_lo = z_to + r;
    if z_hi < z_lo - 1e-9 {
        return Err(format!("the groove from z {z_to} to {z_from} is narrower than the {w} mm insert"));
    }
    let wall = top + r + allow + clr + 1.0;
    let full = frame_chain(part, side, [0.0, 0.0], wall, 0.0)?;
    let mut chain = clip(&full, z_to, z_from);
    if chain.is_empty() {
        return Err("the groove range misses the profile".into());
    }
    let (a, b) = (chain[0].start(), chain.last().unwrap().end());
    chain.insert(0, Seg::Line { a: [a[0], wall], b: a });
    chain.push(Seg::Line { a: b, b: [b[0], wall] });
    let win = window(&chain, span);
    let env_r = envelope(&win, r + allow);
    let env_f = envelope(&win, r);
    let x_safe = top + r + clr;
    let deepest = env_f.min_over(z_lo, z_hi) - r;
    if top - deepest > tool.max_depth + 1e-9 {
        return Err(format!("the groove is {:.3} mm deep; tool {} reaches {:.3} mm", top - deepest, tool.id, tool.max_depth));
    }
    let mut path = Path::new(frame, part.home, speed(op, part, 120.0));
    path.approach(part.home, part.front + r + clr, x_safe);
    let n = ((z_hi - z_lo) / step.max(1e-6) - 1e-9).ceil().max(0.0) as usize;
    for i in 0..=n {
        let z = if n == 0 { z_hi } else { z_hi - (z_hi - z_lo) * i as f64 / n as f64 };
        let bottom = env_r.at(z);
        if bottom >= x_top_of(top, r) - 1e-9 {
            continue;
        }
        path.rapid([path.at[0], x_safe]);
        path.rapid([z, x_safe]);
        if peck > 0.0 {
            let mut x = x_top_of(top, r);
            path.rapid([z, x + 0.2]);
            while x - peck > bottom + 1e-9 {
                x -= peck;
                path.feed([z, x], f);
                path.rapid([z, x + 0.5]);
                path.rapid([z, x + 0.05]);
            }
        }
        path.feed([z, bottom], f);
        path.rapid([z, x_safe]);
    }
    if finish {
        let (segs, _) = env_f.follow(z_hi, z_lo, f64::NEG_INFINITY, x_safe);
        if let Some(s0) = segs.first() {
            path.rapid([path.at[0], x_safe]);
            path.rapid([z_hi, x_safe]);
            path.feed(s0.start(), f);
            path.segs(&segs, f);
            path.feed([path.at[0], x_safe], f);
        }
    }
    path.rapid([path.at[0], x_safe]);
    path.leave(part.home, part.front + r + clr);
    Ok(Plan { moves: path.moves, warnings: vec![], unreachable: vec![] })
}

fn x_top_of(top: f64, r: f64) -> f64 {
    top + r
}

/// Parting off at z: the insert's right edge on the finished part's back face.
pub fn part_off(part: &Part, tool: &Tool, op: &Value) -> R<Plan> {
    if tool.kind != Kind::Groove || tool.side != Side::Od {
        return Err(format!("parting needs an outside grooving tool; {} is not one", tool.id));
    }
    let (r, span) = (tool.radius, tool.span);
    let z = req(op, "z_mm")?;
    let clr = num(op, "clearance_mm", 1.0)?;
    let f = num(op, "feed_mm_rev", 0.05)?;
    let ratio = num(op, "slow_feed_ratio", 0.5)?;
    let slow_r = num(op, "slow_d_mm", 6.0)? / 2.0;
    let x_end = num(op, "x_end_mm", -0.2)? / 2.0 + r;
    let zr = z - span - r;
    if zr - r < part.chuck_z + clr {
        return Err(format!("parting at z {z} reaches the jaws at z {}", part.chuck_z));
    }
    if part.stock_r - (x_end - r) > tool.max_depth + 1e-9 {
        return Err(format!("parting is {:.3} mm deep; tool {} reaches {:.3} mm", part.stock_r - x_end + r, tool.id, tool.max_depth));
    }
    let x_safe = part.stock_r + r + clr;
    let mut path = Path::new(Frame(Side::Od), part.home, speed(op, part, 100.0));
    path.approach(part.home, zr, x_safe);
    let slow = (slow_r + r).max(x_end);
    path.feed([zr, slow], f);
    path.feed([zr, x_end], f * ratio);
    path.rapid([zr, x_safe]);
    path.leave(part.home, part.front + r + clr);
    Ok(Plan { moves: path.moves, warnings: vec![], unreachable: vec![] })
}

/// Pass depths for a thread: constant chip area (depth growing with the square root of the pass
/// number), never less than `min` per pass, ending at `depth`, then spring passes.
pub fn thread_depths(depth: f64, first: f64, min: f64, spring: usize) -> Vec<f64> {
    thread_depths_limited(depth, first, min, spring, usize::MAX)
        .expect("an unbounded pass list cannot exceed usize::MAX")
}

fn thread_depths_limited(depth: f64, first: f64, min: f64, spring: usize, limit: usize) -> R<Vec<f64>> {
    let mut out = Vec::new();
    let mut d = 0.0;
    let mut k = 1.0;
    while d < depth - 1e-9 {
        if out.len() >= limit {
            return Err(format!("thread exceeds {limit} passes"));
        }
        let next = (first * f64::sqrt(k)).max(d + min).min(depth);
        out.push(next);
        d = next;
        k += 1.0;
    }
    for _ in 0..spring {
        out.push(depth);
    }
    Ok(out)
}

/// Single-point threading: passes from z_start to z_end synchronised to the spindle.
pub fn thread(part: &Part, tool: &Tool, op: &Value, side: Side) -> R<Plan> {
    if tool.kind != Kind::Thread || tool.side != side {
        return Err(format!("tool {} is not a {} thread tool", tool.id, side_name(side)));
    }
    let pitch = req(op, "pitch_mm")?;
    let starts = op["starts"].as_u64().unwrap_or(1).max(1) as usize;
    let d = req(op, "d_mm")?;
    let z_end = req(op, "z_end_mm")?;
    let z_start = num(op, "z_start_mm", part.front + 2.0 * pitch * starts as f64 + 1.0)?;
    let default_depth = if side == Side::Od { 0.61343 } else { 0.54127 } * pitch;
    let depth = num(op, "depth_mm", default_depth)?;
    let first = num(op, "first_depth_mm", depth / 4f64.sqrt() / 2.0)?;
    let min = num(op, "min_depth_mm", 0.02)?;
    let spring = op["spring_passes"].as_u64().unwrap_or(1) as usize;
    let infeed = op["infeed"].as_str().unwrap_or("flank");
    let angle = num(op, "infeed_angle_deg", tool.thread_angle / 2.0 - 0.5)?;
    let pullout = num(op, "pullout_mm", 0.0)?;
    let clr = num(op, "clearance_mm", 1.0)?;
    if !(pitch > 0.0 && depth > 0.0 && first > 0.0 && min > 0.0 && z_start > z_end) {
        return Err("thread needs a positive pitch, depth and first depth and z_start above z_end".into());
    }
    if z_start < part.front + tool.radius {
        return Err("the thread must start in front of the part".into());
    }
    let lead = pitch * starts as f64;
    let n = opt(op, "rpm").unwrap_or_else(|| 1000.0 * num(op, "css_m_min", 100.0).unwrap_or(100.0) / (std::f64::consts::PI * d)).min(part.max_rpm);
    let apex = tool.radius / (tool.thread_angle / 2.0).to_radians().sin();
    let (crest, s) = if side == Side::Od { (d / 2.0, -1.0) } else { (d / 2.0, 1.0) };
    let x_clear = if side == Side::Od { crest + clr } else { (crest - clr).max(0.0) };
    let cycle = op["use_g76"] == true;
    let depths = if cycle {
        thread_depths_limited(depth, first, min, spring, 4096)?
    } else {
        thread_depths(depth, first, min, spring)
    };
    if cycle && ((z_start - z_end) / lead + 2.) * depths.len() as f64 > 500_000. {
        return Err("G76 exceeds section budget".into());
    }
    let mut path = Path::new(Frame(Side::Od), part.home, Speed::Rpm(n));
    path.approach(part.home, z_start, x_clear);
    for i in 0..starts {
        let dz = i as f64 * pitch;
        for (k, &dk) in depths.iter().enumerate() {
            let shift = match infeed {
                "radial" => 0.0,
                "alternate" => (if k % 2 == 0 { 1.0 } else { -1.0 }) * (depth - dk) * angle.to_radians().tan(),
                _ => (depth - dk) * angle.to_radians().tan(),
            };
            let x = crest + s * dk - s * apex;
            let (zs, ze) = (z_start + dz + shift, z_end + shift);
            path.rapid([zs, x_clear]);
            path.rapid([zs, x]);
            if pullout > 0.0 {
                path.thread([ze + pullout, x], lead);
                path.thread([ze, x_clear], lead);
            } else {
                path.thread([ze, x], lead);
                path.rapid([ze, x_clear]);
            }
            path.rapid([zs, x_clear]);
        }
    }
    path.leave(part.home, z_start);
    let mut warnings = Vec::new();
    if depths.len() > 60 {
        warnings.push(format!("{} thread passes; raise first_depth_mm or min_depth_mm", depths.len()));
    }
    Ok(Plan { moves: path.moves, warnings, unreachable: vec![] })
}

/// Drilling on the spindle axis, with optional pecking back to the start.
pub fn drill(part: &Part, tool: &Tool, op: &Value) -> R<Plan> {
    if tool.kind != Kind::Drill {
        return Err(format!("tool {} is not a drill", tool.id));
    }
    let z_tip = match opt(op, "z_mm") {
        Some(z) => z,
        None => -req(op, "depth_mm")?,
    };
    let clr = num(op, "clearance_mm", 2.0)?;
    let peck = num(op, "peck_mm", 0.0)?;
    let f = num(op, "feed_mm_rev", 0.1)?;
    let z_r = part.front + clr;
    if part.front - z_tip > tool.max_depth + 1e-9 {
        return Err(format!("drilling {:.3} mm deep exceeds the {:.3} mm flute of {}", part.front - z_tip, tool.max_depth, tool.id));
    }
    let n = opt(op, "rpm").unwrap_or_else(|| 1000.0 * num(op, "css_m_min", 80.0).unwrap_or(80.0) / (std::f64::consts::PI * tool.diameter)).min(part.max_rpm);
    let mut path = Path::new(Frame(Side::Od), part.home, Speed::Rpm(n));
    path.approach(part.home, z_r, 0.0);
    if peck > 0.0 {
        let mut z = part.front;
        while z - peck > z_tip + 1e-9 {
            path.rapid([z + 0.5, 0.0]);
            z -= peck;
            path.feed([z, 0.0], f);
            path.rapid([z_r, 0.0]);
        }
        path.rapid([z + 0.5, 0.0]);
    }
    path.feed([z_tip, 0.0], f);
    path.rapid([z_r, 0.0]);
    path.leave(part.home, z_r);
    Ok(Plan { moves: path.moves, warnings: vec![], unreachable: vec![] })
}

/// Machining time of a move in minutes.
pub fn minutes(m: &Move, max_rpm: f64, rapid: f64, tip: P) -> f64 {
    let len = m.seg.length();
    if len < 1e-12 {
        return 0.0;
    }
    match m.kind {
        MoveKind::Rapid => len / rapid,
        MoveKind::Thread => len / (m.feed * rpm(m.speed, 1.0, max_rpm)).max(1e-9),
        MoveKind::Feed => {
            // Integrate over the move: the speed changes with radius under constant surface speed.
            let n = 16;
            (0..n)
                .map(|i| {
                    let p = m.seg.at((i as f64 + 0.5) / n as f64);
                    let x = (p[1] + tip[1]).abs();
                    len / n as f64 / (m.feed * rpm(m.speed, x, max_rpm)).max(1e-9)
                })
                .sum()
        }
    }
}

pub fn move_json(m: &Move) -> Value {
    let kind = match m.kind {
        MoveKind::Rapid => "rapid",
        MoveKind::Feed => "feed",
        MoveKind::Thread => "thread",
    };
    let mut v = match m.seg {
        Seg::Line { a, b } => json!({"kind": kind, "from": a, "to": b}),
        Seg::Arc { a, b, c, ccw, .. } => json!({"kind": kind, "from": a, "to": b, "center": c, "ccw": ccw}),
    };
    if m.kind != MoveKind::Rapid {
        v["feed_mm_rev"] = json!(m.feed);
    }
    v
}
