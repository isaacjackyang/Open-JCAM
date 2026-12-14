//! The local revision library across processes (G8): concurrent `post-traced` calls share one
//! numbering and keep equal projects as one revision, and concurrent `record-run` calls charge
//! tool life once per run identifier.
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
