mod mcp;
mod step;
use serde_json::Value;
use std::io::{self, Read};
fn main() {
    let args: Vec<_> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("mcp") {
        if let Err(e) = mcp::serve() {
            eprintln!("{e}");
            std::process::exit(2);
        }
        return;
    }
    if std::env::var("AXISCAM_PROGRESS").as_deref() == Ok("1") || args.iter().any(|a| a == "--progress") {
        axiscam::methods::set_progress(Some(Box::new(|stage: &str, done: f64, total: f64| {
            let n = |v: f64| if v.fract() == 0.0 { serde_json::json!(v as i64) } else { serde_json::json!(v) };
            eprintln!("{}", serde_json::json!({"progress":{"stage":stage,"done":n(done),"total":n(total)}}));
        })));
    }
    let args: Vec<_> = args.into_iter().filter(|a| a != "--progress").collect();
    let result = (|| -> Result<Value, String> {
        let command = args.get(1).ok_or(
            "usage: open-jcam plan|simulate|import-stl|import-hypermill|post|verify|simulate-nc|solve|volume|audit|surface|orient|methods|method-schema|mcp [project.json]",
        )?;
        if command == "import-step" || command == "import-iges" {
            return step::import(
                Some(args.get(2).ok_or("import-step requires a STEP file")?),
                &serde_json::json!({"deflection_mm":match args.get(3).map(String::as_str){Some("--deflection-mm")=>args.get(4).ok_or("missing chord tolerance")?.parse::<f64>().map_err(|_|"invalid chord tolerance")?,None=>0.05,_=>return Err("unknown CAD option".into())}}),
            );
        }
        if command == "import-stl" {
            let path = args.get(2).ok_or("import-stl requires an STL file")?;
            let unit = match args.get(3).map(String::as_str) {
                Some("--stl-unit") => args.get(4).ok_or("missing STL unit")?.as_str(),
                None => "mm",
                _ => return Err("unknown STL option".into()),
            };
            let raw = std::fs::read(path).map_err(|e| e.to_string())?;
            let name = std::path::Path::new(path).file_name().and_then(|n| n.to_str()).unwrap_or("model.stl");
            return axiscam::stl::import_bytes(&raw, name, unit);
        }
        if command == "import-hypermill" {
            let path = args.get(2).ok_or("import-hypermill requires a DWG file")?;
            let raw = std::fs::read(path).map_err(|e| e.to_string())?;
            let name = std::path::Path::new(path).file_name().and_then(|n| n.to_str()).unwrap_or("drawing.dwg");
            return axiscam::hypermill::import_bytes(&raw, name);
        }
        if command == "materials" || command == "methods" || command == "part-schema" {
            return axiscam::run(command, &Value::Null);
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
        if matches!(command.as_str(), "verify" | "simulate-nc")
            && args.get(3).map(String::as_str) == Some("--nc")
        {
            let code = std::fs::read_to_string(args.get(4).ok_or("missing NC file")?)
                .map_err(|e| e.to_string())?;
            return axiscam::run(command, &serde_json::json!({"project":project,"nc":code}));
        }
        if command == "exact-stock" {
            return step::exact_stock(&project);
        }
        axiscam::run(command, &project)
    })();
    match result {
        Ok(v) => println!("{v}"),
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(2)
        }
    }
}
