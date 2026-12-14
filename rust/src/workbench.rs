//! Loopback workbench. Only the exchange and B-rep routes start FreeCAD.
use crate::{machine_library, step};
use axiscam::{asset_store, hypermill, project_store, stl};
use percent_encoding::percent_decode_str;
use serde_json::{json, Value};
use std::{fs, io::Write, path::Path, process::Command, sync::Arc};
use tiny_http::{Header, Method, Request, Response, Server};

type Result<T> = std::result::Result<T, String>;
const MAX: usize = 32 * 1024 * 1024;
const JSON: &str = "application/json";
struct Page {
    host: String,
    origin: String,
    key: String,
    html: Vec<u8>,
    icon: Vec<u8>,
}

fn header<'a>(req: &'a Request, key: &'static str) -> Option<&'a str> {
    let mut matches = req.headers().iter().filter(|h| h.field.equiv(key));
    let value = matches.next()?.value.as_str();
    matches.next().is_none().then_some(value)
}

fn send(req: Request, status: u16, kind: &str, bytes: Vec<u8>) {
    let mut response = Response::from_data(bytes).with_status_code(status);
    for (k, v) in [
        ("Content-Type", kind),
        ("Cache-Control", "no-store"),
        ("X-Content-Type-Options", "nosniff"),
    ] {
        response.add_header(Header::from_bytes(k, v).unwrap());
    }
    let _ = req.respond(response);
}

fn exchange(req: &Request, body: &[u8]) -> Result<Value> {
    let digest = if header(req, "Content-Type") == Some("application/vnd.open-jcam.asset-sha256") {
        Some(std::str::from_utf8(body).map_err(|_| "invalid CAD asset sha256")?)
    } else {
        None
    };
    let solid = header(req, "X-AxisCAM-Solid")
        .unwrap_or("0")
        .parse::<u32>()
        .map_err(|_| "invalid solid")?;
    let tolerance = header(req, "X-AxisCAM-Deflection")
        .unwrap_or("0.05")
        .parse::<f64>()
        .map_err(|_| "invalid chord tolerance")?;
    let data = match digest {
        Some(hash) => asset_store::encode(&asset_store::read_asset(hash)?),
        None => asset_store::encode(body),
    };
    let source = if req.url() == "/iges" {
        "model.igs"
    } else {
        "model.step"
    };
    let mut cad = step::import(
        None,
        &json!({"step_base64":data,"source_name":source,
        "deflection_mm":tolerance,"solid":solid,"include_original":digest.is_none()}),
    )?;
    if let Some(hash) = digest.filter(|_| solid == 0) {
        cad["exchange_asset_sha256"] = json!(hash)
    }
    Ok(cad)
}

fn post(req: &mut Request, limit: usize) -> Result<Value> {
    let len = req
        .body_length()
        .filter(|n| *n > 0 && *n <= limit)
        .ok_or("file exceeds size limit or is empty")?;
    let mut data = vec![0; len];
    req.as_reader()
        .read_exact(&mut data)
        .map_err(|_| "incomplete upload")?;
    let name = |fallback: &str| {
        percent_decode_str(header(req, "X-AxisCAM-Name").unwrap_or(fallback))
            .decode_utf8_lossy()
            .into_owned()
    };
    match req.url() {
        "/stl" => stl::import_bytes(
            &data,
            &name("model.stl"),
            header(req, "X-AxisCAM-Unit").unwrap_or("mm"),
        ),
        "/hypermill" => hypermill::import_bytes(&data, &name("drawing.dwg")),
        "/step" | "/iges" => exchange(req, &data),
        path => {
            let request: Value = serde_json::from_slice(&data).map_err(|e| e.to_string())?;
            if !request.is_object() {
                return Err("Invalid local workbench request".into());
            }
            match path {
                "/machine-library" => machine_library::library(Some(&request)),
                "/project-revision" => project_store::revision(&request),
                "/exact-stock" => step::exact_stock(&request),
                "/prepare-native-face" => step::prepare_native(&request),
                "/compare-cad" => step::compare_cad(&request),
                _ => Err("unknown workbench operation".into()),
            }
        }
    }
}

fn serve(mut req: Request, page: &Page) {
    let host_ok = header(&req, "Host") == Some(&page.host);
    let keyed = header(&req, "X-AxisCAM-Key") == Some(&page.key);
    let get = req.method() == &Method::Get;
    let result = if get && host_ok {
        match req.url() {
            "/" => return send(req, 200, "text/html; charset=utf-8", page.html.clone()),
            "/favicon.ico" if !page.icon.is_empty() => {
                return send(req, 200, "image/svg+xml", page.icon.clone())
            }
            "/machine-library" if keyed => machine_library::library(None),
            _ => return send(req, 404, JSON, vec![]),
        }
    } else if req.method() == &Method::Post
        && host_ok
        && keyed
        && header(&req, "Origin") == Some(&page.origin)
    {
        let limit = match req.url() {
            "/exact-stock" | "/project-revision" | "/prepare-native-face" => 2 * MAX,
            "/compare-cad" => 8 * MAX.div_ceil(3) + 1024 * 1024,
            "/machine-library" | "/step" | "/iges" | "/stl" | "/hypermill" => MAX,
            _ => return send(req, 403, JSON, vec![]),
        };
        post(&mut req, limit)
    } else {
        return send(req, if get { 404 } else { 403 }, JSON, vec![]);
    };
    let (status, value) = match result {
        Ok(value) => (200, value),
        Err(e) => {
            let conflict = e.strip_prefix("REVISION_CONFLICT: ");
            let code = if conflict.is_some() {
                409
            } else if get {
                500
            } else {
                422
            };
            (code, json!({"error":conflict.unwrap_or(&e)}))
        }
    };
    send(req, status, JSON, value.to_string().into_bytes());
}

fn open_browser(url: &str) -> Result<()> {
    #[cfg(windows)]
    let (exe, args) = ("rundll32.exe", vec!["url.dll,FileProtocolHandler", url]);
    #[cfg(target_os = "macos")]
    let (exe, args) = ("open", vec![url]);
    #[cfg(not(any(windows, target_os = "macos")))]
    let (exe, args) = ("xdg-open", vec![url]);
    Command::new(exe)
        .args(args)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn run(args: &[String]) -> Result<()> {
    let mut port = 0u16;
    let mut browser = true;
    let mut check = false;
    let mut cli = args.iter();
    while let Some(arg) = cli.next() {
        match arg.as_str() {
            "--port" => {
                port = cli
                    .next()
                    .ok_or("missing port")?
                    .parse()
                    .map_err(|_| "invalid port")?
            }
            "--no-browser" => browser = false,
            "--check-freecad" => check = true,
            "--python" => std::env::set_var(
                "AXISCAM_FREECAD_PYTHON",
                cli.next().ok_or("missing interpreter")?,
            ),
            "--freecad-lib" => std::env::set_var(
                "AXISCAM_FREECAD_LIB",
                cli.next().ok_or("missing FreeCAD path")?,
            ),
            "--help" | "-h" => {
                println!("open-jcam workbench [--port N] [--no-browser] [--check-freecad] [--python PATH] [--freecad-lib PATH]");
                return Ok(());
            }
            _ => return Err(format!("unknown workbench option: {arg}")),
        }
    }
    if check {
        return step::check_runtime();
    }
    let file = ["Open-JCAM-Workbench.html", "dist/Open-JCAM-Setup.html"]
        .into_iter()
        .find(|p| Path::new(p).is_file())
        .ok_or("Run workbench from the Open-JCAM directory containing the built HTML")?;
    let html = fs::read_to_string(file).map_err(|e| e.to_string())?;
    let (head, tail) = html.split_once("</head>").ok_or("missing HTML head")?;
    let icon = head
        .split_once("href=\"data:image/svg+xml,")
        .and_then(|(_, s)| s.split_once('"'))
        .map(|(raw, _)| percent_decode_str(raw).collect())
        .unwrap_or_default();
    let mut random = [0u8; 24];
    getrandom::fill(&mut random).map_err(|e| e.to_string())?;
    let key = asset_store::encode(&random);
    let html =
        format!("{head}<meta name=\"axiscam-step\" content=\"{key}\"></head>{tail}").into_bytes();
    let server = Arc::new(Server::http(("127.0.0.1", port)).map_err(|e| e.to_string())?);
    let host = server
        .server_addr()
        .to_ip()
        .ok_or("no local address")?
        .to_string();
    let origin = format!("http://{host}");
    let url = format!("{origin}/");
    let page = Arc::new(Page {
        host,
        origin,
        key,
        html,
        icon,
    });
    println!("{url}");
    std::io::stdout().flush().map_err(|e| e.to_string())?;
    if browser {
        if let Err(e) = open_browser(&url) {
            eprintln!("Open {url} in a browser ({e})")
        }
    }
    // Limit concurrent CAD jobs while allowing independent library reads.
    std::thread::scope(|scope| {
        for _ in 0..4 {
            let server = server.clone();
            let page = page.clone();
            scope.spawn(move || {
                for req in server.incoming_requests() {
                    serve(req, &page)
                }
            });
        }
    });
    Ok(())
}
