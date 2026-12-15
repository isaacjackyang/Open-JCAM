//! Lathe tools as convex shapes about their reference point, in part coordinates (z, x): an
//! OD turning insert's body lies up and toward +z from its nose, a boring insert's down and
//! toward +z. Each shape is a convex polygon dilated by a radius, which describes an insert with
//! equal corner radii exactly.

use super::geom::{add, dir, mul, P};
use serde_json::{json, Value};

type R<T> = Result<T, String>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Turn,
    Groove,
    Thread,
    Drill,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    Od,
    Id,
}

/// A convex polygon (a point or a segment too) dilated by `radius`. Non-cutting shapes are the
/// holder, shank or blade: any material they meet is a collision.
#[derive(Clone, Debug)]
pub struct Shape {
    pub poly: Vec<P>,
    pub radius: f64,
    pub cutting: bool,
}

#[derive(Clone, Debug)]
pub struct Tool {
    pub id: String,
    pub front: bool,
    pub left: bool,
    pub kind: Kind,
    pub side: Side,
    /// Nose radius, or corner radius of a grooving insert, or tip radius of a thread insert.
    pub radius: f64,
    /// Turning inserts: how far below horizontal the trailing (minor) edge and the leading
    /// (major) edge leave the nose, less the edge clearance. A finished surface steeper than
    /// these cannot be reached; 90 or more means no limit on that side.
    pub minor_deg: f64,
    pub major_deg: f64,
    /// Grooving inserts: the distance between the two corner centres (width - 2 radius).
    pub span: f64,
    pub width: f64,
    /// Grooving and boring: deepest cut before the blade or bar meets the material.
    pub max_depth: f64,
    /// Thread inserts: included flank angle.
    pub thread_angle: f64,
    /// Drills: diameter and point angle.
    pub diameter: f64,
    pub shapes: Vec<Shape>,
    /// The controlled point the NC programs, relative to the reference point.
    pub tip: P,
    pub station: u32,
    pub offset: u32,
    pub label: String,
}

fn num(v: &Value, key: &str, default: Option<f64>) -> R<f64> {
    match v.get(key) {
        Some(x) => x.as_f64().filter(|x| x.is_finite()).ok_or_else(|| format!("{key} must be a number")),
        None => default.ok_or_else(|| format!("missing {key}")),
    }
}

/// Nose angle of an ISO insert shape letter and whether it is a rhombus (else a triangle or round).
fn insert_shape(letter: &str) -> R<(f64, &'static str)> {
    Ok(match letter {
        "C" => (80.0, "rhombus"),
        "D" => (55.0, "rhombus"),
        "E" => (75.0, "rhombus"),
        "M" => (86.0, "rhombus"),
        "V" => (35.0, "rhombus"),
        "S" => (90.0, "rhombus"),
        "T" => (60.0, "triangle"),
        "W" => (80.0, "triangle"),
        "R" => (360.0, "round"),
        _ => return Err(format!("unsupported insert shape {letter}; use C, D, E, M, V, S, T, W or R")),
    })
}

impl Tool {
    pub fn from_json(v: &Value) -> R<Tool> {
        let id = v["id"].as_str().filter(|s| !s.is_empty()).ok_or("tool id missing")?.to_string();
        let kind = match v["type"].as_str().unwrap_or("turn") {
            "turn" => Kind::Turn,
            "groove" => Kind::Groove,
            "thread" => Kind::Thread,
            "drill" => Kind::Drill,
            other => return Err(format!("tool {id}: unknown type {other}")),
        };
        let side = match v["side"].as_str().unwrap_or("od") {
            "od" => Side::Od,
            "id" => Side::Id,
            other => return Err(format!("tool {id}: side must be od or id, not {other}")),
        };
        let station = v["station"].as_u64().unwrap_or(1) as u32;
        let offset = v["offset"].as_u64().unwrap_or(station as u64) as u32;
        let clearance = num(v, "edge_clearance_deg", Some(2.0))?;
        let holder = &v["holder"];
        // Mirror x for boring and internal tools: their bodies lie toward the axis.
        let flip = |p: P| if side == Side::Id { [p[0], -p[1]] } else { p };
        let mut t = Tool {
            id: id.clone(),
            front: v["mount_side"] == "front",
            left: v["handedness"] == "left",
            kind,
            side,
            radius: 0.0,
            minor_deg: 90.0,
            major_deg: 90.0,
            span: 0.0,
            width: 0.0,
            max_depth: f64::INFINITY,
            thread_angle: 0.0,
            diameter: 0.0,
            shapes: Vec::new(),
            tip: [0.0, 0.0],
            station,
            offset,
            label: v["label"].as_str().unwrap_or("").to_string(),
        };
        let rect = |z0: f64, z1: f64, x0: f64, x1: f64| vec![flip([z0, x0]), flip([z1, x0]), flip([z1, x1]), flip([z0, x1])];
        match kind {
            Kind::Turn => {
                let ins = &v["insert"];
                let letter = ins["shape"].as_str().unwrap_or("C");
                let (eps, form) = insert_shape(letter)?;
                let ic = num(ins, "ic_mm", Some(12.7))?;
                let r = num(ins, "nose_radius_mm", Some(0.8))?;
                if !(r > 0.0 && ic > 2.0 * r) {
                    return Err(format!("tool {id}: nose radius must be positive and under half the inscribed circle"));
                }
                t.radius = r;
                if form == "round" {
                    let rr = ic / 2.0;
                    t.radius = rr;
                    t.shapes.push(Shape { poly: vec![[0.0, 0.0]], radius: rr, cutting: true });
                    // A round insert reaches any slope its holder clears; the holder sits above
                    // the insert's centre.
                    t.minor_deg = 90.0;
                    t.major_deg = 90.0;
                    let w = num(holder, "shank_mm", Some(20.0))?;
                    let l = num(holder, "length_mm", Some(60.0))?;
                    if side == Side::Od {
                        t.shapes.push(Shape { poly: rect(0.0, w, rr + 0.5, rr + 0.5 + l), radius: 0.0, cutting: false });
                    } else {
                        let d = num(holder, "bar_d_mm", Some(16.0))?;
                        t.shapes.push(Shape { poly: rect(0.0, l, rr + 0.5, rr + 0.5 + d), radius: 0.0, cutting: false });
                    }
                } else {
                    let kr = num(holder, "approach_deg", Some(95.0))?;
                    if !(kr > eps * 0.5 && kr < 180.0) {
                        return Err(format!("tool {id}: approach angle {kr} does not fit a {eps} degree insert"));
                    }
                    let major = 180.0 - kr;
                    let minor = major - eps;
                    if minor <= 0.0 {
                        return Err(format!("tool {id}: trailing edge points into the cut (approach {kr}, nose {eps})"));
                    }
                    if minor >= 90.0 {
                        return Err(format!("tool {id}: with approach {kr} the {eps} degree insert lies ahead of its nose and cannot turn toward the chuck"));
                    }
                    t.minor_deg = (minor - clearance).max(0.0);
                    t.major_deg = kr - clearance;
                    let side_len = match form {
                        "rhombus" => (ic - 2.0 * r) / (eps.to_radians()).sin(),
                        _ => (ic - 2.0 * r) * 3f64.sqrt(),
                    };
                    let a = mul(dir(minor), side_len);
                    let b = mul(dir(major), side_len);
                    let mut poly = vec![[0.0, 0.0], a];
                    if form == "rhombus" {
                        poly.push(add(a, b));
                    }
                    poly.push(b);
                    let top = poly.iter().map(|p| p[1]).fold(0.0, f64::max) + r;
                    let zmin = poly.iter().map(|p| p[0]).fold(f64::INFINITY, f64::min) - r;
                    t.shapes.push(Shape { poly: poly.iter().map(|&p| flip(p)).collect(), radius: r, cutting: true });
                    // Behind the leading edge at heights y0..y1 above the nose.
                    let behind = |y0: f64, y1: f64| (y0 / major.to_radians().tan()).max(y1 / major.to_radians().tan()).max(zmin) + 0.5;
                    if side == Side::Od {
                        // The shank sits above the insert, behind its leading edge.
                        let w = num(holder, "shank_mm", Some(20.0))?;
                        let l = num(holder, "length_mm", Some(60.0))?;
                        let lead_z = behind(top, top);
                        t.shapes.push(Shape { poly: rect(lead_z, lead_z + w, top + 0.5, top + 0.5 + l), radius: 0.0, cutting: false });
                    } else {
                        // A boring bar of diameter d whose axis lies f from the nose (the catalogue's
                        // f dimension), behind the leading edge; the insert sits in its head.
                        let d = num(holder, "bar_d_mm", Some(16.0))?;
                        let f = num(holder, "f_mm", Some(0.7 * d))?;
                        let l = num(holder, "length_mm", Some(120.0))?;
                        if !(d > 0.0 && f > d / 2.0) {
                            return Err(format!("tool {id}: the bar's f dimension must exceed its radius"));
                        }
                        let (y0, y1) = (f - d / 2.0, f + d / 2.0);
                        let lead_z = behind(y0, y1);
                        t.shapes.push(Shape { poly: rect(lead_z, lead_z + l, y0, y1), radius: 0.0, cutting: false });
                        t.max_depth = y0;
                    }
                }
                t.tip = flip([-t.radius, -t.radius]);
            }
            Kind::Groove => {
                let ins = &v["insert"];
                let w = num(ins, "width_mm", Some(3.0))?;
                let r = num(ins, "corner_radius_mm", Some(0.2))?;
                let depth = num(ins, "max_depth_mm", Some(10.0))?;
                if !(w > 2.0 * r && r >= 0.0 && depth > 0.0) {
                    return Err(format!("tool {id}: insert width must exceed twice the corner radius"));
                }
                t.radius = r;
                t.width = w;
                t.span = w - 2.0 * r;
                t.max_depth = depth;
                // Reference: the left corner centre. The insert cuts on its bottom and sides up
                // to max_depth; the blade above it is a little narrower.
                t.shapes.push(Shape { poly: vec![[0.0, 0.0], flip([t.span, 0.0])], radius: r, cutting: true });
                t.shapes.push(Shape { poly: rect(-r, t.span + r, 0.0, depth - r), radius: 0.0, cutting: true });
                let blade = num(holder, "blade_mm", Some(w - 0.2))?.min(w);
                let inset = (w - blade) / 2.0;
                t.shapes.push(Shape { poly: rect(-r + inset, t.span + r - inset, depth - r, depth - r + 25.0), radius: 0.0, cutting: false });
                t.tip = flip([-r, -r]);
            }
            Kind::Thread => {
                let ins = &v["insert"];
                let angle = num(ins, "angle_deg", Some(60.0))?;
                let r = num(ins, "tip_radius_mm", Some(0.05))?;
                if !(angle > 20.0 && angle < 120.0 && r >= 0.0) {
                    return Err(format!("tool {id}: thread insert angle must be between 20 and 120 degrees"));
                }
                t.radius = r;
                t.thread_angle = angle;
                let s = 6.0;
                let poly = vec![[0.0, 0.0], mul(dir(90.0 - angle / 2.0), s), mul(dir(90.0 + angle / 2.0), s)];
                t.shapes.push(Shape { poly: poly.iter().map(|&p| flip(p)).collect(), radius: r, cutting: true });
                let top = s * (angle / 2.0).to_radians().cos() + r;
                let w = num(holder, "shank_mm", Some(16.0))?;
                t.shapes.push(Shape { poly: rect(-w / 2.0, w / 2.0, top + 0.5, top + 40.0), radius: 0.0, cutting: false });
                t.max_depth = top + 0.5;
                // The NC programs the sharp V the insert would have without its tip radius.
                t.tip = flip([0.0, -r / (angle / 2.0).to_radians().sin()]);
            }
            Kind::Drill => {
                let d = num(v, "diameter_mm", None)?;
                let point = num(v, "point_angle_deg", Some(118.0))?;
                let flute = num(v, "flute_mm", Some(5.0 * d))?;
                if !(d > 0.0 && point > 0.0 && point <= 180.0 && flute > 0.0) {
                    return Err(format!("tool {id}: drill needs a positive diameter, point angle and flute length"));
                }
                t.diameter = d;
                let r = d / 2.0;
                let h = if point >= 180.0 { 0.0 } else { r / (point / 2.0).to_radians().tan() };
                t.max_depth = flute;
                // Reference: the drill point on the spindle axis; the body extends toward +z.
                t.shapes.push(Shape { poly: vec![[0.0, 0.0], [h, r], [h + flute, r], [h + flute, -r], [h, -r]], radius: 0.0, cutting: true });
                t.shapes.push(Shape { poly: vec![[h + flute, r * 1.5], [h + flute + 40.0, r * 1.5], [h + flute + 40.0, -r * 1.5], [h + flute, -r * 1.5]], radius: 0.0, cutting: false });
                t.radius = 0.0;
            }
        }
        // Work in positive radii on both turret sides. A left-hand turning
        // insert mirrors the cutting edges about the nose, not the X axis.
        if t.left && kind == Kind::Turn {
            std::mem::swap(&mut t.minor_deg, &mut t.major_deg);
            t.tip[0] = -t.tip[0];
            for shape in &mut t.shapes {
                // A boring bar still extends out of the open end of the bore.
                if side == Side::Id && !shape.cutting {
                    continue;
                }
                for point in &mut shape.poly {
                    point[0] = -point[0];
                }
                shape.poly.reverse();
            }
        }
        Ok(t)
    }

    pub fn summary(&self) -> Value {
        json!({
            "id": self.id,
            "mount_side": if self.front { "front" } else { "rear" },
            "handedness": if self.left { "left" } else { "right" },
            "type": match self.kind { Kind::Turn => "turn", Kind::Groove => "groove", Kind::Thread => "thread", Kind::Drill => "drill" },
            "side": if self.side == Side::Od { "od" } else { "id" },
            "radius_mm": self.radius,
            "station": self.station,
            "offset": self.offset,
            "tip_mm": self.tip,
            "reach_deg": {"trailing": self.minor_deg, "leading": self.major_deg},
            "shapes": self.shapes.iter().map(|s| json!({"poly": s.poly, "radius_mm": s.radius, "cutting": s.cutting})).collect::<Vec<_>>(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cnmg_in_a_95_degree_holder_trails_by_five_degrees() {
        let t = Tool::from_json(&json!({"id": "T1", "type": "turn", "insert": {"shape": "C", "ic_mm": 12.7, "nose_radius_mm": 0.8}, "holder": {"approach_deg": 95}, "edge_clearance_deg": 0})).unwrap();
        assert!((t.minor_deg - 5.0).abs() < 1e-12 && (t.major_deg - 95.0).abs() < 1e-12);
        // The nose circle is the whole insert's lowest, leftmost corner.
        let ins = &t.shapes[0];
        assert!(ins.poly.iter().all(|p| p[0] >= -1e-12 && p[1] >= -1e-12));
        assert_eq!(t.tip, [-0.8, -0.8]);
    }

    #[test]
    fn boring_bars_are_mirrored_toward_the_axis() {
        let t = Tool::from_json(&json!({"id": "T2", "type": "turn", "side": "id", "insert": {"shape": "D", "ic_mm": 9.525, "nose_radius_mm": 0.4}, "holder": {"approach_deg": 93, "bar_d_mm": 12, "f_mm": 8}})).unwrap();
        assert!(t.shapes.iter().all(|s| s.poly.iter().all(|p| p[1] <= 1e-12)));
        assert_eq!(t.tip, [-0.4, 0.4]);
        assert!(Tool::from_json(&json!({"id": "T3", "type": "turn", "insert": {"shape": "V"}, "holder": {"approach_deg": 30}})).is_err());
    }
}
