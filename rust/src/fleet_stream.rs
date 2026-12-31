//! Read-only MTConnect Streams decoder. A /sample page may be sparse, may
//! contain only another device, and groups observations by type instead of
//! by sequence. Bind aliases to the last /current snapshot across pages.
use chrono::{DateTime, Timelike};
use roxmltree::{Document, Node, ParsingOptions};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};

#[derive(Clone, Debug)]
pub struct Stream {
    pub instance: String,
    pub first: u64,
    pub next: u64,
    pub last: u64,
    pub at: i64,
    pub machine: String,
    pub uuid: String,
    pub path: String,
    pub events: Vec<Event>,
    pub sources: BTreeMap<String, String>,
}

#[derive(Clone, Debug)]
pub struct Event {
    pub seq: u64,
    pub at: i64,
    pub key: String,
    pub value: Value,
}

const INVALID: &str = "Invalid MTConnect observation or header";
const DEVICE: &str = "Select one MTConnect device name or UUID";
const PATH: &str = "Select one MTConnect path componentId";
const CONFLICT: &str = "Conflicting MTConnect data items or sequences";

fn clean(s: &str, max: usize) -> Result<&str, String> {
    let s = s.trim();
    if s.chars().count() > max
        || s.chars().any(|c| {
            c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
    {
        return Err(INVALID.into());
    }
    Ok(s)
}

fn attr<'a>(node: Node<'a, '_>, name: &str) -> Result<&'a str, String> {
    clean(node.attribute(name).unwrap_or(""), 128)
}

fn number(s: &str) -> Result<u64, String> {
    if !s.bytes().all(|b| b.is_ascii_digit()) {
        return Err(INVALID.into());
    }
    s.parse().map_err(|_| INVALID.into())
}

fn millis(s: &str) -> Result<i64, String> {
    let t = DateTime::parse_from_rfc3339(s).map_err(|_| INVALID)?;
    // Same clock and timezone bounds as the foreground observer. Reject
    // unknown offsets and leap seconds rather than silently rolling forward.
    if s.as_bytes().get(10) != Some(&b'T')
        || s.ends_with("-00:00")
        || t.offset().local_minus_utc().abs() > 14 * 3600
        || t.nanosecond() >= 1_000_000_000
        || s.split_once('.')
            .is_some_and(|(_, frac)| frac.bytes().take_while(u8::is_ascii_digit).count() > 9)
    {
        return Err(INVALID.into());
    }
    Ok(t.timestamp_millis())
}

fn single<'a, 'input>(node: Node<'a, 'input>, name: &str) -> Result<Node<'a, 'input>, String> {
    let ns = node.tag_name().namespace().ok_or(INVALID)?;
    let mut values = node.children().filter(|n| n.has_tag_name((ns, name)));
    let value = values.next().ok_or(INVALID)?;
    if values.next().is_some() {
        return Err(INVALID.into());
    }
    Ok(value)
}

fn header(root: Node<'_, '_>, current: bool) -> Result<Stream, String> {
    if root.has_tag_name("MTConnectError") {
        if root
            .descendants()
            .any(|n| n.has_tag_name("Error") && n.attribute("errorCode") == Some("OUT_OF_RANGE"))
        {
            return Err("OUT_OF_RANGE".into());
        }
        return Err("MTConnect agent returned an error".into());
    }
    let version = root
        .tag_name()
        .namespace()
        .and_then(|ns| ns.strip_prefix("urn:mtconnect.org:MTConnectStreams:"))
        .and_then(|v| v.split_once('.'))
        .ok_or(INVALID)?;
    if !root.has_tag_name("MTConnectStreams") {
        return Err(INVALID.into());
    }
    number(version.0)?;
    number(version.1)?;
    let h = single(root, "Header")?;
    let instance = attr(h, "instanceId")?;
    number(instance)?;
    let first = number(attr(h, "firstSequence")?)?;
    let last = number(attr(h, "lastSequence")?)?;
    let next = number(attr(h, "nextSequence")?)?;
    // lastSequence is the end of the *buffer*, not necessarily this page.
    let limit = last.checked_add(1).ok_or(INVALID)?;
    if first == 0 || next < first || next > limit || (current && next != limit) {
        return Err(INVALID.into());
    }
    Ok(Stream {
        instance: instance.into(),
        first,
        next,
        last,
        at: millis(attr(h, "creationTime")?)?,
        machine: String::new(),
        uuid: String::new(),
        path: String::new(),
        events: Vec::new(),
        sources: BTreeMap::new(),
    })
}

fn select_device<'a, 'input>(
    streams: Node<'a, 'input>,
    wanted: &str,
) -> Result<Option<Node<'a, 'input>>, String> {
    let ns = streams.tag_name().namespace().ok_or(INVALID)?;
    let mut uuids = HashSet::new();
    let mut selected = None;
    for device in streams
        .children()
        .filter(|n| n.has_tag_name((ns, "DeviceStream")))
    {
        if device.children().any(|n| {
            n.has_tag_name((ns, "ComponentStream")) && n.attribute("component") == Some("Agent")
        }) {
            continue;
        }
        let uuid = attr(device, "uuid")?;
        let name = attr(device, "name")?;
        if (name.is_empty() && uuid.is_empty()) || (!uuid.is_empty() && !uuids.insert(uuid)) {
            return Err(DEVICE.into());
        }
        if (wanted.is_empty() || wanted == uuid || wanted == name)
            && selected.replace(device).is_some()
        {
            return Err(DEVICE.into());
        }
    }
    Ok(selected)
}

// Select one physical data item per logical signal. For example, the
// controller's tool slot wins over a tool asset ID, even when unavailable.
fn signal(n: Node<'_, '_>, ns: &str, local: bool) -> Result<Option<(&'static str, u8)>, String> {
    let tag = n.tag_name();
    let sub = attr(n, "subType")?;
    Ok(match tag.name() {
        "WorkOrder" | "WorkOrderId" | "JobId" | "JobOrderId" if local => Some(("work_order", 0)),
        "StopReason" | "DowntimeReason" => Some(("reason", 0)),
        _ if tag.namespace() != Some(ns) => None,
        "Availability" => Some(("available", 0)),
        "ControllerMode" => Some(("mode", 0)),
        "EmergencyStop" => Some(("emergency", 0)),
        _ if !local => None,
        "Execution" => Some(("execution", 0)),
        "ToolNumber" => Some(("tool", 0)),
        "ToolId" => Some(("tool", 1)),
        "Program" => match sub {
            "MAIN" => Some(("code", 0)),
            "" => Some(("code", 1)),
            "ACTIVE" => Some(("code", 2)),
            _ => None,
        },
        "PartCount" => match sub {
            "COMPLETE" => Some(("qty", 0)),
            "ALL" => Some(("qty", 1)),
            "" => Some(("qty", 2)),
            "GOOD" => Some(("good", 0)),
            _ => None,
        },
        _ => None,
    })
}

fn decode(n: Node<'_, '_>, key: &str, id: &str) -> Result<Event, String> {
    if id.is_empty() || n.children().any(|c| c.is_element()) {
        return Err(INVALID.into());
    }
    let seq = number(attr(n, "sequence")?)?;
    let at = millis(attr(n, "timestamp")?)?;
    let text: String = n
        .children()
        .filter(|c| c.is_text())
        .filter_map(|c| c.text())
        .collect();
    let raw = clean(&text, if key == "condition" { 512 } else { 128 })?;
    let mut name = key.to_owned();
    let value = match key {
        "condition" => {
            let code = attr(n, "nativeCode")?;
            if id.contains(':') {
                return Err(INVALID.into());
            }
            name = format!("alarm:{id}:{code}");
            if n.has_tag_name("Fault") || n.has_tag_name("Warning") {
                let msg = format!("{code} {raw}");
                Value::from(if msg.trim().is_empty() {
                    attr(n, "type")?
                } else {
                    msg.trim()
                })
            } else if n.has_tag_name("Normal") {
                Value::Null
            } else {
                // No signal is not evidence that the condition cleared.
                Value::Bool(false)
            }
        }
        "emergency" => {
            name = format!("alarm:{id}:EMERGENCY_STOP");
            match raw {
                "TRIGGERED" => Value::from("EMERGENCY_STOP"),
                "ARMED" => Value::Null,
                _ => Value::Bool(false),
            }
        }
        "available" => match raw {
            "AVAILABLE" => Value::Bool(true),
            "UNAVAILABLE" => Value::Bool(false),
            _ => return Err(INVALID.into()),
        },
        _ if raw.is_empty() || raw == "UNAVAILABLE" => Value::Null,
        "qty" | "good" => Value::from(number(raw)?),
        "execution" => Value::from(raw.to_ascii_uppercase()),
        _ => Value::from(raw),
    };
    Ok(Event {
        seq,
        at,
        key: name,
        value,
    })
}

pub fn parse(xml: &str, device: &str, path: &str, current: bool) -> Result<Stream, String> {
    parse_inner(xml, device, path, current, &BTreeMap::new())
}

pub fn parse_sample(
    xml: &str,
    device: &str,
    path: &str,
    pinned: &BTreeMap<String, String>,
) -> Result<Stream, String> {
    parse_inner(xml, device, path, false, pinned)
}

fn parse_inner(
    xml: &str,
    device: &str,
    path: &str,
    current: bool,
    pinned: &BTreeMap<String, String>,
) -> Result<Stream, String> {
    if xml.len() > 2 * 1024 * 1024 || xml.contains("<!DOCTYPE") || xml.contains("<!ENTITY") {
        return Err(INVALID.into());
    }
    let options = ParsingOptions {
        allow_dtd: false,
        nodes_limit: 120_000,
    };
    let doc = Document::parse_with_options(xml, options).map_err(|_| INVALID)?;
    let root = doc.root_element();
    let mut stream = header(root, current)?;
    stream.sources.clone_from(pinned);
    let ns = root.tag_name().namespace().ok_or(INVALID)?;
    let Some(selected) = select_device(single(root, "Streams")?, clean(device, 128)?)? else {
        // Device-wide Agent pages can contain observations solely for other
        // machines. The cursor is still the Header's nextSequence.
        return if current {
            Err(DEVICE.into())
        } else {
            Ok(stream)
        };
    };
    let uuid = attr(selected, "uuid")?;
    let name = attr(selected, "name")?;
    stream.machine = (if name.is_empty() { uuid } else { name }).into();
    stream.uuid = uuid.into();
    let components = || {
        selected
            .children()
            .filter(|n| n.has_tag_name((ns, "ComponentStream")))
    };
    let path = clean(path, 128)?;
    let mut paths = HashSet::new();
    for c in components().filter(|n| n.attribute("component") == Some("Path")) {
        let id = attr(c, "componentId")?;
        if id.is_empty() || !paths.insert(id) {
            return Err(PATH.into());
        }
        if path.is_empty() || id == path {
            if !stream.path.is_empty() {
                return Err(PATH.into());
            }
            stream.path = id.into();
        }
    }
    if current && !path.is_empty() && stream.path.is_empty() {
        return Err(PATH.into());
    }

    let mut sequences = HashSet::new();
    let mut by_id = HashMap::new();
    let mut preferred = HashMap::new();
    let mut values = Vec::new();
    for component in components() {
        let is_path = component.attribute("component") == Some("Path");
        if is_path && attr(component, "componentId")? != stream.path {
            continue;
        }
        let local = is_path
            || (paths.len() <= 1 && path.is_empty())
            || (current && paths.len() == 1 && !stream.path.is_empty());
        for group in component.children().filter(|n| n.is_element()) {
            let condition = group.has_tag_name((ns, "Condition"));
            if !condition && !group.has_tag_name((ns, "Events")) {
                continue;
            }
            for n in group.children().filter(|n| n.is_element()) {
                let tag = n.tag_name();
                let (key, rank) = if condition {
                    if tag.namespace() != Some(ns)
                        || !matches!(tag.name(), "Fault" | "Warning" | "Normal" | "Unavailable")
                    {
                        continue;
                    }
                    ("condition", 0)
                } else if let Some(v) = signal(n, ns, local)? {
                    v
                } else {
                    // A /sample page may omit the selected Path when only
                    // a Controller-level signal changed. Reuse that exact
                    // item if /current already resolved it unambiguously.
                    let Some(v) = signal(n, ns, true)? else {
                        continue;
                    };
                    if pinned.get(v.0).map(String::as_str) != n.attribute("dataItemId")
                        || !pinned.contains_key(v.0)
                    {
                        continue;
                    }
                    v
                };
                let id = attr(n, "dataItemId")?;
                let event = decode(n, key, id)?;
                if event.seq == 0
                    || event.seq >= stream.next
                    || (!current && event.seq < stream.first)
                {
                    return Err(INVALID.into());
                }
                if !sequences.insert(event.seq) {
                    return Err(CONFLICT.into());
                }
                if let Some(previous) = by_id.insert(id, (key, rank)) {
                    if previous != (key, rank) || (current && !condition) {
                        return Err(CONFLICT.into());
                    }
                }
                if condition {
                    stream.events.push(event);
                    continue;
                }
                if let Some(bound) = pinned.get(key) {
                    if bound != id {
                        continue;
                    }
                } else {
                    let best = preferred.entry(key).or_insert((rank, id));
                    if best.0 == rank && best.1 != id {
                        return Err(CONFLICT.into());
                    }
                    if rank < best.0 {
                        *best = (rank, id);
                    }
                }
                values.push((key, id, event));
            }
        }
    }
    for (key, (_, id)) in preferred {
        stream.sources.insert(key.into(), id.into());
    }
    for (key, id, event) in values {
        if stream.sources[key] == id {
            stream.events.push(event);
        }
    }
    stream.events.sort_unstable_by_key(|e| e.seq);
    if current {
        let count = |key: &str| {
            stream
                .events
                .iter()
                .find(|e| e.key == key)
                .and_then(|e| e.value.as_u64())
        };
        if let (Some(total), Some(good)) = (count("qty"), count("good")) {
            if good > total {
                return Err(INVALID.into());
            }
        }
    }
    Ok(stream)
}

#[cfg(test)]
mod tests {
    use super::*;

    const CURRENT: &str = include_str!("../../docs/demos/factory/cnc-current.xml");

    fn page(body: &str) -> String {
        format!(
            r#"<MTConnectStreams xmlns="urn:mtconnect.org:MTConnectStreams:2.4">
            <Header instanceId="34" creationTime="2026-12-29T16:00:03+08:00" firstSequence="101" lastSequence="210" nextSequence="119"/>
            <Streams>{body}</Streams></MTConnectStreams>"#
        )
    }

    fn path(body: &str) -> String {
        format!(
            r#"<DeviceStream name="VMC-01" uuid="mill-01">
        <ComponentStream component="Path" componentId="path1">
        {body}</ComponentStream></DeviceStream>"#
        )
    }

    fn item(tag: &str, id: &str, seq: u64, ms: u64, extra: &str, text: &str) -> String {
        format!(
            r#"<{tag} dataItemId="{id}" sequence="{seq}" timestamp="2026-12-29T08:00:01.{ms:03}Z" {extra}>{text}</{tag}>"#
        )
    }

    #[test]
    fn current_establishes_signal_identity_even_for_old_values() {
        let xml = CURRENT.replace("firstSequence=\"1\"", "firstSequence=\"100\"");
        let s = parse(&xml, "", "", true).unwrap();
        assert_eq!((s.first, s.next, s.last), (100, 113, 112));
        assert_eq!(s.instance, "34");
        assert_eq!(s.machine, "VMC-01");
        assert_eq!(s.uuid, "mill-01");
        assert_eq!(s.path, "path1");
        assert_eq!(s.at, millis("2026-12-29T16:00:00+08:00").unwrap());
        assert_eq!(s.sources["code"], "main");
        assert_eq!(s.sources["tool"], "tool");
        let value = |key: &str| {
            s.events
                .iter()
                .find(|e| e.key == key)
                .unwrap()
                .value
                .clone()
        };
        assert_eq!(value("code"), "O1001");
        assert_eq!(value("work_order"), "WO-2401");
        assert_eq!(value("execution"), "ACTIVE");
        assert_eq!(value("qty"), 100);
        assert_eq!(value("good"), 98);
        assert_eq!(value("available"), true);
        assert_eq!(value("mode"), "AUTOMATIC");
        assert_eq!(value("tool"), "T1");
        assert!(parse(&xml, "mill-02", "", true).is_err());
        assert!(parse(&xml, "", "other", true).is_err());
    }

    #[test]
    fn reorders_grouped_events_without_collapsing_short_stops_or_tool_changes() {
        let seed = parse(CURRENT, "", "", true).unwrap();
        let mut events = item("ToolNumber", "tool", 114, 200, "", "T2");
        events += &item("ToolNumber", "tool", 115, 225, "", "T3");
        events += &item("Execution", "exec", 113, 100, "", "FEED_HOLD");
        events += &item("Execution", "exec", 116, 255, "", "ACTIVE");
        events += &item("Program", "sub", 117, 300, r#"subType="ACTIVE""#, "O0003");
        events += &item("ToolId", "serial", 118, 500, "", "T0027-S");
        let xml = page(&path(&format!("<Events>{events}</Events>")));
        let s = parse_sample(&xml, "mill-01", "path1", &seed.sources).unwrap();
        assert_eq!((s.first, s.last, s.next), (101, 210, 119));
        assert_eq!(
            s.events.iter().map(|e| e.seq).collect::<Vec<_>>(),
            [113, 114, 115, 116]
        );
        assert_eq!(s.events[0].value, "FEED_HOLD");
        assert_eq!(s.events[1].value, "T2");
        assert_eq!(s.events[2].value, "T3");
        assert_eq!(s.events[3].value, "ACTIVE");
        assert_eq!(s.events[3].at - s.events[0].at, 155);
        assert_eq!(s.sources, seed.sources);
    }

    #[test]
    fn sparse_pages_advance_the_agent_cursor_but_do_not_switch_machines() {
        let event = item("Program", "main", 115, 1, "", "O0900");
        let xml = path(&format!("<Events>{event}</Events>"));
        for body in [
            String::new(),
            xml.replace("mill-01", "mill-02"),
            xml.replace("path1", "path2"),
            xml.replace("Program", "ProgramComment"),
        ] {
            let s = parse(&page(&body), "mill-01", "path1", false).unwrap();
            assert!(s.events.is_empty());
            assert_eq!(s.next, 119);
        }
        let controller = path(&format!(
            "<Events>{}</Events>",
            item("Execution", "exec", 117, 50, "", "READY")
        ))
        .replace("component=\"Path\"", "component=\"Controller\"");
        let seed = parse(CURRENT, "", "", true).unwrap();
        let s = parse_sample(&page(&controller), "mill-01", "path1", &seed.sources).unwrap();
        assert_eq!(s.events[0].value, "READY");
        assert!(s.path.is_empty());
        let multi = page(&(xml.clone() + &xml.replace("mill-01", "mill-02")));
        assert!(parse(&multi, "", "", false).is_err());
        assert!(parse(&multi, "VMC-01", "", false).is_err());
        assert_eq!(parse(&multi, "mill-02", "", false).unwrap().uuid, "mill-02");
    }

    #[test]
    fn simultaneous_alarm_codes_and_condition_resets_are_independent() {
        let mut c = item("Fault", "alarm", 113, 11, r#"nativeCode="A01""#, "Level");
        c += &item("Fault", "alarm", 114, 22, r#"nativeCode="A02""#, "Door");
        c += &item("Normal", "alarm", 115, 33, r#"nativeCode="A02""#, "");
        c += &item("Normal", "alarm", 116, 44, "", "");
        let mut events = item("EmergencyStop", "estop", 117, 55, "", "TRIGGERED");
        events += &item("Execution", "exec", 118, 66, "", "UNAVAILABLE");
        let xml = page(&path(&format!(
            "<Condition>{c}</Condition><Events>{events}</Events>"
        )));
        let s = parse(&xml, "", "", false).unwrap();
        assert_eq!(s.events[0].key, "alarm:alarm:A01");
        assert_eq!(s.events[0].value, "A01 Level");
        assert_eq!(s.events[1].key, "alarm:alarm:A02");
        assert_eq!(s.events[2].key, "alarm:alarm:A02");
        assert!(s.events[2].value.is_null());
        assert_eq!(s.events[3].key, "alarm:alarm:");
        assert!(s.events[3].value.is_null());
        assert_eq!(s.events[4].value, "EMERGENCY_STOP");
        assert!(s.events[5].value.is_null());
    }

    #[test]
    fn malformed_pages_and_stale_sequences_do_not_look_like_an_empty_response() {
        let one = item("Execution", "x", 114, 100, "", "ACTIVE");
        let xml = page(&path(&format!("<Events>{one}</Events>")));
        for s in [
            xml.replace("114", "119"),
            xml.replace("114", "100"),
            xml.replace("lastSequence=\"210\"", "lastSequence=\"117\""),
            xml.replace("firstSequence=\"101\"", "firstSequence=\"120\""),
            xml.replace("2026-12-29T16:00:03+08:00", "2026-12-29T16:00:03"),
            xml.replace("2026-12-29T08:00:01.100Z", "2026-02-29T08:00:01.100Z"),
            xml.replace("ACTIVE", "<nested/>"),
            xml.replace("ACTIVE", "ACT&#x202e;IVE"),
            xml.replace("</Events>", &format!("{one}</Events>")),
            xml.replace("urn:mtconnect.org", "urn:unrelated"),
            format!("<!DOCTYPE root>{xml}"),
            CURRENT.replace(">100<", ">-2<"),
        ] {
            assert!(parse(&s, "", "", false).is_err(), "{s}");
        }
        assert!(parse(&CURRENT.replace(">100<", ">97<"), "", "", true).is_err());
        assert!(parse(
            &CURRENT.replace("112\" timestamp", "111\" timestamp"),
            "",
            "",
            true
        )
        .is_err());
        let error = r#"<MTConnectError xmlns="urn:mtconnect.org:MTConnectError:2.4"><Errors><Error errorCode="OUT_OF_RANGE">old cursor</Error></Errors></MTConnectError>"#;
        assert_eq!(parse(error, "", "", false).unwrap_err(), "OUT_OF_RANGE");
    }
}
