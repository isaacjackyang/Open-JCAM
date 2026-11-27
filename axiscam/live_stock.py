"""Cartesian cell-centre simulation in the rotating chuck frame, for XYZC live tools."""

from math import atan2, pi, cos, sin, radians, hypot, ceil, floor, tan
from . import flow_recipes as flow


def frame(source, dest):
    # Both setups express their origins and basis vectors in immutable CAD coordinates.
    a = source["model_axes"]
    b = dest["model_axes"]
    rotation = [[sum(u * v for u, v in zip(row, col)) for col in a] for row in b]
    offset = [
        sum(
            v * (x - y)
            for v, x, y in zip(row, source["model_origin_mm"], dest["model_origin_mm"])
        )
        for row in b
    ]
    return rotation, offset


def convert(transform, point, vector=False):
    rotation, offset = transform
    return [
        sum(a * b for a, b in zip(row, point)) + (0 if vector else offset[i])
        for i, row in enumerate(rotation)
    ]


def simulate(part, reports, turning, ctx):
    blank = part["machine"].get("turn_blank")
    if not blank or not turning or turning[-1]["state"] == "axisymmetric_stock":
        return None
    start = len(turning) - 1
    if reports[start]["plan"]["coordinates"] not in ("XYZC", "XZ_radius", "XZ+phase"):
        return None
    rad = blank["radius_mm"]
    nr = blank["radial_bins"]
    n = 2 * nr
    nz = blank["axial_bins"]
    if n * n * nz > 1500000:
        raise ValueError("live stock exceeds 1.5 million voxel budget")
    dx = rad / nr
    dz = blank["length_mm"] / nz
    steps = max(0.0001, min(dx, dz) * 0.45)
    xy = [(i + 0.5) * dx - rad for i in range(n)]
    rings = [int(hypot(x, y) / dx) for y in xy for x in xy]
    prior = turning[start - 1]["occupied"] if start else None
    data = bytearray(n * n * nz)
    for z in range(nz):
        for i, r in enumerate(rings):
            if r < nr and (
                prior[z][r] if prior else (r + 0.5) * dx >= blank["bore_mm"]
            ):
                data[z * n * n + i] = 1
    del turning[start:]
    budget = 0
    samples = 0
    setups = {s["id"]: s for s in part["setups"]}
    first = setups[reports[0]["setup"]]
    for op in reports[start:]:
        mode = op["plan"]["coordinates"]
        if mode not in ("XYZC", "XZ_radius", "XZ+phase"):
            turning.append(dict(id=op["id"], state="stock_tracking_stopped"))
            break
        removed = 0
        current = setups[op["setup"]]
        forward = frame(current, first)
        inverse = frame(first, current)
        same = op["setup"] == reports[0]["setup"]
        if mode in ("XZ_radius", "XZ+phase"):
            p = op["job"]["parameters"]
            threaded = mode == "XZ+phase"
            if threaded:
                tool = next(t for t in part["tools"] if t["id"] == op["tool"])
                tangent = tan(radians(tool.get("thread_angle_deg", 60) / 2))
                pitch = p["pitch"]
                advance = (
                    pitch * p["starts"] * (1 if p["hand"] == "right" else -1) / (2 * pi)
                )
            else:
                # An existing pilot bore belongs to the original stock, not to this cut.
                profile = flow.lathe_stock(
                    ctx,
                    blank | {"bore_mm": 0},
                    [],
                    op["plan"]["moves"],
                    op["job"]["method"],
                    p,
                )["occupied"]
            budget += len(data)
            if budget > 30000000:
                raise ValueError("live stock intersection budget exceeded")
            for i, full in enumerate(data):
                if not full:
                    continue
                point = [xy[i % n], xy[(i // n) % n], -(i // (n * n) + 0.5) * dz]
                x, y, z = point if same else convert(inverse, point)
                rr = hypot(x, y)
                if threaded:
                    phase = -z + atan2(y, x) * advance
                    valley = (
                        p["thread_depth"]
                        - abs(phase - pitch * floor(phase / pitch + 0.5)) / tangent
                    )
                    depth = (
                        p["radius"] - rr
                        if p["thread_side"] == "outside"
                        else rr - p["radius"]
                    )
                    hit = -p["turn_len"] <= z <= 0 and 0 <= depth <= valley
                else:
                    iz = floor(-z / dz)
                    ir = floor(rr / dx)
                    hit = 0 <= iz < nz and 0 <= ir < nr and not profile[iz][ir]
                if hit:
                    data[i] = 0
                    removed += 1
        else:
            tool = next(t for t in part["tools"] if t["id"] == op["tool"])
            radial = tool["role"] == "live_radial"
            tr = tool["diameter_mm"] / 2
            flute = tool["flute_mm"]
            angle = tool.get("point_angle_deg", 180)
            slope = 0 if angle == 180 else 1 / tan(radians(angle / 2))
            moves = op["plan"]["moves"]
            for a, b in zip(moves, moves[1:]):
                if b["kind"] not in ("entry", "cut"):
                    continue
                x, y, z = a["xyz"]
                vx, vy, vz = [q - p for p, q in zip(a["xyz"], b["xyz"])]
                th = radians(a["ac_deg"][1])
                dth = radians(b["ac_deg"][1] - a["ac_deg"][1])
                arm = max(hypot(x, y), hypot(x + vx, y + vy)) + flute + tr
                count = max(
                    1, ceil((hypot(hypot(vx, vy), vz) + abs(dth) * arm) / steps)
                )
                samples += count + 1
                if samples > 500000:
                    raise ValueError("live stock sweep sampling budget exceeded")
                for j in range(count + 1):
                    t = j / count
                    c = cos(th + t * dth)
                    s = sin(th + t * dth)
                    u = x + t * vx
                    v = y + t * vy
                    tip = [u * c + v * s, v * c - u * s, z + t * vz]
                    axis = [c, -s, 0] if radial else [0, 0, 1]
                    if not same:
                        tip = convert(forward, tip)
                        axis = convert(forward, axis, True)
                    end = [p + d * flute for p, d in zip(tip, axis)]
                    lo = [min(p, q) - tr for p, q in zip(tip, end)]
                    hi = [max(p, q) + tr for p, q in zip(tip, end)]
                    ix = max(0, ceil((lo[0] + rad) / dx - 0.5))
                    jx = min(n - 1, floor((hi[0] + rad) / dx - 0.5))
                    iy = max(0, ceil((lo[1] + rad) / dx - 0.5))
                    jy = min(n - 1, floor((hi[1] + rad) / dx - 0.5))
                    iz = max(0, ceil(-hi[2] / dz - 0.5))
                    jz = min(nz - 1, floor(-lo[2] / dz - 0.5))
                    budget += (
                        max(0, jx - ix + 1) * max(0, jy - iy + 1) * max(0, jz - iz + 1)
                    )
                    if budget > 30000000:
                        raise ValueError("live stock intersection budget exceeded")
                    for k in range(iz, jz + 1):
                        w = -(k + 0.5) * dz - tip[2]
                        for l in range(iy, jy + 1):
                            v = xy[l] - tip[1]
                            for m in range(ix, jx + 1):
                                i = (k * n + l) * n + m
                                if not data[i]:
                                    continue
                                u = xy[m] - tip[0]
                                h = u * axis[0] + v * axis[1] + w * axis[2]
                                d = max(0, u * u + v * v + w * w - h * h)
                                if (
                                    d <= tr * tr + 1e-10
                                    and h + 1e-10 >= slope * d**0.5
                                    and h <= flute + 1e-10
                                ):
                                    data[i] = 0
                                    removed += 1
        turning.append(
            dict(
                id=op["id"],
                state="sampled_chuck_voxels",
                removed_cells=removed,
                removed_mm3=removed * dx * dx * dz,
            )
        )
    # Row-major runs of occupied X indices, half-open and ordered by Z then Y.
    runs = []
    for begin in range(0, len(data), n):
        row = []
        i = 0
        while i < n:
            if not data[begin + i]:
                i += 1
                continue
            a = i
            while i < n and data[begin + i]:
                i += 1
            row.extend([a, i])
        runs.append(row)
    return dict(
        setup=first["id"],
        shape=[n, n, nz],
        xy_pitch_mm=dx,
        z_pitch_mm=dz,
        xy_min_mm=-rad,
        sample_spacing_mm=steps,
        rows=runs,
    )
