"""Vertical ball-end drop cutter over triangle faces, edges and vertices."""

import json
import math
from importlib.resources import files
from jsonschema import Draft202012Validator
from . import fixture

SCHEMA = json.loads(files("axiscam").joinpath("surface.schema.json").read_text(encoding="utf-8"))
EPS = 1e-10
MAX_MOVES = 30000
MAX_PAIRS = 2_000_000


def contact(x, y, tri, r, flat=False):
    """Highest touching ball centre or flat disk plane at a prescribed XY."""
    a, b, c = tri
    best = -math.inf
    # The extrema on each clipped 3D edge include its two endpoints.
    for u, v in ((a, b), (b, c), (c, a)):
        dx, dy, dz = (v[k] - u[k] for k in range(3))
        length = math.hypot(dx, dy)
        if not length:
            d2 = (x - u[0]) ** 2 + (y - u[1]) ** 2
            if d2 <= r * r + EPS:
                lift = 0 if flat else math.sqrt(max(0, r * r - d2))
                best = max(best, max(u[2], v[2]) + lift)
            continue
        ux, uy = dx / length, dy / length
        along = (x - u[0]) * ux + (y - u[1]) * uy
        cross = (x - u[0]) * uy - (y - u[1]) * ux
        h2 = r * r - cross * cross
        if h2 < -EPS:
            continue
        half = math.sqrt(max(0, h2))
        lo, hi = max(0, along - half), min(length, along + half)
        if lo > hi + EPS:
            continue
        if flat:
            best = max(best, u[2] + (hi if dz >= 0 else lo) * dz / length)
            continue
        s = min(hi, max(lo, along + half * dz / math.hypot(length, dz)))
        best = max(
            best, u[2] + s * dz / length + math.sqrt(max(0, h2 - (s - along) ** 2))
        )
    u = [b[k] - a[k] for k in range(3)]
    v = [c[k] - a[k] for k in range(3)]
    nx, ny, nz = (
        u[1] * v[2] - u[2] * v[1],
        u[2] * v[0] - u[0] * v[2],
        u[0] * v[1] - u[1] * v[0],
    )
    if nz:
        norm = math.copysign((math.hypot(nx, ny) or 1) if flat else math.hypot(nx, ny, nz), nz)
        qx, qy = x - r * nx / norm - a[0], y - r * ny / norm - a[1]
        t = (qx * v[1] - qy * v[0]) / nz
        s = (u[0] * qy - u[1] * qx) / nz
        if min(t, s, 1 - t - s) >= -1e-12:
            best = max(best, a[2] + t * u[2] + s * v[2] + (0 if flat else r * nz / norm))
    return best


def projected_interval(tri, y):
    a, b, c = tri
    if (b[0] - a[0]) * (c[1] - a[1]) == (b[1] - a[1]) * (c[0] - a[0]):
        return None
    hits = []
    for a, b in zip(tri, tri[1:] + tri[:1]):
        if a[1] == y:
            hits.append(a[0])
        if min(a[1], b[1]) < y < max(a[1], b[1]):
            hits.append(a[0] + (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]))
    if len(hits) >= 2 and max(hits) > min(hits) + EPS:
        return min(hits), max(hits)


def prism_faces(tri, delta):
    """Boundary of triangle swept opposite to the cutter segment."""
    far = [tuple(p[k] - delta[k] for k in range(3)) for p in tri]
    yield tri
    yield far
    for i in range(3):
        j = (i + 1) % 3
        yield tri[i], tri[j], far[j]
        yield tri[i], far[j], far[i]


def plan(job):
    json.dumps(job, allow_nan=False)
    err = next(Draft202012Validator(SCHEMA).iter_errors(job), None)
    if err:
        raise ValueError(f"{err.json_path}: {err.message}")
    triangles = job["triangles_mm"]
    swap = job.get("scan_axis") == "Y"
    if swap:
        triangles = [[[y, x, z] for x, y, z in f] for f in triangles]
    zmin = min(p[2] for tri in triangles for p in tri)
    if job.get("stock_bottom_mm", zmin) > zmin:
        raise ValueError("stock bottom above model")
    ymin = min(p[1] for tri in triangles for p in tri)
    ymax = max(p[1] for tri in triangles for p in tri)
    zmax = max(p[2] for tri in triangles for p in tri)
    radius = job["ball_diameter_mm"] / 2
    if job["stock_top_mm"] < zmax or job["stepover_mm"] > 2 * radius:
        raise ValueError("stock top below model or stepover exceeds diameter")
    # Reserve a 1 micron positional margin for the metric XYZ post (0.001 mm lattice).
    reach = radius + job["allowance_mm"] + 0.001
    safe = job["stock_top_mm"] + job["allowance_mm"] + job["clearance_mm"] + 0.001
    rows = max(1, math.ceil((ymax - ymin) / job["stepover_mm"]))
    if (rows + 1) * len(triangles) > MAX_PAIRS:
        raise ValueError("surface workload exceeds limit")
    boxes = [
        (
            min(p[0] for p in f),
            max(p[0] for p in f),
            min(p[1] for p in f),
            max(p[1] for p in f),
            f,
        )
        for f in triangles
    ]
    moves = []
    strokes = 0
    checks = 0
    max_lift = 0.0
    ys = {ymin + (ymax - ymin) * row / rows for row in range(rows)} | {ymax}
    # A narrow island can lie entirely between two nominal raster rows.
    dy = (ymax - ymin) / rows
    for _, _, lo, hi, f in boxes:
        if not dy or hi <= lo:
            continue
        first = min(rows, max(0, math.ceil((lo - ymin) / dy)))
        first_y = ymax if first == rows else ymin + first * dy
        if first_y >= hi or (first_y == lo and first_y + dy >= hi):
            last_y = ymax if first + 1 == rows else ymin + (first + 1) * dy
            if not projected_interval(f, first_y) and not projected_interval(f, last_y):
                ys.add((lo + hi) / 2)
    if len(ys) * len(boxes) > MAX_PAIRS:
        raise ValueError("surface workload exceeds limit")
    for row, y in enumerate(sorted(ys)):
        band = [(lo, hi, f) for lo, hi, b, t, f in boxes if b - reach <= y <= t + reach]
        spans = sorted(
            span for _, _, f in band if (span := projected_interval(f, y)) is not None
        )
        joined = []
        for lo, hi in spans:
            if joined and lo <= joined[-1][1] + EPS:
                joined[-1][1] = max(joined[-1][1], hi)
            else:
                joined.append([lo, hi])
        for lo, hi in reversed(joined) if row % 2 else joined:
            n = max(1, math.ceil((hi - lo) / job["step_mm"]))
            checks += (2 * n + 1) * len(band)
            if checks > MAX_PAIRS or len(moves) + n + 3 > MAX_MOVES:
                raise ValueError("surface workload exceeds limit")
            pts = []
            for j in range(n + 1):
                t = (n - j if row % 2 else j) / n
                x = lo + (hi - lo) * t
                z = max(
                    (
                        contact(x, y, f, reach)
                        for a, b, f in band
                        if a - reach <= x <= b + reach
                    ),
                    default=-math.inf,
                )
                if not math.isfinite(z):
                    raise ValueError("unable to resolve surface contact")
                pts.append([x, y, z - radius])
            lift = [0.0] * (n + 1)
            for j, (p, q) in enumerate(zip(pts, pts[1:])):
                delta = [v - u for u, v in zip(p, q)]
                xmin, xmax = sorted((p[0], q[0]))
                for a, b, f in band:
                    if a > xmax + reach or b < xmin - reach:
                        continue
                    need = (
                        max(
                            contact(p[0], p[1], face, reach)
                            for face in prism_faces(f, delta)
                        )
                        - radius
                        - p[2]
                    )
                    lift[j] = max(lift[j], need)
                    lift[j + 1] = max(lift[j + 1], need)
            max_lift = max(max_lift, max(lift))
            for p, extra in zip(pts, lift):
                p[2] += extra
            # A sharp narrow peak can raise an endpoint above the nominal stock top.
            moves.append(dict(kind="rapid", xyz=[*pts[0][:2], safe], path=strokes))
            for j, p in enumerate(pts):
                moves.append(dict(kind="cut" if j else "entry", xyz=p, path=strokes))
            moves.append(dict(kind="retract", xyz=[*pts[-1][:2], safe], path=strokes))
            strokes += 1
    if not strokes:
        raise ValueError("model has no machinable XY area")
    safe = max(
        safe,
        max(m["xyz"][2] for m in moves if m["kind"] in ("cut", "entry"))
        + job["clearance_mm"],
    )
    for m in moves:
        if m["kind"] in ("rapid", "retract"):
            m["xyz"][2] = safe
    if swap:
        for m in moves:
            m["xyz"][0], m["xyz"][1] = m["xyz"][1], m["xyz"][0]
    layers = 1
    if "stepdown_mm" in job:
        minimum = min(m["xyz"][2] for m in moves)
        layers = max(1, math.ceil((job["stock_top_mm"] - minimum) / job["stepdown_mm"]))
        if layers * len(moves) > MAX_MOVES:
            raise ValueError("layered toolpath exceeds move limit")
        base = moves
        moves = []
        for layer in range(layers):
            floor = job["stock_top_mm"] - (layer + 1) * job["stepdown_mm"]
            for m in base:
                x, y, z = m["xyz"]
                moves.append(
                    dict(
                        kind=m["kind"],
                        path=layer * strokes + m["path"],
                        xyz=[x, y, max(z, floor)],
                    )
                )
    return dict(
        moves=moves,
        fixture_hits=fixture.inspect(job, moves),
        stroke_count=strokes * layers,
        layer_count=layers,
        clearance_z_mm=safe,
        max_segment_lift_mm=max_lift,
        verification="mesh_ball_swept_envelope",
    )
