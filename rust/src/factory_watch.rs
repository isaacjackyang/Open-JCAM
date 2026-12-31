//! Read-only comparison at a specific workholding / program boundary.
//! Does not calculate a block restart, write offsets or command a machine.
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeSet;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    version: u8,
    proof: Value,
    side: String,
    phase: String,
    policy: Policy,
    observation: Observation,
    previous: Option<Cursor>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Policy {
    machine: String,
    controller: String,
    firmware: String,
    fixture: String,
    post: String,
    plan: String,
    revision: String,
    expires_at: u64,
    tools: Vec<Limit>,
    sides: Vec<Setup>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Limit {
    id: String,
    h: u32,
    d: u32,
    max_load_pct: f64,
    max_delta_mm: f64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Setup {
    id: String,
    stock_mm: [f64; 3],
    supports_mm: [[f64; 3]; 2],
    mark_mm: [f64; 3],
    tolerance_mm: f64,
    max_angle_deg: f64,
    max_gap_mm: f64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Cursor {
    session: String,
    sequence: u64,
    resets: u64,
    at: u64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Observation {
    session: String,
    sequence: u64,
    resets: u64,
    mode: String,
    alarm: bool,
    interrupted: bool,
    side: String,
    program: String,
    nc_sha256: String,
    op: String,
    tool: String,
    slot: u32,
    h: u32,
    d: u32,
    wcs: u32,
    origin_mm: [f64; 3],
    transform_active: bool,
    measured_length_mm: f64,
    broken: bool,
    peak_load_pct: f64,
    probe: Probe,
    stock_sha256: String,
    last_completed: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Probe {
    captured_at: u64,
    calibrated_until: u64,
    side: String,
    fixture: String,
    stock_mm: [f64; 3],
    supports_mm: [[f64; 3]; 2],
    mark_mm: [f64; 3],
    gap_mm: f64,
    angle_deg: f64,
    seated: bool,
}
fn valid(s: &str) -> bool {
    s.trim() == s && !s.is_empty() && s.len() <= 512 && !s.chars().any(char::is_control)
}
fn same(a: [f64; 3], b: [f64; 3], tol: f64, positive: bool) -> bool {
    a.iter().zip(b).all(|(x, y)| {
        (!positive || *x > 0. && y > 0.) && x.abs() < 1e6 && y.abs() < 1e6 && (*x - y).abs() <= tol
    })
}
fn pos(x: f64) -> bool {
    x > 0. && x <= 1e6
}
fn array(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
pub fn run(input: &Value) -> crate::Result<Value> {
    let r: Request = serde_json::from_value(input.clone())
        .map_err(|_| "即時核對格式或必要欄位不完整。".to_string())?;
    let now = super::factory_prove::clock_ms();
    let check = super::factory_prove::run(&r.proof)?;
    let mut issues = vec![];
    let mut require = |ok: bool, code: &str, msg: &str| {
        if !ok {
            issues.push(json!({"code":code,"message":msg}));
        }
    };
    let (obs, c) = (&r.observation, &r.policy);
    let a = &r.proof["expected"];
    let captured = r.proof["actual"]["captured_at"].as_u64().unwrap_or(0);
    let expiry = captured
        .saturating_add(30000)
        .min(c.expires_at)
        .min(obs.probe.calibrated_until);
    require(
        r.version == 2
            && valid(&r.side)
            && matches!(r.phase.as_str(), "prepare" | "observe" | "inspect")
            && r.proof["lot"].as_str().is_some_and(valid)
            && r.proof["qty"].as_u64().is_some_and(|x| x > 0)
            && check["matched"] == true
            && array(&check["issues"]).is_empty(),
        "base",
        "原始程式、機台或驗收歷程尚未核對。",
    );
    require(
        now > 0 && captured > 0 && captured <= now && now < expiry,
        "freshness",
        "快照、量具校正或核准條件已失效。",
    );
    require(
        valid(&obs.session)
            && obs.sequence > 0
            && obs.sequence <= 9_007_199_254_740_991
            && obs.resets <= 9_007_199_254_740_991
            && r.previous.as_ref().is_none_or(|p| {
                p.session == obs.session
                    && p.resets == obs.resets
                    && p.sequence < obs.sequence
                    && p.at < captured
            }),
        "continuity",
        "快照重複、順序倒退或控制器重新啟動，須獨立覆核。",
    );
    require(
        !obs.alarm
            && !obs.interrupted
            && matches!(obs.mode.as_str(), "ready" | "running" | "complete"),
        "interruption",
        "有警報、中斷或未確認狀態，不提供續加工位置。",
    );
    require(
        valid(&c.revision)
            && c.plan == r.proof["plan_sha256"]
            && a["machine"] == c.machine
            && a["controller"] == c.controller
            && a["firmware"] == c.firmware
            && a["fixture"] == c.fixture
            && a["post"] == c.post,
        "recipe",
        "量測基準與工單、控制器或治具版本不符。",
    );
    let programs = array(&a["programs"]);
    let setup = programs.iter().find(|p| p["id"] == r.side);
    let p = setup.unwrap_or(&Value::Null);
    require(
        setup.is_some()
            && obs.side == r.side
            && valid(&obs.program)
            && p["name"] == obs.program
            && p["nc_sha256"] == obs.nc_sha256,
        "program",
        "實際選中的分面程式或版本不同。",
    );
    let origin: Option<[f64; 3]> = serde_json::from_value(p["origin_mm"].clone()).ok();
    require(
        !obs.transform_active && p["wcs"] == obs.wcs && origin == Some(obs.origin_mm),
        "wcs",
        "生效中的工件座標、原點或額外座標轉換不符。",
    );
    let ops = array(&p["ops"]);
    let index = ops.iter().position(|o| o["id"] == obs.op);
    let step = index.and_then(|i| ops.get(i)).unwrap_or(&Value::Null);
    require(
        valid(&obs.op)
            && index.is_some()
            && ops.iter().filter(|o| o["id"] == obs.op).count() == 1
            && step["tool"] == obs.tool
            && step["slot"] == obs.slot,
        "spindle",
        "主軸刀具、刀位與目前工序不符。",
    );
    // A stage can be checked only from the beginning or after a complete
    // face. A running observation is diagnostic and cannot advance a scan.
    let staged = obs.mode == "ready"
        && index == Some(0)
        && obs.last_completed.is_empty()
        && p["stock"]["before_sha256"] == obs.stock_sha256;
    let complete = obs.mode == "complete"
        && ops.last().is_some_and(|o| o["id"] == obs.op)
        && obs.last_completed == obs.op
        && p["stock"]["after_sha256"] == obs.stock_sha256;
    let observing = obs.mode == "running"
        && index.is_some_and(|i| {
            if i == 0 {
                obs.last_completed.is_empty()
            } else {
                ops[i - 1]["id"] == obs.last_completed
            }
        })
        && obs.stock_sha256.is_empty();
    require(
        match r.phase.as_str() {
            "prepare" => staged,
            "inspect" => complete,
            "observe" => staged || complete || observing,
            _ => false,
        },
        "checkpoint",
        "工序、已完成位置或剩料版本不符。停止接續並重新核對。",
    );
    let tools = array(&a["tools"]);
    let ids: BTreeSet<_> = c.tools.iter().map(|l| l.id.as_str()).collect();
    require(
        !c.tools.is_empty()
            && c.tools.len() == tools.len()
            && ids.len() == tools.len()
            && tools.iter().all(|t| {
                c.tools.iter().any(|l| {
                    t["id"] == l.id
                        && valid(&l.id)
                        && pos(l.max_load_pct)
                        && pos(l.max_delta_mm)
                        && l.h <= 9999
                        && l.d <= 9999
                })
            }),
        "limits",
        "缺少獨立核准的刀具負荷或量測限制。",
    );
    let l = c.tools.iter().find(|t| t.id == obs.tool);
    let length = tools
        .iter()
        .find(|t| t["id"] == obs.tool)
        .and_then(|t| t["length_mm"].as_f64());
    let delta = length.map(|n| obs.measured_length_mm - n);
    require(
        l.is_some_and(|l| obs.h == l.h && obs.d == l.d),
        "compensation",
        "主軸目前生效的 H 或 D 補正號不同。",
    );
    require(
        !obs.broken
            && pos(obs.measured_length_mm)
            && l.is_some_and(|l| delta.is_some_and(|v| v.abs() <= l.max_delta_mm)),
        "breakage",
        "斷刀訊號或實測刀長偏差超限。",
    );
    require(
        obs.peak_load_pct >= 0. && l.is_some_and(|l| obs.peak_load_pct <= l.max_load_pct),
        "load",
        "負荷超限或讀值無效。",
    );
    let q = &obs.probe;
    require(
        q.side == r.side
            && q.fixture == c.fixture
            && q.captured_at > 0
            && q.captured_at <= captured
            && captured - q.captured_at < 30000
            && now < q.captured_at.saturating_add(30000),
        "probe",
        "找不到本面、同治具且在時效內的量測。",
    );
    require(
        c.sides.len() == programs.len()
            && programs
                .iter()
                .all(|p| c.sides.iter().filter(|s| p["id"] == s.id).count() == 1)
            && c.sides.iter().all(|s| {
                pos(s.tolerance_mm)
                    && pos(s.max_angle_deg)
                    && s.max_angle_deg < 90.
                    && pos(s.max_gap_mm)
                    && s.stock_mm
                        .iter()
                        .chain(s.supports_mm.iter().flatten())
                        .all(|v| pos(*v))
                    && s.mark_mm.iter().all(|v| v.abs() < 1e6)
            }),
        "setup",
        "裝夾條件或分面量測基準不完整。",
    );
    if let Some(s) = c.sides.iter().find(|s| s.id == r.side) {
        require(
            same(s.stock_mm, q.stock_mm, s.tolerance_mm, true),
            "stock",
            "實測素材外框與本面核准尺寸不同。",
        );
        require(
            s.supports_mm
                .iter()
                .zip(q.supports_mm)
                .all(|(a, b)| same(*a, b, s.tolerance_mm, true)),
            "supports",
            "左右墊塊尺寸或順序不符。",
        );
        require(
            q.seated && q.gap_mm >= 0. && q.gap_mm <= s.max_gap_mm,
            "seat",
            "工件未貼合或承靠間隙超限。",
        );
        require(
            q.angle_deg.abs() <= s.max_angle_deg
                && same(s.mark_mm, q.mark_mm, s.tolerance_mm, false),
            "orientation",
            "防呆特徵位置或角度不符，疑似方向錯誤。",
        );
    }
    let status = if issues.is_empty() {
        if observing {
            "observing"
        } else {
            "review"
        }
    } else {
        "blocked"
    };
    Ok(
        json!({"version":2,"status":status,"allowed":false,"virtual_only":true,"issues":issues,
        "binding":check["binding"],"expires_at":expiry.min(q.captured_at.saturating_add(30000)),
        "cursor":{"session":obs.session,"sequence":obs.sequence,"resets":obs.resets,"at":captured},
        "delta_mm":delta,"limit_pct":l.map(|l|l.max_load_pct),"peak_load_pct":obs.peak_load_pct,
        "side":r.side,"phase":r.phase,"mode":obs.mode,"op":obs.op}),
    )
}
