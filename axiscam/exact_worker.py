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
    if length < EPS:
        return [Part.makeCylinder(r, h + abs(d.z), a if a.z <= b.z else b)]
    # Extrude each leading face of the cylinder. Its convex sweep is the
    # initial solid plus the translated leading semicylinder and end cap.
    n = V(d.x / length, d.y / length, 0)
    side = V(-n.y, n.x, 0)
    flank = Part.Arc(a - side * r, a + n * r, a + side * r).toShape().extrude(Z * h)
    solids = [Part.makeCylinder(r, h, a), flank.extrude(d)]
    if abs(d.z) > EPS:
        solids.append(disk(r, a if d.z < 0 else a + Z * h).extrude(d))
    return solids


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


def cutter(a, b, tool, arc):
    r = tool["radius_mm"]
    h = tool["flute_mm"]
    d = b - a
    if arc:
        return arc_sweep(a, b, tool["arc_center"], r, h)
    if tool["shape"] == "flat":
        return flat_sweep(a, b, r, h)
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


def trim_segments(descriptor, step):
    # Native NC arcs are sampled in the machine trace. Join samples from the
    # same pass back onto their actual circle before building the B-rep.
    pending = None
    sweep = 0.0
    for idx, n, owner, a, b, cutting in descriptor["segments"]:
        if idx > math.ceil(step):
            break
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
            pending = [idx, n, owner, a, b, cutting]
            sweep = angle
        else:
            if pending:
                yield pending
            pending = None
            yield [idx, n, owner, a, b, cutting]
    if pending:
        yield pending


def material_frames(descriptor, lo, hi):
    frames = [tuple(tuple(row) for row in matrix) for matrix in descriptor.get("frames", [])]

    @cache
    def convert(key):
        if not key:
            return None, lo, hi
        matrix = FC.Matrix()
        for i, row in enumerate(key, 1):
            for j, value in enumerate(row, 1):
                setattr(matrix, f"A{i}{j}", value)
        # Invert the rigid transform to cull against a box in cutter coordinates.
        invert = matrix.inverse()
        vertices = [invert.multVec(V(x, y, z))
                    for x in (lo[0], hi[0]) for y in (lo[1], hi[1]) for z in (lo[2], hi[2])]
        return matrix, [min(v[i] for v in vertices) for i in range(3)], [max(v[i] for v in vertices) for i in range(3)]

    def at(step):
        key = frames[int(step)] if frames else ()
        return key, *convert(key)

    return at


def run(d, tmp):
    last = int(d["last_step"])
    step = d["step"]
    tol = d["display_mm"]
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
    lo, hi = d["bounds_mm"]
    frame_at = material_frames(d, lo, hi)
    blank = Part.makeBox(*(b - a for a, b in zip(lo, hi)), V(*lo))
    stock = blank
    owners = [-1] * len(stock.Faces)
    contacts = []
    prior_sweeps = []
    visited = set()
    for idx, n, owner, a, b, cutting in trim_segments(d, step):
        tool = d["tools"][int(n)]
        r = tool["radius_mm"]
        h = tool["flute_mm"]
        frame, matrix, local_lo, local_hi = frame_at(idx)
        if min(a[2], b[2]) >= local_hi[2] or max(a[2], b[2]) + h <= local_lo[2]:
            continue
        arc = cutting and "arc_center" in tool and a[2] == b[2] and a[:2] != b[:2]
        if not arc and any(
            min(a[k], b[k]) - r >= local_hi[k] or max(a[k], b[k]) + r <= local_lo[k] for k in (0, 1)
        ):
            continue
        key = (
            tool["shape"],
            r,
            h,
            tool["angle_deg"],
            tuple(tool["arc_center"]) if arc else (),
            frame,
            *sorted([tuple(a), tuple(b)]),
        )
        if key in visited:
            continue
        visited.add(key)
        tools = cutter(V(*a), V(*b), tool, arc)
        if matrix is not None:
            tools = [solid.transformShape(matrix, True) or solid for solid in tools]
        try:
            next_stock = stock.cut(tuple(tools))
            if next_stock.isNull() or not next_stock.isValid():
                raise ValueError("invalid incremental cut")
        except (ValueError, RuntimeError, Part.OCCError):
            # Coincident seams can invalidate an incremental cut. Splitting the
            # original blank against all sweeps gives the same set difference.
            next_stock = blank.cut(tuple(prior_sweeps + tools))
        if next_stock.isNull() or not next_stock.isValid():
            raise ValueError(f"invalid Boolean result at trace step {idx}")
        removed = volume(stock) - volume(next_stock)
        if removed < -1e-8:
            raise ValueError(f"Boolean increased stock at trace step {idx}")
        if removed <= 1e-10:
            continue
        prior_sweeps.extend(tools)
        if not cutting:
            contacts.append(idx)
        previous = list(zip(stock.Faces, owners))
        owners = []
        for f in next_stock.Faces:
            old = next((tag for face, tag in previous if f.isSame(face)), None)
            if old is None:
                # A cut may trim an older face without changing its supporting surface.
                for face, tag in previous:
                    if face.BoundBox.intersect(f.BoundBox) and f.common(
                        face
                    ).Area >= f.Area * (1 - 1e-7):
                        old = tag
                        break
            owners.append(int(owner) if old is None else old)
        stock = next_stock
        if not stock.Solids:
            break
    target, state = target_shape(d.get("cad", {}), d["setup"], tmp)
    faces = []
    ntri = 0
    for i, (f, owner) in enumerate(zip(stock.Faces, owners)):
        triangles = preview(f, tol)
        ntri += len(triangles)
        if ntri > 200000:
            raise ValueError("display mesh too large; increase display chord tolerance")
        color = (
            [146, 159, 161]
            if owner < 0
            else [
                round(v * 255)
                for v in colorsys.hsv_to_rgb((0.08 + owner * 0.381966) % 1, 0.60, 0.95)
            ]
        )
        faces.append(
            dict(
                id=f"Face{i + 1}",
                surface=f.Surface.TypeId,
                triangles_mm=triangles,
                rgb=color,
                pass_index=owner,
            )
        )
    result = dict(
        kernel="Open CASCADE B-rep",
        step=step,
        last_step=last,
        bounds_mm=d["bounds_mm"],
        bounds_source=d["bounds_source"],
        stock_mm3=volume(blank),
        remaining_mm3=volume(stock),
        removed_mm3=volume(blank) - volume(stock),
        passes=d["passes"],
        positioning_contact_steps=contacts,
        target_status=state,
        display_mm=tol,
        faces=faces,
    )
    if step == 0:
        # The viewer needs the sequence only once, including air cuts and repeats.
        samples = []
        for idx, n, owner, a, b, cutting in d["segments"]:
            if not cutting or min(a[2], b[2]) >= frame_at(idx)[3][2]:
                continue
            length = max(abs(q - p) for p, q in zip(a, b))
            count = min(8, max(1, math.ceil(length / max(1, d["tools"][int(n)]["radius_mm"]))))
            samples.extend(idx - 1 + j / count for j in range(1, count + 1))
        result["playback_steps"] = samples
    if target is not None:
        excess = stock.cut(target)
        missing = target.cut(stock)
        result.update(
            residual_mm3=volume(excess),
            missing_mm3=volume(missing),
            gouge_mm3=max(
                0, volume(blank.common(target)) - volume(stock.common(target))
            ),
            residual_triangles=preview(excess, tol),
            missing_triangles=preview(missing, tol),
        )
    return result


if __name__ == "__main__":
    tmp = Path(sys.argv[1])
    (tmp / "result.json").write_text(
        json.dumps(
            run(json.load(sys.stdin), tmp), allow_nan=False, separators=(",", ":")
        )
    )
