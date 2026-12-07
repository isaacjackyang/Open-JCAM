//! Revolved profiles from models. A turned part's meridian (its section by a half-plane through
//! the spindle axis) is split into the outside chain and the bore chain a lathe job reads; an
//! STL mesh is sectioned here, a STEP or IGES solid by Open CASCADE in the native engine, which
//! hands its exact lines and arcs to `outline`. `project` builds a lathe job around a profile.

use super::geom::*;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::f64::consts::PI;

type R<T> = Result<T, String>;
pub type V = [f64; 3];

pub fn v_sub(a: V, b: V) -> V {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
pub fn v_add(a: V, b: V) -> V {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}
pub fn v_mul(a: V, s: f64) -> V {
    [a[0] * s, a[1] * s, a[2] * s]
}
pub fn v_dot(a: V, b: V) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
pub fn v_cross(a: V, b: V) -> V {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}
pub fn v_len(a: V) -> f64 {
    v_dot(a, a).sqrt()
}
pub fn v_unit(a: V) -> V {
    v_mul(a, 1.0 / v_len(a))
}

/// The spindle axis of a model: a point on it and its unit direction.
#[derive(Clone, Copy, Debug)]
pub struct Axis {
    pub point: V,
    pub dir: V,
}

impl Axis {
    /// The position along the axis.
    pub fn s(&self, p: V) -> f64 {
        v_dot(v_sub(p, self.point), self.dir)
    }
    /// The part of p - point square to the axis.
    pub fn radial(&self, p: V) -> V {
        let d = v_sub(p, self.point);
        v_sub(d, v_mul(self.dir, v_dot(d, self.dir)))
    }
    /// (position along the axis, distance from it).
    pub fn st(&self, p: V) -> P {
        [self.s(p), v_len(self.radial(p))]
    }
    /// A unit vector square to the axis.
    pub fn any_radial(&self) -> V {
        let a = self.dir;
        let other = if a[0].abs() < 0.9 { [1.0, 0.0, 0.0] } else { [0.0, 1.0, 0.0] };
        v_unit(v_cross(v_cross(a, other), a))
    }
}

/// Which end of the axis is the front face (the end away from the chuck).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Front {
    Auto,
    Plus,
    Minus,
}

impl Front {
    pub fn parse(text: &str) -> R<Front> {
        match text {
            "auto" => Ok(Front::Auto),
            "+" | "plus" => Ok(Front::Plus),
            "-" | "minus" => Ok(Front::Minus),
            other => Err(format!("front must be auto, + or -, not {other}")),
        }
    }
}

/// A meridian split into lathe chains, in lathe coordinates (z = 0 at the front face, negative
/// toward the chuck; x the radius).
pub struct Outline {
    pub od: Vec<Seg>,
    pub id: Vec<Seg>,
    pub length: f64,
    pub max_r: f64,
    /// The axis position of the front face, and +1 when the front faces +axis.
    pub s_front: f64,
    pub sign: f64,
    /// none, blind or through.
    pub bore: &'static str,
    pub warnings: Vec<String>,
}

/// Points snapped together within a tolerance.
struct Nodes {
    pts: Vec<P>,
    grid: HashMap<(i64, i64), Vec<usize>>,
    tol: f64,
}

impl Nodes {
    fn new(tol: f64) -> Self {
        Nodes { pts: Vec::new(), grid: HashMap::new(), tol }
    }
    fn key(&self, p: P) -> (i64, i64) {
        ((p[0] / (4.0 * self.tol)).floor() as i64, (p[1] / (4.0 * self.tol)).floor() as i64)
    }
    fn id(&mut self, p: P) -> usize {
        let (i, j) = self.key(p);
        for di in -1..=1 {
            for dj in -1..=1 {
                if let Some(list) = self.grid.get(&(i + di, j + dj)) {
                    if let Some(&k) = list.iter().find(|&&k| dist(self.pts[k], p) <= self.tol) {
                        return k;
                    }
                }
            }
        }
        self.pts.push(p);
        let k = self.pts.len() - 1;
        self.grid.entry((i, j)).or_default().push(k);
        k
    }
}

/// The element walk from `start` through `first`: each element with the node it reaches,
/// until a dead end, a branch or back at the start.
fn walk(start: usize, first: usize, list: &[(Seg, usize, usize)], adj: &[Vec<usize>]) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let (mut n, mut e) = (start, first);
    loop {
        let (_, a, b) = list[e];
        let next = if a == n { b } else { a };
        out.push((e, next));
        if next == start || adj[next].len() != 2 || out.len() > list.len() {
            break;
        }
        e = if adj[next][0] == e { adj[next][1] } else { adj[next][0] };
        n = next;
    }
    out
}

fn oriented(list: &[(Seg, usize, usize)], path: &[(usize, usize)]) -> Vec<Seg> {
    path.iter().map(|&(e, reached)| if list[e].2 == reached { list[e].0 } else { list[e].0.reversed() }).collect()
}

/// ∫ x (-dz) along a chain: larger for the outside path than for the way round the bore.
fn swept_area(chain: &[Seg]) -> f64 {
    chain.iter().map(|s| s.flatten(1e-4).windows(2).map(|q| 0.5 * (q[0][1] + q[1][1]) * (q[0][0] - q[1][0])).sum::<f64>()).sum()
}

/// Consecutive collinear lines and arcs on one circle as single elements.
pub fn merged(chain: Vec<Seg>, tol: f64) -> Vec<Seg> {
    let mut out: Vec<Seg> = Vec::new();
    for s in chain {
        if let Some(last) = out.last_mut() {
            match (*last, s) {
                (Seg::Line { a, b }, Seg::Line { b: c, .. }) => {
                    let ac = sub(c, a);
                    let along = dot(sub(b, a), ac) > 0.0 && dot(sub(c, b), ac) > 0.0;
                    if along && cross(sub(b, a), ac).abs() / norm(ac) < 0.05 * tol {
                        *last = Seg::Line { a, b: c };
                        continue;
                    }
                }
                (Seg::Arc { a, c, r, ccw, .. }, Seg::Arc { b, c: c2, r: r2, ccw: ccw2, .. })
                    if ccw == ccw2 && dist(c, c2) < tol && (r - r2).abs() < tol && (last.sweep() + s.sweep()).abs() < 2.0 * PI - 1e-6 =>
                {
                    *last = Seg::Arc { a, b, c, r, ccw };
                    continue;
                }
                _ => {}
            }
        }
        out.push(s);
    }
    out
}

/// Split meridian elements, given as (position along the axis, distance from it), into the
/// outside chain from the front face to the back face and the bore chain from the front face
/// to the axis (blind) or the back face (through). `tol` joins end points.
pub fn outline(elements: &[Seg], front: Front, tol: f64) -> R<Outline> {
    // Elements on the axis itself bound nothing.
    let elems: Vec<Seg> = elements
        .iter()
        .copied()
        .filter(|e| e.length() > tol && !(e.start()[1] < tol && e.end()[1] < tol && e.at(0.5)[1] < tol))
        .collect();
    if elems.is_empty() {
        return Err("the section through the axis is empty; check that the axis runs through the part".into());
    }
    let (mut lo, mut hi) = (f64::INFINITY, f64::NEG_INFINITY);
    for e in &elems {
        for p in split_at_vertical(e).iter().flat_map(|p| [p.start(), p.end()]) {
            lo = lo.min(p[0]);
            hi = hi.max(p[0]);
        }
    }
    let at_end = |w: f64| {
        let ts: Vec<f64> = elems.iter().flat_map(|e| [e.start(), e.end()]).filter(|p| (p[0] - w).abs() < tol).map(|p| p[1]).collect();
        (ts.iter().copied().fold(f64::INFINITY, f64::min), ts.iter().copied().fold(0.0, f64::max))
    };
    let ((hi_min, hi_max), (lo_min, lo_max)) = (at_end(hi), at_end(lo));
    let plus = match front {
        Front::Plus => true,
        Front::Minus => false,
        Front::Auto => {
            let (open_hi, open_lo) = (hi_min > tol && hi_min.is_finite(), lo_min > tol && lo_min.is_finite());
            if open_hi != open_lo {
                // A bore that opens at one end only is turned from that end.
                open_hi
            } else if (hi_max - lo_max).abs() > tol {
                // The larger end goes in the chuck.
                hi_max < lo_max
            } else {
                true
            }
        }
    };
    let (s_front, sign) = if plus { (hi, 1.0) } else { (lo, -1.0) };
    let length = hi - lo;
    let zmin = -length;
    let segs: Vec<Seg> = elems.iter().map(|e| e.map(|p| [sign * (p[0] - s_front), p[1]], sign < 0.0)).collect();

    let mut nodes = Nodes::new(tol);
    let mut list: Vec<(Seg, usize, usize)> = Vec::new();
    let mut seen: HashMap<(usize, usize), Vec<usize>> = HashMap::new();
    for s in segs {
        let (a, b) = (nodes.id(s.start()), nodes.id(s.end()));
        if a == b {
            continue;
        }
        // The same element twice (a section along a seam or a shared face) counts once.
        let key = (a.min(b), a.max(b));
        if seen.get(&key).is_some_and(|ks| ks.iter().any(|&k| dist(list[k].0.at(0.5), s.at(0.5)) < tol)) {
            continue;
        }
        seen.entry(key).or_default().push(list.len());
        list.push((s, a, b));
    }
    let pts = &nodes.pts;
    let mut adj = vec![Vec::new(); pts.len()];
    for (k, &(_, a, b)) in list.iter().enumerate() {
        adj[a].push(k);
        adj[b].push(k);
    }
    for (n, a) in adj.iter().enumerate() {
        let p = pts[n];
        if a.len() > 2 {
            return Err(format!("the section branches at z {:.3}, diameter {:.3}; the model is not a single closed solid", p[0], 2.0 * p[1]));
        }
        if a.len() == 1 && p[1] > tol {
            return Err(format!("the section outline is open at z {:.3}, diameter {:.3}; the model has a gap or is not a closed solid", p[0], 2.0 * p[1]));
        }
    }
    let near = |z: f64, w: f64| (z - w).abs() < tol;
    let pick = |w: f64, max: bool| {
        (0..pts.len()).filter(|&n| near(pts[n][0], w)).reduce(|a, b| if (pts[b][1] > pts[a][1]) == max { b } else { a })
    };
    let pf = pick(0.0, true).ok_or("no outline point lies on the front face")?;
    let pb = pick(zmin, true).ok_or("no outline point lies on the back face")?;

    let mut best: Option<(f64, Vec<(usize, usize)>)> = None;
    for &e in &adj[pf] {
        let w = walk(pf, e, &list, &adj);
        if let Some(k) = w.iter().position(|&(_, n)| n == pb) {
            let area = swept_area(&oriented(&list, &w[..=k]));
            if best.as_ref().is_none_or(|(a, _)| area > *a) {
                best = Some((area, w[..=k].to_vec()));
            }
        }
    }
    let od_path = best.ok_or("the outline does not run from the front face to the back face")?.1;
    let mut used: Vec<usize> = od_path.iter().map(|&(e, _)| e).collect();
    let od = oriented(&list, &od_path);

    let mut warnings = Vec::new();
    let qf = pick(0.0, false).unwrap();
    let (mut id, mut bore) = (Vec::new(), "none");
    if pts[qf][1] > tol && qf != pf {
        let on_front = |e: usize| {
            let s = list[e].0;
            near(s.start()[0], 0.0) && near(s.end()[0], 0.0) && near(s.at(0.5)[0], 0.0)
        };
        let first = adj[qf].iter().copied().find(|&e| !on_front(e)).ok_or("the bore at the front face has no wall")?;
        let w = walk(qf, first, &list, &adj);
        let path = match w.iter().position(|&(_, n)| near(pts[n][0], zmin)) {
            Some(k) => {
                bore = "through";
                &w[..=k]
            }
            None => {
                let last = w.last().map(|&(_, n)| n).unwrap_or(qf);
                if pts[last][1] > tol || last == qf {
                    return Err("the bore outline neither reaches the axis nor the back face".into());
                }
                bore = "blind";
                &w[..]
            }
        };
        used.extend(path.iter().map(|&(e, _)| e));
        id = oriented(&list, path);
    } else {
        let back_min = if plus { lo_min } else { hi_min };
        if back_min > tol && back_min.is_finite() {
            warnings.push(format!(
                "a bore of diameter {:.3} opens in the back face; it is not turned from the front, so turn it in a second setup",
                2.0 * back_min
            ));
        }
    }
    let faces = |e: usize| {
        let s = list[e].0;
        [0.0, zmin].iter().any(|&w| near(s.start()[0], w) && near(s.end()[0], w) && near(s.at(0.5)[0], w))
    };
    let other: Vec<usize> = (0..list.len()).filter(|e| !used.contains(e) && !faces(*e)).collect();
    if !other.is_empty() {
        let zs: Vec<f64> = other.iter().flat_map(|&e| [list[e].0.start()[0], list[e].0.end()[0]]).collect();
        warnings.push(format!(
            "{} outline elements between z {:.3} and {:.3} are neither on the outside nor on the bore from the front (a recess in a face or an inner void); they are not turned",
            other.len(),
            zs.iter().copied().fold(f64::INFINITY, f64::min),
            zs.iter().copied().fold(f64::NEG_INFINITY, f64::max)
        ));
    }
    for (chain, what) in [(&od, "outside"), (&id, "bore")] {
        for s in chain.iter() {
            for p in split_at_vertical(s) {
                if p.end()[0] > p.start()[0] + tol {
                    return Err(format!(
                        "the {what} outline turns back toward the front between z {:.3} and {:.3} (diameter {:.3} to {:.3}): an undercut that tools from the front cannot reach",
                        p.start()[0],
                        p.end()[0],
                        2.0 * p.start()[1],
                        2.0 * p.end()[1]
                    ));
                }
            }
        }
    }
    let max_r = od.iter().flat_map(|s| s.flatten(1e-4)).map(|p| p[1]).fold(0.0, f64::max);
    Ok(Outline { od: merged(od, tol), id: merged(id, tol), length, max_r, s_front, sign, bore, warnings })
}

/// The circle through three points as an arc from a through m to b, if they are not in line.
pub fn arc3(a: P, m: P, b: P) -> Option<Seg> {
    let (ab, am) = (sub(b, a), sub(m, a));
    let d = 2.0 * cross(am, ab);
    if d.abs() < 1e-12 * norm(ab).max(1e-300) * norm(am).max(1e-300) {
        return None;
    }
    let (l1, l2) = (dot(am, am), dot(ab, ab));
    let c = add(a, [(ab[1] * l1 - am[1] * l2) / d, (am[0] * l2 - ab[0] * l1) / d]);
    Some(Seg::Arc { a, b, c, r: dist(a, c), ccw: cross(sub(m, a), sub(b, m)) > 0.0 })
}

fn line_fits(pts: &[P], tol: f64) -> bool {
    let (a, b) = (pts[0], pts[pts.len() - 1]);
    let ab = sub(b, a);
    let l = norm(ab);
    if l < 1e-12 {
        return false;
    }
    pts.windows(2).all(|w| dot(sub(w[1], w[0]), ab) > 0.0) && pts[1..pts.len() - 1].iter().all(|&p| cross(sub(p, a), ab).abs() / l <= tol)
}

fn arc_fits(pts: &[P], tol: f64) -> Option<Seg> {
    let n = pts.len();
    let mut sign = 0.0;
    for w in pts.windows(3) {
        let (u, v) = (sub(w[1], w[0]), sub(w[2], w[1]));
        let turn = cross(u, v).atan2(dot(u, v));
        // Even, gentle turns of one hand: a tessellated arc, not a corner.
        if turn.abs() < 1e-6 || turn.abs() > PI / 4.0 || (sign != 0.0 && turn.signum() != sign) {
            return None;
        }
        sign = turn.signum();
    }
    let arc = arc3(pts[0], pts[n / 2], pts[n - 1])?;
    let Seg::Arc { c, r, .. } = arc else { return None };
    if (arc.sweep() > 0.0) != (sign > 0.0) || arc.sweep().abs() > 2.0 * PI - 1e-3 {
        return None;
    }
    pts.iter().all(|&p| (dist(p, c) - r).abs() <= tol).then_some(arc)
}

/// Lines and arcs through a polyline's points within `tol`; every element starts and ends on
/// a point of the polyline, so corners stay where they are.
pub fn fit(pts: &[P], tol: f64) -> Vec<Seg> {
    let n = pts.len();
    let mut out = Vec::new();
    let mut i = 0;
    while i + 1 < n {
        let mut jl = i + 1;
        while jl + 1 < n && line_fits(&pts[i..=jl + 1], tol) {
            jl += 1;
        }
        let (mut ja, mut arc) = (i, None);
        let mut j = i + 3;
        while j < n {
            match arc_fits(&pts[i..=j], tol) {
                Some(a) => {
                    ja = j;
                    arc = Some(a);
                    j += 1;
                }
                None => break,
            }
        }
        match arc {
            Some(a) if ja > jl => {
                out.push(a);
                i = ja;
            }
            _ => {
                out.push(Seg::Line { a: pts[i], b: pts[jl] });
                i = jl;
            }
        }
    }
    out
}

/// A chain's polyline (its line end points; arcs flattened) refitted with lines and arcs.
pub fn refit(chain: &[Seg], tol: f64) -> Vec<Seg> {
    let mut pts: Vec<P> = Vec::new();
    // A section through vertices rounded to single precision zigzags around them by a few
    // nanometres: points that close are one point.
    let close = 0.05 * tol;
    for s in chain {
        for p in s.flatten(tol * 0.1) {
            if pts.last().is_none_or(|&q| dist(q, p) > close) {
                pts.push(p);
            }
        }
    }
    if let (Some(&last), Some(end)) = (pts.last(), chain.last().map(|s| s.end())) {
        // Keep the chain's true end point.
        let k = pts.len() - 1;
        if dist(last, end) <= close {
            pts[k] = end;
        }
    }
    merged(fit(&pts, tol), tol)
}

/// The spindle axis of a mesh along x, y or z (`want`), or the best of the three: the one whose
/// vertices fall on the fewest rings (position along the axis and radius), with its centre
/// fitted to the largest ring. Returns the axis, the vertices on that ring and the ring share.
pub fn mesh_axis(vertices: &[V], want: Option<usize>) -> R<(Axis, usize, f64)> {
    if vertices.len() < 6 {
        return Err("the mesh has too few vertices for a turned part".into());
    }
    let (mut lo, mut hi) = ([f64::INFINITY; 3], [f64::NEG_INFINITY; 3]);
    for v in vertices {
        for k in 0..3 {
            lo[k] = lo[k].min(v[k]);
            hi[k] = hi[k].max(v[k]);
        }
    }
    let scale = v_len(v_sub(hi, lo)).max(1e-9);
    let gap = 1e-5 * scale;
    let mut best: Option<(Axis, usize, f64)> = None;
    for k in want.map_or(vec![0, 1, 2], |k| vec![k]) {
        let (u, w) = ((k + 1) % 3, (k + 2) % 3);
        let mut order: Vec<usize> = (0..vertices.len()).collect();
        order.sort_by(|&a, &b| vertices[a][k].total_cmp(&vertices[b][k]));
        let mut rings: Vec<&[usize]> = Vec::new();
        let mut start = 0;
        for i in 1..=order.len() {
            if i == order.len() || vertices[order[i]][k] - vertices[order[i - 1]][k] > gap {
                rings.push(&order[start..i]);
                start = i;
            }
        }
        // The centre by a least-squares circle through the vertices of the largest ring
        // that is not a single point.
        let ring = rings.iter().copied().max_by_key(|r| r.len()).unwrap();
        let (cu, cw) = circle_centre(ring.iter().map(|&i| [vertices[i][u], vertices[i][w]])).unwrap_or(((lo[u] + hi[u]) / 2.0, (lo[w] + hi[w]) / 2.0));
        let mut distinct = 0;
        for r in &rings {
            let mut radii: Vec<f64> = r.iter().map(|&i| (vertices[i][u] - cu).hypot(vertices[i][w] - cw)).collect();
            radii.sort_by(f64::total_cmp);
            distinct += 1 + radii.windows(2).filter(|p| p[1] - p[0] > 10.0 * gap).count();
        }
        let share = 1.0 - distinct as f64 / vertices.len() as f64;
        let mut point = [0.0; 3];
        point[u] = cu;
        point[w] = cw;
        let mut dir = [0.0; 3];
        dir[k] = 1.0;
        if best.as_ref().is_none_or(|b| share > b.2) {
            best = Some((Axis { point, dir }, ring.len(), share));
        }
    }
    Ok(best.unwrap())
}

/// The centre of the least-squares circle (Kåsa) through 2D points.
fn circle_centre(points: impl Iterator<Item = [f64; 2]>) -> Option<(f64, f64)> {
    let pts: Vec<[f64; 2]> = points.collect();
    if pts.len() < 3 {
        return None;
    }
    let n = pts.len() as f64;
    let (mx, my) = (pts.iter().map(|p| p[0]).sum::<f64>() / n, pts.iter().map(|p| p[1]).sum::<f64>() / n);
    let (mut suu, mut suv, mut svv, mut suuu, mut svvv, mut suvv, mut svuu) = (0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
    for p in &pts {
        let (u, v) = (p[0] - mx, p[1] - my);
        suu += u * u;
        suv += u * v;
        svv += v * v;
        suuu += u * u * u;
        svvv += v * v * v;
        suvv += u * v * v;
        svuu += v * u * u;
    }
    let det = suu * svv - suv * suv;
    if det.abs() < 1e-18 * (suu + svv).powi(2).max(1e-300) {
        return None;
    }
    let (b1, b2) = (0.5 * (suuu + suvv), 0.5 * (svvv + svuu));
    let uc = (b1 * svv - b2 * suv) / det;
    let vc = (suu * b2 - suv * b1) / det;
    Some((mx + uc, my + vc))
}

/// The section of a triangle mesh by the half-plane through the axis toward `radial` (a unit
/// vector square to the axis), as lines in (position along the axis, distance from it). Each
/// crossing point is computed once per mesh edge, so neighbouring triangles share it exactly.
pub fn mesh_meridian(vertices: &[V], triangles: &[[u32; 3]], axis: &Axis, radial: V) -> Vec<Seg> {
    let normal = v_cross(axis.dir, radial);
    let d: Vec<f64> = vertices.iter().map(|&v| v_dot(v_sub(v, axis.point), normal)).collect();
    let crossing = |i: u32, j: u32| {
        let (i, j) = (i.min(j) as usize, i.max(j) as usize);
        let t = d[i] / (d[i] - d[j]);
        let p = v_add(vertices[i], v_mul(v_sub(vertices[j], vertices[i]), t));
        let q = v_sub(p, axis.point);
        [v_dot(q, axis.dir), v_dot(q, radial)]
    };
    let mut out = Vec::new();
    for t in triangles {
        let side: Vec<bool> = t.iter().map(|&i| d[i as usize] >= 0.0).collect();
        if side[0] == side[1] && side[1] == side[2] {
            continue;
        }
        let mut ends = Vec::with_capacity(2);
        for k in 0..3 {
            let (a, b) = (k, (k + 1) % 3);
            if side[a] != side[b] {
                ends.push(crossing(t[a], t[b]));
            }
        }
        let (mut p, mut q) = (ends[0], ends[1]);
        if p[1] < 0.0 && q[1] < 0.0 {
            continue;
        }
        // Keep the half on the radial side, cut where it meets the axis.
        if p[1] < 0.0 || q[1] < 0.0 {
            let f = p[1] / (p[1] - q[1]);
            let m = [p[0] + (q[0] - p[0]) * f, 0.0];
            if p[1] < 0.0 {
                p = m;
            } else {
                q = m;
            }
        }
        if dist(p, q) > 1e-12 {
            out.push(Seg::Line { a: p, b: q });
        }
    }
    out
}

/// What profile extraction takes besides the model.
pub struct Options {
    /// 0, 1 or 2 for an axis along x, y or z; None to find it.
    pub axis: Option<usize>,
    pub front: Front,
    /// The fitting tolerance of lines and arcs to a mesh section.
    pub tolerance: f64,
}

impl Options {
    pub fn axis_name(text: &str) -> R<Option<usize>> {
        match text {
            "auto" => Ok(None),
            "x" => Ok(Some(0)),
            "y" => Ok(Some(1)),
            "z" => Ok(Some(2)),
            other => Err(format!("axis must be auto, x, y or z, not {other}")),
        }
    }
}

/// The profile of a turned part's triangle mesh: its axis, the section by the half-plane
/// through the vertex farthest from the axis (a meridian of the tessellation, so the section's
/// corners are mesh vertices on the true surface), and lines and arcs fitted to it.
pub fn from_mesh(vertices: &[V], triangles: &[[u32; 3]], o: &Options, source: Value) -> R<Value> {
    let (axis, ring, share) = mesh_axis(vertices, o.axis)?;
    let far = vertices.iter().copied().max_by(|a, b| v_len(axis.radial(*a)).total_cmp(&v_len(axis.radial(*b)))).unwrap();
    if v_len(axis.radial(far)) < 1e-9 {
        return Err("every vertex lies on the axis".into());
    }
    let radial = v_unit(axis.radial(far));
    let lines = mesh_meridian(vertices, triangles, &axis, radial);
    let scale = vertices.iter().map(|&v| v_len(v_sub(v, axis.point))).fold(0.0, f64::max);
    let mut out = outline(&lines, o.front, (2e-7 * scale).max(1e-7))?;
    out.od = refit(&out.od, o.tolerance);
    out.id = refit(&out.id, o.tolerance);
    if ring < 8 {
        out.warnings.push(format!("the mesh has only {ring} vertices around the axis; check that it is a turned part"));
    }
    if share < 0.5 {
        out.warnings.push(format!("only {:.0} % of the vertices lie on rings about the axis; the part may not be turned or the axis is wrong", 100.0 * share));
    }
    Ok(report(&out, &axis, source, o.tolerance, 4))
}

fn clean(v: f64) -> f64 {
    round_to(v, 6)
}

fn round_to(v: f64, digits: i32) -> f64 {
    let q = 10f64.powi(digits);
    let r = (v * q).round() / q;
    if r == 0.0 { 0.0 } else { r }
}

/// A chain as lathe profile points [z, diameter] or [z, diameter, bulge].
pub fn points(chain: &[Seg], digits: i32) -> Vec<Value> {
    let pt = |p: P, bulge: f64| {
        let (z, d) = (round_to(p[0], digits), round_to(2.0 * p[1].max(0.0), digits));
        if bulge.abs() < 1e-12 { json!([z, d]) } else { json!([z, d, bulge]) }
    };
    // Exactly the points the job parser reads back: rounded z and diameter, and bulge.
    let at = |p: P| [round_to(p[0], digits), round_to(2.0 * p[1].max(0.0), digits) / 2.0];
    let round_bulge = |b: f64| (b * 1e12).round() / 1e12;
    let mut out = Vec::new();
    if let Some(s) = chain.first() {
        out.push(pt(s.start(), 0.0));
    }
    for s in chain {
        let mut bulge = round_bulge((s.sweep() / 4.0).tan());
        if bulge != 0.0 {
            // A fitted or rounded arc that runs a hair past its vertical tangent would turn
            // back toward the front: shrink it until it does not, as the job parser checks.
            let (a, b) = (at(s.start()), at(s.end()));
            let mut k = 0;
            while turns_back(&from_bulge(a, b, bulge)) && k < 40 {
                bulge = round_bulge(bulge * (1.0 - 1e-9 * 2f64.powi(k)));
                k += 1;
            }
        }
        out.push(pt(s.end(), bulge));
    }
    out
}

/// Whether an element runs back toward +z, as the lathe job parser refuses.
fn turns_back(s: &Seg) -> bool {
    s.end()[0] > s.start()[0] + 1e-9 || split_at_vertical(s).len() > 1
}

/// The profile document of an outline.
/// `digits` rounds the profile coordinates: 6 for exact CAD, 4 for a single-precision mesh.
pub fn report(o: &Outline, axis: &Axis, source: Value, tol: f64, digits: i32) -> Value {
    let front = v_mul(axis.dir, o.sign);
    let face = v_add(axis.point, v_mul(axis.dir, o.s_front));
    let arcs = o.od.iter().chain(&o.id).filter(|s| matches!(s, Seg::Arc { .. })).count();
    // The narrowest wall of the bore, not counting a bottom point on the axis.
    let min_id = o.id.iter().flat_map(|s| [s.start(), s.end()]).map(|p| p[1]).filter(|&r| r > tol).fold(f64::INFINITY, f64::min);
    json!({
        "kind": "lathe-profile",
        "source": source,
        "axis": {"point_mm": face.map(clean), "front": front.map(clean)},
        "length_mm": round_to(o.length, digits),
        "max_diameter_mm": round_to(2.0 * o.max_r, digits),
        "bore": o.bore,
        "min_bore_diameter_mm": if min_id.is_finite() { json!(round_to(2.0 * min_id, digits)) } else { Value::Null },
        "profile": {"od": points(&o.od, digits), "id": points(&o.id, digits)},
        "elements": {"od": o.od.len(), "id": o.id.len(), "arcs": arcs},
        "tolerance_mm": tol,
        "warnings": o.warnings,
    })
}

/// The template a new lathe job starts from.
/// The profile document of STL bytes.
pub fn from_stl(raw: &[u8], name: &str, unit: &str, o: &Options) -> R<Value> {
    if !(o.tolerance.is_finite() && (1e-4..=1.0).contains(&o.tolerance)) {
        return Err("the fitting tolerance must be between 0.0001 and 1 mm".into());
    }
    let (vertices, triangles) = weld(&crate::stl::read_facets(raw, unit, STL_BYTES, STL_FACETS)?);
    if triangles.is_empty() {
        return Err("STL has no facets".into());
    }
    let source = json!({"name": name, "format": "stl", "unit": unit, "sha256": crate::stl::sha256_hex(raw), "triangles": triangles.len()});
    from_mesh(&vertices, &triangles, o, source)
}

/// The largest STL the library reads in one piece (the browser workbench): 64 MB, 1.5 million
/// facets. The native engine streams larger files.
const STL_BYTES: usize = 64_000_000;
const STL_FACETS: usize = 1_500_000;

/// Facets joined as the native large-mesh reader joins them: corners in single precision on
/// the same 1e-5 mm lattice cell are one vertex (the first one's coordinates), vertices in
/// order of first use, facets that collapse to a line or a point dropped.
fn weld(facets: &[[V; 3]]) -> (Vec<V>, Vec<[u32; 3]>) {
    let mut ids: HashMap<[i32; 3], u32> = HashMap::new();
    let (mut vertices, mut triangles) = (Vec::new(), Vec::new());
    for f in facets {
        let mut t = [0u32; 3];
        for (k, p) in f.iter().enumerate() {
            let q = p.map(|c| c as f32);
            t[k] = *ids.entry(q.map(|c| (c as f64 * 1e5).round() as i32)).or_insert_with(|| {
                vertices.push(q.map(f64::from));
                (vertices.len() - 1) as u32
            });
        }
        if t[0] != t[1] && t[1] != t[2] && t[0] != t[2] {
            triangles.push(t);
        }
    }
    (vertices, triangles)
}

/// A profile document and the lathe job built around it, checked to plan as written:
/// `{"project", "profile", "warnings"}`.
pub fn build(profile: Value, name: &str, template: Option<&Value>) -> R<Value> {
    let built = project(&profile, name, template)?;
    super::Job::parse(&built["project"])?;
    Ok(json!({"project": built["project"], "profile": profile, "warnings": built["warnings"]}))
}

/// The file name without its folder and extension, as the job's name.
pub fn stem(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    let stem = match base.rfind('.') {
        Some(k) if k > 0 => &base[..k],
        _ => base,
    };
    if stem.trim().is_empty() { "turned part".to_string() } else { stem.to_string() }
}

/// `import-lathe` in the library, as the browser workbench calls it: `{"stl_base64", "name",
/// "unit", "axis", "front", "tolerance_mm", "template"}` to `{"project", "profile", "warnings"}`.
/// STEP and IGES solids need Open CASCADE in the native engine.
pub fn import(request: &Value) -> R<Value> {
    let name = request["name"].as_str().unwrap_or("model.stl");
    let lower = name.to_ascii_lowercase();
    if [".step", ".stp", ".igs", ".iges"].iter().any(|e| lower.ends_with(e)) {
        return Err("STEP and IGES models need the native engine (open-jcam serve)".into());
    }
    let text = request["stl_base64"].as_str().ok_or("stl_base64 must hold the STL bytes")?;
    let raw = crate::stl::base64_decode(text)?;
    let unit = request["unit"].as_str().ok_or("STL carries no unit; give the STL unit mm or inch")?;
    let word = |key: &str| request[key].as_str().unwrap_or("auto");
    let tolerance = match request.get("tolerance_mm").filter(|v| !v.is_null()) {
        Some(v) => v.as_f64().ok_or("invalid fitting tolerance")?,
        None => 0.002,
    };
    let o = Options { axis: Options::axis_name(word("axis"))?, front: Front::parse(word("front"))?, tolerance };
    let profile = from_stl(&raw, name, unit, &o)?;
    build(profile, &stem(name), request.get("template").filter(|v| !v.is_null()))
}

pub const TEMPLATE: &str = include_str!("../../../examples/lathe-shaft.lathe.json");

fn ceil_to(v: f64, step: f64) -> f64 {
    (v / step - 1e-9).ceil() * step
}

/// A lathe job for a profile document: stock a little over the part, the chuck behind the
/// parting cut, and the template's machine, tools and operations, with a drill and a boring bar
/// added for a bore.
pub fn project(profile: &Value, name: &str, template: Option<&Value>) -> R<Value> {
    let base: Value = match template {
        Some(t) => t.clone(),
        None => serde_json::from_str(TEMPLATE).map_err(|e| e.to_string())?,
    };
    let length = profile["length_mm"].as_f64().ok_or("the profile has no length")?;
    let max_d = profile["max_diameter_mm"].as_f64().ok_or("the profile has no diameter")?;
    let mut job = json!({
        "version": 1,
        "kind": "lathe",
        "name": name,
        "notes": format!("Turned from {}; z = 0 is the finished front face, profile points are [z, diameter, bulge].", name),
        "machine": base["machine"].clone(),
        "profile": profile["profile"].clone(),
    });
    let tools: Vec<Value> = base["tools"].as_array().cloned().unwrap_or_default();
    let blade = tools.iter().find(|t| t["type"] == "groove").cloned();
    let width = blade.as_ref().and_then(|t| t["insert"]["width_mm"].as_f64()).unwrap_or(3.0);
    let front = 1.0;
    let stock_d = ceil_to(max_d + 2.0, 1.0);
    let grip = 25.0;
    let mut warnings: Vec<String> = Vec::new();
    // The drill and boring bar for a bore, if it is large enough to take them.
    let point_deg: f64 = 118.0;
    let bore = if profile["bore"] != "none" {
        let min_d = profile["min_bore_diameter_mm"].as_f64().unwrap_or(0.0);
        // A blind hole drawn with a drill point takes that drill; otherwise the largest
        // half-millimetre drill a millimetre under the bore. The bar is the largest that
        // enters the drilled hole (a bar bores about 1.2 times its diameter).
        let drill = drawn_drill(&profile["profile"]["id"], point_deg).unwrap_or(((min_d - 1.0) * 2.0).floor() / 2.0);
        if drill < 3.0 {
            warnings.push(format!("the bore is {min_d:.3} mm at its smallest: too small to drill and bore here, so it was left out"));
            None
        } else {
            let bar = (drill / 1.2 * 0.9 * 2.0).floor() / 2.0;
            let cone = drill / 2.0 / (point_deg / 2.0).to_radians().tan();
            let tip = if profile["bore"] == "through" {
                // Full diameter past the parting cut.
                -(length + width + 0.5 + cone)
            } else {
                drill_tip(&profile["profile"]["id"], drill / 2.0, point_deg)
            };
            Some((drill, bar, tip))
        }
    } else {
        None
    };
    // The chuck behind the parting cut and the drill.
    let behind = bore.map_or(0.0, |(_, _, tip)| -tip).max(length + width + 0.5) + 1.5;
    let stock_len = ceil_to(front + behind + grip, 1.0);
    job["stock"] = json!({"od_mm": stock_d, "length_mm": stock_len, "front_mm": front, "material": base["stock"]["material"].clone()});
    job["chuck"] = json!({"z_mm": clean(-behind), "jaw_od_mm": stock_d + 40.0, "jaw_length_mm": grip});
    let mut ops: Vec<Value> = Vec::new();
    let has_od = profile["profile"]["od"].as_array().is_some_and(|a| a.len() > 1);
    for op in base["operations"].as_array().into_iter().flatten() {
        let mut op = op.clone();
        match op["method"].as_str() {
            Some("part") => op["z_mm"] = json!(clean(-length)),
            Some("rough") | Some("finish") if op["side"] == "id" => continue,
            Some("rough") | Some("finish") if !has_od => continue,
            Some("drill") | Some("groove") | Some("thread") => continue,
            _ => {}
        }
        ops.push(op);
    }
    let mut tools: Vec<Value> = tools.into_iter().filter(|t| t["type"] != "drill" && !(t["type"] == "turn" && t["side"] == "id")).collect();
    if let Some((drill, bar, tip)) = bore {
        let (ic, nose) = if bar >= 8.0 { (6.35, 0.4) } else { (3.97, 0.2) };
        let next = |t: &[Value]| format!("T{}", (1..).find(|n| !t.iter().any(|x| x["id"] == format!("T{n}"))).unwrap());
        let drill_id = next(&tools);
        tools.push(json!({"id": drill_id, "label": format!("{drill} mm drill"), "type": "drill", "diameter_mm": drill, "point_angle_deg": point_deg}));
        let bar_id = next(&tools);
        tools.push(json!({"id": bar_id, "label": format!("boring bar d{bar}"), "type": "turn", "side": "id",
            "insert": {"shape": "D", "ic_mm": ic, "nose_radius_mm": nose}, "holder": {"approach_deg": 93, "bar_d_mm": bar}}));
        let at = ops.iter().position(|o| o["method"] == "part").unwrap_or(ops.len());
        let new = [
            json!({"id": "drill", "method": "drill", "tool": drill_id, "z_mm": clean(tip), "peck_mm": (drill * 0.8).clamp(2.0, 10.0), "feed_mm_rev": 0.1, "rpm": (25000.0 / (PI * drill)).round().min(3000.0)}),
            json!({"id": "bore", "method": "rough", "side": "id", "tool": bar_id, "start_bore_d_mm": drill, "doc_mm": 1.0, "allowance_mm": 0.2, "feed_mm_rev": 0.15, "css_m_min": 150}),
            json!({"id": "bore-finish", "method": "finish", "side": "id", "tool": bar_id, "start_bore_d_mm": drill, "feed_mm_rev": 0.08, "css_m_min": 180}),
        ];
        let mut new = new;
        if profile["bore"] == "blind" {
            // The drill makes the hole beyond where the bore narrows to it; the bar stops there.
            if let Some(z) = narrows_to(&profile["profile"]["id"], drill / 2.0) {
                new[2]["z_to_mm"] = json!(clean(z));
            }
        }
        for (k, o) in new.into_iter().enumerate() {
            ops.insert(at + k, o);
        }
    }
    job["tools"] = json!(tools);
    job["operations"] = json!(ops);
    let mut all: Vec<Value> = profile["warnings"].as_array().cloned().unwrap_or_default();
    all.extend(warnings.into_iter().map(Value::from));
    Ok(json!({"project": job, "warnings": all}))
}

fn id_points(id: &Value) -> Vec<(P, f64)> {
    id.as_array()
        .into_iter()
        .flatten()
        .filter_map(|p| Some(([p[0].as_f64()?, p[1].as_f64()? / 2.0], p.get(2).and_then(Value::as_f64).unwrap_or(0.0))))
        .collect()
}

/// The diameter of a blind hole that ends in a drill point of `point_deg` on a cylinder.
fn drawn_drill(id: &Value, point_deg: f64) -> Option<f64> {
    let pts = id_points(id);
    let n = pts.len();
    if n < 3 {
        return None;
    }
    let ((wall, b0), (tip, b1), (before, _)) = (pts[n - 2], pts[n - 1], pts[n - 3]);
    let half = ((wall[0] - tip[0]) / wall[1].max(1e-12)).atan().to_degrees();
    let cylinder = (before[1] - wall[1]).abs() < 1e-6 && before[0] > wall[0] && b0 == 0.0;
    (tip[1] < 1e-9 && b1 == 0.0 && cylinder && (half - (90.0 - point_deg / 2.0)).abs() < 0.5).then_some(2.0 * wall[1])
}

/// The first z along the bore where it is no wider than radius r.
fn narrows_to(id: &Value, r: f64) -> Option<f64> {
    id_points(id).iter().find(|(p, _)| p[1] <= r + 1e-6).map(|(p, _)| p[0])
}

/// The deepest drill tip (a cone of `point_deg` on a cylinder of radius `r`) that stays inside a
/// blind bore drawn by the profile points.
fn drill_tip(id: &Value, r: f64, point_deg: f64) -> f64 {
    let pts = id_points(id);
    let mut samples: Vec<P> = Vec::new();
    for w in pts.windows(2) {
        let e = from_bulge(w[0].0, w[1].0, w[1].1);
        let n = ((e.length() / 0.01).ceil() as usize).clamp(1, 20000);
        samples.extend((0..=n).map(|k| e.at(k as f64 / n as f64)));
    }
    // The running smallest bore radius from the front face back.
    let mut floor = f64::INFINITY;
    let reach: Vec<(f64, f64)> = samples
        .iter()
        .map(|p| {
            floor = floor.min(p[1]);
            (p[0], floor)
        })
        .collect();
    let cot = 1.0 / (point_deg / 2.0).to_radians().tan();
    let mut tip = f64::NEG_INFINITY;
    for k in 0..=200 {
        let rr = r * k as f64 / 200.0;
        // The deepest z the bore stays at least rr wide down to.
        let deepest = reach.iter().filter(|(_, f)| *f >= rr - 1e-9).map(|(z, _)| *z).fold(0.0, f64::min);
        tip = tip.max(deepest - rr * cot);
    }
    tip
}

#[cfg(test)]
mod tests {
    use super::*;

    fn polyline(points: &[[f64; 3]]) -> Vec<Seg> {
        points.windows(2).map(|w| from_bulge([w[0][0], w[0][1] / 2.0], [w[1][0], w[1][1] / 2.0], w[1][2])).collect()
    }

    #[test]
    fn a_shaft_meridian_splits_into_its_outside_chain() {
        // The meridian of a shaft with its axis along +s and the front face at s = 30.
        let q = (PI / 8.0).tan();
        let od = polyline(&[[0.0, 17.0, 0.0], [-1.5, 20.0, 0.0], [-19.0, 20.0, 0.0], [-20.0, 22.0, -q], [-20.0, 24.0, 0.0], [-50.0, 24.0, 0.0]]);
        let mut elems: Vec<Seg> = vec![Seg::Line { a: [0.0, 0.0], b: [0.0, 8.5] }];
        elems.extend(od.iter().copied());
        elems.push(Seg::Line { a: [-50.0, 12.0], b: [-50.0, 0.0] });
        // Shift and reverse some elements, as a section hands them over.
        let shifted: Vec<Seg> = elems.iter().enumerate().map(|(k, s)| {
            let m = s.map(|p| [p[0] + 30.0, p[1]], false);
            if k % 2 == 0 { m.reversed() } else { m }
        }).collect();
        let o = outline(&shifted, Front::Auto, 1e-6).unwrap();
        assert_eq!(o.bore, "none");
        assert!((o.length - 50.0).abs() < 1e-12 && o.sign == 1.0 && (o.s_front - 30.0).abs() < 1e-12);
        assert_eq!(o.od.len(), od.len());
        for (a, b) in o.od.iter().zip(&od) {
            assert!(dist(a.start(), b.start()) < 1e-9 && dist(a.end(), b.end()) < 1e-9 && (a.sweep() - b.sweep()).abs() < 1e-9, "{a:?} {b:?}");
        }
        // The larger end goes in the chuck: mirrored, the front is at the -s end.
        let mirrored: Vec<Seg> = shifted.iter().map(|s| s.map(|p| [-p[0], p[1]], true)).collect();
        let m = outline(&mirrored, Front::Auto, 1e-6).unwrap();
        assert!(m.sign == -1.0 && (m.s_front + 30.0).abs() < 1e-12);
        for (a, b) in m.od.iter().zip(&od) {
            assert!(dist(a.end(), b.end()) < 1e-9 && (a.sweep() - b.sweep()).abs() < 1e-9);
        }
        assert_eq!(points(&m.od, 6)[3], json!([-20.0, 22.0, -0.414213562373]));
    }

    #[test]
    fn bores_and_undercuts() {
        // A tube with a blind bore from the front: the bore ends on the axis.
        let blind = vec![
            Seg::Line { a: [0.0, 5.0], b: [0.0, 10.0] },
            Seg::Line { a: [0.0, 10.0], b: [-30.0, 10.0] },
            Seg::Line { a: [-30.0, 10.0], b: [-30.0, 0.0] },
            Seg::Line { a: [0.0, 5.0], b: [-12.0, 5.0] },
            Seg::Line { a: [-12.0, 5.0], b: [-15.0, 0.0] },
        ];
        let o = outline(&blind, Front::Minus, 1e-6);
        // Facing the -s end, the bore opens at the back: no bore from the front.
        let o2 = o.unwrap();
        assert_eq!(o2.bore, "none");
        assert!(o2.warnings.iter().any(|w| w.contains("back face")), "{:?}", o2.warnings);
        let o = outline(&blind, Front::Auto, 1e-6).unwrap();
        assert_eq!(o.bore, "blind");
        assert_eq!(points(&o.id, 6), vec![json!([0.0, 10.0]), json!([-12.0, 10.0]), json!([-15.0, 0.0])]);
        // A through bore: a closed loop.
        let through = vec![
            Seg::Line { a: [0.0, 5.0], b: [0.0, 10.0] },
            Seg::Line { a: [0.0, 10.0], b: [-30.0, 10.0] },
            Seg::Line { a: [-30.0, 10.0], b: [-30.0, 6.0] },
            Seg::Line { a: [-30.0, 6.0], b: [-10.0, 6.0] },
            Seg::Line { a: [-10.0, 6.0], b: [-10.0, 5.0] },
            Seg::Line { a: [-10.0, 5.0], b: [0.0, 5.0] },
        ];
        let o = outline(&through, Front::Auto, 1e-6).unwrap();
        assert_eq!(o.bore, "through");
        assert_eq!(points(&o.od, 6), vec![json!([0.0, 20.0]), json!([-30.0, 20.0])]);
        assert_eq!(points(&o.id, 6), vec![json!([0.0, 10.0]), json!([-10.0, 10.0]), json!([-10.0, 12.0]), json!([-30.0, 12.0])]);
        // An undercut groove leaning toward the front.
        let undercut = vec![
            Seg::Line { a: [0.0, 0.0], b: [0.0, 10.0] },
            Seg::Line { a: [0.0, 10.0], b: [-10.0, 10.0] },
            Seg::Line { a: [-10.0, 10.0], b: [-8.0, 8.0] },
            Seg::Line { a: [-8.0, 8.0], b: [-14.0, 8.0] },
            Seg::Line { a: [-14.0, 8.0], b: [-14.0, 10.0] },
            Seg::Line { a: [-14.0, 10.0], b: [-30.0, 10.0] },
            Seg::Line { a: [-30.0, 10.0], b: [-30.0, 0.0] },
        ];
        let e = outline(&undercut, Front::Plus, 1e-6).err().unwrap();
        assert!(e.contains("undercut") && e.contains("z -10.000"), "{e}");
        // An open outline.
        let e = outline(&through[..5], Front::Plus, 1e-6).err().unwrap();
        assert!(e.contains("open"), "{e}");
    }

    #[test]
    fn fitting_keeps_corners_and_recovers_arcs() {
        // A line, a quarter circle of radius 2 in 9 chords, a line.
        let mut pts = vec![[10.0, 5.0], [0.0, 5.0]];
        for k in 1..=9 {
            let t = PI / 2.0 + k as f64 * (PI / 2.0) / 9.0;
            pts.push([0.0 + 2.0 * t.cos(), 3.0 + 2.0 * t.sin()]);
        }
        pts.push([-2.0, -4.0]);
        let segs = fit(&pts, 1e-6);
        assert_eq!(segs.len(), 3, "{segs:?}");
        let Seg::Arc { c, r, ccw, .. } = segs[1] else { panic!("{segs:?}") };
        assert!(dist(c, [0.0, 3.0]) < 1e-9 && (r - 2.0).abs() < 1e-9 && ccw);
        // Three points around a sharp corner stay two lines.
        assert_eq!(fit(&[[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [2.0, 1.0]], 1e-3).len(), 3);
    }

    #[test]
    fn a_blind_drill_tip_stays_in_the_bore() {
        // Bore of diameter 10 to z -20 with a flat bottom: a 118 degree, 8 mm drill.
        let id = json!([[0, 10], [-20, 10], [-20, 0]]);
        // The whole drill cone stays in front of the flat bottom: the tip touches it.
        let tip = drill_tip(&id, 4.0, 118.0);
        assert!((tip - (-20.0)).abs() < 1e-9, "{tip}");
        // A drilled bottom of the same cone takes the drill to its tip.
        let h = 4.0 / 59f64.to_radians().tan();
        let id = json!([[0, 8], [-20, 8], [-20.0 - h, 0]]);
        let tip = drill_tip(&id, 4.0, 118.0);
        assert!((tip - (-20.0 - h)).abs() < 0.02, "{tip} vs {}", -20.0 - h);
    }
}
