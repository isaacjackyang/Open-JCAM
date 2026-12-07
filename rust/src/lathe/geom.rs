//! Plane geometry of the lathe. Points are (z, x): z along the spindle, 0 at the finished front
//! face and negative toward the chuck, x the radius. Profiles are chains of lines and arcs.
//!
//! The tool's reference point is the centre of its nose circle (or the corner circle of a
//! grooving insert). The region that point must avoid is the part dilated by the nose radius plus
//! any stock allowance. For a profile that is a function of z (material below it) that region is
//! the area under a function too: its upper envelope. `dilate` and `upper_envelope` compute it
//! exactly from lines and circles, so finishing paths and their tool nose compensation carry no
//! sampling error.

use std::f64::consts::PI;

pub type P = [f64; 2];
pub const EPS: f64 = 1e-9;

pub fn add(a: P, b: P) -> P {
    [a[0] + b[0], a[1] + b[1]]
}
pub fn sub(a: P, b: P) -> P {
    [a[0] - b[0], a[1] - b[1]]
}
pub fn mul(a: P, s: f64) -> P {
    [a[0] * s, a[1] * s]
}
pub fn dot(a: P, b: P) -> f64 {
    a[0] * b[0] + a[1] * b[1]
}
pub fn cross(a: P, b: P) -> f64 {
    a[0] * b[1] - a[1] * b[0]
}
pub fn norm(a: P) -> f64 {
    a[0].hypot(a[1])
}
pub fn dist(a: P, b: P) -> f64 {
    norm(sub(a, b))
}
/// The unit vector at `deg` degrees counter-clockwise from +z.
pub fn dir(deg: f64) -> P {
    let t = deg.to_radians();
    [t.cos(), t.sin()]
}

/// One profile or path element.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Seg {
    Line { a: P, b: P },
    /// From a to b around centre c with radius r, counter-clockwise (z right, x up) when ccw.
    Arc { a: P, b: P, c: P, r: f64, ccw: bool },
}

impl Seg {
    pub fn start(&self) -> P {
        match *self {
            Seg::Line { a, .. } | Seg::Arc { a, .. } => a,
        }
    }
    pub fn end(&self) -> P {
        match *self {
            Seg::Line { b, .. } | Seg::Arc { b, .. } => b,
        }
    }
    /// The signed angle swept, counter-clockwise positive, in (-2pi, 2pi).
    pub fn sweep(&self) -> f64 {
        match *self {
            Seg::Line { .. } => 0.0,
            Seg::Arc { a, b, c, ccw, .. } => {
                let t0 = (a[1] - c[1]).atan2(a[0] - c[0]);
                let t1 = (b[1] - c[1]).atan2(b[0] - c[0]);
                let mut d = t1 - t0;
                if ccw {
                    while d <= 0.0 {
                        d += 2.0 * PI;
                    }
                } else {
                    while d >= 0.0 {
                        d -= 2.0 * PI;
                    }
                }
                // A zero-length arc is a point, not a full circle.
                if dist(a, b) < EPS && d.abs() > PI {
                    0.0
                } else {
                    d
                }
            }
        }
    }
    pub fn length(&self) -> f64 {
        match *self {
            Seg::Line { a, b } => dist(a, b),
            Seg::Arc { r, .. } => r * self.sweep().abs(),
        }
    }
    pub fn at(&self, t: f64) -> P {
        match *self {
            Seg::Line { a, b } => add(a, mul(sub(b, a), t)),
            Seg::Arc { a, c, r, .. } => {
                let t0 = (a[1] - c[1]).atan2(a[0] - c[0]);
                let th = t0 + self.sweep() * t;
                [c[0] + r * th.cos(), c[1] + r * th.sin()]
            }
        }
    }
    pub fn reversed(&self) -> Seg {
        match *self {
            Seg::Line { a, b } => Seg::Line { a: b, b: a },
            Seg::Arc { a, b, c, r, ccw } => Seg::Arc { a: b, b: a, c, r, ccw: !ccw },
        }
    }
    /// The element under a map of the plane; `reflect` when the map reverses orientation.
    pub fn map(&self, f: impl Fn(P) -> P, reflect: bool) -> Seg {
        match *self {
            Seg::Line { a, b } => Seg::Line { a: f(a), b: f(b) },
            Seg::Arc { a, b, c, r, ccw } => Seg::Arc { a: f(a), b: f(b), c: f(c), r, ccw: ccw != reflect },
        }
    }
    /// Points from start to end whose chords stay within `tol` of the element.
    pub fn flatten(&self, tol: f64) -> Vec<P> {
        match *self {
            Seg::Line { a, b } => vec![a, b],
            Seg::Arc { r, .. } => {
                let sweep = self.sweep().abs();
                let step = if r <= tol { PI } else { 2.0 * (1.0 - tol / r).clamp(-1.0, 1.0).acos() };
                let n = ((sweep / step.max(1e-6)).ceil() as usize).max(1);
                (0..=n).map(|i| self.at(i as f64 / n as f64)).collect()
            }
        }
    }
    /// The largest distance between the element and its chords at `tol`.
    pub fn sagitta(&self, tol: f64) -> f64 {
        match *self {
            Seg::Line { .. } => 0.0,
            Seg::Arc { r, .. } => {
                let n = self.flatten(tol).len() - 1;
                r * (1.0 - (self.sweep().abs() / (2.0 * n as f64)).cos())
            }
        }
    }
}

/// The element from a to b whose bulge is tan(included angle / 4), counter-clockwise positive.
pub fn from_bulge(a: P, b: P, bulge: f64) -> Seg {
    if bulge.abs() < 1e-12 || dist(a, b) < EPS {
        return Seg::Line { a, b };
    }
    let chord = sub(b, a);
    let d = norm(chord);
    let m = mul(add(a, b), 0.5);
    let left = [-chord[1] / d, chord[0] / d];
    let c = add(m, mul(left, d * (1.0 - bulge * bulge) / (4.0 * bulge)));
    Seg::Arc { a, b, c, r: dist(a, c), ccw: bulge > 0.0 }
}

/// A curve that is a function of z: a non-vertical line, or the upper or lower half of a circle.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Curve {
    Line { a: P, b: P },
    Circle { c: P, r: f64, upper: bool },
}

impl Curve {
    pub fn at(&self, z: f64) -> f64 {
        match *self {
            Curve::Line { a, b } => a[1] + (b[1] - a[1]) * (z - a[0]) / (b[0] - a[0]),
            Curve::Circle { c, r, upper } => {
                let h = (r * r - (z - c[0]) * (z - c[0])).max(0.0).sqrt();
                if upper { c[1] + h } else { c[1] - h }
            }
        }
    }
    /// The z values in [lo, hi] where the two curves meet.
    fn meets(&self, other: &Curve, lo: f64, hi: f64) -> Vec<f64> {
        let mut out = Vec::new();
        match (*self, *other) {
            (Curve::Line { .. }, Curve::Line { .. }) => {
                // Both linear: x = p + q z.
                let (p1, q1) = self.linear();
                let (p2, q2) = other.linear();
                if (q1 - q2).abs() > 1e-15 {
                    out.push((p2 - p1) / (q1 - q2));
                }
            }
            (Curve::Line { .. }, Curve::Circle { c, r, upper }) | (Curve::Circle { c, r, upper }, Curve::Line { .. }) => {
                let line = if matches!(self, Curve::Line { .. }) { self } else { other };
                let (p, q) = line.linear();
                // (z - cz)^2 + (p + q z - cx)^2 = r^2
                let k = p - c[1];
                let qa = 1.0 + q * q;
                let qb = 2.0 * (q * k - c[0]);
                let qc = c[0] * c[0] + k * k - r * r;
                for z in quadratic(qa, qb, qc) {
                    let x = p + q * z;
                    if (x >= c[1] - 1e-9) == upper || (x - c[1]).abs() < 1e-9 {
                        out.push(z);
                    }
                }
            }
            (Curve::Circle { c: c1, r: r1, upper: u1 }, Curve::Circle { c: c2, r: r2, upper: u2 }) => {
                let d = dist(c1, c2);
                if d > EPS && d <= r1 + r2 + 1e-12 && d >= (r1 - r2).abs() - 1e-12 {
                    let a = (r1 * r1 - r2 * r2 + d * d) / (2.0 * d);
                    let h = (r1 * r1 - a * a).max(0.0).sqrt();
                    let u = mul(sub(c2, c1), 1.0 / d);
                    let m = add(c1, mul(u, a));
                    for s in [1.0, -1.0] {
                        let p = [m[0] - s * h * u[1], m[1] + s * h * u[0]];
                        let ok1 = (p[1] >= c1[1] - 1e-9) == u1 || (p[1] - c1[1]).abs() < 1e-9;
                        let ok2 = (p[1] >= c2[1] - 1e-9) == u2 || (p[1] - c2[1]).abs() < 1e-9;
                        if ok1 && ok2 {
                            out.push(p[0]);
                        }
                    }
                }
            }
        }
        out.retain(|z| *z > lo - 1e-12 && *z < hi + 1e-12);
        out
    }
    fn linear(&self) -> (f64, f64) {
        match *self {
            Curve::Line { a, b } => {
                let q = (b[1] - a[1]) / (b[0] - a[0]);
                (a[1] - q * a[0], q)
            }
            Curve::Circle { .. } => unreachable!(),
        }
    }
}

fn quadratic(a: f64, b: f64, c: f64) -> Vec<f64> {
    let disc = b * b - 4.0 * a * c;
    if disc < -1e-12 * (b * b + (4.0 * a * c).abs()).max(1e-30) {
        return vec![];
    }
    let s = disc.max(0.0).sqrt();
    let q = -0.5 * (b + b.signum() * s);
    let mut out = Vec::new();
    if q.abs() > 1e-300 {
        out.push(c / q);
    }
    if a.abs() > 1e-300 {
        out.push(q / a);
    }
    out
}

/// A curve restricted to z in [z0, z1].
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Piece {
    pub curve: Curve,
    pub z0: f64,
    pub z1: f64,
}

impl Piece {
    pub fn at(&self, z: f64) -> f64 {
        self.curve.at(z.clamp(self.z0, self.z1))
    }
}

/// The pieces whose upper envelope bounds `elements` dilated by `d`: each element offset along
/// its upward normal plus a circle of radius d about each end point. Arcs must not cross a
/// vertical tangent (split them first); vertical lines contribute through their ends only.
pub fn dilate(elements: &[Seg], d: f64) -> Vec<Piece> {
    let mut out = Vec::new();
    let mut ends: Vec<P> = Vec::new();
    for e in elements {
        for p in [e.start(), e.end()] {
            if !ends.iter().any(|q| dist(*q, p) < 1e-12) {
                ends.push(p);
            }
        }
        match *e {
            Seg::Line { a, b } => {
                let t = sub(b, a);
                let l = norm(t);
                if l < EPS || t[0].abs() < 1e-12 * l.max(1.0) {
                    continue;
                }
                let mut n = [-t[1] / l, t[0] / l];
                if n[1] < 0.0 {
                    n = mul(n, -1.0);
                }
                let (p, q) = (add(a, mul(n, d)), add(b, mul(n, d)));
                let (p, q) = if p[0] < q[0] { (p, q) } else { (q, p) };
                out.push(Piece { curve: Curve::Line { a: p, b: q }, z0: p[0], z1: q[0] });
            }
            Seg::Arc { c, r, .. } => {
                for part in split_at_vertical(e) {
                    let (a, b) = (part.start(), part.end());
                    let mid = part.at(0.5);
                    let upper = mid[1] >= c[1];
                    let (rr, up, flip) = if upper {
                        (r + d, true, false)
                    } else if r - d > 1e-12 {
                        (r - d, false, false)
                    } else if d - r > 1e-12 {
                        (d - r, true, true)
                    } else {
                        continue;
                    };
                    let proj = |p: P| {
                        let u = mul(sub(p, c), 1.0 / r);
                        let u = if flip { mul(u, -1.0) } else { u };
                        c[0] + rr * u[0]
                    };
                    let (z0, z1) = (proj(a).min(proj(b)), proj(a).max(proj(b)));
                    if z1 - z0 > 1e-12 {
                        out.push(Piece { curve: Curve::Circle { c, r: rr, upper: up }, z0, z1 });
                    }
                }
            }
        }
    }
    if d > 1e-12 {
        for p in ends {
            out.push(Piece { curve: Curve::Circle { c: p, r: d, upper: true }, z0: p[0] - d, z1: p[0] + d });
        }
    }
    out
}

/// The parts of an arc between its vertical tangents (angles 0 and pi), each a function of z.
pub fn split_at_vertical(e: &Seg) -> Vec<Seg> {
    let Seg::Arc { a, c, r, ccw, .. } = *e else { return vec![*e] };
    let t0 = (a[1] - c[1]).atan2(a[0] - c[0]);
    let sweep = e.sweep();
    let mut cuts = vec![0.0];
    for k in -4..=4 {
        let t = k as f64 * PI;
        let f = (t - t0) / sweep;
        if f > 1e-9 && f < 1.0 - 1e-9 {
            cuts.push(f);
        }
    }
    cuts.push(1.0);
    cuts.sort_by(|x, y| x.partial_cmp(y).unwrap());
    cuts.windows(2)
        .map(|w| Seg::Arc { a: e.at(w[0]), b: e.at(w[1]), c, r, ccw })
        .collect()
}

/// The upper envelope of the pieces, as pieces sorted by z that do not overlap. Gaps where no
/// piece is defined stay gaps.
pub fn upper_envelope(pieces: &[Piece]) -> Vec<Piece> {
    if pieces.is_empty() {
        return vec![];
    }
    let mut order: Vec<usize> = (0..pieces.len()).collect();
    order.sort_by(|&i, &j| pieces[i].z0.partial_cmp(&pieces[j].z0).unwrap());
    let mut breaks: Vec<f64> = pieces.iter().flat_map(|p| [p.z0, p.z1]).collect();
    // Pairs that overlap in z, found by sweeping the pieces in order of their start.
    let mut active: Vec<usize> = Vec::new();
    for &i in &order {
        let p = &pieces[i];
        active.retain(|&j| pieces[j].z1 >= p.z0 - 1e-12);
        for &j in &active {
            let q = &pieces[j];
            let (lo, hi) = (p.z0.max(q.z0), p.z1.min(q.z1));
            breaks.extend(p.curve.meets(&q.curve, lo, hi));
        }
        active.push(i);
    }
    breaks.sort_by(|a, b| a.partial_cmp(b).unwrap());
    breaks.dedup_by(|a, b| (*a - *b).abs() < 1e-11);
    let mut out: Vec<(usize, f64, f64)> = Vec::new();
    let mut next = 0;
    let mut live: Vec<usize> = Vec::new();
    for w in breaks.windows(2) {
        let (u, v) = (w[0], w[1]);
        if v - u < 1e-11 {
            continue;
        }
        let mid = 0.5 * (u + v);
        while next < order.len() && pieces[order[next]].z0 <= mid {
            live.push(order[next]);
            next += 1;
        }
        live.retain(|&j| pieces[j].z1 >= mid);
        let best = live
            .iter()
            .copied()
            .max_by(|&i, &j| pieces[i].curve.at(mid).partial_cmp(&pieces[j].curve.at(mid)).unwrap());
        let Some(best) = best else { continue };
        match out.last_mut() {
            Some(last) if last.0 == best && (last.2 - u).abs() < 1e-10 => last.2 = v,
            _ => out.push((best, u, v)),
        }
    }
    out.into_iter().map(|(i, u, v)| Piece { curve: pieces[i].curve, z0: u, z1: v }).collect()
}

/// An envelope as a function of z. Outside its pieces it takes `above` for z past the last
/// piece (the open side) and `below` before the first piece; gaps between pieces take `above`.
#[derive(Clone, Debug)]
pub struct Envelope {
    pub pieces: Vec<Piece>,
    pub below: f64,
    pub above: f64,
}

impl Envelope {
    pub fn new(pieces: Vec<Piece>, below: f64, above: f64) -> Self {
        Envelope { pieces, below, above }
    }
    pub fn domain(&self) -> (f64, f64) {
        (self.pieces.first().map_or(0.0, |p| p.z0), self.pieces.last().map_or(0.0, |p| p.z1))
    }
    /// The value at z, taking the larger side at a jump.
    pub fn at(&self, z: f64) -> f64 {
        let (lo, hi) = self.domain();
        if self.pieces.is_empty() {
            return self.above;
        }
        if z < lo - 1e-12 {
            return self.below;
        }
        if z > hi + 1e-12 {
            return self.above;
        }
        let mut best = f64::NEG_INFINITY;
        for p in &self.pieces {
            if z >= p.z0 - 1e-12 && z <= p.z1 + 1e-12 {
                best = best.max(p.curve.at(z.clamp(p.z0, p.z1)));
            }
        }
        if best == f64::NEG_INFINITY { self.above } else { best }
    }
    /// The smallest value over [lo, hi].
    pub fn min_over(&self, lo: f64, hi: f64) -> f64 {
        let mut best = f64::INFINITY;
        let mut zs = vec![lo, hi];
        for p in &self.pieces {
            if p.z1 < lo || p.z0 > hi {
                continue;
            }
            zs.push(p.z0.max(lo));
            zs.push(p.z1.min(hi));
            if let Curve::Circle { c, upper: false, .. } = p.curve {
                if c[0] > p.z0.max(lo) && c[0] < p.z1.min(hi) {
                    zs.push(c[0]);
                }
            }
        }
        // Only the values inside [lo, hi]: the right side at lo, the left side at hi.
        for z in zs {
            if z < hi - 1e-12 {
                best = best.min(self.at_side(z, true));
            }
            if z > lo + 1e-12 {
                best = best.min(self.at_side(z, false));
            }
        }
        best
    }
    /// The value just left (lower z) or right of z.
    pub fn at_side(&self, z: f64, right: bool) -> f64 {
        let (lo, hi) = self.domain();
        if self.pieces.is_empty() {
            return self.above;
        }
        if (right && z >= hi - 1e-12) || (!right && z > hi + 1e-12) {
            return self.above;
        }
        if (!right && z <= lo + 1e-12) || (right && z < lo - 1e-12) {
            return self.below;
        }
        for p in &self.pieces {
            let inside = if right { z >= p.z0 - 1e-12 && z < p.z1 - 1e-12 } else { z > p.z0 + 1e-12 && z <= p.z1 + 1e-12 };
            if inside {
                return p.curve.at(z.clamp(p.z0, p.z1));
            }
        }
        self.above
    }
    /// Spans covering [z_lo, z_hi] from high z to low z: each is (z_hi, z_lo, piece index or None
    /// for a gap or the outside).
    fn spans(&self, z_hi: f64, z_lo: f64) -> Vec<(f64, f64, Option<usize>)> {
        let mut out = Vec::new();
        let mut z = z_hi;
        let mut idx: Vec<usize> = (0..self.pieces.len()).collect();
        idx.reverse();
        for i in idx {
            let p = &self.pieces[i];
            if p.z0 >= z - 1e-12 {
                continue;
            }
            if p.z1 < z_lo {
                break;
            }
            if p.z1 < z - 1e-12 {
                out.push((z, p.z1.max(z_lo), None));
                z = p.z1.max(z_lo);
                if z <= z_lo + 1e-12 {
                    return out;
                }
            }
            let end = p.z0.max(z_lo);
            out.push((z, end, Some(i)));
            z = end;
            if z <= z_lo + 1e-12 {
                return out;
            }
        }
        if z > z_lo + 1e-12 {
            out.push((z, z_lo, None));
        }
        out
    }
    fn value_in(&self, span: &(f64, f64, Option<usize>), z: f64) -> f64 {
        match span.2 {
            Some(i) => self.pieces[i].curve.at(z.clamp(self.pieces[i].z0, self.pieces[i].z1)),
            None => {
                let (lo, _) = self.domain();
                if !self.pieces.is_empty() && z < lo + 1e-12 && span.1 < lo - 1e-12 { self.below } else { self.above }
            }
        }
    }

    /// The z ranges in [z_lo, z_hi] where the envelope is below `ceil`, from high z to low z.
    pub fn below(&self, ceil: f64, z_hi: f64, z_lo: f64) -> Vec<(f64, f64)> {
        let mut out: Vec<(f64, f64)> = Vec::new();
        let mut push = |a: f64, b: f64| {
            if a - b < 1e-10 {
                return;
            }
            match out.last_mut() {
                Some(last) if (last.1 - a).abs() < 1e-10 => last.1 = b,
                _ => out.push((a, b)),
            }
        };
        for span in self.spans(z_hi, z_lo) {
            let (a, b, piece) = span;
            match piece {
                None => {
                    let v = self.value_in(&span, 0.5 * (a + b));
                    if v < ceil {
                        push(a, b);
                    }
                }
                Some(i) => {
                    let p = &self.pieces[i];
                    let mut cuts = vec![a];
                    let mut zs = p.curve.meets(&Curve::Line { a: [b - 1.0, ceil], b: [a + 1.0, ceil] }, b, a);
                    zs.sort_by(|x, y| y.partial_cmp(x).unwrap());
                    cuts.extend(zs.into_iter().filter(|z| *z < a - 1e-12 && *z > b + 1e-12));
                    cuts.push(b);
                    for w in cuts.windows(2) {
                        if p.curve.at(0.5 * (w[0] + w[1])) < ceil {
                            push(w[0], w[1]);
                        }
                    }
                }
            }
        }
        out
    }

    /// The path of x = max(floor, envelope) from z_hi down to z_lo, with vertical moves at jumps.
    /// It stops where the value would exceed `ceil`, after rising to it; the flag says so.
    pub fn follow(&self, z_hi: f64, z_lo: f64, floor: f64, ceil: f64) -> (Vec<Seg>, bool) {
        let mut out: Vec<Seg> = Vec::new();
        let mut cur: Option<P> = None;
        let line = |out: &mut Vec<Seg>, a: P, b: P| {
            if dist(a, b) > 1e-10 {
                out.push(Seg::Line { a, b });
            }
        };
        for span in self.spans(z_hi, z_lo) {
            let (a, b, piece) = span;
            // Sub-spans where the floor or the curve governs.
            let mut cuts = vec![a];
            if let Some(i) = piece {
                let p = &self.pieces[i];
                let mut zs = p.curve.meets(&Curve::Line { a: [b - 1.0, floor], b: [a + 1.0, floor] }, b, a);
                zs.extend(p.curve.meets(&Curve::Line { a: [b - 1.0, ceil], b: [a + 1.0, ceil] }, b, a));
                zs.sort_by(|x, y| y.partial_cmp(x).unwrap());
                cuts.extend(zs.into_iter().filter(|z| *z < a - 1e-12 && *z > b + 1e-12));
            }
            cuts.push(b);
            cuts.dedup_by(|x, y| (*x - *y).abs() < 1e-12);
            for w in cuts.windows(2) {
                let (u, v) = (w[0], w[1]);
                let raw_u = self.value_in(&span, u);
                let raw_m = self.value_in(&span, 0.5 * (u + v));
                let start = [u, raw_u.max(floor)];
                // Jump onto this sub-span.
                if let Some(c) = cur {
                    if (c[1] - start[1]).abs() > 1e-10 {
                        if start[1] > ceil + 1e-10 {
                            line(&mut out, c, [u, ceil.max(c[1])]);
                            return (out, true);
                        }
                        line(&mut out, c, start);
                    }
                } else if start[1] > ceil + 1e-10 {
                    return (out, true);
                }
                if raw_m > ceil + 1e-10 {
                    // The curve rose through the ceiling at u.
                    return (out, true);
                }
                let end_raw = self.value_in(&span, v);
                let end = [v, end_raw.max(floor)];
                if raw_m <= floor {
                    line(&mut out, start, end);
                } else if let Some(i) = piece {
                    match self.pieces[i].curve {
                        Curve::Line { .. } => line(&mut out, start, end),
                        Curve::Circle { c, r, upper } => {
                            if dist(start, end) > 1e-10 {
                                out.push(Seg::Arc { a: start, b: end, c, r, ccw: upper });
                            }
                        }
                    }
                } else {
                    line(&mut out, start, end);
                }
                cur = Some(end);
                if end_raw > ceil + 1e-10 {
                    return (out, true);
                }
            }
        }
        (out, false)
    }
}

/// The chain under the shadow of a cone of blocked directions: for each point on the profile,
/// the rays leaving it down and toward -z at `minor_deg` below horizontal, and down and toward
/// +z at `major_deg` below horizontal, are inside the region the tool cannot reach. Pass 90 to
/// leave a side unshadowed. The chain runs from high z to low z with material below.
pub fn shadow(chain: &[Seg], minor_deg: f64, major_deg: f64) -> Vec<Seg> {
    let mut out = chain.to_vec();
    if minor_deg < 90.0 - 1e-9 {
        out = suffix_shadow(&out, minor_deg.to_radians().tan());
    }
    if major_deg < 90.0 - 1e-9 {
        let mirror = |p: P| [-p[0], p[1]];
        let flipped: Vec<Seg> = out.iter().rev().map(|s| s.reversed().map(mirror, true)).collect();
        let done = suffix_shadow(&flipped, major_deg.to_radians().tan());
        out = done.iter().rev().map(|s| s.reversed().map(mirror, true)).collect();
    }
    out
}

/// x(z) := max over z' >= z of x(z') - s (z' - z), walking the chain from high z to low z.
fn suffix_shadow(chain: &[Seg], s: f64) -> Vec<Seg> {
    let h = |p: P| p[1] - s * p[0];
    let mut out: Vec<Seg> = Vec::new();
    // The running max of h and where it was reached; while hidden, the shadow line leaves there.
    let mut best = f64::NEG_INFINITY;
    let mut best_at: Option<P> = None;
    let mut hidden = false;
    let mut parts: Vec<Seg> = Vec::new();
    for e in chain {
        parts.extend(split_monotone(e, s));
    }
    for e in parts {
        let (a, b) = (e.start(), e.end());
        let (ha, hb) = (h(a), h(b));
        if ha > best + 1e-12 {
            if hidden {
                // A jump up out of the shadow (a vertical wall rising toward -z).
                if let Some(from) = best_at {
                    let q = [a[0], best + s * a[0]];
                    if dist(from, q) > 1e-10 {
                        out.push(Seg::Line { a: from, b: q });
                    }
                    if dist(q, a) > 1e-10 {
                        out.push(Seg::Line { a: q, b: a });
                    }
                }
                hidden = false;
            }
            best = ha;
            best_at = Some(a);
        }
        if hb <= best + 1e-12 {
            // h is monotone on the part and ends at or below the running max: hidden after its
            // start, so the shadow leaves from where the max was reached.
            hidden = true;
            continue;
        }
        // Visible from where h reaches the running max to the end.
        let t = if ha >= best - 1e-12 { 0.0 } else { crossing(&e, s, best) };
        let q = e.at(t);
        if hidden {
            if let Some(from) = best_at {
                if dist(from, q) > 1e-10 {
                    out.push(Seg::Line { a: from, b: q });
                }
            }
            hidden = false;
        }
        out.push(trim_start(&e, t, q));
        best = hb;
        best_at = Some(b);
    }
    if hidden {
        // The shadow runs to the end of the chain's z range.
        if let (Some(from), Some(last)) = (best_at, chain.last()) {
            let z = last.end()[0];
            if from[0] - z > 1e-10 {
                out.push(Seg::Line { a: from, b: [z, best + s * z] });
            }
        }
    }
    out
}

fn trim_start(e: &Seg, t: f64, q: P) -> Seg {
    if t <= 0.0 {
        return *e;
    }
    match *e {
        Seg::Line { b, .. } => Seg::Line { a: q, b },
        Seg::Arc { b, c, r, ccw, .. } => Seg::Arc { a: q, b, c, r, ccw },
    }
}

/// Splits an element where h = x - s z has a stationary point, so h is monotone on each part.
fn split_monotone(e: &Seg, s: f64) -> Vec<Seg> {
    let Seg::Arc { c, r, ccw, .. } = *e else { return vec![*e] };
    // h = const + r (sin t - s cos t) has stationary points where tan t = -1/s.
    let base = (-1.0f64).atan2(s);
    let a = e.start();
    let t0 = (a[1] - c[1]).atan2(a[0] - c[0]);
    let sweep = e.sweep();
    let mut cuts = vec![0.0];
    for k in -4..=4 {
        let t = base + k as f64 * PI;
        let f = (t - t0) / sweep;
        if f > 1e-9 && f < 1.0 - 1e-9 {
            cuts.push(f);
        }
    }
    cuts.push(1.0);
    cuts.sort_by(|x, y| x.partial_cmp(y).unwrap());
    cuts.windows(2).map(|w| Seg::Arc { a: e.at(w[0]), b: e.at(w[1]), c, r, ccw }).collect()
}

/// The parameter where h = x - s z equals `level` on an element where h is monotone and
/// crosses it.
fn crossing(e: &Seg, s: f64, level: f64) -> f64 {
    let h = |p: P| p[1] - s * p[0];
    match *e {
        Seg::Line { a, b } => ((level - h(a)) / (h(b) - h(a))).clamp(0.0, 1.0),
        Seg::Arc { .. } => {
            let (mut lo, mut hi) = (0.0, 1.0);
            let rising = h(e.end()) > h(e.start());
            for _ in 0..80 {
                let m = 0.5 * (lo + hi);
                if (h(e.at(m)) < level) == rising {
                    lo = m;
                } else {
                    hi = m;
                }
            }
            0.5 * (lo + hi)
        }
    }
}

/// Whether an element lies on one of the chain's elements: the same line or circle, within it.
fn on_chain(e: &Seg, chain: &[Seg]) -> bool {
    chain.iter().any(|o| match (*e, *o) {
        (Seg::Line { a, b }, Seg::Line { a: p, b: q }) => {
            let t = sub(q, p);
            let l = norm(t);
            l > EPS
                && [a, b].iter().all(|&v| {
                    let w = sub(v, p);
                    (cross(t, w) / l).abs() < 1e-9 && dot(t, w) >= -1e-9 * l && dot(t, w) <= l * l + 1e-9 * l
                })
        }
        (Seg::Arc { c, r, .. }, Seg::Arc { c: c2, r: r2, .. }) => dist(c, c2) < 1e-9 && (r - r2).abs() < 1e-9,
        _ => false,
    })
}

/// The area between two chains over the same z range, with the first above or on the second:
/// the region a tool cannot reach, as (z_hi, z_lo, depth) spans where they differ. Elements of
/// the first that lie on the second are not gaps; the others are sampled for their depth.
pub fn gaps(upper: &[Seg], lower: &[Seg], tol: f64) -> Vec<(f64, f64, f64)> {
    let lo_env = Envelope::new(upper_envelope(&dilate(lower, 0.0)), f64::NEG_INFINITY, f64::NEG_INFINITY);
    let mut out: Vec<(f64, f64, f64)> = Vec::new();
    for e in upper {
        let (p, q) = (e.start(), e.end());
        if (p[0] - q[0]).abs() < 1e-12 || on_chain(e, lower) {
            continue;
        }
        let n = ((e.length() / 0.01).ceil() as usize).clamp(16, 4000);
        let mut depth: f64 = 0.0;
        for i in 0..=n {
            let v = e.at(i as f64 / n as f64);
            // Just inside the ends, where the envelope may jump.
            let z = v[0].clamp(p[0].min(q[0]) + 1e-9, p[0].max(q[0]) - 1e-9);
            let d = v[1] - lo_env.at(z);
            if d.is_finite() {
                depth = depth.max(d);
            }
        }
        if depth > tol {
            let (zh, zl) = (p[0].max(q[0]), p[0].min(q[0]));
            match out.last_mut() {
                Some(last) if (last.1 - zh).abs() < 1e-9 => {
                    last.1 = zl;
                    last.2 = last.2.max(depth);
                }
                _ => out.push((zh, zl, depth)),
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chain(points: &[[f64; 3]]) -> Vec<Seg> {
        points.windows(2).map(|w| from_bulge([w[0][0], w[0][1]], [w[1][0], w[1][1]], w[1][2])).collect()
    }

    #[test]
    fn bulge_makes_the_right_arc() {
        // A quarter circle of radius 5 counter-clockwise from (5, 0) to (0, 5) about the origin.
        let b = (PI / 2.0 / 4.0).tan();
        let s = from_bulge([5.0, 0.0], [0.0, 5.0], b);
        let Seg::Arc { c, r, ccw, .. } = s else { panic!() };
        assert!(dist(c, [0.0, 0.0]) < 1e-12 && (r - 5.0).abs() < 1e-12 && ccw);
        assert!((s.length() - 2.5 * PI).abs() < 1e-12);
    }

    #[test]
    fn offset_of_a_step_has_a_vertical_wall_and_a_rolled_corner() {
        // Shaft radius 10 for z in [-10, 0], shoulder up to 15, radius 15 to z = -20.
        let c = chain(&[[0.0, 10.0, 0.0], [-10.0, 10.0, 0.0], [-10.0, 15.0, 0.0], [-20.0, 15.0, 0.0]]);
        let env = Envelope::new(upper_envelope(&dilate(&c, 0.8)), f64::INFINITY, f64::NEG_INFINITY);
        assert!((env.at(-5.0) - 10.8).abs() < 1e-12);
        assert!((env.at(-15.0) - 15.8).abs() < 1e-12);
        // The wall offset sits 0.8 in front of the shoulder.
        assert!((env.at_side(-9.2, true) - 10.8).abs() < 1e-12);
        assert!((env.at_side(-9.2, false) - 15.0).abs() < 1e-9);
        // Over the outer corner of the shoulder the centre rolls on a circle of radius 0.8.
        assert!((env.at(-9.6) - (15.0 + (0.64f64 - 0.16).sqrt())).abs() < 1e-12);
        let (path, stopped) = env.follow(2.0, -20.0, 10.8, f64::INFINITY);
        assert!(!stopped);
        // Horizontal to the wall offset, up it, around the corner, along the top.
        assert!(matches!(path[0], Seg::Line { .. }));
        let total: f64 = path.iter().map(|s| s.length()).sum();
        let want = (2.0 + 9.2) + (15.0 - 10.8) + 0.8 * PI / 2.0 + 10.0;
        assert!((total - want).abs() < 1e-9, "{total} vs {want}");
    }

    #[test]
    fn concave_fillet_offsets_inward_and_tight_grooves_are_trimmed() {
        // A groove 1 mm wide is narrower than the nose: the centre never enters it.
        let c = chain(&[[0.0, 10.0, 0.0], [-5.0, 10.0, 0.0], [-5.0, 8.0, 0.0], [-6.0, 8.0, 0.0], [-6.0, 10.0, 0.0], [-12.0, 10.0, 0.0]]);
        let env = Envelope::new(upper_envelope(&dilate(&c, 0.8)), f64::INFINITY, f64::NEG_INFINITY);
        // Between the groove walls the centre sits on the two corner circles.
        let z = -5.5;
        let want = 10.0 + (0.64f64 - 0.25).sqrt();
        assert!((env.at(z) - want).abs() < 1e-12, "{}", env.at(z));
    }

    #[test]
    fn shadow_fills_a_groove_the_insert_cannot_reach() {
        // Groove 4 mm wide, 3 mm deep; the trailing edge clears 5 degrees.
        let c = chain(&[[0.0, 10.0, 0.0], [-5.0, 10.0, 0.0], [-5.0, 7.0, 0.0], [-9.0, 7.0, 0.0], [-9.0, 10.0, 0.0], [-15.0, 10.0, 0.0]]);
        let s = shadow(&c, 5.0, 90.0);
        let env = Envelope::new(upper_envelope(&dilate(&s, 0.0)), f64::INFINITY, f64::NEG_INFINITY);
        let t = 5f64.to_radians().tan();
        assert!((env.at(-7.0) - (10.0 - 2.0 * t)).abs() < 1e-12);
        let g = gaps(&s, &c, 1e-6);
        assert_eq!(g.len(), 1);
        assert!((g[0].0 + 5.0).abs() < 1e-9 && (g[0].1 + 9.0).abs() < 1e-9);
    }

    #[test]
    fn follow_stops_at_the_ceiling() {
        let c = chain(&[[0.0, 10.0, 0.0], [-10.0, 10.0, 0.0], [-10.0, 15.0, 0.0], [-20.0, 15.0, 0.0]]);
        let env = Envelope::new(upper_envelope(&dilate(&c, 0.5)), f64::INFINITY, f64::NEG_INFINITY);
        let (path, stopped) = env.follow(3.0, -20.0, 12.0, 13.0);
        assert!(stopped);
        let end = path.last().unwrap().end();
        assert!((end[1] - 13.0).abs() < 1e-12 && (end[0] + 9.5).abs() < 1e-12, "{end:?}");
        let zones = env.below(13.0, 3.0, -20.0);
        assert_eq!(zones.len(), 1);
        assert!((zones[0].1 + 9.5).abs() < 1e-12);
    }
}
