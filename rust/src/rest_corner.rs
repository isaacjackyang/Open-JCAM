// Automatic rest-material corner cleanup on a triangle mesh.
// Same steps as axiscam/rest_corner.py: drop the reference and current balls on an XY
// grid, compare their sphere envelopes, and cut where the current ball removes rest.
use crate::{surface, Result};
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};
type P = [f64; 3];
type Tri = [P; 3];
type Node = (usize, usize);

const NODE_LIMIT: usize = 250000;
const CONTACT_LIMIT: u64 = 30000000;
const MOVE_LIMIT: usize = 40000;

pub(crate) struct Field<'a> {
    mesh: &'a [Tri],
    lo: [f64; 2],
    size: f64,
    allow: f64,
    count: u64,
    limit: u64,
    bins: HashMap<(i64, i64), Vec<usize>>,
    boxes: Vec<[f64; 4]>,
}

impl<'a> Field<'a> {
    pub(crate) fn new(mesh: &'a [Tri], lo: [f64; 2], size: f64, allow: f64) -> Self {
        let mut field = Field {
            mesh,
            lo,
            size,
            allow,
            count: 0,
            limit: CONTACT_LIMIT,
            bins: HashMap::new(),
            boxes: Vec::new(),
        };
        for (n, f) in mesh.iter().enumerate() {
            let b = [
                f[0][0].min(f[1][0]).min(f[2][0]),
                f[0][0].max(f[1][0]).max(f[2][0]),
                f[0][1].min(f[1][1]).min(f[2][1]),
                f[0][1].max(f[1][1]).max(f[2][1]),
            ];
            field.boxes.push(b);
            for bj in field.cell(b[2], 1)..=field.cell(b[3], 1) {
                for bi in field.cell(b[0], 0)..=field.cell(b[1], 0) {
                    field.bins.entry((bi, bj)).or_default().push(n);
                }
            }
        }
        field
    }
    fn cell(&self, v: f64, k: usize) -> i64 {
        ((v - self.lo[k]) / self.size).floor() as i64
    }
    pub(crate) fn tip(&mut self, x: f64, y: f64, r: f64) -> Result<Option<f64>> {
        let reach = r + self.allow + 0.001;
        let (bi, bj) = (self.cell(x, 0), self.cell(y, 1));
        let mut best = f64::NEG_INFINITY;
        for oj in -1..=1 {
            for oi in -1..=1 {
                let Some(list) = self.bins.get(&(bi + oi, bj + oj)) else {
                    continue;
                };
                for &n in list {
                    let b = self.boxes[n];
                    if b[0] > x + reach || b[1] < x - reach || b[2] > y + reach || b[3] < y - reach
                    {
                        continue;
                    }
                    self.count += 1;
                    if self.count > self.limit {
                        return Err("rest detection workload exceeds budget".into());
                    }
                    best = best.max(surface::contact(x, y, &self.mesh[n], reach));
                }
            }
        }
        Ok((best != f64::NEG_INFINITY).then_some(best - r))
    }
}

impl Field<'_> {
    /// A polyline through grid points as lifted chords no longer than half the radius: each
    /// piece starts and ends at heights where the swept ball clears every facet.
    fn lifted(&mut self, pts: &[P], r: f64) -> Result<Option<Vec<P>>> {
        let mut out: Vec<P> = Vec::with_capacity(pts.len() * 2);
        for w in pts.windows(2) {
            let (a, b) = (w[0], w[1]);
            let n = ((b[0] - a[0]).hypot(b[1] - a[1]) / (r / 2.)).ceil().max(1.) as usize;
            for k in 0..n {
                let s = [a[0] + (b[0] - a[0]) * k as f64 / n as f64, a[1] + (b[1] - a[1]) * k as f64 / n as f64];
                let e = [a[0] + (b[0] - a[0]) * (k + 1) as f64 / n as f64, a[1] + (b[1] - a[1]) * (k + 1) as f64 / n as f64];
                let Some(h) = self.chord(s, e, r)? else { return Ok(None) };
                out.push([s[0], s[1], h[0]]);
                out.push([e[0], e[1], h[1]]);
            }
        }
        Ok(Some(out))
    }
    /// Tip heights at both ends of a straight move, lifted until the ball swept between them
    /// clears every facet; None off the surface.
    fn chord(&mut self, a: [f64; 2], b: [f64; 2], r: f64) -> Result<Option<[f64; 2]>> {
        let (Some(t0), Some(t1)) = (self.tip(a[0], a[1], r)?, self.tip(b[0], b[1], r)?) else {
            return Ok(None);
        };
        let reach = r + self.allow + 0.001;
        let (c0, c1) = (t0 + r, t1 + r);
        let (x0, x1, y0, y1) = (a[0].min(b[0]) - reach, a[0].max(b[0]) + reach, a[1].min(b[1]) - reach, a[1].max(b[1]) + reach);
        let mut seen = BTreeSet::new();
        let mut lift: f64 = 0.0;
        for bj in self.cell(y0, 1)..=self.cell(y1, 1) {
            for bi in self.cell(x0, 0)..=self.cell(x1, 0) {
                let Some(list) = self.bins.get(&(bi, bj)) else { continue };
                for &n in list {
                    let w = self.boxes[n];
                    if w[0] > x1 || w[1] < x0 || w[2] > y1 || w[3] < y0 || !seen.insert(n) {
                        continue;
                    }
                    lift = lift.max(surface::Facet::new(self.mesh[n]).swept_contact([a[0], a[1], c0], [b[0], b[1], c1], reach) - c0);
                }
            }
        }
        Ok(Some([t0 + lift, t1 + lift]))
    }
}

fn disk(r: f64, g: f64) -> Vec<(i64, i64, f64)> {
    let n = (r / g).floor() as i64;
    let mut out = Vec::new();
    for dj in -n..=n {
        for di in -n..=n {
            let d2 = (di as f64 * g) * (di as f64 * g) + (dj as f64 * g) * (dj as f64 * g);
            if d2 <= r * r {
                out.push((dj, di, (r * r - d2).sqrt()));
            }
        }
    }
    out
}

fn at<T: Copy>(grid: &[Vec<Option<T>>], j: i64, i: i64) -> Option<T> {
    if j < 0 || i < 0 || j as usize >= grid.len() || i as usize >= grid[0].len() {
        return None;
    }
    grid[j as usize][i as usize]
}

fn envelope(
    tips: &[Vec<Option<f64>>],
    i: usize,
    j: usize,
    r: f64,
    offsets: &[(i64, i64, f64)],
) -> f64 {
    let mut best = f64::INFINITY;
    for &(dj, di, h) in offsets {
        if let Some(t) = at(tips, j as i64 + dj, i as i64 + di) {
            best = best.min(t + r - h);
        }
    }
    best
}

fn runs(flags: &[bool]) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut start: Option<usize> = None;
    for (k, &v) in flags.iter().enumerate() {
        if v && start.is_none() {
            start = Some(k);
        }
        if !v {
            if let Some(s) = start.take() {
                out.push((s, k - 1));
            }
        }
    }
    if let Some(s) = start {
        out.push((s, flags.len() - 1));
    }
    out
}

fn refine(field: &mut Field, a: P, b: P, r: f64, depth: u32, out: &mut Vec<P>) -> Result<()> {
    let (mx, my) = ((a[0] + b[0]) / 2., (a[1] + b[1]) / 2.);
    let Some(z) = field.tip(mx, my, r)? else {
        return Ok(());
    };
    if depth >= 4 || z <= (a[2] + b[2]) / 2. + 0.001 {
        return Ok(());
    }
    let m = [mx, my, z];
    refine(field, a, m, r, depth + 1, out)?;
    out.push(m);
    refine(field, m, b, r, depth + 1, out)
}

fn offsets() -> Vec<(i64, i64)> {
    let mut v: Vec<(i64, i64)> = (-2..=2)
        .flat_map(|dj| (-2..=2).map(move |di| (dj, di)))
        .filter(|&(dj, di)| (dj != 0 || di != 0) && dj * dj + di * di <= 6)
        .collect();
    v.sort_by_key(|&(dj, di)| (dj * dj + di * di, dj, di));
    v
}

fn inside_turn(tips: &[Vec<Option<f64>>], i: usize, j: usize, pitch: f64) -> bool {
    let z = tips[j][i].unwrap();
    let (i, j) = (i as i64, j as i64);
    for (dj, di) in [(0, 1), (1, 0), (1, 1), (1, -1)] {
        if let (Some(a), Some(b)) = (at(tips, j-dj, i-di), at(tips, j+dj, i+di)) {
            let distance = pitch * (di as f64).hypot(dj as f64);
            if (a-z).atan2(distance) + (b-z).atan2(distance) > 0.15 {
                return true;
            }
        }
    }
    false
}

pub fn plan(p: &Value, progress: &mut dyn FnMut(&str, f64, f64)) -> Result<Value> {
    let mesh: Vec<Tri> =
        serde_json::from_value(p["surface_mesh"].clone()).map_err(|e| e.to_string())?;
    plan_on(p, &mesh, progress, 1, 1)
}

/// Plan on facets given apart from the parameters, such as a cached mesh's selected faces.
/// `scale` multiplies the grid and cutter-location budgets and `work` the contact-test budget:
/// 1 for inline faces; more on a cached mesh.
pub fn plan_on(p: &Value, mesh: &[Tri], progress: &mut dyn FnMut(&str, f64, f64), scale: usize, work: usize) -> Result<Value> {
    let num = |k: &str| p[k].as_f64().ok_or(format!("missing {k}"));
    let r = num("dia")? / 2.;
    let big = num("previous_dia")? / 2.;
    let allow = num("allow")?;
    let step = num("surface_step")?;
    let least = num("rest_min")?;
    let same = p.get("previous_allow").is_some();
    let extra = p["previous_allow"].as_f64().unwrap_or(allow) - allow;
    if same && ((big-r).abs() > 1e-8 || extra <= 0.) {
        return Err("same-tool cleanup requires equal diameters and a larger previous allowance".into());
    }
    if !same && big <= r + 0.001 {
        return Err("reference tool must be larger than the current tool".into());
    }
    if step > num("dia")? {
        return Err("mesh stepover exceeds cutter diameter".into());
    }
    let mut lo = [mesh[0][0][0], mesh[0][0][1]];
    let mut hi = lo;
    let mut top = mesh[0][0][2];
    for f in mesh {
        for q in f {
            lo = [lo[0].min(q[0]), lo[1].min(q[1])];
            hi = [hi[0].max(q[0]), hi[1].max(q[1])];
            top = top.max(q[2]);
        }
    }
    let g = step.min(r / 2.);
    let nx = ((hi[0] - lo[0]) / g).ceil() as usize + 1;
    let ny = ((hi[1] - lo[1]) / g).ceil() as usize + 1;
    if nx * ny > NODE_LIMIT * scale {
        return Err("rest detection grid exceeds budget; increase the stepover".into());
    }
    let mut field = Field::new(mesh, lo, big + allow + extra + 0.001, allow);
    field.limit = CONTACT_LIMIT * work as u64;
    let xs: Vec<f64> = (0..nx).map(|i| lo[0] + i as f64 * g).collect();
    let ys: Vec<f64> = (0..ny).map(|j| lo[1] + j as f64 * g).collect();
    let mut small = Vec::with_capacity(ny);
    let mut large = Vec::with_capacity(ny);
    for j in 0..ny {
        let mut a = Vec::with_capacity(nx);
        for &x in &xs {
            a.push(field.tip(x, ys[j], r)?);
        }
        let mut b = Vec::with_capacity(nx);
        for &x in &xs {
            b.push(field.tip(x, ys[j], big + extra)?.map(|z| z + extra));
        }
        small.push(a);
        large.push(b);
        progress("rest", (j + 1) as f64, ny as f64);
    }
    let near = disk(r, g);
    let far = disk(big, g);
    let mut reference: Vec<Vec<Option<f64>>> = vec![vec![None; nx]; ny];
    let mut nodes = 0;
    let mut deepest = 0_f64;
    for j in 0..ny {
        for i in 0..nx {
            let (Some(_), Some(l)) = (small[j][i], large[j][i]) else {
                continue;
            };
            if same && !inside_turn(&small, i, j, g) {
                continue;
            }
            let floor = envelope(&small, i, j, r, &near);
            if l - floor <= least {
                continue;
            }
            let ceiling = envelope(&large, i, j, big, &far);
            if ceiling - floor > least {
                reference[j][i] = Some(ceiling);
                nodes += 1;
                deepest = deepest.max(ceiling - floor);
            }
        }
    }
    // A node is a tool position when the current ball placed there cuts
    // below the reference envelope somewhere inside its own footprint.
    let mut rest: Vec<Vec<Option<f64>>> = vec![vec![None; nx]; ny];
    for j in 0..ny {
        for i in 0..nx {
            let Some(tip) = small[j][i] else { continue };
            let mut gain = 0_f64;
            for &(dj, di, h) in &near {
                if let Some(c) = at(&reference, j as i64 + dj, i as i64 + di) {
                    gain = gain.max(c - least - (tip + r - h));
                }
            }
            if gain > 0. {
                rest[j][i] = Some(gain);
            }
        }
    }
    let mut strokes: Vec<Vec<Node>> = Vec::new();
    if p["rest_mode"] == "multi" || p["rest_mode"] == "multi_pencil" {
        let k = ((step / g + 0.5).floor() as usize).max(1);
        for axis in 0..2 {
            let count = if axis == 0 { ny } else { nx };
            let mut order = 0;
            for line in (0..count).step_by(k) {
                let flags: Vec<bool> = if axis == 0 {
                    (0..nx).map(|i| rest[line][i].is_some()).collect()
                } else {
                    (0..ny).map(|j| rest[j][line].is_some()).collect()
                };
                let mut found: Vec<(usize, usize)> =
                    runs(&flags).into_iter().filter(|s| s.1 > s.0).collect();
                if found.is_empty() {
                    continue;
                }
                if order % 2 == 1 {
                    found = found.into_iter().rev().map(|(a, b)| (b, a)).collect();
                }
                order += 1;
                for (a, b) in found {
                    let span: Vec<usize> = if a <= b {
                        (a..=b).collect()
                    } else {
                        (b..=a).rev().collect()
                    };
                    strokes.push(
                        span.into_iter()
                            .map(|s| if axis == 0 { (line, s) } else { (s, line) })
                            .collect(),
                    );
                }
            }
        }
    }
    if p["rest_mode"] != "multi" {
        // Pencil, or multi_pencil: parallel passes and the pencil line along the corner.
        strokes.extend(pencil_strokes(&rest, nx, ny));
    }
    if strokes.is_empty() && !same {
        return Err("no rest material above the minimum thickness".into());
    }
    let mut paths: Vec<Vec<P>> = Vec::new();
    let mut highest = f64::NEG_INFINITY;
    let mut count = 0;
    for stroke in &strokes {
        let pts: Vec<P> = stroke
            .iter()
            .map(|&(j, i)| [xs[i], ys[j], small[j][i].unwrap()])
            .collect();
        let mut path = vec![pts[0]];
        for w in pts.windows(2) {
            refine(&mut field, w[0], w[1], r, 0, &mut path)?;
            path.push(w[1]);
        }
        count += path.len() + 2;
        if count > MOVE_LIMIT * scale {
            return Err("operation exceeds cutter location budget".into());
        }
        highest = path.iter().fold(highest, |h, q| h.max(q[2]));
        paths.push(path);
    }
    let safe = (top + num("safe")? + allow + 0.002).max(highest + num("safe")?);
    let mut moves = Vec::with_capacity(count);
    if let Some(link) = p.get("link_mm").and_then(Value::as_f64) {
        // Strokes in nearest-end order, each reversed when its far end is nearer; strokes whose
        // ends are within the link distance join through the ball resting on the surface.
        let mut left: Vec<Vec<P>> = paths;
        let mut at: Option<P> = None;
        let (mut id, mut links) = (0usize, 0usize);
        while !left.is_empty() {
            let here = at.unwrap_or(left[0][0]);
            let mut best = (f64::INFINITY, 0, false);
            for (k, path) in left.iter().enumerate() {
                for (q, flip) in [(path[0], false), (*path.last().unwrap(), true)] {
                    let d = (q[0] - here[0]).hypot(q[1] - here[1]);
                    if d < best.0 - 1e-9 {
                        best = (d, k, flip);
                    }
                }
            }
            let mut path = left.swap_remove(best.1);
            if best.2 {
                path.reverse();
            }
            // Through the grid points as lifted chords, so the swept ball clears the facets.
            if let Some(safe_path) = field.lifted(&path, r)? {
                path = safe_path;
            }
            let first = path[0];
            let mut joined = false;
            if let Some(a) = at {
                if best.0 <= link {
                    // Short pieces, each lifted so the swept ball clears the facets.
                    let n = (best.0 / (r / 2.)).ceil().max(1.) as usize;
                    let mut via = Vec::with_capacity(2 * n);
                    let mut ok = true;
                    for k in 0..n {
                        let s = [a[0] + (first[0] - a[0]) * k as f64 / n as f64, a[1] + (first[1] - a[1]) * k as f64 / n as f64];
                        let e = [a[0] + (first[0] - a[0]) * (k + 1) as f64 / n as f64, a[1] + (first[1] - a[1]) * (k + 1) as f64 / n as f64];
                        match field.chord(s, e, r)? {
                            Some(h) => {
                                via.push([s[0], s[1], h[0].max(if k == 0 { a[2] } else { f64::NEG_INFINITY })]);
                                via.push([e[0], e[1], h[1]]);
                            }
                            None => {
                                ok = false;
                                break;
                            }
                        }
                    }
                    if ok {
                        for q in &via {
                            moves.push(json!({"kind":"cut","xyz":q,"path":id}));
                        }
                        // Back down to the stroke's own start if the link ended above it.
                        moves.push(json!({"kind":"cut","xyz":first,"path":id}));
                        joined = true;
                        links += 1;
                    }
                }
                if !joined {
                    moves.push(json!({"kind":"retract","xyz":[a[0],a[1],safe],"path":id}));
                    id += 1;
                }
            }
            if !joined {
                moves.push(json!({"kind":"rapid","xyz":[first[0],first[1],safe],"path":id}));
                moves.push(json!({"kind":"entry","xyz":first,"path":id}));
            }
            for q in &path[1..] {
                moves.push(json!({"kind":"cut","xyz":q,"path":id}));
            }
            at = Some(*path.last().unwrap());
        }
        let a = at.unwrap();
        moves.push(json!({"kind":"retract","xyz":[a[0],a[1],safe],"path":id}));
        return Ok(json!({
            "method":"mesh_rest_corner","machine":"xyz","coordinates":"XYZ",
            "verification":"mesh_ball_envelope_rest","moves":moves,
            "rest_nodes":nodes,"max_rest_mm":deepest,"rest_passes":strokes.len(),"links":links,
            "detection_grid_mm":g,"reference_dia_mm":p["previous_dia"]
        }));
    }
    for (id, path) in paths.iter().enumerate() {
        let (first, last) = (path[0], *path.last().unwrap());
        moves.push(json!({"kind":"rapid","xyz":[first[0],first[1],safe],"path":id}));
        for (n, q) in path.iter().enumerate() {
            moves.push(json!({"kind":if n == 0 {"entry"} else {"cut"},"xyz":q,"path":id}));
        }
        moves.push(json!({"kind":"retract","xyz":[last[0],last[1],safe],"path":id}));
    }
    Ok(json!({
        "method":"mesh_rest_corner","machine":"xyz","coordinates":"XYZ",
        "verification":"mesh_ball_envelope_rest","moves":moves,
        "rest_nodes":nodes,"max_rest_mm":deepest,"rest_passes":paths.len(),
        "detection_grid_mm":g,"reference_dia_mm":p["previous_dia"]
    }))
}

/// Pencil strokes: chains of crest nodes of the removal depth across X or Y.
fn pencil_strokes(rest: &[Vec<Option<f64>>], nx: usize, ny: usize) -> Vec<Vec<Node>> {
    let mut strokes: Vec<Vec<Node>> = Vec::new();
    // Pencil points are crest nodes of the removal depth across X or Y.
    let mut chosen: BTreeSet<Node> = BTreeSet::new();
    for j in 0..ny {
        for i in 0..nx {
            let Some(v) = rest[j][i] else { continue };
            for (dj, di) in [(0_usize, 1_usize), (1, 0)] {
                // Outside the grid counts as level ground, not as a drop.
                let mut lo_v = v;
                let mut hi_v = v;
                if j >= dj && i >= di {
                    lo_v = rest[j - dj][i - di].unwrap_or(0.);
                }
                if j + dj < ny && i + di < nx {
                    hi_v = rest[j + dj][i + di].unwrap_or(0.);
                }
                if v >= lo_v && v >= hi_v && v > lo_v.min(hi_v) + 1e-6 {
                    chosen.insert((j, i));
                }
            }
        }
    }
    let offs = offsets();
    let shift = |c: Node, o: (i64, i64)| -> Option<Node> {
        let (j, i) = (c.0 as i64 + o.0, c.1 as i64 + o.1);
        (j >= 0 && i >= 0).then_some((j as usize, i as usize))
    };
    let degree: HashMap<Node, usize> = chosen
        .iter()
        .map(|&c| {
            (
                c,
                offs.iter()
                    .filter(|&&o| shift(c, o).is_some_and(|n| chosen.contains(&n)))
                    .count(),
            )
        })
        .collect();
    let mut left = chosen.clone();
    while !left.is_empty() {
        let start = *left.iter().min_by_key(|c| (degree[c], c.0, c.1)).unwrap();
        left.remove(&start);
        let mut chain = vec![start];
        loop {
            let cur = *chain.last().unwrap();
            let next = offs
                .iter()
                .filter_map(|&o| shift(cur, o))
                .find(|n| left.contains(n));
            let Some(n) = next else { break };
            left.remove(&n);
            chain.push(n);
        }
        if chain.len() >= 3 {
            strokes.push(chain);
        }
    }
    strokes
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn v_valley_pencil_runs_along_the_bottom() {
        let mesh = json!([
            [[0, 0, -1], [10, 0, -6], [10, 20, -6]],
            [[0, 0, -1], [10, 20, -6], [0, 20, -1]],
            [[10, 0, -6], [20, 0, -1], [20, 20, -1]],
            [[10, 0, -6], [20, 20, -1], [10, 20, -6]]
        ]);
        let mut p = json!({"surface_mesh":mesh,"dia":4.0,"previous_dia":10.0,"rest_mode":"pencil","rest_min":0.02,"surface_step":0.5,"allow":0.0,"safe":4.0});
        let r = plan(&p, &mut |_, _, _| {}).unwrap();
        assert_eq!(r["rest_passes"], 1);
        assert!((r["max_rest_mm"].as_f64().unwrap() - 0.354102).abs() < 1e-5);
        for m in r["moves"].as_array().unwrap() {
            if m["kind"] == "cut" {
                assert_eq!(m["xyz"][0], 10.0);
            }
        }
        p["previous_dia"] = json!(3.0);
        assert!(plan(&p, &mut |_, _, _| {}).is_err());
    }
}
