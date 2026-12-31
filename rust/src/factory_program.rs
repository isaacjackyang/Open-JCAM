//! Independent NC files for a single plate. Planning and tool life use the
//! whole workpiece. Each verified trace cuts the previous material snapshot.
//! The same traces are replayed together, including rapid moves, as a cross-check.
use crate::{
    factory_guard, factory_scan, inspection, live_stock, milling_stock, parts, stl::sha256_hex,
    Result,
};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

fn rows(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn digest(v: &Value) -> String {
    sha256_hex(v.to_string().as_bytes())
}
fn number(v: &Value) -> Result<f64> {
    v.as_f64().ok_or_else(|| "缺少有效的尺寸資料。".to_string())
}
fn tool_for<'a>(p: &'a Value, op: &Value) -> Result<&'a Value> {
    rows(&p["tools"])
        .iter()
        .find(|t| t["id"] == op["tool"])
        .ok_or_else(|| "找不到刀具。".into())
}
fn same_vector(a: &Value, b: &Value) -> bool {
    (0..3).all(|i| {
        a[i].as_f64()
            .zip(b[i].as_f64())
            .is_some_and(|(u, v)| (u - v).abs() < 1e-5)
    })
}

// A rectangular profile requires four unbroken vertical stock-reference faces.
// Merely fitting a box around a curved or notched model is not evidence.
fn check_box(p: &Value, b: &Value, gaps: &mut BTreeSet<String>, draft: bool) -> Result<f64> {
    let [w, h, t, a, grip] = [
        number(&b["width"])?,
        number(&b["height"])?,
        number(&b["thickness"])?,
        number(&b["allowance"])?,
        number(&b["grip"])?,
    ];
    if b["kind"] != "box"
        || p["setups"][0]["id"] != "A"
        || p["setups"][1]["id"] != "B"
        || p.get("milling_stock").is_some()
        || a <= 0.
        || grip <= 0.
        || t + a <= 2. * grip + 2.2
        || grip - a + 1.2 <= 0.
    {
        return Err("方料需確認每面餘量、夾持高度、避空與翻面順序。".into());
    }
    let stock = &p["inspection_stock"];
    let cad = &p["cad"];
    let close = |x: f64, y: f64| (x - y).abs() <= 1e-5;
    if !same_vector(&stock["min_mm"], &json!([-a, -a, -t - a]))
        || !same_vector(&stock["max_mm"], &json!([w + a, h + a, a]))
    {
        return Err("方料與六面餘量不符。".into());
    }
    let bounds: [[f64; 3]; 2] =
        serde_json::from_value(cad["bounds_mm"].clone()).map_err(|_| "模型缺少外框。")?;
    for (k, d) in [w, h, t].iter().enumerate() {
        if !close(bounds[1][k] - bounds[0][k], *d) {
            return Err("成品尺寸與模型外框不符。".into());
        }
    }
    for axis in [0, 1] {
        for bound in bounds {
            let mut area = 0.;
            for f in rows(&cad["faces"])
                .iter()
                .filter(|f| f["surface"] == "Part::GeomPlane")
            {
                for tri in rows(&f["triangles_mm"]) {
                    let [u, v, r]: [[f64; 3]; 3] =
                        serde_json::from_value(tri.clone()).map_err(|_| "側面資料不完整。")?;
                    if [u, v, r].iter().all(|pt| close(pt[axis], bound[axis])) {
                        let j = 1 - axis;
                        area += ((v[j] - u[j]) * (r[2] - u[2]) - (v[2] - u[2]) * (r[j] - u[j]))
                            .abs()
                            / 2.;
                    }
                }
            }
            let target = t * if axis == 0 { h } else { w };
            if (area - target).abs() > target * 1e-6 {
                if draft && area > 0. && area < target {
                    gaps.insert("側壁不完整，外形僅粗估至矩形包絡，承靠及剩料未確認。".into());
                    continue;
                }
                return Err("外形非完整矩形側壁，請另排外形與裝夾工序。".into());
            }
        }
    }
    let gap = b["profile_gap_mm"].as_f64().unwrap_or(1.);
    if !(1.0..=10.5).contains(&gap) || t + a <= 2. * grip + 2. * gap + 0.2 {
        return Err("外形避空與翻面夾持區不符。".into());
    }
    let first = t + a - grip - gap;
    for (index, depth) in [first, t - first + 0.2].into_iter().enumerate() {
        let id = &p["setups"][index]["id"];
        let mut ops = rows(&p["operations"])
            .iter()
            .filter(|op| &op["setup"] == id);
        for method in ["face", "rect_profile"] {
            let op = ops.next().ok_or("方料缺少面銑或外形。")?;
            let job = &op["job"];
            let q = &job["parameters"];
            let tool = tool_for(p, op)?;
            let dia = number(&tool["diameter_mm"])?;
            let need = if method == "face" { a } else { depth };
            if job["method"] != method
                || q["floor"] != 0
                || tool["role"] != "flat"
                || tool["corner_radius_mm"].as_f64().unwrap_or(0.) > 0.
                || [
                    "path_edits",
                    "machining_region",
                    "z_range",
                    "safe_plane_mm",
                    "links",
                    "faces",
                    "hole_edges",
                ]
                .iter()
                .any(|k| op.get(*k).is_some())
                || !close(number(&q["depth"])?, need)
                || number(&q["safe"])? < a + 0.001
                || number(&tool["flute_mm"])? < need
            {
                return Err(format!("{id} 面外形工序、刀具或淨空不符。"));
            }
            if method == "face" {
                let x = number(&q["face_origin"][0])?;
                let y = number(&q["face_origin"][1])?;
                if !close(number(&q["stock_top_mm"])?, a)
                    || x > -a
                    || y > -a
                    || x + number(&q["length"])? < w + a
                    || y + number(&q["width"])? < h + a
                    || number(&q["step"])? > dia
                {
                    return Err("面銑範圍未涵蓋毛坯。".into());
                }
            } else if q["offset"] != "outside"
                || q["side"] != 0
                || !close(number(&q["length"])?, w)
                || !close(number(&q["width"])?, h)
                || 2_f64.sqrt() * (dia / 2. - a) <= dia / 2. + 0.05
            {
                return Err("外形尺寸或進刀避空不足。".into());
            }
        }
        if ops.any(|o| matches!(o["job"]["method"].as_str(), Some("face" | "rect_profile"))) {
            return Err("外形工序重複。".into());
        }
    }
    gaps.insert(format!(
        "方料試算預留 {gap} mm 夾持間隙，翻面銑削重疊 0.2 mm。請覆核虎鉗、止擋、基準邊與穿出空間。"
    ));
    Ok(a)
}

fn blocked(input: &Value, name: &str, guard: Value) -> Result<Value> {
    let message = format!(
        "{name} · {}",
        guard["message"].as_str().unwrap_or("防撞檢查未通過。")
    );
    if input["diagnostics"] == true {
        return Ok(json!({"verified":false,"virtual_only":true,"guard":guard,"message":message}));
    }
    Err(message)
}

// Operations must use the same physical holes as the scanner. A different
// opening of a through hole cannot schedule a second drilling on the far side.
fn check_holes(p: &Value, gaps: &mut BTreeSet<String>, allowance: f64) -> Result<()> {
    let scan = factory_scan::scan(&p["cad"])?;
    let mut targets = BTreeMap::new();
    let mut needed = BTreeSet::new();
    for frame in rows(&scan["setups"]) {
        let face = frame["id"].as_str().ok_or("缺少裝夾編號。")?;
        for h in rows(&frame["holes"]) {
            if h["kind"] != "hole" {
                gaps.insert("沉座孔需另排完整工序。".into());
                continue;
            }
            needed.insert(h["id"].as_str().ok_or("缺少孔識別碼。")?);
            targets.insert((face, h["opening"].as_str().ok_or("孔口無效。")?), h);
            if let Some(rev) = h.get("reverse") {
                targets.insert(("B", rev["opening"].as_str().ok_or("反面孔口無效。")?), rev);
            }
        }
        if !rows(&frame["pockets"]).is_empty() {
            gaps.insert("口袋或台階需另排工序。".into());
        }
    }
    if !rows(&scan["unresolved"]).is_empty() {
        gaps.insert("仍有未判定的加工特徵。".into());
    }
    let mut drilled = BTreeSet::new();
    let mut pilots = BTreeMap::new();
    let mut spots = BTreeSet::new();
    for setup in rows(&p["setups"]) {
        let face = setup["id"].as_str().ok_or("裝夾編號無效。")?;
        let matched = rows(&scan["setups"])
            .iter()
            .find(|s| s["id"] == face)
            .ok_or("限正面 A 與背面 B。")?;
        if setup["escape"] != "Z"
            || !same_vector(&setup["model_origin_mm"], &matched["model_origin_mm"])
            || !(0..3).all(|i| same_vector(&setup["model_axes"][i], &matched["model_axes"][i]))
        {
            return Err(format!("{face} 面的模型原點或朝向已變更，請重新辨識。"));
        }
        for op in rows(&p["operations"]).iter().filter(|o| o["setup"] == face) {
            let key = op["id"].as_str().ok_or("缺少工序編號。")?;
            let method = op["job"]["method"].as_str().ok_or("缺少孔工法。")?;
            if allowance > 0. && matches!(method, "face" | "rect_profile") {
                continue;
            }
            let tool = tool_for(p, op)?;
            let params = &op["job"]["parameters"];
            let dia = number(&tool["diameter_mm"])?;
            let depth = number(&params["depth"])?;
            if rows(&op["hole_edges"]).is_empty()
                || [
                    "path_edits",
                    "machining_region",
                    "z_range",
                    "links",
                    "safe_plane_mm",
                ]
                .iter()
                .any(|k| op.get(*k).is_some())
            {
                return Err(format!("{key} 僅限未編修的 STEP 直孔工序。"));
            }
            for edge in rows(&op["hole_edges"]) {
                let edge = edge.as_str().ok_or("孔邊識別碼無效。")?;
                let hole = targets
                    .get(&(face, edge))
                    .ok_or_else(|| format!("{key} · {edge} 孔口、孔底或進刀方向不符。"))?;
                let id = hole["id"].as_str().ok_or("缺少孔識別碼。")?;
                let bottom = -number(&hole["bottom"])?;
                let nominal = number(&hole["dia"])?;
                let blind = hole["through"] != true;
                if dia > nominal + 1e-5 || depth > number(&tool["flute_mm"])? + 1e-6 {
                    return Err(format!("{key} · {edge} 刀徑過大或刃長不足。"));
                }
                match method {
                    "spot" if depth <= bottom && !drilled.contains(id) && spots.insert(id) => {}
                    "drill" | "peck" => {
                        if !drilled.insert(id) {
                            return Err(format!("{key} · {id} 重複鑽孔。"));
                        }
                        needed.remove(id);
                        let angle = tool["point_angle_deg"].as_f64().unwrap_or(118.);
                        let cone = dia / 2. / (angle.to_radians() / 2.).tan();
                        let expected = bottom
                            + if blind {
                                0.
                            } else {
                                cone + 0.5 + if face == "A" { allowance } else { 0. }
                            };
                        if (depth - expected).abs() > 0.00051 || depth <= 0. {
                            return Err(format!("{key} · {edge} 鑽尖深度與孔底或穿出長度不符。"));
                        }
                        if blind && cone > 1e-5 {
                            gaps.insert(format!("{key} 平底未完成，鑽尖到深不代表全徑到深。"));
                        }
                        if dia < nominal - 1e-5 {
                            if op.get("pilot_dia_mm").is_none() {
                                return Err(format!("{key} 未指定底孔。"));
                            }
                            pilots.insert(edge, depth - cone);
                        }
                    }
                    "tap" => {
                        let full = pilots
                            .remove(edge)
                            .ok_or_else(|| format!("{key} · {edge} 缺少同面底孔。"))?;
                        if op["job"]["post"] != "linuxcnc"
                            || (dia - nominal).abs() > 1e-5
                            || tool["cutter_type"] != "tap"
                            || !matches!(params["hand"].as_str(), Some("right" | "left"))
                            || params["hand"] != tool["handedness"].as_str().unwrap_or("right")
                            || depth > bottom + 1e-5
                            || (blind && depth >= full)
                            || number(&params["pitch"])? <= 0.
                        {
                            return Err(format!(
                                "{key} · {edge} 攻牙後處理、牙規、旋向或全徑底孔深度不符。"
                            ));
                        }
                        if tool.get("handedness").is_none() {
                            gaps.insert(format!("{key} 絲攻旋向未標示。"));
                        }
                        gaps.insert(format!("{key} 絲攻導牙、退出空間與有效牙深尚需覆核。"));
                    }
                    _ => return Err(format!("{key} 不支援此工法、深度或加工順序。")),
                }
            }
        }
    }
    if !pilots.is_empty() {
        return Err("底孔缺少同面攻牙工序。".into());
    }
    if !needed.is_empty() {
        gaps.insert(format!("尚有 {} 個孔沒有鑽孔工序。", needed.len()));
    }
    Ok(())
}

fn snapshot_volume(snapshot: &Value) -> Result<f64> {
    let mut cell = 1.;
    for i in 0..3 {
        cell *= (number(&snapshot["bounds_mm"][1][i])? - number(&snapshot["bounds_mm"][0][i])?)
            / number(&snapshot["shape"][i])?;
    }
    let mut cells = 0.;
    for range in rows(&snapshot["occupied"]).chunks_exact(2) {
        cells += number(&range[1])? - number(&range[0])?;
    }
    Ok(cell * cells)
}

// Keep the blank box in local coordinates even though the sampled material
// stays in its original frame. Fixtures and spindle checks use the local box.
fn local_stock(single: &mut Value, snapshot: &Value) -> Result<()> {
    let change = live_stock::frame(snapshot, &single["setups"][0]);
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for corner in 0..8 {
        let mut point = [0.; 3];
        for (i, x) in point.iter_mut().enumerate() {
            *x = number(&snapshot["bounds_mm"][(corner >> i) & 1][i])?;
        }
        let v = live_stock::convert(&change, point, false);
        for i in 0..3 {
            lo[i] = lo[i].min(v[i]);
            hi[i] = hi[i].max(v[i]);
        }
    }
    single["inspection_stock"]["min_mm"] = json!(lo);
    single["inspection_stock"]["max_mm"] = json!(hi);
    Ok(())
}

// The general inspector reports mesh checks only for XYZ plans. Drilling
// cycles can instead have a complete non-cutting assembly sweep against the
// enclosing stock box. Record the actual checked bands, never infer coverage
// from the absence of a collision, and leave every other gap unchanged.
fn include_stock_checks(scope: &mut Value, guard: &Value, actual: &[Value]) {
    let checks = &guard["stock_checks"];
    let Some(ops) = scope["operations"].as_array_mut() else {
        return;
    };
    if ops.is_empty()
        || ops.len() != actual.len()
        || guard["shank_assumed"] != false
        || !actual
            .iter()
            .all(|op| ops.iter().any(|r| r["op"] == op["id"]))
    {
        return;
    }
    for op in ops.iter_mut() {
        let Some(id) = op["op"].as_str() else { return };
        let bands = &checks[id];
        if !rows(bands).iter().any(|b| b == "holder") {
            return;
        }
        if rows(&op["workpiece_envelopes"]).is_empty() {
            op["workpiece_envelopes"] = bands.clone();
            op["envelope_source"] = json!("factory_stock_box");
        }
    }
    if let Some(gaps) = scope["not_checked"].as_array_mut() {
        gaps.retain(|g| g != "workpiece_envelopes");
    }
}

fn scope_issues(name: &str, scope: &Value, coverage: &Value, gaps: &mut BTreeSet<String>) -> bool {
    let mut machine_near = false;
    for key in rows(&scope["not_checked"]) {
        let what = match key.as_str().unwrap_or("") {
            "machine_pairs" => "機件碰撞配對",
            "unpaired_components" => "未配對機件",
            "spindle_head" => "主軸頭",
            "spindle_target" => "主軸檢查目標",
            "travel" => "機台行程",
            "workpiece_envelopes" => "刀具組件與工件干涉",
            "incomplete_pairs" => "遺漏配對",
            "excluded_pairs" => "排除配對",
            "unsupported_machine_actions" => "換刀與 PLC 時序",
            other => other,
        };
        gaps.insert(format!("{name} 未完整檢查 · {what}"));
    }
    for near in [
        &coverage["near"],
        &coverage["machine_audit"]["tool_changer"]["near"],
        &coverage["spindle"]["near"],
    ] {
        if let Some(hit) = near.get(0) {
            machine_near = true;
            gaps.insert(format!("{name} 近接待覆核 · {hit}"));
        }
    }
    machine_near
}

/// Input contains the ordered master "project", optional display groups by
/// operation ID, virtual/inferred resources and, on re-check, the original
/// "programs" array. A fresh NC or snapshot is never accepted as the old one.
pub fn run(input: &Value) -> Result<Value> {
    if input.get("extensions").is_some() {
        return Err("補充工序須另作整件模擬。".into());
    }
    run_program(input, false)
}

/// A distinct virtual-only contract. Additional paths have no authority to
/// certify their geometric intent, even after a byte-identical NC readback.
pub fn compose(input: &Value) -> Result<Value> {
    run_program(input, true)
}

fn lateral(p: &Value, s: &Value) -> Result<()> {
    let [[x, y, z], [u, v, _]]: [[f64; 3]; 2] =
        serde_json::from_value(p["cad"]["bounds_mm"].clone()).map_err(|_| "模型缺少外框。")?;
    let (origin, axes, wcs) = match s["id"].as_str() {
        Some("XP") => ([u, y, z], [[0, 1, 0], [0, 0, 1], [1, 0, 0]], 56),
        Some("XN") => ([x, v, z], [[0, -1, 0], [0, 0, 1], [-1, 0, 0]], 57),
        Some("YP") => ([u, v, z], [[-1, 0, 0], [0, 0, 1], [0, 1, 0]], 58),
        Some("YN") => ([x, y, z], [[1, 0, 0], [0, 0, 1], [0, -1, 0]], 59),
        _ => return Err("未知的側向裝夾。".into()),
    };
    if s["wcs"] != wcs
        || s["escape"] != "Z"
        || !same_vector(&s["model_origin_mm"], &json!(origin))
        || !(0..3).all(|i| same_vector(&s["model_axes"][i], &json!(axes[i])))
    {
        return Err("側面原點、工作座標或裝夾方向已變更。".into());
    }
    Ok(())
}

fn check_extensions(input: &Value, gaps: &mut BTreeSet<String>, allowance: f64) -> Result<()> {
    let p = &input["project"];
    let ext = input["extensions"].as_array().ok_or("缺少補充工序表。")?;
    if ext.len() > 128 {
        return Err("補充工序過多。".into());
    }
    let mut base = p.clone();
    let mut sides = false;
    for s in rows(&p["setups"]) {
        if matches!(s["id"].as_str(), Some("A" | "B")) {
            if sides {
                return Err("側向裝夾須接在正反面之後。".into());
            }
        } else {
            lateral(p, s)?;
            sides = true;
        }
    }
    base["setups"]
        .as_array_mut()
        .ok_or("缺少裝夾。")?
        .retain(|s| matches!(s["id"].as_str(), Some("A" | "B")));
    let mut seen = BTreeMap::new();
    let mut originals = Vec::new();
    for op in rows(&p["operations"]) {
        let id = op["id"].as_str().ok_or("工序缺少編號。")?;
        if !id.starts_with("P9-") {
            if !matches!(op["setup"].as_str(), Some("A" | "B"))
                || seen.values().any(|s: &&Value| **s == op["setup"])
            {
                return Err("主工序須依裝夾順序先於補充工序。".into());
            }
            originals.push(op.clone());
            continue;
        }
        let e = ext.get(seen.len()).ok_or("補充工序缺少對應資料。")?;
        let method = op["job"]["method"].as_str().ok_or("工法無效。")?;
        let deps = e["dependsOn"].as_array().ok_or("補充工序缺少順序資料。")?;
        if e["id"] != id
            || e["side"] != op["setup"]
            || e["tool"] != op["tool"]
            || e["method"] != method
            || ["stage", "feature"]
                .iter()
                .any(|k| e[*k].as_str().is_none_or(|s| s.trim().is_empty()))
            || deps
                .iter()
                .any(|d| d.as_str().and_then(|k| seen.get(k).copied()) != Some(&op["setup"]))
            || !matches!(
                method,
                "adaptive_pocket"
                    | "poly_pocket"
                    | "rest_flat"
                    | "poly_profile"
                    | "drill"
                    | "peck"
                    | "counterbore"
                    | "helix_bore"
                    | "chamfer"
                    | "deburr"
                    | "mesh_rough"
                    | "mesh_steep_shallow"
            )
            || op.as_object().is_none_or(|m| {
                m.keys()
                    .any(|k| !matches!(k.as_str(), "id" | "setup" | "job" | "tool"))
            })
            || seen.insert(id, &op["setup"]).is_some()
        {
            return Err(format!("{id} 補充工序、刀具或前置順序不符。"));
        }
        let t = tool_for(p, op)?;
        let q = &op["job"]["parameters"];
        if q["dia"]
            .as_f64()
            .zip(t["diameter_mm"].as_f64())
            .is_some_and(|(a, b)| (a - b).abs() > 1e-5)
            || q["depth"]
                .as_f64()
                .zip(t["flute_mm"].as_f64())
                .is_some_and(|(a, b)| a > b + 1e-6)
        {
            return Err(format!("{id} 刀徑或切削長度不符。"));
        }
    }
    if seen.len() != ext.len() {
        return Err("補充工序表與實際刀路數不符。".into());
    }
    base["operations"] = Value::Array(originals);
    check_holes(&base, gaps, allowance)?;
    if !ext.is_empty() {
        gaps.insert("補充工序已列入回讀，特徵、尺寸及加工意圖仍須逐項覆核。".into());
        if gaps.remove("沉座孔需另排完整工序。") {
            gaps.insert("沉座孔各階深度及孔底待核對。".into());
        }
        if gaps.remove("口袋或台階需另排工序。") {
            gaps.insert("口袋或台階的加工範圍及殘料待核對。".into());
        }
    }
    Ok(())
}

fn run_program(input: &Value, draft: bool) -> Result<Value> {
    let p = &input["project"];
    let setups = rows(&p["setups"]);
    if p["kind"] != "part"
        || p["machine"]["model"] != "xyz"
        || p.get("dual_channels").is_some()
        || setups.is_empty()
        || setups.len() > if draft { 6 } else { 2 }
    {
        return Err("整件孔加工限一或兩次裝夾的三軸銑床。".into());
    }
    if p.get("milling_stock").is_none() && p["inspection_stock"]["min_mm"].is_null() {
        return Err("請指定毛坯範圍或既有三維剩料。".into());
    }
    let supplied = input.get("programs");
    if supplied.is_some_and(|v| rows(v).len() != setups.len()) {
        return Err("程式數與裝夾數不符。".into());
    }
    // Validate the master as a single reservation: finite tool life is shared.
    let planned = parts::plan(p)?;
    let mut gaps = BTreeSet::new();
    let allowance = if input["blank"].is_null() {
        0.
    } else {
        check_box(p, &input["blank"], &mut gaps, draft)?
    };
    if draft {
        check_extensions(input, &mut gaps, allowance)?;
    } else {
        check_holes(p, &mut gaps, allowance)?;
    }
    let tools = rows(&input["virtual_tools"]);
    if !tools.is_empty() {
        gaps.insert(format!(
            "僅供試算，虛擬刀具 {}。",
            tools
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join("、")
        ));
    }
    if p.get("tool_library_name").is_none() {
        gaps.insert("未綁定實刀庫與實測刀柄。".into());
    }
    if p.get("machine_profile_name").is_none() {
        gaps.insert("尚未核對機台與後處理設定。".into());
    }
    if input["inferred_stock"] == true {
        gaps.insert("毛坯依模型外框試算，實際尺寸及留量未確認。".into());
    }
    for face in rows(&input["inferred_setups"]) {
        if let Some(id) = face.as_str() {
            gaps.insert(format!("{id} 面原點或工作座標尚未核對。"));
        }
    }
    let fixtures: Vec<_> = rows(&p["scene_objects"])
        .iter()
        .filter(|v| v["role"] == "fixture")
        .map(|v| &v["id"])
        .collect();
    if fixtures.is_empty()
        && rows(&p["machine"]["fixture_clearance_bodies"]).is_empty()
        && input["blank"]["support"].is_null()
        && rows(&input["guard"]["clamps"]).is_empty()
    {
        gaps.insert("未設定裝夾治具，穿出空間與夾持未檢查。".into());
    }
    let mut previous = p.get("milling_stock").cloned();
    let mut revision = digest(&json!([
        p,
        input["groups"],
        input["virtual_tools"],
        input["inferred_setups"],
        input["inferred_stock"],
        input["blank"],
        input["guard"],
        "fixture-sweep-v1",
        crate::methods::program_sha256()
    ]));
    if draft {
        revision = digest(&json!(["compose-v1", revision, input["extensions"]]));
    }
    let mut programs = Vec::new();
    let mut trace = Vec::new();
    let mut reports = Vec::new();
    let mut start = 0;
    for (i, setup) in setups.iter().enumerate() {
        let name = format!("OP{}", 10 * (i + 1));
        let mut single = p.clone();
        let end = start
            + rows(&p["operations"])[start..]
                .iter()
                .take_while(|o| o["setup"] == setup["id"])
                .count();
        if start == end || i + 1 == setups.len() && end != rows(&p["operations"]).len() {
            return Err(format!("{name} 工序必須依裝夾順序排列。"));
        }
        single["setups"] = json!([setup]);
        single["operations"] = json!(&rows(&p["operations"])[start..end]);
        if let Some(stock) = previous.take() {
            local_stock(&mut single, &stock)?;
            single["milling_stock"] = stock;
        }
        let text = match parts::post(&single) {
            Ok(mut result) => result["nc"].take(),
            Err(e) => {
                if input["diagnostics"] == true {
                    if let Ok(report) = factory_guard::prepost(input, &single, &e) {
                        return blocked(input, &name, report);
                    }
                }
                return Err(format!("{name} · {e}"));
            }
        };
        let nc = text.as_str().ok_or("沒有可核對的 NC。")?;
        if let Some(saved) = supplied {
            if saved[i]["id"] != setup["id"] || saved[i]["nc"] != text {
                return Err(format!("{name} 程式或裝夾已變更，後續工序須重驗。"));
            }
        }
        // A supplied NC always gets the enclosure and controller checks. If
        // the pitch is fixed, enable the exact linear-segment intersection;
        // no viewport override, mesh simplification or cache reuse applies.
        let replay_options = json!({});
        let fixed_grid = single.get("milling_stock").is_some()
            || single["inspection_stock"].get("pitch_mm").is_some();
        let mut replay =
            parts::replay_resolution(&single, Some(nc), fixed_grid.then_some(&replay_options))
                .map_err(|e| format!("{name} · {e}"))?;
        let guard = factory_guard::audit(input, &single, &replay, &mut gaps)?;
        if guard["status"] == "collision" {
            return blocked(input, &name, guard);
        }
        if let Some(error) = replay["milling_replay_error"].as_str() {
            return Err(format!("{name} · {error}"));
        }
        if replay["readback"]["verification"] != "part_machine_word_readback"
            || replay["readback"]["lines"].as_u64() != Some(nc.lines().count() as u64)
        {
            return Err(format!("{name} NC 回讀不完整。"));
        }
        let summary = inspection::summarize(&single, None, &replay)?;
        if summary["events"]["count"] != 0 {
            return Err(format!("{name} · {}", summary["events"]["first"]));
        }
        let mut scope = summary["scope"].clone();
        let coverage = &replay["simulation"]["coverage"];
        let mut ops = Vec::new();
        let actual = rows(&replay["plan"]["operations"]);
        include_stock_checks(&mut scope, &guard, actual);
        let machine_near = scope_issues(&name, &scope, coverage, &mut gaps);
        if actual.len() != end - start {
            return Err(format!("{name} 工序數與計畫不符。"));
        }
        for (j, r) in actual.iter().enumerate() {
            let key = r["id"].as_str().ok_or("工序識別碼無效。")?;
            let expected = &planned["operations"][start + j];
            let t = tool_for(p, r)?;
            if r["tool"] != expected["tool"]
                || r["id"] != expected["id"]
                || r["tool"] != p["operations"][start + j]["tool"]
            {
                return Err(format!("{name} · {key} 刀具壽命或替代刀與整件計畫不符。"));
            }
            if r["plan"]["fixture_routing"]["skipped_cut_spans"]
                .as_f64()
                .unwrap_or(0.)
                > 0.
            {
                return Err(format!("{name} · {key} 治具遮蔽切削，孔加工未完成。"));
            }
            if !["holder_diameter_mm", "holder_length_mm", "stickout_mm"]
                .iter()
                .all(|key| t[*key].as_f64().is_some_and(|d| d > 0.))
            {
                gaps.insert(format!("{name} · {key} 刀柄或伸出量未定義。"));
            }
            // The reservation emits minutes only when remaining life is
            // tracked. For other tools evaluate the same feed-only recipe.
            let cut_minutes = match expected["cut_minutes"].as_f64() {
                Some(v) => v,
                None => number(&crate::methods::workflow_owned(
                    "life_minutes",
                    vec![
                        p["machine"].clone(),
                        expected.clone(),
                        setup.clone(),
                        t.clone(),
                    ],
                )?)?,
            };
            ops.push(json!({"id":key,"method":r["job"]["method"],"tool":r["tool"],"slot":t["slot"],
                "cut_minutes":cut_minutes,"cutter":t.get("cutter_type").unwrap_or(&t["role"]),
                "diameter":t["diameter_mm"],"group":input["groups"][key],"remaining_min":expected["remaining_after_min"],
                "depth":r["job"]["parameters"]["depth"],"stock_top_mm":r["job"]["parameters"]["stock_top_mm"]}));
        }
        let stock = &replay["milling_replay"];
        let initial = &stock["initial"];
        if single.get("milling_stock").is_some_and(|v| v != initial) {
            return Err(format!("{name} 前序剩料不符。"));
        }
        let remaining = &stock["remaining"];
        let volume = snapshot_volume(remaining)?;
        let initial_volume = snapshot_volume(initial)?;
        let removed = initial_volume - volume;
        if removed <= 0. {
            return Err(format!("{name} 未量得去料，請確認毛坯或縮小格距。"));
        }
        let stock_info = json!({"shape":remaining["shape"],"before_sha256":digest(initial),"after_sha256":digest(remaining),
            "initial_mm3":initial_volume,"removed_mm3":removed,"remaining_mm3":volume,"bounds_mm":remaining["bounds_mm"]});
        let nc_sha256 = sha256_hex(nc.as_bytes());
        let parent = revision;
        revision = digest(&json!([
            parent,
            setup["id"],
            nc_sha256,
            stock_info,
            guard["bodies"]
        ]));
        if supplied.is_some_and(|v| v[i].get("revision").is_some_and(|s| s != &revision)) {
            return Err(format!("{name} 上游資料或版本已變更，請重新驗證。"));
        }
        let time = parts::estimate_time(&single)?;
        let timing = crate::factory_strategy::timing(&time)?;
        programs.push(json!({"id":setup["id"],"name":name,"wcs":setup["wcs"],"origin_mm":setup["origin_mm"],
            "nc":nc,"nc_sha256":nc_sha256,"ops":ops,"lines":replay["readback"]["lines"],"scope":scope,"fixtures":fixtures,"guard":guard,
            "seconds":time["known_total_s"],"estimated_cycle_s":time["estimated_cycle_s"],"motion_s":time["programmed_motion_s"],
            "untimed_count":time["untimed_count"],"timing":timing,"machine_near":machine_near,
            "verified":true,"stock":stock_info,"revision":revision,"depends_on":parent}));
        previous = Some(replay["milling_replay"]["remaining"].take());
        reports.append(
            replay["plan"]["operations"]
                .as_array_mut()
                .ok_or("缺少工序。")?,
        );
        trace.append(
            replay["plan"]["trace"]
                .as_array_mut()
                .ok_or("缺少回讀軌跡。")?,
        );
        start = end;
    }
    let trace = Value::Array(trace);
    let full = milling_stock::replay_factory(p, &Value::Array(reports), &trace)?;
    if let Some(sample) = full["rapid_samples"][0].as_u64() {
        let guard = factory_guard::rapid_contact(p, &programs, &trace, sample as usize)?;
        return blocked(input, "快速移動", guard);
    }
    if previous.as_ref() != Some(&full["remaining"]) {
        return Err("逐面與整件 NC 剩料重播不一致。".into());
    }
    let strategy = crate::factory_strategy::summarize(&programs)?;
    let mut out = json!({"verified":true,"virtual_only":true,"programs":programs,"strategy":strategy,"revision":revision,
        "stock":previous,"blockers":gaps,"trace_samples":rows(&trace).len()});
    if draft {
        out["extensions"] = input["extensions"].clone();
        out["allowed"] = json!(false);
        out["verification_scope"] = json!("nc-replay-only");
    }
    Ok(out)
}
