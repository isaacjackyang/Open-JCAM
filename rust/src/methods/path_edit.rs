//! Reapply local edits to a regenerated linear toolpath. References always
//! point at the source cuts, never at rapidly changing trace or NC indices.
use super::{dist, number, point, Machine, Point, Result};
use crate::stl::Sha256;
use serde_json::{json, Value};

const MAX_SEGMENTS: usize = 100_000;
const EPS: f64 = 1e-9;

#[derive(Clone)]
struct Segment {
    id: usize,
    pass: usize,
    index: usize,
    a: Point,
    b: Point,
    stop_before: bool,
    stop_after: bool,
    via: Option<[f64; 2]>,
}

impl Segment {
    fn follows(&self, prev: &Self) -> bool {
        self.pass == prev.pass
            && !prev.stop_after
            && !self.stop_before
            && self.via.is_none()
            && dist(self.a, prev.b) < EPS
    }

    fn at(&self, t: f64) -> Point {
        std::array::from_fn(|k| self.a[k] + (self.b[k] - self.a[k]) * t)
    }
}

// Quantize at the post's coordinate precision so a JSON round trip or small
// differences in native vs WASM math don't invalidate a source reference.
fn stamp(segments: &[Segment], ctx: &Value) -> Result<String> {
    let setup = &ctx["setup"];
    let tool = &ctx["tool"];
    let mut h = Sha256::new();
    h.update(
        json!([
            "path_edit_v1",
            ctx["method"],
            ctx["cad"],
            setup["id"],
            tool["id"],
            tool["role"]
        ])
        .to_string()
        .as_bytes(),
    );
    let mut coord = |n: f64| h.update(&((n * 1e7).round() as i64).to_le_bytes());
    coord(number(&tool["diameter_mm"])?);
    coord(tool["corner_radius_mm"].as_f64().unwrap_or(0.));
    coord(number(&setup["wcs"])?);
    for key in ["origin_mm", "model_origin_mm"] {
        for v in point(&setup[key])? {
            coord(v);
        }
    }
    for axis in setup["model_axes"].as_array().ok_or("missing setup axes")? {
        for v in point(axis)? {
            coord(v);
        }
    }
    for s in segments {
        coord(s.pass as f64);
        for v in s.a.into_iter().chain(s.b) {
            coord(v);
        }
    }
    Ok(h.hex())
}

fn segment_index(segments: &[Segment], id: usize) -> Result<usize> {
    let mut hits = segments.iter().enumerate().filter(|(_, s)| s.id == id);
    let idx = hits.next().ok_or("selected segment has been deleted")?.0;
    if hits.next().is_some() {
        return Err("selected segment has already been split".into());
    }
    Ok(idx)
}

fn rebase(segments: &mut Vec<Segment>, idx: usize, t: f64) -> Result<()> {
    let pass = segments[idx].pass;
    let start = segments.partition_point(|s| s.pass < pass);
    let end = segments.partition_point(|s| s.pass <= pass);
    let run = &mut segments[start..end];
    if !run[0].follows(run.last().unwrap()) || run.windows(2).any(|pair| !pair[1].follows(&pair[0]))
    {
        return Err("a new start requires an uninterrupted closed pass".into());
    }
    run.rotate_left(idx - start);
    if t == 1. {
        run.rotate_left(1);
    } else if t != 0. {
        let mut tail = run[0].clone();
        tail.b = tail.at(t);
        run[0].a = tail.b;
        segments.insert(end, tail);
    }
    Ok(())
}

fn change(segments: &mut Vec<Segment>, action: &Value, first: usize, last: usize) -> Result<()> {
    let selected = |s: &Segment| (first..=last).contains(&s.id);
    if !segments.iter().any(selected) {
        return Err("selected segments have been deleted".into());
    }
    match action["kind"].as_str() {
        Some("delete") => segments.retain(|s| !selected(s)),
        Some("reverse") => {
            // Reverse spans within each pass, preserving the order of depths.
            let mut i = 0;
            while i < segments.len() {
                if !selected(&segments[i]) {
                    i += 1;
                    continue;
                }
                let start = i;
                i += 1;
                while i < segments.len()
                    && selected(&segments[i])
                    && segments[i].follows(&segments[i - 1])
                {
                    i += 1;
                }
                let span = &mut segments[start..i];
                span.reverse();
                for s in span {
                    if s.via.is_some() {
                        return Err("reverse the span before adding a waypoint".into());
                    }
                    std::mem::swap(&mut s.a, &mut s.b);
                    std::mem::swap(&mut s.stop_before, &mut s.stop_after);
                }
            }
        }
        Some("trim") => {
            let from = number(&action["from"])?;
            let to = number(&action["to"])?;
            if from >= to {
                return Err("trim requires a nonempty retained interval".into());
            }
            for s in segments.iter_mut().filter(|s| selected(s)) {
                (s.a, s.b) = (s.at(from), s.at(to));
            }
        }
        Some("start" | "split" | "via") => {
            if first != last {
                return Err("select one cutting segment".into());
            }
            let i = segment_index(segments, first)?;
            if action["kind"] == "via" {
                segments[i].via =
                    Some([number(&action["via_mm"][0])?, number(&action["via_mm"][1])?]);
            } else {
                let t = number(&action["at"])?;
                if action["kind"] == "start" {
                    rebase(segments, i, t)?;
                } else {
                    if t <= 0. || t >= 1. {
                        return Err("split must be inside the segment".into());
                    }
                    let mut tail = segments[i].clone();
                    tail.via = None;
                    tail.a = tail.at(t);
                    tail.stop_before = true;
                    segments[i].b = tail.a;
                    segments[i].stop_after = true;
                    segments.insert(i + 1, tail);
                }
            }
        }
        _ => return Err("unknown path edit".into()),
    }
    Ok(())
}

#[derive(Clone, Copy)]
struct Limit {
    feed: f64,
    rpm: Option<f64>,
}

fn cap(m: &mut Value, Limit { feed, rpm }: Limit) {
    if feed.is_finite() {
        m["segment_role"] = json!("path_edit");
        m["feed_mm_min"] = json!(feed.min(m["feed_mm_min"].as_f64().unwrap_or(feed)));
    }
    if let Some(speed) = rpm {
        m["spindle_rpm"] = json!(speed);
    }
}

fn rebuild(segments: &[Segment], caps: &[Limit], safe: f64) -> Result<Vec<Value>> {
    let mut out = vec![];
    let mut path = 0;
    for (i, s) in segments.iter().enumerate() {
        if dist(s.a, s.b) < 1e-6 {
            return Err("edited cutting segment is below NC resolution".into());
        }
        if safe <= s.a[2].max(s.b[2]) {
            return Err("edited strokes need a clearance plane above all cuts".into());
        }
        if i == 0 || !s.follows(&segments[i - 1]) {
            if let Some([x, y]) = s.via {
                out.push(
                    json!({"kind":"rapid","path":path,"xyz":[x,y,safe],"link_role":"waypoint"}),
                );
            }
            out.push(json!({"kind":"rapid","path":path,"xyz":[s.a[0],s.a[1],safe]}));
            out.push(json!({"kind":"entry","path":path,"xyz":s.a}));
        }
        let mut m = json!({"kind":"cut","path":path,"xyz":s.b});
        cap(&mut m, caps[s.id - 1]);
        out.push(m);
        if i + 1 == segments.len() || !segments[i + 1].follows(s) {
            out.push(json!({"kind":"retract","path":path,"xyz":[s.b[0],s.b[1],safe]}));
            path += 1;
        }
        if out.len() > 400_000 {
            return Err("edited toolpath exceeds move budget".into());
        }
    }
    Ok(out)
}

pub(super) fn apply(
    machine: &mut Machine,
    mut plan: Value,
    config: &Value,
    ctx: &Value,
) -> Result<Value> {
    let moves = plan["moves"].as_array_mut().ok_or("missing path moves")?;
    machine.spend(moves.len())?;
    let mut segments = Vec::new();
    let mut pass = 0;
    let mut previous = [0.; 3];
    let mut safe = f64::NEG_INFINITY;
    let mut ramp = false;
    for (i, m) in moves.iter().enumerate() {
        let p = point(&m["xyz"])?;
        if m.get("arc_end").is_some() || m.get("ac_deg").is_some() {
            return Err("path edits require linear XYZ cuts".into());
        }
        match m["kind"].as_str() {
            Some("cut") if i > 0 => {
                if moves[i - 1]["kind"] != "cut" || moves[i - 1]["path"] != m["path"] {
                    pass += 1;
                }
                if dist(previous, p) >= EPS {
                    if segments.len() >= MAX_SEGMENTS {
                        return Err("path editor exceeds 100000 cuts".into());
                    }
                    segments.push(Segment {
                        id: segments.len() + 1,
                        pass,
                        index: i,
                        a: previous,
                        b: p,
                        stop_before: false,
                        stop_after: false,
                        via: None,
                    });
                }
            }
            Some("rapid" | "retract") => safe = safe.max(p[2]),
            Some("entry") => ramp |= i > 0 && (previous[0] - p[0]).hypot(previous[1] - p[1]) > EPS,
            _ => return Err("unsupported move in path editor".into()),
        }
        previous = p;
    }
    let count = segments.len();
    if count == 0 {
        return Err("path editor found no linear milling cuts".into());
    }
    let source = stamp(&segments, ctx)?;
    let actions = config["actions"]
        .as_array()
        .ok_or("missing path edit actions")?;
    let nominal = number(&ctx["nominal"])?;
    let rpm = number(&ctx["rpm"])?;
    if let Some(z) = ctx["stock_top"].as_f64() {
        safe = safe.max(z + number(&ctx["safe"])?.max(0.001));
    }
    if !safe.is_finite() {
        return Err("path editor requires a clearance plane".into());
    }
    let mut report = json!({"source":source,"count":count,"nominal_feed_mm_min":nominal,"applied":actions.len(),
        "clearance_z_mm":safe,"nominal_spindle_rpm":rpm,"ramp":ramp});
    if actions.is_empty() {
        // Index request only. Persisted edits need only a stamp and action list.
        report["segments"] = Value::Array(
            segments
                .iter()
                .map(|s| {
                    let [x, y, z] = s.a;
                    let [u, v, w] = s.b;
                    json!([s.pass, x, y, z, u, v, w])
                })
                .collect(),
        );
    } else {
        if config["source"] != source {
            return Err("stale path edits: source changed, reset or reselect segments".into());
        }
        let mut caps = vec![
            Limit {
                feed: f64::INFINITY,
                rpm: None
            };
            count
        ];
        let mut geometry = false;
        let mut budget = 8_000_000usize;
        for act in actions {
            let first = number(&act["first"])? as usize;
            let last = number(&act["last"])? as usize;
            if first == 0 || last > count || last < first {
                return Err("invalid path edit selection".into());
            }
            let is_limit = matches!(act["kind"].as_str(), Some("feed" | "spindle"));
            let steps = if is_limit {
                last - first + 1
            } else {
                segments.len()
            };
            budget = budget
                .checked_sub(steps)
                .ok_or("path edits exceed workload budget")?;
            machine.spend(steps)?;
            if is_limit {
                let speed = if act["kind"] == "spindle" {
                    let speed = number(&act["spindle_rpm"])?;
                    if speed > rpm || speed < 1. || speed.fract() != 0. {
                        return Err("local spindle limit exceeds the programmed speed".into());
                    }
                    Some(speed)
                } else {
                    None
                };
                // Never increase programmed feed per revolution when lowering S.
                let feed = match speed {
                    Some(v) => nominal * (v / rpm),
                    None => number(&act["feed_mm_min"])?.min(nominal),
                };
                if feed < 0.001 {
                    return Err("local spindle limit lowers feed below resolution".into());
                }
                for cap in &mut caps[first - 1..last] {
                    cap.feed = cap.feed.min(feed);
                    if let Some(speed) = speed {
                        cap.rpm = Some(cap.rpm.unwrap_or(rpm).min(speed));
                    }
                }
            } else {
                if act["kind"] == "via" && (ctx["links"] == true || ctx["z_clip"] == true) {
                    return Err("waypoints conflict with custom links or Z clipping".into());
                }
                change(&mut segments, act, first, last)?;
                geometry = true;
            }
        }
        if segments.is_empty() {
            return Err("path edits removed all cutting strokes".into());
        }
        if geometry {
            if ramp && ctx["links"] != true {
                return Err("set explicit entry links before editing a ramped path".into());
            }
            *moves = rebuild(&segments, &caps, safe)?;
        } else {
            for s in &segments {
                cap(&mut moves[s.index], caps[s.id - 1]);
            }
        }
    }
    report["remaining"] = json!(segments.len());
    let mut result = json!({});
    result["plan"] = plan;
    result["report"] = report;
    Ok(result)
}
