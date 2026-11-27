"""Fixed-axis entry, exit and descent geometry in setup coordinates."""

from math import acos, ceil, cos, hypot, pi, radians, sin, tan
from .recipes import require
from .regions import prepare_region, retained_spans, local_point


def heading(ctx, settings, tangent):
    if ctx.getv(settings, "direction", "tangent") == "angle":
        angle = radians(ctx.getv(settings, "angle_deg", 0))
        return [cos(angle), sin(angle)]
    return tangent


def arc_steps(radius, angle, tol):
    return max(1, ceil(abs(angle) / min(pi / 6, 2 * acos(1 - min(0.5, tol / radius)))))


def arc_point(anchor, u, sign, radius, angle, z):
    cx = anchor[0] - sign * radius * u[1]
    cy = anchor[1] + sign * radius * u[0]
    dx = anchor[0] - cx
    dy = anchor[1] - cy
    return [
        cx + dx * cos(angle) - dy * sin(angle),
        cy + dx * sin(angle) + dy * cos(angle),
        z,
    ]


def lead_points(ctx, cfg, anchor, tangent, incoming, tol):
    mode = ctx.getv(cfg, "mode", "none")
    if mode == "none":
        return [anchor]
    u = heading(ctx, cfg, tangent)
    if mode == "line":
        length = ctx.getv(cfg, "distance_mm", 2)
        sign = -1 if incoming else 1
        end = [
            anchor[0] + sign * length * u[0],
            anchor[1] + sign * length * u[1],
            anchor[2],
        ]
        return [end, anchor] if incoming else [anchor, end]
    sign = 1 if ctx.getv(cfg, "rotation", "ccw") == "ccw" else -1
    angle = sign * radians(ctx.getv(cfg, "sweep_deg", 90))
    radius = ctx.getv(cfg, "radius_mm", 2)
    n = arc_steps(radius, angle, tol)
    out = []
    for i in ctx.steps(n + 1):
        if (incoming and i == n) or (not incoming and i == 0):
            out.append(anchor)
        else:
            t = angle * (i / n - (1 if incoming else 0))
            out.append(arc_point(anchor, u, sign, radius, t, anchor[2]))
    return out


def descent_points(ctx, cfg, end, tangent, safe, tol):
    u = heading(ctx, cfg, tangent)
    top = min(
        safe,
        max(
            end[2],
            ctx.getv(cfg, "stock_top_mm", 0) + ctx.getv(cfg, "approach_gap_mm", 1),
        ),
    )
    dz = top - end[2]
    mode = ctx.getv(cfg, "mode", "vertical")
    if mode == "vertical" or dz < 1e-10:
        return [[end[0], end[1], top], end]
    if mode == "ramp":
        run = dz / tan(radians(ctx.getv(cfg, "ramp_angle_deg", 5)))
        return [[end[0] - run * u[0], end[1] - run * u[1], top], end]
    sign = 1 if ctx.getv(cfg, "rotation", "ccw") == "ccw" else -1
    radius = ctx.getv(cfg, "radius_mm", 2)
    pitch = ctx.getv(cfg, "pitch_mm", 1)
    angle = sign * 2 * pi * dz / pitch
    n = arc_steps(radius, angle, tol)
    require(n <= 20000, "helix exceeds entry point budget")
    out = []
    for i in ctx.steps(n):
        out.append(
            arc_point(end, u, sign, radius, angle * (i / n - 1), top - dz * i / n)
        )
    out.append(end)
    return out


def check_link(ctx, region, a, b, margin):
    # Only material feed strokes are confined. Above-stock positioning may cross the limit.
    if region != None:
        if hypot(b[0] - a[0], b[1] - a[1]) < 1e-12:
            spans = retained_spans(ctx, region, a, [a[0] + 1, a[1], a[2]], margin)
            require(
                len(spans) > 0 and spans[0][0] < 1e-9,
                "entry or exit exceeds machining region",
            )
        else:
            spans = retained_spans(ctx, region, a, b, margin)
            require(
                len(spans) == 1 and spans[0][0] < 1e-9 and spans[0][1] > 1 - 1e-9,
                "entry or exit exceeds machining region",
            )


def link_move(q, kind, path, role, feed):
    return {
        "kind": kind,
        "path": path,
        "xyz": q,
        "segment_role": role,
        "feed_mm_min": feed,
    }


def apply_links(ctx, part, op, setup, tool, plan):
    cfg = op["links"]
    inc = ctx.getv(cfg, "lead_in", {})
    out = ctx.getv(cfg, "lead_out", {})
    plunge = ctx.getv(cfg, "plunge", {})
    tol = ctx.getv(cfg, "chord_mm", 0.01)
    src = plan["moves"]
    job = op["job"]
    blank = ctx.getv(part, "inspection_stock", {})
    stock_top = ctx.getv(blank, "max_mm", [0, 0, 0])[2]
    safe = stock_top + ctx.getv(plunge, "approach_gap_mm", 1)
    for i in ctx.steps(len(src)):
        safe = max(safe, src[i]["xyz"][2])
    faces = ctx.getv(ctx.getv(part, "cad", {}), "faces", [])
    for i in ctx.steps(len(faces)):
        tris = faces[i]["triangles_mm"]
        for j in ctx.steps(len(tris)):
            for k in ctx.steps(3):
                z = local_point(tris[j][k], setup)[2]
                stock_top = max(z, stock_top)
                safe = max(safe, z + job["parameters"]["safe"])
    top = ctx.getv(plunge, "stock_top_mm", stock_top)
    plunge = ctx.overlay(plunge, {"stock_top_mm": top})
    safe = max(safe, top + ctx.getv(plunge, "approach_gap_mm", 1))
    region = None
    margin = 0
    reg = ctx.getv(op, "machining_region", None)
    if reg != None:
        region = prepare_region(ctx, part, op, setup)
        margin = ctx.getv(reg, "clearance_mm", 0) + 0.0000002
        if ctx.getv(reg, "tool_reference", "envelope") == "envelope":
            margin = margin + tool["diameter_mm"] / 2
    result = []
    idx = 1
    path = 0
    while idx < len(src):
        if src[idx]["kind"] != "cut":
            idx = idx + 1
        else:
            begin = idx
            start = src[begin - 1]["xyz"]
            t0 = []
            t1 = []
            while idx < len(src) and src[idx]["kind"] == "cut":
                a = src[idx - 1]["xyz"]
                b = src[idx]["xyz"]
                length = hypot(b[0] - a[0], b[1] - a[1])
                if length > 1e-12:
                    t1 = [(b[0] - a[0]) / length, (b[1] - a[1]) / length]
                    if len(t0) == 0:
                        t0 = t1
                idx = idx + 1
            require(
                len(t0) > 0, "entry settings need a milling stroke with an XY direction"
            )
            end = src[idx - 1]["xyz"]
            entry = lead_points(ctx, inc, start, t0, True, tol)
            exit_points = lead_points(ctx, out, end, t1, False, tol)
            down = descent_points(ctx, plunge, entry[0], t0, safe, tol)
            first = down[0]
            result.append(
                {"kind": "rapid", "path": path, "xyz": [first[0], first[1], safe]}
            )
            if first[2] < safe:
                result.append({"kind": "rapid", "path": path, "xyz": first})
            for j in ctx.steps(len(down) - 1):
                check_link(ctx, region, down[j], down[j + 1], margin)
                result.append(
                    link_move(
                        down[j + 1],
                        "entry",
                        path,
                        "plunge",
                        ctx.getv(plunge, "feed_mm_min", job["entry_feed_mm_min"]),
                    )
                )
            for j in ctx.steps(len(entry) - 1):
                check_link(ctx, region, entry[j], entry[j + 1], margin)
                result.append(
                    link_move(
                        entry[j + 1],
                        "entry",
                        path,
                        "lead_in",
                        ctx.getv(inc, "feed_mm_min", job["entry_feed_mm_min"]),
                    )
                )
            for j in ctx.steps(idx - begin):
                result.append(ctx.overlay(src[begin + j], {"path": path}))
            for j in ctx.steps(len(exit_points) - 1):
                check_link(ctx, region, exit_points[j], exit_points[j + 1], margin)
                result.append(
                    link_move(
                        exit_points[j + 1],
                        "cut",
                        path,
                        "lead_out",
                        ctx.getv(out, "feed_mm_min", job["feed_mm_min"]),
                    )
                )
            last = exit_points[-1]
            result.append(
                {"kind": "retract", "path": path, "xyz": [last[0], last[1], safe]}
            )
            path = path + 1
            require(len(result) <= 40000, "entry and exit exceed toolpath budget")
    require(len(result) > 0, "entry settings require cutting strokes")
    return ctx.overlay(plan, {"moves": result})
