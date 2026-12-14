"""Shared native STEP exchange used by the workbench, both CLIs and their MCP tools."""

import base64
from copy import deepcopy
import hashlib
import json
import math
from pathlib import Path
import re
import subprocess
import sys
import tempfile

if __package__:
    from .freecad_runtime import kernel_command, resolve_runtime
elif "__file__" in globals():
    from freecad_runtime import kernel_command, resolve_runtime
# The standalone Rust bridge prefixes this module with freecad_runtime.py.

MAX_BYTES = 32 * 1024 * 1024
# The finest CAD chord tolerance: the 0.001 mm NC resolution. Finer tessellations only grow.
MIN_DEFLECTION_MM = 0.001


def exchange_suffix(data, name):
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
    return ".igs" if iges else ".step"


def import_bytes(data, name, *, reader=None, python=None, lib=None, deflection_mm=0.05, solid=0, include_original=True,
                 mesh_out=None):
    """Read a STEP or IGES file. With `mesh_out` the full tessellation is also written there for
    the native mesh cache and the report carries `mesh_facets`; faces keep their triangles inline
    only within the inline limits."""
    if (
        not isinstance(deflection_mm, (float, int))
        or not math.isfinite(deflection_mm)
        or not MIN_DEFLECTION_MM <= deflection_mm <= 1000
    ):
        raise ValueError("CAD chord tolerance must be between 0.001 and 1000 mm")
    suffix = exchange_suffix(data, name)
    if reader is None:
        reader = Path(__file__).with_name("step_reader.py").read_text(encoding="utf-8")
    python, lib = resolve_runtime(python, lib)
    # A fine tessellation of a complex part takes far longer than an inline one.
    limit = 3600 if mesh_out else 100
    with tempfile.TemporaryDirectory() as tmp:
        source = Path(tmp) / ("model" + suffix)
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
                    *(["--mesh-out", str(mesh_out)] if mesh_out else []),
                    script=Path(tmp) / "reader.py",
                ),
                capture_output=True,
                timeout=limit,
            )
        except subprocess.TimeoutExpired as exc:
            raise ValueError(f"STEP import exceeded {limit} seconds") from exc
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
            if not mesh_out and b"machining mesh limits" in result.stderr:
                raise ValueError(
                    "This CAD tessellation exceeds 60000 facets; the native Open-JCAM engine caches finer ones. "
                    "Build it with `cargo build --release --manifest-path rust/Cargo.toml` or set OPEN_JCAM_NATIVE "
                    "to its executable, or use a coarser chord tolerance"
                )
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


def sample_native(data, request, reader=None, *, python=None, lib=None, kinematics_reader=None):
    if not isinstance(request, dict):
        raise ValueError("expected native face options")
    source_name = request.get("source_name", "model.step")
    suffix = exchange_suffix(data, source_name)
    face = request.get("face")
    if not isinstance(face, str) or not re.fullmatch(r"Face[1-9][0-9]{0,4}", face):
        raise ValueError("choose a Face ID from the native import")

    def number(value, lo, hi):
        return type(value) in (float, int) and lo <= value <= hi

    def vector(value, lo, hi):
        return isinstance(value, list) and len(value) == 3 and all(number(v, lo, hi) for v in value)

    def validate_frame(axes, origin):
        if (not vector(origin, -100000, 100000) or not isinstance(axes, list) or len(axes) != 3
                or not all(vector(row, -1.000000001, 1.000000001) for row in axes)
                or any(abs(sum(a * b for a, b in zip(row, other)) - (i == j)) > 1e-9
                       for i, row in enumerate(axes) for j, other in enumerate(axes))
                or sum(axes[0][i] * (axes[1][j]*axes[2][k] - axes[1][k]*axes[2][j])
                       for i, j, k in ((0, 1, 2), (1, 2, 0), (2, 0, 1))) < 0):
            raise ValueError("native face requires a right-handed orthonormal frame and XYZ origin")

    identity = [[1, 0, 0], [0, 1, 0], [0, 0, 1]]
    axes = request.get("model_axes", identity)
    origin = request.get("model_origin_mm", [0, 0, 0])
    placement = request.get("exchange_placement", {"rotation": identity, "offset_mm": [0, 0, 0]})
    validate_frame(axes, origin)
    if not isinstance(placement, dict) or set(placement) != {"rotation", "offset_mm"}:
        raise ValueError("invalid native CAD placement")
    validate_frame(placement["rotation"], placement["offset_mm"])

    options = dict(face=face, model_axes=axes, model_origin_mm=origin, exchange_placement=placement)
    # Same limit used by both virtual XYZAC post engines for tool envelope interpolation.
    options["nc_margin"] = 0.00045
    for key, default, lo, hi in (("dia", 4, .01, 10000), ("step", .5, .01, 10000),
                                 ("allow", 0, 0, 10000), ("chord", .01, .0001, 1),
                                 ("safe", 4, .1, 10000)):
        value = request.get(key, default)
        if not number(value, lo, hi):
            raise ValueError(f"invalid native face {key} in mm")
        options[key] = value
    if options["step"] > options["dia"]:
        raise ValueError("native face stepover exceeds tool diameter")
    search = request.get("axis_search", False)
    if not isinstance(search, bool):
        raise ValueError("native axis search must be a boolean")
    options["axis_search"] = search
    travel = request.get("machine_travel")
    if travel is not None:
        if not search:
            raise ValueError("native machine travel requires enabled axis search")
        if (not isinstance(travel, dict) or set(travel) != {"limits", "origin_mm", "pivot_mm", "park"}
                or not vector(travel["origin_mm"], -100000, 100000)
                or not vector(travel["pivot_mm"], -100000, 100000)
                or not isinstance(travel["park"], list) or len(travel["park"]) != 5
                or not isinstance(travel["limits"], list) or len(travel["limits"]) != 5):
            raise ValueError("invalid native machine travel")
        shifts = travel["origin_mm"] + [0, 0]
        for i, (limit, park, shift) in enumerate(zip(travel["limits"], travel["park"], shifts)):
            if (not isinstance(limit, list) or len(limit) != 2
                    or not all(number(v, -100000, 100000) and abs(v-shift) <= 10000 for v in limit)
                    or not number(park, limit[0], limit[1])
                    or (i >= 3 and limit[1]-limit[0] > 1440)):
                raise ValueError("invalid native machine travel")
        if any(abs(p-o) > 10000 for p, o in zip(travel["pivot_mm"], travel["origin_mm"])):
            raise ValueError("invalid native machine travel")
        travel = deepcopy(travel)
        options["machine_travel"] = travel
    if "fixture_bounds_mm" in request:
        if not search or travel is None:
            raise ValueError("native fixture axis search requires alternate axes and machine travel")
        fixtures = request["fixture_bounds_mm"]
        if (not isinstance(fixtures, list) or len(fixtures) > 64
                or any(not isinstance(box, list) or len(box) != 2
                       or not all(vector(point, -1000000, 1000000) for point in box)
                       or not all(lo < hi for lo, hi in zip(*box)) for box in fixtures)):
            raise ValueError("invalid native fixture bounds")
        options["fixture_bounds_mm"] = fixtures
    link_search = request.get("link_search", False)
    link_side = request.get("link_side_mm", 20)
    link_turns = request.get("link_max_turns", 1)
    link_axis = request.get("link_axis_search", False)
    if (not isinstance(link_search, bool) or not isinstance(link_axis, bool) or not number(link_side, .1, 500)
            or not number(link_turns, 1, 6) or not float(link_turns).is_integer()):
        raise ValueError("invalid native side exit search settings")
    link_turns = int(link_turns)
    if link_search and (not search or travel is None):
        raise ValueError("native side exit search requires alternate axes and machine travel")
    if link_axis and not link_search:
        raise ValueError("native link axis search requires enabled side exit search")
    options.update(link_search=link_search, link_side_mm=link_side, link_max_turns=link_turns, link_axis_search=link_axis)
    rest_axial = request.get("rest_axial", False)
    if not isinstance(rest_axial, bool):
        raise ValueError("native rest axial clearance must be a boolean")
    options["rest_axial"] = rest_axial
    assembly = request.get("tool_assembly")
    if search and assembly is None:
        raise ValueError("native axis search requires the selected tool assembly")
    if rest_axial and assembly is None:
        raise ValueError("native rest clearance requires the selected tool assembly")
    if assembly is not None:
        keys = ("stickout_mm", "holder_diameter_mm", "holder_length_mm")
        if not isinstance(assembly, dict) or not all(number(assembly.get(k), .01, 10000) for k in keys):
            raise ValueError("invalid native face tool assembly")
        options["tool_assembly"] = {key: assembly[key] for key in keys}
    if reader is None:
        reader = Path(__file__).with_name("step_reader.py").read_text(encoding="utf-8")
    python, lib = resolve_runtime(python, lib)
    with tempfile.TemporaryDirectory() as tmp:
        source, dest, spec = (Path(tmp) / name for name in ("model" + suffix, "result.json", "request.json"))
        source.write_bytes(data)
        spec.write_text(json.dumps(options), encoding="utf-8")
        if travel is not None:
            if kinematics_reader is None:
                kinematics_reader = Path(__file__).with_name("ac_kinematics.py").read_text(encoding="utf-8")
            (Path(tmp) / "ac_kinematics.py").write_text(kinematics_reader, encoding="utf-8")
        try:
            result = subprocess.run(kernel_command(python, lib, reader, str(source), str(dest),
                                                   "--freecad-lib", lib, "--native-face", str(spec),
                                                   script=Path(tmp) / "reader.py"),
                                    capture_output=True, timeout=100)
        except subprocess.TimeoutExpired as exc:
            raise ValueError("native face evaluation exceeded 100 seconds") from exc
        if result.returncode:
            detail = result.stderr.decode(errors="replace").strip().splitlines()
            raise ValueError(detail[-1] if detail else "native CAD kernel could not evaluate the face")
        report = json.loads(dest.read_bytes())
    source = dict(sha256=hashlib.sha256(data).hexdigest(), source_name=source_name,
                  face=face, surface_type=report.pop("surface_type"), model_axes=axes,
                  model_origin_mm=origin, exchange_placement=placement,
                  settings={key: options[key] for key in ("dia", "allow", "chord", "safe", "step")})
    assembly = report.pop("cavity_tool", None)
    if assembly is not None:
        source["cavity_tool"] = assembly
        source["cavity_bounds_mm"] = report.pop("cavity_bounds_mm")
    if rest_axial:
        source["rest_axial"] = report.pop("rest_axial")
    if search:
        source["axis_search"] = True
        source["ball_center_interpolation"] = True
    if link_search:
        source.update(link_search=True, link_side_mm=link_side)
        if link_turns > 1:
            source["link_max_turns"] = link_turns
        links = report.pop("access_links", [])
        if links:
            source["access_links"] = links
        if link_axis:
            source["link_axis_search"] = True
            axes = report.pop("access_axes", [])
            if axes:
                source["access_axes"] = axes
    if travel is not None:
        source["machine_travel"] = travel
        source["initial_ac_deg"] = report.pop("initial_ac_deg")
    if "fixture_bounds_mm" in options:
        source["fixture_bounds_mm"] = options["fixture_bounds_mm"]
    parameters = report | {key: options[key] for key in ("dia", "allow", "chord", "safe")}
    parameters.update(native_source=source, native_step_mm=options["step"])
    return {"source": source, "parameters": parameters}


def prepare_native(request, *, inline=None, python=None, lib=None):
    from . import asset_store, methods

    digest = request.get("asset_sha256")
    if inline is None:
        data = asset_store.read_asset(digest)
    else:
        if not isinstance(inline, str) or len(inline) > 4 * ((MAX_BYTES + 2) // 3):
            raise ValueError("CAD payload exceeds 32 MiB")
        data = base64.b64decode(inline, validate=True)
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError("native CAD revision mismatch")
    prepared = sample_native(data, request, python=python, lib=lib)
    job = methods.example("native_ball_uv")
    job["parameters"] = prepared.pop("parameters")
    travel = prepared["source"].get("machine_travel")
    if travel is not None:
        origin = travel["origin_mm"]
        job["pivot_mm"] = [p - o for p, o in zip(travel["pivot_mm"], origin)]
        job["limits"] = {k: [a-o, b-o] for k, (a, b), o in zip("XYZAC", travel["limits"], origin + [0, 0])}
    return prepared | {"job": job}


def import_file(path, reader=None, deflection_mm=0.05, mesh_out=None):
    with Path(path).open("rb") as stream:
        data = stream.read(MAX_BYTES + 1)
    return import_bytes(
        data, Path(path).name, reader=reader, deflection_mm=deflection_mm, mesh_out=mesh_out
    )


def import_encoded(step_base64, source_name, reader=None, deflection_mm=0.05, *, include_original=True, mesh_out=None):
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
        mesh_out=mesh_out,
    )


if __name__ == "__main__":
    # Rust sends the embedded reader as the first JSON line on stdin.
    try:
        stream = sys.stdin.buffer
        reader_source = json.loads(stream.readline())
        if sys.argv[1:] == ["--native-face"]:
            args = json.load(stream)
            result = sample_native(base64.b64decode(args["encoded"], validate=True), args["request"], reader_source,
                                   kinematics_reader=args.get("kinematics_reader"))
        elif len(sys.argv) > 1:
            result = import_file(
                sys.argv[1],
                reader_source,
                float(sys.argv[2]) if len(sys.argv) > 2 else 0.05,
                sys.argv[3] if len(sys.argv) > 3 else None,
            )
        else:
            args = json.load(stream)
            result = import_encoded(
                args.get("step_base64"),
                args.get("source_name", "model.step"),
                reader_source,
                args.get("deflection_mm", 0.05),
                include_original=args.get("include_original", True),
                mesh_out=args.get("mesh_out"),
            )
        json.dump(result, sys.stdout, allow_nan=False, separators=(",", ":"))
    except (ValueError, OSError, TypeError) as error:
        sys.exit(str(error))
