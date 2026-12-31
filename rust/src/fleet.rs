//! Independent, read-only MTConnect collector. The UI may start or stop
//! the configured collector but cannot supply an endpoint or a file path.
mod state;
mod store;

use crate::fleet_stream::{parse, parse_sample, Stream};
use crate::serve::shop_feed::background;
use serde::Deserialize;
use serde_json::{json, Value};
use state::{Journal, State};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

type Result<T> = std::result::Result<T, String>;
fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Machine {
    id: String,
    current: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    sample: String,
    #[serde(default)]
    device: String,
    #[serde(default)]
    path: String,
}
#[derive(Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Config {
    machines: Vec<Machine>,
    interval_ms: u64,
    offline_s: i64,
    stopped_s: i64,
    retention_days: i64,
    notify: bool,
    mes: String,
}
impl Default for Config {
    fn default() -> Self {
        Self {
            machines: Vec::new(),
            interval_ms: 2000,
            offline_s: 15,
            stopped_s: 300,
            retention_days: 30,
            notify: false,
            mes: String::new(),
        }
    }
}
fn default_file() -> PathBuf {
    std::env::var_os("OPEN_JCAM_FLEET_CONFIG")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::current_exe()
                .unwrap_or_default()
                .with_file_name("factory-fleet.json")
        })
}
fn valid_url(url: &str) -> bool {
    let Some(rest) = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
    else {
        return false;
    };
    let host = rest.split('/').next().unwrap_or_default();
    !host.is_empty()
        && !host.contains('@')
        && url.len() <= 3500
        && url
            .bytes()
            .all(|b| b.is_ascii_graphic() && !matches!(b, b'?' | b'#' | b'"' | b'\\'))
}
fn config(path: &Path) -> Result<Config> {
    let invalid = "請核對 factory-fleet.json 的機台代號、網址與時間設定。";
    if std::fs::metadata(path).map_or(true, |m| !m.is_file() || m.len() > 262144) {
        return Err("找不到有效的 factory-fleet.json。".into());
    }
    let file = std::fs::read_to_string(path).map_err(|_| invalid)?;
    let mut cfg: Config =
        serde_json::from_str(file.trim_start_matches('\u{feff}')).map_err(|_| invalid)?;
    if !(1..=32).contains(&cfg.machines.len())
        || !(500..=30000).contains(&cfg.interval_ms)
        || !(3..=3600).contains(&cfg.offline_s)
        || !(1..=86400).contains(&cfg.stopped_s)
        || !(1..=365).contains(&cfg.retention_days)
        || (!cfg.mes.is_empty() && !valid_url(&cfg.mes))
    {
        return Err(invalid.into());
    }
    let mut ids = HashSet::new();
    let mut endpoints = HashSet::new();
    for m in &mut cfg.machines {
        if m.name.is_empty() {
            m.name = m.id.clone();
        }
        if m.sample.is_empty() {
            m.sample = format!(
                "{}/sample",
                m.current.strip_suffix("/current").ok_or(invalid)?
            );
        }
        if !ids.insert(m.id.clone())
            || !endpoints.insert((m.current.clone(), m.device.clone(), m.path.clone()))
            || !valid_url(&m.current)
            || !valid_url(&m.sample)
            || m.current == m.sample
            || !(1..=48).contains(&m.id.len())
            || !m
                .id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            || [&m.name, &m.device, &m.path]
                .iter()
                .any(|v| v.len() > 384 || v.trim() != v.as_str() || v.chars().any(char::is_control))
        {
            return Err(invalid.into());
        }
    }
    Ok(cfg)
}

fn current(m: &Machine) -> Result<Stream> {
    let frame = parse(&background(&m.current, "")?, &m.device, &m.path, true)?;
    if !(-10000..=30000).contains(&(now() - frame.at)) {
        return Err("請核對 Agent 和電腦的時鐘。".into());
    }
    Ok(frame)
}
fn verify_identity(s: &State, frame: &Stream) -> Result<()> {
    if frame.uuid != s.uuid || frame.machine != s.device || frame.path != s.path {
        return Err("原機台或通道已變更，請使用新的機台代號。".into());
    }
    Ok(())
}
fn verify_sources(s: &State, frame: &Stream) -> Result<()> {
    if s.sources
        .iter()
        .any(|(key, id)| frame.sources.get(key) != Some(id))
    {
        return Err("機台資料項目已變更，請核對來源與機台代號。".into());
    }
    Ok(())
}
fn collect(
    s: &mut State,
    m: &Machine,
    cfg: &Config,
    log: &mut Journal,
    starting: bool,
) -> Result<()> {
    if s.next == 0 {
        return s.seed(current(m)?, log);
    }
    // A configuration edit may point the same local ID at another CNC.
    // Matching instance/sequence numbers alone cannot prove identity.
    if starting {
        let frame = current(m)?;
        verify_identity(s, &frame)?;
        if frame.instance != s.instance || frame.first > s.next {
            return s.seed(frame, log);
        }
        verify_sources(s, &frame)?;
        s.verified_at = frame.at;
    }
    let device = if s.uuid.is_empty() {
        &s.device
    } else {
        &s.uuid
    };
    let url = format!("{}?from={}&count=500", m.sample, s.next);
    let page =
        background(&url, "").and_then(|text| parse_sample(&text, device, &s.path, &s.sources));
    match page {
        Ok(p) if p.instance == s.instance && p.first <= s.next => {
            if !(-10000..=30000).contains(&(now() - p.at)) {
                return Err("Agent 回傳過期頁面。".into());
            }
            // An empty device page is legitimate on a shared Agent. Check
            // its cursor against /current before skipping unseen sequences,
            // and periodically verify identity even while the feed is idle.
            let sparse = p.events.is_empty() && p.next > s.next;
            if sparse || p.at - s.verified_at >= 60000 {
                let frame = current(m)?;
                verify_identity(s, &frame)?;
                if frame.instance != s.instance {
                    return s.seed(frame, log);
                }
                verify_sources(s, &frame)?;
                if frame.next < p.next
                    || (sparse
                        && frame
                            .events
                            .iter()
                            .any(|e| (s.next..p.next).contains(&e.seq)))
                {
                    return Err("目前狀態與事件序號不符，請核對 sample 網址。".into());
                }
                s.verified_at = frame.at;
            }
            s.page(p, cfg, log)
        }
        _ => {
            // An HTTP 404 can indicate OUT_OF_RANGE or an unavailable feed.
            // Only a fresh Header from /current may invalidate a checkpoint.
            let baseline = current(m)?;
            verify_identity(s, &baseline)?;
            if baseline.instance == s.instance && baseline.first <= s.next {
                return Err("無法讀取歷史事件，保留原進度重試。".into());
            }
            s.seed(baseline, log)
        }
    }
}

fn mes_records(text: &str) -> Result<Vec<Value>> {
    let bad = "MES 派工資料不完整";
    let data: Value = serde_json::from_str(text).map_err(|_| bad)?;
    let rows = if let Some(orders) = data.get("orders") {
        orders.as_array().ok_or(bad)?.to_vec()
    } else {
        vec![data]
    };
    let valid = |v: &Value| {
        v.as_str().is_some_and(|s| {
            !s.is_empty()
                && s.trim() == s
                && s.chars().count() <= 128
                && !s.chars().any(char::is_control)
                && s != "UNAVAILABLE"
        })
    };
    let digest = |v: &Value| {
        v.as_str().is_some_and(|s| {
            s.len() == 64
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
    };
    let mut seen = HashSet::new();
    if rows.len() > 512 {
        return Err(bad.into());
    }
    for order in &rows {
        let mut names = HashSet::new();
        if !valid(&order["machine"])
            || !valid(&order["id"])
            || !seen.insert(order["id"].as_str())
            || !digest(&order["job"])
            || (!order["workOrder"].is_null() && !valid(&order["workOrder"]))
            || (!order["reason"].is_null() && !valid(&order["reason"]))
            || !order["programs"].as_array().is_some_and(|p| {
                (1..=64).contains(&p.len())
                    && p.iter().all(|v| {
                        valid(&v["program"])
                            && digest(&v["sha256"])
                            && names.insert(v["program"].as_str())
                    })
            })
        {
            return Err(bad.into());
        }
    }
    Ok(rows)
}
// None until the first MES request has actually finished.
type Orders = Arc<Mutex<Option<(Instant, Option<Vec<Value>>)>>>;
fn collect_mes(cfg: Arc<Config>, latest: Orders) {
    let token = std::env::var("OPEN_JCAM_MES_TOKEN").unwrap_or_default();
    loop {
        let orders = background(&cfg.mes, &token)
            .and_then(|s| mes_records(&s))
            .ok();
        *latest.lock().unwrap() = Some((Instant::now(), orders));
        thread::sleep(Duration::from_millis(cfg.interval_ms));
    }
}

fn worker(
    cfg: Arc<Config>,
    m: Machine,
    owner: String,
    orders: Orders,
    notify: mpsc::SyncSender<String>,
) -> Result<()> {
    let mut state = store::load(&m)?;
    let mut failures = 0u32;
    let mut starting = true;
    loop {
        let mut log = Journal::default();
        let mut next = state.clone();
        let result = collect(&mut next, &m, &cfg, &mut log, starting);
        if let Err(message) = result {
            failures = failures.saturating_add(1);
            next = state.clone();
            log = Journal::default();
            let time = now();
            if next.failed == 0 {
                next.failed = time;
                log.event(time, "offline", message);
            }
            if time - next.failed >= cfg.offline_s * 1000 {
                log.warn(time, "offline", "讀取中斷，正在自動重連");
            }
            next.reconnecting = true;
        } else {
            starting = false;
            if state.failed != 0 {
                log.event(now(), "reconnect", "已恢復連線，核對事件序號");
                log.resolve(now(), "offline");
            }
            failures = 0;
            next.failed = 0;
            if !next.syncing {
                next.reconnecting = false;
                if !cfg.mes.is_empty() {
                    let data = orders.lock().map_err(|_| "MES store unavailable")?;
                    if let Some((time, rows)) = data.as_ref() {
                        let fresh =
                            time.elapsed().as_millis() <= u128::from(cfg.interval_ms * 3 + 10000);
                        next.pairing(rows.as_deref().filter(|_| fresh), &mut log);
                    } else {
                        next.clear_pairing();
                    }
                } else {
                    next.clear_pairing();
                    log.resolve(now(), "mes");
                }
            }
        }
        let notices = store::save(&owner, &next, log)?;
        if cfg.notify {
            for msg in notices {
                let _ = notify.try_send(msg);
            }
        }
        state = next;
        let sleep = if failures != 0 {
            (cfg.interval_ms * (1u64 << failures.saturating_sub(1).min(6))).min(30000)
        } else if state.syncing {
            10
        } else {
            cfg.interval_ms
        };
        thread::sleep(Duration::from_millis(sleep));
    }
}

fn notifier(rx: mpsc::Receiver<String>) {
    for msg in rx {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let Some(root) = std::env::var_os("SystemRoot") else {
                continue;
            };
            let shell = PathBuf::from(root).join("System32/WindowsPowerShell/v1.0/powershell.exe");
            // Feed text is data, never interpolated into the command.
            let script = r#"Add-Type -AssemblyName System.Windows.Forms
$n=New-Object System.Windows.Forms.NotifyIcon
try {
$n.Icon=[System.Drawing.SystemIcons]::Warning
$n.Visible=$true
$n.ShowBalloonTip(5000,'Open-JCAM',$env:OPEN_JCAM_LOCAL_NOTICE,[System.Windows.Forms.ToolTipIcon]::Warning)
Start-Sleep -Seconds 6
} finally { $n.Dispose() }"#;
            let _ = Command::new(shell)
                .creation_flags(0x08000000)
                .env_remove("OPEN_JCAM_MES_TOKEN")
                .env(
                    "OPEN_JCAM_LOCAL_NOTICE",
                    msg.chars().take(220).collect::<String>(),
                )
                .args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-WindowStyle",
                    "Hidden",
                    "-Command",
                    script,
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
        #[cfg(not(windows))]
        eprintln!("{msg}");
    }
}
fn run(path: &Path) -> Result<Value> {
    let cfg = Arc::new(config(path)?);
    let owner = format!("{}-{}", std::process::id(), now());
    store::acquire(&owner, &cfg)?;
    let orders = Orders::default();
    if !cfg.mes.is_empty() {
        let (config, cache) = (cfg.clone(), orders.clone());
        thread::spawn(move || collect_mes(config, cache));
    }
    let (tx, rx) = mpsc::sync_channel(64);
    if cfg.notify {
        thread::spawn(move || notifier(rx));
    }
    let mut workers = Vec::new();
    for m in &cfg.machines {
        let (config, m, owner, cache, notices) = (
            cfg.clone(),
            m.clone(),
            owner.clone(),
            orders.clone(),
            tx.clone(),
        );
        workers.push(thread::spawn(move || {
            worker(config, m, owner, cache, notices)
        }));
    }
    let mut last_prune = None;
    loop {
        if !store::pulse(&owner)? {
            break;
        }
        if workers.iter().any(|w| w.is_finished()) {
            return Err("背景採集執行緒已退出。".into());
        }
        if last_prune.is_none_or(|time: Instant| time.elapsed().as_secs() >= 3600) {
            store::expire(cfg.retention_days)?;
            last_prune = Some(Instant::now());
        }
        thread::sleep(Duration::from_millis(750));
    }
    Ok(json!({"running":false}))
}
fn launch(path: &Path) -> Result<()> {
    if store::owner()?.is_some() {
        return Ok(());
    }
    config(path)?;
    let mut cmd = Command::new(std::env::current_exe().map_err(|e| e.to_string())?);
    cmd.args(["fleet", "run"])
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000200);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    for _ in 0..100 {
        if store::owner()?.is_some() {
            return Ok(());
        }
        if child.try_wait().map_err(|e| e.to_string())?.is_some() {
            break;
        }
        thread::sleep(Duration::from_millis(50));
    }
    let _ = child.kill();
    let _ = child.wait();
    Err("背景採集無法啟動，請檢查設定與資料目錄。".into())
}
pub(crate) fn status() -> Result<Value> {
    store::init()?;
    store::status(default_file().is_file())
}
pub(crate) fn control(body: &Value) -> Result<Value> {
    store::init()?;
    match body["action"].as_str() {
        Some("ack") if body.as_object().is_some_and(|m| m.len() == 2) => store::ack(
            body["id"]
                .as_i64()
                .filter(|v| *v > 0)
                .ok_or("通知編號無效")?,
        )?,
        Some("stop") if body.as_object().is_some_and(|m| m.len() == 1) => store::stop()?,
        Some("start") if body.as_object().is_some_and(|m| m.len() == 1) => launch(&default_file())?,
        _ => return Err("無效的背景採集操作。".into()),
    }
    status()
}
pub(crate) fn command(args: &[String]) -> Result<Value> {
    store::init()?;
    match args {
        [cmd] if cmd == "status" => status(),
        [cmd] if cmd == "stop" => control(&json!({"action":"stop"})),
        [cmd] if cmd == "start" => control(&json!({"action":"start"})),
        [cmd, path] if cmd == "start" => {
            launch(Path::new(path))?;
            status()
        }
        [cmd, path] if cmd == "run" => run(Path::new(path)),
        _ => Err("usage: open-jcam fleet start [config.json] | status | stop".into()),
    }
}
