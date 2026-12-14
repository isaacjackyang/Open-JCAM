"""OCCT B-rep Boolean stock inspection. Render meshes are generated only after subtraction."""

import base64
import colorsys
from functools import cache
import hashlib
import json
import math
from pathlib import Path
import sys

sys.path.insert(0, sys.argv[2])
import FreeCAD as FC
import Part

V = FC.Vector
Z = V(0, 0, 1)
EPS = 1e-8


def disk(radius, p):
    return Part.Face(Part.Wire([Part.makeCircle(radius, p)]))


def flat_sweep(a, b, r, h):
    d = b - a
    length = math.hypot(d.x, d.y)
    # NC rounding can leave a component below OCCT's linear confusion
    # tolerance. Do not extrude a degenerate sliver for that component.
    confusion = 1e-7
    if length < confusion:
        return [Part.makeCylinder(r, h + abs(d.z), a if a.z <= b.z else b)]
    # Extrude each leading face of the cylinder. Its convex sweep is the
    # initial solid plus the translated leading semicylinder and end cap.
    n = V(d.x / length, d.y / length, 0)
    side = V(-n.y, n.x, 0)
    flank = Part.Arc(a - side * r, a + n * r, a + side * r).toShape().extrude(Z * h)
    solids = [Part.makeCylinder(r, h, a), flank.extrude(d)]
    if abs(d.z) > confusion:
        solids.append(disk(r, a if d.z < 0 else a + Z * h).extrude(d))
    return solids


def closed_flat_sweep(a, b, radius, height):
    # A single shell keeps the leading flank and end caps from becoming
    # overlapping Boolean operands at every closely spaced rotary sample.
    if b.z < a.z:
        a, b = b, a
    d = b - a
    length = math.hypot(d.x, d.y)
    if length < 1e-7:
        return Part.makeCylinder(radius, height + d.z, a)
    forward = V(d.x / length, d.y / length, 0) * radius
    side = Z.cross(forward)
    vertical = Z * height

    def arcs(point):
        return (Part.Arc(point - side, point + forward, point + side).toShape(),
                Part.Arc(point + side, point - forward, point - side).toShape())

    front, rear = arcs(a)
    final_front, _ = arcs(b)
    faces = [rear.extrude(vertical), final_front.extrude(vertical)]
    for edge in (side, -side):
        p, q = a + edge, b + edge
        faces.append(Part.Face(Part.makePolygon([p, q, q + vertical, p + vertical, p])))
    if d.z < 1e-7:
        outline = Part.Wire([Part.makeLine(a - side, b - side), final_front,
                             Part.makeLine(b + side, a + side), rear])
        lower = Part.Face(outline)
        upper = lower.copy()
        upper.translate(vertical)
        faces.extend((lower, upper))
    else:
        faces.extend((Part.Face(Part.Wire([front, rear])),
                      Part.Face(Part.Wire(arcs(b + vertical))),
                      front.extrude(d), arcs(a + vertical)[1].extrude(d)))
    solid = Part.makeSolid(Part.makeShell(faces))
    if solid.Volume < 0:
        solid.reverse()
    expected = cylinder_sweep_volume(a, b, radius, height)
    if not solid.isClosed() or not solid.isValid() or abs(solid.Volume - expected) > max(1e-7, expected * 1e-7):
        raise ValueError("invalid closed rotary cutter sweep")
    return solid


def arc_sweep(a, b, center, r, h):
    c = V(center[0], center[1], a.z)
    u = a - c
    v = b - c
    angle = math.degrees(math.atan2(u.x * v.y - u.y * v.x, u.x * v.x + u.y * v.y))
    if abs(angle) < 1e-9:
        return [Part.makeCylinder(r, h, a)]
    radius = u.Length
    if radius > r + EPS:
        # A continuous footprint avoids Boolean seams where its round ends meet.
        start = u / radius
        end = v / v.Length
        mid = start + end
        mid.normalize()
        direction = 1 if angle > 0 else -1
        start_tangent = Z.cross(start) * direction
        end_tangent = Z.cross(end) * direction
        outer_start, outer_end = a + start * r, b + end * r
        inner_start, inner_end = a - start * r, b - end * r
        edges = [
            Part.Arc(outer_start, c + mid * (radius + r), outer_end).toShape(),
            Part.Arc(outer_end, b + end_tangent * r, inner_end).toShape(),
            Part.Arc(inner_end, c + mid * (radius - r), inner_start).toShape(),
            Part.Arc(inner_start, a - start_tangent * r, outer_start).toShape(),
        ]
        solid = Part.Face(Part.Wire(edges)).extrude(Z * h)
        if solid.Volume < 0:
            solid.reverse()
        return [solid]
    theta = math.degrees(math.atan2(u.y, u.x)) + min(0, angle)
    outer = Part.makeCylinder(u.Length + r, h, c, Z, abs(angle))
    outer.rotate(c, Z, theta)
    return [outer, Part.makeCylinder(r, h, a), Part.makeCylinder(r, h, b)]


def tapered_sweep(a, b, tip_radius, end_radius, height):
    slope = (end_radius - tip_radius) / height
    if slope * (b.z - a.z) < 0:
        a, b = b, a
    d = b - a
    travel = math.hypot(d.x, d.y)
    solids = [Part.makeCone(tip_radius, end_radius, height, a)]
    # A translating convex solid is swept by its leading faces. On the
    # taper the normal dotted with the move is travel*cos(theta)-slope*d.z.
    axial = slope * d.z
    if travel - axial > 1e-7:
        half = math.acos(axial / travel)
        sector = Part.makeCone(tip_radius, end_radius, height, a, Z, math.degrees(2 * half))
        sector.rotate(a, Z, math.degrees(math.atan2(d.y, d.x) - half))
        flank = next(face for face in sector.Faces if isinstance(face.Surface, Part.Cone))
        solids.append(flank.extrude(d))
    if d.z > 1e-7:
        solids.append(disk(end_radius, a + Z * height).extrude(d))
    elif d.z < -1e-7:
        solids.append(disk(tip_radius, a).extrude(d))
    return solids


def cutter(a, b, tool, arc):
    r = tool["radius_mm"]
    h = tool["flute_mm"]
    d = b - a
    if tool["shape"] == "bull":
        # The constant-Z sweep is a stadium with a rolling radius on its
        # lower perimeter. A vertical move gives the same profile on a disk.
        if arc or (abs(d.z) > 1e-7 and math.hypot(d.x, d.y) > 1e-7):
            raise ValueError("exact bull nose replay requires horizontal or axial segments")
        travel = math.hypot(d.x, d.y)
        if travel < 1e-7:
            body = Part.makeCylinder(r, h + abs(d.z), a if a.z <= b.z else b)
        else:
            forward = V(d.x, d.y, 0) * (r / travel)
            side = Z.cross(forward)
            perimeter = Part.Wire([
                Part.makeLine(a-side, b-side),
                Part.Arc(b-side, b+forward, b+side).toShape(),
                Part.makeLine(b+side, a+side),
                Part.Arc(a+side, a-forward, a-side).toShape(),
            ])
            body = Part.Face(perimeter).extrude(Z*h)
        bottom = min(a.z, b.z)
        edges = [e for e in body.Edges if e.BoundBox.ZMax <= bottom + 1e-7]
        sweep = body.makeFillet(tool["corner_radius_mm"], edges)
        if not sweep.isValid() or not sweep.isClosed():
            raise ValueError("invalid bull nose cutter sweep")
        return [sweep]
    if arc:
        return arc_sweep(a, b, tool["arc_center"], r, h)
    if tool["shape"] == "flat":
        return flat_sweep(a, b, r, h)
    if tool["shape"] == "v":
        tip = tool["tip_radius_mm"]
        half = math.radians(tool["angle_deg"]/2)
        z0 = tip*(1-math.sin(half))
        r0 = tip*math.cos(half)
        z1 = min(h, z0 + (r-r0)/math.tan(half))
        r1 = min(r, r0 + (z1-z0)*math.tan(half))
        solids = tapered_sweep(a+Z*z0, b+Z*z0, r0, r1, z1-z0)
        if tip > 0:
            # The sphere is tangent to the cone and contained in its upper
            # extension. Its translated capsule closes the rounded nose.
            u, v = a+Z*tip, b+Z*tip
            solids.extend([Part.makeSphere(tip, u), Part.makeSphere(tip, v)])
            if d.Length > 1e-7:
                solids.append(Part.makeCylinder(tip, d.Length, u, d))
        if h-z1 > 1e-7:
            solids.extend(flat_sweep(a+Z*z1, b+Z*z1, r, h-z1))
        return solids
    if tool["shape"] == "taper":
        return tapered_sweep(a, b, tool["tip_radius_mm"], tool["end_radius_mm"], h)
    if tool["shape"] == "cutting_profile":
        solids = []
        for start, end, start_radius, end_radius in tool["sections"]:
            offset = Z * start
            if start_radius == end_radius:
                solids.extend(flat_sweep(a + offset, b + offset, start_radius, end - start))
            else:
                solids.extend(tapered_sweep(a + offset, b + offset, start_radius, end_radius, end - start))
        return solids
    if tool["shape"] == "ball":
        if h < 2 * r:
            raise ValueError(
                "ball sweep requires effective flute length at least the ball diameter"
            )
        u = a + Z * r
        v = b + Z * r
        solids = flat_sweep(u, v, r, h - r)
        solids.extend(
            [
                Part.makeSphere(r, u),
                Part.makeSphere(r, v),
                Part.makeCylinder(r, d.Length, u, d),
            ]
        )
        return solids
    if math.hypot(d.x, d.y) > EPS:
        raise ValueError("exact drill sweep requires an axial movement in stock")
    point = r / math.tan(math.radians(tool["angle_deg"] / 2))
    if point > h:
        raise ValueError("drill point exceeds flute length")
    low = a if a.z <= b.z else b
    if point < EPS:
        return flat_sweep(a, b, r, h)
    out = [Part.makeCone(0, r, point, low)]
    if h - point + abs(d.z) > EPS:
        out.append(Part.makeCylinder(r, h - point + abs(d.z), low + Z * point))
    return out


def volume(shape):
    return 0 if shape.isNull() else sum(abs(s.Volume) for s in shape.Solids)


def target_shape(cad, setup, tmp):
    if not cad.get("exchange_base64"):
        return None, "original_required" if cad else "no_target"
    data = base64.b64decode(cad["exchange_base64"], validate=True)
    if hashlib.sha256(data).hexdigest() != cad["sha256"]:
        raise ValueError("native CAD revision mismatch")
    path = tmp / ("target.igs" if cad["kind"] == "iges_topology" else "target.step")
    path.write_bytes(data)
    shape = Part.read(str(path))
    solids = list(shape.Solids)
    if not solids:
        shape.sewShape()
        solids = [Part.makeSolid(s) for s in shape.Shells if s.isClosed()]
    if not solids or sum(len(s.Faces) for s in solids) != len(shape.Faces):
        return None, "open_surface"
    m = FC.Matrix()
    for i, row in enumerate(setup["model_axes"], 1):
        for j, v in enumerate(row, 1):
            setattr(m, f"A{i}{j}", v)
        setattr(m, f"A{i}4", -sum(v * w for v, w in zip(row, setup["model_origin_mm"])))
    if "exchange_placement" in cad:
        pose = cad["exchange_placement"]
        placement = FC.Matrix()
        for i,row in enumerate(pose["rotation"],1):
            for j,value in enumerate(row,1):
                setattr(placement,f"A{i}{j}",value)
            setattr(placement,f"A{i}4",pose["offset_mm"][i-1])
        rows = pose["rotation"]
        if any(abs(sum(a*b for a,b in zip(u,v)) - (i==j)) > 1e-6
               for i,u in enumerate(rows) for j,v in enumerate(rows)) or placement.determinant() < 0:
            raise ValueError("invalid CAD rotation")
        m = m.multiply(placement)
    target = solids[0].multiFuse(solids[1:]) if len(solids) > 1 else solids[0]
    if target.Volume < 0:
        target.reverse()
    if not target.isValid():
        raise ValueError("invalid CAD target solid")
    return target.transformShape(m, True) or target, "solid"


def preview(shape, tol):
    out = []
    for f in shape.Faces:
        pts, tris = f.tessellate(tol)
        if len(out) + len(tris) > 200000:
            raise ValueError("display mesh too large; increase display chord tolerance")
        out.extend([[[pts[k].x, pts[k].y, pts[k].z] for k in tri] for tri in tris])
    return out


def rotary_batch_error(rows, tool, pivot, margins):
    a, b = rows[0][3], rows[-1][4]
    arm = max(math.dist(a[:3], pivot), math.dist(b[:3], pivot)) + math.hypot(tool["radius_mm"], tool["flute_mm"])
    # On each original joint-linear move the deviation in joint space is
    # linear, so the endpoint bounds also cover its intermediate positions.
    error = 0.0
    for j, (_, _, _, _, pose, _) in enumerate(rows, 1):
        t = j / len(rows)
        line = [u + (v - u) * t for u, v in zip(a, b)]
        turn = math.radians(abs(pose[3] - line[3]) + abs(pose[4] - line[4]))
        error = max(error, math.dist(pose[:3], line[:3]) + turn * arm)
    if margins:
        error += max(margins[int(r[0])] for r in rows)
    return error


def sweep_segments(descriptor, tolerance):
    # Group only consecutive samples of the same flat-cutter pass. Form the
    # groups before applying a playback checkpoint so earlier sweeps stay fixed.
    margins = descriptor.get("path_tolerances_mm")
    pending = []
    error = 0.0
    for row in descriptor["segments"]:
        idx, n, _, a, _, cutting = row
        tool = descriptor["tools"][int(n)]
        rotary_flat = cutting and len(a) == 5 and tool["shape"] == "flat"
        if pending:
            last = pending[-1]
            if (rotary_flat and idx == last[0] + 1 and last[1:3] == row[1:3]
                    and last[4] == a and len(pending) < 32):
                pivot = descriptor["rotary_axes"][int(n)]["pivot_mm"]
                joined = rotary_batch_error(pending + [row], tool, pivot, margins)
                if joined <= tolerance / 4:
                    pending.append(row)
                    error = joined
                    continue
            yield pending[0][0] - 1, [*last[:3], pending[0][3], *last[4:]], error
            pending = []
        margin = margins[int(idx)] if margins and len(a) == 5 else 0
        if rotary_flat:
            pending = [row]
            error = margin
        else:
            yield idx - 1, row, margin
    if pending:
        last = pending[-1]
        yield pending[0][0] - 1, [*last[:3], pending[0][3], *last[4:]], error


def trim_segments(descriptor, step, tolerance):
    # Native NC arcs are sampled in the machine trace. Join samples from the
    # same pass back onto their actual circle before building the B-rep.
    pending = None
    sweep = 0.0
    for start, (idx, n, owner, a, b, cutting), margin in sweep_segments(descriptor, tolerance):
        if start >= step:
            break
        if len(a) == 5:
            if pending:
                yield pending
                pending = None
            yield [idx, n, owner, a, b, cutting, min(1, (step - start) / (idx - start)), margin]
            continue
        center = descriptor["tools"][int(n)].get("arc_center")
        if idx > step:
            fraction = step - (idx - 1)
            if center and cutting and a[2] == b[2] and a[:2] != b[:2]:
                u = complex(a[0] - center[0], a[1] - center[1])
                v = complex(b[0] - center[0], b[1] - center[1])
                rotation = u.conjugate() * v
                theta = fraction * math.atan2(rotation.imag, rotation.real)
                point = u * complex(math.cos(theta), math.sin(theta))
                b = [center[0] + point.real, center[1] + point.imag, a[2]]
            else:
                b = [p + fraction * (q - p) for p, q in zip(a, b)]
        if center and cutting and a[2] == b[2] and a[:2] != b[:2]:
            u, v = [complex(q[0] - center[0], q[1] - center[1]) for q in (a, b)]
            rotation = u.conjugate() * v
            angle = math.atan2(rotation.imag, rotation.real)
            if (
                pending and pending[1:3] == [n, owner] and pending[4] == a
                and angle * sweep > 0 and abs(sweep + angle) <= math.pi / 2 + 1e-10
            ):
                pending[0], pending[4] = idx, b
                sweep += angle
                continue
            if pending:
                yield pending
            pending = [idx, n, owner, a, b, cutting, 1, 0]
            sweep = angle
        else:
            if pending:
                yield pending
            pending = None
            yield [idx, n, owner, a, b, cutting, 1, 0]
    if pending:
        yield pending


def rigid_matrix(rows):
    matrix = FC.Matrix()
    for i, row in enumerate(rows, 1):
        for j, value in enumerate(row, 1):
            setattr(matrix, f"A{i}{j}", value)
    return matrix


def material_frames(descriptor, lo, hi):
    frames = [tuple(tuple(row) for row in matrix) for matrix in descriptor.get("frames", [])]

    @cache
    def convert(key):
        if not key:
            return None, lo, hi
        matrix = rigid_matrix(key)
        # Invert the rigid transform to cull against a box in cutter coordinates.
        invert = matrix.inverse()
        vertices = [invert.multVec(V(x, y, z))
                    for x in (lo[0], hi[0]) for y in (lo[1], hi[1]) for z in (lo[2], hi[2])]
        return matrix, [min(v[i] for v in vertices) for i in range(3)], [max(v[i] for v in vertices) for i in range(3)]

    def at(step):
        key = frames[int(step)] if frames else ()
        return key, *convert(key)

    return at


def table_inverse(q):
    return FC.Rotation(Z, -q[4]).multiply(FC.Rotation(V(1, 0, 0), -q[3]))


def crosses_blank(points, pad, lo, hi):
    return all(min(p[i] for p in points) - pad[i] < hi[i]
               and max(p[i] for p in points) + pad[i] > lo[i] for i in range(3))


def sphere_sweep(a, b, radius):
    d = b - a
    if d.Length < EPS:
        return [Part.makeSphere(radius, a)]
    return [Part.makeSphere(radius, a), Part.makeSphere(radius, b),
            Part.makeCylinder(radius, d.Length, a, d)]


def cylinder_sweep_volume(a, b, r, h):
    if r <= EPS or h <= EPS:
        return 0
    d = b - a
    return math.pi * r**2 * (h + abs(d.z)) + 2 * r * h * math.hypot(d.x, d.y)


def sphere_sweep_volume(a, b, r):
    return math.pi * r**2 * (4 * r / 3 + (b - a).Length) if r > EPS else 0


def rotary_sweeps(a, b, tool, axes, lo, hi, tolerance, available, path_tolerance, fraction, extra=0):
    """Enclose the moving cutter between two unions of analytic solids."""
    r, h = tool["radius_mm"], tool["flute_mm"]
    ball = tool["shape"] == "ball"
    if ball and h < 2 * r:
        raise ValueError("ball sweep requires effective flute length at least the ball diameter")
    height = h - r if ball else h
    pivot = V(*axes["pivot_mm"])
    base = rigid_matrix(axes["base"])
    base_origin = base.multVec(V())
    delta = [v - u for u, v in zip(a, b)]
    da, dc = (math.radians(abs(value)) for value in delta[3:])
    turn = da + dc
    distance = V(*delta[:3]).Length
    if not ball:
        inverse_base = base.inverse()
        corners = [inverse_base.multVec(V(x, y, z)) - pivot
                   for x in (lo[0], hi[0]) for y in (lo[1], hi[1]) for z in (lo[2], hi[2])]
        ends = [(table_inverse(q).inverted(), q[2]) for q in (a, b)]
        zmax = max(rotation.multVec(p).z + pivot.z - tip_z
                   for rotation, tip_z in ends for p in corners)
        # A projected stock corner can rise above its two endpoint heights
        # by at most the chord bound. Keep one sweep tolerance above stock
        # so the lower envelope can still cover its entire cutting height.
        clipped = zmax + max(p.Length for p in corners) * turn**2 / 8 + path_tolerance + tolerance
        if clipped <= 0:
            return [], [], 0, 0, 0
        height = min(height, clipped)
    offset = Z * r if ball else V()
    arm = max((V(*q[:3]) + offset - pivot).Length for q in (a, b))
    # The joint-linear inverse-rotation trajectory has second derivative at
    # most arm*turn² + 2*turn*distance. Its chord error shrinks quadratically.
    chord = (arm * turn**2 + 2 * turn * distance) / 8
    # A cylinder is axisymmetric. C rotates its axis only when A is tilted.
    max_tilt = min(1, abs(math.sin(math.radians((a[3] + b[3]) / 2))) + da / 2)
    skew = math.hypot(height, r) * (da + dc * max_tilt) / 2
    numeric_pad = 1e-7 + path_tolerance
    budget = tolerance - numeric_pad
    if budget <= 0:
        raise ValueError("rotary sweep tolerance must exceed the NC replay error")
    count = max(1, math.ceil((skew + math.sqrt(skew**2 + 4 * budget * chord)) / (2 * budget)))
    completed = math.ceil(fraction * count)
    if completed > available:
        raise ValueError("rotary solid sweep exceeds subdivision budget; increase sweep tolerance or select an earlier step")
    sphere_error = chord / count**2 + numeric_pad + extra
    error = sphere_error + skew / count
    inner, outer = [], []
    seen_heads = set()
    allowance = 0.0

    def joint(t):
        return [u + d * t for u, d in zip(a, delta)]

    def center(q):
        return pivot + table_inverse(q).multVec(V(*q[:3]) + offset - pivot)

    p0 = center(a)
    for j in range(completed):
        full_end = center(joint((j + 1) / count))
        progress = min(1, fraction * count - j)
        p1 = full_end if progress == 1 else p0 + (full_end - p0) * progress
        q = joint((j + .5) / count)
        rotation = table_inverse(q)
        normal = rotation.multVec(Z)
        world = [base.multVec(p) for p in (p0, p1)]
        cylinder_points = world + [base.multVec(p + normal * height) for p in (p0, p1)]
        axis = base.multVec(normal) - base_origin
        pad = [(r + error) * math.sqrt(max(0, 1 - axis[i]**2)) + error * abs(axis[i]) for i in range(3)]
        if crosses_blank(cylinder_points, pad, lo, hi):
            local = rotation.inverted()
            u, v = (local.multVec(p - pivot) + pivot for p in (p0, p1))
            placement = FC.Placement(pivot - rotation.multVec(pivot), rotation)
            matrix = base.multiply(placement.toMatrix())
            allowance += cylinder_sweep_volume(u, v, r + error, height + 2 * error)
            allowance -= cylinder_sweep_volume(u, v, r - error, height - 2 * error)
            for solids, pad in ((inner, -error), (outer, error)):
                if r + pad > EPS and height + 2 * pad > EPS:
                    shift = Z * pad
                    if ball:
                        sweeps = flat_sweep(u - shift, v - shift, r + pad, height + 2 * pad)
                    else:
                        sweeps = [closed_flat_sweep(u - shift, v - shift, r + pad, height + 2 * pad)]
                    solids.extend(s.transformShape(matrix, True) or s for s in sweeps)
        if ball and crosses_blank(world, [r + sphere_error] * 3, lo, hi):
            key = tuple(tuple(p[i] for i in range(3)) for p in world)
            if key not in seen_heads:
                seen_heads.add(key)
                allowance += sphere_sweep_volume(*world, r + sphere_error)
                allowance -= sphere_sweep_volume(*world, r - sphere_error)
                for solids, pad in ((inner, -sphere_error), (outer, sphere_error)):
                    if r + pad > EPS:
                        solids.extend(sphere_sweep(*world, r + pad))
        p0 = p1
    return inner, outer, error, completed, max(0, allowance)


def checked_cut(stock, tools, before, volume_tolerance):
    try:
        result = stock.cut(tuple(tools))
        if not result.isNull() and result.isValid() and volume(result) <= before + volume_tolerance:
            return result
    except (ValueError, RuntimeError, Part.OCCError):
        pass
    return None


def incremental_cut(stock, tools, before, volume_tolerance):
    if not tools:
        return stock
    result = checked_cut(stock, tools, before, volume_tolerance)
    if result is not None or len(tools) == 1:
        return result
    # The difference by a union also equals the sequence of differences.
    # Retry one operand at a time if their mutual seams made the batch fail.
    for tool in tools:
        stock = checked_cut(stock, [tool], volume(stock), volume_tolerance)
        if stock is None:
            return None
    return stock


def run(d, tmp):
    last = int(d["last_step"])
    step = d["step"]
    tol = d["display_mm"]
    sweep_mm = d.get("sweep_mm", 0.05)
    if (
        isinstance(step, bool)
        or not isinstance(step, (int, float))
        or not 0 <= step <= last
    ):
        raise ValueError("invalid trace step")
    if (
        not isinstance(tol, (int, float))
        or not math.isfinite(tol)
        or not 0.001 <= tol <= 2
    ):
        raise ValueError("display chord tolerance must be between 0.001 and 2 mm")
    if (isinstance(sweep_mm, bool) or not isinstance(sweep_mm, (int, float))
            or not 0.001 <= sweep_mm <= 1):
        raise ValueError("rotary sweep tolerance must be between 0.001 and 1 mm")
    lo, hi = d["bounds_mm"]
    frame_at = material_frames(d, lo, hi)
    blank = Part.makeBox(*(b - a for a, b in zip(lo, hi)), V(*lo))
    blank_volume = volume(blank)
    volume_tolerance = max(1e-8, blank_volume * 1e-8)
    stock = blank
    # A programmed pass can expose several successive sets of faces.
    # Keep the pass for inspection and the actual removal order for colouring.
    owners = [(-1, -1)] * len(stock.Faces)
    cut_index = -1
    contacts = []
    prior_sweeps = []
    outer_batches = []
    shell_volume = 0.0
    error = 0.0
    subdivisions = 0
    visited = set()
    for idx, n, owner, a, b, cutting, fraction, margin in trim_segments(d, step, sweep_mm):
        tool = d["tools"][int(n)]
        r = tool["radius_mm"]
        h = tool["flute_mm"]
        rotary = len(a) == 5
        before = volume(stock)
        if rotary:
            axes = d["rotary_axes"][int(n)]
            args = (a, b, tool, axes, lo, hi, sweep_mm, 4096 - subdivisions, margin, fraction)
            tools, outer, bound, count, allowance = rotary_sweeps(*args)
            next_stock = incremental_cut(stock, tools, before, volume_tolerance)
            if next_stock is None and bound + 1e-7 < sweep_mm:
                # Move the two envelopes away from coincident seams while
                # staying within the requested spatial error budget.
                spare = sweep_mm - bound
                for share in (0.25, 0.5, 0.9):
                    tools, outer, bound, count, allowance = rotary_sweeps(*args, spare * share)
                    next_stock = incremental_cut(stock, tools, before, volume_tolerance)
                    if next_stock is not None:
                        break
            if outer:
                outer_batches.append(outer)
                shell_volume += allowance + volume_tolerance
            subdivisions += count
            error = max(error, bound)
        else:
            frame, matrix, local_lo, local_hi = frame_at(idx)
            if min(a[2], b[2]) >= local_hi[2] or max(a[2], b[2]) + h <= local_lo[2]:
                continue
            arc = cutting and "arc_center" in tool and a[2] == b[2] and a[:2] != b[:2]
            if not arc and any(
                min(a[k], b[k]) - r >= local_hi[k] or max(a[k], b[k]) + r <= local_lo[k] for k in (0, 1)
            ):
                continue
            if "neck_diameter_mm" in tool:
                # The neck must fit the stock actually left by the opening pass.
                neck = closed_flat_sweep(V(*a)+Z*h, V(*b)+Z*h,
                                         tool["neck_diameter_mm"]/2, tool["stickout_mm"]-h)
                if matrix is not None:
                    neck = neck.transformShape(matrix, True) or neck
                if volume(stock.common(neck)) > volume_tolerance:
                    raise ValueError(f"T-slot neck intersects remaining stock at trace step {idx}")
            key = (tool["shape"], r, h, tool["angle_deg"], tool.get("corner_radius_mm"),
                   tool.get("tip_radius_mm"), tool.get("end_radius_mm"),
                   tuple(tuple(section) for section in tool.get("sections", ())),
                   tuple(tool["arc_center"]) if arc else (), frame,
                   *sorted([tuple(a), tuple(b)]))
            if key in visited:
                continue
            visited.add(key)
            tools = cutter(V(*a), V(*b), tool, arc)
            if matrix is not None:
                tools = [solid.transformShape(matrix, True) or solid for solid in tools]
            next_stock = incremental_cut(stock, tools, before, volume_tolerance)
        if not tools:
            continue
        if next_stock is None:
            # Coincident seams can invalidate an incremental cut. Splitting the
            # original blank against all sweeps gives the same set difference.
            next_stock = blank.cut(tuple(prior_sweeps + tools))
        if next_stock.isNull() or not next_stock.isValid():
            raise ValueError(f"invalid Boolean result at trace step {idx}")
        removed = before - volume(next_stock)
        if removed < -volume_tolerance:
            raise ValueError(f"Boolean increased stock at trace step {idx}")
        # Re-cutting an existing boundary can change OCCT mass integration
        # slightly. Keep the previous stock if the reported change is negative.
        if removed <= 1e-10:
            continue
        cut_index += 1
        prior_sweeps.extend(tools)
        if not rotary:
            outer_batches.append(tools)
        if not cutting:
            contacts.append(idx)
        previous = list(zip(stock.Faces, owners))
        identities = {}
        for face, tag in previous:
            identities.setdefault(face.hashCode(), []).append((face, tag))
        colored = [(face, tag, face.BoundBox) for face, tag in previous]
        owners = []
        for f in next_stock.Faces:
            old = next((tag for face, tag in identities.get(f.hashCode(), ()) if f.isSame(face)), None)
            if old is None:
                # A cut may trim an older face without changing its supporting surface.
                bounds = f.BoundBox
                for face, tag, box in colored:
                    if box.intersect(bounds) and f.common(face).Area >= f.Area * (1 - 1e-7):
                        old = tag
                        break
            owners.append((int(owner), cut_index) if old is None else old)
        stock = next_stock
        if not stock.Solids:
            break
    target, state = target_shape(d.get("cad", {}), d["setup"], tmp)
    faces = []
    ntri = 0
    for i, (f, (owner, cut)) in enumerate(zip(stock.Faces, owners)):
        triangles = preview(f, tol)
        ntri += len(triangles)
        if ntri > 200000:
            raise ValueError("display mesh too large; increase display chord tolerance")
        color = (
            [146, 159, 161]
            if cut < 0
            else [
                round(v * 255)
                for v in colorsys.hsv_to_rgb((0.08 + cut * 0.381966) % 1, 0.60, 0.95)
            ]
        )
        faces.append(
            dict(
                id=f"Face{i + 1}",
                surface=f.Surface.TypeId,
                triangles_mm=triangles,
                rgb=color,
                pass_index=owner,
                cut_index=cut,
            )
        )
    result = dict(
        kernel="Open CASCADE B-rep",
        step=step,
        last_step=last,
        bounds_mm=d["bounds_mm"],
        bounds_source=d["bounds_source"],
        stock_mm3=blank_volume,
        remaining_mm3=volume(stock),
        removed_mm3=blank_volume - volume(stock),
        passes=d["passes"],
        positioning_contact_steps=contacts,
        target_status=state,
        display_mm=tol,
        faces=faces,
    )
    bound_stock = stock
    extra_volume = 0
    if subdivisions or any(len(row[3]) == 5 for row in d["segments"]):
        lower = result["removed_mm3"]
        upper = lower
        bounds_method = "solid_difference"
        if shell_volume and stock.Solids:
            bound_stock = blank
            for batch in outer_batches:
                bound_stock = incremental_cut(bound_stock, batch, volume(bound_stock), volume_tolerance)
                if bound_stock is None or not bound_stock.Solids:
                    break
            if bound_stock is None or volume(bound_stock) > result["remaining_mm3"] + volume_tolerance:
                # The excess of a union of outer sweeps over the paired inner
                # union is bounded by the sum of the individual shell volumes.
                bound_stock = stock
                extra_volume = min(result["remaining_mm3"], shell_volume)
                upper = lower + extra_volume
                bounds_method = "analytic_shell_volume"
            else:
                upper = blank_volume - volume(bound_stock)
        result["rotary_sweep"] = dict(tolerance_mm=sweep_mm, error_mm=error,
                                     removed_mm3_range=[lower, max(lower, upper)], subdivisions=subdivisions,
                                     bounds_method=bounds_method)
    if step == 0:
        # The viewer needs the sequence only once, including air cuts and repeats.
        samples = []
        for idx, n, owner, a, b, cutting in d["segments"]:
            if not cutting or (len(a) == 3 and min(a[2], b[2]) >= frame_at(idx)[3][2]):
                continue
            length = max(abs(q - p) for p, q in zip(a[:3], b[:3]))
            turning = sum(abs(q - p) for p, q in zip(a[3:], b[3:]))
            count = min(8, max(1, math.ceil(max(turning / 5, length / max(1, d["tools"][int(n)]["radius_mm"])))))
            samples.extend(idx - 1 + j / count for j in range(1, count + 1))
        result["playback_steps"] = samples
    if target is not None:
        excess = stock.cut(target)
        missing = target.cut(stock)
        target_in_blank = volume(blank.common(target))
        result.update(
            residual_mm3=volume(excess),
            missing_mm3=volume(missing),
            gouge_mm3=max(0, target_in_blank - volume(stock.common(target))),
            residual_triangles=preview(excess, tol),
            missing_triangles=preview(missing, tol),
        )
        if "rotary_sweep" in result:
            if extra_volume:
                min_excess = max(0, result["residual_mm3"] - extra_volume)
                max_missing = min(volume(target), result["missing_mm3"] + extra_volume)
                max_gouge = min(target_in_blank, result["gouge_mm3"] + extra_volume)
            else:
                min_excess = volume(bound_stock.cut(target)) if bound_stock is not stock else result["residual_mm3"]
                max_missing = volume(target.cut(bound_stock)) if bound_stock is not stock else result["missing_mm3"]
                max_gouge = max(0, target_in_blank - volume(bound_stock.common(target))) if bound_stock is not stock else result["gouge_mm3"]
            result["rotary_sweep"].update(
                residual_mm3_range=[min(min_excess, result["residual_mm3"]), result["residual_mm3"]],
                missing_mm3_range=[result["missing_mm3"], max(max_missing, result["missing_mm3"])],
                gouge_mm3_range=[result["gouge_mm3"], max(max_gouge, result["gouge_mm3"])],
            )
    return result


if __name__ == "__main__":
    tmp = Path(sys.argv[1])
    (tmp / "result.json").write_text(
        json.dumps(
            run(json.load(sys.stdin), tmp), allow_nan=False, separators=(",", ":")
        )
    )
