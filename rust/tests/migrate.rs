//! Project format migration against the native executable (G3): documents saved in an earlier
//! format migrate without touching the original and recompute to byte-identical output, current
//! documents pass through unchanged, and a newer format is refused.
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Command;

fn engine(args: &[&std::ffi::OsStr]) -> Result<Vec<u8>, String> {
    let out = Command::new(env!("CARGO_BIN_EXE_open-jcam")).args(args).output().unwrap();
    if out.status.success() {
        Ok(out.stdout)
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_owned())
    }
}

fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("..")
}

struct Scratch(PathBuf);
impl Scratch {
    fn new(name: &str) -> Scratch {
        let dir = std::env::temp_dir().join(format!("open-jcam-migrate-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        Scratch(dir)
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn read(path: &Path) -> Value {
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

#[test]
fn legacy_documents_recompute_identically_after_migration() {
    let occt = engine(&["occt-version".as_ref()]).is_ok();
    let mut files: Vec<_> = std::fs::read_dir(root().join("acceptance/migrations"))
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().is_some_and(|e| e == "json"))
        .collect();
    files.sort();
    assert!(!files.is_empty(), "acceptance/migrations holds the old-format documents");
    for file in files {
        let name = file.file_stem().unwrap().to_string_lossy().into_owned();
        let fixture = read(&file);
        let tmp = Scratch::new(&name);
        let original = tmp.0.join("original.json");
        let migrated = tmp.0.join("migrated.json");
        std::fs::write(&original, serde_json::to_vec(&fixture["document"]).unwrap()).unwrap();
        let before = std::fs::read(&original).unwrap();
        let report: Value = serde_json::from_slice(
            &engine(&["migrate".as_ref(), original.as_os_str(), "--out".as_ref(), migrated.as_os_str()]).unwrap(),
        )
        .unwrap();
        assert_eq!(report["migrated"], true, "{name}: an old-format document has something to migrate");
        assert_eq!(std::fs::read(&original).unwrap(), before, "{name}: the original file is kept as it was");
        assert_eq!(read(&migrated), report["document"], "{name}: --out writes the migrated document");
        let again: Value = serde_json::from_slice(&engine(&["migrate".as_ref(), migrated.as_os_str()]).unwrap()).unwrap();
        assert_eq!(again["migrated"], false, "{name}: migration is idempotent");
        for command in fixture["commands"].as_array().unwrap() {
            let command = command.as_str().unwrap();
            if command == "exact-stock" && !occt {
                eprintln!("{name}: {command} skipped, engine built without Open CASCADE");
                continue;
            }
            let old = engine(&[command.as_ref(), original.as_os_str()]);
            let new = engine(&[command.as_ref(), migrated.as_os_str()]);
            assert!(old.is_ok(), "{name}: {command} on the original: {:?}", old.err());
            assert!(old == new, "{name}: {command} differs after migration");
        }
    }
}

#[test]
fn current_examples_pass_through_unchanged() {
    let mut checked = 0;
    for entry in std::fs::read_dir(root().join("examples")).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_none_or(|e| e != "json") {
            continue;
        }
        let doc = read(&path);
        let Ok(out) = engine(&["migrate".as_ref(), path.as_os_str()]) else { continue };
        let report: Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(report["migrated"], false, "{}", path.display());
        assert_eq!(report["document"], doc, "{}", path.display());
        checked += 1;
    }
    assert!(checked >= 10, "the part, project and job examples are current documents ({checked})");
}

#[test]
fn keeps_the_original_and_refuses_newer_formats() {
    let tmp = Scratch::new("refuse");
    let file = tmp.0.join("part.json");
    std::fs::write(&file, r#"{"kind":"part","version":1,"tools":[{"thread_mill_sections":[]}]}"#).unwrap();
    let err = engine(&["migrate".as_ref(), file.as_os_str(), "--out".as_ref(), file.as_os_str()]).unwrap_err();
    assert!(err.contains("keeps the original"), "{err}");
    std::fs::write(&file, r#"{"kind":"part","version":99}"#).unwrap();
    let err = engine(&["migrate".as_ref(), file.as_os_str()]).unwrap_err();
    assert!(err.contains("newer Open-JCAM"), "{err}");
}
