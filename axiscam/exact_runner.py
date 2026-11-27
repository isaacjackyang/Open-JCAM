"""Run the OCCT solid kernel in the FreeCAD Python runtime, outside the UI process."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


def run(descriptor, worker, python=None, lib=None):
    python = (
        python
        or os.getenv("AXISCAM_FREECAD_PYTHON")
        or (
            "/usr/bin/python3"
            if Path("/usr/lib/freecad/lib").exists()
            else sys.executable
        )
    )
    lib = lib or os.getenv("AXISCAM_FREECAD_LIB", "/usr/lib/freecad/lib")
    with tempfile.TemporaryDirectory() as tmp:
        try:
            result = subprocess.run(
                [python, "-c", worker, tmp, lib],
                input=json.dumps(descriptor).encode(),
                capture_output=True,
                timeout=180,
            )
        except subprocess.TimeoutExpired as exc:
            raise ValueError(
                "OCCT exceeded 180 seconds; select an earlier tool position or a shorter operation"
            ) from exc
        if result.returncode:
            message = result.stderr.decode(errors="replace").strip().splitlines()
            raise ValueError(
                "OCCT: "
                + (message[-1][:500] if message else "solid modelling kernel failed")
            )
        return json.loads((Path(tmp) / "result.json").read_bytes())


if __name__ == "__main__":
    try:
        json.dump(run(json.load(sys.stdin), sys.argv[1]), sys.stdout, allow_nan=False)
    except (ValueError, OSError) as error:
        sys.exit(str(error))
