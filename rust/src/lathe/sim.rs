//! Turning stock as two families of dexels in the half-plane (z, radius): rows at fixed radii
//! hold the z intervals of material, columns at fixed z hold radius intervals. Removing a tool
//! move intersects each line with the region the tool sweeps, which is exact: a convex shape
//! translated along a straight move sweeps the convex hull of its two end positions, dilated by
//! its corner radius. Arc moves are split into chords within a stated tolerance.
//!
//! The part turns, so a tool point at negative x cuts the ring at radius |x|. Volumes integrate
//! the columns radially, which is exact along each column (Pappus).

use super::geom::*;
use super::tools::Shape;
use std::f64::consts::PI;

#[derive(Clone, Debug)]
pub struct Region {
    hull: Vec<P>,
    radius: f64,
    lo: P,
    hi: P,
}

fn convex_hull(mut pts: Vec<P>) -> Vec<P> {
    pts.sort_by(|a, b| {
        a[0].partial_cmp(&b[0])
            .unwrap()
            .then(a[1].partial_cmp(&b[1]).unwrap())
    });
    pts.dedup_by(|a, b| dist(*a, *b) < 1e-12);
    if pts.len() < 3 {
        return pts;
    }
    let mut lower: Vec<P> = Vec::new();
    for &p in &pts {
        while lower.len() >= 2
            && cross(
                sub(lower[lower.len() - 1], lower[lower.len() - 2]),
                sub(p, lower[lower.len() - 2]),
            ) <= 1e-15
        {
            lower.pop();
        }
        lower.push(p);
    }
    let mut upper: Vec<P> = Vec::new();
    for &p in pts.iter().rev() {
        while upper.len() >= 2
            && cross(
                sub(upper[upper.len() - 1], upper[upper.len() - 2]),
                sub(p, upper[upper.len() - 2]),
            ) <= 1e-15
        {
            upper.pop();
        }
        upper.push(p);
    }
    lower.pop();
    upper.pop();
    lower.extend(upper);
    lower
}

impl Region {
    /// The region a shape sweeps when its reference moves from a to b.
    pub fn swept(shape: &Shape, a: P, b: P) -> Region {
        let mut pts: Vec<P> = shape.poly.iter().map(|&p| add(p, a)).collect();
        if dist(a, b) > 1e-12 {
            pts.extend(shape.poly.iter().map(|&p| add(p, b)));
        }
        let hull = convex_hull(pts);
        let r = shape.radius;
        let lo = [
            hull.iter().map(|p| p[0]).fold(f64::INFINITY, f64::min) - r,
            hull.iter().map(|p| p[1]).fold(f64::INFINITY, f64::min) - r,
        ];
        let hi = [
            hull.iter().map(|p| p[0]).fold(f64::NEG_INFINITY, f64::max) + r,
            hull.iter().map(|p| p[1]).fold(f64::NEG_INFINITY, f64::max) + r,
        ];
        Region {
            hull,
            radius: r,
            lo,
            hi,
        }
    }

    /// The parameter interval where the line o + t u meets the region.
    fn on_line(&self, o: P, u: P) -> Option<(f64, f64)> {
        let mut lo = f64::INFINITY;
        let mut hi = f64::NEG_INFINITY;
        let mut take = |r: Option<(f64, f64)>| {
            if let Some((a, b)) = r {
                lo = lo.min(a);
                hi = hi.max(b);
            }
        };
        let n = self.hull.len();
        if n >= 3 {
            take(clip_convex(&self.hull, o, u));
        }
        let rho = self.radius;
        if rho > 0.0 {
            for i in 0..n {
                let p = self.hull[i];
                let q = self.hull[(i + 1) % n];
                take(disk_line(p, rho, o, u));
                if n >= 2 && dist(p, q) > 1e-12 {
                    take(band_line(p, q, rho, o, u));
                }
            }
        }
        (hi >= lo).then_some((lo, hi))
    }

    /// The z interval on the row at radius x, also counting tool points at -x.
    pub fn on_row(&self, x: f64) -> [Option<(f64, f64)>; 2] {
        let pos = if x >= self.lo[1] && x <= self.hi[1] {
            self.on_line([0.0, x], [1.0, 0.0])
        } else {
            None
        };
        let neg = if -x >= self.lo[1] && -x <= self.hi[1] {
            self.on_line([0.0, -x], [1.0, 0.0])
        } else {
            None
        };
        [pos, neg]
    }

    /// The radius interval on the column at z, folding negative x onto the radius.
    pub fn on_col(&self, z: f64) -> Option<(f64, f64)> {
        if z < self.lo[0] || z > self.hi[0] {
            return None;
        }
        let (a, b) = self.on_line([z, 0.0], [0.0, 1.0])?;
        Some(if a >= 0.0 {
            (a, b)
        } else if b <= 0.0 {
            (-b, -a)
        } else {
            (0.0, b.max(-a))
        })
    }

    pub(super) fn touches_profile(&self, profile: &[P], clearance: f64) -> bool {
        poly_distance(&self.hull, profile) <= self.radius + clearance + 1e-6
    }

    /// Whether the region comes within `gap` of an axis-aligned rectangle.
    pub fn touches_rect(&self, lo: P, hi: P, gap: f64) -> bool {
        if self.hi[0] < lo[0] - gap
            || self.lo[0] > hi[0] + gap
            || self.hi[1] < lo[1] - gap
            || self.lo[1] > hi[1] + gap
        {
            return false;
        }
        let rect = [lo, [hi[0], lo[1]], hi, [lo[0], hi[1]]];
        poly_distance(&self.hull, &rect) <= self.radius + gap
    }
}

/// Line o + t u against a convex polygon (counter-clockwise).
fn clip_convex(poly: &[P], o: P, u: P) -> Option<(f64, f64)> {
    let mut t0 = f64::NEG_INFINITY;
    let mut t1 = f64::INFINITY;
    let n = poly.len();
    for i in 0..n {
        let p = poly[i];
        let q = poly[(i + 1) % n];
        let e = sub(q, p);
        // Inside is to the left: cross(e, y - p) >= 0.
        let c0 = cross(e, sub(o, p));
        let c1 = cross(e, u);
        if c1.abs() < 1e-15 {
            if c0 < -1e-12 {
                return None;
            }
        } else {
            let t = -c0 / c1;
            if c1 > 0.0 {
                t0 = t0.max(t);
            } else {
                t1 = t1.min(t);
            }
        }
    }
    (t1 >= t0).then_some((t0, t1))
}

fn disk_line(c: P, r: f64, o: P, u: P) -> Option<(f64, f64)> {
    // |o + t u - c|^2 = r^2 with |u| = 1.
    let w = sub(o, c);
    let b = dot(w, u);
    let cc = dot(w, w) - r * r;
    let disc = b * b - cc;
    if disc < 0.0 {
        return None;
    }
    let s = disc.sqrt();
    Some((-b - s, -b + s))
}

fn band_line(p: P, q: P, r: f64, o: P, u: P) -> Option<(f64, f64)> {
    let l = dist(p, q);
    let e = mul(sub(q, p), 1.0 / l);
    let n = [-e[1], e[0]];
    let mut t0 = f64::NEG_INFINITY;
    let mut t1 = f64::INFINITY;
    // 0 <= (y - p).e <= l and -r <= (y - p).n <= r
    for (axis, lo, hi) in [(e, 0.0, l), (n, -r, r)] {
        let a = dot(sub(o, p), axis);
        let b = dot(u, axis);
        if b.abs() < 1e-15 {
            if a < lo - 1e-12 || a > hi + 1e-12 {
                return None;
            }
        } else {
            let (x, y) = ((lo - a) / b, (hi - a) / b);
            t0 = t0.max(x.min(y));
            t1 = t1.min(x.max(y));
        }
    }
    (t1 >= t0).then_some((t0, t1))
}

fn seg_distance(a: P, b: P, c: P, d: P) -> f64 {
    let pt = |p: P, s: P, e: P| {
        let v = sub(e, s);
        let l2 = dot(v, v);
        let t = if l2 < 1e-24 {
            0.0
        } else {
            (dot(sub(p, s), v) / l2).clamp(0.0, 1.0)
        };
        dist(p, add(s, mul(v, t)))
    };
    let (d1, d2) = (cross(sub(b, a), sub(c, a)), cross(sub(b, a), sub(d, a)));
    let (d3, d4) = (cross(sub(d, c), sub(a, c)), cross(sub(d, c), sub(b, c)));
    if d1 * d2 < 0.0 && d3 * d4 < 0.0 {
        return 0.0;
    }
    pt(a, c, d)
        .min(pt(b, c, d))
        .min(pt(c, a, b))
        .min(pt(d, a, b))
}

fn inside(poly: &[P], p: P) -> bool {
    poly.len() >= 3
        && (0..poly.len())
            .all(|i| cross(sub(poly[(i + 1) % poly.len()], poly[i]), sub(p, poly[i])) >= -1e-12)
}

fn poly_distance(a: &[P], b: &[P]) -> f64 {
    if a.iter().any(|&p| inside(b, p)) || b.iter().any(|&p| inside(a, p)) {
        return 0.0;
    }
    let mut best = f64::INFINITY;
    for i in 0..a.len() {
        let (p, q) = (a[i], a[(i + 1) % a.len()]);
        for j in 0..b.len() {
            best = best.min(seg_distance(p, q, b[j], b[(j + 1) % b.len()]));
        }
    }
    best
}

/// Subtract in place, visiting removed spans in the same order as the
/// original list. A single cut can split at most one interval.
fn subtract(list: &mut Vec<[f64; 2]>, a: f64, b: f64, mut removed: impl FnMut(f64, f64)) {
    if b <= a || list.is_empty() {
        return;
    }
    let first = list.partition_point(|span| span[1] <= a);
    if first == list.len() || list[first][0] >= b {
        return;
    }
    let mut end = first;
    while end < list.len() && list[end][0] < b {
        let [s, e] = list[end];
        removed(s.max(a), e.min(b));
        end += 1;
    }
    let left = list[first][0];
    let right = list[end - 1][1];
    let mut write = first;
    if left < a {
        list[write] = [left, a];
        write += 1;
    }
    if right > b {
        if write == end {
            list.insert(write, [b, right]);
            return;
        }
        list[write] = [b, right];
        write += 1;
    }
    if write < end {
        list.drain(write..end);
    }
}

fn overlap(list: &[[f64; 2]], a: f64, b: f64) -> f64 {
    list.iter()
        .map(|&[s, e]| (e.min(b) - s.max(a)).max(0.0))
        .sum()
}

#[derive(Clone, Debug)]
pub struct Stock {
    pub h: f64,
    pub z0: f64,
    pub rows: Vec<Vec<[f64; 2]>>,
    pub cols: Vec<Vec<[f64; 2]>>,
}

impl Stock {
    /// A tube or bar from z = back to z = front, outer radius `outer`, bore `bore` (0 for a bar),
    /// with lines every h.
    pub fn new(outer: f64, bore: f64, back: f64, front: f64, h: f64) -> Stock {
        let nx = ((outer + h) / h).ceil() as usize;
        let z0 = back - h;
        let nz = ((front - z0 + h) / h).ceil() as usize;
        let mut s = Stock {
            h,
            z0,
            rows: vec![Vec::new(); nx],
            cols: vec![Vec::new(); nz],
        };
        for i in 0..nx {
            let x = s.x(i);
            if x > bore && x < outer {
                s.rows[i].push([back, front]);
            }
        }
        for j in 0..nz {
            let z = s.z(j);
            if z > back && z < front {
                s.cols[j].push([bore, outer]);
            }
        }
        s
    }
    pub fn x(&self, i: usize) -> f64 {
        (i as f64 + 0.5) * self.h
    }
    pub fn z(&self, j: usize) -> f64 {
        self.z0 + (j as f64 + 0.5) * self.h
    }
    /// Volume by columns.
    pub fn volume(&self) -> f64 {
        self.cols
            .iter()
            .map(|c| c.iter().map(|&[a, b]| PI * (b * b - a * a)).sum::<f64>())
            .sum::<f64>()
            * self.h
    }
    /// Volume by rows, a second estimate with its error at faces normal to x instead of z.
    pub fn volume_rows(&self) -> f64 {
        (0..self.rows.len())
            .map(|i| 2.0 * PI * self.x(i) * self.rows[i].iter().map(|&[a, b]| b - a).sum::<f64>())
            .sum::<f64>()
            * self.h
    }

    fn row_range(&self, r: &Region) -> std::ops::Range<usize> {
        let top = r.hi[1].abs().max(r.lo[1].abs());
        let bot = if r.lo[1] <= 0.0 && r.hi[1] >= 0.0 {
            0.0
        } else {
            r.lo[1].abs().min(r.hi[1].abs())
        };
        let a = ((bot / self.h - 0.5).floor().max(0.0)) as usize;
        let b = (((top / self.h - 0.5).ceil() + 1.0).max(0.0) as usize).min(self.rows.len());
        a.min(b)..b
    }
    pub(super) fn col_range(&self, r: &Region) -> std::ops::Range<usize> {
        let a = (((r.lo[0] - self.z0) / self.h - 0.5).floor().max(0.0)) as usize;
        let b = ((((r.hi[0] - self.z0) / self.h - 0.5).ceil() + 1.0).max(0.0) as usize)
            .min(self.cols.len());
        a.min(b)..b
    }

    /// Removes the region; returns the volume removed (by columns) and the length removed along
    /// rows.
    pub fn cut(&mut self, r: &Region) -> (f64, f64) {
        let mut vol = 0.0;
        for j in self.col_range(r) {
            let z = self.z(j);
            if let Some((a, b)) = r.on_col(z) {
                subtract(&mut self.cols[j], a, b, |s, e| {
                    vol += PI * (e * e - s * s) * self.h;
                });
            }
        }
        let mut len = 0.0;
        for i in self.row_range(r) {
            let x = self.x(i);
            for (a, b) in r.on_row(x).into_iter().flatten() {
                let mut removed = 0.;
                subtract(&mut self.rows[i], a, b, |s, e| removed += e - s);
                len += removed;
            }
        }
        (vol, len)
    }

    /// The length of material the region overlaps along rows, without removing it.
    pub fn touches(&self, r: &Region) -> f64 {
        let mut len = 0.0;
        for i in self.row_range(r) {
            let x = self.x(i);
            for (a, b) in r.on_row(x).into_iter().flatten() {
                len += overlap(&self.rows[i], a, b);
            }
        }
        len
    }

    /// Every k-th column's intervals, for drawing.
    pub fn section(&self, max_cols: usize) -> Vec<(f64, Vec<[f64; 2]>)> {
        let k = (self.cols.len() / max_cols.max(1)).max(1);
        (0..self.cols.len())
            .step_by(k)
            .filter(|&j| !self.cols[j].is_empty())
            .map(|j| {
                (
                    self.z(j),
                    self.cols[j]
                        .iter()
                        .map(|&[a, b]| [round6(a), round6(b)])
                        .collect(),
                )
            })
            .collect()
    }
}

pub fn round6(v: f64) -> f64 {
    (v * 1e6).round() / 1e6
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn subtract_splits_trims_and_removes_in_order() {
        let mut spans = vec![[0., 9.], [10., 14.], [19., 25.]];
        let mut cuts = Vec::new();
        for (a, b) in [(2., 5.), (8., 21.), (0., 2.), (22., 22.), (24., 30.)] {
            subtract(&mut spans, a, b, |s, e| cuts.push([s, e]));
        }
        assert_eq!(spans, [[5., 8.], [21., 24.]]);
        assert_eq!(cuts, [[2., 5.], [8., 9.], [10., 14.], [19., 21.], [0., 2.], [24., 25.]]);
    }

    fn nose(r: f64) -> Shape {
        Shape {
            poly: vec![[0.0, 0.0]],
            radius: r,
            cutting: true,
        }
    }

    #[test]
    fn a_nose_turning_a_diameter_removes_the_annulus() {
        // Bar radius 10, length 20; the nose centre runs at x = 9 + 0.5 over the whole length.
        let mut s = Stock::new(10.0, 0.0, -20.0, 0.0, 0.002);
        let r = Region::swept(&nose(0.5), [1.0, 9.5], [-21.0, 9.5]);
        s.cut(&r);
        let want = PI * 9.0 * 9.0 * 20.0;
        assert!(
            (s.volume() - want).abs() / want < 1e-5,
            "{} vs {want}",
            s.volume()
        );
        assert!(
            (s.volume_rows() - want).abs() / want < 1e-3,
            "{}",
            s.volume_rows()
        );
    }

    #[test]
    fn past_the_axis_the_tool_cuts_the_mirrored_radius() {
        let mut s = Stock::new(5.0, 0.0, -10.0, 0.0, 0.005);
        // A square insert corner region crossing the axis while facing 1 mm off the front.
        let shape = Shape {
            poly: vec![[0.0, 0.0], [3.0, 0.0], [3.0, 3.0], [0.0, 3.0]],
            radius: 0.0,
            cutting: true,
        };
        s.cut(&Region::swept(&shape, [-1.0, 8.0], [-1.0, -2.0]));
        let want = PI * 25.0 * 9.0;
        assert!(
            (s.volume() - want).abs() / want < 1e-4,
            "{} vs {want}",
            s.volume()
        );
    }
}
