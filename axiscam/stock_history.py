"""Cell-centred top-surface removal events, in machine-trace order."""

from math import ceil, cos, floor, hypot, radians, sin, sqrt, tan
from . import parts
from .replay_geometry import stock_geometry, playback_segments


def history(request):
    part = request.get("project", request)
    plan = parts.plan(part)
    d = stock_geometry(parts.Context(), part, plan["operations"], plan["trace"])
    d.pop("rotary_axes")
    if request.get("playback") is True:
        d["segments"] = playback_segments(parts.Context(), d["segments"], d["shapes"])
    # Retry the same sweeps on a coarser grid only for automatic spacing.
    try:
        return _sample(d.copy())
    except ValueError as error:
        if "pitch_mm" in part.get("inspection_stock", {}) or not str(error).endswith("increase grid pitch"):
            raise
    lo, hi = d["bounds_mm"]
    w, h = hi[0] - lo[0], hi[1] - lo[1]
    pitch = max(0.01, max(w, h) / 128)
    nx, ny = ceil(w / pitch), ceil(h / pitch)
    d.update(nx=nx, ny=ny, cell_mm=[w / nx, h / ny])
    return _sample(d)


def _sample(d):
    lo, hi = d["bounds_mm"]
    nx, ny = d["nx"], d["ny"]
    dx, dy = d["cell_mm"]
    actual = [hi[2]] * (nx * ny)
    nominal = [None] * (nx * ny)
    visits = 0

    def cells(x0, y0, x1, y1):
        nonlocal visits
        xs = range(max(0, floor((x0 - lo[0]) / dx)), min(nx, ceil((x1 - lo[0]) / dx)))
        ys = range(max(0, floor((y0 - lo[1]) / dy)), min(ny, ceil((y1 - lo[1]) / dy)))
        visits += len(xs) * len(ys)
        if visits > 15000000:
            raise ValueError("material replay workload exceeded; increase grid pitch")
        for j in ys:
            for i in xs:
                yield j * nx + i, lo[0] + (i + 0.5) * dx, lo[1] + (j + 0.5) * dy

    tris = d.pop("triangles")
    grid = d.pop("grid")
    cell = d.pop("grid_cell")
    if tris:
        for a, b, c in tris:
            ux, uy, uz = [q - p for p, q in zip(a, b)]
            vx, vy, vz = [q - p for p, q in zip(a, c)]
            det = ux * vy - uy * vx
            if abs(det) < 1e-12:
                continue
            for i, x, y in cells(
                min(a[0], b[0], c[0]),
                min(a[1], b[1], c[1]),
                max(a[0], b[0], c[0]),
                max(a[1], b[1], c[1]),
            ):
                u = ((x - a[0]) * vy - (y - a[1]) * vx) / det
                v = (ux * (y - a[1]) - uy * (x - a[0])) / det
                if min(u, v, 1 - u - v) >= -1e-10:
                    z = a[2] + u * uz + v * vz
                    nominal[i] = z if nominal[i] is None else max(nominal[i], z)
    elif grid:
        for i, x, y in cells(0, 0, len(grid[0]) * cell, len(grid) * cell):
            gx, gy = floor(x / cell), floor(y / cell)
            if 0 <= gy < len(grid) and 0 <= gx < len(grid[gy]):
                nominal[i] = grid[gy][gx]
    frames = []
    contacts = []
    updates = 0
    shapes = d.pop("shapes")
    segments = d.pop("segments")
    for step, n, owner, a, b, cutting in segments:
        if min(a[2], b[2]) >= hi[2]:
            continue
        shape = shapes[n]
        r = shape["radius_mm"]
        kind = shape["shape"]
        if kind == "v":
            half_angle = radians(shape["angle_deg"]/2)
            nose = shape["tip_radius_mm"]
            tangent = nose*cos(half_angle)
            shift = nose*(1/sin(half_angle)-1)
            cot = 1/tan(half_angle)
        vx, vy, vz = [q - p for p, q in zip(a, b)]
        length = hypot(vx, vy)
        if kind == "drill" and length > 1e-9 and cutting:
            raise ValueError("drill replay requires axial feed")
        slope = 1 / tan(radians(shape["angle_deg"] / 2)) if kind == "drill" else 0
        change = []
        for i, x, y in cells(
            min(a[0], b[0]) - r,
            min(a[1], b[1]) - r,
            max(a[0], b[0]) + r,
            max(a[1], b[1]) + r,
        ):
            px = x - a[0]
            py = y - a[1]
            along = (px * vx + py * vy) / length if length else 0
            off = (px * vy - py * vx) / length if length else hypot(px, py)
            h2 = r * r - off * off
            if h2 < 0:
                continue
            half = sqrt(h2)
            start = max(0, along - half)
            end = min(length, along + half)
            if start > end:
                continue
            if kind == "ball":
                s = along - half * vz / hypot(length, vz) if length else 0
            elif kind in ("bull","v"):
                corner = shape.get("corner_radius_mm", 0)
                s = along
                if length and vz:
                    # Convex radial profile plus a linear ramp: bisect its derivative.
                    left, right = start, end
                    for _ in range(36):
                        mid = (left+right)/2
                        dist = hypot(off, mid-along)
                        q = max(0, dist - (r-corner))
                        if kind == "v":
                            grad = dist/sqrt(max(1e-30,nose*nose-dist*dist)) if dist < tangent else cot
                        else:
                            grad = q/sqrt(max(1e-30,corner*corner-q*q))
                        if vz*dist + length*grad*(mid-along) < 0 or (dist == 0 and vz < 0):
                            left = mid
                        else:
                            right = mid
                    s = (left+right)/2
            elif kind == "drill":
                # Minimise the moving cone at a fixed XY grid centre.
                grad = vz / length if length else 0
                s = (
                    along - abs(off) * grad / sqrt(slope * slope - grad * grad)
                    if abs(grad) < slope
                    else start
                    if grad >= 0
                    else end
                )
            else:
                s = start if vz >= 0 else end
            s = max(start, min(end, s))
            tip = a[2] + s * vz / length if length else min(a[2], b[2])
            if kind == "ball":
                tip += r - sqrt(max(0, h2 - (s - along) ** 2))
            if kind == "bull":
                q = max(0, hypot(off,s-along) - (r-corner))
                tip += corner - sqrt(max(0, corner*corner-q*q))
            if kind == "v":
                rho = hypot(off,s-along)
                tip += nose-sqrt(max(0,nose*nose-rho*rho)) if rho <= tangent else rho*cot-shift
            if kind == "drill":
                tip += slope * hypot(off, s - along)
            z = max(lo[2], tip)
            if z < actual[i] - 1e-9:
                change.extend([i, z])
                actual[i] = z
        if change:
            updates += len(change) // 2
            if updates > 800000:
                raise ValueError(
                    "material replay exceeds update budget; increase grid pitch"
                )
            frames.append([step, owner, change])
            if not cutting:
                contacts.append(step)
    return d | {
        "target_z_mm": nominal,
        "target_source": "step" if tris else "operation_grid" if grid else "none",
        "frames": frames,
        "positioning_contact_steps": contacts,
    }
