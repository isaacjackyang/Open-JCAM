"""Cutting direction for milling toolpaths: climb, conventional or zigzag.

Row-based recipes handle zigzag and its connecting moves in their local
workplane. This post-pass handles other direction changes for 3-axis milling.
The spindle turns clockwise (M3), so climb milling keeps the
material on the right of the direction of travel, and conventional milling on
the left.

A pass is one ``entry`` move and the ``cut`` moves after it. Passes are only
turned around, never changed in shape:

* closed loops at one height reverse in place. The material side comes from the
  next or previous loop at the same height (clearing outward or inward), else
  from the ``offset`` parameter of profiles, else from loops at other heights
  (a part that widens downward has its material inside), else outside;
* open passes at one height, and every pass of a surface finishing method, use
  the side on which the next pass (else the previous one) lies as the uncut side;
* zigzag alternates the direction of consecutive open passes.

Passes that ramp in height outside the surface finishing methods, vertical
moves, arcs and passes without a positioning rapid and a retract stay as
planned. The Rust core (rust/src/direction.rs) implements the same steps.
"""

import math

EPS = 1e-6


def area(pts):
    total = 0.0
    for k in range(len(pts) - 1):
        total += pts[k][0] * pts[k + 1][1] - pts[k + 1][0] * pts[k][1]
    return total / 2


def inside(pt, poly):
    """Even-odd test of a point against a closed polyline."""
    hit = False
    for k in range(len(poly) - 1):
        a = poly[k]
        b = poly[k + 1]
        if (a[1] > pt[1]) != (b[1] > pt[1]):
            x = a[0] + (pt[1] - a[1]) * (b[0] - a[0]) / (b[1] - a[1])
            if pt[0] < x:
                hit = not hit
    return hit


def passes(moves):
    out = []
    i = 0
    n = len(moves)
    while i < n:
        if moves[i]["kind"] != "entry":
            i += 1
            continue
        j = i + 1
        while j < n and moves[j]["kind"] == "cut":
            j += 1
        span = moves[i:j]
        pts = [m["xyz"] for m in span]
        plain = all(set(m) <= {"kind", "xyz", "path"} for m in span)
        travel = 0.0
        for k in range(len(pts) - 1):
            travel += math.hypot(pts[k + 1][0] - pts[k][0], pts[k + 1][1] - pts[k][1])
        zs = [p[2] for p in pts]
        flat = max(zs) - min(zs) <= EPS
        closed = (
            flat
            and len(pts) >= 4
            and abs(pts[0][0] - pts[-1][0]) <= EPS
            and abs(pts[0][1] - pts[-1][1]) <= EPS
        )
        out.append(
            {
                "first": i,
                "last": j - 1,
                "pts": pts,
                "usable": plain and travel > EPS,
                "flat": flat,
                "closed": closed,
                "z": sum(zs) / len(zs),
                "center": [sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts)],
            }
        )
        i = j
    return out


def loop_inside(loops, k, offset):
    """Whether the material of closed pass k lies inside the loop."""
    me = loops[k]
    same = [q for q in range(len(loops)) if q != k and loops[q]["closed"] and abs(loops[q]["z"] - me["z"]) <= EPS]
    later = [q for q in same if q > k]
    earlier = [q for q in same if q < k]
    if later:
        other = loops[later[0]]["pts"]
        if inside(me["pts"][0], other):
            return False
        if inside(other[0], me["pts"]):
            return True
    if earlier:
        other = loops[earlier[-1]]["pts"]
        if inside(other[0], me["pts"]):
            return False
        if inside(me["pts"][0], other):
            return True
    if offset == "outside":
        return True
    if offset == "inside":
        return False
    levels = [q for q in range(len(loops)) if q != k and loops[q]["closed"] and abs(loops[q]["z"] - me["z"]) > EPS]
    if levels:
        after = [q for q in levels if q > k]
        other = loops[after[0] if after else levels[-1]]
        low, high = (me, other) if me["z"] < other["z"] else (other, me)
        if inside(high["pts"][0], low["pts"]):
            return True
        if inside(low["pts"][0], high["pts"]):
            return False
    return False


def neighbor(found, k, surface, d):
    """Side of the next comparable open pass, else of the previous one.

    Returns +1 when the uncut material lies to the left of direction d, -1 when
    to the right and 0 when no pass decides it. Passes in line with this one
    (spans of the same row) do not decide a side, so the search goes on.
    """
    me = found[k]

    def side(q):
        o = found[q]
        if not (o["usable"] and not o["closed"] and (o["flat"] or surface)):
            return 0
        if not surface and abs(o["z"] - me["z"]) > EPS:
            return 0
        v = [o["center"][0] - me["center"][0], o["center"][1] - me["center"][1]]
        s = d[0] * v[1] - d[1] * v[0]
        return 0 if abs(s) <= EPS else (1 if s > 0 else -1)

    for q in range(k + 1, len(found)):
        s = side(q)
        if s:
            return s
    for q in range(k - 1, -1, -1):
        s = side(q)
        if s:
            return -s
    return 0


def can_turn(moves, p):
    if p["closed"]:
        return True
    first = p["first"]
    last = p["last"]
    return (
        first > 0
        and moves[first - 1]["kind"] == "rapid"
        and last + 1 < len(moves)
        and moves[last + 1]["kind"] == "retract"
    )


def turn(moves, p):
    """Reverse pass p in place, moving its positioning rapid and retract along."""
    first = p["first"]
    last = p["last"]
    pts = list(reversed(p["pts"]))
    if not p["closed"]:
        before = moves[first - 1]["xyz"]
        after = moves[last + 1]["xyz"]
        moves[first - 1]["xyz"] = [pts[0][0], pts[0][1], before[2]]
        moves[last + 1]["xyz"] = [pts[-1][0], pts[-1][1], after[2]]
    for k, q in enumerate(pts):
        moves[first + k]["kind"] = "entry" if k == 0 else "cut"
        moves[first + k]["xyz"] = list(q)


def applies(method):
    from .methods import CATALOG

    spec = CATALOG["methods"].get(method)
    return (
        spec is not None
        and spec["axes"] == "XYZ"
        and spec["family"] != 2
        and method not in CATALOG["cut_direction"]["exempt"]
    )


def apply(result, job):
    mode = job.get("cut_direction", "planned")
    if mode == "planned" or result.get("cut_direction") == mode or not applies(job.get("method")):
        return result
    from .methods import CATALOG

    moves = result["moves"]
    surface = CATALOG["methods"][job["method"]]["family"] == 4
    offset = job.get("parameters", {}).get("offset")
    found = passes(moves)
    want_right = mode == "climb"
    flips = []
    previous = None
    for k, p in enumerate(found):
        flip = False
        if not p["usable"] or not (p["flat"] or surface) or not can_turn(moves, p):
            if not p["closed"] and p["usable"]:
                previous = [p["pts"][-1][0] - p["pts"][0][0], p["pts"][-1][1] - p["pts"][0][1]]
            flips.append(False)
            continue
        pts = p["pts"]
        if p["closed"]:
            if mode == "zigzag":
                flips.append(False)
                continue
            a = area(pts)
            if abs(a) <= EPS:
                flips.append(False)
                continue
            material_inside = loop_inside(found, k, offset)
            flip = (a > 0) != (want_right != material_inside)
        else:
            d = [pts[-1][0] - pts[0][0], pts[-1][1] - pts[0][1]]
            if mode == "zigzag":
                if previous is not None:
                    flip = d[0] * previous[0] + d[1] * previous[1] > 0
                previous = [-d[0], -d[1]] if flip else d
            else:
                left = neighbor(found, k, surface, d)
                if left:
                    flip = (left > 0) == want_right
        flips.append(flip)
    count = 0
    for p, flip in zip(found, flips):
        if flip:
            turn(moves, p)
            count += 1
    result["cut_direction"] = mode
    result["reversed_passes"] = count
    return result
