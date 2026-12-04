"""Run the OCCT solid kernel in the FreeCAD Python runtime, outside the UI process."""

import json
from pathlib import Path
import subprocess
import sys
import tempfile

if __package__:
    from .freecad_runtime import kernel_command, resolve_runtime
elif "__file__" in globals():
    from freecad_runtime import kernel_command, resolve_runtime
# The standalone Rust bridge prefixes this module with freecad_runtime.py.


def run(descriptor, worker, python=None, lib=None):
    python, lib = resolve_runtime(python, lib)
    with tempfile.TemporaryDirectory() as tmp:
        try:
            result = subprocess.run(
                kernel_command(python, lib, worker, tmp, lib, script=Path(tmp) / "worker.py"),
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
            # Name the worker line that failed, so a kernel error can be traced.
            where = [line.strip() for line in message if line.strip().startswith('File "') and "worker.py" in line]
            at = ""
            if where:
                parts = where[-1].split(", ")
                at = f" ({parts[-1].removeprefix('in ')} line {parts[1].removeprefix('line ')})" if len(parts) >= 3 else ""
            raise ValueError(
                "OCCT: "
                + (message[-1][:500] if message else "solid modelling kernel failed")
                + at
            )
        return json.loads((Path(tmp) / "result.json").read_bytes())


if __name__ == "__main__":
    try:
        worker = json.loads(sys.stdin.buffer.readline())
        json.dump(run(json.load(sys.stdin.buffer), worker), sys.stdout, allow_nan=False)
    except (ValueError, OSError) as error:
        sys.exit(str(error))
