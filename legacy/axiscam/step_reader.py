"""Export named native STEP faces and edges for an Open-JCAM part project."""

import argparse, base64, hashlib, json, math, struct, sys, tempfile
from heapq import heappop, heappush
from pathlib import Path


# Facets a project carries inline; a larger tessellation goes to the native mesh cache.
INLINE_FACETS = 60000
INLINE_FACE_FACETS = 20000
MESH_FACETS = 100_000_000


def write_face_mesh(sink, number, vs, fs):
    """Append one face to the facet file: face number, vertex and triangle counts, then
    little-endian float32 XYZ and uint32 corner indices."""
    from array import array

    coords = array("f", (c for q in vs for c in (q.x, q.y, q.z)))
    corners = array("I" if array("I").itemsize == 4 else "L", (k for tri in fs for k in tri))
    if sys.byteorder != "little":
        coords.byteswap()
        corners.byteswap()
    sink.write(struct.pack("<III", number, len(vs), len(fs)))
    sink.write(coords.tobytes())
    sink.write(corners.tobytes())


def convert(path, deflection, lib, solid=0, mesh_out=None):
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
            result = convert(component, deflection, lib, mesh_out=mesh_out)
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
    # With a facet file the full tessellation streams to disk for the native mesh cache, which
    # machines every STEP part. Within the inline limits the faces also keep their exact
    # triangles; beyond them they keep none and the native engine adds a preview.
    sink = open(mesh_out, "wb") if mesh_out else None
    large = False
    try:
        if sink:
            sink.write(b"OJFACET1")
        for i, f in enumerate(shape.Faces):
            vs, fs = f.tessellate(deflection)
            facet_count += len(fs)
            if not large and (len(fs) > INLINE_FACE_FACETS or facet_count > INLINE_FACETS):
                large = True
                for record in faces:
                    record["triangles_mm"] = []
            if not fs or (large and sink is None) or facet_count > MESH_FACETS:
                raise ValueError("face tessellation exceeds the machining mesh limits")
            if sink:
                write_face_mesh(sink, i + 1, vs, fs)
            faces.append(
                dict(
                    id="Face" + str(i + 1),
                    surface=f.Surface.TypeId,
                    edges=sorted(
                        {f"Edge{shape.findSubShape(t)[1]}" for t in f.Edges} & edge_ids,
                        key=lambda eid: int(eid[4:]),
                    ),
                    triangles_mm=[] if large else [[point(vs[k]) for k in tri] for tri in fs],
                )
            )
        if sink:
            sink.write(struct.pack("<I", 0))
    finally:
        if sink:
            sink.close()
    def bounds(item):
        b = item.BoundBox
        return [[b.XMin,b.YMin,b.ZMin],[b.XMax,b.YMax,b.ZMax]]

    components = []
    solids = shape.Solids
    for i, solid in enumerate(solids):
        ids = [f"Face{shape.findSubShape(face)[1]}" for face in solid.Faces]
        if ids:
            components.append({"id": f"Solid{i+1}", "faces": ids, "bounds_mm": bounds(solid)})
    result = dict(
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
    if sink:
        result["mesh_facets"] = facet_count
    return result


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("source", type=Path)
    ap.add_argument("output", type=Path)
    ap.add_argument("--deflection-mm", type=float, default=0.05)
    ap.add_argument("--freecad-lib", default="/usr/lib/freecad/lib")
    ap.add_argument("--solid", type=int, default=0)
    ap.add_argument("--native-face", type=Path)
    ap.add_argument("--mesh-out", type=Path, help="facet file of the full tessellation for the native mesh cache")
    a = ap.parse_args()
    if a.source.resolve() == a.output.resolve():
        ap.error("choose a different output path")
    if a.native_face:
        sys.path.insert(0, a.freecad_lib)
        import FreeCAD
        import Part

        try:
            options = json.loads(a.native_face.read_bytes())
            if "machine_travel" in options:
                sys.path.insert(0, str(a.native_face.parent))
            result = sample_face(Part, Part.read(str(a.source)), options)
        except ValueError as error:
            sys.exit(str(error))
    else:
        result = convert(a.source, a.deflection_mm, a.freecad_lib, a.solid, a.mesh_out)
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
    origin, axes = options["model_origin_mm"], options["model_axes"]
    placement = options["exchange_placement"]

    def transform(q, point=False):
        xyz = [sum(a * b for a, b in zip(row, q)) for row in placement["rotation"]]
        if point:
            xyz = [v + w - o for v, w, o in zip(xyz, placement["offset_mm"], origin)]
        return [sum(a * b for a, b in zip(row, xyz)) for row in axes]

    tool_offset = options["dia"] / 2 + options["allow"] + options["chord"] + options["nc_margin"]
    box = shape.BoundBox
    corners = [transform((x, y, z), point=True) for x in (box.XMin, box.XMax)
               for y in (box.YMin, box.YMax) for z in (box.ZMin, box.ZMax)]
    fixtures = options.get("fixture_bounds_mm", [])
    for low, high in fixtures:
        corners.extend((x,y,z) for x in (low[0],high[0]) for y in (low[1],high[1]) for z in (low[2],high[2]))
    stock_top = max(q[2] for q in corners)
    clearance = stock_top + tool_offset + options["dia"] / 2 + options["safe"]
    report = {"surface_type": geometry.TypeId}
    concave = False
    if isinstance(geometry, (part.BSplineSurface, part.BezierSurface)):
        contacts = trimmed_spline_rows(part, shape, face_index, transform, options, clearance)
    elif isinstance(geometry, (part.Plane, part.Cone, part.Toroid)):
        # Planes, cones and tori keep their true trims: scan them like spline faces
        # and classify concavity from the analytic principal curvatures.
        contacts = trimmed_spline_rows(part, shape, face_index, transform, options, clearance,
                                       periodic=True)
        concave = analytic_concavity(part, in_setup(shape, transform).Faces[face_index - 1].Surface,
                                     contacts, tool_offset)
    else:
        contacts, concave = radial_rows(part, face, geometry, transform, options, tool_offset)
    if concave or options["axis_search"] or options["rest_axial"]:
        model = in_setup(shape, transform)
        if fixtures:
            from FreeCAD import Vector

            boxes = [part.makeBox(*(hi-lo for lo,hi in zip(low,high)),Vector(*low)) for low,high in fixtures]
            bodies = model.childShapes() if model.ShapeType == "Compound" else [model]
            model = part.Compound([*bodies,*boxes])
    if concave or options["axis_search"]:
        tool = options.get("tool_assembly")
        if tool is None:
            raise ValueError("concave native finishing requires the selected tool assembly")
        clearance += tool["holder_diameter_mm"] / 2
        contacts, seed, links, axes = check_cavity_access(part, model, contacts, options, clearance)
        report["cavity_tool"] = tool
        report["cavity_bounds_mm"] = [[fn(q[i] for q in corners) for i in range(3)] for fn in (min, max)]
        if seed is not None:
            report["initial_ac_deg"] = seed
        if links:
            report["access_links"] = links
        if axes:
            report["access_axes"] = axes
    if options["rest_axial"]:
        report["rest_axial"] = rest_axial_clearance(part, model, contacts, options, corners)
    return report | {"native_contact_rows": contacts, "native_clearance_z": clearance}


def rest_axial_clearance(part, model, rows, options, corners):
    from FreeCAD import Vector

    tool = options["tool_assembly"]
    r = options["dia"] / 2
    allowance = options["allow"] + options["chord"] + options["nc_margin"]
    margin = options["nc_margin"] + 1e-7
    stickout = tool["stickout_mm"]
    holder = tool["holder_diameter_mm"] / 2
    solids = model.Solids
    bounds = [[fn(q[i] for q in corners) for i in range(3)] for fn in (min, max)]
    corners = [Vector(*q) for q in corners]
    bands = [(r, r), (stickout, holder)]
    # Sample longer jobs across their full length while capping the OCCT work.
    stride = max(1, math.ceil(sum(map(len, rows)) / 1200))
    certificates = []
    for row in rows:
        clear = [[] for _ in row]
        for i in range(0, len(row), stride):
            contact, normal, *axis = map(lambda q: Vector(*q), row[i])
            axis = axis[0] if axis else normal
            tip = contact + (r + allowance)*normal - r*axis
            # End beyond the projection of the entire solid on the tool axis.
            # Each complete ray is covered by the CAD test and the empty exterior.
            top = max(0, max((q-tip).dot(axis) for q in corners)) + max(r, holder) + 0.1
            for start, radius in bands:
                a = tip + start*axis
                b = tip + (top + stickout + tool["holder_length_mm"])*axis
                if any(solid.isInside(a, 1e-7, False) for solid in solids):
                    break
                if part.makeLine(a,b).distToShape(model)[0] < radius + margin:
                    break
            else:
                clear[i] = list(tip) + list(axis)
        certificates.append(clear)
    return {"tool":tool, "rows":certificates, "bounds_mm":bounds}


def radial_rows(part, face, geometry, transform, options, tool_offset):
    u0, u1, v0, v1 = rectangular_uv(face, part.Geom2d.Line2d)
    spherical, center, direction, radius = radial_surface(part, geometry, u0, v0, v1)
    if u1 - u0 >= 2 * math.pi - 1e-7:
        raise ValueError("native face crosses a periodic seam")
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
    concave = None
    for j in range(rows + 1):
        v = v0 + (v1 - v0) * j / rows
        row = []
        for i in (range(columns + 1) if j % 2 == 0 else range(columns, -1, -1)):
            u = u0 + (u1 - u0) * i / columns
            p, n = face.valueAt(u, v), face.normalAt(u, v)
            radial = p - center
            if not spherical:
                radial -= direction * radial.dot(direction)
            sense = n.dot(radial) < 0
            if concave is not None and concave != sense:
                raise ValueError("native radial face has inconsistent orientation")
            concave = sense
            normal = transform(tuple(n))
            if normal[2] < normal_floor and not options["axis_search"]:
                raise ValueError("native ball finishing requires an exterior approach toward setup +Z across the patch")
            if concave and tool_offset >= radius:
                raise ValueError("ball radius and allowances exceed the concave face radius")
            row.append([transform(tuple(p), point=True), normal])
        contacts.append(row)
    return contacts, concave


def in_setup(shape, transform):
    from FreeCAD import Matrix

    matrix = Matrix()
    columns = [transform([float(i == j) for i in range(3)]) for j in range(3)]
    delta = transform([0, 0, 0], point=True)
    for i in range(3):
        for j in range(3):
            setattr(matrix, f"A{i+1}{j+1}", columns[j][i])
        setattr(matrix, f"A{i+1}4", delta[i])
    model = shape.copy()
    model.transformShape(matrix, True)
    return model


class ToolClearanceBlocked(ValueError):
    pass


def tool_axis_angle(a, b):
    return math.atan2(a.cross(b).Length, a.dot(b))


def continuous_row_axes(points, normals, candidates, check_span, axial_link, follow):
    # A state is a contact and a candidate axis. Geometry is evaluated for the
    # incoming span only when that state is reached in increasing cost order.
    choices = []
    for normal in normals:
        axes = [(axis, axis.dot(normal)) for axis in candidates if axis.dot(normal) >= 0.2]
        if normal.z >= 0.1 and normal not in candidates:
            axes.append((normal, 1.0))
        if not axes:
            return None
        choices.append(axes)

    ends = {}
    for j, (axis, _) in enumerate(choices[-1]):
        pose = (points[-1], axis)
        try:
            check_span(pose, axial_link(pose))
        except ToolClearanceBlocked:
            continue
        ends[j] = axis
    if not ends:
        return None

    # Remaining orientation change and the least possible contact penalty
    # give lower bounds on the rest of a path.
    suffix = [0.0] * len(points)
    for i in range(len(points) - 2, -1, -1):
        suffix[i] = suffix[i + 1] + 0.15 * (1 - max(score for _, score in choices[i + 1]))
    frontier = []
    remaining_turns = [{} for _ in points]

    def enqueue(i, j, cost, parent):
        if j not in remaining_turns[i]:
            axis = choices[i][j][0]
            remaining_turns[i][j] = min(tool_axis_angle(axis, end) for end in ends.values())
        estimate = cost + suffix[i] + remaining_turns[i][j]
        heappush(frontier, (estimate, cost, i, j, parent))

    for j, (_, alignment) in enumerate(choices[0]):
        enqueue(0, j, 0.15 * (1-alignment), ())
    parents = [{} for _ in points]
    normal_turns = [tool_axis_angle(a,b) for a,b in zip(normals, normals[1:])]
    while frontier:
        _, cost, i, j, parent = heappop(frontier)
        if (j, ()) in parents[i]:
            continue
        axis, alignment = choices[i][j]
        pose = (points[i], axis)
        start = (points[i-1], choices[i-1][parent[0]][0]) if i else axial_link(pose)
        incoming = parents[i-1][parent][1] if i else None
        try:
            states = follow(start, pose, incoming, "cut" if i else "entry")
            key = (j, tuple(sorted(states)) if states else ())
            if key in parents[i]:
                continue
            if i == len(points) - 1:
                states = follow(pose, axial_link(pose), states, "exit")
        except ToolClearanceBlocked:
            continue
        parents[i][key] = (parent, states)
        if i == len(points) - 1:
            path = []
            for k in range(i, -1, -1):
                path.append(choices[k][key[0]][0])
                key = parents[k][key][0]
            return path[::-1], states
        for next_j, (next_axis, score) in enumerate(choices[i+1]):
            if (next_j, ()) in parents[i+1] or (i+2 == len(points) and next_j not in ends):
                continue
            turn = tool_axis_angle(axis, next_axis)
            # Bound the loss of alignment between the sampled normals and
            # axes over their two arcs. Keep the contact on the ball end.
            if turn <= math.radians(30) and min(alignment, score) > (turn+normal_turns[i])/2:
                enqueue(i+1, next_j, cost + turn + 0.15 * (1-score), key)
    return None


def side_link_routes(origin, bounds, spacing, turns, pose_at, check_span, axial_link):
    """Search a bounded set of fixed-axis lateral waypoints below clearance."""
    headings = ((1,0), (0,1), (-1,0), (0,-1), (1,1), (-1,1), (-1,-1), (1,-1))
    # A neighbour may be several grid steps away, so a long straight passage
    # uses one leg rather than spending its turn allowance at each grid node.
    jumps = (1, 2, 4, 6, 8, 10)
    frontier = []
    reached = {(0,0)}
    attempts = 0

    def extend(path, length):
        x, y = path[-1]
        for dx, dy in headings:
            for n in jumps:
                cell = (x+dx*n,y+dy*n)
                if math.hypot(*cell)*spacing > bounds+1e-9:
                    continue
                if cell in reached or cell in path:
                    continue
                if len(path) > 1:
                    a, b = x-path[-2][0], y-path[-2][1]
                    if a*dy == b*dx:
                        continue
                heappush(frontier,(len(path),length+math.hypot(dx*n,dy*n),path+(cell,)))

    start = (0,0)
    extend((start,),0)
    while frontier and attempts < 1800:
        depth, length, path = heappop(frontier)
        if path[-1] in reached:
            continue
        a = origin if depth == 1 else pose_at(path[-2])
        b = pose_at(path[-1])
        attempts += 1
        try:
            check_span(a,b)
        except ToolClearanceBlocked:
            continue
        reached.add(path[-1])
        high = axial_link(b)
        try:
            check_span(b,high)
        except ToolClearanceBlocked:
            pass
        else:
            yield [origin,*(pose_at(cell) for cell in path[1:]),high]
        if depth < turns:
            extend(path,length)


def check_cavity_access(part, model, rows, options, clearance):
    from FreeCAD import Vector

    tool = options["tool_assembly"]
    r, end = options["dia"] / 2, tool["stickout_mm"]
    if end < 2 * r:
        raise ValueError("native cavity machining requires stickout at least the ball diameter")
    allowance = options["allow"] + options["chord"] + options["nc_margin"]
    margin = options["nc_margin"] + 1e-7
    solids = model.Solids
    search = options["axis_search"]
    offset = r if search else 0
    travel = None
    if "machine_travel" in options:
        from ac_kinematics import NativeTravel

        travel = NativeTravel(options["machine_travel"], r)
    budget = 60000 if search else 20000
    link_boxes = []
    if options["link_max_turns"] > 1 or options["link_axis_search"] or options.get("fixture_bounds_mm"):
        bodies = model.childShapes() if model.ShapeType == "Compound" else [model]
        for body in bodies:
            box = body.BoundBox
            link_boxes.append(((box.XMin,box.YMin,box.ZMin),(box.XMax,box.YMax,box.ZMax)))

    def gap(points):
        nonlocal budget
        budget -= 1
        if budget < 0:
            raise ValueError("native cavity clearance exceeds the calculation budget")
        a, b, c = points
        area = (b-a).cross(c-a).Length
        flattening = 0
        if area > 1e-9:
            region = part.Face(part.makePolygon([a, b, c, a]))
        else:
            u, v = max(((a, b), (b, c), (a, c)), key=lambda p: (p[1]-p[0]).Length)
            length = (v-u).Length
            if length < 1e-9:
                region = part.Vertex(u)
                flattening = length
            else:
                region = part.makeLine(u, v)
                flattening = area / length
        if any(solid.isInside(a, 1e-7, False) for solid in solids):
            return 0
        return region.distToShape(model)[0] - flattening

    def has_gap(points, required):
        if link_boxes:
            lo = [min(p[i] for p in points) for i in range(3)]
            hi = [max(p[i] for p in points) for i in range(3)]
            distance2 = (required+1e-8)**2
            if all(sum(max(0, a[i]-hi[i], lo[i]-b[i])**2 for i in range(3)) > distance2 for a,b in link_boxes):
                return True
        return gap(points) >= required

    def check(a, b, d, e, lo, hi, reach, name, depth=0):
        first, second = a + lo*d, a + hi*d
        third, fourth = b + lo*e, b + hi*e
        angle = tool_axis_angle(d, e)
        # The axis segment sweep differs from its two bounding triangles by
        # the spherical chord error plus the bilinear interpolation error.
        error = hi * angle**2 / 8 + (hi-lo) * (d-e).Length / 4
        if has_gap((first, second, fourth),reach+error) and has_gap((first, fourth, third),reach+error):
            return
        axis = d + e
        axis.normalize()
        mid = (a+b) * .5
        if depth == 12 or not has_gap((mid + lo*axis, mid + hi*axis, mid + hi*axis),reach):
            raise ToolClearanceBlocked(f"native cavity {name} clearance is blocked by the source model")
        check(a, mid, d, axis, lo, hi, reach, name, depth + 1)
        check(mid, b, axis, e, lo, hi, reach, name, depth + 1)

    def axial_link(pose):
        a, axis = pose
        tip_z = a.z - offset*axis.z
        return a + (clearance-tip_z)/axis.z * axis, axis

    def check_span(start, stop):
        a, d = start
        b, e = stop
        check(a, b, d, e, r-offset, r-offset, r + margin + options["allow"], "ball")
        check(a, b, d, e, r-offset, end-offset, r + margin, "cutter and shank")
        check(a, b, d, e, end-offset, end-offset + tool["holder_length_mm"], tool["holder_diameter_mm"] / 2 + margin, "holder")

    previous_clearance = None
    previous_states = None
    last_row = False

    def follow(start, stop, states, phase):
        if travel is not None:
            if phase == "entry":
                states = (travel.start(start) if previous_clearance is None
                          else travel.advance(previous_clearance, start, previous_states))
            if states:
                states = travel.advance(start, stop, states)
            if states and last_row and phase == "exit":
                states = travel.finish(stop, states)
            if not states:
                raise ToolClearanceBlocked("native tool axis exceeds machine travel or crosses a rotary branch")
        check_span(start, stop)
        return states

    def check_row(poses):
        start, stop = poses[0], poses[-1]
        # Reject a blocked axial approach before evaluating all cutting spans.
        states = follow(axial_link(start), start, None, "entry")
        check_span(stop, axial_link(stop))
        for a, b in zip(poses, poses[1:]):
            states = follow(a, b, states, "cut")
        if travel is not None:
            states = travel.advance(stop, axial_link(stop), states)
            if states and last_row:
                states = travel.finish(axial_link(stop), states)
            if not states:
                raise ToolClearanceBlocked("native retract exceeds machine travel or crosses a rotary branch")
        return states, axial_link(stop)

    def check_side_link(pose, states, entry):
        def validate(route, geometry_checked=False):
            order = list(reversed(route)) if entry else route
            start = order[0]
            arrived = states
            if entry:
                departure = pose[1] if options["link_axis_search"] else None
                arrived = (travel.start(start, departure) if previous_clearance is None
                           else travel.advance(previous_clearance, start, previous_states))
            for a, b in zip(order, order[1:]):
                if not arrived:
                    break
                arrived = travel.advance(a, b, arrived)
                if arrived and not geometry_checked:
                    check_span(a, b)
            if arrived and not entry and last_row:
                arrived = travel.finish(order[-1], arrived)
            return arrived

        try:
            direct = [pose, axial_link(pose)]
            arrived = validate(direct)
        except ToolClearanceBlocked:
            arrived = None
        if arrived:
            return arrived, direct

        center, axis = pose
        maximum = options["link_side_mm"]
        waypoints = []
        for fraction in (.25, .5, .75, 1):
            for lift in (0, min(r, options["safe"])/2):
                for j in range(8):
                    heading = j * math.pi / 4
                    distance = fraction * maximum
                    sideways = (center + Vector(math.cos(heading)*distance, math.sin(heading)*distance, lift), axis)
                    if sideways[0].z - r*axis.z >= clearance:
                        continue
                    waypoints.append(sideways)
                    route = [pose, sideways, axial_link(sideways)]
                    try:
                        arrived = validate(route)
                    except ToolClearanceBlocked:
                        continue
                    if arrived:
                        return arrived, route
        if options["link_axis_search"]:
            alternatives = sorted((other for other in candidates if other != axis and other.z > axis.z+1e-7
                                   and tool_axis_angle(axis,other) <= math.radians(30)+1e-9
                                   and travel.supports_axis(other)), key=lambda a: -a.z)[:9]
            for other in alternatives:
                start_tip = center-r*axis
                for sideways in waypoints:
                    rotated = sideways[0],other
                    tip = rotated[0]-r*other
                    if math.hypot(tip.x-start_tip.x,tip.y-start_tip.y) > maximum+1e-7:
                        continue
                    high = axial_link(rotated)
                    for route in ([pose,rotated,high], [pose,sideways,rotated,high]):
                        try:
                            arrived = validate(route)
                        except ToolClearanceBlocked:
                            continue
                        if arrived:
                            return arrived,route
        turns = options["link_max_turns"]
        if turns > 1:
            spacing = max(r,maximum/10,0.1)
            for lift in (0, min(r, options["safe"])/2):
                def pose_at(cell):
                    x, y = cell
                    return center + Vector(x*spacing,y*spacing,lift), axis

                for route in side_link_routes(pose, maximum, spacing, turns, pose_at, check_span, axial_link):
                    arrived = validate(route, geometry_checked=True)
                    if arrived:
                        return arrived, route
        raise ToolClearanceBlocked("native side exit search found no certified route")

    def check_side_row(poses):
        states, entry = check_side_link(poses[0], None, True)
        for a, b in zip(poses, poses[1:]):
            states = follow(a, b, states, "cut")
        states, retract = check_side_link(poses[-1], states, False)
        links = [[list(center-r*axis) for center, axis in route[1:]] if len(route) > 2 else []
                 for route in (entry, retract)]
        axes = [[list(axis) for _,axis in route[1:]] if any(axis != route[0][1] for _,axis in route[1:]) else []
                for route in (entry,retract)]
        return states, retract[-1], links, axes

    if not search:
        for row in rows:
            poses = [(Vector(*point) + allowance*Vector(*n), Vector(*n)) for point, n in row]
            check_row(poses)
        return rows, None, [], []

    candidates = [Vector(0, 0, 1)]
    for tilt in map(math.radians, (15, 30, 45, 60, 75)):
        for i in range(16):
            azimuth = math.tau * i / 16
            candidates.append(Vector(math.sin(tilt)*math.cos(azimuth), math.sin(tilt)*math.sin(azimuth), math.cos(tilt)))

    prepared = []
    access_links = []
    access_axes = []
    previous = None
    for i, row in enumerate(rows, 1):
        last_row = i == len(rows)
        normals = [Vector(*normal) for _, normal in row]
        centers = [Vector(*point) + (r+allowance)*n for (point, _), n in zip(row, normals)]
        if all(n.z >= 0.1 for n in normals):
            try:
                states, clear_end = check_row(list(zip(centers, normals)))
            except ToolClearanceBlocked:
                pass
            else:
                prepared.append([[point, normal, normal] for point, normal in row])
                access_links.append([[], []])
                access_axes.append([[], []])
                previous = None
                previous_clearance, previous_states = clear_end, states
                continue
        feasible = [(min(axis.dot(n) for n in normals), axis) for axis in candidates]
        ranked = [axis for score, axis in sorted(feasible, key=lambda item: -item[0]) if score >= 0.2]
        if previous is not None and previous in ranked:
            ranked.remove(previous)
            ranked.insert(0, previous)
        for axis in ranked:
            try:
                states, clear_end = check_row([(center, axis) for center in centers])
            except ToolClearanceBlocked:
                continue
            prepared.append([[point, normal, list(axis)] for point, normal in row])
            access_links.append([[], []])
            access_axes.append([[], []])
            previous = axis
            previous_clearance, previous_states = clear_end, states
            break
        else:
            side = None
            if options["link_search"]:
                # Prefer a small inclination below the obstacle. Reject axes
                # outside the active rotary travel before querying OCCT.
                fixed = sorted(ranked, key=lambda axis: (-axis.z, -min(axis.dot(n) for n in normals)))
                if options["link_axis_search"]:
                    viable = [axis for axis in fixed if travel.supports_axis(axis)][:12]
                else:
                    viable = [axis for axis in fixed if travel.start(axial_link((centers[0], axis)))][:12]
                for axis in viable:
                    try:
                        side = check_side_row([(center, axis) for center in centers])
                    except ToolClearanceBlocked:
                        continue
                    break
            if side is not None:
                states, clear_end, links, axes = side
                prepared.append([[point, normal, list(axis)] for point, normal in row])
                access_links.append(links)
                access_axes.append(axes)
                previous, previous_clearance, previous_states = axis, clear_end, states
                continue
            outcome = continuous_row_axes(centers, normals, candidates, check_span, axial_link, follow)
            if outcome is None:
                raise ValueError(f"native axis search found no safe direction for row {i}")
            path, states = outcome
            prepared.append([[point, normal, list(axis)] for (point, normal), axis in zip(row, path)])
            access_links.append([[], []])
            access_axes.append([[], []])
            previous_clearance, previous_states = axial_link((centers[-1], path[-1])), states
            previous = None
    seed = min(previous_states.values(), key=travel.seed_cost) if travel is not None else None
    return (prepared,seed,access_links if any(entry or exit for entry,exit in access_links) else [],
            access_axes if any(entry or exit for entry,exit in access_axes) else [])


def trimmed_spline_rows(part, shape, face_index, transform, options, clearance, periodic=False):
    """Section a trimmed face by setup XZ planes and follow each section edge.

    Spline faces must be non-periodic. Analytic cones and tori are periodic in
    their parameters, but each sample is evaluated from its own (u, v), so a
    section that crosses the seam only splits into separate passes.
    """
    from FreeCAD import Vector

    model = in_setup(shape, transform)
    face = model.Faces[face_index - 1]
    surface = face.Surface
    if not periodic and (surface.isUPeriodic() or surface.isVPeriodic()):
        raise ValueError("native spline finishing requires a non-periodic face")
    box = face.BoundBox
    row_count = math.ceil(box.YLength / options["step"])
    if not 1 <= row_count <= 341:
        raise ValueError("native spline requires a finite setup XY span within the 1024-pose budget")
    radius = options["dia"] / 2
    chord = options["chord"]
    allowance = options["allow"] + chord + options["nc_margin"]
    required_gap = radius + options["allow"] + options["nc_margin"] + 1e-7
    point_tol = min(1e-5, chord / 10)
    remaining = 1024

    def check_point(edge, t):
        section_point = edge.valueAt(t)
        u, v = surface.parameter(section_point)
        point = face.valueAt(u, v)
        axis = face.normalAt(u, v)
        if (point - section_point).Length > point_tol or not face.isInside(point, point_tol, True):
            raise ValueError("native spline section could not be evaluated on the trimmed face")
        if axis.z < 0.1 and not options["axis_search"]:
            raise ValueError("native spline finishing requires the selected face to open toward setup +Z")
        return point, axis, point + (radius + allowance) * axis

    def gap(a, b):
        locus = part.Vertex(a) if (a - b).Length < 1e-9 else part.makeLine(a, b)
        return locus.distToShape(model)[0]

    def follow_edge(edge, backwards):
        nonlocal remaining
        t0, t1 = edge.FirstParameter, edge.LastParameter
        a, b = check_point(edge, t0), check_point(edge, t1)
        contacts = [a]
        if min(gap(a[2], a[2]), gap(b[2], b[2])) < required_gap:
            raise ValueError("native spline ball clearance is blocked by the source model")

        def subdivide(lo, left, hi, right, level):
            nonlocal remaining
            p, n, start = left
            q, m, end = right
            turn = math.atan2(n.cross(m).Length, n.dot(m))
            # For a linear tip and spherical interpolation of axes the center's
            # departure from its chord is bounded by the offset sphere sagitta.
            deviation = radius * (1 - math.cos(turn / 2))
            quarter = [check_point(edge, lo + (hi - lo) * t) for t in (.25, .5, .75)]
            accurate = turn <= math.radians(8) and all(
                (mid[2] - (start + (end-start)*t)).Length + deviation <= chord
                and min(p.x, q.x) - point_tol <= mid[0].x <= max(p.x, q.x) + point_tol
                for t, mid in zip((.25, .5, .75), quarter)
            )
            if accurate and gap(start, end) >= required_gap + deviation:
                if remaining <= 0:
                    raise ValueError("native spline exceeds the 1024-pose budget")
                remaining -= 1
                contacts.append(right)
                return
            if level == 12 or gap(quarter[1][2], quarter[1][2]) < required_gap:
                raise ValueError("native spline section cannot meet the chord or ball clearance bound")
            mid = (lo + hi) / 2
            subdivide(lo, left, mid, quarter[1], level + 1)
            subdivide(mid, quarter[1], hi, right, level + 1)

        remaining -= 3  # First cutter point and the two axial links.
        subdivide(t0, a, t1, b, 0)
        if not options["axis_search"]:
            for point, axis, center in (a, b):
                height = (clearance - point.z - allowance * axis.z) / axis.z
                if gap(center, center + height * axis) < required_gap:
                    raise ValueError("native spline entry or retract is blocked by the source model")
        if backwards != (a[0].x > b[0].x):
            contacts.reverse()
        return [[list(point), list(axis)] for point, axis, _ in contacts]

    rows = []
    for i in range(row_count):
        y = box.YMin + box.YLength * (i + .5) / row_count
        plane = part.makePlane(box.XLength + 2, box.ZLength + 2,
                               Vector(box.XMin - 1, y, box.ZMin - 1), Vector(0, -1, 0), Vector(1, 0, 0))
        sections = sorted((edge.BoundBox.XMin, edge.BoundBox.XMax, index, edge)
                          for index, edge in enumerate(face.section(plane).Edges) if edge.Length > point_tol)
        if any(hi > lo + point_tol for (_, hi, _, _), (lo, _, _, _) in zip(sections, sections[1:])):
            raise ValueError("native spline section has overlapping branches in setup X")
        ordered = reversed(sections) if i % 2 else sections
        for _, _, _, edge in ordered:
            rows.append(follow_edge(edge, bool(i % 2)))
    if not rows:
        raise ValueError("native spline scan did not intersect the trimmed face")
    return rows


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
    raise ValueError("native ball finishing requires a plane, cylinder, cone, sphere, torus or spline face")


def concave_radius(kind, point, normal, center, axis, major=0.0, minor=0.0):
    """Smallest concave principal curvature radius at a contact, or None.

    For a surface of revolution the parallel curvature is (n·e)/rho, with e the
    unit radial from the axis (Meusnier); it is concave when the normal points
    toward the axis. A torus adds its tube curvature 1/minor, concave when the
    normal points toward the tube centre. Planes and cone generators are flat.
    """
    if kind == "plane":
        return None
    a = [v / math.sqrt(sum(w * w for w in axis)) for v in axis]
    d = [p - c for p, c in zip(point, center)]
    h = sum(x * y for x, y in zip(d, a))
    radial = [x - h * y for x, y in zip(d, a)]
    rho = math.sqrt(sum(x * x for x in radial))
    radii = []
    if rho > 1e-9:
        e = [x / rho for x in radial]
        ne = sum(x * y for x, y in zip(normal, e))
        if ne < -1e-9:
            radii.append(rho / -ne)
        if kind == "torus":
            tube = [x - major * y for x, y in zip(radial, e)]
            tube_point = [h * x + y for x, y in zip(a, tube)]
            length = math.sqrt(sum(x * x for x in tube_point))
            if length > 1e-9 and sum(x * y for x, y in zip(normal, tube_point)) / length < -1e-9:
                radii.append(minor)
    return min(radii) if radii else None


def analytic_concavity(part, surface, rows, tool_offset):
    """True when any contact on a cone or torus is concave; checks the ball fits."""
    if isinstance(surface, part.Plane):
        return False
    center, axis = list(surface.Center), list(surface.Axis)
    if isinstance(surface, part.Cone):
        kind, major, minor = "cone", 0.0, 0.0
    else:
        kind, major, minor = "torus", surface.MajorRadius, surface.MinorRadius
    concave = False
    for row in rows:
        for point, normal, *_ in row:
            radius = concave_radius(kind, point, normal, center, axis, major, minor)
            if radius is not None:
                concave = True
                if tool_offset >= radius:
                    raise ValueError("ball radius and allowances exceed the concave face radius")
    return concave


if __name__ == "__main__":
    main()
