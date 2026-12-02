"""Shared native STEP exchange used by the workbench, both CLIs and their MCP tools."""

import base64
import json
import math
from pathlib import Path
import subprocess
import sys
import tempfile

if __package__:
    from .freecad_runtime import kernel_command, resolve_runtime
elif "__file__" in globals():
    from freecad_runtime import kernel_command, resolve_runtime
# The standalone Rust bridge prefixes this module with freecad_runtime.py.

MAX_BYTES = 32 * 1024 * 1024


def import_bytes(data, name, *, reader=None, python=None, lib=None, deflection_mm=0.05, solid=0, include_original=True):
    if (
        not isinstance(deflection_mm, (float, int))
        or not math.isfinite(deflection_mm)
        or not 1e-6 <= deflection_mm <= 1000
    ):
        raise ValueError("CAD chord tolerance must be between 0.000001 and 1000 mm")
    iges = isinstance(name, str) and name.lower().endswith((".igs", ".iges"))
    head = data[:256].splitlines()
    valid = (
        bool(head and len(head[0]) >= 80 and head[0][72:73] == b"S")
        if iges
        else data.lstrip().startswith(b"ISO-10303-21;")
    )
    if not 0 < len(data) <= MAX_BYTES or not valid:
        raise ValueError("expected an IGES or STEP Part 21 file within 32 MiB")
    if not isinstance(name, str) or not name or len(name) > 255:
        raise ValueError("invalid STEP display name")
    if reader is None:
        reader = Path(__file__).with_name("step_reader.py").read_text(encoding="utf-8")
    python, lib = resolve_runtime(python, lib)
    with tempfile.TemporaryDirectory() as tmp:
        source = Path(tmp) / ("model.igs" if iges else "model.step")
        dest = Path(tmp) / "model.json"
        source.write_bytes(data)
        try:
            result = subprocess.run(
                kernel_command(
                    python, lib, reader,
                    str(source),
                    str(dest),
                    "--freecad-lib",
                    lib,
                    "--deflection-mm",
                    str(deflection_mm),
                    *(["--solid", str(solid)] if solid else []),
                ),
                capture_output=True,
                timeout=100,
            )
        except subprocess.TimeoutExpired as exc:
            raise ValueError("STEP import exceeded 100 seconds") from exc
        except OSError as exc:
            raise ValueError(
                "FreeCAD Python runtime unavailable; set AXISCAM_FREECAD_PYTHON"
            ) from exc
        if result.returncode:
            if (
                b"ModuleNotFoundError" in result.stderr
                or b"ImportError" in result.stderr
            ):
                detail = result.stderr.decode(errors="replace").strip().splitlines()[-1]
                raise ValueError(f"FreeCAD reader import failed ({python}, {lib}): {detail}")
            raise ValueError(
                "Open CASCADE could not read and tessellate this STEP within the model limits"
            )
        report = json.loads(dest.read_bytes())
    if solid:
        name = f"{Path(name).stem}-Solid{solid}.step"
    elif include_original:
        report["exchange_base64"] = base64.b64encode(data).decode("ascii")
    report["source"] = name
    return report


def import_file(path, reader=None, deflection_mm=0.05):
    with Path(path).open("rb") as stream:
        data = stream.read(MAX_BYTES + 1)
    return import_bytes(
        data, Path(path).name, reader=reader, deflection_mm=deflection_mm
    )


def import_encoded(step_base64, source_name, reader=None, deflection_mm=0.05, *, include_original=True):
    if not isinstance(step_base64, str) or len(step_base64) > 4 * (
        (MAX_BYTES + 2) // 3
    ):
        raise ValueError("STEP payload exceeds 32 MiB")
    return import_bytes(
        base64.b64decode(step_base64, validate=True),
        source_name,
        reader=reader,
        deflection_mm=deflection_mm,
        include_original=include_original,
    )


if __name__ == "__main__":
    # The native binary embeds both Python sources, so the source checkout is optional.
    try:
        reader_source = sys.argv[1]
        if len(sys.argv) > 2:
            result = import_file(
                sys.argv[2],
                reader_source,
                float(sys.argv[3]) if len(sys.argv) > 3 else 0.05,
            )
        else:
            args = json.load(sys.stdin)
            result = import_encoded(
                args.get("step_base64"),
                args.get("source_name", "model.step"),
                reader_source,
                args.get("deflection_mm", 0.05),
                include_original=args.get("include_original", True),
            )
        json.dump(result, sys.stdout, allow_nan=False, separators=(",", ":"))
    except (ValueError, OSError, TypeError) as error:
        sys.exit(str(error))
