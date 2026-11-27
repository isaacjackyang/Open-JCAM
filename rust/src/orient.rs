use crate::{surface, table, validate, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

type Point = [f64; 3];
pub fn schema() -> Value {
    let mut spec: Value =
        serde_json::from_str(include_str!("../../axiscam/orientation.schema.json")).unwrap();
    spec["properties"]["surface"] = serde_json::from_str(surface::SCHEMA).unwrap();
    let motion: Value = serde_json::from_str(table::SCHEMA).unwrap();
    for key in ["limits", "pivot_mm", "stock"] {
        spec["properties"][key] = motion["properties"][key].clone();
    }
    spec
}
fn unit(p: Point) -> Point {
    let length = p[0].hypot(p[1]).hypot(p[2]);
    p.map(|x| x / length)
}
fn cross(a: Point, b: Point) -> Point {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}
fn angle(a: Point, b: Point) -> f64 {
    let delta = (a[0] - b[0]).hypot(a[1] - b[1]).hypot(a[2] - b[2]);
    let sum = (a[0] + b[0]).hypot(a[1] + b[1]).hypot(a[2] + b[2]);
    2. * delta.atan2(sum)
}
struct Face {
    a: Point,
    u: Point,
    v: Point,
    det: f64,
    n: Point,
}
impl Face {
    fn new([a, b, c]: [Point; 3]) -> Option<Self> {
        let u = std::array::from_fn(|k| b[k] - a[k]);
        let v = std::array::from_fn(|k| c[k] - a[k]);
        let n = cross(u, v);
        let det = n[2];
        (det != 0.).then(|| Self {
            a,
            u,
            v,
            det,
            n: unit(n.map(|x| x * det.signum())),
        })
    }
    fn height(&self, x: f64, y: f64) -> Option<f64> {
        let dx = x - self.a[0];
        let dy = y - self.a[1];
        let s = (dx * self.v[1] - dy * self.v[0]) / self.det;
        let t = (self.u[0] * dy - self.u[1] * dx) / self.det;
        (s.min(t).min(1. - s - t) >= -1e-10).then(|| self.a[2] + s * self.u[2] + t * self.v[2])
    }
}
struct Orientation {
    along: Point,
    lead: f64,
    side: f64,
    limit: f64,
}
impl Orientation {
    fn direction(&self, x: f64, y: f64, faces: &[Face]) -> Result<Point> {
        let mut top = f64::NEG_INFINITY;
        let mut normal = None;
        for f in faces {
            if let Some(z) = f.height(x, y) {
                if z > top + 1e-9 {
                    top = z;
                    normal = Some(f.n);
                }
            }
        }
        let n = normal.ok_or("no upper mesh face at raster position")?;
        let sideward = unit(cross(n, self.along));
        let tangent = cross(sideward, n);
        let axis = unit(std::array::from_fn(|k| {
            n[k] + self.lead * tangent[k] + self.side * sideward[k]
        }));
        let xy = axis[0].hypot(axis[1]);
        if xy.atan2(axis[2]) > self.limit {
            if xy == 0. {
                return Err("tilt direction is undefined".into());
            }
            return Ok([
                axis[0] / xy * self.limit.sin(),
                axis[1] / xy * self.limit.sin(),
                self.limit.cos(),
            ]);
        }
        Ok(axis)
    }
}
#[derive(Serialize)]
struct Pose {
    kind: &'static str,
    tip_mm: Point,
    axis: Point,
}
#[derive(Deserialize)]
struct Fixture {
    id: String,
    min_mm: Point,
    max_mm: Point,
}
fn check_fixture_enclosures(job: &Value, poses: &[Pose], radius: f64, margin: f64) -> Result<()> {
    let Some(fixtures) = job["fixtures"].as_array().filter(|fs| !fs.is_empty()) else {
        return Ok(());
    };
    let fixtures: Vec<Fixture> =
        serde_json::from_value(Value::Array(fixtures.clone())).map_err(|e| e.to_string())?;
    let tool = &job["tool_assembly"];
    let stick = tool["stickout_mm"].as_f64().unwrap();
    let parts = [
        ("ball", radius, radius, radius),
        ("shank", radius, stick, radius),
        (
            "holder",
            stick,
            stick + tool["holder_length_mm"].as_f64().unwrap(),
            tool["holder_diameter_mm"].as_f64().unwrap() / 2.,
        ),
    ];
    for (i, b) in poses.iter().enumerate() {
        let a = &poses[i.saturating_sub(1)];
        let theta = angle(a.axis, b.axis);
        for (name, low, high, r) in parts {
            // Bound the slerped axis line around the chords of its endpoints.
            let pad = r + high * theta.powi(2) / 8. + 1e-9 + margin;
            let bounds: [(f64, f64); 3] = std::array::from_fn(|k| {
                let mut lo = f64::INFINITY;
                let mut hi = f64::NEG_INFINITY;
                for p in [a, b] {
                    for h in [low, high] {
                        let x = p.tip_mm[k] + h * p.axis[k];
                        lo = lo.min(x);
                        hi = hi.max(x);
                    }
                }
                (lo - pad, hi + pad)
            });
            for f in &fixtures {
                if (0..3).all(|k| bounds[k].0 <= f.max_mm[k] && bounds[k].1 >= f.min_mm[k]) {
                    return Err(format!(
                        "pose {i}: possible {name} overlap with fixture {}",
                        f.id
                    ));
                }
            }
        }
    }
    Ok(())
}
pub fn plan(project: &Value) -> Result<Value> {
    plan_with_margin(project, 0.)
}
pub(crate) fn plan_with_margin(project: &Value, margin: f64) -> Result<Value> {
    validate(&schema(), project, "$")?;
    let job = &project["surface"];
    let finish = surface::plan(job)?;
    let diameter = job["ball_diameter_mm"].as_f64().unwrap();
    let radius = diameter / 2.;
    if project.get("stock").is_some()
        && project["stock"]["ball_diameter_mm"].as_f64() != Some(diameter)
    {
        return Err("stock simulation and surface cutter diameters must match".into());
    }
    let triangles: Vec<[Point; 3]> =
        serde_json::from_value(job["triangles_mm"].clone()).map_err(|e| e.to_string())?;
    let faces: Vec<_> = triangles.into_iter().filter_map(Face::new).collect();
    let moves = finish.moves;
    if moves.len() > 1024 || moves.len() * faces.len() > 2_000_000 {
        return Err("surface orientation workload exceeds limit".into());
    }
    let orientation = Orientation {
        along: if job["scan_axis"] == "Y" {
            [0., 1., 0.]
        } else {
            [1., 0., 0.]
        },
        lead: project["lead_deg"]
            .as_f64()
            .unwrap_or(0.)
            .to_radians()
            .tan(),
        side: project["side_deg"]
            .as_f64()
            .unwrap_or(0.)
            .to_radians()
            .tan(),
        limit: project["max_tilt_deg"].as_f64().unwrap_or(60.).to_radians(),
    };
    let mut poses = Vec::new();
    let mut source_kinds = Vec::new();
    let mut previous = None;
    let mut max_error = 0_f64;
    let mut axes = moves
        .iter()
        .map(|m| orientation.direction(m.xyz[0], m.xyz[1], &faces))
        .collect::<Result<Vec<_>>>()?;
    if project.get("axis_search").is_some() {
        if job.get("tool_assembly").is_none() {
            return Err("axis search requires a tool assembly".into());
        }
        let centers: Vec<_> = moves
            .iter()
            .map(|m| [m.xyz[0], m.xyz[1], m.xyz[2] + radius])
            .collect();
        axes = serde_json::from_value(crate::methods::workflow(
            "search_tool_axes",
            &[project.clone(), json!(centers), json!(axes), json!(margin)],
        )?)
        .map_err(|e| e.to_string())?;
    }
    for (m, axis) in moves.iter().zip(axes) {
        let [x, y, z] = m.xyz;
        let center = [x, y, z + radius];
        let (start, d0) = previous.unwrap_or((center, axis));
        let theta = angle(axis, d0);
        let count = (theta * (radius / (8. * 0.0005)).sqrt()).ceil().max(1.) as usize;
        if poses.len() + count > 1024 {
            return Err("surface orientation exceeds 1024 poses".into());
        }
        max_error = max_error.max(radius * (theta / count as f64).powi(2) / 8.);
        let cutting = matches!(m.kind, "entry" | "cut")
            || (m.kind == "retract" && project["retract_mode"] == "feed");
        for j in 1..=count {
            let t = j as f64 / count as f64;
            let d = if j == count {
                axis
            } else {
                unit(std::array::from_fn(|k| {
                    ((1. - t) * theta).sin() * d0[k] + (t * theta).sin() * axis[k]
                }))
            };
            source_kinds.push(m.kind);
            poses.push(Pose {
                kind: if cutting { "cut" } else { "position" },
                tip_mm: std::array::from_fn(|k| {
                    start[k] + (center[k] - start[k]) * t - radius * d[k]
                }),
                axis: d,
            });
        }
        previous = Some((center, axis));
    }
    check_fixture_enclosures(job, &poses, radius, margin)?;
    let mut motion = json!({"machine":"sim_ac","operation":"sim5","pivot_mm":project["pivot_mm"],"limits":project["limits"],"poses":poses});
    if let Some(stock) = project.get("stock") {
        motion["stock"] = stock.clone();
    }
    let mut solution = table::solve(&motion)?;
    let samples = solution["samples"].take();
    let mut jump = 0_f64;
    for pair in samples.as_array().unwrap().windows(2) {
        for k in [3, 4] {
            jump = jump.max(
                (pair[1]["xyzac"][k].as_f64().unwrap() - pair[0]["xyzac"][k].as_f64().unwrap())
                    .abs(),
            );
        }
    }
    if jump > project["max_rotary_step_deg"].as_f64().unwrap_or(45.) + 1e-8 {
        return Err("sampled rotary step exceeds limit".into());
    }
    Ok(
        json!({"motion":motion,"samples":samples,"source_moves":moves.len(),"source_kinds":source_kinds,"center_error_bound_mm":max_error,
        "max_rotary_step_deg":jump,"verification":"virtual_mesh_ball_ac"}),
    )
}
