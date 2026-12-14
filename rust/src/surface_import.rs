//! STL, STEP or IGES to a standalone ball finishing surface project (`ball_parallel`), the
//! native replacement for the archived `legacy/scripts/import_surface.py`, which needed FreeCAD
//! for STEP. STL is read by the native reader, STEP and IGES by the linked Open CASCADE, and the
//! project takes its settings from `examples/crown.surface.json` or a given template.

use serde_json::{json, Value};

type Result<T> = std::result::Result<T, String>;

/// The kind of model file, from its name.
#[derive(Clone, Copy, PartialEq)]
pub enum Format {
    Stl,
    Step,
    Iges,
}

impl Format {
    pub fn of_name(name: &str) -> Result<Self> {
        let lower = name.to_ascii_lowercase();
        Ok(if lower.ends_with(".stl") {
            Format::Stl
        } else if lower.ends_with(".step") || lower.ends_with(".stp") {
            Format::Step
        } else if lower.ends_with(".igs") || lower.ends_with(".iges") {
            Format::Iges
        } else {
            return Err("expected an STL, STEP or IGES file (.stl, .step, .stp, .igs or .iges)".into());
        })
    }
    pub fn parse(text: &str) -> Result<Self> {
        match text {
            "stl" => Ok(Format::Stl),
            "step" => Ok(Format::Step),
            "iges" => Ok(Format::Iges),
            _ => Err("format must be stl, step or iges".into()),
        }
    }
    fn default_name(self) -> &'static str {
        match self {
            Format::Stl => "model.stl",
            Format::Step => "model.step",
            Format::Iges => "model.igs",
        }
    }
}

/// What a conversion takes besides the file: the STL length unit (STL only, and required there
/// because STL carries none), the STEP or IGES chord tolerance, and an optional template.
pub struct Options<'a> {
    pub unit: Option<&'a str>,
    pub deflection_mm: f64,
    pub template: Option<&'a Value>,
}

/// The surface project for a model file's bytes; `name` is only shown in messages and picks
/// the Open CASCADE reader for STEP or IGES.
pub fn convert(data: &[u8], name: Option<&str>, format: Format, options: &Options) -> Result<Value> {
    let name = name.unwrap_or(format.default_name());
    let triangles = match format {
        Format::Stl => {
            let unit = options.unit.ok_or("STL carries no unit; give the STL unit mm or inch")?;
            axiscam::stl::read_stl(data, unit)?
        }
        Format::Step | Format::Iges => {
            if options.unit.is_some() {
                return Err("the STL unit applies to STL files only; STEP and IGES are read in mm".into());
            }
            cad_triangles(data, name, options.deflection_mm)?
        }
    };
    axiscam::surface::project(triangles, options.template)
}

/// The tessellation of a STEP or IGES model at the chord tolerance, in mm.
#[cfg(feature = "occt")]
fn cad_triangles(data: &[u8], name: &str, deflection: f64) -> Result<Vec<axiscam::stl::Triangle>> {
    let cad = crate::occt::import(data, name, deflection, 0, false)?;
    let count = cad["mesh"]["triangles"].as_u64().unwrap_or(0) as usize;
    if count > axiscam::surface::MAX_FACETS {
        return Err(format!(
            "the model tessellates into {count} facets at a {deflection} mm chord tolerance; a surface project holds {}, so use a coarser chord tolerance",
            axiscam::surface::MAX_FACETS
        ));
    }
    // Within the surface limit every face keeps its exact triangles inline (the reader drops
    // them only past 20000 facets in one face or 60000 in all).
    if cad["mesh"]["exact_faces"] != json!(true) {
        return Err("the model's tessellation is not available inline; use a coarser chord tolerance".into());
    }
    let mut triangles = Vec::with_capacity(count);
    for face in cad["faces"].as_array().into_iter().flatten() {
        for t in face["triangles_mm"].as_array().into_iter().flatten() {
            let tri: axiscam::stl::Triangle = serde_json::from_value(t.clone()).map_err(|_| "invalid CAD triangle")?;
            triangles.push(tri);
        }
    }
    Ok(triangles)
}

#[cfg(not(feature = "occt"))]
fn cad_triangles(_: &[u8], _: &str, _: f64) -> Result<Vec<axiscam::stl::Triangle>> {
    Err(crate::step::NO_OCCT.into())
}

/// `open-jcam import-surface <model> [--out <file>] [--stl-unit mm|inch] [--deflection-mm d]
/// [--template <surface project>]`: prints the project, or writes it to the `--out` file (never
/// the model itself, replaced in one step) and prints a summary.
pub fn command(args: &[String]) -> Result<Value> {
    let source = args.first().ok_or("import-surface requires an STL, STEP or IGES file")?;
    let (mut output, mut unit, mut deflection, mut template) = (None, None, 0.05, None);
    let mut rest = args[1..].iter();
    while let Some(arg) = rest.next() {
        let value = rest.next().ok_or_else(|| format!("missing value for {arg}"))?;
        match arg.as_str() {
            "--out" => output = Some(value),
            "--stl-unit" => unit = Some(value.as_str()),
            "--deflection-mm" => deflection = value.parse::<f64>().map_err(|_| "invalid chord tolerance")?,
            "--template" => {
                let text = std::fs::read_to_string(value).map_err(|e| format!("cannot read the template: {e}"))?;
                template = Some(serde_json::from_str::<Value>(&text).map_err(|e| format!("invalid template JSON: {e}"))?);
            }
            _ => return Err(format!("unknown import-surface option {arg}; usage: open-jcam import-surface <model> [--out <file>] [--stl-unit mm|inch] [--deflection-mm d] [--template <file>]")),
        }
    }
    let path = std::path::Path::new(source);
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or(source);
    let format = Format::of_name(name)?;
    let data = read_limited(path)?;
    let project = convert(&data, Some(name), format, &Options { unit, deflection_mm: deflection, template: template.as_ref() })?;
    let Some(output) = output else { return Ok(project) };
    let target = std::path::Path::new(output);
    if target.exists() && std::fs::canonicalize(target).ok() == std::fs::canonicalize(path).ok() {
        return Err("choose an output file other than the model".into());
    }
    write_replacing(target, &project)?;
    let facets = project["triangles_mm"].as_array().map_or(0, Vec::len);
    Ok(json!({
        "output": output, "source": name, "facets": facets, "unit": "mm",
        "stock_top_mm": project["stock_top_mm"], "stock_bottom_mm": project["stock_bottom_mm"],
    }))
}

/// The file's bytes, refusing one past the largest input any reader takes (32 MiB).
fn read_limited(path: &std::path::Path) -> Result<Vec<u8>> {
    use std::io::Read;
    const LIMIT: u64 = 32 << 20;
    let mut data = Vec::new();
    std::fs::File::open(path)
        .and_then(|f| f.take(LIMIT + 1).read_to_end(&mut data))
        .map_err(|e| format!("cannot read the model: {e}"))?;
    if data.len() as u64 > LIMIT {
        return Err("the model file exceeds 32 MiB".into());
    }
    Ok(data)
}

/// Writes the project next to its destination and renames it into place, so a failed write
/// never leaves a partial file under the output name.
fn write_replacing(target: &std::path::Path, project: &Value) -> Result<()> {
    let dir = target.parent().filter(|d| !d.as_os_str().is_empty()).unwrap_or(std::path::Path::new("."));
    let file = target.file_name().and_then(|n| n.to_str()).ok_or("invalid output file name")?;
    let pending = dir.join(format!(".{file}.{}.tmp", std::process::id()));
    let mut text = serde_json::to_string(project).map_err(|e| e.to_string())?;
    text.push('\n');
    let written = std::fs::write(&pending, text).and_then(|_| std::fs::rename(&pending, target));
    if let Err(e) = written {
        let _ = std::fs::remove_file(&pending);
        return Err(format!("cannot write the surface project: {e}"));
    }
    Ok(())
}

/// The MCP tool `import_surface_project`: `format`, exactly one of `data_base64` or
/// `asset_sha256`, `unit` for STL, `deflection_mm` and an optional `template`.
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
    let unit = match args.get("unit").filter(|v| !v.is_null()) {
        Some(v) => Some(v.as_str().ok_or("STL unit must be mm or inch")?),
        None => None,
    };
    let deflection = match args.get("deflection_mm").filter(|v| !v.is_null()) {
        Some(v) => v.as_f64().ok_or("invalid chord tolerance")?,
        None => 0.05,
    };
    let template = args.get("template").filter(|v| !v.is_null());
    let project = convert(&data, None, format, &Options { unit, deflection_mm: deflection, template })?;
    let facets = project["triangles_mm"].as_array().map_or(0, Vec::len);
    Ok(json!({"project": project, "facets": facets}))
}
