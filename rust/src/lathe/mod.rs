//! Two-axis lathe mode: turning profiles, inserts, toolpaths, simulation and posts for an XZ
//! lathe programmed in diameter. A lathe project has "kind": "lathe"; see
//! schemas/lathe.schema.json and docs/SDD.zh-TW.md (車床模式).

pub mod geom;
pub mod extract;
pub mod nc;
pub mod paths;
pub mod post;
pub mod sim;
pub mod tools;

use geom::*;
use paths::{Move, MoveKind, Part, Plan};
use serde_json::{json, Value};
use sim::{Region, Stock};
use tools::{Kind, Side, Tool};

type R<T> = Result<T, String>;

pub const SCHEMA: &str = include_str!("../../../schemas/lathe.schema.json");

/// A parsed lathe project.
pub struct Job {
    pub name: String,
    pub part: Part,
    pub tools: Vec<Tool>,
    pub ops: Vec<Value>,
    pub machine: Value,
    pub chuck_r: f64,
    pub chuck_len: f64,
    pub rapid: f64,
}

fn num(v: &Value, key: &str, default: f64) -> R<f64> {
    match v.get(key) {
        Some(x) => x.as_f64().filter(|x| x.is_finite()).ok_or_else(|| format!("{key} must be a number")),
        None => Ok(default),
    }
}

/// A profile from [z, diameter] points with an optional bulge on the element ending at each
/// point; z must not increase along it.
pub fn chain(points: &Value, what: &str) -> R<Vec<Seg>> {
    let Some(list) = points.as_array() else { return Ok(vec![]) };
    if list.len() == 1 {
        return Err(format!("{what} profile needs at least two points"));
    }
    let mut pts: Vec<(P, f64)> = Vec::new();
    for (i, p) in list.iter().enumerate() {
        let a = p.as_array().filter(|a| a.len() == 2 || a.len() == 3).ok_or_else(|| format!("{what} point {i} must be [z, diameter] or [z, diameter, bulge]"))?;
        let f = |k: usize| a[k].as_f64().filter(|x| x.is_finite()).ok_or_else(|| format!("{what} point {i} is not numeric"));
        let (z, d) = (f(0)?, f(1)?);
        let bulge = if a.len() == 3 { f(2)? } else { 0.0 };
        if d < 0.0 {
            return Err(format!("{what} point {i} has a negative diameter"));
        }
        pts.push(([z, d / 2.0], bulge));
    }
    let mut out = Vec::new();
    for i in 1..pts.len() {
        let s = from_bulge(pts[i - 1].0, pts[i].0, pts[i].1);
        if s.end()[0] > s.start()[0] + 1e-9 || split_at_vertical(&s).len() > 1 {
            return Err(format!("{what} profile turns back toward +z between points {} and {i}; profiles run from the front face toward the chuck", i - 1));
        }
        if let Seg::Arc { c, r, .. } = s {
            if c[1] - r < -1e-9 && split_at_vertical(&s).iter().any(|p| p.at(0.5)[1] < 0.0) {
                return Err(format!("{what} arc ending at point {i} crosses the spindle axis"));
            }
        }
        if s.length() > 1e-12 {
            out.push(s);
        }
    }
    Ok(out)
}

impl Job {
    pub fn parse(project: &Value) -> R<Job> {
        crate::validate(&serde_json::from_str(SCHEMA).map_err(|e| e.to_string())?, project, "$")?;
        let stock = &project["stock"];
        let od = num(stock, "od_mm", 0.0)?;
        let id = num(stock, "id_mm", 0.0)?;
        let len = num(stock, "length_mm", 0.0)?;
        let front = num(stock, "front_mm", 1.0)?;
        if !(od > 0.0 && id >= 0.0 && id < od && len > front) {
            return Err("stock needs od_mm > id_mm >= 0 and length_mm beyond the front stock".into());
        }
        let back = front - len;
        let machine = project["machine"].clone();
        front_support(&machine, front)?;
        let chuck = &project["chuck"];
        let chuck_z = num(chuck, "z_mm", back + (len / 3.0).min(20.0))?;
        if chuck_z <= back || chuck_z >= 0.0 {
            return Err("chuck z_mm must lie between the stock's far end and the front face".into());
        }
        let stock_r = od / 2.0;
        let home = match machine["home_mm"].as_array() {
            Some(a) if a.len() == 2 => [a[1].as_f64().unwrap_or(front + 50.0), a[0].as_f64().unwrap_or(od + 50.0) / 2.0],
            _ => [front + 50.0, stock_r + 25.0],
        };
        let part = Part {
            od: chain(&project["profile"]["od"], "outside")?,
            id: chain(&project["profile"]["id"], "bore")?,
            stock_r,
            bore_r: id / 2.0,
            front,
            back,
            chuck_z,
            home,
            max_rpm: num(&machine, "max_rpm", 3000.0)?,
        };
        if part.od.is_empty() && part.id.is_empty() {
            return Err("the profile needs an od or id chain".into());
        }
        if let Some(e) = part.od.iter().find(|s| s.start()[1] > stock_r + 1e-9 || s.end()[1] > stock_r + 1e-9) {
            return Err(format!("the outside profile at z {:.3} is larger than the stock", e.start()[0]));
        }
        for (chain, what) in [(&part.od, "outside"), (&part.id, "bore")] {
            if let Some(e) = chain.last().map(|s| s.end()) {
                if e[0] < chuck_z + 1e-9 {
                    return Err(format!("the {what} profile runs to z {:.3}, into the jaws at z {:.3}; set chuck.z_mm behind the part", e[0], chuck_z));
                }
            }
            if chain.first().is_some_and(|s| s.start()[0] > 1e-9) {
                return Err(format!("the {what} profile starts in front of the finished face z 0"));
            }
        }
        let mut tools: Vec<Tool> = Vec::new();
        let list: Vec<&Value> = project["tools"].as_array().into_iter().flatten().collect();
        let given: Vec<u32> = list.iter().filter_map(|t| t["station"].as_u64()).map(|n| n as u32).collect();
        let mut free = (1u32..).filter(|n| !given.contains(n));
        for t in list {
            let mut tool = Tool::from_json(t)?;
            if t.get("mount_side").is_none() {
                tool.front = machine["turret"] == "front";
            }
            if t.get("station").is_none() {
                // The next turret station no tool claims.
                tool.station = free.next().unwrap();
                if t.get("offset").is_none() {
                    tool.offset = tool.station;
                }
            }
            if tools.iter().any(|o| o.id == tool.id) {
                return Err(format!("duplicate tool id {}", tool.id));
            }
            if let Some(o) = tools.iter().find(|o| o.station == tool.station) {
                return Err(format!("tools {} and {} share turret station {}", o.id, tool.id, tool.station));
            }
            tools.push(tool);
        }
        let ops = project["operations"].as_array().cloned().unwrap_or_default();
        Ok(Job {
            name: project["name"].as_str().unwrap_or("").to_string(),
            chuck_r: num(chuck, "jaw_od_mm", od + 40.0)? / 2.0,
            chuck_len: num(chuck, "jaw_length_mm", 30.0)?,
            rapid: num(&machine, "rapid_mm_min", 8000.0)?,
            part,
            tools,
            ops,
            machine,
        })
    }

    pub fn tool(&self, id: &str) -> R<&Tool> {
        self.tools.iter().find(|t| t.id == id).ok_or_else(|| format!("unknown tool {id}"))
    }

    pub fn plan_op(&self, op: &Value) -> R<(Plan, &Tool)> {
        let id = op["id"].as_str().unwrap_or("?");
        let tool = self.tool(op["tool"].as_str().ok_or_else(|| format!("operation {id} has no tool"))?)?;
        let side = if op["side"] == "id" { Side::Id } else { Side::Od };
        let p = &self.part;
        if op["use_g76"] == true
            && (self.machine["controller"] != "fanuc"
                || op["method"] != "thread"
                || side == Side::Id
                || op["infeed"] != "radial"
                || op["starts"].as_u64().unwrap_or(1) != 1
                || num(op, "pullout_mm", 0.)? != 0.)
        {
            return Err(format!("operation {id}: virtual G76 needs FANUC, radial infeed, a straight single-start OD thread and no pullout"));
        }
        if op["use_g71"] == true || op["use_g70"] == true {
            if op["use_g71"] != true || self.machine["controller"] != "fanuc" {
                return Err(format!("operation {id}: virtual G71/G70 requires a FANUC G71 profile"));
            }
            return paths::profile_cycle::plan(p, tool, op)
                .map(|plan| (plan, tool))
                .map_err(|e| format!("operation {id}: {e}"));
        }
        let plan = match op["method"].as_str().unwrap_or("") {
            "face" => paths::face(p, tool, op),
            "rough" => paths::turn(p, tool, op, side, false),
            "finish" => paths::turn(p, tool, op, side, true),
            "groove" => paths::groove(p, tool, op, side),
            "part" => paths::part_off(p, tool, op),
            "thread" => paths::thread(p, tool, op, side),
            "drill" => paths::drill(p, tool, op),
            other => Err(format!("unknown lathe method {other}")),
        }
        .map_err(|e| format!("operation {id}: {e}"))?;
        Ok((plan, tool))
    }
}

fn seg_json(s: &Seg) -> Value {
    match *s {
        Seg::Line { a, b } => json!({"from": a, "to": b}),
        Seg::Arc { a, b, c, ccw, .. } => json!({"from": a, "to": b, "center": c, "ccw": ccw}),
    }
}

/// The toolpaths of every operation, with times and reachability warnings.
pub fn plan(project: &Value) -> R<Value> {
    let job = Job::parse(project)?;
    let (ops, _) = plan_all(&job)?;
    Ok(report(&job, &ops))
}

pub struct OpResult<'a> {
    pub op: &'a Value,
    pub plan: Plan,
    pub tool: &'a Tool,
    pub minutes: f64,
}

pub fn plan_all(job: &Job) -> R<(Vec<OpResult<'_>>, f64)> {
    let mut out = Vec::new();
    let mut total = 0.0;
    for (i, op) in job.ops.iter().enumerate() {
        crate::methods::report_progress("plan", i as f64, job.ops.len() as f64);
        let (plan, tool) = job.plan_op(op)?;
        let minutes: f64 = plan.moves.iter().map(|m| paths::minutes(m, job.part.max_rpm, job.rapid, tool.tip)).sum();
        total += minutes;
        out.push(OpResult { op, plan, tool, minutes });
    }
    Ok((out, total))
}

fn report(job: &Job, ops: &[OpResult]) -> Value {
    let total: f64 = ops.iter().map(|o| o.minutes).sum();
    json!({
        "kind": "lathe",
        "name": job.name,
        "stock": {"od_mm": job.part.stock_r * 2.0, "id_mm": job.part.bore_r * 2.0, "front_mm": job.part.front, "back_mm": job.part.back, "chuck_z_mm": job.part.chuck_z, "jaw_od_mm": job.chuck_r * 2.0},
        "profile": {"od": job.part.od.iter().map(seg_json).collect::<Vec<_>>(), "id": job.part.id.iter().map(seg_json).collect::<Vec<_>>()},
        "tools": job.tools.iter().map(Tool::summary).collect::<Vec<_>>(),
        "operations": ops.iter().map(|o| json!({
            "id": o.op["id"],
            "method": o.op["method"],
            "side": o.op.get("side").cloned().unwrap_or(json!("od")),
            "tool": o.tool.id,
            "minutes": sim::round6(o.minutes),
            "moves": o.plan.moves.iter().map(paths::move_json).collect::<Vec<_>>(),
            "warnings": o.plan.warnings,
            "unreachable": o.plan.unreachable.iter().map(|g| json!({"z_from_mm": g.0, "z_to_mm": g.1, "depth_mm": g.2})).collect::<Vec<_>>(),
        })).collect::<Vec<_>>(),
        "minutes": sim::round6(total),
    })
}

/// The reference positions a move sweeps the tool through, as straight pieces, or the
/// once-per-turn placements of a thread move in the section at spindle angle 0 and its end.
fn pieces(m: &Move, tol: f64) -> (Vec<(P, P)>, f64) {
    match m.kind {
        MoveKind::Thread => {
            let (a, b) = (m.seg.start(), m.seg.end());
            let dz = (a[0] - b[0]).abs();
            let mut out = Vec::new();
            if dz < 1e-12 {
                out.push((b, b));
            } else {
                let n = (dz / m.feed + 1e-9).floor() as usize;
                for j in 0..=n {
                    let p = add(a, mul(sub(b, a), (j as f64 * m.feed / dz).min(1.0)));
                    out.push((p, p));
                }
                // And where the pass ends: the tool leaves the groove from there.
                if dz - n as f64 * m.feed > 1e-9 {
                    out.push((b, b));
                }
            }
            (out, 0.0)
        }
        _ => {
            let pts = m.seg.flatten(tol);
            (pts.windows(2).map(|w| (w[0], w[1])).collect(), m.seg.sagitta(tol))
        }
    }
}

/// Where the material differs from the drawn part: the deepest overcut and the thickest stock
/// left, along rows and columns.
fn compare(stock: &Stock, part: &Part) -> Value {
    let od = Envelope::new(upper_envelope(&dilate(&part.od, 0.0)), f64::NAN, f64::NAN);
    let id_mirror: Vec<Seg> = part.id.iter().map(|s| s.map(|p| [p[0], -p[1]], true)).collect();
    let idf = Envelope::new(upper_envelope(&dilate(&id_mirror, 0.0)), f64::NAN, f64::NAN);
    let (od_lo, od_hi) = od.domain();
    let (id_lo, id_hi) = idf.domain();
    let f_od = |z: f64| if part.od.is_empty() { part.stock_r } else { od.at(z) };
    let f_id = |z: f64| if part.id.is_empty() || z < id_lo || z > id_hi { part.bore_r } else { -idf.at(z) };
    let lo = if part.od.is_empty() { id_lo } else { od_lo };
    let hi = if part.od.is_empty() { id_hi } else { od_hi };
    // The drawn boundary, closed by the front and back faces (and the stock's outside or bore
    // where no profile is drawn): overcut and stock left are measured as distances from it, normal
    // to the surface whatever its slope.
    let mut boundary: Vec<Seg> = part.od.iter().chain(part.id.iter()).copied().collect();
    for z in [lo, hi] {
        boundary.push(Seg::Line { a: [z, f_id(z)], b: [z, f_od(z)] });
    }
    if part.od.is_empty() {
        boundary.push(Seg::Line { a: [hi, part.stock_r], b: [lo, part.stock_r] });
    }
    if part.id.is_empty() && part.bore_r > 0.0 {
        boundary.push(Seg::Line { a: [hi, part.bore_r], b: [lo, part.bore_r] });
    }
    let depth = |q: P| boundary.iter().map(|e| nc::distance(q, e)).fold(f64::INFINITY, f64::min);
    let mut over = (0.0f64, [0.0, 0.0]);
    let mut left = (0.0f64, [0.0, 0.0]);
    let mut left_vol = 0.0;
    // The deeper end of an interval along a column (z fixed) or a row (x fixed).
    let deeper = |a: P, b: P| {
        let (da, db) = (depth(a), depth(b));
        if da >= db { (da, a) } else { (db, b) }
    };
    for j in 0..stock.cols.len() {
        let z = stock.z(j);
        if z < lo {
            continue;
        }
        let target = if z > hi { None } else { Some([f_id(z), f_od(z)]) };
        let mat = &stock.cols[j];
        if let Some([a, b]) = target {
            // Missing: the target minus the material.
            let mut gaps = vec![[a, b]];
            for &[s, e] in mat {
                gaps = gaps.into_iter().flat_map(|[u, v]| {
                    let mut o = Vec::new();
                    if s > u { o.push([u, s.min(v)]); }
                    if e < v { o.push([e.max(u), v]); }
                    o.into_iter().filter(|[u, v]| v > u).collect::<Vec<_>>()
                }).collect();
            }
            for [u, v] in gaps {
                let (dd, at) = deeper([z, u], [z, v]);
                if dd > over.0 {
                    over = (dd, at);
                }
            }
        }
        for &[s, e] in mat {
            let parts: Vec<[f64; 2]> = match target {
                None => vec![[s, e]],
                Some([a, b]) => vec![[s, e.min(a)], [s.max(b), e]],
            };
            for [u, v] in parts {
                if v > u {
                    left_vol += std::f64::consts::PI * (v * v - u * u) * stock.h;
                    let (dd, at) = deeper([z, u], [z, v]);
                    if dd > left.0 {
                        left = (dd, at);
                    }
                }
            }
        }
    }
    // Rows catch faces normal to z, which columns see only to within a cell.
    for i in 0..stock.rows.len() {
        let x = stock.x(i);
        let inside = |z: f64| z >= lo && z <= hi && f_id(z) <= x && x <= f_od(z);
        let mut zs: Vec<f64> = vec![lo, hi];
        for s in part.od.iter().chain(part.id.iter()) {
            zs.extend(crossings(s, x));
            if let Seg::Line { a, b } = s {
                if (a[0] - b[0]).abs() < 1e-12 {
                    zs.push(a[0]);
                }
            }
        }
        zs.retain(|z| *z >= lo - 1e-12 && *z <= hi + 1e-12);
        zs.sort_by(|a, b| a.partial_cmp(b).unwrap());
        zs.dedup_by(|a, b| (*a - *b).abs() < 1e-12);
        for w in zs.windows(2) {
            if w[1] - w[0] < 1e-12 || !inside(0.5 * (w[0] + w[1])) {
                continue;
            }
            // Target span [w0, w1] must be all material: each gap in it is an overcut.
            let mut cur = w[0];
            let mut gaps = Vec::new();
            for &[s, e] in &stock.rows[i] {
                if e <= w[0] || s >= w[1] {
                    continue;
                }
                if s > cur + 1e-9 {
                    gaps.push([cur, s]);
                }
                cur = cur.max(e.min(w[1]));
            }
            if w[1] > cur + 1e-9 {
                gaps.push([cur, w[1]]);
            }
            for [u, v] in gaps {
                let (dd, at) = deeper([u, x], [v, x]);
                if dd > over.0 {
                    over = (dd, at);
                }
            }
        }
    }
    // The drawn part's volume (Pappus), and the material the simulation leaves over its length.
    let drawn = if part.od.is_empty() { std::f64::consts::PI * part.stock_r * part.stock_r * (hi - lo) } else { swept_volume(&part.od) }
        - if part.id.is_empty() { std::f64::consts::PI * part.bore_r * part.bore_r * (hi - lo) } else {
            swept_volume(&part.id) + std::f64::consts::PI * part.bore_r * part.bore_r * ((hi - lo) - (id_hi - id_lo)).max(0.0)
        };
    let mut kept = 0.0;
    for j in 0..stock.cols.len() {
        // The share of the column inside [lo, hi].
        let z = stock.z(j);
        let w = ((z + 0.5 * stock.h).min(hi) - (z - 0.5 * stock.h).max(lo)).max(0.0) / stock.h;
        if w > 0.0 {
            kept += w * stock.cols[j].iter().map(|&[s, e]| std::f64::consts::PI * (e * e - s * s) * stock.h).sum::<f64>();
        }
    }
    json!({
        "drawn_mm3": sim::round6(drawn),
        "part_mm3": sim::round6(kept),
        "overcut_mm": sim::round6(over.0), "overcut_at": [sim::round6(over.1[0]), sim::round6(over.1[1] * 2.0)],
        "left_mm": sim::round6(left.0), "left_at": [sim::round6(left.1[0]), sim::round6(left.1[1] * 2.0)],
        "left_mm3": sim::round6(left_vol),
    })
}

/// The volume the chain sweeps about the axis, pi times the integral of x^2 over z, exactly for
/// lines and arcs.
fn swept_volume(chain: &[Seg]) -> f64 {
    let mut v = 0.0;
    for e in chain {
        for part in split_at_vertical(e) {
            let (a, b) = (part.start(), part.end());
            let dz = (a[0] - b[0]).abs();
            if dz < 1e-15 {
                continue;
            }
            v += match part {
                Seg::Line { .. } => dz * (a[1] * a[1] + a[1] * b[1] + b[1] * b[1]) / 3.0,
                Seg::Arc { c, r, .. } => {
                    // x = cx + s sqrt(r^2 - u^2), u = z - cz, on the upper (s = 1) or lower half.
                    let s = if part.at(0.5)[1] >= c[1] { 1.0 } else { -1.0 };
                    let (u0, u1) = ((a[0] - c[0]).min(b[0] - c[0]), (a[0] - c[0]).max(b[0] - c[0]));
                    let prim = |u: f64| {
                        let u = u.clamp(-r, r);
                        let root = (r * r - u * u).max(0.0).sqrt();
                        (c[1] * c[1] + r * r) * u - u * u * u / 3.0 + s * c[1] * (u * root + r * r * (u / r).asin())
                    };
                    prim(u1) - prim(u0)
                }
            };
        }
    }
    std::f64::consts::PI * v
}

/// The z values where an element crosses the line at radius x.
fn crossings(s: &Seg, x: f64) -> Vec<f64> {
    match *s {
        Seg::Line { a, b } => {
            if (a[1] - x) * (b[1] - x) > 0.0 || (a[1] - b[1]).abs() < 1e-15 {
                return vec![];
            }
            vec![a[0] + (x - a[1]) / (b[1] - a[1]) * (b[0] - a[0])]
        }
        Seg::Arc { c, r, .. } => {
            let h2 = r * r - (x - c[1]) * (x - c[1]);
            if h2 < 0.0 {
                return vec![];
            }
            let h = h2.sqrt();
            let mut out = Vec::new();
            for z in [c[0] - h, c[0] + h] {
                // On the arc if its angle lies within the sweep.
                let t0 = (s.start()[1] - c[1]).atan2(s.start()[0] - c[0]);
                let t = (x - c[1]).atan2(z - c[0]);
                let sw = s.sweep();
                let mut d = t - t0;
                if sw > 0.0 {
                    while d < 0.0 { d += 2.0 * std::f64::consts::PI; }
                    if d <= sw + 1e-12 { out.push(z); }
                } else {
                    while d > 0.0 { d -= 2.0 * std::f64::consts::PI; }
                    if d >= sw - 1e-12 { out.push(z); }
                }
            }
            out
        }
    }
}

/// One tool's moves to replay: an operation of the plan, or a tool call read back from NC.
pub struct Pass<'a> {
    pub id: Value,
    pub tool: &'a Tool,
    pub moves: &'a [Move],
    /// The NC line of each move, for moves read back from NC.
    pub lines: Option<&'a [usize]>,
}

/// A stationary, coaxial obstacle facing the headstock. The symmetric meridian
/// covers tool shapes crossing the axis on either turret side.
fn front_support(machine: &Value, front: f64) -> R<Option<(&'static str, Vec<P>, f64)>> {
    let key = match (machine.get("tailstock"), machine.get("sub_spindle")) {
        (None, None) => return Ok(None),
        (Some(_), None) => "tailstock",
        (None, Some(_)) => "sub_spindle",
        _ => return Err("a tailstock and a sub_spindle cannot occupy the same station".into()),
    };
    let body = &machine[key];
    let z = num(body, "z_mm", 0.)?;
    let len = num(body, "length_mm", 0.)?;
    let r = num(body, "od_mm", 0.)? / 2.;
    let nose = num(body, "point_mm", 0.)?;
    if z < front || nose >= len {
        return Err(format!("{key} needs z_mm >= stock.front_mm and point_mm < length_mm"));
    }
    let mut profile = vec![[z + nose, -r], [z + len, -r], [z + len, r], [z + nose, r]];
    if nose > 0. {
        profile.push([z, 0.]);
    }
    Ok(Some((key, profile, num(body, "clearance_mm", 0.)?)))
}

/// Replays the passes on the stock: material removed, collisions of holders and jaws, rapid
/// moves through material, and how the result compares with the drawing.
pub fn replay(job: &Job, project: &Value, passes: &[Pass]) -> R<Value> {
    replay_at(job, project, passes, None)
}

fn replay_at(job: &Job, project: &Value, passes: &[Pass], preview: Option<f64>) -> R<Value> {
    let p = &job.part;
    let size = (p.stock_r).max(p.front - p.back);
    // By default cells a little under size / 8000 that put the stock's far end and the finished
    // front face z 0 on cell boundaries.
    let h0 = (size / 8000.0).clamp(0.002, 0.02);
    let h = preview.unwrap_or(num(&project["simulation"], "cell_mm", -p.back / (-p.back / h0).ceil())?);
    if preview.is_some() && (!(0.0005..=1.).contains(&h) || size / h > 12_000.000_001) {
        return Err("lathe preview exceeds section budget; increase grid pitch".into());
    }
    let tol = num(&project["simulation"], "chord_mm", 2e-5)?;
    let mut stock = Stock::new(p.stock_r, p.bore_r, p.back, p.front, h);
    let start = stock.volume();
    let mut sweep_error: f64 = 0.0;
    let mut sims = Vec::new();
    let mut stages = Vec::new();
    // Keep the exact sampled section, including empty columns after parting.
    // Only changed columns are sent to the player. No extra sweeps are run.
    let stride = if preview.is_some() { 1 } else { stock.cols.len().div_ceil(2600) };
    let mut section: Vec<_> = stock.cols.iter().step_by(stride).cloned().collect();
    let initial: Vec<_> = section.iter().enumerate()
        .map(|(i, spans)| json!([stock.z(i * stride), spans])).collect();
    let mut frames = Vec::new();
    let mut step = 0usize;
    let mut all_hits = Vec::new();
    let mut collision_count = 0usize;
    let jaw_lo = [p.chuck_z - job.chuck_len, p.stock_r];
    let jaw_hi = [p.chuck_z, job.chuck_r];
    let support = front_support(&job.machine, p.front)?;
    for (k, o) in passes.iter().enumerate() {
        crate::methods::report_progress("simulate", k as f64, passes.len() as f64);
        let mut removed = 0.0;
        let headstock = crate::spindle::meridians(&project["machine"]["headstock"], p.back, o.tool.front);
        let mut hits: Vec<Value> = Vec::new();
        let mut count = 0usize;
        for (mi, m) in o.moves.iter().enumerate() {
            step += 1;
            let mut dirty = stock.cols.len()..0;
            let (steps, sag) = pieces(m, tol);
            sweep_error = sweep_error.max(sag);
            let event = |kind: &str, b: P| {
                let mut e = json!({"operation": o.id, "move": mi, "kind": kind, "at": [sim::round6(b[0]), sim::round6(b[1] * 2.0)]});
                if let Some(lines) = o.lines {
                    e["line"] = json!(lines[mi]);
                }
                e
            };
            // Thread stock uses one placement per revolution, but a fixed
            // obstacle can be struck anywhere between those placements.
            if let Some((kind, profile, gap)) = &support {
                for shape in &o.tool.shapes {
                    let contact = if m.kind == MoveKind::Thread {
                        Region::swept(shape, m.seg.start(), m.seg.end()).touches_profile(profile, *gap)
                    } else {
                        steps.iter().any(|&(a, b)| Region::swept(shape, a, b).touches_profile(profile, gap + sag))
                    };
                    if contact {
                        count += 1;
                        if hits.len() < 50 {
                            let mut e = event(kind, m.seg.end());
                            e["component"] = json!(if shape.cutting { "insert" } else { "holder" });
                            hits.push(e);
                        }
                    }
                }
            }
            for &(a, b) in &steps {
                for shape in &o.tool.shapes {
                    let region = Region::swept(shape, a, b);
                    if headstock.iter().any(|section| region.touches_profile(section, project["machine"]["headstock"]["clearance_mm"].as_f64().unwrap_or(0.))) {
                        count += 1;
                        if hits.len() < 50 {
                            hits.push(event("headstock", b));
                        }
                    }
                    if region.touches_rect(jaw_lo, jaw_hi, 0.0) {
                        count += 1;
                        if hits.len() < 50 {
                            hits.push(event("chuck", b));
                        }
                    }
                    if shape.cutting {
                        let (vol, len) = stock.cut(&region);
                        if vol > 0.0 {
                            let cols = stock.col_range(&region);
                            dirty.start = dirty.start.min(cols.start);
                            dirty.end = dirty.end.max(cols.end);
                        }
                        removed += vol;
                        if m.kind == MoveKind::Rapid && len > 1e-6 {
                            count += 1;
                            if hits.len() < 50 {
                                let mut e = event("rapid", b);
                                e["area_mm2"] = json!(sim::round6(len * stock.h / 2.0));
                                hits.push(e);
                            }
                        }
                    } else {
                        let len = stock.touches(&region);
                        if len > 1e-6 {
                            count += 1;
                            if hits.len() < 50 {
                                let mut e = event("holder", b);
                                e["area_mm2"] = json!(sim::round6(len * stock.h / 2.0));
                                hits.push(e);
                            }
                        }
                    }
                }
            }
            let mut changes = Vec::new();
            for i in dirty.start.div_ceil(stride)..dirty.end.div_ceil(stride) {
                let spans = &stock.cols[i * stride];
                if spans != &section[i] {
                    section[i].clone_from(spans);
                    changes.push(json!([i, spans]));
                }
            }
            if !changes.is_empty() {
                frames.push(json!([step, changes]));
            }
        }
        collision_count += count;
        all_hits.extend(hits.iter().cloned());
        stages.push(json!({"operation": o.id, "section": stock.section(1500).into_iter().map(|(z, iv)| json!([sim::round6(z), iv])).collect::<Vec<_>>()}));
        sims.push(json!({"id": o.id, "removed_mm3": sim::round6(removed), "collisions": count, "events": hits}));
    }
    let left = stock.volume();
    let cmp = compare(&stock, p);
    Ok(json!({
        "cell_mm": h,
        "sweep_error_mm": sweep_error,
        "stock_mm3": sim::round6(start),
        "removed_mm3": sim::round6(start - left),
        "remaining_mm3": sim::round6(left),
        "remaining_rows_mm3": sim::round6(stock.volume_rows()),
        "operations": sims,
        "collision_count": collision_count,
        "collisions": all_hits,
        "compare": cmp,
        "stages": stages,
        "playback": {"initial": initial, "pitch_mm": stock.h * stride as f64, "frames": frames},
    }))
}

fn passes_of<'a>(ops: &'a [OpResult<'a>]) -> Vec<Pass<'a>> {
    ops.iter().map(|o| Pass { id: o.op["id"].clone(), tool: o.tool, moves: &o.plan.moves, lines: None }).collect()
}

// A section pitch changes the sweep grid, never the exact (unrounded) moves.
// Only the workbench preview holds one bounded set of moves. NC checks and
// machining keep using plan_all directly.
thread_local! {
    static SECTION: std::cell::RefCell<Option<(String, Vec<(Plan, f64)>)>> =
        const { std::cell::RefCell::new(None) };
}

fn section_preview(job: &Job, project: &Value, pitch: Option<f64>) -> R<Value> {
    let key = crate::stl::sha256_hex(&serde_json::to_vec(project).unwrap());
    let previous = SECTION.with_borrow_mut(Option::take);
    let ops = match previous {
        Some((id, plans)) if id == key => job.ops.iter().zip(plans).map(|(op,(plan,minutes))| {
            let tool = job.tool(op["tool"].as_str().ok_or("missing tool")?)?;
            Ok(OpResult {op,tool,plan,minutes})
        }).collect::<R<Vec<_>>>()?,
        _ => plan_all(job)?.0,
    };
    let mut out = report(job,&ops);
    out["simulation"] = replay_at(job, project, &passes_of(&ops), pitch)?;
    if ops.iter().map(|o|o.plan.moves.len()).sum::<usize>() <= 100_000 {
        let plans = ops.into_iter().map(|o|(o.plan,o.minutes)).collect();
        SECTION.with_borrow_mut(|slot| *slot=Some((key,plans)));
    }
    Ok(out)
}

/// Plans every operation and replays it on the stock.
pub fn simulate(input: &Value) -> R<Value> {
    let project = input.get("project").unwrap_or(input);
    let preview = input.get("preview_pitch_mm")
        .map(|v| v.as_f64().ok_or("invalid lathe preview pitch")).transpose()?;
    let job = Job::parse(project)?;
    if input.get("project").is_some() && input["reuse_preview"]==true {
        return section_preview(&job, project, preview);
    }
    let (ops, _) = plan_all(&job)?;
    let mut out = report(&job, &ops);
    out["simulation"] = replay_at(&job, project, &passes_of(&ops), preview)?;
    Ok(out)
}

fn dialect(job: &Job) -> R<post::Dialect> {
    post::Dialect::parse(job.machine["controller"].as_str().unwrap_or("linuxcnc"))
}

/// The NC program for the machine's controller.
pub fn post_nc(project: &Value) -> R<Value> {
    post_with_report(project, false)
}

fn post_with_report(project: &Value, include_report: bool) -> R<Value> {
    let job = Job::parse(project)?;
    let (ops, cam_minutes) = plan_all(&job)?;
    // A controller's rounding can create or hide a contact. Check both paths.
    require_clear(&replay(&job, project, &passes_of(&ops))?)?;
    let d = dialect(&job)?;
    let mut output = post::post(&job, &ops, d)?;
    let mut checked = check_program(&job, project, &ops, cam_minutes, d, output["nc"].as_str().unwrap())?;
    require_clear(&checked["simulation"])?;
    let rb = &checked["readback"];
    if rb["matches_plan"] != true || rb["warnings"] != json!([]) {
        return Err(format!("NC readback failed: {}, warnings: {}", rb["differences"][0], rb["warnings"]));
    }
    output["export_allowed"] = json!(true);
    if include_report {
        checked["posted"] = json!(true);
        checked["export_allowed"] = json!(true);
        checked["plan_collision_count"] = json!(0);
        checked["inspection_summary"] = crate::inspection::summarize(project, output["nc"].as_str(), &checked)?;
        output["report"] = checked;
    }
    Ok(output)
}

fn require_clear(sim: &Value) -> R<()> {
    // Event details are capped per operation. The total covers every contact.
    if sim["collision_count"] != 0 {
        let hit = &sim["collisions"][0];
        return Err(format!("{} collision ({} contacts): {hit}", hit["kind"].as_str().unwrap_or("unknown"), sim["collision_count"]));
    }
    Ok(())
}

/// Compare an NC move with its part of a planned move, including the curve between endpoints.
/// For n equal intervals the maximum error between samples is bounded by the sum of the
/// circular interpolation errors (max |p''| / 8n²). A line contributes zero.
fn path_deviation(planned: Seg, from: f64, to: f64, actual: Seg, tol: f64) -> f64 {
    let acceleration = |s: Seg, span: f64| match s {
        Seg::Arc { r, .. } => r * (s.sweep() * span).powi(2),
        Seg::Line { .. } => 0.,
    };
    let bound = (acceleration(planned, to - from) + acceleration(actual, 1.)) / 8.;
    let error = |t: f64| dist(planned.at(from + (to - from) * t), actual.at(t));
    let mut worst = dist(planned.at(from), actual.start()).max(dist(planned.at(to), actual.end()));
    // I/K rounding can also displace the endpoints of the reconstructed circle.
    worst = worst.max(error(0.)).max(error(1.));
    let mut n = 1usize;
    while worst <= tol && worst + bound / (n as f64).powi(2) > tol {
        if n >= 65536 {
            return worst + bound / (n as f64).powi(2);
        }
        n *= 2;
        for i in (1..n).step_by(2) {
            worst = worst.max(error(i as f64 / n as f64));
        }
    }
    worst
}

/// Track progress on the current move so that equivalent splits are allowed, but
/// backtracking, cutting across an arc or following a different circle are reported.
fn match_moves(cam: &[Move], nc: &[Move], lines: &[usize], tol: f64) -> (f64, Vec<Value>) {
    let mut worst: f64 = 0.0;
    let mut diffs = Vec::new();
    let mut j = 0;
    let mut progress = 0.;
    let usable = |m: &Move| m.seg.length() > 2.0 * tol;
    for (i, m) in nc.iter().enumerate() {
        let q = m.seg.end();
        while j < cam.len() && !usable(&cam[j]) {
            j += 1;
        }
        if j >= cam.len() {
            diffs.push(json!({"line": lines[i], "reason": "beyond the planned moves", "at": [sim::round6(q[0]), sim::round6(q[1] * 2.0)]}));
            continue;
        }
        let seg = cam[j].seg;
        let end = dist(q, seg.end());
        let kind_ok = m.kind == cam[j].kind && (m.kind == MoveKind::Rapid || (m.feed - cam[j].feed).abs() < 1e-9);
        let (to, on) = if end <= tol { (1., end) } else { nc::project(q, &seg) };
        if on <= tol {
            let deviation = path_deviation(seg, progress, to, m.seg, tol);
            worst = worst.max(deviation);
            let reason = match (seg, m.seg) {
                _ if !kind_ok => Some("different move kind or feed"),
                _ if to <= progress => Some("no forward progress on the planned move"),
                (Seg::Arc { ccw: a, .. }, Seg::Arc { ccw: b, .. }) if a != b => Some("different arc direction"),
                (Seg::Line { .. }, Seg::Arc { .. }) | (Seg::Arc { .. }, Seg::Line { .. }) => Some("different path geometry"),
                _ if deviation > tol => Some("off the planned path"),
                _ => None,
            };
            if let Some(reason) = reason {
                diffs.push(json!({"line": lines[i], "move": j, "reason": reason, "deviation_mm": sim::round6(deviation)}));
            }
            if end <= tol {
                j += 1;
                progress = 0.;
            } else {
                progress = to;
            }
            continue;
        }
        // Resynchronise on a later planned move ending here.
        if let Some(k) = (j + 1..cam.len().min(j + 40)).find(|&k| dist(q, cam[k].seg.end()) <= tol) {
            diffs.push(json!({"line": lines[i], "move": j, "reason": "planned moves skipped", "skipped": k - j}));
            j = k + 1;
            progress = 0.;
            continue;
        }
        worst = worst.max(end.min(on));
        diffs.push(json!({"line": lines[i], "move": j, "reason": "off the planned path", "deviation_mm": sim::round6(end.min(on)), "at": [sim::round6(q[0]), sim::round6(q[1] * 2.0)]}));
    }
    while j < cam.len() && !usable(&cam[j]) {
        j += 1;
    }
    if j < cam.len() {
        diffs.push(json!({"move": j, "reason": "planned moves missing from the NC", "missing": cam.len() - j}));
    }
    (worst, diffs)
}

/// Posts the job (or takes the given NC), reads it back as the controller would, replays the
/// read-back moves on the stock and compares them with the plan.
pub fn verify(input: &Value) -> R<Value> {
    let project = input.get("project").filter(|p| p.is_object()).unwrap_or(input);
    let job = Job::parse(project)?;
    let (ops, cam_minutes) = plan_all(&job)?;
    let d = dialect(&job)?;
    let (text, posted) = match input.get("nc").and_then(Value::as_str) {
        Some(t) => (t.to_string(), false),
        None => (post::post(&job, &ops, d)?["nc"].as_str().unwrap().to_string(), true),
    };
    let plan_count = replay(&job, project, &passes_of(&ops))?["collision_count"].take();
    let mut result = check_program(&job, project, &ops, cam_minutes, d, &text)?;
    result["posted"] = json!(posted);
    result["export_allowed"] = json!(plan_count == 0 && result["simulation"]["collision_count"] == 0
        && result["readback"]["matches_plan"] == true && result["readback"]["warnings"] == json!([]));
    result["plan_collision_count"] = plan_count;
    Ok(result)
}

fn check_program(job: &Job, project: &Value, ops: &[OpResult], cam_minutes: f64, d: post::Dialect, text: &str) -> R<Value> {
    let back = nc::read(job, text, d)?;
    let tol = 1.5 * 10f64.powi(-(d.digits() as i32)) + 1e-6;
    let mut sections = Vec::new();
    let mut worst: f64 = 0.0;
    let mut diffs: Vec<Value> = Vec::new();
    let mut nc_minutes = 0.0;
    for (k, s) in back.sections.iter().enumerate() {
        let tool = &job.tools[s.tool];
        let minutes: f64 = s.moves.iter().map(|m| paths::minutes(m, job.part.max_rpm, job.rapid, tool.tip)).sum();
        nc_minutes += minutes;
        let mut entry = json!({"tool": tool.id, "station": tool.station, "line": s.line, "moves": s.moves.len(), "minutes": sim::round6(minutes)});
        match ops.get(k) {
            Some(o) if o.tool.id == tool.id => {
                let (w, mut d) = match_moves(&o.plan.moves, &s.moves, &s.lines, tol);
                worst = worst.max(w);
                entry["operation"] = o.op["id"].clone();
                entry["deviation_mm"] = json!(sim::round6(w));
                for x in d.iter_mut() {
                    x["operation"] = o.op["id"].clone();
                }
                diffs.extend(d);
            }
            Some(o) => diffs.push(json!({"line": s.line, "reason": format!("tool {} where operation {} uses {}", tool.id, o.op["id"].as_str().unwrap_or("?"), o.tool.id)})),
            None => diffs.push(json!({"line": s.line, "reason": "a tool call beyond the planned operations"})),
        }
        sections.push(entry);
    }
    if back.sections.len() < ops.len() {
        diffs.push(json!({"reason": "planned operations missing from the NC", "missing": ops.len() - back.sections.len()}));
    }
    let passes: Vec<Pass> = back
        .sections
        .iter()
        .enumerate()
        .map(|(k, s)| Pass {
            id: ops.get(k).filter(|o| o.tool.id == job.tools[s.tool].id).map(|o| o.op["id"].clone()).unwrap_or_else(|| json!(format!("line {}", s.line))),
            tool: &job.tools[s.tool],
            moves: &s.moves,
            lines: Some(&s.lines),
        })
        .collect();
    let simulation = replay(job, project, &passes)?;
    let mut report = json!({
        "kind": "lathe",
        "post": d.name(),
        "nc_lines": text.lines().count(),
        "readback": {
            "sections": sections,
            "warnings": back.warnings,
            "tolerance_mm": tol,
            "deviation_mm": sim::round6(worst),
            "matches_plan": diffs.is_empty(),
            "differences": diffs.iter().take(50).cloned().collect::<Vec<_>>(),
            "difference_count": diffs.len(),
        },
        "minutes": {"plan": sim::round6(cam_minutes), "nc": sim::round6(nc_minutes)},
        "simulation": simulation,
    });
    if !back.cycles.is_empty() {
        report["readback"]["cycles"] = Value::Array(back.cycles);
    }
    Ok(report)
}

pub fn run(command: &str, project: &Value) -> R<Value> {
    match command {
        "plan" => plan(project),
        "simulate" => simulate(project),
        "post" if project["project"]["kind"] == "lathe" && project["include_report"] == true =>
            post_with_report(&project["project"], true),
        "post" => post_nc(project),
        "verify" | "replay-gcode" | "replay-nc" | "simulate-nc" => verify(project),
        "lathe-schema" => Ok(serde_json::from_str(SCHEMA).unwrap()),
        _ => Err(format!("{command} is not available for lathe projects")),
    }
}

#[allow(dead_code)]
fn kind_name(k: Kind) -> &'static str {
    match k {
        Kind::Turn => "turn",
        Kind::Groove => "groove",
        Kind::Thread => "thread",
        Kind::Drill => "drill",
    }
}
