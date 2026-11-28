"""Continuous enclosure checks for a vertical ball mill and cylindrical tool assembly."""

import math


def interval(a, b, lo, hi):
    if a == b:
        return (0.0, 1.0) if lo <= a <= hi else None
    u, v = sorted(((lo - a) / (b - a), (hi - a) / (b - a)))
    return (max(0.0, u), min(1.0, v)) if max(0.0, u) <= min(1.0, v) else None


def distance2(a, b, lo, hi, t0, t1):
    # Between crossings of box planes the squared distance is a single quadratic.
    d = [y - x for x, y in zip(a, b)]
    ts = [t0, t1]
    for x, v, l, h in zip(a, d, lo, hi):
        if v:
            ts.extend(t for edge in (l, h) if t0 < (t := (edge - x) / v) < t1)
    ts.sort()
    best = math.inf
    for left, right in zip(ts, ts[1:]):
        mid = (left + right) / 2
        num = den = 0.0
        for x, v, l, h in zip(a, d, lo, hi):
            p = x + mid * v
            if p < l or p > h:
                edge = l if p < l else h
                num += (x - edge) * v
                den += v * v
        t = left if den == 0 else min(right, max(left, -num / den))
        best = min(
            best,
            sum(
                max(l - (x + t * v), 0.0, (x + t * v) - h) ** 2
                for x, v, l, h in zip(a, d, lo, hi)
            ),
        )
    return best


def holder_bands(tool):
    from .flow_recipes import holder_sections
    from .methods import Context
    return holder_sections(Context(), tool)


def inspect(job, moves):
    fixtures = job.get("fixtures", [])
    tool = job.get("tool_assembly")
    radius = job["ball_diameter_mm"] / 2
    if tool and tool["stickout_mm"] < radius:
        raise ValueError("stickout shorter than ball radius")
    bands = holder_bands(tool) if tool else []
    if not fixtures:
        return []
    if not tool:
        raise ValueError("fixtures require full tool assembly dimensions")
    if len({f["id"] for f in fixtures}) != len(fixtures) or any(
        any(l >= h for l, h in zip(f["min_mm"], f["max_mm"])) for f in fixtures
    ):
        raise ValueError("invalid fixture identifiers or bounds")
    if len(fixtures) * len(moves) > 1_000_000:
        raise ValueError("fixture sweep workload exceeds limit")
    # Enclose coordinate rounding in the metric NC post.
    fixtures=[{**f,"min_mm":[v-.0005 for v in f["min_mm"]],"max_mm":[v+.0005 for v in f["max_mm"]]} for f in fixtures]
    envelopes = [("ball",radius,radius,radius), ("shank",radius,radius,tool["stickout_mm"])]
    envelopes.extend(("holder",r,lo,hi) for lo,hi,r in bands)
    hits = []
    reported = set()
    for i, m in enumerate(moves):
        a, b = moves[max(0, i - 1)]["xyz"], m["xyz"]
        for f in fixtures:
            lo, hi = f["min_mm"], f["max_mm"]
            for part, r, z0, z1 in envelopes:
                key = (f["id"], part)
                if key in reported:
                    continue
                if part == "ball":
                    u, v = [*a[:2], a[2] + r], [*b[:2], b[2] + r]
                    gap = distance2(u, v, lo, hi, 0.0, 1.0)
                else:
                    span = interval(a[2], b[2], lo[2] - z1, hi[2] - z0)
                    if span is None:
                        continue
                    gap = distance2(a[:2], b[:2], lo[:2], hi[:2], *span)
                if gap <= r * r + 1e-10:
                    hits.append(
                        dict(
                            fixture=f["id"],
                            component=part,
                            move_index=i,
                            path=m["path"],
                            kind=m["kind"],
                        )
                    )
                    reported.add(key)
    return hits
