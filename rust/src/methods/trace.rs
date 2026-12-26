//! Project a drawn line onto the upper envelope of the selected triangles.
//! Keep height discontinuities even when two faces touch in the XY view.
//! Cutter contact is evaluated separately against all loaded check surfaces.
use super::{Point, Result};
use serde_json::Value;
use std::collections::BTreeSet;

type XY = [f64; 2];
type Triangle = [Point; 3];

pub(crate) struct Line {
    pub a: XY,
    pub b: XY,
    pub retract: bool,
}

fn cross(a: Point, b: Point, p: XY) -> f64 {
    (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])
}

// Heights vary linearly along each intersected triangle. On a span with
// constant coverage, the maximum of these lines is continuous even when the
// upper facet changes. Only events where coverage changes can cause jumps.
pub(crate) fn spans(
    a: XY,
    b: XY,
    facets: impl Iterator<Item = Triangle>,
) -> Result<Vec<[Point; 2]>> {
    let xy = |t: f64| [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
    let mut events = Vec::new();
    let mut heights = Vec::new();
    'triangle: for f in facets {
        let area = cross(f[0], f[1], [f[2][0], f[2][1]]);
        if area.abs() < 1e-12 {
            continue;
        }
        let (mut lo, mut hi) = (0_f64, 1_f64);
        for k in 0..3 {
            let weight = |q| {
                let w = cross(f[k], f[(k + 1) % 3], q) / area;
                if w.abs() < 1e-12 {
                    0.
                } else {
                    w
                }
            };
            let (s, e) = (weight(a), weight(b));
            if s < 0. && e < 0. {
                continue 'triangle;
            }
            if s < 0. {
                lo = lo.max(s / (s - e));
            } else if e < 0. {
                hi = hi.min(s / (s - e));
            }
        }
        if hi <= lo + 1e-12 {
            continue;
        }
        let height = |p| {
            f[0][2]
                + ((f[1][2] - f[0][2]) * cross(f[2], f[0], p)
                    + (f[2][2] - f[0][2]) * cross(f[0], f[1], p))
                    / area
        };
        let (z0, z1) = (height(xy(lo)), height(xy(hi)));
        let id = heights.len();
        heights.push((lo, z0, (z1 - z0) / (hi - lo)));
        events.push((lo, id, true));
        events.push((hi, id, false));
    }
    events.sort_unstable_by(|a, b| a.0.total_cmp(&b.0));
    let mut output: Vec<[Point; 2]> = Vec::new();
    let mut active = BTreeSet::<usize>::new();
    let mut budget = 8_000_000usize;
    let mut start = 0.;
    for (end, id, enter) in events {
        if end > start + 1e-12 && !active.is_empty() {
            budget = budget
                .checked_sub(active.len())
                .ok_or("too many overlapping trace facets")?;
            let top = |t: f64| {
                let [x, y] = xy(t);
                let z = active
                    .iter()
                    .map(|&i| {
                        let (t0, z0, slope) = heights[i];
                        z0 + slope * (t - t0)
                    })
                    .fold(f64::NEG_INFINITY, f64::max);
                [x, y, z]
            };
            let (first, last) = (top(start), top(end));
            if let Some(prior) = output.last_mut().filter(|prev| same(prev[1], first)) {
                prior[1] = last;
            } else {
                output.push([first, last]);
            }
        }
        if enter {
            active.insert(id);
        } else {
            active.remove(&id);
        }
        start = end;
    }
    Ok(output)
}

fn same(a: Point, b: Point) -> bool {
    (0..3).all(|i| (a[i] - b[i]).abs() <= 1e-8)
}

pub(crate) fn lines(
    path: &Value,
    mut project: impl FnMut(XY, XY) -> Result<Vec<[Point; 2]>>,
    limit: usize,
) -> Result<Vec<Line>> {
    let points: Vec<XY> = serde::Deserialize::deserialize(path).map_err(|e| e.to_string())?;
    let mut lines = Vec::new();
    let mut last = None;
    for pair in points.windows(2) {
        let spans = project(pair[0], pair[1])?;
        for [a, b] in spans {
            if lines.len() >= limit {
                return Err("operation exceeds cutter location budget".into());
            }
            lines.push(Line {
                a: [a[0], a[1]],
                b: [b[0], b[1]],
                retract: last.is_none_or(|prior| !same(prior, a)),
            });
            last = Some(b);
        }
    }
    Ok(lines)
}
