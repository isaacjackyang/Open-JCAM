//! Native adaptive pocket clearing (SDD §12 G5), replacing the archived FreeCAD Adaptive2d
//! preparation script. It writes the same `prepared` regions that the `adaptive_pocket` recipe
//! runs, so the method, the MCP contract and saved projects are unchanged.
//!
//! The tool centre may stand wherever the wall clearance is at least the tool radius plus the
//! side stock. Each connected part of that region is entered with a helix at its widest point and
//! then cleared by engagement-controlled passes. A pass starts in cleared stock next to the
//! material and advances in fixed steps; each step turns towards the material (climb milling,
//! material on the right) as far as the material it cuts stays within the area of a straight cut
//! at the radial step and its contact angle within a quarter more than that cut's. A pass ends at
//! the walls or when it runs out of material. The next pass starts at the upstream end of the
//! nearest stretch of front, reached by a breadth-first search over cleared tool positions whose
//! path becomes the link; a link longer than eight diameters is a retract and a plunge into
//! cleared stock. Each part ends with a climb-milled pass along its walls. Paths are checked
//! against the exact walls before they are returned, and the motion is replayed on a fresh
//! material grid to report contact angle, plunge area, uncleared and unreachable area.
use serde_json::{json, Value};
use std::collections::HashMap;

type P = [f64; 2];

const ANGLE_SLACK: f64 = 1.25;
const MAX_NODES: usize = 6_000_000;
const MAX_VERTICES: usize = 4000;

fn sub(a: P, b: P) -> P {
    [a[0] - b[0], a[1] - b[1]]
}
fn add(a: P, b: P) -> P {
    [a[0] + b[0], a[1] + b[1]]
}
fn mul(a: P, k: f64) -> P {
    [a[0] * k, a[1] * k]
}
fn dot(a: P, b: P) -> f64 {
    a[0] * b[0] + a[1] * b[1]
}
fn cross(a: P, b: P) -> f64 {
    a[0] * b[1] - a[1] * b[0]
}
fn norm(a: P) -> f64 {
    a[0].hypot(a[1])
}
fn dist(a: P, b: P) -> f64 {
    norm(sub(a, b))
}

/// Closest point of segment ab to p.
fn closest(p: P, a: P, b: P) -> P {
    let ab = sub(b, a);
    let l2 = dot(ab, ab);
    if l2 <= 0.0 {
        return a;
    }
    let t = (dot(sub(p, a), ab) / l2).clamp(0.0, 1.0);
    add(a, mul(ab, t))
}

fn seg_dist(p: P, a: P, b: P) -> f64 {
    dist(p, closest(p, a, b))
}

fn orient(a: P, b: P, c: P) -> f64 {
    cross(sub(b, a), sub(c, a))
}

fn on_segment(a: P, b: P, p: P) -> bool {
    p[0] >= a[0].min(b[0]) && p[0] <= a[0].max(b[0]) && p[1] >= a[1].min(b[1]) && p[1] <= a[1].max(b[1])
}

/// Whether closed segments ab and cd share any point.
fn segments_meet(a: P, b: P, c: P, d: P) -> bool {
    let (d1, d2, d3, d4) = (orient(c, d, a), orient(c, d, b), orient(a, b, c), orient(a, b, d));
    if ((d1 > 0.0 && d2 < 0.0) || (d1 < 0.0 && d2 > 0.0)) && ((d3 > 0.0 && d4 < 0.0) || (d3 < 0.0 && d4 > 0.0)) {
        return true;
    }
    (d1 == 0.0 && on_segment(c, d, a))
        || (d2 == 0.0 && on_segment(c, d, b))
        || (d3 == 0.0 && on_segment(a, b, c))
        || (d4 == 0.0 && on_segment(a, b, d))
}

fn seg_seg_dist(a: P, b: P, c: P, d: P) -> f64 {
    if segments_meet(a, b, c, d) {
        return 0.0;
    }
    seg_dist(a, c, d).min(seg_dist(b, c, d)).min(seg_dist(c, a, b)).min(seg_dist(d, a, b))
}

fn point_in_ring(p: P, ring: &[P]) -> bool {
    let mut inside = false;
    let n = ring.len();
    for k in 0..n {
        let (a, b) = (ring[k], ring[(k + 1) % n]);
        if (a[1] > p[1]) != (b[1] > p[1]) && p[0] < a[0] + (p[1] - a[1]) * (b[0] - a[0]) / (b[1] - a[1]) {
            inside = !inside;
        }
    }
    inside
}

fn number(v: &Value, key: &str, default: Option<f64>) -> Result<f64, String> {
    match v.get(key) {
        None | Some(Value::Null) => default.ok_or_else(|| format!("adaptive pocket requires {key}")),
        Some(x) => x.as_f64().filter(|x| x.is_finite()).ok_or_else(|| format!("{key} must be a finite number")),
    }
}

fn ring(v: &Value) -> Result<Vec<P>, String> {
    let items = v.as_array().ok_or("invalid pocket ring")?;
    let mut pts: Vec<P> = Vec::new();
    for q in items {
        let q = q.as_array().filter(|q| q.len() == 2).ok_or("invalid pocket ring")?;
        let (x, y) = (q[0].as_f64().unwrap_or(f64::NAN), q[1].as_f64().unwrap_or(f64::NAN));
        if !(x.is_finite() && y.is_finite() && x.abs() <= 10000.0 && y.abs() <= 10000.0) {
            return Err("invalid pocket ring".into());
        }
        if pts.last() != Some(&[x, y]) {
            pts.push([x, y]);
        }
    }
    if pts.len() > 1 && pts.first() == pts.last() {
        pts.pop();
    }
    let area: f64 = (0..pts.len()).map(|k| cross(pts[k], pts[(k + 1) % pts.len()])).sum::<f64>() / 2.0;
    if pts.len() < 3 || area.abs() <= 1e-8 {
        return Err("invalid pocket ring".into());
    }
    Ok(pts)
}

/// Rejects self-intersecting, touching or overlapping rings and islands outside the pocket.
fn validate(rings: &[Vec<P>]) -> Result<(), String> {
    let edges: Vec<(usize, usize, P, P)> = rings
        .iter()
        .enumerate()
        .flat_map(|(r, ring)| (0..ring.len()).map(move |k| (r, k, ring[k], ring[(k + 1) % ring.len()])))
        .collect();
    if edges.len() > MAX_VERTICES {
        return Err(format!("pocket has more than {MAX_VERTICES} vertices"));
    }
    for (i, &(ri, ki, a, b)) in edges.iter().enumerate() {
        for &(rj, kj, c, d) in &edges[i + 1..] {
            if a[0].max(b[0]) < c[0].min(d[0]) || c[0].max(d[0]) < a[0].min(b[0]) || a[1].max(b[1]) < c[1].min(d[1]) || c[1].max(d[1]) < a[1].min(b[1]) {
                continue;
            }
            let n = rings[ri].len();
            if ri == rj && (kj == (ki + 1) % n || ki == (kj + 1) % n) {
                // Neighbours share one vertex; they must not fold back over each other.
                let (v, p, q) = if kj == (ki + 1) % n { (b, a, d) } else { (a, b, c) };
                let (u, w) = (sub(p, v), sub(q, v));
                if cross(u, w).abs() <= 1e-12 * (norm(u) * norm(w)).max(1e-30) && dot(u, w) > 0.0 {
                    return Err("invalid or self-intersecting pocket".into());
                }
                continue;
            }
            if segments_meet(a, b, c, d) {
                return Err(if ri == rj { "invalid or self-intersecting pocket" } else { "pocket rings must not touch or cross" }.into());
            }
        }
    }
    for (k, island) in rings.iter().enumerate().skip(1) {
        if !point_in_ring(island[0], &rings[0]) {
            return Err("island must be strictly inside pocket".into());
        }
        if rings[1..k].iter().any(|other| point_in_ring(island[0], other) || point_in_ring(other[0], island)) {
            return Err("overlapping islands".into());
        }
    }
    Ok(())
}

/// Wall segments in buckets for exact nearest-wall queries.
struct Walls {
    segs: Vec<(P, P)>,
    origin: P,
    g: f64,
    nx: usize,
    ny: usize,
    cells: Vec<Vec<u32>>,
}

impl Walls {
    fn new(segs: Vec<(P, P)>, g: f64) -> Walls {
        let (mut lo, mut hi) = ([f64::INFINITY; 2], [f64::NEG_INFINITY; 2]);
        for &(a, _) in &segs {
            for k in 0..2 {
                lo[k] = lo[k].min(a[k]);
                hi[k] = hi[k].max(a[k]);
            }
        }
        let nx = (((hi[0] - lo[0]) / g).floor() as usize + 1).max(1);
        let ny = (((hi[1] - lo[1]) / g).floor() as usize + 1).max(1);
        let mut cells = vec![Vec::new(); nx * ny];
        for (s, &(a, b)) in segs.iter().enumerate() {
            let samples = ((dist(a, b) / (g * 0.5)).ceil() as usize).max(1);
            for t in 0..=samples {
                let p = add(a, mul(sub(b, a), t as f64 / samples as f64));
                let (ci, cj) = (((p[0] - lo[0]) / g).floor() as i64, ((p[1] - lo[1]) / g).floor() as i64);
                for dj in -1..=1 {
                    for di in -1..=1 {
                        let (i, j) = (ci + di, cj + dj);
                        if i >= 0 && j >= 0 && (i as usize) < nx && (j as usize) < ny {
                            let cell = &mut cells[j as usize * nx + i as usize];
                            if cell.last() != Some(&(s as u32)) {
                                cell.push(s as u32);
                            }
                        }
                    }
                }
            }
        }
        Walls { segs, origin: lo, g, nx, ny, cells }
    }

    /// Distance from p to the nearest wall and the nearest wall point, searched up to `cap`.
    fn nearest(&self, p: P, cap: f64) -> (f64, P) {
        let (d, q, _) = self.nearest_wall(p, cap);
        (d, q)
    }

    /// As `nearest`, with the index of the nearest wall segment.
    fn nearest_wall(&self, p: P, cap: f64) -> (f64, P, usize) {
        let ci = ((p[0] - self.origin[0]) / self.g).floor() as i64;
        let cj = ((p[1] - self.origin[1]) / self.g).floor() as i64;
        let (mut best, mut at, mut wall) = (f64::INFINITY, p, usize::MAX);
        let reach = self.nx.max(self.ny) as i64 + 2 + ci.unsigned_abs().max(cj.unsigned_abs()) as i64;
        for k in 0..=reach {
            for j in cj - k..=cj + k {
                if j < 0 || j as usize >= self.ny {
                    continue;
                }
                let step = if j == cj - k || j == cj + k { 1 } else { (2 * k).max(1) };
                let mut i = ci - k;
                while i <= ci + k {
                    if i >= 0 && (i as usize) < self.nx {
                        for &s in &self.cells[j as usize * self.nx + i as usize] {
                            let (a, b) = self.segs[s as usize];
                            let q = closest(p, a, b);
                            let d = dist(p, q);
                            if d < best {
                                best = d;
                                at = q;
                                wall = s as usize;
                            }
                        }
                    }
                    i += step;
                }
            }
            let bound = k as f64 * self.g;
            if best <= bound || bound >= cap {
                break;
            }
        }
        (best, at, wall)
    }

    /// Least distance from segment ab to the walls, searched up to `cap`.
    fn segment_clearance(&self, a: P, b: P, cap: f64) -> f64 {
        let lo = [a[0].min(b[0]) - cap, a[1].min(b[1]) - cap];
        let hi = [a[0].max(b[0]) + cap, a[1].max(b[1]) + cap];
        let cell = |v: f64, o: f64, n: usize| (((v - o) / self.g).floor().max(0.0) as usize).min(n - 1);
        let (i0, i1) = (cell(lo[0], self.origin[0], self.nx), cell(hi[0], self.origin[0], self.nx));
        let (j0, j1) = (cell(lo[1], self.origin[1], self.ny), cell(hi[1], self.origin[1], self.ny));
        let mut best = cap;
        for j in j0..=j1 {
            for i in i0..=i1 {
                for &s in &self.cells[j * self.nx + i] {
                    let (c, d) = self.segs[s as usize];
                    best = best.min(seg_seg_dist(a, b, c, d));
                }
            }
        }
        best
    }
}

/// One-dimensional squared Euclidean distance transform (Felzenszwalb and Huttenlocher).
fn edt_1d(f: &[f64], out: &mut [f64], v: &mut [usize], z: &mut [f64]) {
    let n = f.len();
    let mut k = 0usize;
    v[0] = 0;
    z[0] = f64::NEG_INFINITY;
    z[1] = f64::INFINITY;
    for q in 1..n {
        let qf = q as f64;
        let mut s;
        loop {
            let p = v[k] as f64;
            s = ((f[q] + qf * qf) - (f[v[k]] + p * p)) / (2.0 * qf - 2.0 * p);
            if s <= z[k] {
                k -= 1;
            } else {
                break;
            }
        }
        k += 1;
        v[k] = q;
        z[k] = s;
        z[k + 1] = f64::INFINITY;
    }
    k = 0;
    for (q, o) in out.iter_mut().enumerate().take(n) {
        while z[k + 1] < q as f64 {
            k += 1;
        }
        let d = q as f64 - v[k] as f64;
        *o = d * d + f[v[k]];
    }
}

/// Euclidean distance (in grid steps) from every node to the nearest site.
fn edt(sites: &[bool], nx: usize, ny: usize) -> Vec<f32> {
    const FAR: f64 = 1e20;
    let mut g: Vec<f64> = sites.iter().map(|&s| if s { 0.0 } else { FAR }).collect();
    let n = nx.max(ny);
    let (mut f, mut out, mut v, mut z) = (vec![0.0; n], vec![0.0; n], vec![0usize; n], vec![0.0; n + 1]);
    for j in 0..ny {
        f[..nx].copy_from_slice(&g[j * nx..(j + 1) * nx]);
        edt_1d(&f[..nx], &mut out[..nx], &mut v, &mut z);
        g[j * nx..(j + 1) * nx].copy_from_slice(&out[..nx]);
    }
    for i in 0..nx {
        for j in 0..ny {
            f[j] = g[j * nx + i];
        }
        edt_1d(&f[..ny], &mut out[..ny], &mut v, &mut z);
        for j in 0..ny {
            g[j * nx + i] = out[j];
        }
    }
    g.iter().map(|&d| d.sqrt() as f32).collect()
}

/// The node grid over the pocket and the fields the planner works on.
struct Field {
    x0: f64,
    y0: f64,
    h: f64,
    nx: usize,
    ny: usize,
    /// Removable material: inside the pocket, outside the islands, beyond the side stock.
    material: Vec<bool>,
    /// Wall clearance in mm: exact near the planning thresholds, within 0.71 h elsewhere.
    clear: Vec<f32>,
    /// Connected tool-centre region of each node, or -1.
    label: Vec<i32>,
}

impl Field {
    fn pos(&self, n: usize) -> P {
        [self.x0 + (n % self.nx) as f64 * self.h, self.y0 + (n / self.nx) as f64 * self.h]
    }
    /// The square holding p, as its lower-left node.
    fn square(&self, p: P) -> Option<usize> {
        let (fi, fj) = ((p[0] - self.x0) / self.h, (p[1] - self.y0) / self.h);
        if fi < 0.0 || fj < 0.0 {
            return None;
        }
        let (i, j) = (fi.floor() as usize, fj.floor() as usize);
        (i + 1 < self.nx && j + 1 < self.ny).then_some(j * self.nx + i)
    }
    fn corners(&self, s: usize) -> [usize; 4] {
        [s, s + 1, s + 1 + self.nx, s + self.nx]
    }
    /// Whether the whole square around p lies in tool-centre region `comp`.
    fn safe(&self, p: P, comp: i32) -> bool {
        let e = 1e-7 * self.h;
        [[0.0, 0.0], [-e, 0.0], [0.0, -e], [-e, -e]]
            .iter()
            .filter_map(|o| self.square(add(p, *o)))
            .any(|s| self.corners(s).iter().all(|&n| self.label[n] == comp))
    }
}

struct Settings {
    r: f64,
    side: f64,
    /// Least wall clearance of any tool centre: radius, side stock and a small margin.
    wall: f64,
    /// Node clearance of the planning region.
    region: f64,
    /// Clearance of the wall pass before simplification.
    profile: f64,
    simplify: f64,
}

/// Material state for the planner and for the replay check.
struct Material<'a> {
    f: &'a Field,
    cleared: Vec<bool>,
    r: f64,
}

impl<'a> Material<'a> {
    fn new(f: &'a Field, r: f64) -> Self {
        Material { f, cleared: vec![false; f.material.len()], r }
    }
    /// Node columns of row `j` inside the capsule of radius `r` around segment ab.
    fn span(&self, a: P, b: P, r: f64, j: usize) -> Option<(usize, usize)> {
        let f = self.f;
        let y = f.y0 + j as f64 * f.h;
        let (mut lo, mut hi) = (f64::INFINITY, f64::NEG_INFINITY);
        for c in [a, b] {
            let dy = y - c[1];
            if dy.abs() <= r {
                let w = (r * r - dy * dy).sqrt();
                lo = lo.min(c[0] - w);
                hi = hi.max(c[0] + w);
            }
        }
        let d = sub(b, a);
        let l = norm(d);
        if l > 0.0 {
            let n = [-d[1] / l * r, d[0] / l * r];
            let quad = [add(a, n), add(b, n), sub(b, n), sub(a, n)];
            for k in 0..4 {
                let (p, q) = (quad[k], quad[(k + 1) % 4]);
                if (p[1] - y) * (q[1] - y) <= 0.0 && p[1] != q[1] {
                    let x = p[0] + (y - p[1]) * (q[0] - p[0]) / (q[1] - p[1]);
                    lo = lo.min(x);
                    hi = hi.max(x);
                }
            }
        }
        if lo > hi {
            return None;
        }
        let i0 = ((lo - f.x0) / f.h).ceil().max(0.0) as usize;
        let i1 = ((hi - f.x0) / f.h).floor();
        if i1 < 0.0 {
            return None;
        }
        let i1 = (i1 as usize).min(f.nx - 1);
        (i0 <= i1).then_some((i0, i1))
    }
    fn rows(&self, lo: f64, hi: f64) -> std::ops::RangeInclusive<usize> {
        let f = self.f;
        let j0 = ((lo - f.y0) / f.h).ceil().max(0.0) as usize;
        let j1 = (((hi - f.y0) / f.h).floor().max(0.0) as usize).min(f.ny - 1);
        j0..=j1
    }
    /// Clears the material swept by a tool of radius `r` from a to b; returns the nodes cleared.
    fn sweep(&mut self, a: P, b: P, r: f64) -> usize {
        let mut count = 0;
        let nx = self.f.nx;
        for j in self.rows(a[1].min(b[1]) - r, a[1].max(b[1]) + r) {
            if let Some((i0, i1)) = self.span(a, b, r, j) {
                for n in j * nx + i0..=j * nx + i1 {
                    if self.f.material[n] && !self.cleared[n] {
                        self.cleared[n] = true;
                        count += 1;
                    }
                }
            }
        }
        count
    }
    /// As `sweep`, recording the nodes cleared.
    fn sweep_logged(&mut self, a: P, b: P, r: f64, log: &mut Vec<usize>) -> usize {
        let nx = self.f.nx;
        let before = log.len();
        for j in self.rows(a[1].min(b[1]) - r, a[1].max(b[1]) + r) {
            if let Some((i0, i1)) = self.span(a, b, r, j) {
                for n in j * nx + i0..=j * nx + i1 {
                    if self.f.material[n] && !self.cleared[n] {
                        self.cleared[n] = true;
                        log.push(n);
                    }
                }
            }
        }
        log.len() - before
    }
    /// Whether no removable material is left within the tool radius of p (less the grid step).
    fn free(&self, p: P) -> bool {
        let r = self.r - 1.5 * self.f.h;
        let nx = self.f.nx;
        for j in self.rows(p[1] - r, p[1] + r) {
            if let Some((i0, i1)) = self.span(p, p, r, j) {
                if (j * nx + i0..=j * nx + i1).any(|n| self.f.material[n] && !self.cleared[n]) {
                    return false;
                }
            }
        }
        true
    }
}

/// Level lines of a node field through the given squares, as polylines with a closed flag.
fn level_lines(f: &Field, value: &dyn Fn(usize) -> f64, squares: &[usize], level: f64) -> Vec<(Vec<P>, bool)> {
    let hid = |n: usize| 2 * n as u64;
    let vid = |n: usize| 2 * n as u64 + 1;
    let mut points: HashMap<u64, P> = HashMap::new();
    let mut segs: Vec<(u64, u64)> = Vec::new();
    for &s in squares {
        let c = f.corners(s);
        let v = c.map(value);
        let up = v.map(|x| x > level);
        // Edges: bottom c0-c1, right c1-c2, top c3-c2, left c0-c3.
        let edges = [(hid(c[0]), 0, 1), (vid(c[1]), 1, 2), (hid(c[3]), 3, 2), (vid(c[0]), 0, 3)];
        let mut cut = [false; 4];
        for (k, &(id, a, b)) in edges.iter().enumerate() {
            if up[a] != up[b] {
                cut[k] = true;
                points.entry(id).or_insert_with(|| {
                    let t = (level - v[a]) / (v[b] - v[a]);
                    let (pa, pb) = (f.pos(c[a]), f.pos(c[b]));
                    add(pa, mul(sub(pb, pa), t))
                });
            }
        }
        let ids: Vec<usize> = (0..4).filter(|&k| cut[k]).collect();
        match ids.len() {
            2 => segs.push((edges[ids[0]].0, edges[ids[1]].0)),
            4 => {
                let center = v.iter().sum::<f64>() / 4.0 > level;
                if center == up[0] {
                    segs.push((edges[0].0, edges[1].0));
                    segs.push((edges[2].0, edges[3].0));
                } else {
                    segs.push((edges[3].0, edges[0].0));
                    segs.push((edges[1].0, edges[2].0));
                }
            }
            _ => {}
        }
    }
    let mut adj: HashMap<u64, Vec<usize>> = HashMap::new();
    for (k, &(a, b)) in segs.iter().enumerate() {
        adj.entry(a).or_default().push(k);
        adj.entry(b).or_default().push(k);
    }
    let mut used = vec![false; segs.len()];
    let mut out = Vec::new();
    let mut starts: Vec<u64> = adj.iter().filter(|(_, v)| v.len() == 1).map(|(&e, _)| e).collect();
    starts.sort_unstable();
    let mut rest: Vec<u64> = segs.iter().map(|s| s.0).collect();
    rest.sort_unstable();
    for (open, list) in [(true, starts), (false, rest)] {
        for e0 in list {
            let Some(&k0) = adj[&e0].iter().find(|&&k| !used[k]) else { continue };
            let mut chain = vec![points[&e0]];
            let (mut e, mut k) = (e0, k0);
            loop {
                used[k] = true;
                let (a, b) = segs[k];
                e = if a == e { b } else { a };
                chain.push(points[&e]);
                match adj[&e].iter().find(|&&m| !used[m]) {
                    Some(&m) => k = m,
                    None => break,
                }
            }
            let closed = !open && e == e0;
            if closed {
                chain.pop();
            }
            if chain.len() >= 2 {
                out.push((chain, closed));
            }
        }
    }
    out
}

/// Douglas-Peucker simplification keeping every point within `eps` of the original path.
fn simplify(p: &[P], eps: f64) -> Vec<P> {
    if p.len() < 3 {
        return p.to_vec();
    }
    let mut keep = vec![false; p.len()];
    keep[0] = true;
    keep[p.len() - 1] = true;
    let mut stack = vec![(0usize, p.len() - 1)];
    while let Some((a, b)) = stack.pop() {
        let (mut far, mut at) = (0.0, a);
        for k in a + 1..b {
            let d = seg_dist(p[k], p[a], p[b]);
            if d > far {
                far = d;
                at = k;
            }
        }
        if far > eps {
            keep[at] = true;
            stack.push((a, at));
            stack.push((at, b));
        }
    }
    p.iter().zip(keep).filter(|(_, k)| *k).map(|(q, _)| *q).collect()
}

/// A connected tool-centre region: its entry (a helix of radius |start - center| about
/// `center`, or a plunge in open air where `start == center`) and its passes.
pub(crate) struct Region {
    pub center: P,
    pub start: P,
    pub runs: Vec<Vec<P>>,
}

/// The cutter and limits of one planning run.
pub(crate) struct Cutter {
    pub dia: f64,
    pub step: f64,
    pub tol: f64,
    pub side: f64,
    pub max_nodes: usize,
    pub max_regions: usize,
}

/// The walls around the removable material and the box the planning grid covers.
pub(crate) struct Pocket {
    pub segs: Vec<(P, P)>,
    pub lo: P,
    pub hi: P,
    /// Open stock: removable material lies only in this box. Tool positions that reach no
    /// material are open air beside the stock, where a region is entered without a helix.
    pub stock: Option<(P, P)>,
    /// The first `outer` segments only close the grid around open stock; no wall pass follows them.
    pub outer: usize,
}

/// The regions planned (or checked) and the replay report.
pub(crate) struct Planned {
    pub regions: Vec<Region>,
    pub report: Value,
    /// For open stock: where the replayed motion left no material (mesh roughing, native only).
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    pub cleared: Option<Cleared>,
}

/// Grid nodes with no removable material left after the replay, as bits.
#[cfg_attr(target_arch = "wasm32", allow(dead_code))]
pub(crate) struct Cleared {
    x0: f64,
    y0: f64,
    h: f64,
    nx: usize,
    ny: usize,
    bits: Vec<u64>,
}

#[cfg_attr(target_arch = "wasm32", allow(dead_code))]
impl Cleared {
    fn new(f: &Field, cleared: &[bool]) -> Cleared {
        let mut bits = vec![0u64; f.material.len().div_ceil(64)];
        for (n, (&m, &c)) in f.material.iter().zip(cleared).enumerate() {
            if !m || c {
                bits[n / 64] |= 1 << (n % 64);
            }
        }
        Cleared { x0: f.x0, y0: f.y0, h: f.h, nx: f.nx, ny: f.ny, bits }
    }
    /// The grid step in mm.
    pub fn step(&self) -> f64 {
        self.h
    }
    /// Whether no material is left within `radius` of p, ignoring the two-node fragments a
    /// grid replay leaves next to the swept edge; outside the grid there is none.
    pub fn disk_clear(&self, p: P, radius: f64) -> bool {
        let rr = radius - 2.0 * self.h;
        if rr <= 0.0 {
            return true;
        }
        let i0 = ((p[0] - rr - self.x0) / self.h).ceil().max(0.0) as usize;
        let j0 = ((p[1] - rr - self.y0) / self.h).ceil().max(0.0) as usize;
        let i1 = ((p[0] + rr - self.x0) / self.h).floor();
        let j1 = ((p[1] + rr - self.y0) / self.h).floor();
        if i1 < 0.0 || j1 < 0.0 {
            return true;
        }
        let (i1, j1) = ((i1 as usize).min(self.nx - 1), (j1 as usize).min(self.ny - 1));
        for j in j0..=j1 {
            for i in i0..=i1 {
                let q = [self.x0 + i as f64 * self.h, self.y0 + j as f64 * self.h];
                let n = j * self.nx + i;
                if dist(q, p) <= rr && self.bits[n / 64] & (1 << (n % 64)) == 0 {
                    return false;
                }
            }
        }
        true
    }
}

struct Planner<'a> {
    f: &'a Field,
    walls: &'a Walls,
    s: &'a Settings,
    live: Material<'a>,
    /// Removable material within reach of the tool-centre region.
    target: Vec<bool>,
    /// Contact samples just outside the tool periphery.
    ring: Vec<P>,
}

impl<'a> Planner<'a> {
    fn cut(&mut self, from: P, path: &[P]) -> f64 {
        let mut a = from;
        let mut n = 0;
        for &b in path {
            n += self.live.sweep(a, b, self.s.r);
            a = b;
        }
        n as f64 * self.f.h * self.f.h
    }

    /// Whether segment ab keeps the tool clear of the walls, with room for simplification.
    fn clear_to(&self, a: P, b: P) -> bool {
        self.walls.segment_clearance(a, b, self.s.wall + 1.0) >= self.s.wall + self.s.simplify
    }

    /// Whether uncut material (all, or only reachable material) lies within `radius` of p.
    fn uncut_within(&self, p: P, radius: f64, reachable: bool) -> bool {
        let nx = self.f.nx;
        for j in self.live.rows(p[1] - radius, p[1] + radius) {
            if let Some((i0, i1)) = self.live.span(p, p, radius, j) {
                let row = j * nx;
                if (row + i0..=row + i1).any(|n| !self.live.cleared[n] && if reachable { self.target[n] } else { self.f.material[n] }) {
                    return true;
                }
            }
        }
        false
    }

    /// Material a move from p to q would cut (mm², the uncut material in the tool disc at q
    /// outside the disc at p) and the contact angle at q (degrees).
    fn engagement(&self, p: P, q: P) -> (f64, f64) {
        let f = self.f;
        let r = self.s.r;
        let mut count = 0usize;
        for j in self.live.rows(q[1] - r, q[1] + r) {
            let Some((i0, i1)) = self.live.span(q, q, r, j) else { continue };
            let row = j * f.nx;
            let mut add_range = |a: usize, b: usize| {
                for n in row + a..=row + b {
                    if f.material[n] && !self.live.cleared[n] {
                        count += 1;
                    }
                }
            };
            match self.live.span(p, p, r, j) {
                None => add_range(i0, i1),
                Some((b0, b1)) => {
                    if i0 < b0 {
                        add_range(i0, (b0 - 1).min(i1));
                    }
                    if i1 > b1 {
                        add_range((b1 + 1).max(i0), i1);
                    }
                }
            }
        }
        (count as f64 * f.h * f.h, self.contact(q))
    }

    /// Contact angle at q: the share of the ring just outside the tool that is uncut material.
    fn contact(&self, q: P) -> f64 {
        let f = self.f;
        let c = self.ring.iter().filter(|o| {
            let x = add(q, **o);
            let (i, j) = (((x[0] - f.x0) / f.h).round(), ((x[1] - f.y0) / f.h).round());
            if i < 0.0 || j < 0.0 || i as usize >= f.nx || j as usize >= f.ny {
                return false;
            }
            let n = j as usize * f.nx + i as usize;
            f.material[n] && !self.live.cleared[n]
        }).count();
        c as f64 * 360.0 / self.ring.len() as f64
    }

    /// Direction of travel at a cleared point next to material: along the cut edge, with the
    /// material on the right (climb milling with a clockwise spindle).
    fn heading_at(&self, p: P, reach: f64) -> Option<P> {
        let f = self.f;
        let mut m = [0.0, 0.0];
        let k = 72;
        for t in 0..k {
            let a = 2.0 * std::f64::consts::PI * t as f64 / k as f64;
            let u = [a.cos(), a.sin()];
            let x = add(p, mul(u, reach));
            let (i, j) = (((x[0] - f.x0) / f.h).round(), ((x[1] - f.y0) / f.h).round());
            if i < 0.0 || j < 0.0 || i as usize >= f.nx || j as usize >= f.ny {
                continue;
            }
            let n = j as usize * f.nx + i as usize;
            if self.target[n] && !self.live.cleared[n] {
                m = add(m, u);
            }
        }
        let l = norm(m);
        (l > 1e-9).then(|| [-m[1] / l, m[0] / l])
    }

    /// One engagement-controlled pass from a cleared start. Each step of length `delta` turns
    /// towards the material as far as the cut area stays within `area` and the contact angle
    /// within `angle`; the pass ends at the walls or when it runs out of material, and is cut
    /// back to its last productive step.
    fn pass(&mut self, start: P, mut heading: P, delta: f64, area: f64, angle: f64) -> (Vec<P>, f64) {
        use std::f64::consts::{FRAC_PI_2, PI};
        let r = self.s.r;
        let h2 = self.f.h * self.f.h;
        let (mut p, mut path, mut removed, mut idle) = (start, Vec::new(), 0.0, 0.0);
        let mut log: Vec<usize> = Vec::new();
        let mut keep = 0;
        let ok = |a: f64, g: f64| a <= area && g <= angle;
        for _ in 0..200_000 {
            let th = heading[1].atan2(heading[0]);
            let eval = |phi: f64| -> Option<(f64, f64, P)> {
                let q = add(p, [delta * phi.cos(), delta * phi.sin()]);
                if !self.clear_to(p, q) {
                    return None;
                }
                let (a, g) = self.engagement(p, q);
                Some((a, g, q))
            };
            // From the cleared side (left) towards the material (right): the last acceptable
            // heading before the first one that cuts too much.
            let mut best: Option<(f64, f64, P)> = None;
            let mut bad: Option<f64> = None;
            for k in 0..=12 {
                let phi = th + FRAC_PI_2 - k as f64 * PI / 12.0;
                match eval(phi) {
                    Some((a, g, q)) if ok(a, g) => best = Some((phi, a, q)),
                    _ if best.is_some() => {
                        bad = Some(phi);
                        break;
                    }
                    _ => {}
                }
            }
            if let (Some(mut lo), Some(mut hi)) = (best, bad) {
                for _ in 0..3 {
                    let mid = (lo.0 + hi) / 2.0;
                    match eval(mid) {
                        Some((a, g, q)) if ok(a, g) => lo = (mid, a, q),
                        _ => hi = mid,
                    }
                }
                best = Some(lo);
            }
            let Some((_, a, q)) = best else { break };
            let n = self.live.sweep_logged(p, q, r, &mut log);
            removed += n as f64 * h2;
            heading = mul(sub(q, p), 1.0 / delta);
            path.push(q);
            p = q;
            if a < 0.02 * area {
                idle += delta;
                if idle > 2.0 * r {
                    break;
                }
            } else {
                idle = 0.0;
                keep = path.len();
                log.clear();
            }
        }
        // Material swept after the last productive step stays for later passes.
        for &n in &log {
            self.live.cleared[n] = false;
            removed -= h2;
        }
        path.truncate(keep);
        (path, removed)
    }
}

/// A coarse grid of cleared tool positions for finding the next pass and the way to it.
struct Links {
    x0: f64,
    y0: f64,
    c: f64,
    nx: usize,
    ny: usize,
    /// Distance from a cell to material that makes it a pass start.
    reach: f64,
    /// 0 not free, 1 free with reachable material within `reach`, 2 free and done.
    state: Vec<u8>,
    dirty: Vec<bool>,
    safe: Vec<bool>,
    dead: Vec<bool>,
}

/// Where the next pass starts.
enum Next {
    /// Linked from the current position through cleared material.
    Link(Vec<P>),
    /// Reached by a retract and a plunge into cleared material.
    Jump(P),
}

impl Links {
    fn new(f: &Field, comp: i32, c: f64, reach: f64) -> Links {
        let nx = (((f.nx - 1) as f64 * f.h) / c).ceil() as usize + 1;
        let ny = (((f.ny - 1) as f64 * f.h) / c).ceil() as usize + 1;
        let mut safe = vec![false; nx * ny];
        for j in 0..ny {
            for i in 0..nx {
                safe[j * nx + i] = f.safe([f.x0 + i as f64 * c, f.y0 + j as f64 * c], comp);
            }
        }
        let n = nx * ny;
        Links { x0: f.x0, y0: f.y0, c, nx, ny, reach, state: vec![0; n], dirty: vec![true; n], safe, dead: vec![false; n] }
    }
    fn pos(&self, n: usize) -> P {
        [self.x0 + (n % self.nx) as f64 * self.c, self.y0 + (n / self.nx) as f64 * self.c]
    }
    fn cell(&self, p: P) -> Option<usize> {
        let (i, j) = (((p[0] - self.x0) / self.c).round(), ((p[1] - self.y0) / self.c).round());
        (i >= 0.0 && j >= 0.0 && (i as usize) < self.nx && (j as usize) < self.ny).then(|| j as usize * self.nx + i as usize)
    }
    /// Cells within `radius` of p.
    fn around(&self, p: P, radius: f64) -> Vec<usize> {
        let (i0, i1) = (((p[0] - radius - self.x0) / self.c).ceil().max(0.0) as usize, ((p[0] + radius - self.x0) / self.c).floor());
        let (j0, j1) = (((p[1] - radius - self.y0) / self.c).ceil().max(0.0) as usize, ((p[1] + radius - self.y0) / self.c).floor());
        if i1 < 0.0 || j1 < 0.0 {
            return Vec::new();
        }
        let (i1, j1) = ((i1 as usize).min(self.nx - 1), (j1 as usize).min(self.ny - 1));
        let mut out = Vec::new();
        for j in j0..=j1 {
            for i in i0..=i1 {
                let n = j * self.nx + i;
                if dist(self.pos(n), p) <= radius {
                    out.push(n);
                }
            }
        }
        out
    }
    /// Marks the cells whose state cutting along `path` may have changed.
    fn touch(&mut self, path: &[P], r: f64) {
        let radius = self.reach + r + self.c;
        for w in path.windows(2) {
            let l = dist(w[0], w[1]);
            let k = (l / self.c).ceil().max(1.0) as usize;
            for t in 0..=k {
                let p = add(w[0], mul(sub(w[1], w[0]), t as f64 / k as f64));
                for n in self.around(p, radius) {
                    if self.state[n] != 2 {
                        self.dirty[n] = true;
                    }
                }
            }
        }
        if let [p] = path {
            for n in self.around(*p, radius) {
                if self.state[n] != 2 {
                    self.dirty[n] = true;
                }
            }
        }
    }
    fn refresh(&mut self, pl: &Planner, n: usize) -> u8 {
        if !self.safe[n] || !self.dirty[n] {
            return if self.safe[n] { self.state[n] } else { 0 };
        }
        self.dirty[n] = false;
        let p = self.pos(n);
        self.state[n] = if pl.uncut_within(p, pl.s.r - 1.5 * pl.f.h, false) {
            0
        } else if pl.uncut_within(p, self.reach, true) {
            1
        } else {
            2
        };
        self.state[n]
    }
    /// Whether the tool can travel straight from a to b through cleared cells.
    fn visible(&mut self, pl: &Planner, a: P, b: P) -> bool {
        if !pl.clear_to(a, b) {
            return false;
        }
        let k = (dist(a, b) / (0.5 * self.c)).ceil().max(1.0) as usize;
        (1..k).all(|t| {
            let p = add(a, mul(sub(b, a), t as f64 / k as f64));
            self.cell(p).is_some_and(|n| self.refresh(pl, n) >= 1)
        })
    }
    /// Shortens a chain of cleared points by straight hops between the points it can see.
    fn pull(&mut self, pl: &Planner, pts: &[P]) -> Vec<P> {
        let mut out = Vec::new();
        let mut i = 0;
        while i + 1 < pts.len() {
            let mut j = i + 1;
            while j + 1 < pts.len() && j - i < 64 && self.visible(pl, pts[i], pts[j + 1]) {
                j += 1;
            }
            out.push(pts[j]);
            i = j;
        }
        out
    }
    /// Breadth-first search over cleared cells from p to the nearest cell for which `goal`
    /// holds; returns the cell and the travel to it, starting after p.
    fn search(&mut self, pl: &Planner, p: P, goal: &dyn Fn(&mut Links, &Planner, usize) -> bool) -> Option<(usize, Vec<P>)> {
        let mut from: Vec<usize> = vec![usize::MAX; self.state.len()];
        let mut queue = std::collections::VecDeque::new();
        let mut starts = self.around(p, 2.0 * self.c);
        starts.sort_by(|&a, &b| dist(self.pos(a), p).total_cmp(&dist(self.pos(b), p)));
        for n in starts {
            if self.refresh(pl, n) >= 1 && self.visible(pl, p, self.pos(n)) {
                from[n] = n;
                queue.push_back(n);
            }
        }
        let nx = self.nx as i64;
        while let Some(n) = queue.pop_front() {
            if goal(self, pl, n) {
                let mut chain = vec![n];
                let mut m = n;
                while from[m] != m {
                    m = from[m];
                    chain.push(m);
                }
                chain.reverse();
                let mut pts = vec![p];
                pts.extend(chain.iter().map(|&m| self.pos(m)));
                return Some((n, self.pull(pl, &pts)));
            }
            let (i, j) = ((n % self.nx) as i64, (n / self.nx) as i64);
            for (di, dj) in [(1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (1, -1), (-1, 1), (-1, -1)] {
                let (a, b) = (i + di, j + dj);
                if a < 0 || b < 0 || a >= nx || b >= self.ny as i64 {
                    continue;
                }
                let m = (b * nx + a) as usize;
                if from[m] != usize::MAX || self.refresh(pl, m) == 0 {
                    continue;
                }
                if di != 0 && dj != 0 {
                    let (o1, o2) = ((j * nx + a) as usize, (b * nx + i) as usize);
                    if self.refresh(pl, o1) == 0 || self.refresh(pl, o2) == 0 {
                        continue;
                    }
                }
                from[m] = n;
                queue.push_back(m);
            }
        }
        None
    }
    /// Whether a pass start at cell n begins a stretch of the front: the cell upstream of it,
    /// against the direction of cut, is no pass start.
    fn upstream_end(&mut self, pl: &Planner, n: usize) -> bool {
        let p = self.pos(n);
        let Some(t) = pl.heading_at(p, self.reach) else { return false };
        let b = sub(p, mul(t, 1.5 * self.c));
        !self.around(b, self.c).into_iter().any(|m| !self.dead[m] && self.refresh(pl, m) == 1)
    }
    /// The next pass start: the nearest one through cleared material, preferring the upstream
    /// end of a stretch of the front, or any one left.
    fn next(&mut self, pl: &Planner, p: P, max_travel: f64) -> Option<(P, Next)> {
        let frontier = |l: &mut Links, pl: &Planner, n: usize| !l.dead[n] && l.refresh(pl, n) == 1;
        let start = |l: &mut Links, pl: &Planner, n: usize| frontier(l, pl, n) && l.upstream_end(pl, n);
        let found = self.search(pl, p, &start).or_else(|| self.search(pl, p, &frontier));
        if let Some((n, travel)) = found {
            let mut len = 0.0;
            let mut a = p;
            for &b in &travel {
                len += dist(a, b);
                a = b;
            }
            let q = self.pos(n);
            return Some((q, if len <= max_travel { Next::Link(travel) } else { Next::Jump(q) }));
        }
        let mut best: Option<usize> = None;
        for n in 0..self.state.len() {
            if self.safe[n] && !self.dead[n] && self.refresh(pl, n) == 1 && best.is_none_or(|b| dist(self.pos(n), p) < dist(self.pos(b), p)) {
                best = Some(n);
            }
        }
        best.map(|n| (self.pos(n), Next::Jump(self.pos(n))))
    }
    /// Travel from p to q through cleared material, if there is a short enough way.
    fn route(&mut self, pl: &Planner, p: P, q: P, max_travel: f64) -> Option<Vec<P>> {
        let direct = |l: &mut Links, a: P, b: P| {
            pl.clear_to(a, b) && {
                let k = (dist(a, b) / (0.5 * l.c)).ceil().max(1.0) as usize;
                (0..=k).all(|t| pl.live.free(add(a, mul(sub(b, a), t as f64 / k as f64))))
            }
        };
        if direct(self, p, q) {
            return Some(vec![q]);
        }
        let near = |l: &mut Links, pl: &Planner, n: usize| dist(l.pos(n), q) <= 2.0 * l.c && l.visible(pl, l.pos(n), q) && direct(l, l.pos(n), q);
        let (_, mut travel) = self.search(pl, p, &near)?;
        travel.push(q);
        let mut len = 0.0;
        let mut a = p;
        for &b in &travel {
            len += dist(a, b);
            a = b;
        }
        (len <= max_travel).then_some(travel)
    }
}

/// Prepares an `adaptive_pocket` method project from a pocket description: `boundary`, optional
/// `islands`, `diameter_mm`, `radial_step_mm`, `depth_mm`, `stepdown_mm` and optional `side_mm`,
/// `tolerance_mm`, `clearance_mm`, `post`, `feed_mm_min`, `entry_feed_mm_min`, `spindle_rpm`.
pub fn prepare(source: &Value) -> Result<Value, String> {
    let dia = number(source, "diameter_mm", None)?;
    let step = number(source, "radial_step_mm", None)?;
    let tol = number(source, "tolerance_mm", Some(0.03))?;
    let depth = number(source, "depth_mm", None)?;
    let down = number(source, "stepdown_mm", None)?;
    let safe = number(source, "clearance_mm", Some(4.0))?;
    let side = number(source, "side_mm", Some(0.0))?;
    if !(dia > 0.0 && dia <= 1000.0 && 0.0 < step && step < dia && 0.0 < tol && tol < dia / 4.0) {
        return Err("invalid cutter, radial step or tolerance".into());
    }
    if !(depth > 0.0 && down > 0.0 && safe > 0.0) || !(0.0..1000.0).contains(&side) {
        return Err("depth, stepdown and clearance must be positive, with nonnegative side stock".into());
    }
    let mut rings = vec![ring(source.get("boundary").ok_or("adaptive pocket requires boundary")?)?];
    if let Some(islands) = source.get("islands").filter(|v| !v.is_null()) {
        for island in islands.as_array().ok_or("islands must be a list of rings")? {
            rings.push(ring(island)?);
        }
    }
    validate(&rings)?;
    let (mut lo, mut hi) = ([f64::INFINITY; 2], [f64::NEG_INFINITY; 2]);
    for p in &rings[0] {
        for k in 0..2 {
            lo[k] = lo[k].min(p[k]);
            hi[k] = hi[k].max(p[k]);
        }
    }
    let segs: Vec<(P, P)> = rings.iter().flat_map(|r| (0..r.len()).map(move |k| (r[k], r[(k + 1) % r.len()]))).collect();
    let given = source.get("prepared").or_else(|| source.pointer("/project/parameters/prepared"));
    let cutter = Cutter { dia, step, tol, side, max_nodes: MAX_NODES, max_regions: 128 };
    let planned = plan(&Pocket { segs, lo, hi, stock: None, outer: 0 }, &cutter, given)?;
    if planned.regions.is_empty() {
        return Err("no reachable region for selected cutter".into());
    }
    let regions_json: Vec<Value> = planned.regions.iter().map(|g| json!({"center": g.center, "start": g.start, "runs": g.runs})).collect();
    let project = json!({
        "version": 1,
        "method": "adaptive_pocket",
        "post": source.get("post").cloned().unwrap_or(json!("linuxcnc")),
        "feed_mm_min": number(source, "feed_mm_min", Some(240.0))?,
        "entry_feed_mm_min": number(source, "entry_feed_mm_min", Some(80.0))?,
        "spindle_rpm": source.get("spindle_rpm").cloned().unwrap_or(json!(3000)),
        "parameters": {
            "prepared": {"diameter": dia, "regions": regions_json},
            "depth": depth,
            "down": down,
            "safe": safe,
        },
    });
    Ok(json!({"project": project, "report": planned.report}))
}

/// Plans engagement-limited clearing inside the walls of `pocket`, or, given prepared regions,
/// only checks and replays them.
pub(crate) fn plan(pocket: &Pocket, cutter: &Cutter, given: Option<&Value>) -> Result<Planned, String> {
    let Cutter { dia, step, tol, side, max_nodes, max_regions } = *cutter;
    let (lo, hi) = (pocket.lo, pocket.hi);
    let r = dia / 2.0;
    // Grid step: the tolerance, at most an eighth of the radial step; coarser for large pockets,
    // where the walls stay exact and only the front spacing is resolved less finely.
    let span = [hi[0] - lo[0], hi[1] - lo[1]];
    let h = tol.min(step / 8.0).max(((span[0] + 4.0 * tol) * (span[1] + 4.0 * tol) / (max_nodes as f64 * 0.98)).sqrt());
    if h > step / 5.0 {
        return Err(format!("pocket is too large for a {step} mm radial step on a {max_nodes}-node grid; raise radial_step_mm"));
    }
    let simplify_eps = tol / 8.0;
    let margin = 0.001f64.min(tol / 20.0);
    let s = Settings {
        r,
        side,
        wall: r + side + margin,
        region: r + side + margin + simplify_eps + 0.7072 * h,
        profile: r + side + margin + simplify_eps,
        simplify: simplify_eps,
    };
    let nx = ((hi[0] - lo[0]) / h).ceil() as usize + 3;
    let ny = ((hi[1] - lo[1]) / h).ceil() as usize + 3;
    if nx.saturating_mul(ny) > max_nodes {
        return Err(format!(
            "pocket needs {} grid nodes at {:.4} mm; raise tolerance_mm or radial_step_mm (limit {max_nodes})",
            nx.saturating_mul(ny),
            h
        ));
    }
    let (x0, y0) = (lo[0] - h, lo[1] - h);
    let n_nodes = nx * ny;
    let walls = Walls::new(pocket.segs.clone(), (s.region * 2.0).max((hi[0] - lo[0]).max(hi[1] - lo[1]) / 512.0));

    // Inside the pocket and outside the islands, row by row.
    let mut inside = vec![false; n_nodes];
    for j in 0..ny {
        let y = y0 + j as f64 * h;
        let mut xs: Vec<f64> = Vec::new();
        for &(a, b) in &walls.segs {
            if (a[1] > y) != (b[1] > y) {
                xs.push(a[0] + (y - a[1]) * (b[0] - a[0]) / (b[1] - a[1]));
            }
        }
        xs.sort_by(f64::total_cmp);
        for pair in xs.chunks(2) {
            if pair.len() == 2 {
                let i0 = ((pair[0] - x0) / h).ceil().max(0.0) as usize;
                let i1 = (((pair[1] - x0) / h).floor() as usize).min(nx - 1);
                for i in i0..=i1 {
                    let x = x0 + i as f64 * h;
                    if x > pair[0] && x < pair[1] {
                        inside[j * nx + i] = true;
                    }
                }
            }
        }
    }
    // Sites for the distance transform: every node outside, and every node within 0.71 h of a
    // wall, so that the transform is within 0.71 h of the exact wall clearance everywhere.
    let mut sites: Vec<bool> = inside.iter().map(|&i| !i).collect();
    for &(a, b) in &walls.segs {
        let i0 = (((a[0].min(b[0]) - h - x0) / h).floor().max(0.0)) as usize;
        let i1 = ((((a[0].max(b[0]) + h - x0) / h).ceil()) as usize).min(nx - 1);
        let j0 = (((a[1].min(b[1]) - h - y0) / h).floor().max(0.0)) as usize;
        let j1 = ((((a[1].max(b[1]) + h - y0) / h).ceil()) as usize).min(ny - 1);
        for j in j0..=j1 {
            for i in i0..=i1 {
                if seg_dist([x0 + i as f64 * h, y0 + j as f64 * h], a, b) <= 0.7072 * h {
                    sites[j * nx + i] = true;
                }
            }
        }
    }
    let mut clear = edt(&sites, nx, ny);
    for (n, c) in clear.iter_mut().enumerate() {
        if !inside[n] {
            *c = -1.0;
            continue;
        }
        let approx = *c as f64 * h;
        *c = approx as f32;
        if approx >= s.region - 2.6 * h && approx <= s.region + 1.6 * h {
            let p = [x0 + (n % nx) as f64 * h, y0 + (n / nx) as f64 * h];
            *c = walls.nearest(p, s.region + 3.0 * h).0 as f32;
        }
    }
    // Removable material lies beyond the side stock; nodes near that offset get the exact distance.
    let in_stock = |n: usize| {
        let q = [x0 + (n % nx) as f64 * h, y0 + (n / nx) as f64 * h];
        pocket.stock.is_none_or(|(a, b)| (a[0]..=b[0]).contains(&q[0]) && (a[1]..=b[1]).contains(&q[1]))
    };
    let material: Vec<bool> = (0..n_nodes)
        .map(|n| {
            let c = clear[n] as f64;
            if !inside[n] || c < side - 1.5 * h || !in_stock(n) {
                return false;
            }
            if c > side + 1.5 * h {
                return true;
            }
            walls.nearest([x0 + (n % nx) as f64 * h, y0 + (n / nx) as f64 * h], side + 3.0 * h).0 >= side
        })
        .collect();
    let mut field = Field { x0, y0, h, nx, ny, material, clear, label: vec![-1; n_nodes] };
    // In open stock, the distance from each node to the material, in nodes.
    let air: Option<Vec<f32>> = pocket.stock.map(|_| edt(&field.material, nx, ny));
    let air_at = |p: P| -> f64 {
        let Some(d) = &air else { return 0.0 };
        let (i, j) = (((p[0] - x0) / h).round().clamp(0.0, (nx - 1) as f64) as usize, ((p[1] - y0) / h).round().clamp(0.0, (ny - 1) as f64) as usize);
        d[j * nx + i] as f64 * h
    };

    // Tool-centre regions, four-connected.
    let mut comps: Vec<Vec<usize>> = Vec::new();
    for n0 in 0..n_nodes {
        if field.label[n0] != -1 || !(field.clear[n0] as f64 >= s.region) {
            continue;
        }
        let id = comps.len() as i32;
        let mut stack = vec![n0];
        let mut nodes = Vec::new();
        field.label[n0] = id;
        while let Some(n) = stack.pop() {
            nodes.push(n);
            let (i, j) = (n % nx, n / nx);
            let mut visit = |m: usize| {
                if field.label[m] == -1 && field.clear[m] as f64 >= s.region {
                    field.label[m] = id;
                    stack.push(m);
                }
            };
            if i > 0 {
                visit(n - 1);
            }
            if i + 1 < nx {
                visit(n + 1);
            }
            if j > 0 {
                visit(n - nx);
            }
            if j + 1 < ny {
                visit(n + nx);
            }
        }
        comps.push(nodes);
    }
    if comps.len() > max_regions {
        return Err(format!("pocket splits into more than {max_regions} regions for this cutter"));
    }

    // Wall passes: level lines of the clearance at the profile offset, projected onto it exactly.
    let profile_value = |n: usize| field.clear[n] as f64;
    let mut squares = Vec::new();
    for j in 0..ny - 1 {
        for i in 0..nx - 1 {
            let sq = j * nx + i;
            let c = field.corners(sq).map(profile_value);
            let (mn, mx) = (c.iter().cloned().fold(f64::INFINITY, f64::min), c.iter().cloned().fold(f64::NEG_INFINITY, f64::max));
            if mn <= s.profile && mx > s.profile {
                squares.push(sq);
            }
        }
    }
    let mut loops: Vec<(Vec<P>, Vec<i32>)> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    for (mut pts, closed) in level_lines(&field, &profile_value, &squares, s.profile) {
        if !closed || pts.len() < 3 {
            continue;
        }
        for p in pts.iter_mut() {
            for _ in 0..4 {
                let (c, q) = walls.nearest(*p, s.profile * 4.0 + 1.0);
                if c <= 1e-12 {
                    break;
                }
                let g = mul(sub(*p, q), 1.0 / c);
                *p = add(*p, mul(g, s.profile - c));
                if (s.profile - c).abs() < 1e-9 {
                    break;
                }
            }
        }
        // Climb milling with a clockwise spindle: wall on the right, cleared side on the left.
        let mut turn = 0.0;
        for k in 0..pts.len() {
            let (a, b) = (pts[k], pts[(k + 1) % pts.len()]);
            let m = mul(add(a, b), 0.5);
            let (c, q) = walls.nearest(m, s.profile * 4.0 + 1.0);
            if c > 1e-12 {
                let t = sub(b, a);
                turn += dot([-t[1], t[0]], mul(sub(m, q), 1.0 / c));
            }
        }
        if turn < 0.0 {
            pts.reverse();
        }
        // A pass along the box around open stock, or anywhere out of reach of the material,
        // would only cut air.
        if pocket.outer > 0 && pts.iter().all(|&p| walls.nearest_wall(p, s.profile * 4.0 + 1.0).2 < pocket.outer) {
            continue;
        }
        if air.is_some() && pts.iter().all(|&p| air_at(p) > r + 2.0 * h) {
            continue;
        }
        let mut touched: Vec<i32> = Vec::new();
        for p in &pts {
            let (ci, cj) = (((p[0] - x0) / h).round() as i64, ((p[1] - y0) / h).round() as i64);
            for dj in -3..=3 {
                for di in -3..=3 {
                    let (i, j) = (ci + di, cj + dj);
                    if i >= 0 && j >= 0 && (i as usize) < nx && (j as usize) < ny {
                        let l = field.label[j as usize * nx + i as usize];
                        if l >= 0 && !touched.contains(&l) {
                            touched.push(l);
                        }
                    }
                }
            }
        }
        if !touched.is_empty() {
            loops.push((pts, touched));
        }
    }

    // Plan each region, or check paths prepared elsewhere against this pocket.
    let mut regions: Vec<Region> = Vec::new();
    if let Some(given) = given {
        let pt = |v: &Value| -> Result<P, String> {
            let a = v.as_array().filter(|a| a.len() == 2).ok_or("invalid prepared point")?;
            Ok([a[0].as_f64().ok_or("invalid prepared point")?, a[1].as_f64().ok_or("invalid prepared point")?])
        };
        if (given["diameter"].as_f64().unwrap_or(f64::NAN) - dia).abs() > 1e-6 {
            return Err("prepared paths are for another cutter diameter".into());
        }
        for g in given["regions"].as_array().ok_or("prepared paths need regions")? {
            let runs = g["runs"].as_array().ok_or("prepared region needs runs")?.iter()
                .map(|r| r.as_array().ok_or("invalid run".to_string()).and_then(|r| r.iter().map(pt).collect::<Result<Vec<P>, String>>()))
                .collect::<Result<Vec<_>, _>>()?;
            regions.push(Region { center: pt(&g["center"])?, start: pt(&g["start"])?, runs });
        }
    }
    let checking = !regions.is_empty();
    let mut skipped: Vec<Value> = Vec::new();
    let mut entered: Vec<bool> = vec![false; comps.len()];
    // In open stock, regions that reach no material get no motion.
    let empty: Vec<bool> = comps.iter().map(|nodes| air.as_ref().is_some_and(|d| nodes.iter().all(|&n| d[n] as f64 * h > r - h))).collect();
    let mut entries: Vec<Option<(P, f64)>> = vec![None; comps.len()];
    // In open stock a region with tool positions that reach no material starts at the one
    // nearest the material, in the air beside the stock, without a helix.
    for (k, nodes) in comps.iter().enumerate() {
        if empty[k] {
            entered[k] = true;
            continue;
        }
        if let Some(d) = &air {
            let free = nodes.iter().copied().filter(|&n| d[n] as f64 * h >= r + 1.5 * h);
            if let Some(best) = free.min_by(|&a, &b| d[a].total_cmp(&d[b]).then(a.cmp(&b))) {
                entered[k] = true;
                entries[k] = Some((field.pos(best), 0.0));
                continue;
            }
        }
        let &best = nodes.iter().max_by(|&&a, &&b| field.clear[a].total_cmp(&field.clear[b])).unwrap();
        let center = field.pos(best);
        let c = walls.nearest(center, f64::INFINITY).0;
        let rh = (dia / 4.0).min(c - s.wall);
        if rh < (0.02 * dia).max(h) {
            skipped.push(json!({"area_mm2": nodes.len() as f64 * h * h, "at": center, "reason": "no room for the entry helix"}));
            continue;
        }
        entered[k] = true;
        entries[k] = Some((center, rh));
    }
    // Engagement limits: each step of `delta` may cut at most the area of a straight cut at the
    // radial step, with no more contact than that cut.
    let delta = (2.0 * h).max((r / 5.0).min(step / 2.0));
    let area_max = delta * step;
    let angle_max = (1.0 - step / r).max(-1.0).acos().to_degrees() * ANGLE_SLACK;
    let ring: Vec<P> = {
        let rr = r - 0.75 * h;
        let m = 360;
        (0..m).map(|t| {
            let a = 2.0 * std::f64::consts::PI * t as f64 / m as f64;
            [rr * a.cos(), rr * a.sin()]
        }).collect()
    };
    let cell = h.max((r / 4.0).min(step / 2.0));
    let reach = r + step;
    let max_travel = 8.0 * dia;
    let mut planner = Planner { f: &field, walls: &walls, s: &s, live: Material::new(&field, r), target: Vec::new(), ring };
    for (k, _) in comps.iter().enumerate() {
        let Some((center, rh)) = entries[k].filter(|_| !checking) else { continue };
        let comp = k as i32;
        // Material this region can reach, found within the region's box grown by the radius.
        planner.target = reachable(&field, &comps[k], comp, r);
        let start = [center[0] + rh, center[1]];
        planner.live.sweep(center, center, rh + r);
        let mut links = Links::new(&field, comp, cell, reach);
        links.touch(&[center], rh + r);
        let mut runs: Vec<Vec<P>> = Vec::new();
        let mut run: Vec<P> = vec![start];
        let mut pos = start;
        let mut at_cell: Option<usize> = None;
        for _ in 0..1_000_000 {
            if let Some(heading) = planner.heading_at(pos, reach) {
                let (path, removed) = planner.pass(pos, heading, delta, area_max, angle_max);
                if removed < 0.5 * area_max {
                    if let Some(n) = at_cell.or_else(|| links.cell(pos)) {
                        links.dead[n] = true;
                    }
                }
                if !path.is_empty() {
                    let mut full = vec![pos];
                    full.extend_from_slice(&path);
                    links.touch(&full, r);
                    let full = simplify(&full, s.simplify);
                    run.extend_from_slice(&full[1..]);
                    pos = *full.last().unwrap();
                }
            } else if let Some(n) = at_cell.or_else(|| links.cell(pos)) {
                links.dead[n] = true;
            }
            let Some((q, next)) = links.next(&planner, pos, max_travel) else { break };
            at_cell = links.cell(q);
            match next {
                Next::Link(travel) => {
                    let mut full = vec![pos];
                    full.extend_from_slice(&travel);
                    planner.cut(pos, &travel);
                    links.touch(&full, r);
                    run.extend(travel);
                }
                Next::Jump(q) => {
                    // Plunge a little back from the material edge, into cleared stock.
                    let back = planner.heading_at(q, reach).map(|t| add(q, mul([-t[1], t[0]], 2.0 * h)));
                    let q = back.filter(|&b| planner.clear_to(q, b) && planner.live.free(b)).unwrap_or(q);
                    runs.push(std::mem::take(&mut run));
                    run.push(q);
                    pos = q;
                    continue;
                }
            }
            pos = q;
            if run.len() > 30000 {
                runs.push(std::mem::take(&mut run));
                run.push(pos);
            }
        }
        // Wall passes, each placed in the last entered region it touches.
        for (pts, touched) in &loops {
            if touched.iter().filter(|&&t| entered[t as usize] && !empty[t as usize]).max() != Some(&comp) {
                continue;
            }
            if touched.iter().any(|&t| !entered[t as usize]) {
                warnings.push("a wall pass touches a region without an entry and was left out".into());
                continue;
            }
            let mut pts = pts.clone();
            let near = (0..pts.len()).min_by(|&a, &b| dist(pts[a], pos).total_cmp(&dist(pts[b], pos))).unwrap();
            pts.rotate_left(near);
            let (mut extra, mut acc) = (vec![pts[0]], 0.0);
            for j in 1..pts.len() {
                if acc > step {
                    break;
                }
                acc += dist(pts[j - 1], pts[j]);
                extra.push(pts[j]);
            }
            pts.extend(extra);
            let start_wall = pts[0];
            let t = sub(pts[1], pts[0]);
            let tl = norm(t).max(1e-12);
            let left = [-t[1] / tl, t[0] / tl];
            let mut lead = vec![start_wall];
            for kk in [0.5, 1.0, 1.5, 2.0, 3.0] {
                let p = add(start_wall, mul(left, kk * step));
                let ok = field.safe(p, comp)
                    && walls.segment_clearance(p, start_wall, s.wall + 1.0) >= s.wall
                    && planner.live.free(p);
                if ok {
                    lead = vec![p, start_wall];
                    break;
                }
            }
            let entry = lead[0];
            match links.route(&planner, pos, entry, max_travel) {
                Some(travel) => {
                    let mut full = vec![pos];
                    full.extend_from_slice(&travel);
                    planner.cut(pos, &travel);
                    links.touch(&full, r);
                    run.extend(travel);
                }
                None => {
                    runs.push(std::mem::take(&mut run));
                    run.push(entry);
                }
            }
            let mut path = lead;
            path.extend_from_slice(&pts[1..]);
            let path = simplify(&path, s.simplify);
            planner.cut(entry, &path[1..]);
            links.touch(&path, r);
            run.extend_from_slice(&path[1..]);
            pos = *path.last().unwrap();
        }
        runs.push(run);
        let runs: Vec<Vec<P>> = runs
            .into_iter()
            .filter(|r| !r.is_empty())
            .map(|r| r.into_iter().map(|p| p.map(|v| (v * 1e6).round() / 1e6)).collect())
            .collect();
        if runs.len() > 4000 || runs.iter().any(|r| r.len() > 40000) {
            return Err("adaptive paths exceed 4000 runs or 40000 points per run; raise radial_step_mm or tolerance_mm".into());
        }
        regions.push(Region { center, start, runs });
    }
    if regions.is_empty() {
        let cleared = pocket.stock.map(|_| Cleared::new(&field, &vec![false; n_nodes]));
        return Ok(Planned { regions, report: json!({"regions": 0}), cleared });
    }

    // The returned paths against the exact walls.
    let mut min_clear = f64::INFINITY;
    for reg in &regions {
        min_clear = min_clear.min(walls.nearest(reg.center, f64::INFINITY).0 - dist(reg.start, reg.center));
        for run in &reg.runs {
            for w in run.windows(2) {
                min_clear = min_clear.min(walls.segment_clearance(w[0], w[1], s.wall + 1.0));
            }
            if run.len() == 1 {
                min_clear = min_clear.min(walls.nearest(run[0], s.wall + 1.0).0);
            }
        }
    }
    if min_clear < r + side - 1e-9 && !checking {
        return Err(format!("internal check failed: a path comes {:.6} mm from a wall", min_clear - r));
    }

    let (report, swept) = replay(&field, &s, &regions, step, skipped, warnings, min_clear - r, h);
    let cleared = pocket.stock.map(|_| Cleared::new(&field, &swept));
    Ok(Planned { regions, report, cleared })
}

/// Material nodes within one radius (less a node) of tool-centre region `comp`, whose nodes
/// are `nodes`: the distance transform runs only over the region's box grown by the radius.
fn reachable(f: &Field, nodes: &[usize], comp: i32, r: f64) -> Vec<bool> {
    let (nx, ny, h) = (f.nx, f.ny, f.h);
    let grow = (r / h).ceil() as usize + 2;
    let (mut i0, mut i1, mut j0, mut j1) = (usize::MAX, 0, usize::MAX, 0);
    for &n in nodes {
        let (i, j) = (n % nx, n / nx);
        i0 = i0.min(i);
        i1 = i1.max(i);
        j0 = j0.min(j);
        j1 = j1.max(j);
    }
    let (i0, j0) = (i0.saturating_sub(grow), j0.saturating_sub(grow));
    let (i1, j1) = ((i1 + grow).min(nx - 1), (j1 + grow).min(ny - 1));
    let (bw, bh) = (i1 - i0 + 1, j1 - j0 + 1);
    let mut sites = vec![false; bw * bh];
    for j in 0..bh {
        for i in 0..bw {
            sites[j * bw + i] = f.label[(j + j0) * nx + i + i0] == comp;
        }
    }
    let near = edt(&sites, bw, bh);
    let mut target = vec![false; nx * ny];
    for j in 0..bh {
        for i in 0..bw {
            let n = (j + j0) * nx + i + i0;
            target[n] = f.material[n] && (near[j * bw + i] as f64) * h <= r - h;
        }
    }
    target
}

/// Replays the prepared motion as the recipe runs it on a fresh material grid.
#[allow(clippy::too_many_arguments)]
fn replay(f: &Field, s: &Settings, regions: &[Region], step: f64, skipped: Vec<Value>, warnings: Vec<String>, wall_stock: f64, h: f64) -> (Value, Vec<bool>) {
    let r = s.r;
    let h2 = h * h;
    let mut m = Material::new(f, r);
    // Contact arc: points of the tool circle at the next position that are still uncut.
    let ring: Vec<P> = (0..360).map(|k| {
        let a = (k as f64 + 0.5).to_radians();
        [(r - 0.75 * h) * a.cos(), (r - 0.75 * h) * a.sin()]
    }).collect();
    let contact = |m: &Material, p: P| -> f64 {
        ring.iter().filter(|q| {
            let x = add(p, **q);
            let (i, j) = (((x[0] - f.x0) / f.h).round(), ((x[1] - f.y0) / f.h).round());
            if i < 0.0 || j < 0.0 || i as usize >= f.nx || j as usize >= f.ny {
                return false;
            }
            let n = j as usize * f.nx + i as usize;
            f.material[n] && !m.cleared[n]
        }).count() as f64
    };
    let (mut angle, mut plunge, mut length, mut points, mut runs) = (0.0f64, 0.0f64, 0.0, 0usize, 0usize);
    for g in regions {
        let rh = dist(g.start, g.center);
        m.sweep(g.center, g.center, rh + r);
        let mut pos = g.start;
        for (j, run) in g.runs.iter().enumerate() {
            runs += 1;
            points += run.len();
            if j > 0 {
                let pa = m.sweep(run[0], run[0], r) as f64 * h2;
                plunge = plunge.max(pa);
                pos = run[0];
            }
            for &q in run {
                let len = dist(pos, q);
                // Contact is sampled every twelfth of the radius, which overstates it by at most
                // 2.4 degrees on the side where the arc ends.
                let n = (len / (r / 12.0).max(h)).ceil().max(1.0) as usize;
                for t in 1..=n {
                    let a = add(pos, mul(sub(q, pos), (t - 1) as f64 / n as f64));
                    let b = add(pos, mul(sub(q, pos), t as f64 / n as f64));
                    let c = contact(&m, b);
                    angle = angle.max(c);
                    m.sweep(a, b, r);
                }
                length += len;
                pos = q;
            }
        }
    }
    let nominal = (1.0 - step / r).clamp(-1.0, 1.0).acos().to_degrees();
    // Tool-reachable material: within one radius of a centre with full wall clearance.
    let centres: Vec<bool> = (0..f.material.len()).map(|n| f.clear[n] as f64 >= r + s.side).collect();
    let reach = edt(&centres, f.nx, f.ny);
    let (mut uncleared, mut unreachable, mut removable, mut cleared) = (0.0, 0.0, 0.0, 0.0);
    for n in 0..f.material.len() {
        if !f.material[n] {
            continue;
        }
        removable += h2;
        if m.cleared[n] {
            cleared += h2;
        }
        let d = reach[n] as f64 * h;
        if d > r + h {
            unreachable += h2;
        } else if d <= r - 2.0 * h && !m.cleared[n] {
            uncleared += h2;
        }
    }
    let report = json!({
        "regions": regions.len(),
        "runs": runs,
        "points": points,
        "path_length_mm": (length * 1000.0).round() / 1000.0,
        "grid_mm": h,
        "radial_step_mm": step,
        "max_engagement_deg": angle,
        "straight_cut_engagement_deg": (nominal * 100.0).round() / 100.0,
        "max_plunge_area_mm2": (plunge * 1e4).round() / 1e4,
        "min_wall_stock_mm": (wall_stock * 1e6).floor() / 1e6,
        "removable_area_mm2": (removable * 1e3).round() / 1e3,
        "cleared_area_mm2": (cleared * 1e3).round() / 1e3,
        "uncleared_area_mm2": (uncleared * 1e4).round() / 1e4,
        "unreachable_area_mm2": (unreachable * 1e4).round() / 1e4,
        "skipped_regions": skipped,
        "warnings": warnings,
    });
    (report, m.cleared)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source() -> Value {
        json!({"boundary":[[0,0],[26,0],[26,10],[17,10],[17,19],[0,19]],"islands":[[[6,6],[6,10],[10,10],[10,6]]],"diameter_mm":3,"radial_step_mm":0.65,"depth_mm":2,"stepdown_mm":1,"side_mm":0.15,"tolerance_mm":0.04})
    }

    #[test]
    fn rejects_invalid_pockets() {
        let mut bad = source();
        bad["islands"] = json!([[[20, 5], [30, 5], [30, 8]]]);
        assert!(prepare(&bad).is_err());
        let mut bow = source();
        bow["boundary"] = json!([[0, 0], [10, 10], [10, 0], [0, 10]]);
        assert!(prepare(&bow).is_err());
        let mut step = source();
        step["radial_step_mm"] = json!(3);
        assert!(prepare(&step).is_err());
    }

    #[test]
    fn clears_the_example_pocket_within_the_step() {
        let out = prepare(&source()).unwrap();
        let rep = &out["report"];
        assert!(rep["min_wall_stock_mm"].as_f64().unwrap() >= 0.15, "{rep}");
        let nominal = rep["straight_cut_engagement_deg"].as_f64().unwrap();
        assert!(rep["max_engagement_deg"].as_f64().unwrap() <= nominal + 25.0, "{rep}");
        assert!(rep["max_plunge_area_mm2"].as_f64().unwrap() <= 0.05, "{rep}");
        eprintln!("{rep}");
        assert!(rep["uncleared_area_mm2"].as_f64().unwrap() <= 0.05, "{rep}");
    }
}

#[cfg(test)]
mod sweep_tests {
    use super::*;
    #[test]
    fn spans_match_brute_force() {
        let (nx, ny, h) = (200usize, 200usize, 0.05);
        let f = Field { x0: 0.0, y0: 0.0, h, nx, ny, material: vec![true; nx * ny], clear: vec![1.0; nx * ny], label: vec![0; nx * ny] };
        let mut bad = 0;
        for (a, b) in [([3.0, 3.0], [3.1, 3.05]), ([2.0, 5.0], [7.0, 4.0]), ([5.0, 5.0], [5.0, 5.0]), ([4.0, 2.0], [4.0, 8.0]), ([2.0, 2.0], [2.125, 2.0])] {
            let mut m = Material::new(&f, 1.5);
            m.sweep(a, b, 1.5);
            for n in 0..nx * ny {
                let inside = seg_dist(f.pos(n), a, b) <= 1.5;
                if inside != m.cleared[n] && (seg_dist(f.pos(n), a, b) - 1.5).abs() > 1e-9 {
                    bad += 1;
                }
            }
        }
        assert_eq!(bad, 0);
    }
}
