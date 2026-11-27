"""Export named native STEP faces and edges for an Open-JCAM part project."""

import argparse, hashlib, json, math, sys
from pathlib import Path


def convert(path, deflection, lib):
    if not math.isfinite(deflection) or deflection <= 0:
        raise ValueError("positive chord tolerance required")
    sys.path.insert(0, str(lib))
    import FreeCAD
    import Part

    shape = Part.read(str(path.resolve()))
    if shape.isNull() or not shape.Faces:
        raise ValueError("STEP has no faces")
    if len(shape.Faces) > 20000 or len(shape.Edges) > 100000:
        raise ValueError("STEP topology exceeds the supported model size")
    facet_count = 0
    edges = shape.Edges

    def point(q):
        return [q.x, q.y, q.z]

    edata = []
    for i, edge in enumerate(edges):
        if edge.Degenerated:
            continue
        record = dict(
            id=f"Edge{i + 1}",
            curve=edge.Curve.TypeId,
            points_mm=[point(q) for q in edge.discretize(Deflection=deflection)],
        )
        if (
            isinstance(edge.Curve, Part.Circle)
            and edge.isClosed()
            and math.isclose(edge.Length, 2 * math.pi * edge.Curve.Radius, rel_tol=1e-7)
        ):
            record["circle"] = dict(
                center_mm=point(edge.Curve.Center),
                axis=point(edge.Curve.Axis),
                radius_mm=edge.Curve.Radius,
            )
        edata.append(record)
    edge_ids = {e["id"] for e in edata}
    faces = []
    for i, f in enumerate(shape.Faces):
        vs, fs = f.tessellate(deflection)
        facet_count += len(fs)
        if not fs or len(fs) > 20000 or facet_count > 60000:
            raise ValueError("face tessellation exceeds the machining mesh limits")
        faces.append(
            dict(
                id="Face" + str(i + 1),
                surface=f.Surface.TypeId,
                edges=sorted(
                    {f"Edge{shape.findSubShape(t)[1]}" for t in f.Edges} & edge_ids,
                    key=lambda eid: int(eid[4:]),
                ),
                triangles_mm=[[point(vs[k]) for k in tri] for tri in fs],
            )
        )
    return dict(
        kind="iges_topology"
        if path.suffix.lower() in (".igs", ".iges")
        else "step_topology",
        source=path.name,
        sha256=hashlib.sha256(path.read_bytes()).hexdigest(),
        deflection_mm=deflection,
        faces=faces,
        edges=edata,
    )


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("source", type=Path)
    ap.add_argument("output", type=Path)
    ap.add_argument("--deflection-mm", type=float, default=0.05)
    ap.add_argument("--freecad-lib", default="/usr/lib/freecad/lib")
    a = ap.parse_args()
    if a.source.resolve() == a.output.resolve():
        ap.error("choose a different output path")
    a.output.write_text(
        json.dumps(convert(a.source, a.deflection_mm, a.freecad_lib), allow_nan=False)
        + "\n"
    )


if __name__ == "__main__":
    main()
