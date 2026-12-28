//! Geometry-based feed scheduling for continuous, linear XYZ milling cuts.
//! Keep every original vertex and insert collinear points only at feed changes.
use super::{dist, number, point, Point, Result};
use serde_json::{json, Value};
use std::collections::BTreeMap;

// Part posts resolve seven decimal places. Avoid generating tiny NC blocks at
// an existing endpoint or when two independently calculated windows coincide.
const EPS: f64 = 1e-6;
const SCALE: f64 = 1e7;
const BANDS: usize = 4;
const LIMIT: &str = "corner slowdown exceeds part toolpath budget";

struct Schedule {
    threshold: f64,
    reduction: f64,
    distance: f64,
    nominal: f64,
    minimum: f64,
    corners: usize,
    slowed: usize,
    remaining: usize,
}

// A move owns the segment that ends at its XYZ. In particular a custom
// lead-out is a "cut", but is not part of the ordinary cutting run.
fn ordinary(m: &Value) -> bool {
    m["kind"] == "cut"
        && (m["segment_role"] == "path_edit"
            || (m.get("segment_role").is_none() && m.get("feed_mm_min").is_none()))
        && m.get("arc_end").is_none()
        && m.get("arc_tolerance_mm").is_none()
}

fn turn(a: Point, b: Point) -> f64 {
    let dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    let cross = [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ];
    dist(cross, [0.; 3]).atan2(dot).to_degrees()
}

impl Schedule {
    // Each corner contributes four nested constant-feed intervals on the
    // stroke's cumulative length axis. A sweep over the interval endpoints
    // takes the minimum across overlapping windows, including very short
    // adjacent edges, without scanning the entire stroke for each corner.
    fn events(&mut self, origin: Point, moves: &[Value]) -> Result<Vec<(f64, i64)>> {
        let mut events = Vec::new();
        let (mut last, mut previous, mut s) = (origin, None, 0.);
        for m in moves {
            let p = point(&m["xyz"])?;
            let len = dist(p, last);
            if len > 1e-10 {
                let direction = std::array::from_fn(|i| (p[i] - last[i]) / len);
                if let Some(before) = previous {
                    let angle = turn(before, direction);
                    if angle + 1e-8 >= self.threshold {
                        self.corners += 1;
                        let loss = self.reduction * (angle / 90.).min(1.);
                        for band in 0..BANDS {
                            let t = band as f64 / BANDS as f64;
                            let ease = t * t * (3. - 2. * t);
                            let feed = self.nominal * (1. - loss * (1. - ease));
                            let ticks = (feed * SCALE).round().max(1.) as i64;
                            let span = self.distance * (band + 1) as f64 / BANDS as f64;
                            events.push((s - span, ticks));
                            events.push((s + span, -ticks));
                        }
                    }
                }
                previous = Some(direction);
            }
            last = p;
            s += len;
        }
        events.sort_unstable_by(|a, b| a.0.total_cmp(&b.0));
        Ok(events)
    }

    fn emit(&mut self, out: &mut Vec<Value>, mut m: Value, feed: f64) {
        if feed < self.nominal {
            let feed = m["feed_mm_min"].as_f64().unwrap_or(feed).min(feed);
            m["feed_mm_min"] = json!(feed);
            m["segment_role"] = json!("corner");
            self.minimum = self.minimum.min(feed);
            self.slowed += 1;
        }
        out.push(m);
    }

    fn run(&mut self, origin: Point, moves: &mut [Value], out: &mut Vec<Value>) -> Result<()> {
        let events = self.events(origin, moves)?;
        if events.is_empty() {
            out.extend(moves.iter_mut().map(Value::take));
            return Ok(());
        }
        let mut active = BTreeMap::<i64, usize>::new();
        let mut cursor = 0;
        let mut feed = self.nominal;
        let (mut last, mut s) = (origin, 0.);
        for m in moves {
            let p = point(&m["xyz"])?;
            let len = dist(last, p);
            let end = s + len;
            let mut written = s;
            while cursor < events.len() && events[cursor].0 < end - EPS {
                let at = events[cursor].0;
                while cursor < events.len() && events[cursor].0 <= at + EPS {
                    let change = events[cursor].1;
                    if change > 0 {
                        *active.entry(change).or_insert(0) += 1;
                    } else {
                        let count = active.get_mut(&-change).ok_or("invalid corner interval")?;
                        *count -= 1;
                        if *count == 0 {
                            active.remove(&-change);
                        }
                    }
                    cursor += 1;
                }
                let next = active
                    .first_key_value()
                    .map_or(self.nominal, |(&rate, _)| rate as f64 / SCALE);
                if next == feed {
                    continue;
                }
                if at > written + EPS {
                    self.remaining = self.remaining.checked_sub(1).ok_or(LIMIT)?;
                    let ratio = (at - s) / len;
                    let q: Point = std::array::from_fn(|i| last[i] + ratio * (p[i] - last[i]));
                    let mut split = m.clone();
                    split["xyz"] = json!(q);
                    // Flag only the new collinear vertices, so the post can
                    // retain exact stops at the original programmed points.
                    split["corner_split"] = json!(true);
                    self.emit(out, split, feed);
                    written = at;
                }
                feed = next;
            }
            self.emit(out, m.take(), feed);
            last = p;
            s = end;
        }
        Ok(())
    }
}

pub(super) fn schedule(mut plan: Value, cfg: &Value, nominal: f64, budget: usize) -> Result<Value> {
    let src = plan["moves"].as_array_mut().ok_or("missing moves")?;
    let mut schedule = Schedule {
        threshold: number(&cfg["angle_deg"])?,
        reduction: 1. - number(&cfg["min_feed_percent"])? / 100.,
        distance: number(&cfg["distance_mm"])?,
        nominal,
        minimum: nominal,
        corners: 0,
        slowed: 0,
        remaining: budget.checked_sub(src.len()).ok_or(LIMIT)?,
    };
    let mut out = Vec::with_capacity(src.len());
    let mut i = 0;
    while i < src.len() {
        if i == 0 || !ordinary(&src[i]) {
            out.push(src[i].take());
            i += 1;
            continue;
        }
        let first = i;
        i += 1;
        while i < src.len() && ordinary(&src[i]) && src[i]["path"] == src[first]["path"] {
            i += 1;
        }
        let origin = point(&out.last().unwrap()["xyz"])?;
        schedule.run(origin, &mut src[first..i], &mut out)?;
    }
    plan["moves"] = Value::Array(out);
    plan["corner_slowdown"] = json!({
        "corners":schedule.corners,
        "slowed_segments":schedule.slowed,
        "nominal_feed_mm_min":nominal,
        "min_feed_mm_min":schedule.minimum,
    });
    Ok(plan)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn path(points: &[[i32; 3]]) -> Value {
        let mut moves = vec![json!({"kind":"entry","path":0,"xyz":[0,0,0]})];
        moves.extend(
            points
                .iter()
                .map(|p| json!({"kind":"cut","path":0,"xyz":p})),
        );
        json!({"moves":moves})
    }

    fn settings(angle: f64) -> Value {
        json!({"angle_deg":angle,"min_feed_percent":50,"distance_mm":2})
    }

    #[test]
    fn right_angle_symmetric_bands_and_move_budget() {
        let input = path(&[[10, 0, 0], [10, 10, 0]]);
        let result = schedule(input.clone(), &settings(90.), 200., 11).unwrap();
        let moves = result["moves"].as_array().unwrap();
        assert_eq!(moves.len(), 11);
        assert_eq!(moves[0], input["moves"][0]);
        assert_eq!(moves[10], input["moves"][2]);
        assert_eq!(point(&moves[1]["xyz"]).unwrap(), [8., 0., 0.]);
        assert_eq!(point(&moves[9]["xyz"]).unwrap(), [10., 2., 0.]);
        for (i, feed) in [184.375, 150., 115.625, 100.].iter().enumerate() {
            assert_eq!(moves[2 + i]["feed_mm_min"], *feed);
            assert_eq!(moves[9 - i]["feed_mm_min"], *feed);
            assert_eq!(moves[2 + i]["segment_role"], "corner");
        }
        assert_eq!(result["corner_slowdown"]["slowed_segments"], 8);
        assert!(schedule(input, &settings(90.), 200., 10).is_err());
    }

    #[test]
    fn three_dimensional_angles_threshold_and_reversal() {
        let input = path(&[[5, 0, 0], [5, 0, 0], [10, 0, 5]]);
        let result = schedule(input.clone(), &settings(45.), 200., 100).unwrap();
        assert_eq!(result["corner_slowdown"]["corners"], 1);
        assert_eq!(result["corner_slowdown"]["min_feed_mm_min"], 150.);
        let skip = schedule(input.clone(), &settings(45.1), 200., 100).unwrap();
        assert_eq!(skip["moves"], input["moves"]);
        let back = schedule(path(&[[5, 0, 0], [0, 0, 0]]), &settings(180.), 200., 100).unwrap();
        assert_eq!(back["corner_slowdown"]["min_feed_mm_min"], 100.);
    }

    #[test]
    fn adjacent_turns_share_the_lower_feed() {
        let input = path(&[[5, 0, 0], [5, 1, 0], [10, 1, 0]]);
        let result = schedule(input, &settings(30.), 200., 100).unwrap();
        assert_eq!(result["corner_slowdown"]["corners"], 2);
        let at_edge: Vec<_> = result["moves"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m["xyz"][0].as_f64() == Some(5.))
            .collect();
        assert_eq!(at_edge.len(), 2);
        assert!(at_edge.iter().all(|m| m["feed_mm_min"] == 100.));
    }

    #[test]
    fn separate_strokes_and_special_segments_do_not_form_corners() {
        let mut input = path(&[
            [5, 0, 0],
            [5, 1, 0],
            [10, 1, 0],
            [10, 2, 0],
            [11, 2, 0],
            [11, 4, 0],
        ]);
        input["moves"][2]["feed_mm_min"] = json!(71);
        input["moves"][4]["segment_role"] = json!("lead_out");
        input["moves"][6]["path"] = json!(1);
        let result = schedule(input.clone(), &settings(30.), 200., 100).unwrap();
        assert_eq!(result["corner_slowdown"]["corners"], 0);
        assert_eq!(result["moves"], input["moves"]);
    }
}
