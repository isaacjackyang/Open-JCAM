"""Exercise installed Python and Rust kernel entry points on a real OS runtime."""

import hashlib
import json
import math
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import perf_counter

from axiscam import methods
from axiscam.freecad_runtime import resolve_runtime
from test_engine import NATIVE, ROOT, fixture


def run(command, cwd, env, request=None):
    payload = json.dumps(request).encode("utf-8") if request is not None else None
    result = subprocess.run(command, input=payload, cwd=cwd, env=env, capture_output=True, timeout=180)
    if result.returncode:
        raise RuntimeError(result.stderr.decode("utf-8", errors="replace").strip())
    return json.loads(result.stdout)


def main():
    python, lib = resolve_runtime()
    env = os.environ | {"AXISCAM_FREECAD_PYTHON": python, "AXISCAM_FREECAD_LIB": lib}
    env.pop("PYTHONPATH", None)
    part = fixture("arc.part.json")
    job = methods.example("slot")
    job["parameters"].update(length=8, depth=1, down=1, channel=4)
    part["operations"][0]["job"] = job
    part["inspection_stock"] = {"min_mm": [-4, -4, -2], "max_mm": [14, 6, 0], "pitch_mm": .25}
    with TemporaryDirectory(prefix="Open-JCAM 刀位 ") as workspace:
        folder = Path(workspace)
        for label, cli in (("Python", [sys.executable, "-m", "open_jcam"]), ("Rust", [str(NATIVE)])):
            start = perf_counter()
            for method, name, kind in (("import-step", "sloped-plate.step", "step_topology"),
                                       ("import-iges", "open-cylinder.igs", "iges_topology")):
                source = folder / name
                raw = (ROOT / "examples" / name).read_bytes()
                source.write_bytes(raw)
                cad = run([*cli, method, str(source)], folder, env)
                assert cad["kind"] == kind and cad["sha256"] == hashlib.sha256(raw).hexdigest()
                assert cad["faces"] and cad["edges"]
            stock = run([*cli, "exact-stock"], folder, env, part)
            assert stock["kernel"] == "Open CASCADE B-rep"
            assert math.isclose(stock["removed_mm3"], 32 + 4 * math.pi, abs_tol=1e-6)
            print(f"{label} STEP, IGES and exact stock passed in {perf_counter() - start:.2f} s", flush=True)


if __name__ == "__main__":
    main()
