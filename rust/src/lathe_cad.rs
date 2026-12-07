//! Turned parts from model files: the revolved profile of an STL mesh (sectioned in the
//! library) or of a STEP or IGES solid (its exact meridian from Open CASCADE), and a lathe job
//! built around it. `open-jcam lathe-profile` and `open-jcam import-lathe`, and the MCP tool
//! `import_lathe`.

use crate::surface_import::Format;
use axiscam::lathe::extract::{self, Front, Options};
use serde_json::{json, Value};
use std::path::Path;

type Result<T> = std::result::Result<T, String>;

/// Removes a temporary folder however the request ends.
struct Scratch(std::path::PathBuf);
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn scratch() -> Result<Scratch> {
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let folder = Scratch(std::env::temp_dir().join(format!("open-jcam-lathe-{}-{stamp}", std::process::id())));
    std::fs::create_dir_all(&folder.0).map_err(|e| e.to_string())?;
    Ok(folder)
}

fn format_name(f: Format) -> &'static str {
    match f {
        Format::Stl => "stl",
        Format::Step => "step",
        Format::Iges => "iges",
    }
}

/// The profile document of the model file at `path`.
pub fn profile_path(path: &Path, name: &str, format: Format, unit: Option<&str>, o: &Options) -> Result<Value> {
    if !(o.tolerance.is_finite() && (1e-4..=1.0).contains(&o.tolerance)) {
        return Err("the fitting tolerance must be between 0.0001 and 1 mm".into());
    }
    match format {
        Format::Stl => {
            let unit = unit.ok_or("STL carries no unit; give the STL unit mm or inch")?;
            let read = axiscam::bigmesh::read(path, unit)?;
            let vertices: Vec<extract::V> = read.mesh.vertices.iter().map(|v| v.map(f64::from)).collect();
            let source = json!({"name": name, "format": "stl", "unit": unit, "sha256": read.sha256, "triangles": read.mesh.triangles.len()});
            extract::from_mesh(&vertices, &read.mesh.triangles, o, source)
        }
        Format::Step | Format::Iges => {
            if unit.is_some() {
                return Err("the STL unit applies to STL files only; STEP and IGES are read in mm".into());
            }
            let data = std::fs::read(path).map_err(|e| format!("cannot read the model: {e}"))?;
            let source = json!({"name": name, "format": format_name(format), "unit": "mm", "sha256": axiscam::stl::sha256_hex(&data)});
            cad_profile(path, format == Format::Iges, o, source)
        }
    }
}

/// The profile document of model bytes.
pub fn profile_bytes(data: &[u8], name: &str, format: Format, unit: Option<&str>, o: &Options) -> Result<Value> {
    if format == Format::Stl {
        return extract::from_stl(data, name, unit.ok_or("STL carries no unit; give the STL unit mm or inch")?, o);
    }
    let folder = scratch()?;
    let file = folder.0.join(match format {
        Format::Stl => "model.stl",
        Format::Step => "model.step",
        Format::Iges => "model.igs",
    });
    std::fs::write(&file, data).map_err(|e| e.to_string())?;
    profile_path(&file, name, format, unit, o)
}

#[cfg(feature = "occt")]
fn cad_profile(path: &Path, iges: bool, o: &Options, source: Value) -> Result<Value> {
    shape_profile(&crate::brep::Shape::read(path, iges)?, o, source)
}

/// The profile document of a solid.
#[cfg(feature = "occt")]
fn shape_profile(shape: &crate::brep::Shape, o: &Options, source: Value) -> Result<Value> {
    let (axis, elements, warnings) = meridian(shape, o.axis)?;
    let mut out = extract::outline(&elements, o.front, NODE_TOL)?;
    out.warnings.splice(0..0, warnings);
    Ok(extract::report(&out, &axis, source, NODE_TOL, 6))
}

#[cfg(not(feature = "occt"))]
fn cad_profile(_: &Path, _: bool, _: &Options, _: Value) -> Result<Value> {
    Err(crate::step::NO_OCCT.into())
}

/// End points of section edges closer than this are one point.
#[cfg(feature = "occt")]
const NODE_TOL: f64 = 1e-4;

/// The spindle axis of a solid (the axis most of its turned faces share, by area, or the one
/// along x, y or z when `want` names it), the solid's section by the half-plane through that
/// axis as exact lines and arcs in (position along the axis, distance from it), and warnings
/// for faces that are not surfaces of revolution about it.
#[cfg(feature = "occt")]
pub fn meridian(shape: &crate::brep::Shape, want: Option<usize>) -> Result<(extract::Axis, Vec<axiscam::lathe::geom::Seg>, Vec<String>)> {
    use axiscam::lathe::geom::Seg;
    use extract::{v_add, v_cross, v_dot, v_len, v_mul, v_sub, v_unit, Axis, V};
    let faces = shape.faces()?;
    if faces.is_empty() {
        return Err("the model has no faces".into());
    }
    let bounds = shape.bounds().ok_or("the model has no extent")?;
    let corners: Vec<V> = (0..8).map(|k| [bounds[if k & 1 == 0 { 0 } else { 3 }], bounds[if k & 2 == 0 { 1 } else { 4 }], bounds[if k & 4 == 0 { 2 } else { 5 }]]).collect();
    let size = v_len(v_sub(corners[7], corners[0])).max(1e-9);
    enum Kind {
        Line(V, V),
        Point(V),
        Plane(V),
        Other,
    }
    let canonical = |d: V| {
        let d = v_unit(d);
        let k = (0..3).max_by(|&a, &b| d[a].abs().total_cmp(&d[b].abs())).unwrap();
        if d[k] < 0.0 { v_mul(d, -1.0) } else { d }
    };
    let mut kinds = Vec::new();
    for f in &faces {
        let t = f.surface_type();
        let kind = match t.as_str() {
            "Part::GeomCylinder" | "Part::GeomCone" | "Part::GeomToroid" => {
                let (c, d, _, _) = f.surface_frame()?;
                Kind::Line(c, canonical(d))
            }
            "Part::GeomSurfaceOfRevolution" => {
                let o = f.revolution()?;
                Kind::Line([o[0], o[1], o[2]], canonical([o[3], o[4], o[5]]))
            }
            "Part::GeomSphere" => Kind::Point(f.surface_frame()?.0),
            "Part::GeomPlane" => Kind::Plane(canonical(f.surface_frame()?.1)),
            _ => Kind::Other,
        };
        kinds.push((kind, f.area().unwrap_or(0.0), t));
    }
    let same = |a: &Axis, p: V, d: V| v_len(v_cross(a.dir, d)) < 1e-6 && v_len(a.radial(p)) < 1e-4 * size.max(1.0);
    let mut groups: Vec<(Axis, f64)> = Vec::new();
    for (kind, area, _) in &kinds {
        if let Kind::Line(p, d) = kind {
            if let Some(g) = groups.iter_mut().find(|g| same(&g.0, *p, *d)) {
                g.1 += area;
            } else {
                groups.push((Axis { point: *p, dir: *d }, *area));
            }
        }
    }
    let along = |d: V, k: usize| d[k].abs() > 1.0 - 1e-9;
    let axis = match want {
        Some(k) => match groups.iter().filter(|g| along(g.0.dir, k)).max_by(|a, b| a.1.total_cmp(&b.1)) {
            Some(g) => g.0,
            None => {
                let mut point = [(bounds[0] + bounds[3]) / 2.0, (bounds[1] + bounds[4]) / 2.0, (bounds[2] + bounds[5]) / 2.0];
                point[k] = 0.0;
                let mut dir = [0.0; 3];
                dir[k] = 1.0;
                Axis { point, dir }
            }
        },
        None => groups.iter().max_by(|a, b| a.1.total_cmp(&b.1)).map(|g| g.0).ok_or("the model has no cylindrical, conical, toroidal or revolved faces; give the axis (x, y or z)")?,
    };
    // A point on the axis nearest the origin, for a stable report.
    let axis = Axis { point: v_sub(axis.point, v_mul(axis.dir, v_dot(axis.point, axis.dir))), dir: axis.dir };
    let mut odd = Vec::new();
    for (k, (kind, _, t)) in kinds.iter().enumerate() {
        let turned = match kind {
            Kind::Line(p, d) => same(&axis, *p, *d),
            Kind::Point(c) => v_len(axis.radial(*c)) < 1e-4 * size.max(1.0),
            Kind::Plane(n) => v_len(v_cross(axis.dir, *n)) < 1e-6,
            Kind::Other => false,
        };
        if !turned {
            odd.push(format!("{} ({})", k + 1, t.trim_start_matches("Part::Geom")));
        }
    }
    let mut warnings = Vec::new();
    if !odd.is_empty() {
        warnings.push(format!(
            "faces {} are not surfaces of revolution about the axis (flats, cross holes, keyways or free-form faces); the profile is the section through the axis and those features need milling",
            odd.join(", ")
        ));
    }
    let (mut lo, mut hi, mut rmax) = (f64::INFINITY, f64::NEG_INFINITY, 0.0f64);
    for c in &corners {
        lo = lo.min(axis.s(*c));
        hi = hi.max(axis.s(*c));
        rmax = rmax.max(v_len(axis.radial(*c)));
    }
    let m = 0.05 * size + 1.0;
    let radial = axis.any_radial();
    let normal = v_cross(axis.dir, radial);
    let origin = v_add(axis.point, v_mul(axis.dir, lo - m));
    let plane = crate::brep::Shape::plane(hi - lo + 2.0 * m, rmax + m, origin, normal, axis.dir)?;
    let section = shape.section(&plane)?;
    let st = |p: V| {
        let q = v_sub(p, axis.point);
        [v_dot(q, axis.dir), v_dot(q, radial).max(0.0)]
    };
    let mut elements = Vec::new();
    for edge in section.edges()? {
        if edge.is_degenerated() {
            continue;
        }
        let ends = edge.edge_points(3)?;
        if ends.len() < 3 {
            continue;
        }
        let (a, mid, b) = (st(ends[0]), st(ends[1]), st(ends[2]));
        match edge.curve_type().as_str() {
            "Part::GeomLine" => elements.push(Seg::Line { a, b }),
            "Part::GeomCircle" => elements.push(extract::arc3(a, mid, b).unwrap_or(Seg::Line { a, b })),
            _ => {
                // Another curve (a section of a free-form surface of revolution): fine chords.
                let n = ((edge.length()? / 0.02).ceil() as usize).clamp(8, 5000);
                let pts: Vec<_> = edge.edge_points(n + 1)?.into_iter().map(st).collect();
                elements.extend(pts.windows(2).map(|w| Seg::Line { a: w[0], b: w[1] }));
            }
        }
    }
    if elements.is_empty() {
        return Err("the section through the axis is empty; is the model a solid around the axis?".into());
    }
    Ok((axis, elements, warnings))
}

fn options(axis: &str, front: &str, tolerance: f64) -> Result<Options> {
    Ok(Options { axis: Options::axis_name(axis)?, front: Front::parse(front)?, tolerance })
}

/// `open-jcam lathe-profile <model> [--stl-unit mm|inch] [--axis auto|x|y|z] [--front auto|+|-]
/// [--tolerance-mm t]` and `open-jcam import-lathe <model> [the same] [--template <lathe job>]
/// [--out <file>]`.
pub fn command(command: &str, args: &[String]) -> Result<Value> {
    let usage = format!("usage: open-jcam {command} <model> [--stl-unit mm|inch] [--axis auto|x|y|z] [--front auto|+|-] [--tolerance-mm t]{}", if command == "import-lathe" { " [--template <file>] [--out <file>]" } else { "" });
    let source = args.first().ok_or_else(|| format!("{command} requires an STL, STEP or IGES file; {usage}"))?;
    let (mut unit, mut axis, mut front, mut tolerance, mut template, mut output) = (None, "auto".to_string(), "auto".to_string(), 0.002, None, None);
    let mut rest = args[1..].iter();
    while let Some(arg) = rest.next() {
        let value = rest.next().ok_or_else(|| format!("missing value for {arg}"))?;
        match arg.as_str() {
            "--stl-unit" => unit = Some(value.as_str()),
            "--axis" => axis = value.clone(),
            "--front" => front = value.clone(),
            "--tolerance-mm" => tolerance = value.parse::<f64>().map_err(|_| "invalid fitting tolerance")?,
            "--template" if command == "import-lathe" => {
                let text = std::fs::read_to_string(value).map_err(|e| format!("cannot read the template: {e}"))?;
                template = Some(serde_json::from_str::<Value>(&text).map_err(|e| format!("invalid template JSON: {e}"))?);
            }
            "--out" if command == "import-lathe" => output = Some(value.clone()),
            _ => return Err(format!("unknown {command} option {arg}; {usage}")),
        }
    }
    let path = Path::new(source);
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or(source);
    let format = Format::of_name(name)?;
    let profile = profile_path(path, name, format, unit, &options(&axis, &front, tolerance)?)?;
    if command == "lathe-profile" {
        return Ok(profile);
    }
    let built = extract::build(profile, &extract::stem(name), template.as_ref())?;
    let Some(output) = output else {
        return Ok(built);
    };
    let profile = &built["profile"];
    let target = Path::new(&output);
    if target.exists() && std::fs::canonicalize(target).ok() == std::fs::canonicalize(path).ok() {
        return Err("choose an output file other than the model".into());
    }
    std::fs::write(target, serde_json::to_string_pretty(&built["project"]).map_err(|e| e.to_string())? + "\n").map_err(|e| e.to_string())?;
    Ok(json!({"output": output, "source": name, "length_mm": profile["length_mm"], "max_diameter_mm": profile["max_diameter_mm"], "bore": profile["bore"], "warnings": built["warnings"]}))
}

/// The MCP tool `import_lathe`: a model as base64 or a stored asset to its profile and a lathe
/// job.
pub fn mcp(args: &Value) -> Result<Value> {
    let format = Format::parse(args["format"].as_str().ok_or("format must be stl, step or iges")?)?;
    let inline = args.get("data_base64").filter(|v| !v.is_null());
    let asset = args.get("asset_sha256").filter(|v| !v.is_null());
    let data = match (inline, asset) {
        (Some(value), None) => {
            let text = value.as_str().ok_or("invalid model base64")?;
            if text.len() > 4 * (32usize << 20).div_ceil(3) {
                return Err("the model must contain 1 byte to 32 MiB".into());
            }
            axiscam::stl::base64_decode(text).map_err(|_| "invalid model base64")?
        }
        (None, Some(value)) => axiscam::asset_store::read_asset(value.as_str().ok_or("invalid model asset sha256")?)?,
        _ => return Err("provide exactly one of data_base64 or asset_sha256".into()),
    };
    let text = |key: &str, default: &'static str| -> Result<String> {
        match args.get(key).filter(|v| !v.is_null()) {
            Some(v) => v.as_str().map(str::to_string).ok_or_else(|| format!("{key} must be a string")),
            None => Ok(default.to_string()),
        }
    };
    let unit = match args.get("unit").filter(|v| !v.is_null()) {
        Some(v) => Some(v.as_str().ok_or("STL unit must be mm or inch")?),
        None => None,
    };
    let tolerance = args.get("tolerance_mm").filter(|v| !v.is_null()).map(|v| v.as_f64().ok_or("invalid fitting tolerance")).transpose()?.unwrap_or(0.002);
    let name = text("name", match format {
        Format::Stl => "model.stl",
        Format::Step => "model.step",
        Format::Iges => "model.igs",
    })?;
    let profile = profile_bytes(&data, &name, format, unit, &options(&text("axis", "auto")?, &text("front", "auto")?, tolerance)?)?;
    extract::build(profile, &extract::stem(&name), args.get("template").filter(|v| !v.is_null()))
}

#[cfg(all(test, feature = "occt"))]
mod tests {
    use super::*;
    use crate::brep::Shape;
    use axiscam::lathe::geom::{from_bulge, Seg};

    /// The example shaft revolved about z: profile [z, diameter, bulge] in the XZ plane.
    fn shaft() -> Shape {
        let job: Value = serde_json::from_str(extract::TEMPLATE).unwrap();
        let pts: Vec<(f64, f64, f64)> = job["profile"]["od"].as_array().unwrap().iter().map(|p| (p[0].as_f64().unwrap(), p[1].as_f64().unwrap() / 2.0, p.get(2).and_then(Value::as_f64).unwrap_or(0.0))).collect();
        let xyz = |z: f64, r: f64| [r, 0.0, z];
        let mut edges = vec![Shape::line(xyz(0.0, 0.0), xyz(pts[0].0, pts[0].1)).unwrap()];
        for w in pts.windows(2) {
            let s = from_bulge([w[0].0, w[0].1], [w[1].0, w[1].1], w[1].2);
            edges.push(match s {
                Seg::Line { a, b } => Shape::line(xyz(a[0], a[1]), xyz(b[0], b[1])).unwrap(),
                Seg::Arc { a, b, .. } => {
                    let m = s.at(0.5);
                    Shape::arc3(xyz(a[0], a[1]), xyz(m[0], m[1]), xyz(b[0], b[1])).unwrap()
                }
            });
        }
        let last = pts[pts.len() - 1];
        edges.push(Shape::line(xyz(last.0, last.1), xyz(last.0, 0.0)).unwrap());
        edges.push(Shape::line(xyz(last.0, 0.0), xyz(0.0, 0.0)).unwrap());
        let refs: Vec<&Shape> = edges.iter().collect();
        let face = Shape::face(&Shape::wire(&refs).unwrap()).unwrap();
        face.revolve([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], 360.0).unwrap()
    }

    #[test]
    fn a_solid_shaft_gives_back_its_drawn_profile() {
        // Turned end for end and moved off the origin: the front is still found. (Reading the
        // STEP file is covered by the lathe_import tests; writing one in a test process can crash
        // Open CASCADE's exchange session at exit.)
        let part = shaft().rotated([0.0, 0.0, 0.0], [1.0, 0.0, 0.0], 180.0).unwrap().translated([5.0, -3.0, 20.0]).unwrap();
        let o = Options { axis: None, front: Front::Auto, tolerance: 0.002 };
        let p = shape_profile(&part, &o, json!({"name": "shaft", "format": "step"})).unwrap();
        let job: Value = serde_json::from_str(extract::TEMPLATE).unwrap();
        assert_eq!(p["bore"], "none");
        assert_eq!(p["length_mm"], json!(50.0));
        assert_eq!(p["max_diameter_mm"], json!(46.0));
        assert!(p["warnings"].as_array().unwrap().is_empty(), "{}", p["warnings"]);
        let (got, want) = (p["profile"]["od"].as_array().unwrap(), job["profile"]["od"].as_array().unwrap());
        assert_eq!(got.len(), want.len(), "{got:?}");
        for (g, w) in got.iter().zip(want) {
            for k in 0..w.as_array().unwrap().len() {
                assert!((g[k].as_f64().unwrap() - w[k].as_f64().unwrap()).abs() < 1e-6, "{g} vs {w}");
            }
        }
        // The front faces -z after the turn, at z 20 - 0.
        assert_eq!(p["axis"]["front"], json!([0.0, 0.0, -1.0]));
        assert_eq!(p["axis"]["point_mm"], json!([5.0, -3.0, 20.0]));
    }

    #[test]
    #[ignore = "writes examples/lathe-shaft.step"]
    fn write_the_example_step() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../examples/lathe-shaft.step");
        shaft().write_step(&root).unwrap();
    }
}
