//! The MCP contract (SDD §12 G4): the native server's handshake and tool list, with each tool's
//! name, description and input schema, must stay as recorded in
//! `acceptance/golden/contract/mcp-tools.json` when the Python server is retired. A deliberate
//! change re-records the file with `ACCEPTANCE_RECORD=1` and is reviewed like code.
use serde_json::{json, Value};
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

#[test]
fn tool_list_matches_the_recorded_contract() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_open-jcam"))
        .arg("mcp")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let requests = [
        json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"contract","version":"1"}}}),
        json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
        json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}),
    ];
    let mut stdin = child.stdin.take().unwrap();
    for r in &requests {
        writeln!(stdin, "{r}").unwrap();
    }
    drop(stdin);
    let out = child.wait_with_output().unwrap();
    let replies: Vec<Value> = String::from_utf8(out.stdout)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let init = &replies.iter().find(|r| r["id"] == 1).unwrap()["result"];
    let list = &replies.iter().find(|r| r["id"] == 2).unwrap()["result"];
    let mut server = init["serverInfo"].clone();
    // The version follows the release; the contract is the rest.
    server["version"] = json!(env!("CARGO_PKG_VERSION"));
    let actual = json!({"serverInfo": server, "capabilities": init["capabilities"], "tools": list["tools"]});
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("../acceptance/golden/contract/mcp-tools.json");
    if std::env::var("ACCEPTANCE_RECORD").as_deref() == Ok("1") {
        // One-space indentation, as the file has always been kept, so re-recording shows only
        // what changed.
        use serde::Serialize;
        let mut text = Vec::new();
        let format = serde_json::ser::PrettyFormatter::with_indent(b" ");
        actual.serialize(&mut serde_json::Serializer::with_formatter(&mut text, format)).unwrap();
        text.push(b'\n');
        std::fs::write(&file, text).unwrap();
        return;
    }
    let mut golden: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
    golden["serverInfo"]["version"] = json!(env!("CARGO_PKG_VERSION"));
    let names = |v: &Value| v["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
    assert_eq!(names(&actual), names(&golden), "MCP tool names and order");
    for (a, g) in actual["tools"].as_array().unwrap().iter().zip(golden["tools"].as_array().unwrap()) {
        assert_eq!(a, g, "MCP tool {} changed", g["name"]);
    }
    assert_eq!(actual, golden);
}

#[test]
fn called_as_open_jcam_mcp_it_is_the_mcp_server() {
    // Agents that register a command without arguments (Hermes) run a copy or link by this name.
    let dir = std::env::temp_dir().join(format!("open-jcam-mcp-name-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let server = dir.join(if cfg!(windows) { "open-jcam-mcp.exe" } else { "open-jcam-mcp" });
    let _ = std::fs::remove_file(&server);
    // A symbolic link, as scripts/install-hermes-mcp.sh makes; a fresh copy could be executed
    // while a test running in parallel has forked with its write handle open (ETXTBSY).
    #[cfg(unix)]
    std::os::unix::fs::symlink(env!("CARGO_BIN_EXE_open-jcam"), &server).unwrap();
    #[cfg(not(unix))]
    std::fs::copy(env!("CARGO_BIN_EXE_open-jcam"), &server).unwrap();
    let mut child = Command::new(&server).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
    let mut stdin = child.stdin.take().unwrap();
    writeln!(stdin, r#"{{"jsonrpc":"2.0","id":1,"method":"initialize","params":{{"protocolVersion":"2025-06-18","capabilities":{{}}}}}}"#).unwrap();
    drop(stdin);
    let out = child.wait_with_output().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    let reply: Value = serde_json::from_str(String::from_utf8(out.stdout).unwrap().lines().next().unwrap()).unwrap();
    assert_eq!(reply["result"]["serverInfo"]["name"], "Open-JCAM");
}
