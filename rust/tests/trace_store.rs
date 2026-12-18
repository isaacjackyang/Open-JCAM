//! The local revision library across processes (G8): concurrent `post-traced` calls share one
//! numbering and keep equal projects as one revision, and concurrent `record-run` calls charge
//! tool life once per run identifier.
mod common;

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};

fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("..")
}

struct Scratch(PathBuf);
impl Scratch {
    fn new(name: &str) -> Scratch {
        let dir = std::env::temp_dir().join(format!("open-jcam-trace-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Scratch(dir)
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn spawn(data: &Path, args: &[&str]) -> Child {
    Command::new(env!("CARGO_BIN_EXE_open-jcam"))
        .args(args)
        .env("OPEN_JCAM_DATA_DIR", data)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap()
}

fn finish(child: Child) -> Value {
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    serde_json::from_slice(&out.stdout).unwrap()
}

fn project(feed: f64) -> Value {
    let text = std::fs::read_to_string(root().join("acceptance/inputs/project/magazine.part.json")).unwrap();
    let mut p: Value = serde_json::from_str(&text).unwrap();
    p["operations"][0]["job"]["feed_mm_min"] = json!(feed);
    p
}

#[test]
fn standalone_changes_invalidate_nc_even_without_operation_ids() {
    let data = common::Temp::new();
    let cli = |args: &[&str]| common::cli_in(args, None, Some(data.path()), &[]);
    let mut mcp = common::Mcp::start(data.path());
    let path = data.path().join("slot.ngc");
    let path = path.to_str().unwrap();
    let mut p = common::fixture("slot.project.json");
    let posted = cli(&["post-traced", "examples/slot.project.json", "--nc", path]).unwrap();
    let nc = &posted["nc"];
    let fresh = cli(&["trace-nc", path, "--project", "examples/slot.project.json"]).unwrap();
    assert_eq!(fresh["matches"][0]["current"]["stale"], false);
    let mut renamed = p.clone();
    renamed["name"] = json!("Renamed slot");
    let trace = mcp.ok("trace_nc", json!({"nc": nc, "project": renamed}));
    assert_eq!(trace["matches"][0]["current"]["stale"], false);
    p["paths"][0]["depth_mm"] = json!(1);
    let input = data.path().join("changed.json");
    std::fs::write(&input, p.to_string()).unwrap();
    let changed = cli(&["post-traced", input.to_str().unwrap()]).unwrap();
    assert_ne!(changed["nc"], *nc);
    let trace = cli(&["trace-nc", path, "--project", input.to_str().unwrap()]).unwrap();
    let current = &trace["matches"][0]["current"];
    assert_eq!(current["changed"], json!(["paths"]));
    assert_eq!(current["stale_operations"], json!([]));
    assert_eq!(current["stale"], true);
    assert_eq!(mcp.ok("trace_nc", json!({"nc": nc, "project": p})), trace);
    let fresh = mcp.ok("trace_nc", json!({"nc": changed["nc"], "project": p}));
    assert_eq!(fresh["matches"][0]["current"]["stale"], false);
}

#[test]
fn identical_nc_requires_a_matching_revision_before_verification_or_charge() {
    let data = common::Temp::new();
    let cli = |args: &[&str]| common::cli_in(args, None, Some(data.path()), &[]);
    let mut mcp = common::Mcp::start(data.path());
    let mut p = common::fixture("arc.part.json");
    p["tools"][0]["remaining_min"] = json!(90);
    let a = mcp.ok("postprocess_traced", json!({"project": p}));
    let nc = &a["nc"];
    let path = data.path().join("arc.ngc");
    std::fs::write(&path, nc.as_str().unwrap()).unwrap();
    let path = path.to_str().unwrap();
    assert_eq!(cli(&["verify-traced", path]).unwrap()["trace"]["revision"], 1);
    // A different physical tool in the same pocket produces identical NC text.
    p["tools"][0]["id"] = json!("T1b");
    p["operations"][0]["tool"] = json!("T1b");
    let b = mcp.ok("postprocess_traced", json!({"project": p, "store_nc": true}));
    let digest = &b["nc_asset"]["sha256"];
    assert_eq!(*digest, a["trace"]["nc_sha256"]);
    assert_ne!(b["trace"]["project_sha256"], a["trace"]["project_sha256"]);
    // An existing revision that produced different NC must never be selectable.
    p["operations"][0]["job"]["feed_mm_min"] = json!(200);
    let c = mcp.ok("postprocess_traced", json!({"project": p}));
    assert_eq!(c["trace"]["revision"], 3);
    assert_ne!(c["trace"]["nc_sha256"], *digest);
    assert!(cli(&["verify-traced", path, "--revision", "3"]).unwrap_err().contains("did not produce"));
    let trace = cli(&["trace-nc", path]).unwrap();
    assert_eq!(trace["matches"][0]["revision"], 2);
    assert_eq!(trace["matches"][1]["revision"], 1);
    let original = cli(&["tool-library"]).unwrap();
    for error in [
        cli(&["verify-traced", path]).unwrap_err(),
        cli(&["record-run", path, "--run", "A"]).unwrap_err(),
        mcp.call("verify_traced", json!({"nc_asset_sha256": digest})).unwrap_err(),
        mcp.call("record_run", json!({"nc": nc, "run": "B"})).unwrap_err(),
    ] {
        assert!(error.contains("ambiguous") && error.contains("[2, 1]") && error.contains("--revision"), "{error}");
    }
    for rev in ["0", "-1", "1.5", "3"] {
        assert!(cli(&["record-run", path, "--run", "A", "--revision", rev]).is_err());
    }
    assert!(cli(&["verify-traced", path, "--revision", "1", "--revision", "2"]).is_err());
    assert!(cli(&["record-run", path, "--revision", "1", "--run", "A", "--operations"]).is_err());
    for rev in [json!(0), json!(-1), json!(1.5), json!("2"), json!(3)] {
        assert!(mcp.call("record_run", json!({"nc": nc, "run": "B", "revision": rev})).is_err());
    }
    assert_eq!(cli(&["tool-library"]).unwrap(), original);

    let checked_a = cli(&["verify-traced", path, "--revision", "1"]).unwrap();
    let checked_b = mcp.ok("verify_traced", json!({"nc_asset_sha256": digest, "revision": 2}));
    assert_eq!(checked_a["trace"]["tool_calls"][0]["tool"], "T1");
    assert_eq!(checked_b["trace"]["tool_calls"][0]["tool"], "T1b");
    assert_eq!(checked_a["trace"]["project_sha256"], a["trace"]["project_sha256"]);
    assert_eq!(checked_b["trace"]["project_sha256"], b["trace"]["project_sha256"]);
    let first = cli(&["record-run", path, "--revision", "1", "--run", "A"]).unwrap();
    assert_eq!(first["revision"], 1);
    assert_eq!(first["repeated"], false);
    assert_eq!(first["charged"][0]["tool"], "T1");
    let after = cli(&["tool-library"]).unwrap();
    assert_eq!(after["tools"].as_array().unwrap().len(), 1);
    assert_eq!(after["tools"][0]["id"], "T1");
    let expected = 90.0 - common::num(&a["trace"]["usage"][0]["cut_minutes"]);
    common::assert_near(common::num(&after["tools"][0]["remaining_min"]), expected, 1e-9);
    // Retrying an existing run cannot move the charge to a different revision.
    let retry = mcp.ok("record_run", json!({"nc": nc, "run": "A"}));
    assert_eq!(retry["repeated"], true);
    assert_eq!(retry["revision"], 1);
    assert_eq!(retry["charged"], first["charged"]);
    assert!(mcp.call("record_run", json!({"nc": nc, "run": "A", "revision": 2})).is_err());
    assert!(mcp.call("record_run", json!({"nc": c["nc"], "run": "A", "revision": 3})).is_err());
    assert_eq!(cli(&["tool-library"]).unwrap(), after);
    let second = mcp.ok("record_run", json!({"nc_asset_sha256": digest, "run": "B", "revision": 2}));
    assert_eq!(second["revision"], 2);
    assert_eq!(second["repeated"], false);
    assert_eq!(second["charged"][0]["tool"], "T1b");
    let both = cli(&["tool-library"]).unwrap();
    assert_eq!(both["tools"].as_array().unwrap().len(), 2);
    for tool in both["tools"].as_array().unwrap() {
        common::assert_near(common::num(&tool["remaining_min"]), expected, 1e-9);
    }
}

#[test]
fn concurrent_posts_share_one_numbering() {
    let tmp = Scratch::new("posts");
    let data = tmp.0.join("data");
    let feeds = [200.0, 220.0, 240.0, 260.0];
    let mut files = Vec::new();
    for (i, feed) in feeds.iter().enumerate() {
        let path = tmp.0.join(format!("p{i}.json"));
        std::fs::write(&path, project(*feed).to_string()).unwrap();
        files.push(path.display().to_string());
    }
    // Two processes per project, all started before any finishes.
    let children: Vec<(usize, Child)> =
        (0..8).map(|k| (k % 4, spawn(&data, &["post-traced", &files[k % 4]]))).collect();
    let mut revision = [0i64; 4];
    for (i, child) in children {
        let r = finish(child)["trace"]["revision"].as_i64().unwrap();
        assert!(revision[i] == 0 || revision[i] == r, "one project, two revisions");
        revision[i] = r;
    }
    let mut numbers = revision.to_vec();
    numbers.sort();
    assert_eq!(numbers, vec![1, 2, 3, 4]);
}

#[test]
fn concurrent_runs_charge_each_run_once() {
    let tmp = Scratch::new("runs");
    let data = tmp.0.join("data");
    let path = tmp.0.join("p.json");
    std::fs::write(&path, project(240.0).to_string()).unwrap();
    let nc = tmp.0.join("p.ngc");
    let posted = finish(spawn(&data, &["post-traced", path.to_str().unwrap(), "--nc", nc.to_str().unwrap()]));
    let usage = posted["trace"]["usage"].as_array().unwrap().clone();
    let runs = ["a", "a", "a", "b", "c", "d"];
    let children: Vec<Child> =
        runs.iter().map(|run| spawn(&data, &["record-run", nc.to_str().unwrap(), "--run", run])).collect();
    let fresh = children.into_iter().map(finish).filter(|r| r["repeated"] == false).count();
    assert_eq!(fresh, 4, "each run identifier charges once");
    let library = finish(spawn(&data, &["tool-library"]));
    for u in usage {
        let tool = u["tool"].as_str().unwrap();
        let start = project(240.0)["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == tool)
            .unwrap()["remaining_min"]
            .as_f64()
            .unwrap();
        let left = library["tools"].as_array().unwrap().iter().find(|t| t["id"] == tool).unwrap()["remaining_min"]
            .as_f64()
            .unwrap();
        let expected = start - 4.0 * u["cut_minutes"].as_f64().unwrap();
        assert!((left - expected).abs() < 1e-9, "{tool}: {left} != {expected}");
    }
}
