"""Clip fixed-axis milling strokes in the setup XY plane. Shared with the Rust VM."""

from math import hypot
from .recipes import (
    require,
    validate_ring,
    line_spans,
    facet_interval,
    cross2,
    edge_band,
)


def dot3(a, b):
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def local_point(q, setup):
    o = setup["model_origin_mm"]
    u = [q[0] - o[0], q[1] - o[1], q[2] - o[2]]
    axes = setup["model_axes"]
    return [dot3(u, axes[0]), dot3(u, axes[1]), dot3(u, axes[2])]


def step_chain(ctx, cad, ids, setup, at_zero):
    curves = []
    for i in ctx.steps(len(ids)):
        vertices = ctx.lookup(cad["edges"], ids[i])["points_mm"]
        pts = []
        for j in ctx.steps(len(vertices)):
            v = local_point(vertices[j], setup)
            require(
                not at_zero or abs(v[2]) < 0.00001,
                "selected pocket boundary must lie in setup Z0",
            )
            pts.append(v)
        require(len(pts) > 1, "degenerate STEP edge")
        curves.append(pts)
    path = []
    pending = []
    for i in ctx.steps(len(curves[0])):
        path.append(curves[0][i])
    for i in ctx.steps(len(curves) - 1):
        pending.append(i + 1)
    for i in ctx.steps(len(curves) - 1):
        # Extend the end first; an open chain may also grow at its start.
        joined = False
        for side in ctx.steps(2):
            if not joined:
                end = path[-1] if side == 0 else path[0]
                chosen = -1
                rev = False
                for j in ctx.steps(len(pending)):
                    row = curves[pending[j]]
                    a = row[0]
                    b = row[-1]
                    forward = (
                        hypot(a[0] - end[0], a[1] - end[1]) < 0.00001
                        and abs(a[2] - end[2]) < 0.00001
                    )
                    backward = (
                        hypot(b[0] - end[0], b[1] - end[1]) < 0.00001
                        and abs(b[2] - end[2]) < 0.00001
                    )
                    if forward or backward:
                        require(chosen == -1, "branched STEP boundary")
                        chosen = j
                        rev = backward
                if chosen >= 0:
                    joined = True
                    row = curves[pending[chosen]]
                    if side == 0:
                        for j in ctx.steps(len(row) - 1):
                            path.append(row[len(row) - 2 - j] if rev else row[j + 1])
                    else:
                        grown = []
                        for j in ctx.steps(len(row) - 1):
                            grown.append(row[j] if rev else row[len(row) - 1 - j])
                        for j in ctx.steps(len(path)):
                            grown.append(path[j])
                        path = grown
                    remaining = []
                    for j in ctx.steps(len(pending)):
                        if j != chosen:
                            remaining.append(pending[j])
                    pending = remaining
        require(joined, "disconnected STEP boundary")
    return path


def step_ring(ctx, cad, ids, setup, at_zero):
    path = step_chain(ctx, cad, ids, setup, at_zero)
    require(
        len(path) >= 4
        and abs(path[0][2] - path[-1][2]) < 0.00001
        and hypot(path[0][0] - path[-1][0], path[0][1] - path[-1][1]) < 0.00001,
        "open STEP boundary",
    )
    result = []
    for i in ctx.steps(len(path) - 1):
        result.append([path[i][0], path[i][1]])
    return result


def segment_coordinate(p, a, ux, uy):
    x = p[0] - a[0]
    y = p[1] - a[1]
    return [x * ux + y * uy, -x * uy + y * ux]


def lerp_xyz(a, b, t):
    return [
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t,
    ]


def straight_region(points):
    a = points[0]
    b = points[-1]
    length = hypot(b[0] - a[0], b[1] - a[1])
    require(length > 0.00001, "limit line has zero projected length")
    return [a, b]


def prepare_region(ctx, part, op, setup):
    region = op["machining_region"]
    source = region["source"]
    side = region["side"]
    half = side == "left" or side == "right"
    points = ctx.getv(region, "points_mm", [])
    ids = ctx.getv(region, "ids", [])
    tris = []
    boundary = []
    if source == "sketch":
        require(len(ids) == 0 and len(points) >= 2, "draw a machining limit first")
    else:
        cad = ctx.getv(part, "cad", {})
        require(
            not ctx.getv(region,"geometry_rebind_required",False)
            and len(points) == 0
            and len(ids) > 0
            and ctx.getv(cad, "sha256", "missing")
            == ctx.getv(region, "source_sha256", "")
            and ctx.getv(cad, "deflection_mm", -1)
            == ctx.getv(region, "source_deflection_mm", -2),
            "select the machining region again on the current STEP revision",
        )
        if source == "faces":
            require(not half, "a face region needs inside or outside")
            for i in ctx.steps(len(ids)):
                faces = ctx.lookup(cad["faces"], ids[i])["triangles_mm"]
                start = len(tris)
                for j in ctx.steps(len(faces)):
                    f = faces[j]
                    tri = [
                        local_point(f[0], setup),
                        local_point(f[1], setup),
                        local_point(f[2], setup),
                    ]
                    area = cross2(tri[0], tri[1], tri[2])
                    if abs(area) > 1e-10:
                        tris.append(tri if area > 0 else [tri[0], tri[2], tri[1]])
                require(
                    len(tris) > start, "selected face projects to a line in setup XY"
                )
            boundary = ctx.projected_outline(tris)
        elif half:
            require(len(ids) == 1, "select one straight STEP edge for a side limit")
            verts = ctx.lookup(cad["edges"], ids[0])["points_mm"]
            for j in ctx.steps(len(verts)):
                points.append(local_point(verts[j], setup))
            ends = straight_region(points)
            length = hypot(ends[1][0] - ends[0][0], ends[1][1] - ends[0][1])
            for j in ctx.steps(len(points)):
                require(
                    abs(cross2(ends[0], ends[1], points[j])) <= 1e-7 * length,
                    "side limit requires a straight projected edge",
                )
            points = ends
        else:
            points = step_ring(ctx, cad, ids, setup, False)
    if half:
        require(len(points) == 2, "draw two points for a directed line")
        points = straight_region(points)
    elif source != "faces":
        require(len(points) >= 3, "closed limit needs at least three vertices")
        validate_ring(ctx, points)
    return {"points": points, "triangles": tris, "outline": boundary, "side": side}


def retained_spans(ctx, region, a, b, margin):
    dx = b[0] - a[0]
    dy = b[1] - a[1]
    length = hypot(dx, dy)
    # Coincident XY is evaluated by the caller using a separate point query.
    ux = dx / length
    uy = dy / length
    ring = region["points"]
    side = region["side"]
    if side == "left" or side == "right":
        p = ring[0]
        q = ring[1]
        k = (1 if side == "left" else -1) / hypot(q[0] - p[0], q[1] - p[1])
        h0 = k * cross2(p, q, a) - margin
        h1 = k * cross2(p, q, b) - margin
        if h0 >= 0 and h1 >= 0:
            return [[0, 1]]
        if h0 < 0 and h1 < 0:
            return []
        t = h0 / (h0 - h1)
        return [[0, t]] if h0 >= 0 else [[t, 1]]
    wanted = []
    blocked = []
    if len(ring) > 0:
        poly = []
        for i in ctx.steps(len(ring)):
            poly.append(segment_coordinate(ring[i], a, ux, uy))
        scan = line_spans(ctx, poly, 0, margin)
        wanted = scan[0]
        blocked = scan[1]
    else:
        tris = region["triangles"]
        for i in ctx.steps(len(tris)):
            span = facet_interval(ctx, tris[i], a, b, 0, 0)
            if span[1] > span[0]:
                wanted.append([span[0] * length, span[1] * length])
        edges = region["outline"]
        for j in ctx.steps(len(edges)):
            e = edges[j]
            tube = edge_band(
                ctx,
                segment_coordinate(e[0], a, ux, uy),
                segment_coordinate(e[1], a, ux, uy),
                0,
                margin,
            )
            if len(tube) > 0:
                blocked.append(tube)
    if side == "outside":
        for i in ctx.steps(len(wanted)):
            blocked.append(wanted[i])
        wanted = [[0, length]]
    spans = ctx.spans(0, length, blocked, wanted)
    result = []
    for i in ctx.steps(len(spans)):
        result.append([spans[i][0] / length, spans[i][1] / length])
    return result


def clip_region(ctx, part, op, setup, tool, plan):
    reg = op["machining_region"]
    region = prepare_region(ctx, part, op, setup)
    # Covers final NC coordinate rounding as well as optional boundary stock.
    margin = ctx.getv(reg, "clearance_mm", 0) + 0.000001
    if ctx.getv(reg, "tool_reference", "envelope") == "envelope":
        margin = margin + tool["diameter_mm"] / 2
    moves = plan["moves"]
    safe = moves[0]["xyz"][2]
    for i in ctx.steps(len(moves)):
        safe = max(safe, moves[i]["xyz"][2])
    cad = ctx.getv(part, "cad", {})
    records = ctx.getv(cad, "faces", [])
    for i in ctx.steps(len(records)):
        faces = records[i]["triangles_mm"]
        for j in ctx.steps(len(faces)):
            for k in ctx.steps(3):
                safe = max(
                    safe,
                    local_point(faces[j][k], setup)[2]
                    + op["job"]["parameters"]["safe"],
                )
    last = []
    count = 0
    for i in ctx.steps(len(moves) - 1):
        m = moves[i + 1]
        if m["kind"] == "cut":
            a = moves[i]["xyz"]
            b = m["xyz"]
            dist = hypot(b[0] - a[0], b[1] - a[1])
            spans = []
            if dist > 1e-12:
                spans = retained_spans(ctx, region, a, b, margin)
            else:
                query = retained_spans(ctx, region, a, [a[0] + 1, a[1], a[2]], margin)
                if len(query) > 0 and query[0][0] == 0:
                    spans = [[0, 1]]
            for j in ctx.steps(len(spans)):
                span = spans[j]
                p = lerp_xyz(a, b, span[0])
                q = lerp_xyz(a, b, span[1])
                if (
                    len(last) == 0
                    or hypot(last[0] - p[0], last[1] - p[1]) > 1e-10
                    or abs(last[2] - p[2]) > 1e-10
                ):
                    if len(last) > 0:
                        ctx.move("retract", last[0], last[1], safe)
                    ctx.move("rapid", p[0], p[1], safe)
                    ctx.move("entry", p[0], p[1], p[2])
                ctx.move("cut", q[0], q[1], q[2])
                last = q
                count = count + 1
        elif len(last) > 0:
            ctx.move("retract", last[0], last[1], safe)
            last = []
    require(count > 0, "machining region contains no cutting strokes")
    if len(last) > 0:
        ctx.move("retract", last[0], last[1], safe)
    result = {
        "method": plan["method"],
        "machine": plan["machine"],
        "coordinates": "XYZ",
        "moves": ctx.take_moves(),
        "verification": "region_clipped_strokes",
    }
    grid = ctx.getv(plan, "target_grid", [])
    if len(grid) > 0:
        result = ctx.overlay(result, {"target_grid": grid})
    return result


def z_span(a, b, lo, hi):
    dz = b[2] - a[2]
    if abs(dz) < 1e-12:
        if a[2] >= lo - 1e-9 and a[2] <= hi + 1e-9:
            return [0, 1]
        return []
    t0 = (lo - a[2]) / dz
    t1 = (hi - a[2]) / dz
    start = max(0, min(t0, t1))
    stop = min(1, max(t0, t1))
    if stop - start > 1e-12:
        return [start, stop]
    return []


def same_point(a, b):
    return hypot(a[0] - b[0], a[1] - b[1]) <= 1e-10 and abs(a[2] - b[2]) <= 1e-10


def emit_feed(ctx, item):
    q = item[1]
    m = item[2]
    if item[4] and ctx.getv(m, "arc_end", None) != None:
        ctx.arc_move(q[0], q[1], q[2], m["arc_end"], m["arc_tolerance_mm"])
    else:
        ctx.move(m["kind"], q[0], q[1], q[2])
    return q[2]


def clip_z_range(ctx, op, plan):
    # Keep only feed moves inside the operation's Z range and send every link through
    # the safe plane. Heights are in the operation's setup frame. An entry is kept only
    # when the cut it leads into survives, so trimmed regions get no idle plunges.
    zr = ctx.getv(op, "z_range", {})
    top = ctx.getv(zr, "top_mm", 100000)
    bottom = ctx.getv(zr, "bottom_mm", -100000)
    require(top > bottom, "Z range top must be above its bottom")
    clamp = ctx.getv(zr, "bottom_mode", "trim") == "clamp"
    moves = plan["moves"]
    highest = moves[0]["xyz"][2]
    for i in ctx.steps(len(moves)):
        highest = max(highest, moves[i]["xyz"][2])
    plane = ctx.getv(op, "safe_plane_mm", -100000)
    safe = highest
    if plane > -100000:
        safe = plane
    last = []
    pend = []
    count = 0
    feed_top = -100000
    for i in ctx.steps(len(moves) - 1):
        m = moves[i + 1]
        span = []
        a = moves[i]["xyz"]
        b = m["xyz"]
        if m["kind"] == "cut" or m["kind"] == "entry":
            if clamp:
                a = [a[0], a[1], max(a[2], bottom)]
                b = [b[0], b[1], max(b[2], bottom)]
            span = z_span(a, b, bottom, top)
        if len(span) == 0:
            pend = []
            if len(last) > 0:
                ctx.move("retract", last[0], last[1], safe)
                last = []
        else:
            p = lerp_xyz(a, b, span[0])
            q = lerp_xyz(a, b, span[1])
            whole = span[0] == 0 and span[1] == 1 and abs(b[2] - m["xyz"][2]) < 1e-12
            item = [p, q, m, span[0] == 0, whole]
            follows = False
            if len(pend) > 0:
                follows = same_point(pend[len(pend) - 1][1], p)
            elif len(last) > 0:
                follows = same_point(last, p)
            if m["kind"] == "entry":
                if follows:
                    pend.append(item)
                else:
                    pend = [item]
            else:
                if len(pend) > 0 and not follows:
                    pend = []
                begin = p
                approach = False
                if len(pend) > 0:
                    begin = pend[0][0]
                    approach = pend[0][3]
                if len(last) == 0 or not same_point(last, begin):
                    if len(last) > 0:
                        ctx.move("retract", last[0], last[1], safe)
                    ctx.move("rapid", begin[0], begin[1], safe)
                    if begin[2] < safe:
                        if approach:
                            ctx.move("rapid", begin[0], begin[1], begin[2])
                        else:
                            ctx.move("entry", begin[0], begin[1], begin[2])
                    feed_top = max(feed_top, begin[2])
                for j in ctx.steps(len(pend)):
                    feed_top = max(feed_top, emit_feed(ctx, pend[j]))
                pend = []
                feed_top = max(feed_top, emit_feed(ctx, item))
                last = q
                count = count + 1
    require(count > 0, "Z range contains no cutting moves")
    require(safe >= feed_top, "safe plane is below the machining height")
    if len(last) > 0:
        ctx.move("retract", last[0], last[1], safe)
    result = {
        "method": plan["method"],
        "machine": plan["machine"],
        "coordinates": "XYZ",
        "moves": ctx.take_moves(),
        "verification": "z_range_clipped_strokes",
    }
    grid = ctx.getv(plan, "target_grid", [])
    if len(grid) > 0:
        result = ctx.overlay(result, {"target_grid": grid})
    return result
