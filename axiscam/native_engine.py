"""The native Rust engine, for work beyond the Python core's budgets such as large STL meshes.

The Python core keeps the small-file STL importer that matches the Rust one exactly. Files
above 20 MB or 20000 facets go to the native mesh engine, which streams the file, caches the
full mesh under the data directory and returns a topology document with a decimated preview.
"""

import json
import os
import subprocess
import sys
import tempfile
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


def run(args, timeout=4 * 3600, env=None):
    result = subprocess.run([str(binary()), *map(str, args)], capture_output=True, timeout=timeout, env=env)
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


def import_cad(data, name, **options):
    """Read STEP or IGES bytes. A tessellation within 60000 facets stays inline in the topology;
    a finer or more complex one is cached as a native mesh, as a large STL is. Without the
    native engine the reader keeps its inline limits."""
    from .step_import import import_bytes

    try:
        binary()
    except ValueError:
        return import_bytes(data, name, **options)
    with tempfile.TemporaryDirectory(prefix="open-jcam-cad-", ignore_cleanup_errors=True) as folder:
        facets = Path(folder) / "facets.bin"
        report = import_bytes(data, name, mesh_out=facets, **options)
        if "mesh_facets" not in report:
            return report
        topology = Path(folder) / "cad.json"
        topology.write_text(json.dumps(report, allow_nan=False), encoding="utf-8")
        return run(["attach-cad-mesh", topology, facets])


def exact_stock(request, python=None, lib=None):
    """Exact B-rep removal for a part on a cached mesh: the native core plans it from the cache
    and runs the same Open CASCADE worker as the Python core."""
    from .freecad_runtime import resolve_runtime

    python, lib = resolve_runtime(python, lib)
    env = os.environ | {"AXISCAM_FREECAD_PYTHON": str(python), "AXISCAM_FREECAD_LIB": str(lib)}
    with tempfile.TemporaryDirectory(prefix="open-jcam-exact-", ignore_cleanup_errors=True) as folder:
        source = Path(folder) / "request.json"
        source.write_text(json.dumps(request, allow_nan=False), encoding="utf-8")
        return run(["exact-stock", source], timeout=None, env=env)
