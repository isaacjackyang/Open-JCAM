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
    let result = (|| -> Result<Value, String> {
        let command = args.get(1).ok_or(
            "usage: open-jcam plan|simulate|post|verify|simulate-nc|solve|volume|audit|surface|orient|methods|method-schema|mcp [project.json]",
        )?;
        if command == "import-step" || command == "import-iges" {
            return step::import(
                Some(args.get(2).ok_or("import-step requires a STEP file")?),
                &serde_json::json!({"deflection_mm":match args.get(3).map(String::as_str){Some("--deflection-mm")=>args.get(4).ok_or("missing chord tolerance")?.parse::<f64>().map_err(|_|"invalid chord tolerance")?,None=>0.05,_=>return Err("unknown CAD option".into())}}),
            );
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
