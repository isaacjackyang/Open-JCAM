"""Start the Rust workbench without opening the system browser."""
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
NATIVE = ROOT / "rust" / "target" / "release" / ("open-jcam.exe" if os.name == "nt" else "open-jcam")


def host_command():
    if not NATIVE.is_file():
        raise FileNotFoundError("Run cargo build --release --locked --manifest-path rust/Cargo.toml")
    return [str(NATIVE), "workbench", "--no-browser"]
