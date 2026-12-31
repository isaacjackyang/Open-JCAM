mod mcp;
#[cfg(feature = "occt")]
mod brep;
#[cfg(feature = "occt")]
mod exact;
#[cfg(feature = "occt")]
mod native_face;
#[cfg(feature = "occt")]
mod rebind;
#[cfg(feature = "occt")]
mod occt;
mod mcp_jobs;
#[cfg(not(target_arch = "wasm32"))]
mod machine_library;
#[cfg(not(target_arch = "wasm32"))]
mod recovery;
mod commission;
mod trace_store;
#[cfg(not(target_arch = "wasm32"))]
mod serve;
#[cfg(not(target_arch = "wasm32"))]
mod fleet;
#[cfg(not(target_arch = "wasm32"))]
mod fleet_stream;
mod retained_jobs;
mod step;
mod surface_import;
mod lathe_cad;
use axiscam::asset_store;
use serde_json::Value;
use std::io::{self, Read};
/// Ends the process once the result is written, without running C++ static destructors. Open
/// CASCADE tears its type registry down at exit in an order that reads freed type names, which
/// crashed the engine after a successful STEP or IGES read on hosts whose glibc picks the AVX-512
/// strcmp (CI); nothing the engine needs runs at exit, and Rust values are dropped before this.
fn finish(code: i32) -> ! {
    use std::io::Write;
    let _ = io::stdout().flush();
    let _ = io::stderr().flush();
    #[cfg(all(feature = "occt", not(target_arch = "wasm32")))]
    {
        extern "C" {
            fn _exit(code: i32) -> !;
        }
        unsafe { _exit(code) }
    }
    #[allow(unreachable_code)]
    std::process::exit(code)
}

fn main() {
    let args: Vec<_> = std::env::args().collect();
    // The Open CASCADE reader child (occt::isolated), whatever name the executable was run under.
    #[cfg(feature = "occt")]
    if args.get(1).map(String::as_str) == Some(occt::READ_WORKER) {
        finish(occt::worker(&args[2..]));
    }
    // Called as `open-jcam-mcp` (a copy, hard link or symbolic link of this executable), it is the
    // MCP server: agents that register a command without arguments, such as Hermes, use that name.
    let as_mcp = args.first().and_then(|a| std::path::Path::new(a).file_stem()).is_some_and(|s| s == "open-jcam-mcp");
    if as_mcp || args.get(1).map(String::as_str) == Some("mcp") {
        if let Err(e) = mcp::serve() {
            eprintln!("{e}");
            finish(2);
        }
        finish(0);
    }
    #[cfg(not(target_arch = "wasm32"))]
    if args.get(1).map(String::as_str) == Some("fleet") {
        match fleet::command(&args[2..]) {
            Ok(value) => println!("{value}"),
            Err(e) => { eprintln!("{e}"); finish(2); }
        }
        finish(0);
    }
    #[cfg(not(target_arch = "wasm32"))]
    if args.get(1).map(String::as_str) == Some("serve") {
        if let Err(e) = serve::main(&args[2..]) {
            eprintln!("{e}");
            finish(2);
        }
        finish(0);
    }
    if args.get(1).map(String::as_str) == Some("retained-worker") {
        let result = args.get(2).ok_or_else(|| "missing retained job ID".to_owned())
            .and_then(|id| retained_jobs::run_worker(id));
        if let Err(error) = result {
            eprintln!("{error}");
            finish(2);
        }
        finish(0);
    }
    if std::env::var("AXISCAM_PROGRESS").as_deref() == Ok("1") || args.iter().any(|a| a == "--progress") {
        axiscam::methods::set_progress(Some(Box::new(|stage: &str, done: f64, total: f64, fraction: f64| {
            let n = |v: f64| if v.fract() == 0.0 { serde_json::json!(v as i64) } else { serde_json::json!(v) };
            let fraction = (fraction * 1000.0).round() / 1000.0;
            eprintln!("{}", serde_json::json!({"progress":{"stage":stage,"done":n(done),"total":n(total),"fraction":fraction}}));
        })));
    }
    let args: Vec<_> = args.into_iter().filter(|a| a != "--progress").collect();
    let result = (|| -> Result<Value, String> {
        let command = args.get(1).ok_or(
            "usage: open-jcam serve|factory-scan|factory-fixture|factory-program|factory-order|factory-prove|plan|simulate|inspect-part|inspect-summary|import-step|import-iges|import-stl|import-surface|attach-cad-mesh|import-hypermill|prepare-native-face|post|verify|post-traced|trace-nc|verify-traced|record-run|tool-library|replay-nc|replay-gcode|simulate-nc|project-revision|migrate|commission|asset-put|asset-get|solve|volume|audit|surface|orient|methods|method-schema|prepare-adaptive|toolpath-report|mcp [project.json]",
        )?;
        if command == "asset-put" {
            let path = args.get(2).ok_or("asset-put requires a local file")?;
            return asset_store::store_file(std::path::Path::new(path));
        }
        if command == "import-step" || command == "import-iges" {
            return step::import(
                Some(args.get(2).ok_or("import-step requires a STEP file")?),
                &serde_json::json!({"deflection_mm":match args.get(3).map(String::as_str){Some("--deflection-mm")=>args.get(4).ok_or("missing chord tolerance")?.parse::<f64>().map_err(|_|"invalid chord tolerance")?,None=>0.05,_=>return Err("unknown CAD option".into())}}),
            );
        }
        if command == "occt-version" {
            // Whether Open CASCADE is linked in, the only CAD kernel for STEP, IGES and B-rep.
            #[cfg(feature = "occt")]
            return Ok(serde_json::json!({"occt": occt::version()}));
            #[cfg(not(feature = "occt"))]
            return Err(step::NO_OCCT.into());
        }
        if command == "brep-distance" {
            // Test oracle: least distance from each point to a STEP or IGES shape, with the
            // linked Open CASCADE (BRepExtrema). Usage: brep-distance <model> <points.json>.
            #[cfg(feature = "occt")]
            {
                let model = std::path::Path::new(args.get(2).ok_or("brep-distance requires a STEP or IGES file")?);
                let text = std::fs::read_to_string(args.get(3).ok_or("brep-distance requires a JSON list of points")?)
                    .map_err(|e| e.to_string())?;
                let points: Vec<[f64; 3]> = serde_json::from_str(&text).map_err(|e| e.to_string())?;
                let iges = model.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("igs") || e.eq_ignore_ascii_case("iges"));
                let shape = brep::Shape::read(model, iges).map_err(|e| e.to_string())?;
                let mut distances = Vec::with_capacity(points.len());
                for p in points {
                    distances.push(brep::Shape::vertex(p).and_then(|v| v.distance(&shape)).map_err(|e| e.to_string())?);
                }
                let min = distances.iter().cloned().fold(f64::INFINITY, f64::min);
                return Ok(serde_json::json!({"distances_mm": distances, "min_mm": min}));
            }
            #[cfg(not(feature = "occt"))]
            return Err(step::NO_OCCT.into());
        }
        if command == "import-cad" {
            // A STEP or IGES import request as JSON: step_base64, source_name, deflection_mm,
            // solid and include_original, as the workbench host sends it.
            let path = args.get(2).ok_or("import-cad requires a request JSON file")?;
            let request: Value = serde_json::from_str(&std::fs::read_to_string(path).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
            return step::import(None, &request);
        }
        if command == "attach-cad-mesh" {
            // Hands an external tessellation (a facet file) beyond the inline limits to the cache.
            let (Some(cad), Some(facets)) = (args.get(2), args.get(3)) else {
                return Err("attach-cad-mesh requires a CAD topology JSON and its facet file".into());
            };
            let cad: Value = serde_json::from_str(&std::fs::read_to_string(cad).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
            return axiscam::bigmesh::attach_cad_mesh(cad, std::path::Path::new(facets), &axiscam::bigmesh::Options::default());
        }
        if command == "lathe-profile" || command == "import-lathe" {
            // A turned part's revolved profile from an STL, STEP or IGES model, and a lathe job.
            return lathe_cad::command(command, &args[2..]);
        }
        if command == "import-surface" {
            // An STL, STEP or IGES model as a standalone ball finishing surface project.
            return surface_import::command(&args[2..]);
        }
        if command == "import-stl" {
            let path = args.get(2).ok_or("import-stl requires an STL file")?;
            let mut options = axiscam::bigmesh::Options::default();
            let mut name = std::path::Path::new(path).file_name().and_then(|n| n.to_str()).unwrap_or("model.stl").to_owned();
            let mut rest = args[3..].iter();
            while let Some(flag) = rest.next() {
                let value = rest.next().ok_or_else(|| format!("missing value for {flag}"))?;
                match flag.as_str() {
                    "--stl-unit" => options.unit = value.clone(),
                    "--name" => name = value.clone(),
                    "--preview-triangles" => {
                        options.preview_triangles = value.parse().ok().filter(|n| (1000..=2_000_000).contains(n)).ok_or("preview triangles must be 1000 to 2000000")?
                    }
                    _ => return Err("unknown STL option".into()),
                }
            }
            // Small files keep the exact inline document the workbench reads; larger ones go to
            // the native mesh engine, which caches the full mesh and returns a preview.
            let size = std::fs::metadata(path).map_err(|e| format!("cannot open STL: {e}"))?.len();
            if size as usize <= axiscam::stl::MAX_BYTES {
                let raw = std::fs::read(path).map_err(|e| e.to_string())?;
                match axiscam::stl::import_bytes(&raw, &name, &options.unit) {
                    Err(e) if e.starts_with("STL exceeds") => {}
                    other => return other,
                }
            }
            return axiscam::bigmesh::import_file(std::path::Path::new(path), &name, &options);
        }
        if command == "import-hypermill" {
            let path = args.get(2).ok_or("import-hypermill requires a DWG file")?;
            let raw = std::fs::read(path).map_err(|e| e.to_string())?;
            let name = std::path::Path::new(path).file_name().and_then(|n| n.to_str()).unwrap_or("drawing.dwg");
            return axiscam::hypermill::import_bytes(&raw, name);
        }
        // The value after a flag such as `--nc`, if given.
        let flag = |name: &str| args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).map(String::as_str);
        let read_json = |path: &str| -> Result<Value, String> {
            serde_json::from_str(&std::fs::read_to_string(path).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
        };
        if command == "post-traced" {
            // Posts a project and keeps it and its NC program in the local revision library.
            let path = args.get(2).ok_or("post-traced requires a project file")?;
            return trace_store::post_traced(&read_json(path)?, flag("--nc"));
        }
        if command == "trace-nc" {
            // The revision and settings that produced an NC file; with --project, what is stale.
            let path = args.get(2).ok_or("trace-nc requires an NC file")?;
            let current = flag("--project").map(read_json).transpose()?;
            return trace_store::trace_nc(&std::fs::read(path).map_err(|e| e.to_string())?, current.as_ref());
        }
        if command == "verify-traced" || command == "record-run" {
            // Never silently discard a malformed selector or interrupted-run restriction.
            let path = args.get(2).ok_or_else(|| format!("{command} requires an NC file"))?;
            let (mut revision, mut run, mut ops) = (None, None, None);
            for pair in args[3..].chunks(2) {
                let flag = pair[0].as_str();
                let value = pair.get(1).filter(|v| !v.starts_with("--"))
                    .ok_or_else(|| format!("{flag} requires a value"))?;
                match flag {
                    "--revision" if revision.is_none() => {
                        revision = Some(value.parse::<i64>().ok().filter(|n| *n > 0)
                            .ok_or("--revision requires a positive integer")?);
                    }
                    "--run" if command == "record-run" && run.is_none() => run = Some(value.as_str()),
                    "--operations" if command == "record-run" && ops.is_none() => {
                        ops = Some(value.split(',').map(str::to_owned).collect());
                    }
                    _ => return Err(format!("unknown or duplicate {command} option {flag}")),
                }
            }
            let raw = std::fs::read(path).map_err(|e| e.to_string())?;
            if command == "verify-traced" {
                return trace_store::verify_traced(&raw, revision);
            }
            let run = run.ok_or("record-run requires --run <identifier>")?;
            return trace_store::record_run(&raw, run, ops, revision);
        }
        if command == "tool-library" {
            // The physical tool table: measured life, offset, gauge length and stickout.
            return match args.get(2) {
                Some(path) => trace_store::update_library(&read_json(path)?),
                None => trace_store::read_library(),
            };
        }
        if command == "commission" {
            // Checks a machine commissioning record (X03 measurements, dry runs and test cuts)
            // and, with --save, keeps the measured profile and tool offsets in the libraries.
            let path = args.get(2).ok_or("commission requires a commissioning record")?;
            let save = match (args.get(3).map(String::as_str), args.len()) {
                (None, 3) => false,
                (Some("--save"), 4) => true,
                _ => return Err("usage: open-jcam commission <record.json> [--save]".into()),
            };
            return commission::commission(&read_json(path)?, save);
        }
        if command == "migrate" {
            // Brings a part, project or job saved by an earlier release to the current format.
            // The original file is never changed: --out writes the migrated document elsewhere.
            let path = args.get(2).ok_or("migrate requires a project file")?;
            let doc: Value = serde_json::from_str(&std::fs::read_to_string(path).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
            let mut report = axiscam::migrate::migrate(&doc)?;
            return match (args.get(3).map(String::as_str), args.get(4), args.len()) {
                (None, _, _) => Ok(report),
                (Some("--out"), Some(out), 5) => {
                    let same = std::path::Path::new(out).exists()
                        && std::fs::canonicalize(out).ok() == std::fs::canonicalize(path).ok();
                    if same {
                        return Err("migrate keeps the original: choose another --out file".into());
                    }
                    let text = serde_json::to_string_pretty(&report["document"]).map_err(|e| e.to_string())? + "\n";
                    std::fs::write(out, text).map_err(|e| e.to_string())?;
                    report["written"] = Value::String(out.clone());
                    Ok(report)
                }
                _ => Err("usage: open-jcam migrate <file> [--out <file>]".into()),
            };
        }
        if command == "materials" || command == "methods" || command == "part-schema" {
            return axiscam::run(command, &Value::Null);
        }
        if command == "lathe-schema" {
            return axiscam::lathe::run(command, &Value::Null);
        }
        let text = if let Some(path) = args.get(2) {
            std::fs::read_to_string(path).map_err(|e| e.to_string())?
        } else {
            let mut text = String::new();
            io::stdin()
                .read_to_string(&mut text)
                .map_err(|e| e.to_string())?;
            text
        };
        let project = serde_json::from_str(&text).map_err(|e| e.to_string())?;
        if command == "asset-get" {
            return asset_store::get_asset(&project);
        }
        if command == "prepare-native-face" {
            return step::prepare_native(&project);
        }
        if command == "project-revision" {
            return axiscam::project_store::revision(&project);
        }
        if matches!(command.as_str(), "verify" | "inspect-summary" | "simulate-nc" | "replay-nc" | "replay-gcode") {
            if let Some(option) = args.get(3) {
                if args.len() != 5 {
                    return Err("provide only one NC file or asset option".into());
                }
                let code = match option.as_str() {
                    "--nc" => std::fs::read_to_string(&args[4]).map_err(|e| e.to_string())?,
                    "--nc-asset" => asset_store::nc_text(&serde_json::json!({"nc_asset_sha256": args[4]}))?,
                    _ => return Err("unknown NC readback option".into()),
                };
                return axiscam::run(command, &serde_json::json!({"project":project,"nc":code}));
            }
        }
        if command == "exact-run" {
            // A prepared exact-stock descriptor, as axiscam/exact_worker.py takes it.
            #[cfg(feature = "occt")]
            return exact::run(&project);
            #[cfg(not(feature = "occt"))]
            return Err(step::NO_OCCT.into());
        }
        if command == "exact-stock" {
            return step::exact_stock(&project);
        }
        if command == "manufacturing-model" {
            #[cfg(feature = "occt")]
            return occt::manufacturing::generate(&project);
            #[cfg(not(feature = "occt"))]
            return Err(step::NO_OCCT.into());
        }
        if command == "compare-cad" {
            return step::compare_cad(&project);
        }
        axiscam::run(command, &project)
    })();
    match result {
        Ok(v) => {
            println!("{v}");
            finish(0)
        }
        Err(e) => {
            eprintln!("{e}");
            finish(2)
        }
    }
}
