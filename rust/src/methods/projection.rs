//! Ball-end mesh projection. Keep geometry typed throughout the chord loop.
use super::{merge, number, point, Machine, Point, Result, PI};
use serde_json::Value;
type Triangle = [Point; 3];

fn cross(a: Point, b: Point, p: Point) -> f64 {
    (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])
}
fn gap(a: Point, b: Point) -> f64 {
    (a[0] - b[0]).hypot(a[1] - b[1])
}
fn at([x, y, _]: Point, z: f64) -> Point {
    [x, y, z]
}

struct Projection {
    radius: f64,
    allow: f64,
    step: f64,
    safe: f64,
    threshold: f64,
    retract: bool,
    last: Option<Point>,
    traced: bool,
}

fn intervals(
    threshold: f64,
    ctx: &mut Machine,
    mesh: &[Triangle],
    a: Point,
    b: Point,
    band: usize,
) -> Result<Vec<[f64; 2]>> {
    let mut spans = vec![];
    ctx.spend(mesh.len())?;
    'facet: for &tri in mesh {
        let area = cross(tri[0], tri[1], tri[2]);
        if area.abs() < 1e-10 {
            continue;
        }
        if band != 0 {
            let u: Point = std::array::from_fn(|k| tri[1][k] - tri[0][k]);
            let v: Point = std::array::from_fn(|k| tri[2][k] - tri[0][k]);
            let steep = (u[1] * v[2] - u[2] * v[1]).hypot(u[2] * v[0] - u[0] * v[2])
                >= area.abs() * threshold;
            if steep != (band == 1) {
                continue;
            }
        }
        let (mut lo, mut hi) = (0_f64, 1_f64);
        ctx.spend(3)?;
        for k in 0..3 {
            let f = cross(tri[k], tri[(k + 1) % 3], a) / area;
            let g = cross(tri[k], tri[(k + 1) % 3], b) / area;
            if f < 0. && g < 0. {
                continue 'facet;
            }
            if f < 0. {
                lo = lo.max(f / (f - g))
            }
            if g < 0. {
                hi = hi.min(f / (f - g))
            }
        }
        if hi > lo + 1e-10 {
            spans.push([lo, hi]);
        }
    }
    Ok(merge(0., 1., spans))
}

// Join already oriented surface passes only if the entire turn is supported
// and the original endpoints clear the swept ball. Retain lifts on large jobs.
pub(super) fn link_rows(p: &Value, moves: Value, step: f64) -> Result<Value> {
    let rows = moves.as_array().ok_or("missing surface moves")?;
    let mut ctx = Machine::new(4_000_000);
    let mut starts = Vec::new();
    let mut ends = Vec::new();
    for i in ctx.steps(rows.len())? {
        match rows[i]["kind"].as_str() {
            Some("entry") => starts.push(i),
            Some("retract") => ends.push(i),
            _ => {}
        }
    }
    let triangles = p["surface_mesh"].as_array().ok_or("missing surface mesh")?;
    if starts.len().saturating_mul(triangles.len()) > 40_000 {
        return Ok(moves);
    }
    if starts.len() != ends.len() {
        return Err("unpaired surface entries and retracts".into());
    }
    let mesh: Vec<Triangle> =
        serde::Deserialize::deserialize(&p["surface_mesh"]).map_err(|e| e.to_string())?;
    let dia = number(&p["dia"])?;
    let allow = number(&p["allow"])?;
    let xyz = |i: usize| point(&rows[i]["xyz"]);
    let mut prior = None;
    for i in ctx.steps(starts.len())? {
        let (first, end) = (starts[i], ends[i]);
        if first == 0 || end <= first {
            return Err("invalid surface pass".into());
        }
        let (a, b) = (xyz(first)?, xyz(end - 1)?);
        let open = gap(a, b) > 1e-8;
        let mut join = false;
        if let Some(q) = prior.filter(|_| open) {
            let d = gap(q, a);
            if d > 1e-9
                && d <= step.min(dia) + 1e-8
                && (a[2] - q[2]).abs() <= step + 1e-8
                && intervals(0., &mut ctx, &mesh, q, a, 0)? == [[0., 1.]]
            {
                let z = ctx.ball_chord(&mesh, q, a, dia / 2., allow)?;
                join = q[2] >= z[0] - 1e-9 && a[2] >= z[1] - 1e-9;
            }
        }
        if !join {
            if i > 0 {
                ctx.put("retract", xyz(ends[i - 1])?)?;
            }
            ctx.put("rapid", xyz(first - 1)?)?;
        }
        for j in ctx.steps(end - first)? {
            ctx.put(
                if j == 0 && !join { "entry" } else { "cut" },
                xyz(first + j)?,
            )?;
        }
        prior = open.then_some(b);
    }
    if let Some(&end) = ends.last() {
        ctx.put("retract", xyz(end)?)?;
    }
    Ok(Value::Array(ctx.moves))
}

impl Projection {
    fn line(
        &mut self,
        ctx: &mut Machine,
        mesh: &[Triangle],
        line: [Point; 2],
        band: usize,
        join: bool,
        reverse: bool,
    ) -> Result<usize> {
        let [a, b] = line;
        let mut ranges = if self.traced {
            vec![[0., 1.]] // Already clipped at gaps and jumps by trace::lines.
        } else {
            intervals(self.threshold, ctx, mesh, a, b, band)?
        };
        if reverse {
            ranges.reverse()
        }
        let location = |t: f64| [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), 0.];
        for i in ctx.steps(ranges.len())? {
            let [l, h] = ranges[i];
            let (first, last) = if reverse {
                (location(h), location(l))
            } else {
                (location(l), location(h))
            };
            if let Some(prior) = self.last.filter(|_| join && i == 0) {
                let d = gap(first, prior);
                if d > 1e-7
                    && d <= self.step + 1e-9
                    && intervals(self.threshold, ctx, mesh, prior, first, band)? == [[0., 1.]]
                {
                    let link = ctx.ball_chord(mesh, prior, first, self.radius, self.allow)?;
                    ctx.put("cut", at(prior, link[0]))?;
                    ctx.put("cut", at(first, link[1]))?;
                    self.last = Some(first)
                }
            }
            let n = ((gap(first, last) / self.step.min(self.radius)).ceil() as usize).max(1);
            let tip = |k: usize| {
                [
                    first[0] + (last[0] - first[0]) * k as f64 / n as f64,
                    first[1] + (last[1] - first[1]) * k as f64 / n as f64,
                    0.,
                ]
            };
            for k in ctx.steps(n)? {
                let (start, end) = (tip(k), tip(k + 1));
                let height = ctx.ball_chord(mesh, start, end, self.radius, self.allow)?;
                if self.last.is_none_or(|q| gap(start, q) > 1e-7)
                    || self.retract && i == 0 && k == 0
                {
                    if let Some(q) = self.last {
                        ctx.put("retract", at(q, self.safe))?
                    }
                    ctx.put("rapid", at(start, self.safe))?;
                    ctx.put("entry", at(start, height[0]))?;
                } else {
                    ctx.put("cut", at(start, height[0]))?
                }
                ctx.put("cut", at(end, height[1]))?;
                self.last = Some(end)
            }
        }
        Ok(ranges.len())
    }
}

fn layers(ctx: &mut Machine, top: f64, down: f64, safe: f64) -> Result<()> {
    let source = std::mem::take(&mut ctx.moves);
    ctx.path = 0;
    ctx.spend(source.len())?;
    let mut bottom = top;
    let mut pts = Vec::with_capacity(source.len());
    for m in source {
        let q = point(&m["xyz"])?;
        bottom = bottom.min(q[2]);
        pts.push((q, m["kind"] == "cut"));
    }
    if bottom >= top {
        return Err("no projected cut below stock top".into());
    }
    for layer in ctx.steps(((top - bottom) / down).ceil() as usize)? {
        let previous = top - layer as f64 * down;
        let limit = previous - down;
        let mut last = None;
        ctx.spend(pts.len() - 1)?;
        for pair in pts.windows(2) {
            let ((a, _), (b, cut)) = (pair[0], pair[1]);
            if cut && a[2].min(b[2]) < previous - 1e-9 {
                let start = at(a, a[2].max(limit));
                let end = at(b, b[2].max(limit));
                if last.is_none() {
                    ctx.put("rapid", at(start, safe))?;
                    ctx.put("entry", start)?;
                }
                // Suppress only roundoff at a shared chord endpoint.
                if start[..2] != end[..2] || (start[2] - end[2]).abs() > 1e-9 {
                    ctx.put("cut", end)?
                }
                last = Some(end);
            } else if let Some(q) = last.take() {
                ctx.put("retract", at(q, safe))?
            }
        }
        if let Some(q) = last {
            ctx.put("retract", at(q, safe))?
        }
    }
    Ok(())
}

pub(super) fn plan(
    ctx: &mut Machine,
    p: &Value,
    method: &str,
    zigzag: bool,
    connect: bool,
) -> Result<usize> {
    let mesh: Vec<Triangle> =
        serde_json::from_value(p["surface_mesh"].clone()).map_err(|e| e.to_string())?;
    let mut lo = mesh[0][0];
    let mut hi = lo;
    ctx.spend(mesh.len() * 4)?;
    for q in mesh.iter().flatten() {
        for k in 0..3 {
            lo[k] = lo[k].min(q[k]);
            hi[k] = hi[k].max(q[k])
        }
    }
    let allow = number(&p["allow"])?;
    let clearance = number(&p["safe"])?;
    let mut safe = hi[2] + clearance + allow + 0.002;
    let down = p["down"].as_f64().unwrap_or(0.);
    let top = p["stock_top_mm"].as_f64().unwrap_or(hi[2]);
    if down > 0. {
        if top < hi[2] - 1e-7 {
            return Err("projection stock top below model".into());
        }
        safe = safe.max(top + clearance);
    }
    let step = number(&p["surface_step"])?;
    let radius = number(&p["dia"])? / 2.;
    if step > 2. * radius {
        return Err("mesh stepover exceeds cutter diameter".into());
    }
    let center = |i: usize| {
        p["pattern_center"][i]
            .as_f64()
            .unwrap_or((lo[i] + hi[i]) / 2.)
    };
    let (x, y) = (center(0), center(1));
    let reach = (lo[0] - x)
        .abs()
        .max((hi[0] - x).abs())
        .hypot((lo[1] - y).abs().max((hi[1] - y).abs()));
    if reach <= 0. {
        return Err("degenerate machining patch".into());
    }
    let mut path = Projection {
        radius,
        allow,
        step,
        safe,
        threshold: p["split_angle"].as_f64().unwrap_or(45.).to_radians().tan(),
        retract: zigzag && !connect,
        last: None,
        traced: method == "mesh_trace",
    };
    let mut flips = 0;
    let mut join = false;
    if method == "mesh_radial" {
        let n = ((2. * PI * reach / step).ceil() as usize).max(3);
        for i in ctx.steps(n)? {
            let t = 2. * PI * i as f64 / n as f64;
            let reverse = zigzag && i % 2 == 1;
            let count = path.line(
                ctx,
                &mesh,
                [[x, y, 0.], [x + reach * t.cos(), y + reach * t.sin(), 0.]],
                0,
                join,
                reverse,
            )?;
            join = connect && count > 0;
            if reverse {
                flips += count
            }
        }
    } else if method == "mesh_trace" {
        let count = p["cad_drive_count"].as_f64().map_or(mesh.len(), |n| n as usize);
        let drive = mesh.get(..count).ok_or("invalid number of selected mesh facets")?;
        let lines = super::trace::lines(&p["path"], |a, b| {
            ctx.spend(drive.len() * 4)?;
            super::trace::spans(a, b, drive.iter().copied())
        }, super::MAX_MOVES)?;
        for line in lines {
            path.retract = line.retract;
            let ends = [[line.a[0], line.a[1], 0.], [line.b[0], line.b[1], 0.]];
            path.line(ctx, &mesh, ends, 0, false, false)?;
        }
    } else if method == "mesh_spiral" {
        let turns = (reach / step).ceil() + 1.;
        let angle = 2. * PI * turns;
        let n = (angle * ((turns * step + step / PI) / (8. * number(&p["chord"])?)).sqrt()).ceil()
            as usize;
        let mut prior = [x, y, 0.];
        path.retract = false;
        for i in ctx.steps(n)? {
            let t = (i + 1) as f64 * angle / n as f64;
            let r = t * step / (2. * PI);
            let [sx, sy] = crate::surface::spiral_xy(x, y, r, t);
            let end = [sx, sy, 0.];
            path.line(ctx, &mesh, [prior, end], 0, false, false)?;
            prior = end;
        }
    } else {
        let pad = radius + allow + 0.001 + step + 1e-7;
        let mut strip = vec![];
        for band in ctx.steps(2)? {
            join = false;
            let span = hi[band] - lo[band];
            let n = ((span / step).ceil() as usize).max(1);
            for i in ctx.steps(n + 1)? {
                let pos = lo[band] + span * i as f64 / n as f64;
                let line = if band == 0 {
                    [[pos, lo[1], 0.], [pos, hi[1], 0.]]
                } else {
                    [[lo[0], pos, 0.], [hi[0], pos, 0.]]
                };
                let reverse = zigzag && i % 2 == 1;
                let patch = if mesh.len() > 100 {
                    ctx.spend(mesh.len())?;
                    strip.clear();
                    strip.extend(
                        mesh.iter()
                            .filter(|f| {
                                f.iter().any(|q| q[band] <= pos + pad)
                                    && f.iter().any(|q| q[band] >= pos - pad)
                            })
                            .copied(),
                    );
                    &strip
                } else {
                    &mesh
                };
                let count = path.line(ctx, patch, line, band + 1, join, reverse)?;
                join = connect && count > 0;
                if reverse {
                    flips += count
                }
            }
        }
    }
    let q = path.last.ok_or("no reachable projected mesh curve")?;
    ctx.put("retract", at(q, safe))?;
    if down > 0. {
        layers(ctx, top, down, safe)?
    }
    Ok(flips)
}
