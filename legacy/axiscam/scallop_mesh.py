"""Verify the specified normal scallop ceiling on every target facet."""

import math
from . import geodesic, methods


def covers(tri, segments, r, budget, depth=0):
    eligible = []
    for a, b in segments:
        budget[0] -= 1
        if budget[0] < 0:
            raise ValueError("scallop verification budget exceeded")
        if any(
            max(p[k] for p in tri) < min(a[k], b[k]) - r
            or min(p[k] for p in tri) > max(a[k], b[k]) + r
            for k in range(3)
        ):
            continue
        eligible.append((a, b))
        delta = [v - u for u, v in zip(a, b)]
        dd = sum(x * x for x in delta)

        def inside(p):
            t = (
                max(0, min(1, sum((v - u) * d for v, u, d in zip(p, a, delta)) / dd))
                if dd
                else 0
            )
            return (
                sum((v - u - t * d) ** 2 for v, u, d in zip(p, a, delta))
                <= (r - 0.001) ** 2
            )

        # A segment swept by a ball is convex. Containment of the three
        # corners certifies the entire subtriangle, including its interior.
        if all(inside(p) for p in tri):
            return True
    if not eligible or depth == 9:
        return False
    a, b, c = tri
    ab, bc, ca = [
        [0.5 * (u + v) for u, v in zip(x, y)] for x, y in [(a, b), (b, c), (c, a)]
    ]
    return all(
        covers(face, eligible, r, budget, depth + 1)
        for face in [(a, ab, ca), (ab, b, bc), (ca, bc, c), (ab, bc, ca)]
    )


def plan(p):
    h = p["scallop"]
    r = p["dia"] / 2
    if not 0.001 < h < r:
        raise ValueError(
            "scallop must exceed NC margin and be smaller than ball radius"
        )
    step = 2 * math.sqrt(2 * r * (h - 0.001) - (h - 0.001) ** 2)
    for attempt in range(5):
        ctx = methods.Context()
        rep = geodesic.plan(ctx, p | {"surface_step": step})
        segments = [
            ([*a["xyz"][:2], a["xyz"][2] + r], [*b["xyz"][:2], b["xyz"][2] + r])
            for a, b in zip(ctx.moves, ctx.moves[1:])
            if b["kind"] == "cut"
        ]
        budget = [8000000]

        def certified(f):
            n = geodesic.normal(f)
            return covers(
                [[v + (p["allow"] + h) * d for v, d in zip(q, n)] for q in f],
                segments,
                r,
                budget,
            )

        if all(certified(f) for f in p["surface_mesh"]):
            return dict(
                method="mesh_scallop",
                machine="xyz",
                coordinates="XYZ",
                verification="facet_normal_scallop_bound",
                moves=ctx.moves,
                step_used_mm=step,
                scallop_bound_mm=h,
                **rep,
            )
        step *= 0.65
    raise ValueError("requested scallop could not be certified over entire patch")
