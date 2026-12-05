"""Independent top-surface comparison on a cell-centred stock heightfield."""

import math
from . import surface


def simulate(job):
    plan = surface.plan(job)
    moves = plan["moves"]
    tri = job["triangles_mm"]
    xmin, ymin, zmin = [min(p[k] for t in tri for p in t) for k in range(3)]
    xmax, ymax = [max(p[k] for t in tri for p in t) for k in range(2)]
    top = job["stock_top_mm"]
    bottom = job.get("stock_bottom_mm", zmin)
    pitch = job.get("audit_pitch_mm", max(xmax - xmin, ymax - ymin) / 100)
    nx, ny = (
        max(1, math.ceil((xmax - xmin) / pitch)),
        max(1, math.ceil((ymax - ymin) / pitch)),
    )
    if nx * ny > 250000:
        raise ValueError("surface audit grid exceeds 250000 cells")
    dx, dy = (xmax - xmin) / nx, (ymax - ymin) / ny
    actual = [top] * (nx * ny)
    target = [None] * (nx * ny)
    visits = 0

    def cells(lo, hi, low, high):
        nonlocal visits
        xx = range(
            max(0, math.floor((lo - xmin) / dx)), min(nx, math.ceil((hi - xmin) / dx))
        )
        yy = range(
            max(0, math.floor((low - ymin) / dy)),
            min(ny, math.ceil((high - ymin) / dy)),
        )
        visits += len(xx) * len(yy)
        if visits > 8_000_000:
            raise ValueError("surface audit workload exceeds limit")
        for j in yy:
            for i in xx:
                yield j * nx + i, xmin + (i + 0.5) * dx, ymin + (j + 0.5) * dy

    for a, b, c in tri:
        u = [k - l for k, l in zip(b, a)]
        v = [k - l for k, l in zip(c, a)]
        det = u[0] * v[1] - u[1] * v[0]
        if not det:
            continue
        for cell, x, y in cells(
            min(a[0], b[0], c[0]),
            max(a[0], b[0], c[0]),
            min(a[1], b[1], c[1]),
            max(a[1], b[1], c[1]),
        ):
            s = ((x - a[0]) * v[1] - (y - a[1]) * v[0]) / det
            t = (u[0] * (y - a[1]) - u[1] * (x - a[0])) / det
            if min(s, t, 1 - s - t) >= -1e-12:
                z = a[2] + s * u[2] + t * v[2]
                target[cell] = z if target[cell] is None else max(target[cell], z)
    r = job["ball_diameter_mm"] / 2
    for left, right in zip(moves, moves[1:]):
        if right["kind"] not in ("cut", "entry"):
            continue
        x, y, z = left["xyz"]
        u, v, w = right["xyz"]
        length = math.hypot(u - x, v - y)
        dz = w - z
        for cell, cx, cy in cells(
            min(x, u) - r, max(x, u) + r, min(y, v) - r, max(y, v) + r
        ):
            if length:
                ux, uy = (u - x) / length, (v - y) / length
                along, off = (
                    (cx - x) * ux + (cy - y) * uy,
                    (cx - x) * uy - (cy - y) * ux,
                )
                h2 = r * r - off * off
                if h2 < 0:
                    continue
                half = math.sqrt(h2)
                lo, hi = max(0, along - half), min(length, along + half)
                if lo > hi:
                    continue
                s = min(hi, max(lo, along - half * dz / math.hypot(length, dz)))
                cut_z = (
                    z + s * dz / length + r - math.sqrt(max(0, h2 - (s - along) ** 2))
                )
            else:
                h2 = r * r - (cx - x) ** 2 - (cy - y) ** 2
                if h2 < 0:
                    continue
                cut_z = min(z, w) + r - math.sqrt(h2)
            actual[cell] = max(bottom, min(actual[cell], cut_z))
    dev = [a - b for a, b in zip(actual, target) if b is not None]
    if not dev:
        raise ValueError("audit grid misses target; decrease pitch")
    return dict(
        fixture_hits=plan["fixture_hits"],
        dimensions=[nx, ny],
        origin_xy_mm=[xmin, ymin],
        cell_mm=[dx, dy],
        stock_z_mm=actual,
        target_z_mm=target,
        removed_mm3=math.fsum(top - a for a in actual) * dx * dy,
        max_gouge_mm=max(0, -min(dev)),
        max_remaining_mm=max(0, max(dev)),
        compared_cells=len(dev),
        verification="sampled_surface_stock",
    )
