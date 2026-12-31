//! A cursor and its measurements are persisted in the same SQLite transaction.
//! Project live time to the last complete page, not to the viewer's wall clock.
use super::{Config, Machine};
use crate::fleet_stream::{Event, Stream};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub(super) struct State {
    pub id: String,
    pub name: String,
    pub device: String,
    pub uuid: String,
    pub path: String,
    pub instance: String,
    pub next: u64,
    pub sources: BTreeMap<String, String>,
    pub at: i64,
    pub verified_at: i64,
    pub failed: i64,
    pub syncing: bool,
    pub backfilled: u64,
    pub reconnecting: bool,
    lost_prefix: bool,
    pub signals: BTreeMap<String, Value>,
    pub alarms: BTreeMap<String, String>,
    pub mes: String,
    pub batch: Option<String>,
    // Count only observed ACTIVE time under one continuous dispatch match.
    // Lifetime machine totals cannot be used as progress for a new order.
    batch_job: Option<String>,
    batch_digest: Option<String>,
    batch_active_start: Option<i64>,
    pub order: Option<String>,
    pub mes_reason: Option<String>,
    anchor: i64,
    stopped_since: Option<i64>,
    // A stop already underway at the first reading has no observed start.
    observed_stop: bool,
    active_ms: i64,
    stop_ms: i64,
    gap_ms: i64,
    qty: Option<u64>,
    good: Option<u64>,
    changes: u64,
    stops: u64,
    short_stops: u64,
}

#[derive(Default)]
pub(super) struct Journal {
    pub events: Vec<(i64, &'static str, String)>,
    pub alerts: Vec<(i64, &'static str, Option<String>)>,
}
impl Journal {
    pub fn event(&mut self, at: i64, kind: &'static str, detail: impl Into<String>) {
        self.events.push((at, kind, detail.into()));
    }
    pub fn warn(&mut self, at: i64, kind: &'static str, detail: impl Into<String>) {
        self.alerts.push((at, kind, Some(detail.into())));
    }
    pub fn resolve(&mut self, at: i64, kind: &'static str) {
        self.alerts.push((at, kind, None));
    }
}
impl State {
    pub fn new(machine: &Machine) -> Self {
        Self {
            id: machine.id.clone(),
            name: machine.name.clone(),
            ..Self::default()
        }
    }
    fn text(&self, k: &str) -> Option<&str> {
        self.signals.get(k).and_then(Value::as_str)
    }
    fn mode(&self) -> &'static str {
        if self.signals.get("available") == Some(&Value::Bool(false))
            || self.signals.get("estop_unknown") == Some(&Value::Bool(true))
        {
            return "unknown";
        }
        if self.alarms.keys().any(|k| k.ends_with(":EMERGENCY_STOP")) {
            return "stopped";
        }
        match self.text("execution") {
            Some("ACTIVE") => "running",
            Some(
                "READY"
                | "STOPPED"
                | "INTERRUPTED"
                | "FEED_HOLD"
                | "PROGRAM_STOPPED"
                | "PROGRAM_COMPLETED"
                | "OPTIONAL_STOP"
                | "WAIT"
                | "STOPPING"
                | "PROGRAM_OPTIONAL_STOP",
            ) => "stopped",
            _ => "unknown",
        }
    }
    fn alarm(&self) -> Option<String> {
        (!self.alarms.is_empty()).then(|| {
            self.alarms
                .values()
                .take(4)
                .cloned()
                .collect::<Vec<_>>()
                .join(" / ")
        })
    }
    fn tally(&mut self, t: i64) {
        let elapsed = (t - self.anchor).max(0);
        if self.anchor != 0 {
            match self.mode() {
                "running" => self.active_ms += elapsed,
                "stopped" => self.stop_ms += elapsed,
                _ => self.gap_ms += elapsed,
            }
        }
        self.anchor = t.max(self.anchor);
    }
    fn check_stop(&self, t: i64, cfg: &Config, log: &mut Journal) {
        if let Some(from) = self.stopped_since {
            let threshold = cfg.stopped_s * 1000;
            if t - from >= threshold {
                log.warn(
                    from + threshold,
                    "stopped",
                    format!("連續停機達 {} 秒", cfg.stopped_s),
                );
            }
        }
    }
    fn update_signal(&mut self, e: &Event) {
        if e.key.starts_with("alarm:") {
            let unavailable = e.value == Value::Bool(false);
            if e.key.ends_with(":EMERGENCY_STOP") {
                self.signals
                    .insert("estop_unknown".into(), Value::Bool(unavailable));
                if !e.value.is_null() {
                    self.signals.remove("execution");
                }
            }
            if unavailable {
                return;
            }
            if let Some(v) = e.value.as_str() {
                self.alarms.insert(e.key.clone(), v.into());
            } else if e.key.ends_with(':') {
                self.alarms.retain(|k, _| !k.starts_with(&e.key));
            } else {
                self.alarms.remove(&e.key);
            }
        } else {
            if e.key == "available" && e.value == Value::Bool(false) {
                self.signals.retain(|key, _| key == "estop_unknown");
                self.clear_pairing();
            } else if e.key != "available"
                && self.signals.get("available") == Some(&Value::Bool(false))
            {
                return;
            }
            self.signals.insert(e.key.clone(), e.value.clone());
        }
    }
    fn fault(&self, t: i64, log: &mut Journal) {
        if let Some(msg) = self.alarm() {
            log.event(t, "alarm", msg.clone());
            log.warn(t, "fault", msg);
        } else {
            log.resolve(t, "fault");
        }
    }
    fn event(&mut self, e: &Event, cfg: &Config, log: &mut Journal) {
        let t = e.at.max(self.anchor);
        self.tally(t);
        self.check_stop(t, cfg, log);
        if self.signals.get("available") == Some(&Value::Bool(false))
            && e.key != "available"
            && !e.key.starts_with("alarm:")
        {
            return;
        }
        let prior = self.mode();
        let alarm = self.alarm();
        let old = self.signals.get(&e.key).cloned().unwrap_or(Value::Null);
        self.update_signal(e);
        if alarm != self.alarm() {
            self.fault(t, log);
        }
        let mode = self.mode();
        if prior != mode {
            if prior == "stopped" {
                if let Some(from) = self.stopped_since.take() {
                    let d = t - from;
                    if mode == "running" {
                        if self.observed_stop && d > 0 && d < 60000 {
                            self.short_stops += 1;
                        }
                        log.event(
                            t,
                            "resume",
                            format!("恢復運轉 · 停機 {:.3} s", d as f64 / 1000.),
                        );
                    }
                }
                self.observed_stop = false;
                log.resolve(t, "stopped");
            } else if mode == "running" {
                log.event(t, "resume", "運轉");
            }
            if mode == "stopped" {
                self.observed_stop = prior == "running";
                if self.observed_stop {
                    self.stops += 1;
                }
                self.stopped_since = Some(t);
                let reason = self
                    .alarm()
                    .or_else(|| self.text("reason").map(String::from))
                    .unwrap_or_else(|| self.text("execution").unwrap_or("").into());
                log.event(t, "stop", reason);
            }
            if mode == "unknown" {
                log.event(t, "gap", "CNC 狀態不可用");
                log.warn(t, "signal", "CNC 狀態不可用");
            } else if prior == "unknown" {
                log.resolve(t, "signal");
            }
        }
        if e.value == old {
            return;
        }
        match e.key.as_str() {
            "tool" => {
                if let (Some(before), Some(after)) = (old.as_str(), e.value.as_str()) {
                    self.changes += 1;
                    log.event(t, "tool", format!("{before} → {after}"));
                }
            }
            "qty" | "good" => {
                let counter = if e.key == "qty" {
                    &mut self.qty
                } else {
                    &mut self.good
                };
                if let Some(value) = e.value.as_u64() {
                    let total = counter.get_or_insert(0);
                    if let Some(prev) = old.as_u64() {
                        if value >= prev {
                            *total = total.saturating_add(value - prev);
                            if e.key == "qty" {
                                log.event(t, "output", format!("+{}", value - prev));
                            }
                        } else {
                            log.event(t, "reset", format!("{} · {prev} → {value}", e.key));
                        }
                    }
                }
            }
            "code" | "work_order" => {
                self.clear_pairing();
                log.event(
                    t,
                    if e.key == "code" { "program" } else { "order" },
                    e.value.as_str().unwrap_or("—"),
                );
            }
            "reason" if mode == "stopped" => {
                if let Some(v) = e.value.as_str() {
                    log.event(t, "stop", v);
                }
            }
            _ => {}
        }
    }

    pub fn seed(&mut self, stream: Stream, log: &mut Journal) -> Result<(), String> {
        if stream.at < self.at {
            return Err("Agent 時間倒退".into());
        }
        // After eviction, replay the retained tail. The only snapshot values
        // safe to carry into its first event predate firstSequence. Newer
        // counters and tools must establish fresh baselines inside the tail.
        let salvage = self.next > 0
            && self.instance == stream.instance
            && self.next < stream.first
            && stream.first < stream.next;
        if self.next != 0 {
            self.tally(self.at);
            if !salvage {
                self.gap_ms += stream.at - self.at;
            }
            let msg = if self.instance != stream.instance {
                "Agent 重新啟動，無法還原跨次事件"
            } else {
                "事件已超出 Agent 緩衝範圍"
            };
            log.event(stream.at, "gap", msg);
            log.warn(stream.at, "gap", msg);
            log.resolve(stream.at, "stopped");
        } else {
            log.event(stream.at, "start", "開始監看");
        }
        self.device = stream.machine;
        self.uuid = stream.uuid;
        self.path = stream.path;
        self.instance = stream.instance;
        self.verified_at = stream.at;
        self.sources = stream.sources;
        self.lost_prefix = salvage;
        self.next = if salvage { stream.first } else { stream.next };
        if !salvage {
            self.at = stream.at;
            self.anchor = stream.at;
        }
        self.clear_pairing();
        self.signals.clear();
        // Existing faults need explicit Normal/ARMED evidence, including
        // when /current reports unavailable after an agent restart.
        for e in &stream.events {
            if !salvage || e.seq < stream.first {
                self.update_signal(e);
            }
        }
        if self.signals.get("qty").is_some_and(Value::is_number) {
            self.qty.get_or_insert(0);
        }
        if self.signals.get("good").is_some_and(Value::is_number) {
            self.good.get_or_insert(0);
        }
        self.stopped_since = (!salvage && self.mode() == "stopped").then_some(self.at);
        self.observed_stop = false;
        if !salvage {
            self.fault(self.at, log);
            if self.mode() == "unknown" {
                log.warn(self.at, "signal", "CNC 狀態不可用");
            } else {
                log.resolve(self.at, "signal");
            }
        }
        self.syncing = salvage;
        self.reconnecting = salvage;
        Ok(())
    }

    pub fn page(&mut self, page: Stream, cfg: &Config, log: &mut Journal) -> Result<(), String> {
        if page.instance != self.instance
            || page.first > self.next
            || page.next < self.next
            || page.next == self.next && page.last >= self.next
        {
            return Err("事件頁序號與本機進度不符".into());
        }
        if page.at < self.at
            || (!page.uuid.is_empty() && page.uuid != self.uuid)
            || (!page.machine.is_empty() && page.machine != self.device)
            || (!page.path.is_empty() && page.path != self.path)
        {
            return Err("機台、通道或時間不符".into());
        }
        if self.lost_prefix {
            let first = page
                .events
                .iter()
                .find(|e| e.seq >= self.next)
                .map(|e| e.at);
            if first.is_some() || page.next > page.last {
                let start = first.unwrap_or(page.at).max(self.at);
                self.gap_ms += start - self.at;
                self.anchor = start;
                self.stopped_since = (self.mode() == "stopped").then_some(start);
                self.fault(start, log);
                self.lost_prefix = false;
            }
        }
        for e in &page.events {
            if e.seq < self.next {
                continue;
            }
            if e.at > page.at + 10000 {
                return Err("CNC 事件時間超前".into());
            }
            if self.reconnecting {
                self.backfilled += 1;
            }
            self.event(e, cfg, log);
        }
        self.next = page.next;
        self.sources = page.sources;
        self.syncing = page.next <= page.last;
        self.at = if self.syncing {
            self.at.max(self.anchor)
        } else {
            page.at.max(self.anchor)
        };
        self.check_stop(self.at, cfg, log);
        Ok(())
    }

    pub fn clear_pairing(&mut self) {
        self.mes = "none".into();
        self.batch = None;
        self.batch_job = None;
        self.batch_digest = None;
        self.batch_active_start = None;
        self.order = None;
        self.mes_reason = None;
    }

    pub fn pairing(&mut self, orders: Option<&[Value]>, log: &mut Journal) {
        let previous = self.batch.take();
        let previous_job = self.batch_job.take();
        let previous_digest = self.batch_digest.take();
        let previous_order = self.order.take();
        self.mes_reason = None;
        let mut result = "unavailable";
        if let Some(orders) = orders {
            let mut hits = orders.iter().filter(|o| {
                o["machine"]
                    .as_str()
                    .is_some_and(|m| m == self.device || !self.uuid.is_empty() && m == self.uuid)
                    && self
                        .text("work_order")
                        .is_none_or(|w| o["workOrder"].as_str().or(o["id"].as_str()) == Some(w))
                    && self.text("code").is_some_and(|code| {
                        o["programs"]
                            .as_array()
                            .is_some_and(|p| p.iter().any(|x| x["program"] == code))
                    })
            });
            result = "none";
            if let Some(o) = hits.next() {
                if hits.next().is_some() {
                    result = "ambiguous";
                } else if self.mode() != "unknown" {
                    self.order = o["workOrder"]
                        .as_str()
                        .or(o["id"].as_str())
                        .map(String::from);
                    self.batch = o["id"].as_str().map(String::from);
                    self.batch_job = o["job"].as_str().map(String::from);
                    self.batch_digest = self.text("code").and_then(|code| {
                        let mut routes = o["programs"]
                            .as_array()?
                            .iter()
                            .filter(|r| r["program"] == code);
                        let digest = routes.next()?["sha256"].as_str()?;
                        routes.next().is_none().then(|| digest.to_owned())
                    });
                    self.mes_reason = o["reason"].as_str().map(String::from);
                    result = "matched";
                }
            }
        }
        if self.batch != previous
            || self.batch_job != previous_job
            || self.batch_digest != previous_digest
            || self.order != previous_order
            || self.batch_active_start.is_none()
        {
            self.batch_active_start = self.batch.as_ref().map(|_| {
                self.active_ms
                    + if self.mode() == "running" && self.anchor > 0 {
                        (self.at - self.anchor).max(0)
                    } else {
                        0
                    }
            });
            if let Some(id) = &self.batch {
                log.event(self.at, "order", format!("MES · {id}"));
            }
        }
        self.mes = result.into();
        if result == "unavailable"
            || result == "ambiguous"
            || result == "none" && self.mode() == "running"
        {
            log.warn(
                self.at,
                "mes",
                match result {
                    "unavailable" => "無法讀取 MES 派工",
                    "ambiguous" => "多筆派工符合，暫停歸批",
                    _ => "運轉程式與派工不符",
                },
            );
        } else {
            log.resolve(self.at, "mes");
        }
    }

    pub fn report(&self) -> Value {
        let mut s = self.clone();
        s.tally(s.at);
        let status = if s.failed > 0 {
            "offline"
        } else if s.syncing {
            "syncing"
        } else {
            s.mode()
        };
        let reason = if s.mode() == "stopped" {
            s.alarm()
                .or(s.mes_reason.clone())
                .or_else(|| s.text("reason").map(String::from))
        } else {
            None
        };
        json!({"id":s.id,"name":s.name,"device":s.device,"uuid":s.uuid,"status":status,"at":s.at,"code":s.text("code"),
            "batch_job":s.batch_job,"batch_digest":s.batch_digest,
            "batch_active_ms":s.batch_active_start.map(|start|(s.active_ms-start).max(0)),
            "work_order":s.text("work_order").or(s.order.as_deref()),"tool":s.text("tool"),"execution":s.text("execution"),
            "batch":s.batch,"mes":s.mes,"reason":reason,"alarm":s.alarm(),"qty":s.qty,"good":s.good,
            "changes":s.changes,"stops":s.stops,"short_stops":s.short_stops,"backfilled":s.backfilled,
            "active_ms":s.active_ms,"stop_ms":s.stop_ms,"gap_ms":s.gap_ms})
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn signal(s: &mut State, log: &mut Journal, at: i64, key: &str, value: Value) {
        let event = Event {
            seq: at as u64,
            at,
            key: key.into(),
            value,
        };
        s.event(
            &event,
            &Config {
                stopped_s: 1,
                ..Config::default()
            },
            log,
        );
    }
    #[test]
    fn unavailable_breaks_execution_tool_and_part_baselines() {
        let mut s = State::default();
        let mut log = Journal::default();
        signal(&mut s, &mut log, 100, "execution", json!("ACTIVE"));
        signal(&mut s, &mut log, 120, "qty", json!(32));
        signal(&mut s, &mut log, 130, "tool", json!("T1"));
        signal(&mut s, &mut log, 200, "available", json!(false));
        signal(&mut s, &mut log, 300, "qty", json!(99));
        signal(&mut s, &mut log, 400, "available", json!(true));
        assert_eq!(s.mode(), "unknown");
        signal(&mut s, &mut log, 500, "tool", json!("T3"));
        signal(&mut s, &mut log, 501, "qty", json!(120));
        signal(&mut s, &mut log, 550, "execution", json!("ACTIVE"));
        assert_eq!(
            (s.active_ms, s.gap_ms, s.changes, s.qty),
            (100, 350, 0, Some(0))
        );
        signal(&mut s, &mut log, 600, "qty", json!(121));
        assert_eq!(s.qty, Some(1));
        assert!(log.alerts.contains(&(550, "signal", None)));
    }
    #[test]
    fn scheduling_progress_is_bound_to_the_current_batch_and_revision() {
        let mut s = State {
            device: "M1".into(),
            ..State::default()
        };
        let mut log = Journal::default();
        signal(&mut s, &mut log, 100, "execution", json!("ACTIVE"));
        signal(&mut s, &mut log, 150, "code", json!("O1"));
        let mut orders = [
            json!({"machine":"M1","id":"B","job":"a","programs":[{"program":"O1","sha256":"v1"}]}),
        ];
        s.at = 1000;
        s.pairing(Some(&orders), &mut log);
        signal(&mut s, &mut log, 1200, "execution", json!("STOPPED"));
        signal(&mut s, &mut log, 1300, "execution", json!("ACTIVE"));
        s.at = 1500;
        s.pairing(Some(&orders), &mut log);
        assert_eq!(s.report()["batch_active_ms"], 400);
        assert_eq!(s.report()["batch_digest"], "v1");
        orders[0]["programs"][0]["sha256"] = json!("v2");
        s.pairing(Some(&orders), &mut log);
        assert_eq!(s.report()["batch_active_ms"], 0);
        s.at += 100;
        assert_eq!(s.report()["batch_active_ms"], 100);
        orders[0]["job"] = json!("b");
        s.pairing(Some(&orders), &mut log);
        assert_eq!(s.report()["batch_active_ms"], 0);
        s.pairing(None, &mut log);
        assert!(s.report()["batch_active_ms"].is_null());
    }
    #[test]
    fn partial_stop_is_timed_but_not_classified_as_a_short_stop() {
        let mut s = State::default();
        let mut log = Journal::default();
        signal(&mut s, &mut log, 100, "execution", json!("STOPPED"));
        signal(&mut s, &mut log, 200, "execution", json!("ACTIVE"));
        assert_eq!((s.stop_ms, s.stops, s.short_stops), (100, 0, 0));
        signal(&mut s, &mut log, 300, "execution", json!("FEED_HOLD"));
        signal(&mut s, &mut log, 420, "execution", json!("ACTIVE"));
        signal(&mut s, &mut log, 500, "execution", json!("STOPPED"));
        signal(&mut s, &mut log, 60500, "execution", json!("ACTIVE"));
        assert_eq!((s.stop_ms, s.stops, s.short_stops), (60220, 2, 1));
    }
    #[test]
    fn emergency_stop_and_fault_need_explicit_reset() {
        let mut s = State::default();
        let mut log = Journal::default();
        let key = "alarm:estop:EMERGENCY_STOP";
        signal(&mut s, &mut log, 100, "execution", json!("ACTIVE"));
        signal(&mut s, &mut log, 200, key, json!("EMERGENCY_STOP"));
        assert_eq!(s.mode(), "stopped");
        signal(
            &mut s,
            &mut log,
            1300,
            "alarm:hyd:01",
            json!("low pressure"),
        );
        assert!(log
            .alerts
            .iter()
            .any(|(at, kind, msg)| *at == 1200 && *kind == "stopped" && msg.is_some()));
        signal(&mut s, &mut log, 1400, key, json!(false));
        signal(&mut s, &mut log, 1500, "alarm:hyd:", json!(false));
        assert_eq!(s.alarms.len(), 2);
        signal(&mut s, &mut log, 1600, "alarm:hyd:", Value::Null);
        assert_eq!(s.alarms.len(), 1);
        signal(&mut s, &mut log, 1700, key, Value::Null);
        assert_eq!(s.mode(), "unknown");
        assert!(s.alarm().is_none());
        assert_eq!((s.active_ms, s.stop_ms), (100, 1200));
    }
}
