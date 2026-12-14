"""Upper bounds on remaining stock for flat and corner-radius end mills."""

import math
from . import methods


def simulate(job,result=None):
    if result is None:
        result=methods.plan(job)
    if job["method"] not in ("mesh_rough", "zrough", "rest_rough", "semi", "rest_flat"):
        raise ValueError(
            "height-grid stock simulation requires a height-grid operation"
        )
    p = job["parameters"]
    cell = p["cell"]
    origin = p.get("grid_origin_mm", [0, 0, 0])
    target = result.get("target_grid", p.get("top"))
    ny, nx = len(target), len(target[0])
    previous = p.get("stock_grid", [[0] * nx for _ in range(ny)])
    r = p["dia"] / 2
    corner = p.get("corner_radius_mm", 0)
    def relief(distance):
        q = max(0, distance - (r - corner))
        return corner - math.sqrt(max(0, corner*corner - q*q))
    div = min(10, max(4, math.ceil(2 * cell / r)))
    dx = cell / div
    nx2, ny2 = nx * div, ny * div
    stock = [previous[j // div][i // div] for j in range(ny2) for i in range(nx2)]
    bound = stock.copy()
    # For a whole square, enclose it in its circumcircle before testing the sweep.
    inner = r - math.sqrt(0.5) * dx
    visits = 0
    for a, b in zip(result["moves"], result["moves"][1:]):
        if b["kind"] not in ("entry", "cut"):
            continue
        x, y, z = (v - o for v, o in zip(a["xyz"], origin))
        u, v, w = (v - o for v, o in zip(b["xyz"], origin))
        du, dv = u - x, v - y
        length2 = du * du + dv * dv
        imin = max(0, math.floor((min(x, u) - r) / dx))
        imax = min(nx2, math.ceil((max(x, u) + r) / dx))
        jmin = max(0, math.floor((min(y, v) - r) / dx))
        jmax = min(ny2, math.ceil((max(y, v) + r) / dx))
        visits += max(0, imax - imin) * max(0, jmax - jmin)
        if visits > 6_000_000:
            raise ValueError("stock simulation workload exceeds budget")
        for j in range(jmin, jmax):
            for i in range(imin, imax):
                cx, cy = (i + 0.5) * dx - x, (j + 0.5) * dx - y
                t = max(0, min(1, (cx * du + cy * dv) / length2)) if length2 else 1
                d = math.hypot(cx - t * du, cy - t * dv)
                cut = z + (w - z) * t
                idx = j * nx2 + i
                if d <= r:
                    stock[idx] = min(stock[idx], cut + relief(d) if corner else cut)
                if d <= inner:
                    bound[idx] = min(bound[idx], cut + relief(d + (r - inner)) if corner else cut)
    certified = [
        [
            max(
                bound[(j * div + b) * nx2 + i * div + a]
                for a in range(div)
                for b in range(div)
            )
            for i in range(nx)
        ]
        for j in range(ny)
    ]
    before = sum(sum(row) for row in previous) * cell**2
    return dict(
        stock_grid=certified,
        removed_mm3=max(0, before - sum(stock) * dx * dx),
        dimensions=[nx2, ny2],
        cell_mm=dx,
        stock_z_mm=stock,
        verification="sampled_volume_conservative_cell_tops",
    )
