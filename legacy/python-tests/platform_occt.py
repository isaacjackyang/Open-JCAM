"""The native engine's linked Open CASCADE reads STEP and IGES as FreeCAD does.

Run beside an installed FreeCAD with an engine built by `cargo build --release --features occt`.
Every example is read both ways at several chord tolerances: the face and edge numbering,
surface and curve names, edge discretizations, circles, components, bounds and every triangle
must agree.
"""

import json
import math
from pathlib import Path
import subprocess
import sys
from time import perf_counter

from axiscam.step_import import import_file
from test_engine import NATIVE, ROOT

EXAMPLES = ["TEST.step", "drill-plate.step", "sloped-plate.step", "cylindrical-cap.step", "open-cylinder.igs"]
KEYS = ("kind", "source", "sha256", "deflection_mm", "components", "bounds_mm")


def close(a, b, tol, where):
    if isinstance(a, list):
        assert isinstance(b, list) and len(a) == len(b), f"{where}: {len(a)} != {len(b) if isinstance(b, list) else b}"
        for i, (u, v) in enumerate(zip(a, b)):
            close(u, v, tol, f"{where}[{i}]")
    elif isinstance(a, dict):
        assert isinstance(b, dict) and a.keys() == b.keys(), f"{where}: {sorted(a)} != {sorted(b)}"
        for k in a:
            close(a[k], b[k], tol, f"{where}.{k}")
    elif isinstance(a, float) or isinstance(b, float):
        assert math.isclose(a, b, rel_tol=0, abs_tol=tol), f"{where}: {a} != {b}"
    else:
        assert a == b, f"{where}: {a!r} != {b!r}"


def native(path, deflection):
    command = "import-iges" if path.suffix.lower() == ".igs" else "import-step"
    out = subprocess.run([str(NATIVE), command, str(path), "--deflection-mm", str(deflection)],
                         capture_output=True, text=True, timeout=600)
    if out.returncode:
        raise RuntimeError(out.stderr)
    return json.loads(out.stdout)


def compare(name, deflection, freecad, occt):
    """Every disagreement between the two reads, as messages."""
    problems = []

    def check(a, b, tol, where):
        try:
            close(a, b, tol, where)
        except AssertionError as error:
            problems.append(str(error)[:300])

    for key in KEYS:
        if key in freecad:
            check(freecad[key], occt.get(key), 1e-9, f"{name}@{deflection}.{key}")
    check(freecad["edges"], occt["edges"], 1e-9, f"{name}@{deflection}.edges")
    if len(freecad["faces"]) != len(occt["faces"]):
        return problems + [f"{name}@{deflection}: {len(freecad['faces'])} != {len(occt['faces'])} faces"]
    for a, b in zip(freecad["faces"], occt["faces"]):
        where = f"{name}@{deflection}.{a['id']}"
        check({k: a[k] for k in ("id", "surface", "edges")}, {k: b[k] for k in ("id", "surface", "edges")}, 0, where)
        if len(a["triangles_mm"]) != len(b["triangles_mm"]):
            problems.append(f"{where} ({a['surface']}): FreeCAD {len(a['triangles_mm'])} triangles, linked {len(b['triangles_mm'])}")
        else:
            check(a["triangles_mm"], b["triangles_mm"], 1e-9, where)
    return problems


def main():
    version = subprocess.run([str(NATIVE), "occt-version"], capture_output=True, text=True)
    if version.returncode:
        raise SystemExit(f"the native engine does not link Open CASCADE: {version.stderr.strip()}")
    print("linked", version.stdout.strip(), flush=True)
    problems = []
    for name in EXAMPLES:
        path = ROOT / "examples" / name
        for deflection in (0.1, 0.05, 0.01):
            start = perf_counter()
            freecad = import_file(path, deflection_mm=deflection)
            middle = perf_counter()
            occt = native(path, deflection)
            end = perf_counter()
            found = compare(name, deflection, freecad, occt)
            problems += found
            assert occt["mesh"]["exact_faces"], name
            print(f"{name} @ {deflection} mm: {len(occt['faces'])} faces, FreeCAD "
                  f"{sum(len(f['triangles_mm']) for f in freecad['faces'])} / linked {occt['mesh']['triangles']} "
                  f"triangles; FreeCAD {middle - start:.2f} s, linked {end - middle:.2f} s"
                  + ("" if not found else f"; {len(found)} differences"), flush=True)
    for line in problems:
        print("  ", line)
    if problems:
        raise SystemExit(f"{len(problems)} differences between the linked kernel and FreeCAD")
    print("linked Open CASCADE matches FreeCAD")


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).parent))
    main()
