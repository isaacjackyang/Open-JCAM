"""Prepare a portable pocket operation using the installed FreeCAD Adaptive2d kernel."""

import argparse
import json
import math
import sys
from pathlib import Path


def prepare(source, lib):
    sys.path.insert(0, str(lib))
    import FreeCAD
    import Part
    import area

    dia = source["diameter_mm"]
    step = source["radial_step_mm"]
    tol = source.get("tolerance_mm", 0.03)
    if not (0 < step < dia and 0 < tol < dia / 4):
        raise ValueError("invalid cutter, radial step or tolerance")
    if not all(
        math.isfinite(v) and v > 0
        for v in (
            dia,
            source["depth_mm"],
            source["stepdown_mm"],
            source.get("clearance_mm", 4),
        )
    ) or not (0 <= source.get("side_mm", 0) < 1000):
        raise ValueError(
            "depth, stepdown and clearance must be positive, with nonnegative side stock"
        )
    rings = []
    for loop in [source["boundary"], *source.get("islands", [])]:
        pts = [tuple(q) for q in loop]
        if len(set(pts)) < 3 or any(
            len(q) != 2 or any(not math.isfinite(v) for v in q) for q in pts
        ):
            raise ValueError("invalid pocket ring")
        rings.append(pts if pts[0] == pts[-1] else pts + [pts[0]])
    contours = []
    for ring in rings:
        wire = Part.makePolygon([FreeCAD.Vector(x, y, 0) for x, y in ring])
        face = Part.Face(wire)
        if not face.isValid() or face.Area <= 1e-8:
            raise ValueError("invalid or self-intersecting pocket")
        contours.append(face)
    for i, island in enumerate(contours[1:]):
        if (
            abs(contours[0].common(island).Area - island.Area) > 1e-7
            or contours[0].OuterWire.distToShape(island.OuterWire)[0] < 1e-7
        ):
            raise ValueError("island must be strictly inside pocket")
        if any(
            other.common(island).Area > 1e-8
            or other.OuterWire.distToShape(island.OuterWire)[0] < 1e-7
            for other in contours[1 : i + 1]
        ):
            raise ValueError("overlapping islands")
    algo = area.Adaptive2d()
    algo.opType = area.AdaptiveOperationType.ClearingInside
    algo.toolDiameter = dia
    algo.helixRampDiameter = dia / 2
    algo.stepOverFactor = step / dia
    algo.tolerance = tol
    algo.stockToLeave = source.get("side_mm", 0)
    algo.finishingProfile = True
    regions = []
    for reg in algo.Execute([], rings, lambda paths: False):
        runs = []
        active = []
        for kind, path in reg.AdaptivePaths:
            if kind == int(area.AdaptiveMotionType.Cutting):
                if active and path and active[-1] != path[0]:
                    runs.append(active)
                    active = []
                for pt in path:
                    if not active or pt != active[-1]:
                        active.append(pt)
            elif active:
                runs.append(active)
                active = []
        if active:
            runs.append(active)
        if runs:
            regions.append(
                dict(center=reg.HelixCenterPoint, start=reg.StartPoint, runs=runs)
            )
    if not regions:
        raise ValueError("no reachable region for selected cutter")
    return dict(
        version=1,
        method="adaptive_pocket",
        post="linuxcnc",
        feed_mm_min=240,
        entry_feed_mm_min=80,
        spindle_rpm=3000,
        parameters=dict(
            prepared=dict(diameter=dia, regions=regions),
            depth=source["depth_mm"],
            down=source["stepdown_mm"],
            safe=source.get("clearance_mm", 4),
        ),
    )


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("source", type=Path)
    ap.add_argument("output", type=Path)
    ap.add_argument("--freecad-lib", default="/usr/lib/freecad/lib")
    a = ap.parse_args()
    if a.source.resolve() == a.output.resolve():
        ap.error("choose a separate output file")
    result = prepare(json.loads(a.source.read_text(encoding="utf-8")), a.freecad_lib)
    a.output.write_text(json.dumps(result, allow_nan=False) + "\n")
