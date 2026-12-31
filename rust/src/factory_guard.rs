//! Factory guard for fixed-axis XYZ setups. Preview and posted motion use
//! the same setup-frame geometry. Never consume user-supplied event data.
use crate::{fixture, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::LazyLock;

type P = [f64; 3];
const EPS: f64 = 1e-6;
const EVENT_LIMIT: usize = 32;
static VISES: LazyLock<Vec<Value>> =
    LazyLock::new(|| serde_json::from_str(include_str!("../../data/factory-vises.json")).unwrap());
const RESERVED: [&str; 6] = [
    "vise-base",
    "parallel-low",
    "parallel-high",
    "jaw-low",
    "jaw-high",
    "stock",
];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Clamp {
    id: String,
    side: String,
    min_mm: P,
    max_mm: P,
}
#[derive(Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Guard {
    warning_mm: f64,
    jaw_depth_mm: f64,
    base_thickness_mm: f64,
    jaw_type: String,
    clamps: Vec<Clamp>,
}
impl Default for Guard {
    fn default() -> Self {
        Self {
            warning_mm: 1.,
            jaw_depth_mm: 15.,
            base_thickness_mm: 15.,
            jaw_type: "hard".into(),
            clamps: vec![],
        }
    }
}
#[derive(Serialize)]
struct Body {
    id: String,
    kind: &'static str,
    min_mm: P,
    max_mm: P,
}
fn body(id: &str, kind: &'static str, min_mm: P, max_mm: P) -> Result<Body> {
    if (0..3).any(|i| min_mm[i] >= max_mm[i] || min_mm[i].abs() > 1e6 || max_mm[i].abs() > 1e6) {
        return Err(format!("治具或毛坯 {id} 邊界無效。"));
    }
    Ok(Body {
        id: id.into(),
        kind,
        min_mm,
        max_mm,
    })
}
fn positive(v: &Value, key: &str) -> Result<f64> {
    v[key]
        .as_f64()
        .filter(|d| *d > 0. && *d <= 1e5)
        .ok_or_else(|| format!("缺少有效的 {key} 尺寸。"))
}

fn layout(blank: &Value, guard: &Value, side: &str) -> Result<(Guard, Vec<Body>)> {
    let g: Guard = if guard.is_null() {
        Guard::default()
    } else {
        serde_json::from_value(guard.clone()).map_err(|e| format!("防撞設定無效。{e}"))?
    };
    if !(matches!(side, "A" | "B")
        || (blank.is_null() && matches!(side, "XP" | "XN" | "YP" | "YN")))
        || !matches!(g.jaw_type.as_str(), "hard" | "soft")
        || g.clamps.len() > 32
        || !(0.1..=10.).contains(&g.warning_mm)
        || [g.jaw_depth_mm, g.base_thickness_mm]
            .iter()
            .any(|n| *n < 0.1 || *n > 1000.)
    {
        return Err("裝夾面、虎鉗尺寸、壓板數量或近接門檻無效。".into());
    }
    let mut out = Vec::new();
    let mut ids = BTreeSet::from(RESERVED);
    let s = &blank["support"];
    if !s.is_null() {
        let w = positive(blank, "width")?;
        let h = positive(blank, "height")?;
        let t = positive(blank, "thickness")?;
        let a = positive(blank, "allowance")?;
        let grip = positive(blank, "grip")?;
        let length = positive(s, "length")?;
        let width = positive(s, "width")?;
        let height = positive(s, "height")?;
        let jaw_height = positive(s, "jawHeight")?;
        let jaw = positive(s, "jawWidth")?;
        let opening = positive(s, "opening")?;
        if blank["kind"] != "box"
            || opening < h + 2. * a
            || 2. * width >= h
            || length > w.min(jaw).floor()
            || length < w * 0.6
            || (positive(s, "grip")? - grip).abs() > 1e-5
            || (jaw_height - height - grip).abs() > 1e-5
            || t + a <= 2. * grip + 2.2
            || grip - a + 1.2 <= 0.
        {
            return Err("虎鉗開口、夾持高度或兩支等高墊塊的尺寸不符。".into());
        }
        let offset = if side == "A" { a } else { 0. };
        let z = -t - offset;
        let base = z - height;
        let d = g.jaw_depth_mm;
        let x0 = (w - jaw) / 2.;
        let x1 = (w + jaw) / 2.;
        let y0 = -offset;
        let y1 = h + offset;
        let left = (w - length) / 2.;
        let right = (w + length) / 2.;
        // Inner jaws: -Y is the fixed reference. Only the moving jaw and
        // the start of the telescoping cover follow the stock on each flip.
        let (base_width, front, rear, moving_end) = if let Some(id) = s.get("viseId") {
            let vise = VISES
                .iter()
                .find(|v| &v["id"] == id)
                .ok_or("找不到指定的虎鉗型號。")?;
            let mm = &vise["mm"];
            if g.jaw_type != "hard"
                || jaw != positive(mm, "C")?
                || jaw_height != positive(mm, "M")?
                || opening != positive(mm, "O")?
                || d != positive(mm, "J")?
                || g.base_thickness_mm != positive(mm, "H")?
            {
                return Err("虎鉗型號與鉗口、開口或底座尺寸不符。".into());
            }
            ids.insert("vise-cover");
            let front = y0 - positive(mm, "I")?;
            (
                positive(mm, "B")?,
                front,
                front + positive(mm, "D")?,
                y1 + d + positive(mm, "L")?,
            )
        } else {
            (jaw, y0 - d, y1 + d, y1 + d)
        };
        let bx0 = (w - base_width) / 2.;
        let bx1 = (w + base_width) / 2.;
        out.push(body(
            "vise-base",
            "base",
            [bx0, front, base - g.base_thickness_mm],
            [bx1, rear, base],
        )?);
        out.push(body(
            "jaw-low",
            "jaw",
            [x0, front, base],
            [x1, y0, z + grip],
        )?);
        out.push(body(
            "jaw-high",
            "jaw",
            [x0, y1, base],
            [x1, moving_end, z + grip],
        )?);
        out.push(body(
            "parallel-low",
            "parallel",
            [left, y0, base],
            [right, y0 + width, z],
        )?);
        out.push(body(
            "parallel-high",
            "parallel",
            [left, y1 - width, base],
            [right, y1, z],
        )?);
        if s.get("viseId").is_some() {
            // Allow for the highest step over the entire rear travel.
            out.push(body(
                "vise-cover",
                "base",
                [bx0, moving_end, base],
                [bx1, rear, base + 0.7 * jaw_height],
            )?);
        }
    }
    for c in &g.clamps {
        if !matches!(c.side.as_str(), "A" | "B" | "both")
            || c.id.trim().is_empty()
            || c.id.chars().count() > 64
            || c.min_mm
                .iter()
                .chain(c.max_mm.iter())
                .any(|n| n.abs() > 1e4)
            || !ids.insert(&c.id)
        {
            return Err("壓板須有唯一的識別碼與有效裝夾面。".into());
        }
        let b = body(&c.id, "clamp", c.min_mm, c.max_mm)?;
        if c.side == "both" || c.side == side {
            out.push(b);
        }
    }
    Ok((g, out))
}

/// Dimensions are in millimetres in the current setup's WCS, not machine coordinates.
pub fn preview(input: &Value) -> Result<Value> {
    let side = input["side"].as_str().ok_or("請指定裝夾面。")?;
    if !matches!(side, "A" | "B") {
        return Err("裝夾面無效。".into());
    }
    let (g, bodies) = layout(&input["blank"], &input["guard"], side)?;
    Ok(json!({"side":side,"bodies":bodies,"warning_mm":g.warning_mm,"virtual_only":true}))
}

#[derive(Clone, Copy, Serialize)]
struct Band {
    component: &'static str,
    lo_mm: f64,
    hi_mm: f64,
    radius_mm: f64,
}
fn assembly(tool: &Value) -> Result<Vec<Band>> {
    let cutter = positive(tool, "diameter_mm")? / 2.;
    let stick = positive(tool, "stickout_mm")?;
    let flute = positive(tool, "flute_mm")?;
    let shank = if tool.get("shank_diameter_mm").is_some() {
        positive(tool, "shank_diameter_mm")? / 2.
    } else {
        cutter
    };
    if flute > stick {
        return Err("有效刃長超過實際伸出量。".into());
    }
    let mut bands = vec![Band {
        component: "cutter",
        lo_mm: 0.,
        hi_mm: flute,
        radius_mm: cutter,
    }];
    if stick > flute {
        bands.push(Band {
            component: "shank",
            lo_mm: flute,
            hi_mm: stick,
            radius_mm: shank,
        });
    }
    for [lo_mm, hi_mm, radius_mm] in fixture::holder_bands(tool)? {
        if lo_mm < stick || hi_mm <= lo_mm || radius_mm <= 0. {
            return Err("刀柄包絡尺寸無效。".into());
        }
        bands.push(Band {
            component: "holder",
            lo_mm,
            hi_mm,
            radius_mm,
        });
    }
    if !bands.iter().any(|b| b.component == "holder") {
        return Err("刀柄包絡缺少有效區段。".into());
    }
    Ok(bands)
}

#[derive(Clone, Copy)]
struct Gap {
    mm: f64,
    tip: P,
    point: P,
}

// A vertical cylinder versus a box reduces to two separations: the disk
// from the XY rectangle and the axial interval from the Z interval.
// Squared distance is convex along a straight segment (distance to a
// convex Minkowski sum). Bisect the derivative, never sample a fixed
// number of poses. Its zero plateau starts at first contact. The final
// uncertainty is bounded by the segment length times the bracket width.
fn sweep(from: P, to: P, band: Band, b: &Body) -> Gap {
    let d: P = std::array::from_fn(|i| to[i] - from[i]);
    let distance = |u: f64| {
        let tip: P = std::array::from_fn(|i| from[i] + u * d[i]);
        let mut point: P = std::array::from_fn(|i| tip[i].clamp(b.min_mm[i], b.max_mm[i]));
        let dx = tip[0] - point[0];
        let dy = tip[1] - point[1];
        let r = dx.hypot(dy);
        let radial = (r - band.radius_mm).max(0.);
        let l = tip[2] + band.lo_mm;
        let h = tip[2] + band.hi_mm;
        point[2] = l.clamp(b.min_mm[2], b.max_mm[2]);
        let axial = point[2].clamp(l, h) - point[2];
        let slope = axial * d[2]
            + if radial > 0. {
                (dx * d[0] + dy * d[1]) * radial / r
            } else {
                0.
            };
        (
            slope,
            Gap {
                mm: radial.hypot(axial),
                tip,
                point,
            },
        )
    };
    let (s, a) = distance(0.);
    if s >= 0. {
        return a;
    }
    let (s, b) = distance(1.);
    if s < 0. {
        return b;
    }
    let (mut lo, mut hi) = (0., 1.);
    for _ in 0..48 {
        let mid = (lo + hi) * 0.5;
        if distance(mid).0 < 0. {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    // All coordinates are bounded by 10^6 mm, so 48 halvings put the
    // remaining interval well inside the contact tolerance (10^-6 mm).
    distance(hi).1
}

fn point(v: &Value) -> Result<P> {
    let mut p = [0.; 3];
    for (i, x) in p.iter_mut().enumerate() {
        *x = v[i]
            .as_f64()
            .filter(|n| n.abs() <= 1e6)
            .ok_or("刀具或治具位置無效。")?;
    }
    Ok(p)
}
fn local(row: &Value, origin: P) -> Result<P> {
    let q = point(&row["q"])?;
    Ok(std::array::from_fn(|i| q[i] - origin[i]))
}

fn event(row: &Value, side: &str, from: P, to: P, bands: &[Band]) -> Value {
    json!({"side":side,"op":row["op"],"motion":row["kind"],"tool":row["tool"],"nc_line":row["nc_line"],
        "segments":bands,"from_mm":from,"to_mm":to,"tip_mm":to})
}
fn body_label(b: &Body) -> &str {
    match b.kind {
        "jaw" => "虎鉗鉗口",
        "base" if b.id == "vise-cover" => "虎鉗後護罩",
        "base" => "虎鉗底座",
        "parallel" => "等高墊塊",
        "stock" => "毛坯包絡",
        _ => "壓板",
    }
}

// The previous drill-tip guard reserved an extra 1 mm both axially and
// radially. On A it also protected the strip for a rail set in from the
// raw edge to the finished edge. Preserve that envelope over entire moves.
fn drill_reserve(from: P, to: P, band: Band, b: &Body, overhang: f64) -> bool {
    if !matches!(b.kind, "parallel" | "base" | "jaw") {
        return false;
    }
    if from[2].min(to[2]) > b.max_mm[2] + 1. + EPS {
        return false;
    }
    let mut keep = Body {
        id: String::new(),
        kind: b.kind,
        min_mm: b.min_mm,
        max_mm: b.max_mm,
    };
    keep.max_mm[2] += 1.;
    if b.id == "parallel-low" {
        keep.max_mm[1] += overhang;
    }
    if b.id == "parallel-high" {
        keep.min_mm[1] -= overhang;
    }
    sweep(
        from,
        to,
        Band {
            radius_mm: band.radius_mm + 1.,
            ..band
        },
        &keep,
    )
    .mm <= EPS
}

/// Check each read-back span in this side's work frame, including approaches,
/// retracts, synchronous tap returns and park moves. The non-cutting bands
/// also have to clear the uncut stock box (conservative after material removal).
pub(crate) fn audit(
    input: &Value,
    single: &Value,
    replay: &Value,
    gaps: &mut BTreeSet<String>,
) -> Result<Value> {
    let setup = &single["setups"][0];
    let side = setup["id"].as_str().ok_or("裝夾面無效。")?;
    let origin = point(&setup["origin_mm"])?;
    let blank = if matches!(side, "XP" | "XN" | "YP" | "YN") && input["extensions"].is_array() {
        gaps.insert(format!("{side} 側面未建立專屬夾持模型，禁止上機。"));
        &Value::Null
    } else {
        &input["blank"]
    };
    let (g, bodies) = layout(blank, &input["guard"], side)?;
    let stock = &single["inspection_stock"];
    let stock = body(
        "stock",
        "stock",
        point(&stock["min_mm"])?,
        point(&stock["max_mm"])?,
    )?;
    let support = &blank["support"];
    let offset = if !support.is_null() && side == "A" {
        positive(blank, "allowance")?
    } else {
        0.
    };
    if !support.is_null() {
        if support["assumed"] != false || support["stock"] != true {
            gaps.insert("虎鉗或墊塊採用試算尺寸，請核對現場庫存。".into());
        }
        gaps.insert("虎鉗、平行墊塊與壓板依矩形包絡試算，夾持力、變形與現場安裝未驗證。".into());
        if g.jaw_type == "soft" {
            gaps.insert("軟爪採外框檢查，未扣除挖槽。".into());
        }
    } else if !blank.is_null() {
        gaps.insert("未定義兩支墊塊與虎鉗，無法核對鑽尖穿出。".into());
    }
    if bodies.is_empty() {
        gaps.insert(format!("{side} 面未提供虎鉗或壓板，防撞檢查範圍不完整。"));
    }
    let trace = replay["plan"]["trace"]
        .as_array()
        .filter(|r| r.len() > 1)
        .ok_or("未取得 NC 刀具軌跡。")?;
    let mut tools = BTreeMap::new();
    let mut minima = BTreeMap::<&str, (f64, Value)>::new();
    let mut stock_checks = BTreeMap::<&str, BTreeSet<&str>>::new();
    let mut segments = 0usize;
    let mut tested = 0usize;
    let mut first = None;
    let mut assumed = false;
    for (i, row) in trace.iter().enumerate() {
        let tool_id = row["tool"].as_str().ok_or("軌跡未標示刀具。")?;
        let op = row["op"].as_str().ok_or("軌跡未標示工序。")?;
        let (is_drill, bands) = match tools.entry(tool_id) {
            std::collections::btree_map::Entry::Occupied(k) => k.into_mut(),
            std::collections::btree_map::Entry::Vacant(k) => {
                let tool = single["tools"]
                    .as_array()
                    .and_then(|ts| ts.iter().find(|t| t["id"] == tool_id))
                    .ok_or("軌跡刀具不在刀庫。")?;
                if tool.get("shank_diameter_mm").is_none()
                    && tool["stickout_mm"].as_f64() > tool["flute_mm"].as_f64()
                {
                    assumed = true;
                    gaps.insert(format!("{tool_id} 刀桿直徑暫用刃徑，需核對實刀。"));
                }
                k.insert((tool["role"] == "drill", assembly(tool)?))
            }
        };
        let to = local(row, origin)?;
        let from = if row["kind"] == "begin" {
            to
        } else {
            segments += 1;
            let prev = trace
                .get(i.checked_sub(1).ok_or("缺少起始刀位。")?)
                .ok_or("缺少前序刀位。")?;
            if prev["tool"] != row["tool"] {
                return Err("換刀軌跡不完整。".into());
            }
            local(prev, origin)?
        };
        let tol = row["arc_tolerance_mm"]
            .as_f64()
            .unwrap_or(0.)
            .max(row["rtcp_tolerance_mm"].as_f64().unwrap_or(0.));
        let best = minima.entry(op).or_insert((f64::INFINITY, Value::Null));
        for b in bodies.iter().chain(std::iter::once(&stock)) {
            for &band in bands.iter() {
                if b.kind == "stock" && band.component == "cutter" {
                    continue;
                }
                tested += 1;
                if tested > 2_000_000 {
                    return Err("治具掃掠計算超過上限，請拆分工序。".into());
                }
                let gap = sweep(from, to, band, b);
                if b.kind == "stock" {
                    stock_checks.entry(op).or_default().insert(band.component);
                }
                let distance = (gap.mm - tol).max(0.);
                let contact = distance <= EPS;
                let reserved = *is_drill
                    && band.component == "cutter"
                    && drill_reserve(from, to, band, b, offset);
                let stop = contact || reserved;
                if distance >= best.0 && !(stop && first.is_none()) {
                    continue;
                }
                let status = if stop {
                    "collision"
                } else if distance <= g.warning_mm + EPS {
                    "near"
                } else {
                    "clear"
                };
                let mut e = event(row, side, from, to, bands);
                e["status"] = json!(status);
                e["body"] = json!(b.id);
                e["component"] = json!(band.component);
                e["tip_mm"] = json!(gap.tip);
                e["point_mm"] = json!(gap.point);
                e["clearance_mm"] = json!(distance);
                e["reason"] = json!(if contact {
                    "contact"
                } else if reserved {
                    "drill_reserve"
                } else {
                    "distance"
                });
                e["sample"] = json!(i);
                if stop && first.is_none() {
                    let part = match band.component {
                        "holder" => "刀柄",
                        "shank" => "刀桿",
                        _ => "刀刃",
                    };
                    let why = if contact {
                        "干涉"
                    } else {
                        "鑽尖預留間隙不足"
                    };
                    let message = format!(
                        "{side} 面 · 工序 {op} · {tool_id} {part} · NC {} · {} {} {why}。",
                        row["nc_line"],
                        body_label(b),
                        b.id
                    );
                    first = Some((message, e.clone()));
                }
                if distance < best.0 {
                    *best = (distance, e);
                }
            }
        }
    }
    if segments == 0 || minima.is_empty() {
        return Err("未檢查任何 NC 移動。".into());
    }
    let mut events: Vec<_> = minima.into_values().collect();
    events.sort_by(|a, b| a.0.total_cmp(&b.0));
    let nearest = events[0].0;
    let count = events.len();
    let mut events: Vec<_> = events
        .into_iter()
        .take(EVENT_LIMIT)
        .map(|(_, e)| e)
        .collect();
    let status = if first.is_some() {
        "collision"
    } else if nearest <= g.warning_mm + EPS {
        gaps.insert(format!(
            "{side} 面近接 {:.3} mm，請核對刀具及裝夾。",
            nearest
        ));
        "near"
    } else if bodies.is_empty() {
        "unknown"
    } else {
        "clear"
    };
    let closest = events[0].clone();
    let (message, first) = if let Some((reason, hit)) = first {
        if !events.contains(&hit) {
            events.insert(0, hit.clone());
            events.truncate(EVENT_LIMIT);
        }
        (Some(reason), Some(hit))
    } else {
        (None, None)
    };
    Ok(
        json!({"status":status,"side":side,"warning_mm":g.warning_mm,"segments":segments,
       "bodies":bodies,"stock":stock,"stock_checks":stock_checks,"shank_assumed":assumed,"closest":closest,
       "first":first,"message":message,"events":events,"operations":count,
       "truncated":count>EVENT_LIMIT,"virtual_only":true}),
    )
}

// The voxel replay identifies a segment, not an exact contact point. Use
// its endpoint as a viewing reference and never manufacture a measured gap.
pub(crate) fn rapid_contact(
    project: &Value,
    programs: &[Value],
    trace: &Value,
    sample: usize,
) -> Result<Value> {
    let row = &trace[sample];
    let tool = project["tools"]
        .as_array()
        .and_then(|ts| ts.iter().find(|t| t["id"] == row["tool"]))
        .ok_or("快速移動切入毛坯，未知刀具。")?;
    let program = programs
        .iter()
        .find(|p| {
            p["ops"]
                .as_array()
                .is_some_and(|ops| ops.iter().any(|op| op["id"] == row["op"]))
        })
        .ok_or("快速移動切入毛坯，未知裝夾。")?;
    let origin = point(&program["origin_mm"])?;
    let side = program["id"].as_str().ok_or("裝夾面無效。")?;
    let mut hit = event(
        row,
        side,
        local(&trace[sample.saturating_sub(1)], origin)?,
        local(row, origin)?,
        &assembly(tool)?,
    );
    hit["component"] = json!("cutter");
    hit["body"] = json!("stock");
    hit["status"] = json!("collision");
    hit["reason"] = json!("rapid_into_stock");
    let mut guard = program["guard"].clone();
    guard["first"] = hit;
    guard["status"] = json!("collision");
    guard["message"] = json!(format!(
        "{side} 面 · 工序 {} · {} 快速移動切入毛坯。",
        row["op"].as_str().unwrap_or("—"),
        row["tool"].as_str().unwrap_or("—")
    ));
    Ok(guard)
}

#[test]
fn factory_guard_catalog_vise_envelopes() {
    for (id, [c, m, o, h, b, i, d, l]) in [
        (
            "alq-160g-hv",
            [159.5, 53., 330., 115., 161., 86., 603., 80.],
        ),
        (
            "alq-200g-hv",
            [199.5, 58., 367.5, 120., 202., 101., 673., 95.],
        ),
    ] {
        let blank = json!({"kind":"box","width":100,"height":64,"thickness":12,
            "allowance":1.5,"grip":3,"support":{"viseId":id,"jawWidth":c,
            "jawHeight":m,"opening":o,"length":100,"width":5,"height":m-3.,"grip":3}});
        let guard = json!({"jaw_depth_mm":18,"base_thickness_mm":h});
        for (side, a) in [("A", 1.5), ("B", 0.)] {
            let (_, bodies) = layout(&blank, &guard, side).unwrap();
            assert_eq!(bodies.len(), 6);
            let get = |name: &str| bodies.iter().find(|v| v.id == name).unwrap();
            let z = -9. - a - m;
            let rear = d - i - a;
            let end = 64. + a + 18. + l;
            assert_eq!(get("vise-base").min_mm, [50. - b / 2., -i - a, z - h]);
            assert_eq!(get("vise-base").max_mm, [50. + b / 2., rear, z]);
            assert_eq!(get("jaw-low").min_mm, [50. - c / 2., -i - a, z]);
            assert_eq!(get("jaw-low").max_mm[1], -a);
            assert_eq!(get("jaw-high").min_mm[1], 64. + a);
            assert_eq!(get("jaw-high").max_mm, [50. + c / 2., end, z + m]);
            assert_eq!(get("vise-cover").min_mm, [50. - b / 2., end, z]);
            assert_eq!(get("vise-cover").max_mm, [50. + b / 2., rear, z + 0.7 * m]);
        }
    }
}

#[test]
fn factory_guard_catalog_vise_rejects_inconsistent_settings() {
    let mut blank = json!({"kind":"box","width":100,"height":327,"thickness":12,
        "allowance":1.5,"grip":3,"support":{"viseId":"alq-160g-hv","jawWidth":159.5,
        "jawHeight":53,"opening":330,"length":100,"width":5,"height":50,"grip":3}});
    let mut guard = json!({"jaw_depth_mm":18,"base_thickness_mm":115});
    assert!(layout(&blank, &guard, "A").is_ok());
    for (key, bad) in [
        ("viseId", json!("unknown")),
        ("viseId", Value::Null),
        ("jawWidth", json!(160)),
        ("opening", json!(514)),
    ] {
        let mut altered = blank.clone();
        altered["support"][key] = bad;
        assert!(layout(&altered, &guard, "A").is_err());
    }
    for (key, bad) in [
        ("jaw_type", json!("soft")),
        ("jaw_depth_mm", json!(15)),
        ("base_thickness_mm", json!(120)),
    ] {
        let mut altered = guard.clone();
        altered[key] = bad;
        assert!(layout(&blank, &altered, "A").is_err());
    }
    guard["clamps"] = json!([{"id":"vise-cover","side":"both","min_mm":[0,0,0],"max_mm":[1,1,1]}]);
    assert!(layout(&blank, &guard, "A").is_err());
    // Existing custom-vise setups still allow a clamp with this name.
    blank["support"].as_object_mut().unwrap().remove("viseId");
    let (_, bodies) = layout(&blank, &guard, "A").unwrap();
    assert_eq!(bodies.last().unwrap().kind, "clamp");
    assert_eq!(bodies[0].max_mm[1], 327. + 1.5 + 18.);
}

#[test]
fn factory_guard_checks_links_without_an_nc_line() {
    let mut project: Value =
        serde_json::from_str(include_str!("../../examples/arc.part.json")).unwrap();
    project["inspection_stock"] = json!({"min_mm":[0,0,-4],"max_mm":[10,10,0],"pitch_mm":0.5});
    let ops = json!([{"id":"o","setup":"top"}]);
    let programs = [json!({"id":"top","ops":ops,"origin_mm":[0,0,0],"guard":{}})];
    for kind in ["approach", "escape", "park", "rapid"] {
        let trace = json!([
            {"kind":"begin","op":"o","tool":"T1","q":[-5,5,-1,0,0]},
            {"kind":kind,"op":"o","tool":"T1","q":[15,5,-1,0,0]}
        ]);
        let replay = crate::milling_stock::replay_factory(&project, &ops, &trace).unwrap();
        assert_eq!(replay["rapid_samples"], json!([1]));
        let report = rapid_contact(&project, &programs, &trace, 1).unwrap();
        assert_eq!(report["status"], "collision");
        assert_eq!(report["first"]["motion"], kind);
        assert!(report["first"]["nc_line"].is_null());
        assert!(report["first"]["clearance_mm"].is_null());
    }
}

// Contacts detected by the existing machine enclosure can precede NC
// generation. Never invent an NC line or claim this was a read-back move.
pub(crate) fn prepost(input: &Value, single: &Value, message: &str) -> Result<Value> {
    let issue: Value = serde_json::from_str(
        message
            .strip_prefix("machine enclosure collision: ")
            .ok_or("非機件干涉")?,
    )
    .map_err(|e| e.to_string())?;
    let plan = crate::parts::plan(single)?;
    let trace = plan["trace"].as_array().ok_or("無軌跡")?;
    let i = issue["sample"].as_u64().ok_or("未知刀位")? as usize;
    let row = trace.get(i).ok_or("未知刀位")?;
    let setup = &single["setups"][0];
    let side = setup["id"].as_str().ok_or("裝夾面無效。")?;
    let origin = point(&setup["origin_mm"])?;
    let blank = if matches!(side, "XP" | "XN" | "YP" | "YN") && input["extensions"].is_array() {
        &Value::Null
    } else {
        &input["blank"]
    };
    let (g, bodies) = layout(blank, &input["guard"], side)?;
    let tool = single["tools"]
        .as_array()
        .and_then(|ts| ts.iter().find(|t| t["id"] == row["tool"]))
        .ok_or("未知刀具")?;
    let mut e = event(
        row,
        side,
        local(&trace[i.saturating_sub(1)], origin)?,
        local(row, origin)?,
        &assembly(tool)?,
    );
    let pair = issue["pair"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let mounted = |v: &&Value| matches!(v.as_str(), Some("tool" | "holder" | "shank"));
    e["component"] = json!(pair
        .iter()
        .find(mounted)
        .and_then(Value::as_str)
        .unwrap_or("machine"));
    e["body"] = json!(pair.iter().find(|v| !mounted(v)).unwrap_or(&issue["axis"]));
    e["sample"] = json!(i);
    e["reason"] = issue["state"].clone();
    e["clearance_mm"] = issue["clearance_mm"].clone();
    e["status"] = json!("collision");
    Ok(
        json!({"status":"collision","side":side,"warning_mm":g.warning_mm,"bodies":bodies,"message":message,
        "events":[e],"first":e,"closest":e,"machine_event":issue,"segments":0,"virtual_only":true}),
    )
}
