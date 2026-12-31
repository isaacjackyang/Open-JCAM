//! The queue stores only scheduling inputs. Machine eligibility may include
//! live fleet IDs that do not need a manual rate entry.
use super::{invalid, Refusal};
use serde_json::Value;
use std::collections::HashSet;

pub(super) const EMPTY: &str = r#"{"jobs":[],"settings":{"start":480,"end":1020,"week":5,"buffer":0,"penalty":0},"machines":[]}"#;
const MAX_SAFE: u64 = 9_007_199_254_740_991;
const JOB_FIELDS: &[&str] = &[
    "id", "label", "eligible", "assigned", "minutes", "qty", "setup", "cost", "revenue", "due",
    "ready", "penalty", "source", "job", "rush",
];

fn fields(v: &Value, keys: &[&str]) -> bool {
    with_optional(v, keys, &[])
}

fn with_optional(v: &Value, keys: &[&str], optional: &[&str]) -> bool {
    v.as_object().is_some_and(|m| {
        keys.iter().all(|k| m.contains_key(*k))
            && m.len() == keys.len() + optional.iter().filter(|&&k| m.contains_key(k)).count()
    })
}

fn text(s: &str) -> bool {
    s.trim() == s
        && !s.starts_with('\u{feff}')
        && !s.ends_with('\u{feff}')
        && s.chars().count() <= 180
        && !s.chars().any(char::is_control)
}

fn unique_id<'a>(v: &'a Value, ids: &mut HashSet<&'a str>) -> bool {
    v.as_str()
        .is_some_and(|s| !s.is_empty() && text(s) && ids.insert(s))
}

fn integer(v: &Value, low: u64, high: u64) -> bool {
    v.as_u64().is_some_and(|n| (low..=high).contains(&n))
}

fn amount(v: &Value, max: f64) -> bool {
    v.as_f64().is_some_and(|n| (0.0..=max).contains(&n))
}

fn resource_kind<'a>(row: &'a Value, seen: &mut HashSet<(&'a str, &'a str)>) -> Option<&'a str> {
    let kind = row["kind"].as_str()?;
    let id = row["id"].as_str()?;
    if !matches!(
        kind,
        "tool" | "fixture" | "material" | "operator" | "heat" | "inspect"
    ) || id.is_empty()
        || !text(id)
        || id.chars().count() > 128
        || id
            .chars()
            .any(|c| matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
        || !seen.insert((kind, id))
    {
        return None;
    }
    Some(kind)
}

fn inventory(v: &Value) -> bool {
    let mut seen = HashSet::new();
    v.as_array().is_some_and(|rows| {
        rows.len() <= 256
            && rows.iter().all(|r| {
                fields(r, &["kind", "id", "capacity", "receipts"])
                    && resource_kind(r, &mut seen).is_some()
                    && integer(&r["capacity"], 0, 10_000_000)
                    && r["receipts"].as_array().is_some_and(|receipts| {
                        receipts.len() <= 32
                            && receipts.iter().all(|entry| {
                                fields(entry, &["at", "qty"])
                                    && integer(&entry["at"], 1, MAX_SAFE)
                                    && integer(&entry["qty"], 1, 10_000_000)
                            })
                    })
            })
    })
}

// An absent inventory entry must remain a visible shortage in the planner.
fn needs(v: &Value) -> bool {
    let mut seen = HashSet::new();
    v.as_array().is_some_and(|rows| {
        rows.len() <= 64
            && rows.iter().all(|r| {
                let Some(kind) = resource_kind(r, &mut seen) else {
                    return false;
                };
                let (min, max) = match kind {
                    "heat" | "inspect" => (1, 525_600),
                    "operator" => (0, 525_600),
                    _ => (0, 0),
                };
                fields(r, &["kind", "id", "qty", "minutes"])
                    && integer(&r["qty"], u64::from(kind != "material"), 10_000_000)
                    && integer(&r["minutes"], min, max)
            })
    })
}

fn job_valid(j: &Value) -> bool {
    let Some(eligible) = j["eligible"].as_array() else {
        return false;
    };
    let mut ids = HashSet::new();
    let Some(minutes) = j["minutes"].as_f64() else {
        return false;
    };
    with_optional(j, JOB_FIELDS, &["needs", "hints"])
        && j.get("needs").is_none_or(needs)
        && j.get("hints").is_none_or(needs)
        && j["label"].as_str().is_some_and(text)
        && (1..=64).contains(&eligible.len())
        && eligible.iter().all(|id| unique_id(id, &mut ids))
        && j["assigned"]
            .as_str()
            .is_some_and(|s| s.is_empty() || ids.contains(s))
        && minutes > 0.0
        && minutes <= 525_600.0
        && integer(&j["qty"], 1, 10_000_000)
        && j["setup"]
            .as_f64()
            .is_some_and(|v| (0.0..minutes).contains(&v))
        && ["cost", "revenue"]
            .iter()
            .all(|k| j[*k].is_null() || amount(&j[*k], 1e12))
        && (j["due"].is_null() || integer(&j["due"], 1, MAX_SAFE))
        && integer(&j["ready"], 0, MAX_SAFE)
        && amount(&j["penalty"], 1e9)
        && matches!(j["source"].as_str(), Some("manual" | "quote" | "dispatch"))
        && j["job"].as_str().is_some_and(|s| {
            s.is_empty()
                || s.len() == 64
                    && s.bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
        && j["rush"].is_boolean()
}

fn business(v: &Value) -> bool {
    if !fields(
        v,
        &["asOf", "suppliers", "tools", "service", "sales", "quality"],
    ) || !integer(&v["asOf"], 0, MAX_SAFE)
    {
        return false;
    }
    let specs: &[(&str, &[&str])] = &[
        (
            "suppliers",
            &[
                "kind",
                "id",
                "vendor",
                "lead",
                "pack",
                "minimum",
                "price",
                "express",
                "rushPrice",
            ],
        ),
        ("tools", &["id", "life", "used", "reserve", "since"]),
        ("service", &["id", "interval", "last", "duration", "until"]),
        (
            "sales",
            &[
                "id",
                "customer",
                "received",
                "externalCost",
                "externalHours",
            ],
        ),
        ("quality", &["id", "code", "tool", "operator", "defects"]),
    ];
    specs.iter().all(|(key, keys)| {
        let mut seen = HashSet::new();
        v[*key].as_array().is_some_and(|rows| {
            rows.len() <= 512
                && rows.iter().all(|r| {
                    fields(r, keys)
                        && seen.insert((r["kind"].as_str(), r["id"].as_str()))
                        && keys.iter().all(|k| {
                            let x = &r[*k];
                            match *k {
                                "id" => x.as_str().is_some_and(|s| text(s) && !s.is_empty()),
                                "kind" => {
                                    matches!(x.as_str(), Some("tool" | "fixture" | "material"))
                                }
                                "vendor" | "customer" | "code" | "tool" | "operator" => {
                                    x.as_str().is_some_and(text)
                                }
                                "until" | "since" => integer(x, 0, MAX_SAFE),
                                "pack" | "minimum" => integer(x, 1, 10_000_000),
                                "defects" | "reserve" => integer(x, 0, 10_000_000),
                                "life" | "interval" | "duration" => {
                                    amount(x, 1e9) && x.as_f64().unwrap_or(0.0) > 0.0
                                }
                                "lead" | "express" => amount(x, 3650.0),
                                "price" | "rushPrice" | "received" | "externalCost"
                                | "externalHours" => x.is_null() || amount(x, 1e12),
                                _ => amount(x, 1e12),
                            }
                        })
                })
        })
    })
}

fn shifts(s: &Value) -> bool {
    let mut end = s["end"].as_u64().unwrap_or(MAX_SAFE);
    s.get("shifts").is_none_or(|x| {
        x.as_array().is_some_and(|rows| {
            !rows.is_empty()
                && rows.len() <= 2
                && rows.iter().all(|r| {
                    let (Some(a), Some(b)) = (r["start"].as_u64(), r["end"].as_u64()) else {
                        return false;
                    };
                    if !fields(r, &["start", "end"]) || a < end || b <= a || b > 1440 {
                        return false;
                    }
                    end = b;
                    true
                })
        })
    })
}

pub(super) fn check(data: &Value) -> Result<(), Refusal> {
    let bad = || invalid("排程資料格式無效。");
    let s = &data["settings"];
    if !with_optional(
        data,
        &["revision", "settings", "machines", "jobs"],
        &["resources", "defaults", "business"],
    ) || !data.get("resources").is_none_or(inventory)
        || !data.get("business").is_none_or(business)
        || !data.get("defaults").is_none_or(needs)
        || !integer(&data["revision"], 0, MAX_SAFE)
        || !with_optional(
            s,
            &["start", "end", "week", "buffer", "penalty"],
            &["shifts"],
        )
        || !shifts(s)
        || !integer(&s["start"], 0, 1440)
        || !integer(&s["end"], 0, 1440)
        || s["start"].as_u64() >= s["end"].as_u64()
        || !integer(&s["week"], 5, 7)
        || !integer(&s["buffer"], 0, 43_200)
        || !amount(&s["penalty"], 1e9)
    {
        return Err(bad());
    }
    let machines = data["machines"]
        .as_array()
        .filter(|v| v.len() <= 64)
        .ok_or_else(bad)?;
    let mut machine_ids = HashSet::new();
    for m in machines {
        if !fields(m, &["id", "rate"])
            || !unique_id(&m["id"], &mut machine_ids)
            || !amount(&m["rate"], 1e9)
        {
            return Err(bad());
        }
    }
    let jobs = data["jobs"]
        .as_array()
        .filter(|v| v.len() <= 256)
        .ok_or_else(bad)?;
    let mut job_ids = HashSet::new();
    for j in jobs {
        if !unique_id(&j["id"], &mut job_ids) || !job_valid(j) {
            return Err(bad());
        }
    }
    if data.to_string().len() > 4 * 1024 * 1024 {
        return Err(invalid("排程資料超過 4 MB。"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::{read_from, save_to, MONITOR, SCHEDULE};
    use super::*;
    use rusqlite::Connection;
    use serde_json::json;

    fn schedule() -> Value {
        let mut v: Value = serde_json::from_str(EMPTY).unwrap();
        v["revision"] = json!(0);
        v["machines"] = json!([{"id":"A","rate":500.5}]);
        v["jobs"] = json!([{
            "id":"WO-1","label":"法蘭","eligible":["A","B"],"assigned":"B",
            "minutes":120.5,"setup":10,"qty":8,"cost":null,"revenue":8500,
            "due":null,"ready":0,"penalty":5,"source":"quote","job":"f".repeat(64),"rush":false
        }]);
        v
    }

    #[test]
    fn shop_rules_and_non_overlapping_shifts_preserve_legacy_data() {
        let mut data = schedule();
        data["settings"]["shifts"] = json!([{"start":1080,"end":1440}]);
        data["business"] = json!({"asOf":0,"suppliers":[{"kind":"material","id":"S1","vendor":"V","lead":7,"pack":12,"minimum":1,"price":20,"express":2,"rushPrice":26}],"tools":[],"service":[],"quality":[],"sales":[]});
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE library(id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);").unwrap();
        let next = save_to(&mut db, SCHEDULE, &data).ok().unwrap();
        assert_eq!(next["business"], data["business"]);
        assert_eq!(next["settings"], data["settings"]);
        for (pointer, value) in [
            ("/settings/shifts/0/start", json!(1000)),
            ("/business/suppliers/0/pack", json!(0)),
            ("/business/suppliers/0/kind", json!("other")),
        ] {
            let mut invalid = next.clone();
            *invalid.pointer_mut(pointer).unwrap() = value;
            assert!(check(&invalid).is_err());
        }
        data["business"]["url"] = json!("invalid");
        assert!(check(&data).is_err());
    }

    #[test]
    fn rejects_unknown_fields_and_inconsistent_assignments() {
        let mut v = schedule();
        assert!(check(&v).is_ok());
        for pointer in ["/jobs/0", "/settings", "/machines/0", ""] {
            let mut bad = v.clone();
            bad.pointer_mut(pointer).unwrap()["nc"] = json!("payload");
            assert!(check(&bad).is_err());
        }
        for field in JOB_FIELDS {
            let mut bad = v.clone();
            bad["jobs"][0].as_object_mut().unwrap().remove(*field);
            assert!(check(&bad).is_err(), "missing {field}");
        }
        for (key, value) in [
            ("assigned", json!("C")),
            ("eligible", json!(["B", "B"])),
            ("setup", json!(120.5)),
            ("qty", json!(1.5)),
            ("due", json!(0)),
            ("job", json!("F".repeat(64))),
            ("cost", json!(-1)),
            ("source", json!("demo")),
            ("rush", json!(0)),
        ] {
            let mut bad = v.clone();
            bad["jobs"][0][key] = value;
            assert!(check(&bad).is_err(), "invalid {key}");
        }
        let mut repeat = v["jobs"][0].clone();
        v["jobs"].as_array_mut().unwrap().push(repeat.clone());
        assert!(check(&v).is_err());
        repeat["id"] = json!("WO-2");
        repeat["assigned"] = json!("");
        v["jobs"][1] = repeat;
        assert!(check(&v).is_ok());
        v["settings"]["end"] = json!(480);
        assert!(check(&v).is_err());
    }

    fn resource_schedule() -> Value {
        let mut data = schedule();
        data["resources"] = json!([
            {"kind":"fixture","id":"A","capacity":0,"receipts":[{"at":1,"qty":10_000_000}]},
            {"kind":"tool","id":"A","capacity":10_000_000,"receipts":[]}
        ]);
        data["defaults"] = json!([
            {"kind":"fixture","id":"A","qty":1,"minutes":0},
            {"kind":"tool","id":"A","qty":1,"minutes":0},
            {"kind":"material","id":"6061","qty":0,"minutes":0},
            {"kind":"operator","id":"夜班","qty":1,"minutes":0},
            {"kind":"heat","id":"H","qty":1,"minutes":525_600},
            {"kind":"inspect","id":"Q","qty":1,"minutes":1}
        ]);
        data["jobs"][0]["needs"] = data["defaults"].clone();
        data["jobs"][0]["hints"] = json!([{"kind":"tool","id":"T5","qty":1,"minutes":0}]);
        data
    }

    #[test]
    fn resource_inputs_are_closed_and_validate_each_resource_kind() {
        let data = resource_schedule();
        assert!(check(&data).is_ok());
        for path in [
            "/resources/0",
            "/resources/0/receipts/0",
            "/defaults/1",
            "/jobs/0/needs/0",
            "/jobs/0/hints/0",
        ] {
            let mut bad = data.clone();
            bad.pointer_mut(path).unwrap()["nc"] = json!("unexpected");
            assert!(check(&bad).is_err());
        }
        for path in ["/resources", "/defaults", "/jobs/0/needs", "/jobs/0/hints"] {
            let mut bad = data.clone();
            let list = bad.pointer_mut(path).unwrap().as_array_mut().unwrap();
            list.push(list[0].clone());
            assert!(check(&bad).is_err());
        }
        for (path, value) in [
            ("/resources", Value::Null),
            ("/defaults", json!({})),
            ("/jobs/0/needs", Value::Null),
            ("/jobs/0/hints/0/qty", json!(0)),
            ("/jobs/0/hints", Value::Null),
            ("/resources/0/id", json!(" A")),
            ("/resources/0/id", json!("a\u{202e}b")),
            ("/resources/0/id", json!("料".repeat(129))),
            ("/resources/0/capacity", json!(-1)),
            ("/resources/1/capacity", json!(10_000_001)),
            ("/resources/0/receipts/0/at", json!(0)),
            ("/resources/0/receipts/0/at", json!(MAX_SAFE + 1)),
            ("/resources/0/receipts/0/qty", json!(0)),
            ("/resources/0/receipts/0/qty", json!(1.5)),
            ("/defaults/0/kind", json!("machine")),
            ("/defaults/0/minutes", json!(1)),
            ("/defaults/1/minutes", json!(1)),
            ("/defaults/2/minutes", json!(1)),
            ("/jobs/0/needs/3/qty", json!(0)),
            ("/jobs/0/needs/3/minutes", json!(525_601)),
            ("/jobs/0/needs/4/minutes", json!(0)),
            ("/jobs/0/needs/5/minutes", json!(0)),
        ] {
            let mut bad = data.clone();
            *bad.pointer_mut(path).unwrap() = value;
            assert!(check(&bad).is_err(), "invalid {path}");
        }
    }

    #[test]
    fn resource_list_limits_include_pending_receipts_and_per_job_overrides() {
        let data = resource_schedule();
        for (path, max) in [
            ("/resources", 256),
            ("/resources/0/receipts", 32),
            ("/defaults", 64),
            ("/jobs/0/needs", 64),
            ("/jobs/0/hints", 64),
        ] {
            let mut v = data.clone();
            let sample = v.pointer(path).unwrap()[0].clone();
            let row = |i| {
                let mut r = sample.clone();
                if r.get("id").is_some() {
                    r["id"] = json!(format!("A{i}"));
                }
                r
            };
            *v.pointer_mut(path).unwrap() = Value::Array((0..max).map(row).collect());
            assert!(check(&v).is_ok());
            v.pointer_mut(path)
                .unwrap()
                .as_array_mut()
                .unwrap()
                .push(row(max));
            assert!(check(&v).is_err());
        }
    }

    #[test]
    fn independent_revision_and_conflict_in_sqlite() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(r#"CREATE TABLE library(id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);
            INSERT INTO library VALUES(4,7,'{"plans":[],"stations":[]}');"#).unwrap();
        let initial = read_from(&db, SCHEDULE).ok().unwrap();
        assert!(check(&initial).is_ok());
        assert_eq!(initial["revision"], 0);
        let data = schedule();
        let saved = save_to(&mut db, SCHEDULE, &data).ok().unwrap();
        assert_eq!(saved["revision"], 1);
        assert!(matches!(
            save_to(&mut db, SCHEDULE, &data),
            Err(Refusal::Conflict(_))
        ));
        assert_eq!(read_from(&db, SCHEDULE).ok().unwrap(), saved);
        assert!(saved.get("resources").is_none());
        assert!(saved.get("defaults").is_none());
        assert!(saved["jobs"][0].get("needs").is_none());
        assert!(saved["jobs"][0].get("hints").is_none());
        let mut next = resource_schedule();
        next["revision"] = json!(1);
        let updated = save_to(&mut db, SCHEDULE, &next).ok().unwrap();
        next["revision"] = json!(2);
        assert_eq!(updated, next);
        assert!(matches!(
            save_to(&mut db, SCHEDULE, &saved),
            Err(Refusal::Conflict(_))
        ));
        assert_eq!(read_from(&db, SCHEDULE).ok().unwrap(), next);
        next["jobs"][0]["needs"] = json!([]);
        let cleared = save_to(&mut db, SCHEDULE, &next).ok().unwrap();
        next["revision"] = json!(3);
        assert_eq!(cleared, next);
        assert_eq!(read_from(&db, SCHEDULE).ok().unwrap(), next);
        assert_eq!(read_from(&db, MONITOR).ok().unwrap()["revision"], 7);
    }
}
