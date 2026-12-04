"""The native Rust engine, for work beyond the Python core's budgets such as large STL meshes.

The Python core keeps the small-file STL importer that matches the Rust one exactly. Files
above 20 MB or 20000 facets go to the native mesh engine, which streams the file, caches the
full mesh under the data directory and returns a topology document with a decimated preview.
"""

import json
import os
import subprocess
import sys
from pathlib import Path

from .stl_import import MAX_BYTES, import_bytes

ROOT = Path(__file__).resolve().parents[1]
NAME = "open-jcam.exe" if sys.platform == "win32" else "open-jcam"


def binary():
    for candidate in (os.environ.get("OPEN_JCAM_NATIVE"), ROOT / "rust/target/release" / NAME):
        if candidate and Path(candidate).is_file():
            return Path(candidate)
    raise ValueError(
        "Large STL files need the native Open-JCAM engine. Build it with "
        "`cargo build --release --manifest-path rust/Cargo.toml` or set OPEN_JCAM_NATIVE to its executable."
    )


def run(args, timeout=4 * 3600):
    result = subprocess.run([str(binary()), *map(str, args)], capture_output=True, timeout=timeout)
    if result.returncode:
        lines = result.stderr.decode("utf-8", errors="replace").strip().splitlines()
        raise ValueError(lines[-1] if lines else "native engine failed")
    return json.loads(result.stdout)


def import_stl(path, source=None, unit="mm"):
    """Import an STL file of any supported size."""
    path = Path(path)
    source = source or path.name
    if path.stat().st_size <= MAX_BYTES:
        try:
            return import_bytes(path.read_bytes(), source, unit)
        except ValueError as exc:
            if not str(exc).startswith("STL exceeds"):
                raise
    return run(["import-stl", path, "--stl-unit", unit, "--name", source])
