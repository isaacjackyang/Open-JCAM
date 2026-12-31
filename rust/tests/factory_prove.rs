//! G6 data comparison, never an authorization test or a real machine run.
use axiscam::stl::sha256_hex;
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

fn packet() -> Value {
    let tool = json!({"id":"T1","slot":4,"length_mm":64.25,"diameter_mm":6,"offset_mm":-0.02});
    let mut expected = json!({"machine":"V-1","controller":"C","firmware":"r4","fixture":"V125/r2","post":"xyz/r3",
        "fixture_origin_mm":[10,20,30],"tools":[tool],"programs":[]});
    let mut actual = expected.clone();
    actual["captured_at"] = json!(now() - 1000);
    for (i, id) in ["A", "B"].into_iter().enumerate() {
        // Text tokens only. This fixture contains no executable NC.
        let nc = format!("({id})\n");
        let mut p = json!({"id":id,"nc":nc,"wcs":54+i,"origin_mm":[i,0,10]});
        actual["programs"].as_array_mut().unwrap().push(p.clone());
        p["nc_sha256"] = json!(sha256_hex(nc.as_bytes()));
        p["verified"] = json!(true);
        p["scope"] = json!({"not_checked":[]});
        p["guard"] = json!({"status":"clear","side":id,"segments":1,"warning_mm":1,"shank_assumed":false,
          "bodies":[{"id":"vise"}],"first":null,"closest":{"clearance_mm":5}});
        p["machine_near"] = json!(false);
        p["depends_on"] = json!(format!("{:064x}", i));
        p["revision"] = json!(format!("{:064x}", i + 1));
        p["stock"] =
            json!({"before_sha256":format!("{:064x}",i+10),"after_sha256":format!("{:064x}",i+11)});
        p["ops"] = json!([{"tool":"T1","slot":4,"diameter":6}]);
        expected["programs"].as_array_mut().unwrap().push(p);
    }
    json!({"version":1,"plan_sha256":"a".repeat(64),"lot":"B-001","qty":3,"expected":expected,"actual":actual,"history":[]})
}

fn review(p: &Value) -> Value {
    let out = axiscam::run("factory-prove", p).unwrap();
    assert_eq!(out["allowed"], false);
    assert_eq!(out["virtual_only"], true);
    assert!(out.get("nc").is_none());
    out
}

fn issue(p: &Value, code: &str) {
    let r = review(p);
    assert_eq!(r["status"], "blocked", "{r}");
    assert!(r["next"].is_null());
    assert!(
        r["issues"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["code"] == code),
        "expected {code} in {r}"
    );
}

fn event(p: &mut Value, kind: &str, passed: bool) {
    let proof = review(p);
    let entry = json!({"kind":kind,"passed":passed,"at":now(),"by":"reviewer","ref":format!("report-{kind}"),
        "binding":proof["binding"],"previous":proof["head"]});
    p["history"].as_array_mut().unwrap().push(entry);
}

#[test]
fn missing_or_substituted_machine_tool_offset_fixture_and_setup_are_visible_together() {
    let mut p = packet();
    p["actual"]["machine"] = json!("V-2");
    p["expected"]["fixture"] = Value::Null;
    p["actual"]["tools"][0]["length_mm"] = Value::Null;
    p["actual"]["tools"][0]["offset_mm"] = json!(0);
    p["actual"]["programs"][1]["wcs"] = json!(54);
    p["actual"]["programs"][0]["origin_mm"] = json!([0, 0, 11]);
    p["actual"]["fixture_origin_mm"] = json!([0, 20, 30]);
    let r = review(&p);
    assert_eq!(r["matched"], false);
    assert_eq!(r["issues"].as_array().unwrap().len(), 7, "{r}");
    for (path, value) in [
        ("/actual/controller", json!("other")),
        ("/actual/firmware", json!("r5")),
        ("/actual/post", json!("xyz/r7")),
        ("/actual/fixture", json!("V125/r3")),
        ("/actual/tools/0/slot", json!(5)),
        ("/actual/tools/0/diameter_mm", json!(6.0001)),
        ("/actual/tools/0/length_mm", json!(64.250001)),
    ] {
        let mut p = packet();
        *p.pointer_mut(path).unwrap() = value;
        issue(&p, "mismatch");
    }
    issue(&json!({"version":1}), "missing");
}

#[test]
fn actual_nc_matches_exact_bytes_in_order_and_cannot_bypass_expected_checks() {
    for (path, value, code) in [
        ("/actual/programs/0/nc", json!("(A)\r\n"), "nc"),
        ("/actual/programs/1/nc", Value::Null, "nc"),
        (
            "/expected/programs/0/nc_sha256",
            json!("0".repeat(64)),
            "readback",
        ),
        ("/expected/programs/0/verified", json!(false), "readback"),
        (
            "/expected/programs/0/guard/status",
            json!("collision"),
            "coverage",
        ),
        (
            "/expected/programs/0/guard/closest/clearance_mm",
            json!(1),
            "coverage",
        ),
        ("/expected/programs/1/machine_near", json!(true), "coverage"),
        (
            "/expected/programs/1/guard/shank_assumed",
            json!(true),
            "coverage",
        ),
        (
            "/expected/programs/1/scope/not_checked",
            json!(["travel"]),
            "coverage",
        ),
        (
            "/expected/programs/1/ops/0/slot",
            json!(3),
            "operation_tools",
        ),
        (
            "/expected/programs/1/stock/before_sha256",
            json!("a".repeat(64)),
            "chain",
        ),
        (
            "/expected/programs/1/depends_on",
            json!("a".repeat(64)),
            "chain",
        ),
    ] {
        let mut p = packet();
        *p.pointer_mut(path).unwrap() = value;
        issue(&p, code);
    }
    let mut p = packet();
    p["actual"]["programs"].as_array_mut().unwrap().reverse();
    issue(&p, "nc");
    issue(&p, "mismatch");
    p["actual"]["programs"].as_array_mut().unwrap().pop();
    issue(&p, "program_count");
}

#[test]
fn magazine_order_and_unrelated_tools_do_not_replace_or_conceal_duplicates() {
    let mut p = packet();
    let baseline = review(&p);
    let other = json!({"id":"T2","slot":7,"length_mm":2,"diameter_mm":1,"offset_mm":0});
    p["actual"]["tools"]
        .as_array_mut()
        .unwrap()
        .insert(0, other);
    let r = review(&p);
    assert_eq!(r["binding"], baseline["binding"]);
    assert_eq!(r["matched"], true);
    p["actual"]["tools"][0]["slot"] = json!(4);
    issue(&p, "slot");
    p["actual"]["tools"][0]["id"] = json!("T1");
    issue(&p, "tool_id");
    p["actual"]["tools"] = json!([{"id":"T2","slot":4}]);
    issue(&p, "tool_missing");
}

#[test]
fn evidence_lives_across_fresh_identical_reads_but_does_not_authorize_release() {
    let mut p = packet();
    for (i, stage) in ["baseline", "trial", "first", "approval"]
        .iter()
        .enumerate()
    {
        let r = review(&p);
        assert_eq!(r["status"], *stage, "{r}");
        assert_eq!(r["next"], *stage);
        assert_eq!(r["accepted"], i);
        event(&mut p, stage, true);
    }
    let complete = review(&p);
    assert_eq!(complete["status"], "review");
    assert!(complete["next"].is_null());
    p["actual"]["captured_at"] = json!(now() - 300001);
    issue(&p, "freshness");
    p["actual"]["captured_at"] = json!(now() + 60000);
    issue(&p, "freshness");
    p["actual"]["captured_at"] = json!(now());
    assert_eq!(review(&p)["head"], complete["head"]);
    assert_eq!(review(&p)["status"], "review");
    let mut extra = p.clone();
    event(&mut extra, "review", true);
    issue(&extra, "history");
    event(&mut p, "revoke", false);
    let withdrawn = review(&p);
    assert_eq!(withdrawn["status"], "revoked");
    assert!(withdrawn["next"].is_null());
}

#[test]
fn history_is_bound_to_batch_plan_and_exact_evidence_without_override_or_reordering() {
    let mut approved = packet();
    event(&mut approved, "baseline", true);
    event(&mut approved, "trial", true);
    for (path, value, code) in [
        ("/qty", json!(4), "stale"),
        ("/lot", json!("B-002"), "stale"),
        ("/plan_sha256", json!("c".repeat(64)), "stale"),
        ("/history/0/ref", json!("changed"), "stale"),
        ("/history/0/at", json!(now() + 60000), "history"),
        ("/history/1/by", json!(""), "history"),
        ("/history/1/ref", json!("report-baseline"), "history"),
        ("/history/1/kind", json!("approval"), "history"),
        ("/history/1/previous", json!("0".repeat(64)), "stale"),
        ("/lot", json!(""), "lot"),
        ("/qty", json!(0), "qty"),
    ] {
        let mut q = approved.clone();
        *q.pointer_mut(path).unwrap() = value;
        issue(&q, code);
    }
    let mut q = approved.clone();
    for side in ["expected", "actual"] {
        q[side]["tools"][0]["offset_mm"] = json!(1);
    }
    issue(&q, "stale");
    q = approved.clone();
    q["allowed"] = json!(true);
    issue(&q, "schema");
    q = approved.clone();
    q["history"][0]["override"] = json!(true);
    issue(&q, "history");
    event(&mut approved, "first", false);
    assert_eq!(review(&approved)["status"], "failed");
    assert!(review(&approved)["next"].is_null());
}

fn live() -> Value {
    let mut proof = packet();
    for i in 0..2 {
        proof["expected"]["programs"][i]["name"] = json!(format!("part{i}"));
        proof["expected"]["programs"][i]["ops"][0]["id"] = json!("OP1");
    }
    let a = &proof["expected"]["programs"][0];
    let t = proof["actual"]["captured_at"].as_u64().unwrap();
    let side = |id: &str| {
        json!({"id":id,"stock_mm":[100,60,12],"supports_mm":[[90,5,20],[90,5,20]],
        "mark_mm":[15,20,1],"tolerance_mm":0.02,"max_angle_deg":0.05,"max_gap_mm":0.03})
    };
    json!({"version":2,"proof":proof,"side":"A","phase":"prepare",
      "previous":{"session":"S","sequence":6,"resets":0,"at":t-10},
      "policy":{"machine":"V-1","controller":"C","firmware":"r4","fixture":"V125/r2","post":"xyz/r3",
        "plan":proof["plan_sha256"],"revision":"R1","expires_at":t+120000,"tools":[{"id":"T1","h":4,"d":0,"max_load_pct":50,"max_delta_mm":0.05}],
        "sides":[side("A"),side("B")]},
      "observation":{"session":"S","sequence":7,"resets":0,"mode":"ready","alarm":false,"interrupted":false,
        "side":"A","program":"part0","nc_sha256":a["nc_sha256"],"op":"OP1","tool":"T1","slot":4,"h":4,"d":0,
        "wcs":54,"origin_mm":[0,0,10],"transform_active":false,"measured_length_mm":64.25,"broken":false,
        "peak_load_pct":20,"stock_sha256":a["stock"]["before_sha256"],"last_completed":"",
        "probe":{"captured_at":t,"calibrated_until":t+120000,"side":"A","fixture":"V125/r2",
          "stock_mm":[100,60,12],"supports_mm":[[90,5,20],[90,5,20]],"mark_mm":[15,20,1],
          "gap_mm":0,"angle_deg":0.01,"seated":true}}})
}
fn watch(v: &Value) -> Value {
    let out = axiscam::run("factory-watch", v).unwrap();
    assert_eq!(out["allowed"], false);
    assert_eq!(out["virtual_only"], true);
    out
}
#[test]
fn active_file_spindle_probe_and_interruption_are_independent_of_loaded_nc() {
    let v = live();
    let out = watch(&v);
    assert_eq!(out["status"], "review", "{out}");
    for (path, value, code) in [
        ("/observation/program", json!("part1"), "program"),
        ("/observation/nc_sha256", json!("b".repeat(64)), "program"),
        ("/observation/h", json!(3), "compensation"),
        ("/observation/d", json!(8), "compensation"),
        ("/observation/tool", json!("T2"), "spindle"),
        ("/observation/transform_active", json!(true), "wcs"),
        ("/observation/sequence", json!(6), "continuity"),
        ("/observation/resets", json!(1), "continuity"),
        ("/observation/session", json!("next"), "continuity"),
        ("/observation/interrupted", json!(true), "interruption"),
        (
            "/observation/stock_sha256",
            json!("f".repeat(64)),
            "checkpoint",
        ),
        ("/observation/measured_length_mm", json!(64.1), "breakage"),
        ("/observation/broken", json!(true), "breakage"),
        ("/observation/peak_load_pct", json!(51), "load"),
        ("/observation/probe/mark_mm/0", json!(20), "orientation"),
        ("/observation/probe/gap_mm", json!(0.04), "seat"),
        ("/observation/probe/supports_mm/1/2", json!(14), "supports"),
        ("/observation/probe/stock_mm/1", json!(59), "stock"),
        (
            "/observation/probe/captured_at",
            json!(now() - 40000),
            "probe",
        ),
        ("/policy/plan", json!("8".repeat(64)), "recipe"),
        ("/policy/expires_at", json!(1), "freshness"),
        ("/proof/actual/tools/0/offset_mm", json!(1), "base"),
    ] {
        let mut q = v.clone();
        *q.pointer_mut(path).unwrap() = value;
        let out = watch(&q);
        assert_eq!(out["status"], "blocked", "{path}");
        assert!(
            out["issues"]
                .as_array()
                .unwrap()
                .iter()
                .any(|i| i["code"] == code),
            "{path} {out}"
        );
    }
}
#[test]
fn live_motion_is_diagnostic_only_and_inspection_needs_the_final_stock() {
    let mut q = live();
    q["observation"]["mode"] = json!("running");
    q["observation"]["stock_sha256"] = json!("");
    assert_eq!(watch(&q)["status"], "blocked");
    q["phase"] = json!("observe");
    assert_eq!(watch(&q)["status"], "observing");
    q["phase"] = json!("inspect");
    q["observation"]["mode"] = json!("complete");
    q["observation"]["last_completed"] = json!("OP1");
    assert_eq!(watch(&q)["status"], "blocked");
    q["observation"]["stock_sha256"] =
        q["proof"]["expected"]["programs"][0]["stock"]["after_sha256"].clone();
    assert_eq!(watch(&q)["status"], "review");
    q["observation"]["allow"] = json!(true);
    assert!(axiscam::run("factory-watch", &q).is_err());
}
