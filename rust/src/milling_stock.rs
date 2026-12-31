//! Keep sampled milling stock in one material frame across verified NC setups.

use crate::{
    ac_nc::forward,
    live_stock::{convert, frame, runs},
    Result,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;

const CELL_LIMIT: usize = 1_500_000;
type Point = [f64; 3];

fn num(v: &Value) -> f64 {
    v.as_f64().unwrap()
}
fn point(v: &Value) -> Point {
    std::array::from_fn(|i| num(&v[i]))
}
fn dimensions(v: &Value) -> [usize; 3] {
    point(v).map(|n| n as usize)
}
fn dot(a: Point, b: Point) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
fn norm(v: Point) -> f64 {
    v[0].hypot(v[1]).hypot(v[2])
}
fn sub(a: Point, b: Point) -> Point {
    std::array::from_fn(|i| a[i] - b[i])
}

fn same_placement(a: &Value, b: &Value) -> bool {
    if a.is_null() || b.is_null() {
        return a.is_null() && b.is_null();
    }
    point(&a["offset_mm"]) == point(&b["offset_mm"])
        && (0..3).all(|i| point(&a["rotation"][i]) == point(&b["rotation"][i]))
}

pub(crate) fn validate_snapshot(part: &Value) -> Result<()> {
    let Some(stock) = part.get("milling_stock") else {
        return Ok(());
    };
    if !matches!(
        part["machine"]["model"].as_str(),
        Some("xyz" | "xyza" | "xyzac")
    ) {
        return Err("voxel stock requires a supported milling machine".into());
    }
    let axes: [Point; 3] = std::array::from_fn(|i| point(&stock["model_axes"][i]));
    let [a, b, c] = axes;
    let cross = [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ];
    if dot(cross, c) < 0.
        || axes.iter().enumerate().any(|(i, a)| {
            axes.iter()
                .enumerate()
                .any(|(j, b)| (dot(*a, *b) - if i == j { 1. } else { 0. }).abs() > 1e-6)
        })
    {
        return Err("voxel stock requires a right-handed orthonormal frame".into());
    }
    let lo = point(&stock["bounds_mm"][0]);
    let hi = point(&stock["bounds_mm"][1]);
    let size = dimensions(&stock["shape"]);
    let cells = size.into_iter().fold(1usize, usize::saturating_mul);
    if cells > CELL_LIMIT || (0..3).any(|i| (hi[i] - lo[i]) / (size[i] as f64) < 1e-9) {
        return Err("invalid voxel stock bounds or grid size".into());
    }
    let packed = stock["occupied"].as_array().unwrap();
    if packed.len() % 2 != 0 {
        return Err("invalid voxel occupancy intervals".into());
    }
    let mut previous = 0;
    for pair in packed.chunks_exact(2) {
        let a = num(&pair[0]) as usize;
        let b = num(&pair[1]) as usize;
        if a < previous || a >= b || b > cells {
            return Err("invalid voxel occupancy intervals".into());
        }
        previous = b;
    }
    let cad = &part["cad"];
    if stock.get("exchange_placement").is_some() && stock.get("cad_sha256").is_none() {
        return Err("voxel stock placement requires a CAD revision".into());
    }
    if let Some(sha) = stock.get("cad_sha256") {
        if sha != &cad["sha256"]
            || !same_placement(&stock["exchange_placement"], &cad["exchange_placement"])
        {
            return Err("voxel stock belongs to a different CAD revision or placement".into());
        }
    }
    Ok(())
}

// Apply a viewport override only to material replay. Planning, rest stock,
// model comparison and posted motion keep the original project settings.
pub(crate) fn preview_part<'a>(part: &'a Value, request: &Value) -> Result<std::borrow::Cow<'a, Value>> {
    let Some(value) = request.get("preview_pitch_mm") else {
        return Ok(std::borrow::Cow::Borrowed(part));
    };
    let pitch = value.as_f64().filter(|p| (0.001..=100.).contains(p))
        .ok_or("invalid milling preview pitch")?;
    if part.get("milling_stock").is_some() {
        return Err("cannot resize imported voxel stock".into());
    }
    let mut display = part.clone();
    display["inspection_stock"]["pitch_mm"] = json!(pitch);
    Ok(std::borrow::Cow::Owned(display))
}

fn initial_snapshot(part: &Value, reference: &Value, divisions: f64) -> Result<Value> {
    if let Some(snapshot) = part.get("milling_stock") {
        return Ok(snapshot.clone());
    }
    let settings = &part["inspection_stock"];
    let cad = &part["cad"];
    let (lo, hi) = if !settings["min_mm"].is_null() && !settings["max_mm"].is_null() {
        (point(&settings["min_mm"]), point(&settings["max_mm"]))
    } else if settings["min_mm"].is_null() && settings["max_mm"].is_null() && !cad.is_null() {
        let mut lo = [f64::INFINITY; 3];
        let mut hi = [f64::NEG_INFINITY; 3];
        let model = json!({"model_origin_mm":[0,0,0], "model_axes":[[1,0,0],[0,1,0],[0,0,1]]});
        let transform = frame(&model, reference);
        for face in cad["faces"].as_array().unwrap() {
            for triangle in face["triangles_mm"].as_array().unwrap() {
                for q in triangle.as_array().unwrap() {
                    for (i, v) in convert(&transform, point(q), false).into_iter().enumerate() {
                        lo[i] = lo[i].min(v);
                        hi[i] = hi[i].max(v);
                    }
                }
            }
        }
        (lo, hi)
    } else {
        return Err(
            "milling voxel replay requires a finite CAD envelope or configured blank".into(),
        );
    };
    if (0..3).any(|i| !lo[i].is_finite() || !hi[i].is_finite() || lo[i] >= hi[i]) {
        return Err(
            "milling voxel replay requires a finite CAD envelope or configured blank".into(),
        );
    }
    let span = sub(hi, lo);
    let pitch = settings["pitch_mm"]
        .as_f64()
        .unwrap_or(span[0].max(span[1]).max(span[2]) / divisions);
    let shape = span.map(|v| (v / pitch).ceil() as usize);
    let count = shape.into_iter().fold(1usize, usize::saturating_mul);
    if count > CELL_LIMIT {
        return Err("milling voxel replay exceeds grid budget; increase the pitch".into());
    }
    if (0..3).any(|i| span[i] / (shape[i] as f64) < 1e-9) {
        return Err("invalid voxel stock bounds or grid size".into());
    }
    let mut result = json!({"kind":"milling_voxel_stock","version":1,"model_axes":reference["model_axes"],
        "model_origin_mm":reference["model_origin_mm"],"bounds_mm":[lo,hi],"shape":shape,"occupied":[0,count]});
    if !cad.is_null() {
        result["cad_sha256"] = cad["sha256"].clone();
        if let Some(placement) = cad.get("exchange_placement") {
            result["exchange_placement"] = placement.clone();
        }
    }
    Ok(result)
}

pub(crate) fn inspection_replay(part: &Value, operations: &Value, trace: &Value) -> Result<Value> {
    // Keep the finer preview grid independent of in-process rest planning.
    if part["milling_stock"].is_null() && part["inspection_stock"]["pitch_mm"].is_null() {
        // Bound the finest grid by the actual blank volume. Avoid always
        // dropping a nearly cubic stock from 128 divisions down to 80.
        let mut ceiling = 256.;
        for divisions in [256., 224., 192., 160., 144., 128., 112., 96., 80., 64., 48.] {
            if divisions > ceiling { continue; }
            match sweep(part, operations, trace, false, false, divisions, true) {
                Err(error) if error.ends_with("budget; increase the pitch") => {
                    if !error.contains("grid budget") { ceiling = divisions * 0.65; }
                    continue;
                }
                result => return result,
            }
        }
    }
    sweep(part, operations, trace, false, false, 32., true)
}

pub(crate) fn replay(part: &Value, operations: &Value, trace: &Value, conservative: bool) -> Result<Value> {
    sweep(part, operations, trace, conservative, false, 32., false)
}

/// The replay of an interpreted program: rapids sweep the stock too, and the samples where a
/// rapid removed material are listed under `rapid_samples`.
pub(crate) fn replay_all(part: &Value, operations: &Value, trace: &Value) -> Result<Value> {
    sweep(part, operations, trace, false, true, 32., false)
}

/// A fixed-axis factory plan has long, level facing passes. Intersect their
/// complete capsules instead of stamping hundreds of overlapping samples.
/// Use the original grid and include every rapid in the material audit.
pub(crate) fn replay_factory(part: &Value, operations: &Value, trace: &Value) -> Result<Value> {
    sweep(part, operations, trace, false, true, 32., true)
}

fn sweep(part: &Value, operations: &Value, trace: &Value, conservative: bool, rapids: bool, divisions: f64, preview: bool) -> Result<Value> {
    let setups: BTreeMap<_, _> = part["setups"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| (s["id"].as_str().unwrap(), s))
        .collect();
    let initial = initial_snapshot(part, setups[operations[0]["setup"].as_str().unwrap()], divisions)?;
    let tools: BTreeMap<_, _> = part["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| (t["id"].as_str().unwrap(), t))
        .collect();
    let frames: BTreeMap<_, _> = operations
        .as_array()
        .unwrap()
        .iter()
        .map(|op| {
            let setup = setups[op["setup"].as_str().unwrap()];
            (
                op["id"].as_str().unwrap(),
                (point(&setup["origin_mm"]), frame(setup, &initial)),
            )
        })
        .collect();
    let lo = point(&initial["bounds_mm"][0]);
    let hi = point(&initial["bounds_mm"][1]);
    let size = dimensions(&initial["shape"]);
    let [nx, ny, nz] = size;
    let stride = nx * ny;
    let pitch: Point = std::array::from_fn(|i| (hi[i] - lo[i]) / size[i] as f64);
    let cell_radius = norm(pitch) / 2. + 1e-8;
    let centers: [Vec<f64>; 3] = std::array::from_fn(|i| {
        (0..size[i])
            .map(|j| lo[i] + (j as f64 + 0.5) * pitch[i])
            .collect()
    });
    let step_size = pitch[0].min(pitch[1]).min(pitch[2]) * 0.5;
    let mut occupied = vec![false; stride * nz];
    for pair in initial["occupied"].as_array().unwrap().chunks_exact(2) {
        occupied[num(&pair[0]) as usize..num(&pair[1]) as usize].fill(true);
    }
    let pivot = point(&part["machine"]["pivot_mm"]);
    let mode = &part["machine"]["model"];
    let mut events = Vec::new();
    let mut rapid_samples = Vec::new();
    let mut visits = 0usize;
    let mut samples = 0usize;
    let moves = trace.as_array().unwrap().len();
    for (i, pair) in trace.as_array().unwrap().windows(2).enumerate() {
        if i % 256 == 0 {
            crate::methods::report_progress("stock", i as f64, moves as f64);
        }
        let move_ = &pair[1];
        // Factory traces include links to/from park without a source NC line.
        // Sweep them too, but never connect the end of one setup to "begin".
        let link = preview && matches!(move_["kind"].as_str(), Some("approach" | "escape" | "park"));
        let rapid = rapids && (move_["kind"] == "rapid" || link);
        if (!(preview && rapid) && move_["nc_line"].as_f64().unwrap_or(0.) == 0.)
            || !(rapid || matches!(move_["kind"].as_str(), Some("entry" | "cut")))
        {
            continue;
        }
        let tool = tools[move_["tool"].as_str().unwrap()];
        let role = tool["role"].as_str().unwrap();
        if !matches!(role, "flat" | "ball" | "bull" | "t_slot" | "v" | "drill") {
            return Err("unsupported milling cutter in voxel replay".into());
        }
        let radius = num(&tool["diameter_mm"]) / 2.;
        let flute = num(&tool[if role == "t_slot" { "head_thickness_mm" } else { "flute_mm" }]);
        let tip_r = tool["tip_radius_mm"].as_f64().unwrap_or(0.);
        let half = tool["v_angle_deg"].as_f64().unwrap_or(90.).to_radians()/2.;
        let tangent = tip_r * half.cos();
        let shift = tip_r * (1./half.sin()-1.);
        let cot = 1./half.tan();
        let slope = if role == "drill" {
            1. / (tool["point_angle_deg"].as_f64().unwrap_or(118.) / 2.)
                .to_radians()
                .tan()
        } else {
            0.
        };
        // A bull-nose end mill is a flat end mill with a torus corner.
        let corner = if matches!(role, "flat" | "bull") {
            tool["corner_radius_mm"].as_f64().unwrap_or(0.)
        } else {
            0.
        };
        let core = radius - corner;
        let (origin, transform) = &frames[move_["op"].as_str().unwrap()];
        let a: [f64; 5] = std::array::from_fn(|k| num(&pair[0]["q"][k]));
        let b: [f64; 5] = std::array::from_fn(|k| num(&move_["q"][k]));
        let delta: [f64; 5] = std::array::from_fn(|k| b[k] - a[k]);
        let arm = norm(sub([a[0], a[1], a[2]], pivot)).max(norm(sub([b[0], b[1], b[2]], pivot)))
            + flute
            + radius;
        let turn = (delta[3].abs() + delta[4].abs()).to_radians();
        // With a fixed axis a level pass sweeps a capsule at each cutter
        // height. A plunge sweeps a single axial interval. Intersect both
        // directly instead of repeatedly stamping disks along the segment.
        let travel = [delta[0], delta[1], delta[2]];
        let straight = preview && turn == 0.
            && (delta[2] == 0. || (delta[0] == 0. && delta[1] == 0.));
        let length2 = dot(travel,travel);
        let count = if straight {
            1
        } else {
            ((norm(travel) + turn * arm) / step_size).ceil().max(1.) as usize
        };
        samples = samples.saturating_add(count.saturating_add(1));
        if samples > 150_000 {
            return Err(
                "milling voxel replay exceeds sweep sampling budget; increase the pitch".into(),
            );
        }
        let mut gone = Vec::new();
        for j in 0..=if straight {0} else {count} {
            let mut q: [f64; 5] =
                std::array::from_fn(|k| a[k] + delta[k] * j as f64 / count as f64);
            if mode == "xyz" {
                q[3] = 0.;
            }
            if mode != "xyzac" {
                q[4] = 0.;
            }
            let (position, axis) = forward(q, pivot);
            let tip = convert(transform, sub(position, *origin), false);
            let axis = convert(transform, axis, true);
            let sweep = if straight {
                let mut last=q;
                last[..3].copy_from_slice(&b[..3]);
                convert(transform,sub(forward(last,pivot).0,position),true)
            } else {[0.;3]};
            let end: Point = std::array::from_fn(|k| tip[k] + axis[k] * flute);
            let limits: [(usize, usize); 3] = std::array::from_fn(|k| {
                let margin = radius * (1. - axis[k] * axis[k]).max(0.).sqrt() + 1e-8;
                (
                    ((tip[k].min(end[k]) + sweep[k].min(0.) - margin - lo[k]) / pitch[k])
                        .floor()
                        .max(0.) as usize,
                    ((tip[k].max(end[k]) + sweep[k].max(0.) + margin - lo[k]) / pitch[k])
                        .ceil()
                        .max(0.)
                        .min(size[k] as f64) as usize,
                )
            });
            visits += limits
                .iter()
                .map(|&(a, b)| b.saturating_sub(a))
                .product::<usize>();
            if visits > 30_000_000 {
                return Err(
                    "milling voxel replay exceeds intersection budget; increase the pitch".into(),
                );
            }
            for z in limits[2].0..limits[2].1 {
                let dz = centers[2][z] - tip[2];
                for y in limits[1].0..limits[1].1 {
                    let dy = centers[1][y] - tip[1];
                    let first = z * stride + y * nx;
                    for x in limits[0].0..limits[0].1 {
                        let index = first + x;
                        if !occupied[index] {
                            continue;
                        }
                        let dx = centers[0][x] - tip[0];
                        let offset = [dx,dy,dz];
                        let height = dot(offset, axis);
                        let along = if straight { delta[2] } else { 0. };
                        if height - along.min(0.) < -1e-9 || height - along.max(0.) > flute + 1e-9 {
                            continue;
                        }
                        let h = if straight { (height - along.min(0.)).min(flute) } else { height };
                        let nearest = if straight && along == 0. && length2 > 0. {
                            let t = (dot(offset,sweep) / length2).clamp(0.,1.);
                            std::array::from_fn(|k|offset[k]-sweep[k]*t)
                        } else {offset};
                        let radial = (dot(nearest,nearest) - height * height).max(0.);
                        let cap = if role == "ball" {
                            (radius - h).max(0.)
                        } else {
                            0.
                        };
                        let cut = if role == "v" {
                            let pad = if conservative {cell_radius} else {0.};
                            let rho = radial.sqrt()+pad;
                            let height = if rho <= tangent {tip_r - (tip_r*tip_r-rho*rho).max(0.).sqrt()}
                                         else {rho*cot - shift};
                            rho <= radius && h+pad <= flute && h-pad >= height
                        } else if role == "bull" {
                            let pad = if conservative { cell_radius } else { 0. };
                            let q = (radial.sqrt() + pad - (radius - corner)).max(0.);
                            h >= pad && h+pad <= flute &&
                                q*q + (corner - (h-pad)).max(0.).powi(2) <= corner*corner + 1e-9
                        } else if conservative {
                            let inner = radius - cell_radius;
                            if inner <= 0. || h + cell_radius > flute {
                                continue;
                            }
                            let in_cylinder = radial <= inner * inner;
                            if corner > 0. {
                                let rho = radial.sqrt();
                                let tube = corner - cell_radius;
                                (tube > 0. && (rho - core).powi(2) + (h - corner).powi(2) <= tube * tube)
                                    || (rho <= core - cell_radius && h - cell_radius >= 0.)
                                    || (in_cylinder && h - cell_radius >= corner)
                            } else if role == "ball" {
                                radial + (h - radius).powi(2) <= inner * inner
                                    || (in_cylinder && h - cell_radius >= radius)
                            } else {
                                in_cylinder && h - cell_radius >= slope * (radial.sqrt() + cell_radius)
                            }
                        } else if corner > 0. {
                            let rho = radial.sqrt();
                            let (e, f) = ((rho - core).max(0.), (corner - h).max(0.));
                            rho <= radius + 1e-9 && e * e + f * f <= corner * corner + 1e-9
                        } else {
                            radial + cap * cap <= radius * radius + 1e-9 && h + 1e-9 >= slope * radial.sqrt()
                        };
                        if cut {
                            occupied[index] = false;
                            gone.push(index);
                        }
                    }
                }
            }
        }
        if !gone.is_empty() {
            gone.sort_unstable();
            if rapid {
                rapid_samples.push(i + 1);
            }
            events.push((i + 1, runs(gone.into_iter())));
        }
    }
    let mut remaining = initial.clone();
    remaining["occupied"] = json!(runs(
        occupied
            .iter()
            .enumerate()
            .filter_map(|(i, v)| v.then_some(i))
    ));
    let mut result = json!({"initial":initial,"events":events,"remaining":remaining});
    if rapids {
        result["rapid_samples"] = json!(rapid_samples);
    }
    Ok(result)
}

fn material_boxes(snapshot: &Value, setup: &Value) -> Vec<(Point, Point)> {
    let size = dimensions(&snapshot["shape"]);
    let [nx, ny, _] = size;
    let lo = point(&snapshot["bounds_mm"][0]);
    let hi = point(&snapshot["bounds_mm"][1]);
    let d: Point = std::array::from_fn(|k| (hi[k] - lo[k]) / size[k] as f64);
    let transform = frame(snapshot, setup);
    let mut boxes = Vec::new();
    for pair in snapshot["occupied"].as_array().unwrap().chunks_exact(2) {
        let mut i = num(&pair[0]) as usize;
        let stop = num(&pair[1]) as usize;
        while i < stop {
            let x = i % nx;
            let y = (i / nx) % ny;
            let z = i / (nx * ny);
            let run = (stop - i).min(nx - x);
            let half = [d[0] * run as f64 / 2., d[1] / 2., d[2] / 2.];
            let coord = [x, y, z];
            let center = convert(
                &transform,
                std::array::from_fn(|k| lo[k] + coord[k] as f64 * d[k] + half[k]),
                false,
            );
            let span: Point = std::array::from_fn(|k| dot(transform.0[k].map(f64::abs), half));
            boxes.push((
                sub(center, span),
                std::array::from_fn(|k| center[k] + span[k]),
            ));
            i += run;
        }
    }
    boxes
}

pub(crate) fn clip_rest(
    snapshot: &Value,
    setup: &Value,
    tool: &Value,
    plan: &Value,
    park_z: f64,
) -> Result<Value> {
    let boxes = material_boxes(snapshot, setup);
    let moves = plan["moves"].as_array().unwrap();
    let radius = num(&tool["diameter_mm"]) / 2.;
    let flute = num(&tool["flute_mm"]);
    let top = boxes
        .iter()
        .map(|(_, high)| high[2])
        .fold(f64::NEG_INFINITY, f64::max);
    if top > 1e-8 {
        return Err("voxel rest machining requires the remaining stock below setup Z zero".into());
    }
    let safe = moves
        .iter()
        .map(|m| num(&m["xyz"][2]))
        .fold(f64::NEG_INFINITY, f64::max);
    if !moves.is_empty() && safe < top + 1e-7 {
        return Err("voxel rest safe plane must clear the remaining stock".into());
    }
    if !moves.is_empty() && park_z < top + 1e-7 {
        return Err("voxel rest park height must clear the remaining stock".into());
    }
    let mut output = Vec::new();
    let mut candidate_passes = 0;
    let mut last_band = None;
    let mut bands = Vec::new();
    let mut visits = 0;
    for pair in moves.windows(2) {
        if pair[1]["kind"] != "cut" {
            continue;
        }
        candidate_passes += 1;
        let [x0, y, z] = point(&pair[0]["xyz"]);
        let [x1, hy, hz] = point(&pair[1]["xyz"]);
        if (hy - y).abs() > 1e-8 || (hz - z).abs() > 1e-8 {
            return Err("voxel rest machining requires horizontal X passes".into());
        }
        if last_band != Some((y, z)) {
            visits += boxes.len();
            if visits > 12_000_000 {
                return Err(
                    "voxel rest intersection budget exceeded; increase the rest spacing".into(),
                );
            }
            let intervals: Vec<_> = boxes
                .iter()
                .filter_map(|(low, high)| {
                    let dy = (low[1] - y).max(y - high[1]).max(0.);
                    if dy >= radius || high[2] <= z + 1e-8 || low[2] >= z + flute - 1e-8 {
                        return None;
                    }
                    let reach = (radius * radius - dy * dy).max(0.).sqrt();
                    Some([low[0] - reach, high[0] + reach])
                })
                .collect();
            bands = crate::methods::merge(f64::NEG_INFINITY, f64::INFINITY, intervals);
            last_band = Some((y, z));
        }
        let lo = x0.min(x1);
        let hi = x0.max(x1);
        for i in 0..bands.len() {
            let [a, b] = bands[if x0 <= x1 { i } else { bands.len() - 1 - i }];
            let a = a.max(lo);
            let b = b.min(hi);
            if b - a <= 1e-8 {
                continue;
            }
            if z + flute < top - 1e-8 {
                return Err(
                    "voxel rest cut is deeper than the tool flute below remaining stock top".into(),
                );
            }
            if output.len() >= 40000 {
                return Err(
                    "voxel rest exceeds cutter location budget; increase the rest spacing".into(),
                );
            }
            let (start, end) = if x0 <= x1 { (a, b) } else { (b, a) };
            let path = output.len() / 4;
            for (kind, xyz) in [
                ("rapid", [start, y, safe]),
                ("entry", [start, y, z]),
                ("cut", [end, y, z]),
                ("retract", [end, y, safe]),
            ] {
                output.push(json!({"kind":kind,"xyz":xyz,"path":path}));
            }
        }
    }
    let mut result = plan.clone();
    result["verification"] = json!("sampled_voxel_rest");
    result["voxel_rest"] =
        json!({"candidate_passes":candidate_passes,"retained_passes":output.len()/4});
    result["moves"] = json!(output);
    Ok(result)
}

/// Volume of a voxel stock snapshot and whether material remains at given points of its
/// material frame (`{"stock", "points"}`), e.g. to check a section through a side slot.
pub fn probe(input: &Value) -> Result<Value> {
    let stock = &input["stock"];
    if stock["kind"] != "milling_voxel_stock" {
        return Err("stock-probe requires a milling voxel stock snapshot".into());
    }
    validate_snapshot(&json!({"milling_stock": stock, "machine": {"model": "xyz"}, "cad": stock.get("cad_sha256").map(|s| json!({"sha256": s, "exchange_placement": stock.get("exchange_placement")})).unwrap_or(Value::Null)}))?;
    let lo = point(&stock["bounds_mm"][0]);
    let hi = point(&stock["bounds_mm"][1]);
    let size = dimensions(&stock["shape"]);
    let pitch: Point = std::array::from_fn(|i| (hi[i] - lo[i]) / size[i] as f64);
    let cell = pitch[0] * pitch[1] * pitch[2];
    let total = size[0] * size[1] * size[2];
    let intervals: Vec<(usize, usize)> = stock["occupied"]
        .as_array()
        .unwrap()
        .chunks_exact(2)
        .map(|p| (num(&p[0]) as usize, num(&p[1]) as usize))
        .collect();
    let cells: usize = intervals.iter().map(|(a, b)| b - a).sum();
    let mut occupied = Vec::new();
    for q in input["points"].as_array().map(Vec::as_slice).unwrap_or_default() {
        let q = point(q);
        let index: Option<[usize; 3]> = (0..3)
            .map(|i| {
                let k = ((q[i] - lo[i]) / pitch[i]).floor();
                (k >= 0. && (k as usize) < size[i]).then_some(k as usize)
            })
            .collect::<Option<Vec<_>>>()
            .map(|v| [v[0], v[1], v[2]]);
        occupied.push(json!(index.is_some_and(|[x, y, z]| {
            let i = (z * size[1] + y) * size[0] + x;
            intervals.iter().any(|&(a, b)| a <= i && i < b)
        })));
    }
    Ok(json!({
        "pitch_mm": pitch,
        "cells": cells,
        "volume_mm3": cells as f64 * cell,
        "removed_mm3": (total - cells) as f64 * cell,
        "occupied": occupied,
    }))
}
