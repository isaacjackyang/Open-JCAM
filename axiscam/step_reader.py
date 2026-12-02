"""Export named native STEP faces and edges for an Open-JCAM part project."""

import argparse, base64, hashlib, json, math, sys, tempfile
from pathlib import Path


def convert(path, deflection, lib, solid=0):
    if not math.isfinite(deflection) or deflection <= 0:
        raise ValueError("positive chord tolerance required")
    sys.path.insert(0, str(lib))
    import FreeCAD
    import Part

    shape = Part.read(str(path.resolve()))
    if solid:
        if not 1 <= solid <= len(shape.Solids):
            raise ValueError("unknown solid")
        with tempfile.TemporaryDirectory() as directory:
            component = Path(directory) / "component.step"
            shape.Solids[solid-1].exportStep(str(component))
            if component.stat().st_size > 32 * 1024 * 1024:
                raise ValueError("exported solid exceeds the exchange size limit")
            result = convert(component, deflection, lib)
            result["exchange_base64"] = base64.b64encode(component.read_bytes()).decode("ascii")
            return result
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
    def bounds(item):
        b = item.BoundBox
        return [[b.XMin,b.YMin,b.ZMin],[b.XMax,b.YMax,b.ZMax]]

    components = []
    solids = shape.Solids
    for i, solid in enumerate(solids):
        ids = [f"Face{shape.findSubShape(face)[1]}" for face in solid.Faces]
        if ids:
            components.append({"id": f"Solid{i+1}", "faces": ids, "bounds_mm": bounds(solid)})
    return dict(
        components=components,
        bounds_mm=bounds(shape),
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
    ap.add_argument("--solid", type=int, default=0)
    ap.add_argument("--native-face", type=Path)
    a = ap.parse_args()
    if a.source.resolve() == a.output.resolve():
        ap.error("choose a different output path")
    if a.native_face:
        sys.path.insert(0, a.freecad_lib)
        import FreeCAD
        import Part

        try:
            result = sample_face(Part, Part.read(str(a.source)), json.loads(a.native_face.read_bytes()))
        except ValueError as error:
            sys.exit(str(error))
    else:
        result = convert(a.source, a.deflection_mm, a.freecad_lib, a.solid)
    a.output.write_text(json.dumps(result, allow_nan=False) + "\n")


def rectangular_uv(face, line_type):
    """Check the actual trim curves, not the bounding box of an arbitrary trim."""
    u0, u1, v0, v1 = face.ParameterRange
    if len(face.Wires) != 1 or len(face.Edges) != 4 or not (u0 < u1 and v0 < v1):
        raise ValueError("native face requires a four-sided UV trim without holes or seams")
    corners = [(u0, v0), (u0, v1), (u1, v0), (u1, v1)]
    sides = set()
    for edge in face.Edges:
        curve, first, last = face.curveOnSurface(edge)
        if not isinstance(curve, line_type):
            raise ValueError("native face trim must follow iso-parametric lines")
        indices = []
        for t in (first, last):
            p = curve.value(t)
            matches = [i for i, (u, v) in enumerate(corners) if math.hypot(p.x - u, p.y - v) <= 1e-7]
            if len(matches) != 1:
                raise ValueError("native face trim does not match its UV corners")
            indices.append(matches[0])
        sides.add(tuple(sorted(indices)))
    if sides != {(0, 1), (0, 2), (1, 3), (2, 3)}:
        raise ValueError("native face trim does not form a UV rectangle")
    return u0, u1, v0, v1


def sample_face(part, shape, options):
    face_index = int(options["face"][4:])
    faces = shape.Faces
    if not 1 <= face_index <= len(faces):
        raise ValueError("native face ID does not exist in the supplied revision")
    face = faces[face_index - 1]
    geometry = face.Surface
    u0, u1, v0, v1 = rectangular_uv(face, part.Geom2d.Line2d)
    spherical, center, direction, radius = radial_surface(part, geometry, u0, v0, v1)
    if u1 - u0 >= 2 * math.pi - 1e-7:
        raise ValueError("native face crosses a periodic seam")
    origin, axes = options["model_origin_mm"], options["model_axes"]
    placement = options["exchange_placement"]

    def transform(q, point=False):
        xyz = [sum(a * b for a, b in zip(row, q)) for row in placement["rotation"]]
        if point:
            xyz = [v + w - o for v, w, o in zip(xyz, placement["offset_mm"], origin)]
        return [sum(a * b for a, b in zip(row, xyz)) for row in axes]

    tool_offset = options["dia"] / 2 + options["allow"] + options["chord"] + options["nc_margin"]
    # For each U pass, a sphere's parallel has radius <= its native radius.
    # 1 - cos(d/2) <= d²/8, so the offset chord stays within the budget.
    du = min(math.radians(6), math.sqrt(8 * options["chord"] / (radius + tool_offset)))
    columns = max(1, math.ceil((u1 - u0) / du))
    rows = max(1, math.ceil((v1 - v0) * (radius if spherical else 1) / options["step"]))
    if (columns + 3) * (rows + 1) > 1024:
        raise ValueError("native pass exceeds the 1024-pose budget; reduce the face span or adjust spacing")
    # A unit normal changes by at most its parameter change on these surfaces.
    normal_floor = 0.1 + ((u1 - u0) / columns + ((v1 - v0) / rows if spherical else 0)) / 2
    contacts = []
    for j in range(rows + 1):
        v = v0 + (v1 - v0) * j / rows
        row = []
        for i in (range(columns + 1) if j % 2 == 0 else range(columns, -1, -1)):
            u = u0 + (u1 - u0) * i / columns
            p, n = face.valueAt(u, v), face.normalAt(u, v)
            radial = p - center
            if not spherical:
                radial -= direction * radial.dot(direction)
            if n.dot(radial) <= 0:
                raise ValueError("native ball finishing requires an exterior convex face")
            normal = transform(tuple(n))
            if normal[2] < normal_floor:
                raise ValueError("native ball finishing requires the whole patch to face setup +Z")
            row.append([transform(tuple(p), point=True), normal])
        contacts.append(row)
    # Linear positioning links interpolate points on this common setup plane.
    box = shape.BoundBox
    stock_floor = max(transform((x, y, z), point=True)[2] for x in (box.XMin, box.XMax)
                      for y in (box.YMin, box.YMax) for z in (box.ZMin, box.ZMax))
    clearance = stock_floor + tool_offset + options["dia"] / 2 + options["safe"]
    return {"surface_type": geometry.TypeId, "native_contact_rows": contacts, "native_clearance_z": clearance}


def radial_surface(part, geometry, u, v0, v1):
    if isinstance(geometry, part.Sphere):
        if max(abs(v0), abs(v1)) >= math.pi / 2 - 1e-7:
            raise ValueError("native spherical face touches a pole")
        return True, geometry.Center, geometry.Axis, geometry.Radius
    if isinstance(geometry, part.Cylinder):
        return False, geometry.Center, geometry.Axis, geometry.Radius
    if isinstance(geometry, part.SurfaceOfRevolution):
        # IGES often serializes elementary patches as revolutions of a line or arc.
        curve, origin, axis = geometry.BasisCurve, geometry.Location, geometry.Direction
        if isinstance(curve, (part.Line, part.LineSegment)):
            tangent = geometry.getDN(u, v0, 0, 1)
            if tangent.cross(axis).Length <= 1e-10 and abs(tangent.Length - 1) <= 1e-10:
                radius = (geometry.value(u, v0) - origin).cross(axis).Length
                if radius > 1e-7:
                    return False, origin, axis, radius
        if isinstance(curve, (part.Circle, part.ArcOfCircle)):
            center = curve.Center
            if (center - origin).cross(axis).Length <= 1e-8 and abs(curve.Axis.dot(axis)) <= 1e-10:
                a, b = (geometry.getDN(u, v, 0, 1).dot(axis) / curve.Radius for v in (v0, v1))
                if v1 - v0 >= math.pi or a * b <= 1e-10 or min(abs(a), abs(b)) < 1e-7:
                    raise ValueError("native spherical face touches a pole")
                return True, center, axis, curve.Radius
    raise ValueError("native ball finishing requires an analytic cylinder or sphere")


if __name__ == "__main__":
    main()
