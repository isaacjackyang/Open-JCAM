"""Sampled ball-tip material removal in a three-dimensional workpiece grid."""

import math
from .table import solve


def simulate(motion):
    samples = solve(motion)["samples"]
    if "stock" not in motion:
        raise ValueError("solid stock required")
    return sweep(motion["stock"], samples, motion["poses"])


def sweep(stock, samples, poses):
    origin = stock["origin_mm"]
    n = [math.ceil(v / stock["pitch_mm"]) for v in stock["size_mm"]]
    if math.prod(n) > 1_000_000:
        raise ValueError("solid grid exceeds one million cells")
    pitch = [v / count for v, count in zip(stock["size_mm"], n)]
    r = stock["ball_diameter_mm"] / 2
    removed = set()
    interference = set()
    visits = 0
    a = None
    for s in samples:
        b = [tip + r * axis for tip, axis in zip(s["tip_mm"], s["axis"])]
        first = a is None
        if first:
            a = b
        cut = poses[s["pose"]]["kind"] == "cut"
        intervals = [
            range(
                max(0, math.floor((min(u, v) - r - o) / d)),
                min(count, math.ceil((max(u, v) + r - o) / d)),
            )
            for u, v, o, d, count in zip(a, b, origin, pitch, n)
        ]
        visits += math.prod(len(q) for q in intervals)
        if visits > 5_000_000:
            raise ValueError("solid sweep workload exceeds limit")
        direction = [v - u for v, u in zip(b, a)]
        length2 = sum(v * v for v in direction)
        for k in intervals[2]:
            z = origin[2] + (k + 0.5) * pitch[2] - a[2]
            for j in intervals[1]:
                y = origin[1] + (j + 0.5) * pitch[1] - a[1]
                for i in intervals[0]:
                    cell = (k * n[1] + j) * n[0] + i
                    if cell in removed:
                        continue
                    x = origin[0] + (i + 0.5) * pitch[0] - a[0]
                    t = (
                        0
                        if length2 == 0
                        else max(
                            0,
                            min(
                                1,
                                (x * direction[0] + y * direction[1] + z * direction[2])
                                / length2,
                            ),
                        )
                    )
                    if (
                        sum((q - t * v) ** 2 for q, v in zip((x, y, z), direction))
                        <= r * r + 1e-12
                    ):
                        if cut:
                            removed.add(cell)
                        else:
                            interference.add(s["pose"])
        a = b
    return {
        "dimensions": n,
        "cell_mm": pitch,
        "origin_mm": origin,
        "removed": sorted(removed),
        "removed_mm3": len(removed) * math.prod(pitch),
        "position_contact_poses": sorted(interference),
        "verification": "sampled_ball_only",
    }
