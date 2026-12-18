use crate::{validate, Move, Result};
use serde::Deserialize;
use serde_json::{json, Value};
pub const SCHEMA: &str = include_str!("../../schemas/surface.schema.json");
/// The settings a converted model starts from unless a template is given.
pub const TEMPLATE: &str = include_str!("../../examples/crown.surface.json");
/// The most facets a surface project holds (`triangles_mm` in the schema).
pub const MAX_FACETS: usize = 20_000;
type P = [f64; 3];
type Tri = [P; 3];
const EPS: f64 = 1e-10;
const MAX_PAIRS: usize = 2_000_000;

/// Spiral samples feed the facet clipper. A one-ulp difference in sin/cos
/// between the native and WASM math libraries can split one chord at a mesh
/// seam on only one target. Snap the analytic XY sample to 1e-10 mm before
/// clipping, without widening facets or changing contact heights or other paths.
pub(crate) fn spiral_xy(x: f64, y: f64, r: f64, t: f64) -> [f64; 2] {
    let snap = |v: f64| (v * 1e10).round() / 1e10;
    [snap(x + r * t.cos()), snap(y + r * t.sin())]
}

/// A standalone surface project for a mesh in mm: the template's settings (by default
/// `examples/crown.surface.json`) with the mesh, the stock top at the model's highest point and
/// the stock bottom at its lowest. The result is checked against the surface schema.
pub fn project(triangles: Vec<Tri>, template: Option<&Value>) -> Result<Value> {
    if triangles.is_empty() {
        return Err("the model has no facets".into());
    }
    if triangles.len() > MAX_FACETS {
        return Err(format!("the model has {} facets; a surface project holds {MAX_FACETS}", triangles.len()));
    }
    if triangles.iter().flatten().flatten().any(|k| !k.is_finite() || k.abs() > 10_000.0) {
        return Err("model coordinates must lie within ±10000 mm".into());
    }
    let z = triangles.iter().flatten().map(|p| p[2]);
    let (bottom, top) = z.fold((f64::INFINITY, f64::NEG_INFINITY), |(lo, hi), z| (lo.min(z), hi.max(z)));
    let mut job = match template {
        Some(t) => t.clone(),
        None => serde_json::from_str(TEMPLATE).map_err(|e| e.to_string())?,
    };
    let fields = job.as_object_mut().ok_or("the surface template must be a JSON object")?;
    fields.insert("triangles_mm".into(), json!(triangles));
    fields.insert("stock_top_mm".into(), json!(top));
    fields.insert("stock_bottom_mm".into(), json!(bottom));
    validate(&serde_json::from_str(SCHEMA).unwrap(), &job, "$").map_err(|e| format!("the surface template is not valid: {e}"))?;
    Ok(job)
}

#[derive(Deserialize)]
struct Input {
    triangles_mm: Vec<Tri>,
    ball_diameter_mm: f64,
    stepover_mm: f64,
    step_mm: f64,
    allowance_mm: f64,
    stock_top_mm: f64,
    clearance_mm: f64,
}
fn difference(a: P, b: P) -> P {
    std::array::from_fn(|k| a[k] - b[k])
}
fn cross(a: P, b: P) -> P {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

// Return the highest centre of a ball touching this facet at a fixed XY.
pub(crate) fn contact(x: f64, y: f64, tri: &Tri, r: f64) -> f64 {
    cap_contact(x, y, tri, r, false)
}
fn cap_contact(x: f64, y: f64, tri: &Tri, r: f64, flat: bool) -> f64 {
    let mut best = f64::NEG_INFINITY;
    for i in 0..3 {
        let a = tri[i];
        let b = tri[(i + 1) % 3];
        let [dx, dy, dz] = difference(b, a);
        let length = dx.hypot(dy);
        let (px, py) = (x - a[0], y - a[1]);
        if length == 0.0 {
            let h2 = r * r - px * px - py * py;
            if h2 >= -EPS {
                best = best.max(a[2].max(b[2]) + if flat { 0. } else { h2.max(0.0).sqrt() });
            }
            continue;
        }
        let (ux, uy) = (dx / length, dy / length);
        let along = px * ux + py * uy;
        let offset = px * uy - py * ux;
        let h2 = r * r - offset * offset;
        if h2 < -EPS {
            continue;
        }
        let half = h2.max(0.0).sqrt();
        let lo = (along - half).max(0.0);
        let hi = (along + half).min(length);
        if lo > hi + EPS {
            continue;
        }
        if flat {
            let extreme = if dz >= 0. { hi } else { lo };
            best = best.max(a[2] + extreme * dz / length);
            continue;
        }
        let s = (along + half * dz / length.hypot(dz)).max(lo).min(hi);
        best = best.max(a[2] + s * dz / length + (h2 - (s - along).powi(2)).max(0.0).sqrt());
    }
    let [a, b, c] = *tri;
    let u = difference(b, a);
    let v = difference(c, a);
    let [nx, ny, nz] = cross(u, v);
    if nz != 0.0 {
        let slope = nx.hypot(ny);
        let norm = (if flat {
            if slope == 0. {
                1.
            } else {
                slope
            }
        } else {
            slope.hypot(nz)
        })
        .copysign(nz);
        let (qx, qy) = (x - r * nx / norm - a[0], y - r * ny / norm - a[1]);
        let t = (qx * v[1] - qy * v[0]) / nz;
        let s = (u[0] * qy - u[1] * qx) / nz;
        if t.min(s).min(1.0 - t - s) >= -1e-12 {
            best = best.max(a[2] + t * u[2] + s * v[2] + if flat { 0. } else { r * nz / norm });
        }
    }
    best
}
pub(crate) struct Facet {
    tri: Tri,
    xmin: f64,
    xmax: f64,
    ymin: f64,
    ymax: f64,
}
impl Facet {
    pub(crate) fn new(tri: Tri) -> Self {
        let min = |k: usize| tri.iter().map(|p| p[k]).fold(f64::INFINITY, f64::min);
        let max = |k: usize| tri.iter().map(|p| p[k]).fold(f64::NEG_INFINITY, f64::max);
        Self {
            tri,
            xmin: min(0),
            xmax: max(0),
            ymin: min(1),
            ymax: max(1),
        }
    }
    fn interval(&self, y: f64) -> Option<(f64, f64)> {
        let [a, b, c] = self.tri;
        if cross(difference(b, a), difference(c, a))[2] == 0.0 {
            return None;
        }
        let (mut lo, mut hi) = (f64::INFINITY, f64::NEG_INFINITY);
        for i in 0..3 {
            let a = self.tri[i];
            let b = self.tri[(i + 1) % 3];
            let x = if a[1] == y {
                a[0]
            } else if a[1].min(b[1]) < y && y < a[1].max(b[1]) {
                a[0] + (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1])
            } else {
                continue;
            };
            lo = lo.min(x);
            hi = hi.max(x);
        }
        (hi > lo + EPS).then_some((lo, hi))
    }
    pub(crate) fn swept_contact(&self, p: P, q: P, r: f64) -> f64 {
        self.swept_cap_contact(p, q, r, false)
    }
    pub(crate) fn swept_cap_contact(&self, p: P, q: P, r: f64, flat: bool) -> f64 {
        let delta = difference(q, p);
        let far = self.tri.map(|v| difference(v, delta));
        let test = |tri: &Tri| cap_contact(p[0], p[1], tri, r, flat);
        let mut h = test(&self.tri).max(test(&far));
        // Upper hull of the facet swept opposite to the cutter translation.
        for i in 0..3 {
            let j = (i + 1) % 3;
            h = h.max(test(&[self.tri[i], self.tri[j], far[j]])).max(test(&[
                self.tri[i],
                far[j],
                far[i],
            ]));
        }
        h
    }
}
pub(crate) struct Finish {
    layers: usize,
    pub hits: Vec<Value>,
    pub moves: Vec<Move>,
    pub strokes: usize,
    pub safe: f64,
    pub lift: f64,
}
impl Finish {
    pub fn report(&self) -> Value {
        json!({"moves":self.moves,"stroke_count":self.strokes,"layer_count":self.layers,"fixture_hits":self.hits,"clearance_z_mm":self.safe,"max_segment_lift_mm":self.lift,"verification":"mesh_ball_swept_envelope"})
    }
}
pub(crate) fn plan(source: &Value) -> Result<Finish> {
    validate(&serde_json::from_str(SCHEMA).unwrap(), source, "$")?;
    let mut job: Input = serde_json::from_value(source.clone()).map_err(|e| e.to_string())?;
    let swap = source["scan_axis"] == "Y";
    if swap {
        for f in &mut job.triangles_mm {
            for p in f {
                p.swap(0, 1);
            }
        }
    }
    if let Some(bottom) = source["stock_bottom_mm"].as_f64() {
        if job.triangles_mm.iter().flatten().any(|p| p[2] < bottom) {
            return Err("stock bottom above model".into());
        }
    }
    let facets: Vec<_> = job.triangles_mm.into_iter().map(Facet::new).collect();
    let ymin = facets.iter().map(|f| f.ymin).fold(f64::INFINITY, f64::min);
    let ymax = facets
        .iter()
        .map(|f| f.ymax)
        .fold(f64::NEG_INFINITY, f64::max);
    let zmax = facets
        .iter()
        .flat_map(|f| f.tri.iter().map(|p| p[2]))
        .fold(f64::NEG_INFINITY, f64::max);
    let radius = job.ball_diameter_mm / 2.0;
    let reach = radius + job.allowance_mm + 0.001;
    if job.stock_top_mm < zmax || job.stepover_mm > job.ball_diameter_mm {
        return Err("stock top below model or stepover exceeds diameter".into());
    }
    let rows = ((ymax - ymin) / job.stepover_mm).ceil().max(1.0) as usize;
    if rows + 1 > MAX_PAIRS / facets.len() {
        return Err("surface workload exceeds limit".into());
    }
    let mut finish = Finish {
        moves: Vec::new(),
        strokes: 0,
        layers: 1,
        hits: Vec::new(),
        safe: job.stock_top_mm + job.allowance_mm + job.clearance_mm + 0.001,
        lift: 0.0,
    };
    let mut checks = 0_u64;
    let ordinate = |i: usize| {
        if i == rows {
            ymax
        } else {
            ymin + (ymax - ymin) * i as f64 / rows as f64
        }
    };
    let mut ys: Vec<f64> = (0..=rows).map(ordinate).collect();
    let dy = (ymax - ymin) / rows as f64;
    for f in &facets {
        if dy == 0.0 || f.ymax <= f.ymin {
            continue;
        }
        let first = (((f.ymin - ymin) / dy).ceil() as usize).min(rows);
        let first_y = ordinate(first);
        if (first_y >= f.ymax || (first_y == f.ymin && first_y + dy >= f.ymax))
            && f.interval(first_y).is_none()
            && f.interval(ordinate(first + 1)).is_none()
        {
            ys.push((f.ymin + f.ymax) / 2.0);
        }
    }
    ys.sort_by(f64::total_cmp);
    ys.dedup();
    if ys.len() > MAX_PAIRS / facets.len() {
        return Err("surface workload exceeds limit".into());
    }
    for (row, y) in ys.into_iter().enumerate() {
        let band: Vec<_> = facets
            .iter()
            .filter(|f| f.ymin - reach <= y && y <= f.ymax + reach)
            .collect();
        let mut spans: Vec<_> = band.iter().filter_map(|f| f.interval(y)).collect();
        spans.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let mut joined = Vec::<(f64, f64)>::new();
        for (lo, hi) in spans {
            if let Some(prev) = joined.last_mut() {
                if lo <= prev.1 + EPS {
                    prev.1 = prev.1.max(hi);
                    continue;
                }
            }
            joined.push((lo, hi));
        }
        if row % 2 == 1 {
            joined.reverse();
        }
        for (lo, hi) in joined {
            let n = ((hi - lo) / job.step_mm).ceil().max(1.0) as usize;
            checks += (2 * n + 1) as u64 * band.len() as u64;
            if checks > MAX_PAIRS as u64 || finish.moves.len() + n + 3 > 30000 {
                return Err("surface workload exceeds limit".into());
            }
            let mut pts = Vec::with_capacity(n + 1);
            for j in 0..=n {
                let t = (if row % 2 == 1 { n - j } else { j }) as f64 / n as f64;
                let x = lo + (hi - lo) * t;
                let h = band
                    .iter()
                    .filter(|f| f.xmin - reach <= x && x <= f.xmax + reach)
                    .map(|f| contact(x, y, &f.tri, reach))
                    .fold(f64::NEG_INFINITY, f64::max);
                if !h.is_finite() {
                    return Err("unable to resolve surface contact".into());
                }
                pts.push([x, y, h - radius]);
            }
            let mut lift = vec![0.0_f64; n + 1];
            for (j, line) in pts.windows(2).enumerate() {
                let (p, q) = (line[0], line[1]);
                for facet in &band {
                    if facet.xmin > p[0].max(q[0]) + reach || facet.xmax < p[0].min(q[0]) - reach {
                        continue;
                    }
                    let need = facet.swept_contact(p, q, reach) - radius - p[2];
                    lift[j] = lift[j].max(need);
                    lift[j + 1] = lift[j + 1].max(need);
                }
            }
            for (p, dz) in pts.iter_mut().zip(lift) {
                p[2] += dz;
                finish.lift = finish.lift.max(dz);
                finish.safe = finish.safe.max(p[2] + job.clearance_mm);
            }
            let index = finish.strokes;
            let mut add = |kind, xyz| {
                finish.moves.push(Move {
                    kind,
                    xyz,
                    path: index,
                })
            };
            add("rapid", [pts[0][0], y, finish.safe]);
            for (i, &p) in pts.iter().enumerate() {
                add(if i == 0 { "entry" } else { "cut" }, p);
            }
            add("retract", [pts[n][0], y, finish.safe]);
            finish.strokes += 1;
        }
    }
    if finish.strokes == 0 {
        return Err("model has no machinable XY area".into());
    }
    for m in &mut finish.moves {
        if matches!(m.kind, "rapid" | "retract") {
            m.xyz[2] = finish.safe;
        }
    }
    if swap {
        for m in &mut finish.moves {
            m.xyz.swap(0, 1);
        }
    }
    if let Some(step) = source["stepdown_mm"].as_f64() {
        let low = finish
            .moves
            .iter()
            .map(|m| m.xyz[2])
            .fold(f64::INFINITY, f64::min);
        let layers = ((job.stock_top_mm - low) / step).ceil().max(1.0) as usize;
        if layers > 30000 / finish.moves.len() {
            return Err("layered toolpath exceeds move limit".into());
        }
        let base = std::mem::take(&mut finish.moves);
        for layer in 0..layers {
            let floor = job.stock_top_mm - (layer + 1) as f64 * step;
            for m in &base {
                let mut xyz = m.xyz;
                xyz[2] = xyz[2].max(floor);
                finish.moves.push(Move {
                    kind: m.kind,
                    xyz,
                    path: layer * finish.strokes + m.path,
                });
            }
        }
        finish.strokes *= layers;
        finish.layers = layers;
    }
    finish.hits = crate::fixture::inspect(source, &finish.moves)?;
    Ok(finish)
}
