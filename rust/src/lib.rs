mod ac_nc;
#[cfg(not(target_arch = "wasm32"))]
pub mod bigmesh;
#[cfg(not(target_arch = "wasm32"))]
pub mod meshcam;
#[cfg(not(target_arch = "wasm32"))]
mod mesh_adaptive;
#[cfg(not(target_arch = "wasm32"))]
mod steep_shallow;
#[cfg(not(target_arch = "wasm32"))]
pub mod zmap;
mod access;
mod linear_clearance;
mod preview_cache;
mod spindle;
pub mod adaptive;
pub mod factory_scan;
pub mod factory_guard;
pub mod factory_program;
pub mod factory_order;
pub mod factory_prove;
pub mod factory_watch;
mod factory_floor;
mod factory_quote;
mod factory_feedback;
mod factory_strategy;
mod feature_nc;
mod direction;
mod feature_stock;
mod gcode;
pub mod lathe;
mod fixture;
mod geodesic;
pub mod hypermill;
mod live_stock;
mod milling_stock;
pub mod methods;
pub mod migrate;
pub mod orient;
mod parts;
mod profile_pass;
mod inspection;
mod readback;
mod rest_corner;
mod scallop_mesh;
mod stock_history;
pub mod stl;
pub mod surface;
mod surface_stock;
mod toolpath_report;
pub mod table;
pub mod turn;
pub mod volume;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::f64::consts::PI;

/// Progress stage names in the order the browser build numbers them (see browser::execute);
/// scripts/build-editor.cjs hands the same list to the page. The last one is "other".
pub const PROGRESS_STAGES: &[&str] = &[
    "operation", "trace", "fixtures", "mesh", "read", "faces", "edges", "preview", "weld", "write", "facets",
    "audit", "chuck-stock", "milling-stock", "postprocess", "readback", "stock", "surface", "simulate",
    "sample", "compare", "boolean", "cad-read", "cad-transfer", "cad-mesh", "cad-faces", "plan", "other",
];
pub const SCHEMA: &str = include_str!("../../schemas/project.schema.json");
type Result<T> = std::result::Result<T, String>;

/// Checks a machine description against the part schema's machine contract.
pub fn validate_machine(machine: &Value) -> Result<()> {
    let schema: Value = serde_json::from_str(parts::SCHEMA).map_err(|e| e.to_string())?;
    validate(&schema["properties"]["machine"], machine, "$.machine")
}

pub fn validate_tools(tools: &Value) -> Result<()> {
    let schema: Value = serde_json::from_str(parts::SCHEMA).map_err(|e| e.to_string())?;
    validate(&schema["properties"]["tools"], tools, "$.tools")
}

// Validate the portable project schema. Its complete vocabulary is exercised by parity tests.
fn validate(spec: &Value, data: &Value, at: &str) -> Result<()> {
    let bad = |reason: &str| Err(format!("{at}: {reason}"));
    if spec.get("const").is_some_and(|v| {
        v != data && !(v.is_number() && data.is_number() && v.as_f64() == data.as_f64())
    }) || spec["enum"].as_array().is_some_and(|v| !v.contains(data))
    {
        return bad("unsupported value");
    }
    // A list of types (inline facets or a cached-mesh handle) validates as the one the data has.
    let kind = match &spec["type"] {
        Value::Array(list) => {
            let have = match data {
                Value::Object(_) => "object",
                Value::Array(_) => "array",
                Value::String(_) => "string",
                Value::Number(_) => "number",
                _ => "other",
            };
            Some(list.iter().filter_map(Value::as_str).find(|&t| t == have).ok_or_else(|| format!("{at}: unsupported type"))?)
        }
        other => other.as_str(),
    };
    match kind {
        Some("object") => {
            let obj = data
                .as_object()
                .ok_or_else(|| format!("{at}: expected object"))?;
            for k in spec["required"].as_array().into_iter().flatten() {
                if !obj.contains_key(k.as_str().unwrap()) {
                    return bad("missing field");
                }
            }
            for (k, v) in obj {
                let child = spec["properties"]
                    .get(k)
                    .ok_or_else(|| format!("{at}.{k}: unknown field"))?;
                validate(child, v, &format!("{at}.{k}"))?;
            }
        }
        Some("array") => {
            let items = data
                .as_array()
                .ok_or_else(|| format!("{at}: expected array"))?;
            let n = items.len() as u64;
            if n < spec["minItems"].as_u64().unwrap_or(0)
                || spec["maxItems"].as_u64().is_some_and(|m| n > m)
            {
                return bad("invalid array length");
            }
            for (i, item) in items.iter().enumerate() {
                validate(&spec["items"], item, &format!("{at}[{i}]"))?;
            }
        }
        Some("number" | "integer") => {
            let n = data
                .as_f64()
                .ok_or_else(|| format!("{at}: expected number"))?;
            if !n.is_finite()
                || (kind == Some("integer") && n.fract() != 0.0)
                || spec["minimum"].as_f64().is_some_and(|m| n < m)
                || spec["maximum"].as_f64().is_some_and(|m| n > m)
            {
                return bad("number out of range");
            }
        }
        Some("string") => {
            let s = data
                .as_str()
                .ok_or_else(|| format!("{at}: expected string"))?;
            if s.chars().count() < spec["minLength"].as_u64().unwrap_or(0) as usize {
                return bad("empty string");
            }
        }
        _ => {}
    }
    Ok(())
}
#[derive(Deserialize)]
struct Tool {
    id: String,
    slot: f64,
    #[serde(rename = "type")]
    kind: String,
    diameter_mm: f64,
    overhang_mm: f64,
    remaining_min: f64,
}
#[derive(Deserialize)]
struct Setup {
    tools: Vec<Tool>,
    options: Value,
    post: String,
}
#[derive(Deserialize)]
struct Cut {
    points: Vec<[f64; 2]>,
    depth_mm: f64,
}
#[derive(Deserialize)]
struct Job {
    setup: Setup,
    stock_mm: [f64; 3],
    tool_id: String,
    paths: Vec<Cut>,
}
#[derive(Serialize)]
struct Move {
    kind: &'static str,
    xyz: [f64; 3],
    path: usize,
}
struct Sweep {
    a: [f64; 2],
    b: [f64; 2],
    depth: f64,
}
struct Plan {
    moves: Vec<Move>,
    sweeps: Vec<Sweep>,
    radius: f64,
}

impl Job {
    fn opt(&self, k: &str, default: f64) -> f64 {
        self.setup.options[k].as_f64().unwrap_or(default)
    }
    fn plan(&self) -> Result<Plan> {
        let mut ids = std::collections::HashSet::new();
        let mut slots = std::collections::HashSet::new();
        for t in &self.setup.tools {
            if !ids.insert(&t.id) || !slots.insert(t.slot.to_bits()) {
                return Err("duplicate tool id or slot".into());
            }
        }
        let t = self
            .setup
            .tools
            .iter()
            .find(|t| t.id == self.tool_id && matches!(t.kind.as_str(), "endmill" | "end_mill") && t.remaining_min > 0.0)
            .ok_or("select an available flat end mill")?;
        let radius = t.diameter_mm / 2.0;
        let [w, h, thick] = self.stock_mm;
        let clearance = self.opt("clearance", 5.0);
        let ramp = self.setup.options["entry"] != "plunge";
        if !ramp && self.setup.options.get("ramp_angle").is_some() {
            return Err("ramp_angle requires ramp entry".into());
        }
        let mut moves = Vec::new();
        let mut sweeps = Vec::new();
        for (index, cut) in self.paths.iter().enumerate() {
            let depth = cut.depth_mm - self.opt("floor_stock", 0.0);
            if depth <= 0.0 || depth > thick.min(t.overhang_mm) {
                return Err(format!("path {index}: invalid depth or tool reach"));
            }
            if cut
                .points
                .iter()
                .any(|&[x, y]| x < radius || x > w - radius || y < radius || y > h - radius)
            {
                return Err(format!("path {index}: cutter crosses stock boundary"));
            }
            for pair in cut.points.windows(2) {
                let (a, b) = (pair[0], pair[1]);
                if (a[0] - b[0]).hypot(a[1] - b[1]) < 0.0001 {
                    return Err(format!("path {index}: coincident points"));
                }
                sweeps.push(Sweep { a, b, depth });
            }
            let mut add = |kind, p: [f64; 2], z| {
                moves.push(Move {
                    kind,
                    xyz: [p[0], p[1], z],
                    path: index,
                })
            };
            let (a, b) = (cut.points[0], cut.points[1]);
            add("rapid", a, clearance);
            add("entry", a, 0.0);
            if ramp {
                let run = depth / (self.opt("ramp_angle", 3.0) * PI / 180.0).tan();
                let length = (b[0] - a[0]).hypot(b[1] - a[1]);
                if run > length + 1e-9 {
                    return Err(format!("path {index}: first segment too short for ramp"));
                }
                add(
                    "entry",
                    [
                        a[0] + (b[0] - a[0]) * run / length,
                        a[1] + (b[1] - a[1]) * run / length,
                    ],
                    -depth,
                );
            }
            add(if ramp { "cut" } else { "entry" }, a, -depth);
            for &p in &cut.points[1..] {
                add("cut", p, -depth);
            }
            add("retract", *cut.points.last().unwrap(), clearance);
        }
        Ok(Plan {
            moves,
            sweeps,
            radius,
        })
    }
    fn simulate(&self, plan: &Plan) -> Result<Value> {
        let [w, h, _] = self.stock_mm;
        let step = self.opt("voxel", 0.25);
        let (nx, ny) = ((w / step).ceil() as usize, (h / step).ceil() as usize);
        if nx.checked_mul(ny).filter(|n| *n <= 250000).is_none() {
            return Err("grid exceeds 250000 cells".into());
        }
        let (dx, dy) = (w / nx as f64, h / ny as f64);
        let mut cells = vec![0.0_f64; nx * ny];
        let mut visits = 0;
        let r = plan.radius;
        for &Sweep {
            a: [x, y],
            b: [u, v],
            depth,
        } in &plan.sweeps
        {
            let i0 = ((x.min(u) - r) / dx).floor() as usize;
            let i1 = nx.min(((x.max(u) + r) / dx).ceil() as usize);
            let j0 = ((y.min(v) - r) / dy).floor() as usize;
            let j1 = ny.min(((y.max(v) + r) / dy).ceil() as usize);
            visits += (i1 - i0) * (j1 - j0);
            if visits > 5000000 {
                return Err("sweep workload exceeds limit".into());
            }
            let (vx, vy) = (u - x, v - y);
            let l2 = vx * vx + vy * vy;
            for j in j0..j1 {
                let py = (j as f64 + 0.5) * dy - y;
                for i in i0..i1 {
                    let px = (i as f64 + 0.5) * dx - x;
                    let t = ((px * vx + py * vy) / l2).clamp(0.0, 1.0);
                    if (px - t * vx).powi(2) + (py - t * vy).powi(2) <= r * r + 1e-12 {
                        let k = j * nx + i;
                        cells[k] = cells[k].max(depth);
                    }
                }
            }
        }
        Ok(
            json!({"moves":plan.moves,"stock_mm":self.stock_mm,"tool_diameter_mm":2.0*r,
            "removed_mm3":cells.iter().sum::<f64>()*dx*dy,"grid":{"nx":nx,"ny":ny,"depth_mm":cells},
            "verification":"flat_end_stock_only"}),
        )
    }
}
struct LinearOutput<'a> {
    post_name: &'a str,
    inches: bool,
    numbered: bool,
    clearance_z: f64,
    feed_mm_min: f64,
    entry_feed_mm_min: f64,
    spindle_rpm: f64,
}
impl LinearOutput<'_> {
    fn post(&self, moves: &[Move], feature: f64) -> Result<Value> {
        let profiles: Value =
            serde_json::from_str(include_str!("../../data/posts.json")).unwrap();
        let profile = profiles
            .get(self.post_name)
            .ok_or("unsupported NC dialect")?;
        let inches = self.inches;
        let precision = if inches { 4 } else { 3 };
        let scale = if inches { 25.4 } else { 1.0 };
        let clearance = self.clearance_z / scale;
        let quantum = scale * 10.0_f64.powi(-(precision as i32));
        if self.feed_mm_min.min(self.entry_feed_mm_min) <= quantum / 2.0 || feature <= quantum / 2.0
        {
            return Err("parameter below NC output resolution".into());
        }
        let mut lines = vec![
            format!(
                "G90 G17 G94 G54 {}",
                format!("G{}", profile[if inches { "inch" } else { "metric" }])
            ),
            profile["reset"].as_str().unwrap().into(),
            format!("G0 Z{clearance:.precision$}"),
            format!("M3 S{:.0}", self.spindle_rpm),
        ];
        for m in moves {
            let [x, y, z] = m.xyz.map(|v| v / scale);
            let rapid = matches!(m.kind, "rapid" | "retract");
            let mut line = format!(
                "G{} X{x:.precision$} Y{y:.precision$} Z{z:.precision$}",
                if rapid { 0 } else { 1 }
            );
            if !rapid {
                let f = if m.kind == "entry" {
                    self.entry_feed_mm_min
                } else {
                    self.feed_mm_min
                };
                line += &format!(" F{:.precision$}", f / scale);
            }
            lines.push(line);
        }
        lines.extend(["M5".into(), "M30".into()]);
        if self.numbered {
            for (i, l) in lines.iter_mut().enumerate() {
                *l = format!("N{} {l}", (i + 1) * 10);
            }
        }
        let header = profile["header"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned());
        let footer = profile["footer"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned());
        let lines: Vec<_> = header.chain(lines).chain(footer).collect();
        Ok(
            json!({"extension":profile["extension"],"nc":lines.join("\n")+"\n","post":self.post_name,"verification":"draft"}),
        )
    }
}
pub fn run(command: &str, input: &Value) -> Result<Value> {
    match command {
        "factory-scan" => return factory_scan::scan(input.get("cad").unwrap_or(input)),
        "factory-fixture" => return factory_guard::preview(input),
        "factory-program" => return factory_program::run(input),
        "factory-compose" => return factory_program::compose(input),
        "factory-order" => return factory_order::run(input),
        "factory-prove" => return factory_prove::run(input),
        "factory-watch" => return factory_watch::run(input),
        _ => {}
    }
    if command == "profile-pass" {
        return profile_pass::solve(input);
    }
    if command == "inspect-summary" {
        return inspection::inspect(input);
    }
    if command == "import-stl" {
        return stl::import(input);
    }
    if command == "import-lathe" {
        return lathe::extract::import(input);
    }
    if command == "import-hypermill" {
        return hypermill::import(input);
    }
    if command == "exact-stock-descriptor" {
        let part = input.get("project").unwrap_or(input);
        let plan = methods::progress_span(0.0, 0.9, || parts::motion_plan(part))?;
        let mut d = methods::workflow(
            "exact_geometry",
            &[
                part.clone(),
                plan["operations"].clone(),
                plan["trace"].clone(),
            ],
        )?;
        let mut cad = json!({});
        for key in ["kind", "sha256", "exchange_base64", "exchange_asset_sha256", "exchange_placement"] {
            if let Some(v) = part["cad"].get(key) {
                cad[key] = v.clone();
            }
        }
        d["cad"] = cad;
        d["step"] = input.get("step").unwrap_or(&d["last_step"]).clone();
        d["display_mm"] = input.get("display_mm").cloned().unwrap_or(json!(0.05));
        d["sweep_mm"] = input.get("sweep_mm").cloned().unwrap_or(json!(0.05));
        return Ok(d);
    }
    if command == "materials" {
        return Ok(serde_json::from_str(include_str!("../../data/materials.json")).unwrap());
    }
    if command == "migrate" {
        return migrate::migrate(input);
    }
    if input["kind"] == "lathe" {
        return lathe::run(command, input);
    }
    if input.get("project").is_some_and(|p| p["kind"] == "lathe") {
        return lathe::run(command, input);
    }
    if command == "toolpath-report" {
        return toolpath_report::report(input);
    }
    if command == "prepare-adaptive" {
        return adaptive::prepare(input);
    }
    if command == "part-schema" {
        return Ok(serde_json::from_str(parts::SCHEMA).unwrap());
    }
    if command == "calibrate" {
        return parts::calibrate(input);
    }
    if command == "verify" && input["project"]["kind"] == "part" {
        return parts::verify(&input["project"], input["nc"].as_str().ok_or("missing NC")?);
    }
    if command == "replay-nc" {
        if let Some(project) = input.get("project") {
            // The viewport can afford a finer display grid. Preserve the CLI and rest-stock defaults.
            if input["fine_preview"] == true {
                let nc = input.get("nc").map(|n| n.as_str().ok_or("invalid NC")).transpose()?;
                return parts::replay_resolution(project, nc, Some(input));
            }
            return parts::replay_nc(project, Some(input["nc"].as_str().ok_or("missing NC")?));
        }
        return parts::replay_nc(input, None);
    }
    if command == "replay-gcode" {
        return gcode::replay(input);
    }
    if command == "stock-probe" {
        return milling_stock::probe(input);
    }
    if command == "stock-history" {
        return stock_history::history(input);
    }
    if input["kind"] == "part" {
        return match command {
            "plan" => parts::plan(input),
            "simulate" => parts::simulate(input),
            "inspect-part" => parts::inspect(input),
            "cutting-data" => parts::cutting_report(input),
            "estimate-time" => parts::estimate_time(input),
            "post" => parts::post(input),
            _ => Err("unknown part command".into()),
        };
    }
    if command == "simulate-nc" {
        return ac_nc::simulate(
            &input["project"],
            input["nc"].as_str().ok_or("missing NC text")?,
        );
    }
    if command == "method-schema" {
        return methods::schema(input["method"].as_str().ok_or("missing method")?);
    }
    if command == "methods" {
        return Ok(serde_json::from_str(methods::CATALOG).unwrap());
    }
    if command == "plan" && input.get("method").is_some() {
        return methods::plan(input);
    }
    if command == "simulate" && input.get("method").is_some() {
        return feature_stock::simulate(input);
    }
    if command == "volume" {
        return volume::simulate(input);
    }
    if command == "audit" {
        return turn::audit(input);
    }
    if command == "orient" {
        return orient::plan(input);
    }
    if command == "solve" {
        return table::solve(input);
    }
    let source = if command == "verify" {
        &input["project"]
    } else {
        input
    };
    if source.get("method").is_some() && matches!(command, "post" | "verify") {
        let cat: Value = serde_json::from_str(methods::CATALOG).unwrap();
        let spec = &cat["methods"][source["method"].as_str().ok_or("missing method")?];
        if matches!(
            spec["axes"].as_str(),
            Some("XZ_radius" | "XZ+phase" | "XYZ+phase" | "XYZA" | "XYZAC")
        ) {
            return if command == "post" {
                feature_nc::post(source)
            } else {
                feature_nc::verify(source, input["nc"].as_str().ok_or("missing NC text")?)
            };
        }
        if spec["axes"] == "tool_pose" {
            return if command == "post" {
                ac_nc::post(source)
            } else {
                ac_nc::verify(source, input["nc"].as_str().ok_or("missing NC text")?)
            };
        }
        let result = methods::plan(source)?;
        if spec["linear_nc"] != true {
            return Err("this operation requires a dedicated machine post".into());
        }
        let mut moves = Vec::new();
        for (i, m) in result["moves"].as_array().unwrap().iter().enumerate() {
            let kind = match m["kind"].as_str().unwrap() {
                "rapid" => "rapid",
                "retract" => "retract",
                "entry" => "entry",
                "cut" => "cut",
                _ => return Err("invalid XYZ motion type".into()),
            };
            moves.push(Move {
                kind,
                xyz: serde_json::from_value(m["xyz"].clone()).unwrap(),
                path: i,
            });
        }
        if moves.is_empty() {
            return Err("operation contains no cutting moves".into());
        }
        let out = LinearOutput {
            post_name: source["post"].as_str().unwrap(),
            inches: false,
            numbered: false,
            clearance_z: moves
                .iter()
                .map(|m| m.xyz[2])
                .fold(f64::NEG_INFINITY, f64::max),
            feed_mm_min: source["feed_mm_min"].as_f64().unwrap(),
            entry_feed_mm_min: source["entry_feed_mm_min"].as_f64().unwrap(),
            spindle_rpm: source["spindle_rpm"].as_f64().unwrap(),
        };
        return if command == "post" {
            out.post(&moves, source["parameters"]["safe"].as_f64().unwrap())
        } else {
            readback::verify(&out, &moves, input["nc"].as_str().ok_or("missing NC text")?)
        };
    }
    if source.get("surface").is_some() && matches!(command, "post" | "verify") {
        return if command == "post" {
            ac_nc::post(source)
        } else {
            ac_nc::verify(source, input["nc"].as_str().ok_or("missing NC text")?)
        };
    }
    if source["strategy"] == "ball_parallel" || command == "surface" {
        if command == "simulate" {
            return surface_stock::simulate(source);
        }
        let finish = surface::plan(source)?;
        if matches!(command, "post" | "verify") && !finish.hits.is_empty() {
            return Err(format!(
                "fixture collision: {} at move {}",
                finish.hits[0]["fixture"], finish.hits[0]["move_index"]
            ));
        }
        let output = LinearOutput {
            post_name: source["post"].as_str().unwrap(),
            inches: false,
            numbered: false,
            clearance_z: finish.safe,
            feed_mm_min: source["feed_mm_min"].as_f64().unwrap(),
            entry_feed_mm_min: source["entry_feed_mm_min"].as_f64().unwrap(),
            spindle_rpm: source["spindle_rpm"].as_f64().unwrap(),
        };
        return match command {
            "surface" | "plan" => Ok(finish.report()),
            "post" => output.post(&finish.moves, source["clearance_mm"].as_f64().unwrap()),
            "verify" => readback::verify(
                &output,
                &finish.moves,
                input["nc"].as_str().ok_or("missing NC text")?,
            ),
            _ => Err("unsupported command for a surface project".into()),
        };
    }
    validate(&serde_json::from_str(SCHEMA).unwrap(), source, "$")?;
    let job: Job = serde_json::from_value(source.clone()).map_err(|e| e.to_string())?;
    let plan = job.plan()?;
    let rates = methods::workflow("centerline_rates", std::slice::from_ref(source))?;
    let opt = &job.setup.options;
    let output = LinearOutput {
        post_name: &job.setup.post,
        inches: opt["nc_units"] == "inch",
        numbered: opt["sequence"] == "numbered",
        clearance_z: job.opt("clearance", 5.0),
        feed_mm_min: rates["feed_mm_min"].as_f64().unwrap(),
        entry_feed_mm_min: rates["entry_feed_mm_min"].as_f64().unwrap(),
        spindle_rpm: rates["spindle_rpm"].as_f64().unwrap(),
    };
    match command {
        "verify" => readback::verify(
            &output,
            &plan.moves,
            input["nc"].as_str().ok_or("missing NC text")?,
        ),
        "plan" => Ok(json!({"moves":plan.moves})),
        "simulate" => {
            let mut report = job.simulate(&plan)?;
            report["effective_rates"] = rates;
            Ok(report)
        }
        "post" => output.post(
            &plan.moves,
            plan.sweeps
                .iter()
                .map(|s| s.depth)
                .fold(output.clearance_z, f64::min),
        ),
        _ => Err("unknown command".into()),
    }
}

// One synchronous request per worker. Rust owns both buffers for the entire call.
#[cfg(target_arch = "wasm32")]
mod browser {
    use serde_json::{json, Value};
    use std::cell::RefCell;
    thread_local! {static INPUT:RefCell<Vec<u8>>=const{RefCell::new(Vec::new())};static OUTPUT:RefCell<Vec<u8>>=const{RefCell::new(Vec::new())};}
    #[no_mangle]
    pub extern "C" fn reserve(n: usize) -> *mut u8 {
        INPUT.with_borrow_mut(|buf| {
            buf.resize(n, 0);
            buf.as_mut_ptr()
        })
    }
    #[link(wasm_import_module = "env")]
    extern "C" {
        fn progress(stage: u32, done: f64, total: f64, fraction: f64);
    }
    #[no_mangle]
    pub extern "C" fn execute() -> usize {
        super::methods::set_progress(Some(Box::new(|stage: &str, done: f64, total: f64, fraction: f64| {
            // The page names stage i by super::PROGRESS_STAGES[i]; the last one is "other".
            let code = super::PROGRESS_STAGES.iter().position(|s| *s == stage).unwrap_or(super::PROGRESS_STAGES.len() - 1);
            // SAFETY: the page supplies env.progress as a plain numeric callback.
            unsafe { progress(code as u32, done, total, fraction) }
        })));
        let result = INPUT.with_borrow(|buf| -> Result<Value, String> {
            let request: Value = serde_json::from_slice(buf).map_err(|e| e.to_string())?;
            super::run(
                request["command"].as_str().unwrap_or(""),
                &request["project"],
            )
        });
        let response = match result {
            Ok(v) => v,
            Err(e) => json!({"error":e}),
        };
        OUTPUT.with_borrow_mut(|buf| {
            buf.clear();
            serde_json::to_writer(&mut *buf, &response).unwrap();
            buf.len()
        })
    }
    #[no_mangle]
    pub extern "C" fn output() -> *const u8 {
        OUTPUT.with_borrow(|buf| buf.as_ptr())
    }
}

#[cfg(test)]
mod progress_tests {
    use std::{cell::RefCell, rc::Rc};
    #[test]
    fn plan_reports_operations_then_trace() {
        let seen = Rc::new(RefCell::new(Vec::new()));
        let sink = seen.clone();
        crate::methods::set_progress(Some(Box::new(move |stage: &str, done: f64, total: f64, _fraction: f64| {
            sink.borrow_mut().push((stage.to_owned(), done, total))
        })));
        let part: serde_json::Value = serde_json::from_str(include_str!("../../examples/sloped-plate.part.json")).unwrap();
        let planned = crate::run("plan", &part).unwrap();
        crate::methods::set_progress(None);
        let n = part["operations"].as_array().unwrap().len() as f64;
        let seen = seen.borrow();
        assert_eq!(seen[0], ("operation".to_owned(), 0.0, n));
        assert!(seen.contains(&("operation".to_owned(), n, n)));
        assert!(seen.iter().any(|(s, ..)| s == "trace"));
        assert_eq!(planned, crate::run("plan", &part).unwrap());
    }
}
#[cfg(not(target_arch = "wasm32"))]
pub mod project_store;
#[cfg(not(target_arch = "wasm32"))]
pub mod asset_store;
