// Cutting direction for milling toolpaths: climb, conventional or zigzag.
// Same steps as axiscam/direction.py. With the spindle turning clockwise (M3), climb
// milling keeps the material on the right of the direction of travel.
use crate::Result;
use serde_json::{json, Value};

const EPS: f64 = 1e-6;
type P = [f64; 3];

struct Pass {
    first: usize,
    last: usize,
    pts: Vec<P>,
    usable: bool,
    flat: bool,
    closed: bool,
    z: f64,
    center: [f64; 2],
}

fn point(m: &Value) -> P {
    std::array::from_fn(|k| m["xyz"][k].as_f64().unwrap_or(0.))
}

fn area(pts: &[P]) -> f64 {
    let mut total = 0.;
    for k in 0..pts.len() - 1 {
        total += pts[k][0] * pts[k + 1][1] - pts[k + 1][0] * pts[k][1];
    }
    total / 2.
}

// Even-odd test of a point against a closed polyline.
fn inside(pt: P, poly: &[P]) -> bool {
    let mut hit = false;
    for k in 0..poly.len() - 1 {
        let (a, b) = (poly[k], poly[k + 1]);
        if (a[1] > pt[1]) != (b[1] > pt[1]) {
            let x = a[0] + (pt[1] - a[1]) * (b[0] - a[0]) / (b[1] - a[1]);
            if pt[0] < x {
                hit = !hit;
            }
        }
    }
    hit
}

fn passes(moves: &[Value]) -> Vec<Pass> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < moves.len() {
        if moves[i]["kind"] != "entry" {
            i += 1;
            continue;
        }
        let mut j = i + 1;
        while j < moves.len() && moves[j]["kind"] == "cut" {
            j += 1;
        }
        let span = &moves[i..j];
        let pts: Vec<P> = span.iter().map(point).collect();
        let plain = span.iter().all(|m| {
            m.as_object()
                .is_some_and(|o| o.keys().all(|k| k == "kind" || k == "xyz" || k == "path"))
        });
        let mut travel = 0.;
        for k in 0..pts.len() - 1 {
            travel += (pts[k + 1][0] - pts[k][0]).hypot(pts[k + 1][1] - pts[k][1]);
        }
        let (lo, hi) = pts
            .iter()
            .fold((f64::INFINITY, f64::NEG_INFINITY), |(l, h), p| {
                (l.min(p[2]), h.max(p[2]))
            });
        let flat = hi - lo <= EPS;
        let n = pts.len();
        let closed = flat
            && n >= 4
            && (pts[0][0] - pts[n - 1][0]).abs() <= EPS
            && (pts[0][1] - pts[n - 1][1]).abs() <= EPS;
        let z = pts.iter().map(|p| p[2]).sum::<f64>() / n as f64;
        let center = [
            pts.iter().map(|p| p[0]).sum::<f64>() / n as f64,
            pts.iter().map(|p| p[1]).sum::<f64>() / n as f64,
        ];
        out.push(Pass {
            first: i,
            last: j - 1,
            pts,
            usable: plain && travel > EPS,
            flat,
            closed,
            z,
            center,
        });
        i = j;
    }
    out
}

// Whether the material of closed pass k lies inside the loop.
fn loop_inside(found: &[Pass], k: usize, offset: Option<&str>) -> bool {
    let me = &found[k];
    let same: Vec<usize> = (0..found.len())
        .filter(|&q| q != k && found[q].closed && (found[q].z - me.z).abs() <= EPS)
        .collect();
    if let Some(&q) = same.iter().find(|&&q| q > k) {
        let other = &found[q].pts;
        if inside(me.pts[0], other) {
            return false;
        }
        if inside(other[0], &me.pts) {
            return true;
        }
    }
    if let Some(&q) = same.iter().rev().find(|&&q| q < k) {
        let other = &found[q].pts;
        if inside(other[0], &me.pts) {
            return false;
        }
        if inside(me.pts[0], other) {
            return true;
        }
    }
    match offset {
        Some("outside") => return true,
        Some("inside") => return false,
        _ => {}
    }
    let levels: Vec<usize> = (0..found.len())
        .filter(|&q| q != k && found[q].closed && (found[q].z - me.z).abs() > EPS)
        .collect();
    if let Some(&last) = levels.last() {
        let other = &found[*levels.iter().find(|&&q| q > k).unwrap_or(&last)];
        let (low, high) = if me.z < other.z {
            (me, other)
        } else {
            (other, me)
        };
        if inside(high.pts[0], &low.pts) {
            return true;
        }
        if inside(low.pts[0], &high.pts) {
            return false;
        }
    }
    false
}

// +1 when the uncut material lies left of d, -1 when right, 0 when undecided.
fn neighbor(found: &[Pass], k: usize, surface: bool, d: [f64; 2]) -> i32 {
    let me = &found[k];
    let side = |q: usize| -> i32 {
        let o = &found[q];
        if !(o.usable && !o.closed && (o.flat || surface)) {
            return 0;
        }
        if !surface && (o.z - me.z).abs() > EPS {
            return 0;
        }
        let v = [o.center[0] - me.center[0], o.center[1] - me.center[1]];
        let s = d[0] * v[1] - d[1] * v[0];
        if s.abs() <= EPS {
            0
        } else if s > 0. {
            1
        } else {
            -1
        }
    };
    for q in k + 1..found.len() {
        let s = side(q);
        if s != 0 {
            return s;
        }
    }
    for q in (0..k).rev() {
        let s = side(q);
        if s != 0 {
            return -s;
        }
    }
    0
}

fn can_turn(moves: &[Value], p: &Pass) -> bool {
    p.closed
        || (p.first > 0
            && moves[p.first - 1]["kind"] == "rapid"
            && p.last + 1 < moves.len()
            && moves[p.last + 1]["kind"] == "retract")
}

fn turn(moves: &mut [Value], p: &Pass) {
    let pts: Vec<P> = p.pts.iter().rev().cloned().collect();
    if !p.closed {
        let before = point(&moves[p.first - 1]);
        let after = point(&moves[p.last + 1]);
        let end = pts[pts.len() - 1];
        moves[p.first - 1]["xyz"] = json!([pts[0][0], pts[0][1], before[2]]);
        moves[p.last + 1]["xyz"] = json!([end[0], end[1], after[2]]);
    }
    for (k, q) in pts.iter().enumerate() {
        moves[p.first + k]["kind"] = json!(if k == 0 { "entry" } else { "cut" });
        moves[p.first + k]["xyz"] = json!(q);
    }
}

fn applies(cat: &Value, method: &str) -> bool {
    let spec = &cat["methods"][method];
    spec["axes"] == "XYZ"
        && spec["family"] != 2
        && !cat["cut_direction"]["exempt"]
            .as_array()
            .is_some_and(|e| e.iter().any(|m| m == method))
}

pub(crate) fn apply(mut result: Value, job: &Value) -> Result<Value> {
    let mode = job["cut_direction"].as_str().unwrap_or("planned");
    let method = job["method"].as_str().unwrap_or("");
    let cat: Value = serde_json::from_str(crate::methods::CATALOG).unwrap();
    // Planners that orient their own passes report the direction they used.
    if mode == "planned" || !applies(&cat, method) || result["cut_direction"].is_string() {
        return Ok(result);
    }
    let surface = cat["methods"][method]["family"] == 4;
    let offset = job["parameters"]["offset"].as_str();
    let Some(moves) = result["moves"].as_array_mut() else {
        return Ok(result);
    };
    let found = passes(moves);
    let want_right = mode == "climb";
    let mut flips = Vec::with_capacity(found.len());
    let mut previous: Option<[f64; 2]> = None;
    for (k, p) in found.iter().enumerate() {
        let n = p.pts.len();
        let d = [p.pts[n - 1][0] - p.pts[0][0], p.pts[n - 1][1] - p.pts[0][1]];
        if !p.usable || !(p.flat || surface) || !can_turn(moves, p) {
            if !p.closed && p.usable {
                previous = Some(d);
            }
            flips.push(false);
            continue;
        }
        let mut flip = false;
        if p.closed {
            if mode == "zigzag" {
                flips.push(false);
                continue;
            }
            let a = area(&p.pts);
            if a.abs() <= EPS {
                flips.push(false);
                continue;
            }
            let material_inside = loop_inside(&found, k, offset);
            flip = (a > 0.) != (want_right != material_inside);
        } else if mode == "zigzag" {
            if let Some(prev) = previous {
                flip = d[0] * prev[0] + d[1] * prev[1] > 0.;
            }
            previous = Some(if flip { [-d[0], -d[1]] } else { d });
        } else {
            let left = neighbor(&found, k, surface, d);
            if left != 0 {
                flip = (left > 0) == want_right;
            }
        }
        flips.push(flip);
    }
    let mut count = 0;
    for (p, flip) in found.iter().zip(flips) {
        if flip {
            turn(moves, p);
            count += 1;
        }
    }
    result["cut_direction"] = json!(mode);
    result["reversed_passes"] = json!(count);
    Ok(result)
}
