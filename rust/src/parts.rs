use crate::{feature_nc, methods, validate, Result};
use serde_json::{json, Value};
pub const SCHEMA: &str = include_str!("../../schemas/part.schema.json");
fn call<const N: usize>(name: &str, args: [Value; N]) -> Result<Value> {
    methods::workflow_owned(name, args.into())
}
fn validate_inputs(part: &Value) -> Result<()> {
    validate(&serde_json::from_str(SCHEMA).unwrap(), part, "$")?;
    for op in part["operations"].as_array().unwrap() {
        let job = &op["job"];
        let schema = methods::schema(job["method"].as_str().ok_or("invalid method")?)?;
        validate(&schema, job, "$.operations.job")?;
    }
    Ok(())
}
pub fn cutting_report(part: &Value) -> Result<Value> {
    validate_inputs(part)?;
    call("part_cutting", [part.clone()])
}
pub fn plan(part: &Value) -> Result<Value> {
    validate_inputs(part)?;
    crate::milling_stock::validate_snapshot(part)?;
    let reports = call("prepare_part", [part.clone()])?;
    plan_trace(part, reports)
}

fn plan_trace(part: &Value, mut reports: Value) -> Result<Value> {
    let mut trace = call(
        "build_trace",
        [
            reports.clone(),
            part["setups"].clone(),
            part["machine"].clone(),
        ],
    )?;
    if part["scene_objects"].as_array().is_some_and(|objects| !objects.is_empty()) {
        let mut routed = call("route_fixture_chain", [part.clone(), reports, trace])?;
        reports = routed["operations"].take();
        trace = routed["trace"].take();
        call("verify_fixture_trace", [part.clone(), reports.clone(), trace.clone()])?;
    }
    Ok(json!({"operations":reports,"trace":trace,"verification":"part_operation_chain"}))
}
pub fn estimate_time(part: &Value) -> Result<Value> {
    let p = methods::progress_span(0.0, 0.85, || plan(part))?;
    let groups = call(
        "part_blocks",
        [part.clone(), p["operations"].clone(), p["trace"].clone()],
    )?;
    call("estimate_cycle", [part.clone(), groups])
}
fn twin(part: &Value, p: &Value) -> Result<Value> {
    methods::report_progress("audit", 0., 1.);
    let mut report = call(
        "check_twin",
        [part.clone(), p["operations"].clone(), p["trace"].clone()],
    )?;
    if let Some(stock) =
        crate::live_stock::simulate(part, &p["operations"], &mut report["turning"])?
    {
        report["chuck_stock"] = stock;
    }
    report["issues"]
        .as_array_mut()
        .unwrap()
        .extend(crate::access::check(part, &p["operations"], &p["trace"])?);
    methods::report_progress("audit", 1., 1.);
    Ok(report)
}
pub fn simulate(part: &Value) -> Result<Value> {
    let plan = methods::progress_span(0.0, 0.5, || motion_plan(part))?;
    #[allow(unused_mut)]
    let mut report = methods::progress_span(0.5, 0.65, || twin(part, &plan))?;
    #[cfg(not(target_arch = "wasm32"))]
    if let Some(stock) = methods::progress_span(0.65, 1.0, || crate::zmap::verify(part, &plan["operations"], &plan["trace"]))? {
        report["mesh_stock"] = stock;
    }
    Ok(report)
}
fn controller_tcp(part: &Value) -> bool {
    part["machine"]["tcp"].as_str().is_some_and(|mode| mode != "cam_axes")
}
pub(crate) fn motion_plan(part: &Value) -> Result<Value> {
    let mut planned = plan(part)?;
    if controller_tcp(part) {
        let (_, trace) = read_motion(part, &planned, None, true)?;
        planned["trace"] = trace;
    }
    Ok(planned)
}
fn checked_program(part: &Value) -> Result<Program> {
    let mut p = methods::progress_span(0.0, 0.6, || plan(part))?;
    let tcp = controller_tcp(part);
    if !tcp {
        methods::progress_span(0.6, 0.8, || check_enclosure(part, &p))?;
    }
    let nc = methods::progress_span(0.8, 0.95, || -> Result<Program> {
        program(call("part_blocks", [part.clone(), p["operations"].clone(), p["trace"].clone()])?)
    })?;
    if tcp {
        let (_, trace) = read_program_motion(part, &p, &nc, None, true)?;
        p["trace"] = trace;
        check_enclosure(part, &p)?;
    }
    Ok(nc)
}
fn check_enclosure(part: &Value, plan: &Value) -> Result<Value> {
    let report = twin(part, plan)?;
    if let Some(hit) = report["issues"].get(0) {
        return Err(format!("machine enclosure collision: {hit}"));
    }
    Ok(report)
}
struct Program {
    lines: Vec<String>,
    words: Vec<Value>,
    is_word: Vec<bool>,
    mapping: Vec<Value>,
    trace_indices: Vec<Option<usize>>,
}
impl Program {
    fn enables_rtcp(&self) -> bool {
        self.lines.iter().any(|line| {
            line == "M428" || line == "TRAORI" || line.starts_with("G43.4 ")
        })
    }
}

fn is_siemens_transformation_word(word: &str) -> bool {
    matches!(word, "TRAORI" | "TRAFOOF" | "ORIWKS" | "ORIAXESFR")
}

fn program(groups: Value) -> Result<Program> {
    let mut p = Program {
        lines: vec![],
        words: vec![],
        is_word: vec![],
        mapping: vec![],
        trace_indices: vec![],
    };
    let mut serial = 100;
    for g in groups.as_array().unwrap() {
        let first = p.lines.len() + 1;
        for row in g["rows"].as_array().unwrap() {
            if row[0][0] == "percent" {
                p.lines.push("%".into());
                p.is_word.push(false);
            } else if row[0][0] == "O" {
                p.lines.push(format!(
                    "O{:04}",
                    row[0][1].as_f64().ok_or("invalid program number")? as u32
                ));
                p.words.push(row.clone());
                p.is_word.push(true);
            } else if row[0][0] == "guard" {
                p.lines.extend([
                    format!("o{serial} if [#5399 LT 0]"),
                    "(abort,Open-JCAM input timeout)".into(),
                    format!("o{serial} endif"),
                ]);
                p.is_word.extend([false; 3]);
                serial += 1;
            } else if let Some(word) = row[0][0]
                .as_str()
                .filter(|word| is_siemens_transformation_word(word))
            {
                p.lines.push(word.to_owned());
                p.words.push(row.clone());
                p.is_word.push(true);
            } else {
                let mut tokens = Vec::new();
                for w in row.as_array().unwrap() {
                    let key = w[0].as_str().unwrap();
                    let v = w[1].as_f64().ok_or("invalid NC value")?;
                    tokens.push(if key == "G" && v == 43.4 {
                        "G43.4".to_owned()
                    } else if "GMSHTPLD".contains(key) && v.fract() == 0. {
                        format!("{key}{v:.0}")
                    } else {
                        format!("{key}{v:.7}")
                    })
                }
                p.lines.push(tokens.join(" "));
                p.words.push(row.clone());
                p.is_word.push(true);
            }
        }
        p.mapping.push(
            json!({"op":g["op"],"source":g["source"],"first_line":first,"last_line":p.lines.len()}),
        );
        p.trace_indices.push(g["trace_index"].as_f64().map(|i| i as usize));
    }
    Ok(p)
}
fn readback(p: &Program, nc: &str, rotary_groups: Option<&mut Vec<Value>>) -> Result<Value> {
    let lines: Vec<_> = nc
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if lines.len() != p.lines.len() {
        return Err("part NC length mismatch".into());
    }
    let positions: Vec<_> = nc
        .lines()
        .enumerate()
        .filter(|(_, s)| !s.trim().is_empty())
        .map(|(i, _)| i + 1)
        .collect();
    let mut mapping = p.mapping.clone();
    for row in &mut mapping {
        for key in ["first_line", "last_line"] {
            row[key] = json!(positions[row[key].as_u64().unwrap() as usize - 1]);
        }
    }
    let mut words = p.words.iter();
    let mut decoded = rotary_groups.as_ref().map(|_| vec![vec![]; lines.len()]);
    for (i, &line) in lines.iter().enumerate() {
        let no = positions[i];
        let result = if p.is_word[i] {
            let row = words.next().unwrap();
            if is_siemens_transformation_word(&p.lines[i]) {
                if line.eq_ignore_ascii_case(&p.lines[i]) {
                    if let Some(rows) = decoded.as_mut() {
                        rows[i].push(json!([line.to_ascii_uppercase(), 0]));
                    }
                    Ok(())
                } else {
                    Err(format!("line {no}: invalid Siemens transformation command"))
                }
            } else {
                feature_nc::decode_row(row, line, no, decoded.as_mut().map(|rows| &mut rows[i]))
            }
        } else if line.eq_ignore_ascii_case(&p.lines[i])
            || (p.lines[i] == "(abort,Open-JCAM input timeout)"
                && line.eq_ignore_ascii_case("(abort,AxisCAM input timeout)"))
        {
            Ok(())
        } else {
            Err(format!("line {no}: invalid control block"))
        };
        if let Err(reason) = result {
            let g = mapping
                .iter()
                .find(|g| g["last_line"].as_u64().unwrap() >= no as u64)
                .unwrap();
            let name = g["op"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or("program");
            return Err(format!(
                "{reason} (operation {name}, source {})",
                g["source"]
            ));
        }
    }
    if let (Some(out), Some(decoded)) = (rotary_groups, decoded) {
        for (group, trace_index) in p.mapping.iter().zip(&p.trace_indices) {
            if let Some(trace_index) = trace_index {
                let start = group["first_line"].as_u64().unwrap() as usize - 1;
                let end = group["last_line"].as_u64().unwrap() as usize;
                let rows: Vec<_> = (start..end).filter(|&i| !decoded[i].is_empty()).collect();
                out.push(json!({
                    "trace_index": trace_index,
                    "rows": rows.iter().map(|&i| &decoded[i]).collect::<Vec<_>>(),
                    "line_numbers": rows.iter().map(|&i| positions[i]).collect::<Vec<_>>(),
                }));
            }
        }
    }
    Ok(
        json!({"verification":"part_machine_word_readback","lines":nc.lines().count(),"source_map":mapping}),
    )
}
pub fn post(part: &Value) -> Result<Value> {
    let p = checked_program(part)?;
    let nc = p.lines.join("\n") + "\n";
    let dialect = &part["operations"][0]["job"]["post"];
    let profiles: Value = serde_json::from_str(include_str!("../../data/posts.json")).unwrap();
    let mut read = readback(&p, &nc, None)?;
    if controller_tcp(part) && p.enables_rtcp() {
        read["tcp"] = part["machine"]["tcp"].clone();
    }
    Ok(json!({"post":dialect,"extension":profiles[dialect.as_str().unwrap()]["extension"],
              "verification":"virtual_part_program","readback":read,"nc":nc}))
}
pub fn verify(part: &Value, nc: &str) -> Result<Value> {
    if controller_tcp(part) {
        let mut planned = methods::progress_span(0.0, 0.6, || plan(part))?;
        let (verification, trace) = methods::progress_span(0.6, 0.8, || read_motion(part, &planned, Some(nc), true))?;
        planned["trace"] = trace;
        check_enclosure(part, &planned)?;
        return Ok(verification);
    }
    readback(&checked_program(part)?, nc, None)
}
fn read_motion(part: &Value, plan: &Value, nc: Option<&str>, verify_access: bool) -> Result<(Value, Value)> {
    let p = program(call(
        "part_blocks", [part.clone(), plan["operations"].clone(), plan["trace"].clone()],
    )?)?;
    read_program_motion(part, plan, &p, nc, verify_access)
}
fn read_program_motion(part: &Value, plan: &Value, p: &Program, nc: Option<&str>,
                       verify_access: bool) -> Result<(Value, Value)> {
    let generated;
    let nc = match nc {
        Some(text) => text,
        None => {
            generated = p.lines.join("\n") + "\n";
            &generated
        }
    };
    let mut groups = Vec::new();
    let mut verification = readback(p, nc, Some(&mut groups))?;
    let trace = call("rotary_nc_trace", [part.clone(), plan["trace"].clone(), json!(groups)])?;
    if part["scene_objects"].as_array().is_some_and(|objects| !objects.is_empty()) {
        call("verify_rotary_fixture_nc", [part.clone(), plan["operations"].clone(), trace.clone()])?;
    }
    if controller_tcp(part) {
        if verify_access {
            call("verify_native_rtcp_links", [part.clone(), plan["operations"].clone(), trace.clone()])?;
        }
        if p.enables_rtcp() {
            verification["tcp"] = part["machine"]["tcp"].clone();
        }
    }
    Ok((verification, trace))
}

pub(crate) fn milling_stock_before(part: &Value, reports: Value, conservative: bool) -> Result<Value> {
    let plan = plan_trace(part, reports)?;
    let (_, trace) = read_motion(part, &plan, None, false)?;
    let mut stock = crate::milling_stock::replay(part, &plan["operations"], &trace, conservative)?;
    Ok(stock["remaining"].take())
}

pub fn replay_nc(part: &Value, nc: Option<&str>) -> Result<Value> {
    let mut plan = methods::progress_span(0.0, 0.4, || plan(part))?;
    let posts: &[&str] = match part["machine"]["model"].as_str() {
        Some("xyz") => &["linuxcnc", "fanuc", "mitsubishi", "siemens", "grbl"],
        Some("xyza" | "xyzac") => &["linuxcnc", "fanuc", "mitsubishi", "siemens"],
        Some("xyzc") => &["linuxcnc"],
        _ => &[],
    };
    if !plan["operations"].as_array().unwrap().iter()
        .all(|op| op["job"]["post"].as_str().is_some_and(|post| posts.contains(&post)))
    {
        return Err("NC replay requires a supported virtual XYZ, XYZA, XYZAC or XYZC post".into());
    }
    let (simulation, verification) = methods::progress_span(0.4, 0.6, || -> Result<(Value, Value)> {
        Ok(if controller_tcp(part) {
            let (verification, trace) = read_motion(part, &plan, nc, true)?;
            plan["trace"] = trace;
            (check_enclosure(part, &plan)?, verification)
        } else {
            let simulation = check_enclosure(part, &plan)?;
            let (verification, trace) = read_motion(part, &plan, nc, true)?;
            plan["trace"] = trace;
            (simulation, verification)
        })
    })?;
    #[allow(unused_mut)]
    let mut simulation = simulation;
    // A large cached mesh: Z-map stock of the read-back NC against the full design.
    #[cfg(not(target_arch = "wasm32"))]
    if let Some(stock) = methods::progress_span(0.6, 0.8, || crate::zmap::verify(part, &plan["operations"], &plan["trace"]))? {
        simulation["mesh_stock"] = stock;
    }
    let duration = plan["trace"].as_array().and_then(|rows| rows.last())
        .ok_or("empty rotary NC trace")?["elapsed_motion_s"].clone();
    let mut result = json!({"plan":plan,"simulation":simulation,"readback":verification,"elapsed_motion_s":duration});
    if part["machine"]["model"] == "xyzc" && !part["machine"]["turn_blank"].is_null() {
        methods::report_progress("chuck-stock", 0., 1.);
        let replay = methods::progress_span(0.8, 1.0, || crate::live_stock::replay(part, &result["plan"]["operations"], &result["plan"]["trace"]));
        match replay {
            Ok(Some(stock)) => result["chuck_replay"] = stock,
            Ok(None) => (),
            Err(error) => result["chuck_replay_error"] = json!(error),
        }
        methods::report_progress("chuck-stock", 1., 1.);
    } else if matches!(part["machine"]["model"].as_str(), Some("xyza" | "xyzac"))
        || (part["machine"]["model"] == "xyz" && (part.get("milling_stock").is_some()
            || part["inspection_stock"].get("min_mm").is_some()
            || part["operations"].as_array().unwrap().iter().any(|op| op["voxel_rest_source"] == "in_process")))
    {
        methods::report_progress("milling-stock", 0., 1.);
        let replay = methods::progress_span(0.8, 1.0, || crate::milling_stock::replay(part, &result["plan"]["operations"], &result["plan"]["trace"], false));
        match replay {
            Ok(stock) => result["milling_replay"] = stock,
            Err(error) => result["milling_replay_error"] = json!(error),
        }
        methods::report_progress("milling-stock", 1., 1.);
    }
    Ok(result)
}
pub fn calibrate(data: &Value) -> Result<Value> {
    validate(
        &serde_json::from_str(include_str!("../../schemas/calibration.schema.json")).unwrap(),
        data,
        "$",
    )?;
    call("calibrate", [data.clone()])
}
