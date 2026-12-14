"""Convert an STL, STEP or IGES file into a portable Open-JCAM surface project."""

import argparse
import json
import math
from pathlib import Path
import re
import struct
import os
import tempfile
import sys


def read_stl(raw):
    if len(raw) >= 84 and 84 + 50 * struct.unpack_from("<I", raw, 80)[0] == len(raw):
        for o in range(84, len(raw), 50):
            yield [struct.unpack_from("<3f", raw, o + 12 + 12 * i) for i in range(3)]
        return
    lines = iter(s.strip() for s in raw.decode("utf-8-sig").splitlines() if s.strip())

    def expect(pattern):
        line = next(lines, "")
        match = re.fullmatch(pattern, line, re.I)
        if not match:
            raise ValueError(f"unexpected ASCII STL record: {line[:80]}")
        return match

    for solid in lines:
        if not re.fullmatch(r"solid(?:\s.*)?", solid, re.I):
            raise ValueError("expected STL solid")
        for line in lines:
            if re.fullmatch(r"endsolid(?:\s.*)?", line, re.I):
                break
            if not re.fullmatch(r"facet\s+normal\s+\S+\s+\S+\s+\S+", line, re.I):
                raise ValueError("expected STL facet")
            expect(r"outer\s+loop")
            tri = [
                list(map(float, expect(r"vertex\s+(\S+)\s+(\S+)\s+(\S+)").groups()))
                for _ in range(3)
            ]
            expect("endloop")
            expect("endfacet")
            yield tri
        else:
            raise ValueError("missing STL endsolid")


def read_step(path, deflection, lib):
    if lib:
        sys.path.insert(0, str(lib))
    try:
        import FreeCAD  # Initializes the CAD kernel before loading Part.
        import Part
    except ImportError as exc:
        raise ValueError(
            "STEP requires a FreeCAD-compatible Python and its library directory (--freecad-lib)"
        ) from exc
    shape = Part.read(str(path.resolve()))
    if shape.isNull():
        raise ValueError("empty STEP model")
    vertices, indices = shape.tessellate(deflection)
    for ids in indices:
        yield [tuple(vertices[i]) for i in ids]


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("source", type=Path)
    ap.add_argument("output", type=Path)
    ap.add_argument(
        "--stl-unit", choices=["mm", "inch"], help="required for unitless STL"
    )
    ap.add_argument(
        "--deflection-mm",
        type=float,
        default=0.05,
        help="STEP tessellation linear deflection",
    )
    ap.add_argument(
        "--freecad-lib",
        type=Path,
        help="optional directory containing FreeCAD and Part",
    )
    ap.add_argument(
        "--template",
        type=Path,
        default=Path(__file__).resolve().parents[1] / "examples/crown.surface.json",
    )
    a = ap.parse_args()
    try:
        if a.source.resolve() == a.output.resolve():
            raise ValueError("choose a separate output path")
        if not math.isfinite(a.deflection_mm) or a.deflection_mm <= 0:
            raise ValueError("deflection must be positive")
        suffix = a.source.suffix.lower()
        if suffix == ".stl":
            if not a.stl_unit:
                raise ValueError("specify --stl-unit mm or --stl-unit inch")
            if a.source.stat().st_size > 20_000_000:
                raise ValueError("STL exceeds 20 MB")
            mesh = read_stl(a.source.read_bytes())
            scale = 25.4 if a.stl_unit == "inch" else 1
        elif suffix in (".step", ".stp", ".igs", ".iges"):
            mesh = read_step(a.source, a.deflection_mm, a.freecad_lib)
            scale = 1
        else:
            raise ValueError("expected STL, STEP or IGES")
        tris = []
        for tri in mesh:
            if len(tris) >= 20000:
                raise ValueError(
                    "mesh exceeds 20000 facets; increase tessellation deflection"
                )
            face = [[k * scale for k in v] for v in tri]
            if any(not math.isfinite(k) or abs(k) > 10000 for p in face for k in p):
                raise ValueError("invalid coordinate")
            tris.append(face)
        if not tris:
            raise ValueError("empty mesh")
        job = json.loads(a.template.read_text(encoding="utf-8"))
        job.update(
            triangles_mm=tris,
            stock_top_mm=max(p[2] for t in tris for p in t),
            stock_bottom_mm=min(p[2] for t in tris for p in t),
        )
        pending = None
        try:
            with tempfile.NamedTemporaryFile(
                "w", encoding="utf-8", dir=a.output.parent, delete=False
            ) as handle:
                pending = Path(handle.name)
                json.dump(job, handle, allow_nan=False)
                handle.write("\n")
            os.replace(pending, a.output)
        finally:
            if pending is not None:
                pending.unlink(missing_ok=True)
        print(f"{len(tris)} facets in mm -> {a.output}")
    except (OSError, ValueError, RuntimeError) as e:
        ap.exit(2, f"{e}\n")


if __name__ == "__main__":
    main()
