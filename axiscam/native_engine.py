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


def uses_mesh_cache(project):
    """Whether a part or job refers to the native mesh cache, which only the native engine reads."""
    if not isinstance(project, dict):
        return False
    cad = project.get("cad")
    if isinstance(cad, dict) and isinstance(cad.get("mesh"), dict):
        return True
    p = project.get("parameters")
    return isinstance(p, dict) and any(isinstance(p.get(k), dict) for k in ("mesh", "surface_mesh"))


def delegate(command, project, progress=False, nc=None):
    """Run a part or job command in the native engine, for projects on the mesh cache. NC
    readback commands (verify, simulate-nc, replay-nc) take the NC text in `nc`."""
    with tempfile.TemporaryDirectory(prefix="open-jcam-", ignore_cleanup_errors=True) as folder:
        source = Path(folder) / "project.json"
        source.write_text(json.dumps(project, allow_nan=False), encoding="utf-8")
        if nc is not None:
            program = Path(folder) / "program.nc"
            program.write_text(nc, encoding="utf-8")
            return run([command, source, "--nc", program])
        if not progress:
            return run([command, source])
        result = subprocess.run([str(binary()), command, str(source), "--progress"], stdout=subprocess.PIPE)
        if result.returncode:
            raise ValueError("native engine failed")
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


_OCCT = {}


def has_occt():
    """Whether the native engine links Open CASCADE, so STEP and IGES need no FreeCAD runtime.
    OPEN_JCAM_CAD_KERNEL=freecad keeps the FreeCAD reader."""
    if os.environ.get("OPEN_JCAM_CAD_KERNEL") == "freecad":
        return False
    try:
        path = str(binary())
    except ValueError:
        return False
    if path not in _OCCT:
        try:
            run(["occt-version"], timeout=60)
            _OCCT[path] = True
        except (ValueError, OSError, subprocess.TimeoutExpired):
            _OCCT[path] = False
    return _OCCT[path]


def import_cad(data, name, **options):
    """Read STEP or IGES bytes. Every tessellation is cached as a native mesh, as a large STL
    is, so all mesh methods run in the native engine; within 60000 facets the faces also keep
    their exact triangles inline. A native engine built with Open CASCADE reads the file
    itself; otherwise the FreeCAD reader runs and, without the native engine, keeps its inline
    limits and the topology carries no mesh handle."""
    import base64
    from .step_import import MAX_BYTES as CAD_BYTES, import_bytes

    try:
        binary()
    except ValueError:
        return import_bytes(data, name, **options)
    if has_occt():
        if not 0 < len(data) <= CAD_BYTES:
            raise ValueError("expected an IGES or STEP Part 21 file within 32 MiB")
        request = {"step_base64": base64.b64encode(data).decode("ascii"), "source_name": name,
                   "deflection_mm": options.get("deflection_mm", 0.05), "solid": options.get("solid", 0),
                   "include_original": options.get("include_original", True)}
        with tempfile.TemporaryDirectory(prefix="open-jcam-cad-", ignore_cleanup_errors=True) as folder:
            source = Path(folder) / "request.json"
            source.write_text(json.dumps(request), encoding="utf-8")
            return run(["import-cad", source])
    with tempfile.TemporaryDirectory(prefix="open-jcam-cad-", ignore_cleanup_errors=True) as folder:
        facets = Path(folder) / "facets.bin"
        report = import_bytes(data, name, mesh_out=facets, **options)
        if "mesh_facets" not in report:
            return report
        topology = Path(folder) / "cad.json"
        topology.write_text(json.dumps(report, allow_nan=False), encoding="utf-8")
        return run(["attach-cad-mesh", topology, facets])


def exact_stock(request, python=None, lib=None):
    """Exact B-rep removal in the native core: with Open CASCADE linked in, the Booleans run in
    the engine itself; otherwise it runs the same FreeCAD worker as the Python core."""
    env = None
    if not has_occt():
        from .freecad_runtime import resolve_runtime

        python, lib = resolve_runtime(python, lib)
        env = os.environ | {"AXISCAM_FREECAD_PYTHON": str(python), "AXISCAM_FREECAD_LIB": str(lib)}
    with tempfile.TemporaryDirectory(prefix="open-jcam-exact-", ignore_cleanup_errors=True) as folder:
        source = Path(folder) / "request.json"
        source.write_text(json.dumps(request, allow_nan=False), encoding="utf-8")
        return run(["exact-stock", source], timeout=None, env=env)


def prepare_native_face(request, *, inline=None, python=None, lib=None):
    """Sample a native STEP or IGES face for five-axis ball finishing. A native engine with Open
    CASCADE linked in samples it itself (unless a FreeCAD runtime is named); otherwise the
    FreeCAD reader runs. Inline exchange bytes are registered as an asset first."""
    from .step_import import prepare_native

    if python is not None or lib is not None or not has_occt():
        return prepare_native(request, inline=inline, python=python, lib=lib)
    if inline is not None:
        from . import asset_store

        if not isinstance(inline, str):
            raise ValueError("CAD payload exceeds 32 MiB")
        stored = asset_store.store_encoded(inline)
        if not isinstance(request, dict) or stored["sha256"] != request.get("asset_sha256"):
            raise ValueError("native CAD revision mismatch")
    return delegate("prepare-native-face", request)


def compare_cad(request, *, python=None, lib=None):
    """Match face and edge IDs between two CAD revisions, in the linked Open CASCADE when the
    native engine has it (unless a FreeCAD runtime is named), otherwise in FreeCAD."""
    from .cad_rebind import compare

    if python is not None or lib is not None or not has_occt():
        return compare(request, python=python, lib=lib)
    return delegate("compare-cad", request)
