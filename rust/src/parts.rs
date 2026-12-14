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
    if matches!(part["machine"]["model"].as_str(), Some("xz" | "xzc")) {
        call("check_lathe_axes", [part["machine"].clone(), trace.clone()])?;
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
    if controller_tcp(part) || lathe(part) {
        let (_, trace) = read_motion(part, &planned, None, true)?;
        planned["trace"] = trace;
    }
    Ok(planned)
}
fn lathe(part: &Value) -> bool {
    matches!(part["machine"]["model"].as_str(), Some("xz" | "xzc" | "xyzc"))
}
fn checked_program(part: &Value) -> Result<Program> {
    let mut p = methods::progress_span(0.0, 0.6, || plan(part))?;
    let tcp = controller_tcp(part) || lathe(part);
    if !tcp {
        methods::progress_span(0.6, 0.8, || check_enclosure(part, &p))?;
    }
    let nc = methods::progress_span(0.8, 0.95, || -> Result<Program> {
        program(call("part_blocks", [part.clone(), p["operations"].clone(), p["trace"].clone()])?, &part["machine"]["macros"])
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
    /// The machine's OEM actions (A13), to name the action a deviating line belongs to.
    macros: Vec<Value>,
}
impl Program {
    fn enables_rtcp(&self) -> bool {
        self.lines.iter().any(|line| {
            line == "M428" || line == "TRAORI" || line.starts_with("G43.4 ")
        })
    }
}

fn is_siemens_transformation_word(word: &str) -> bool {
    matches!(word, "TRAORI" | "TRAFOOF" | "ORIWKS" | "ORIAXESFR" | "DIAMOF")
}

fn program(groups: Value, macros: &Value) -> Result<Program> {
    let mut p = Program {
        lines: vec![],
        words: vec![],
        is_word: vec![],
        mapping: vec![],
        trace_indices: vec![],
        macros: macros.as_array().cloned().unwrap_or_default(),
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
            } else if row[0][0] == "JCAM_WAIT" {
                p.lines.push(format!("JCAM_WAIT P{:.0} L{:.0} Q{:.7}",
                    row[1][1].as_f64().ok_or("invalid PLC input")?,
                    row[2][1].as_f64().ok_or("invalid PLC level")?,
                    row[3][1].as_f64().ok_or("invalid PLC timeout")?));
                p.words.push(row.clone());
                p.is_word.push(true);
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
/// The M code of a block that is one M word, possibly with a P argument.
fn m_code(line: &str) -> Option<i64> {
    let mut words = line.split_whitespace();
    let code = words.next()?.strip_prefix(['M', 'm'])?.parse::<f64>().ok()?;
    if words.all(|w| w.starts_with(['P', 'p'])) && code.fract() == 0.0 {
        Some(code as i64)
    } else {
        None
    }
}

/// Every M word of a block, in order (comments in parentheses are skipped).
fn m_words(line: &str) -> Vec<i64> {
    let mut code = String::new();
    let mut depth = 0;
    for c in line.chars() {
        match c {
            '(' => depth += 1,
            ')' => depth -= 1,
            _ => {}
        }
        if depth == 0 {
            code.push(c);
        }
    }
    let mut out = Vec::new();
    let mut rest = code.as_str();
    while let Some(at) = rest.find(['M', 'm']) {
        rest = &rest[at + 1..];
        let digits: String = rest.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
        if let Ok(v) = digits.parse::<f64>() {
            if v.fract() == 0.0 {
                out.push(v as i64);
            }
        }
    }
    out
}

/// Resources an OEM action holds that exclude others (A13, A10): while engage_c holds the C axis
/// for positioning, the work spindle may not turn, and engage_c may not run while it turns.
fn exclusive_conflict(p: &Program, lines: &[&str], positions: &[usize]) -> Option<String> {
    let code = |id: &str| p.macros.iter().find(|m| m["id"] == id).and_then(|m| m["code"].as_i64());
    let (engage, release) = (code("engage_c")?, code("release_c")?);
    let (mut held, mut turning): (Option<usize>, Option<(i64, usize)>) = (None, None);
    for (i, line) in lines.iter().enumerate() {
        let no = positions[i];
        for m in m_words(line) {
            match m {
                3 | 4 => {
                    if let Some(at) = held {
                        return Some(format!(
                            "line {no}: M{m} turns the work spindle while action engage_c (M{engage}) at line {at} holds the C axis; the work spindle and C positioning are mutually exclusive"
                        ));
                    }
                    turning = Some((m, no));
                }
                5 | 2 | 30 => turning = None,
                _ if m == engage => {
                    if let Some((s, at)) = turning {
                        return Some(format!(
                            "line {no}: action engage_c (M{engage}) engages the C axis while the work spindle turns (M{s} at line {at}); the work spindle and C positioning are mutually exclusive"
                        ));
                    }
                    held = Some(no);
                }
                _ if m == release => held = None,
                _ => {}
            }
        }
    }
    None
}

/// Names a deviation in the machine's OEM action sequence (A13): the first line where the NC
/// leaves the posted program, if the posted line there is an action call, its completion wait
/// or the timeout abort that keeps dependent blocks from running.
fn action_deviation(p: &Program, lines: &[&str], positions: &[usize]) -> Option<String> {
    let at = (0..p.lines.len()).find(|&i| {
        lines.get(i).is_none_or(|got| {
            !(got.eq_ignore_ascii_case(&p.lines[i])
                || (p.lines[i] == "(abort,Open-JCAM input timeout)" && got.eq_ignore_ascii_case("(abort,AxisCAM input timeout)")))
        })
    })?;
    let reason = action_reason(p, lines, positions, at)?;
    // The operation and source of the posted line, as the word readback names them.
    let g = p.mapping.iter().find(|g| g["last_line"].as_u64().is_some_and(|last| last as usize > at))?;
    let name = g["op"].as_str().filter(|s| !s.is_empty()).unwrap_or("program");
    Some(format!("{reason} (operation {name}, source {})", g["source"]))
}

fn action_reason(p: &Program, lines: &[&str], positions: &[usize], at: usize) -> Option<String> {
    let no = positions.get(at).copied().unwrap_or_else(|| positions.last().map_or(1, |n| n + 1));
    let action = |code: i64| p.macros.iter().find(|m| m["code"].as_i64() == Some(code));
    let name = |m: &Value| format!("{} (M{})", m["id"].as_str().unwrap_or("?"), m["code"]);
    // The action call this line belongs to: the nearest posted action call at or before it.
    let owner = (0..=at).rev().take(5).find_map(|i| m_code(&p.lines[i]).and_then(action).map(|m| (i, m)));
    let got = lines.get(at).copied();
    let want = p.lines[at].as_str();
    if let Some(expected) = m_code(want).and_then(action) {
        // The line after the call in its place: the call was removed.
        let removed = got.is_some_and(|line| p.lines.get(at + 1).is_some_and(|next| line.eq_ignore_ascii_case(next)));
        let found = if removed { None } else { got.and_then(|line| m_words(line).first().copied()) };
        if found == expected["code"].as_i64() {
            // The right action with another argument: the word readback names it.
            return None;
        }
        return Some(match found {
            Some(code) if code < 100 => format!(
                "line {no}: M{code} is a core code where action {} is expected; OEM actions cannot override core codes",
                name(expected)
            ),
            Some(code) => match action(code) {
                Some(other) => format!("line {no}: action {} where action {} is expected", name(other), name(expected)),
                None => format!("line {no}: M{code} is not a configured machine action; action {} is expected", name(expected)),
            },
            None => format!("line {no}: action {} is missing", name(expected)),
        });
    }
    let (call, m) = owner?;
    let call_no = positions.get(call).copied().unwrap_or(call + 1);
    if want.to_ascii_uppercase().starts_with("M66 ") {
        return Some(format!(
            "line {no}: the completion wait {want} of action {} at line {call_no} is missing or altered; blocks that depend on the signal would run without it",
            name(m)
        ));
    }
    if want.starts_with('o') || want.starts_with("(abort") {
        return Some(format!(
            "line {no}: the timeout abort after the wait of action {} at line {call_no} is missing or altered; blocks that depend on the signal would run after a timeout",
            name(m)
        ));
    }
    None
}

fn readback(p: &Program, nc: &str, rotary_groups: Option<&mut Vec<Value>>) -> Result<Value> {
    let lines: Vec<_> = nc
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let numbered: Vec<_> = nc
        .lines()
        .enumerate()
        .filter(|(_, s)| !s.trim().is_empty())
        .map(|(i, _)| i + 1)
        .collect();
    if let Some(reason) = exclusive_conflict(p, &lines, &numbered).or_else(|| action_deviation(p, &lines, &numbered)) {
        return Err(reason);
    }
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
            if row[0][0] == "JCAM_WAIT" {
                if !line.eq_ignore_ascii_case(&p.lines[i]) {
                    Err(format!("line {no}: invalid virtual PLC wait"))
                } else {
                    if let Some(rows) = decoded.as_mut() {
                        rows[i] = row.as_array().unwrap().clone();
                    }
                    Ok(())
                }
            } else if is_siemens_transformation_word(&p.lines[i]) {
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
    if controller_tcp(part) || lathe(part) {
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
    )?, &part["machine"]["macros"])?;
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
    if controller_tcp(part) || lathe(part) {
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
    replay_resolution(part, nc, false)
}

pub(crate) fn replay_resolution(part: &Value, nc: Option<&str>, preview: bool) -> Result<Value> {
    let mut plan = methods::progress_span(0.0, 0.4, || plan(part))?;
    let posts: &[&str] = match part["machine"]["model"].as_str() {
        Some("xyz") => &["linuxcnc", "fanuc", "mitsubishi", "siemens", "grbl"],
        Some("xyza" | "xyzac" | "xz" | "xzc" | "xyzc") => &["linuxcnc", "fanuc", "mitsubishi", "siemens"],
        _ => &[],
    };
    if !plan["operations"].as_array().unwrap().iter()
        .all(|op| op["job"]["post"].as_str().is_some_and(|post| posts.contains(&post)))
    {
        return Err("NC replay requires a supported virtual XYZ, XYZA, XYZAC or XYZC post".into());
    }
    let (simulation, verification) = methods::progress_span(0.4, 0.6, || -> Result<(Value, Value)> {
        Ok(if controller_tcp(part) || lathe(part) {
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
    if lathe(part) && !part["machine"]["turn_blank"].is_null() {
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
        let replay = methods::progress_span(0.8, 1.0, || {
            let p = &result["plan"];
            if preview {
                crate::milling_stock::inspection_replay(part, &p["operations"], &p["trace"])
            } else {
                crate::milling_stock::replay(part, &p["operations"], &p["trace"], false)
            }
        });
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
