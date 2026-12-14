"""Parametric machining strategies. The offline Rust engine executes their compiled arithmetic."""

from math import acos, atan2, ceil, cos, degrees, hypot, pi, radians, sin, sqrt, tan


def unique_sorted(values):
    return sorted(set(values))


def require(test, message):
    if not test:
        raise ValueError(message)


def stroke(ctx, points, safe):
    ctx.move("rapid", points[0][0], points[0][1], safe)
    for i in ctx.steps(len(points)):
        q = points[i]
        ctx.move("entry" if i == 0 else "cut", q[0], q[1], q[2])
    q = points[-1]
    ctx.move("retract", q[0], q[1], safe)


def circle(ctx, x, y, radius, z0, z1, turns, sign, tol):
    require(radius > 0 and turns > 0, "positive orbit required")
    angle = 2 * pi * turns
    n = max(4, ceil(angle / min(pi / 8, 2 * acos(max(0, 1 - tol / radius)))))
    pts = []
    for i in ctx.steps(n + 1):
        a = sign * angle * i / n
        pts.append([x + radius * cos(a), y + radius * sin(a), z0 + (z1 - z0) * i / n])
    return pts


def raster_end(ctx, last, safe):
    if len(last) > 0:
        ctx.move("retract", last[0], last[1], safe)


def raster_span(ctx, last, start, end, safe, join):
    # A lateral step is a feed move. Each disconnected span gets a fresh
    # approach, and no move between levels is ever joined.
    if join:
        ctx.move("cut", start[0], start[1], start[2])
    else:
        raster_end(ctx, last, safe)
        ctx.move("rapid", start[0], start[1], safe)
        ctx.move("entry", start[0], start[1], start[2])
    ctx.move("cut", end[0], end[1], end[2])


def raster_box_clear(a, b, x0, y0, x1, y1, radius):
    # Conservative lower bound from the connector's XY bounding box.
    dx = max(0, x0 - max(a[0], b[0]), min(a[0], b[0]) - x1)
    dy = max(0, y0 - max(a[1], b[1]), min(a[1], b[1]) - y1)
    return hypot(dx, dy) >= radius - 1e-9


def planar(ctx, p, method, zigzag, connect):
    r = p["dia"] / 2
    w = p["width"]
    l = p["length"]
    total = p["depth"] - p["floor"]
    require(total > 0, "floor allowance consumes depth")
    layers = ceil(total / p["down"])
    pad = 0 if method == "face" else r + p["side"]
    if method == "rect_profile" and p["offset"] == "outside":
        pad = -pad
    x0 = -r if method == "face" else pad
    x1 = l + r if method == "face" or method == "open_pocket" else l - pad
    require(w > 2 * pad and x1 > x0, "cutter does not fit boundary")
    for k in ctx.steps(layers):
        z = -min(total, (k + 1) * p["down"])
        last = []
        if method == "rect_profile":
            stroke(
                ctx,
                [
                    [x0, pad, z],
                    [x1, pad, z],
                    [x1, w - pad, z],
                    [x0, w - pad, z],
                    [x0, pad, z],
                ],
                p["safe"],
            )
        else:
            require(p["step"] <= p["dia"], "stepover exceeds cutter diameter")
            rows = ceil((w - 2 * pad) / p["step"])
            for i in ctx.steps(rows + 1):
                y = pad + (w - 2 * pad) * i / rows
                blocked = []
                if method != "face":
                    for j in ctx.steps(len(p["islands"])):
                        b = p["islands"][j]
                        require(
                            0 <= b[0] < b[2] <= l and 0 <= b[1] < b[3] <= w,
                            "island outside boundary",
                        )
                        dy = max(0, b[1] - y, y - b[3])
                        if dy < pad:
                            dx = sqrt(max(0, pad * pad - dy * dy))
                            blocked.append([b[0] - dx, b[2] + dx])
                spans = ctx.spans(x0, x1, blocked, [[x0, x1]])
                if connect and len(spans) == 0:
                    raster_end(ctx, last, p["safe"])
                    last = []
                for h in ctx.steps(len(spans)):
                    s = spans[h] if i % 2 == 0 else spans[-h - 1]
                    a = s[0] if i % 2 == 0 else s[1]
                    b1 = s[1] if i % 2 == 0 else s[0]
                    if connect:
                        start = [a, y, z]
                        end = [b1, y, z]
                        join = h == 0 and len(last) > 0 and abs(last[0] - a) < 1e-8
                        if join and method != "face":
                            for j in ctx.steps(len(p["islands"])):
                                b = p["islands"][j]
                                join = join and raster_box_clear(last, start, b[0], b[1], b[2], b[3], pad)
                        raster_span(ctx, last, start, end, p["safe"], join)
                        last = end
                    else:
                        stroke(ctx, [[a, y, z], [b1, y, z]], p["safe"])
        raster_end(ctx, last, p["safe"])
    # Planar strokes already alternate before joining.
    return 0


def slot(ctx, p, method, zigzag, connect):
    half = (p["channel"] - p["dia"]) / 2
    require(
        half >= 0 and p["step"] <= p["dia"],
        "slot width or stepover incompatible with cutter",
    )
    n = ceil(half / p["step"])
    for k in ctx.steps(ceil(p["depth"] / p["down"])):
        z = -min(p["depth"], (k + 1) * p["down"])
        reverse = zigzag and k % 2 == 1
        pts = [[p["length"], 0, z], [0, 0, z]] if reverse else [[0, 0, z], [p["length"], 0, z]]
        if not connect:
            stroke(ctx, pts, p["safe"])
        for i in ctx.steps(n):
            r = half * (i + 1) / n
            if not connect:
                pts = []
            first = len(pts)
            for j in ctx.steps(2):
                # Start each widening loop at the end of the centre pass.
                side = 1 - j if reverse else j
                cx = p["length"] if side == 0 else 0
                arc = max(12, ceil(pi / (2 * acos(max(0, 1 - 0.01 / r)))))
                for h in ctx.steps(arc + 1):
                    a = -pi / 2 + side * pi + pi * h / arc
                    pts.append([cx + r * cos(a), r * sin(a), z])
            pts.append(pts[first])
            if not connect:
                stroke(ctx, pts, p["safe"])
        if connect:
            stroke(ctx, pts, p["safe"])
    return ceil(p["depth"] / p["down"]) // 2 if zigzag else 0


def v_depth(ctx, p, radial):
    # Distance above the physical tip. The spherical nose joins the flank
    # tangentially at R*cos(half_angle), with the virtual apex below Z=0.
    half = radians(p["angle"]/2)
    tip = ctx.getv(p, "tip_radius_mm", 0)
    diameter = ctx.getv(p, "v_diameter_mm", 0)
    if diameter > 0:
        require(2*tip < diameter and 2*radial <= diameter, "V cutter radius or requested width exceeds tool diameter")
    if tip > 0 and radial <= tip*cos(half):
        return radial*radial/(tip + sqrt(max(0, tip*tip-radial*radial)))
    return radial/tan(half) - tip*(1/sin(half)-1)


def engrave(ctx, p, method):
    pts = []
    for i in ctx.steps(len(p["width_path"])):
        q = p["width_path"][i]
        require(q[2] > 0, "positive engraving width required")
        pts.append([q[0], q[1], -v_depth(ctx, p, q[2]/2)])
    stroke(ctx, pts, p["safe"])


def edge(ctx, p, method):
    pts = []
    for i in ctx.steps(len(p["path"])):
        q = p["path"][i]
        pts.append([q[0], q[1], -v_depth(ctx, p, p["bevel"])])
    stroke(ctx, pts, p["safe"])


def form_slot(ctx, p, method):
    require(
        p["neck"] < p["opening"] < p["dia"],
        "pre-slot must clear the neck and retain the undercut",
    )
    if method == "dovetail":
        require(
            p["dia"] - 2 * p["head_h"] * tan(radians(p["flank"])) >= p["neck"],
            "dovetail head intersects neck",
        )
    r = p["dia"] / 2
    z = -p["lip"] - p["head_h"]
    stroke(ctx, [[-r - 1, 0, z], [p["length"] + r + 1, 0, z]], p["safe"])


def holes(ctx, p, method):
    for i in ctx.steps(len(p["holes"])):
        q = p["holes"][i]
        x = q[0]
        y = q[1]
        if method == "countersink":
            require(p["hole_dia"] > p["pilot"], "countersink must exceed pilot")
            total = v_depth(ctx, p, p["hole_dia"]/2)
        else:
            total = p["depth"]
        if (
            method == "ream"
            or method == "bore"
            or method == "counterbore"
            or method == "enlarge"
        ):
            require(
                p["hole_dia"] > p["pilot"], "finish diameter must exceed pilot bore"
            )
        ctx.move("rapid", x, y, p["safe"])
        if method == "peck" or method == "chip_break":
            n = ceil(total / p["peck"])
            for j in ctx.steps(n):
                z = -min(total, (j + 1) * p["peck"])
                ctx.move("entry", x, y, z)
                if j < n - 1:
                    lift = (
                        p["safe"] if method == "peck" else min(p["safe"], z + p["lift"])
                    )
                    ctx.move("retract", x, y, lift)
                    near = min(lift, z + min(0.5, p["peck"] / 4))
                    if near < lift:
                        ctx.move("rapid", x, y, near)
        else:
            ctx.move("entry", x, y, -total)
        if method == "ream" or method == "bore":
            ctx.move("cut", x, y, p["safe"])
        else:
            ctx.move("retract", x, y, p["safe"])


def helix(ctx, p, method):
    r = (p["hole_dia"] - p["dia"]) / 2
    require(r > 0, "hole must exceed cutter diameter")
    for i in ctx.steps(len(p["holes"])):
        q = p["holes"][i]
        x = q[0]
        y = q[1]
        if method == "thread_mill":
            require(
                p["dia"] < p["pilot"] < p["hole_dia"],
                "thread mill needs a compatible pilot hole",
            )
            sign = 1 if p["hand"] == "right" else -1
            pts = circle(
                ctx, x, y, r, -p["depth"], 0, p["depth"] / p["pitch"], sign, p["chord"]
            )
            ctx.move("rapid", x, y, p["safe"])
            ctx.move("entry", x, y, -p["depth"])
            for j in ctx.steps(len(pts)):
                pt = pts[j]
                ctx.move("cut", pt[0], pt[1], pt[2])
            ctx.move("cut", x, y, 0)
            ctx.move("retract", x, y, p["safe"])
        else:
            require(
                p["hole_dia"] <= 2 * p["dia"],
                "helical boring would leave a centre core",
            )
            turns = ceil(p["depth"] / p["pitch"])
            pts = circle(ctx, x, y, r, 0, -p["depth"], turns, 1, p["chord"])
            bottom = circle(ctx, x, y, r, -p["depth"], -p["depth"], 1, 1, p["chord"])
            for j in ctx.steps(len(bottom) - 1):
                pts.append(bottom[j + 1])
            stroke(ctx, pts, p["safe"])


def tap(ctx, p, method):
    sign = 1 if p["hand"] == "right" else -1
    for i in ctx.steps(len(p["holes"])):
        q = p["holes"][i]
        ctx.sync("rapid", q[0], q[1], p["safe"], 0)
        ctx.sync("entry", q[0], q[1], 0, 0)
        ctx.sync("cut", q[0], q[1], -p["depth"], sign * 360 * p["depth"] / p["pitch"])
        ctx.sync("sync_reverse", q[0], q[1], 0, 0)
        ctx.sync("retract", q[0], q[1], p["safe"], 0)


def clip_facet(ctx, face, axis, edge, sign):
    out = []
    for i in ctx.steps(len(face)):
        a = face[i - 1]
        b = face[i]
        da = (a[axis] - edge) * sign
        db = (b[axis] - edge) * sign
        if (da >= 0) != (db >= 0):
            t = da / (da - db)
            out.append(
                [
                    a[0] + (b[0] - a[0]) * t,
                    a[1] + (b[1] - a[1]) * t,
                    a[2] + (b[2] - a[2]) * t,
                ]
            )
        if db >= 0:
            out.append(b)
    return out


def contains_xy(tri, x, y):
    a = tri[0]
    b = tri[1]
    c = tri[2]
    d = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
    if abs(d) < 1e-12:
        return False
    u = ((x - a[0]) * (c[1] - a[1]) - (y - a[1]) * (c[0] - a[0])) / d
    v = ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0])) / d
    return u >= -1e-12 and v >= -1e-12 and u + v <= 1 + 1e-12


def mesh_top(ctx, p):
    origin = ctx.getv(p, "grid_origin_mm", p["mesh_origin"])
    source = p["mesh"]
    mesh = []
    bounds = []
    placed = len(ctx.getv(p, "grid_origin_mm", [])) > 0
    for i in ctx.steps(len(source)):
        f = []
        tri = source[i]
        for j in ctx.steps(3):
            pos = tri[j]
            f.append([pos[0] - origin[0], pos[1] - origin[1], pos[2] - origin[2]])
            if placed:
                require(
                    -1e-7 <= f[j][0] <= p["cell"] * p["nx"] + 1e-7
                    and -1e-7 <= f[j][1] <= p["cell"] * p["ny"] + 1e-7
                    and f[j][2] >= p["base"] - 1e-7,
                    "placed CAD exceeds roughing stock grid",
                )
        mesh.append(f)
        require(max(f[0][2], f[1][2], f[2][2]) <= 0, "model exceeds stock top Z=0")
        bounds.append(
            [
                min(f[0][0], f[1][0], f[2][0]),
                max(f[0][0], f[1][0], f[2][0]),
                min(f[0][1], f[1][1], f[2][1]),
                max(f[0][1], f[1][1], f[2][1]),
            ]
        )
    drive = ctx.getv(p, "cad_drive_count", 0)
    require(drive <= len(source), "STEP drive facets exceed mesh")
    grid = []
    cell = p["cell"]
    for j in ctx.steps(p["ny"]):
        y = j * cell
        row = []
        candidates = []
        for k in ctx.steps(len(bounds)):
            b = bounds[k]
            if b[2] <= y + cell and b[3] >= y:
                candidates.append(k)
        for i in ctx.steps(p["nx"]):
            x = i * cell
            highest = p["base"]
            h0 = False
            h1 = False
            h2 = False
            h3 = False
            for h in ctx.steps(len(candidates)):
                idx = candidates[h]
                b = bounds[idx]
                if b[0] <= x + cell and b[1] >= x:
                    if idx < drive:
                        tri = mesh[idx]
                        a = contains_xy(tri, x, y)
                        b1 = contains_xy(tri, x + cell, y)
                        c = contains_xy(tri, x + cell, y + cell)
                        d = contains_xy(tri, x, y + cell)
                        h0 = h0 or (a and b1 and c)
                        h1 = h1 or (a and c and d)
                        h2 = h2 or (a and b1 and d)
                        h3 = h3 or (b1 and c and d)
                    f = clip_facet(ctx, mesh[idx], 0, x, 1)
                    f = clip_facet(ctx, f, 0, x + cell, -1)
                    f = clip_facet(ctx, f, 1, y, 1)
                    f = clip_facet(ctx, f, 1, y + cell, -1)
                    for t in ctx.steps(len(f)):
                        highest = max(highest, f[t][2])
            row.append(highest if drive == 0 or (h0 and h1) or (h2 and h3) else 0)
        grid.append(row)
    return grid


def inside_corners(ctx, grid, level, cell):
    # An accessible cell bounded by higher material on two perpendicular
    # sides marks a concave corner. Do not treat the blank edge as a wall.
    corners = []
    nx = len(grid[0])
    ny = len(grid)
    for j in ctx.steps(ny):
        row = grid[j]
        for i in ctx.steps(nx):
            if (row[i] <= level
                and ((i > 0 and row[i-1] > level) or (i+1 < nx and row[i+1] > level))
                and ((j > 0 and grid[j-1][i] > level) or (j+1 < ny and grid[j+1][i] > level))):
                corners.append([(i+0.5)*cell, (j+0.5)*cell])
    return corners


def terrain(ctx, p, method, zigzag, connect):
    g = mesh_top(ctx, p) if method == "mesh_rough" else p["top"]
    if method == "mesh_rough":
        ctx.keep_target(g)
    ny = len(g)
    nx = len(g[0])
    c = p["cell"]
    r = p["dia"] / 2
    corner = p.get("corner_radius_mm", 0)
    require(
        p["step"] <= 2 * r and nx * c > 2 * r and ny * c > 2 * r,
        "incompatible grid or cutter size",
    )
    rest = method == "rest_rough" or method == "rest_flat"
    if rest:
        require(len(p["stock_grid"]) == ny, "stock and target grid mismatch")
    deepest = 0
    for j in ctx.steps(ny):
        require(len(g[j]) == nx, "ragged target grid")
        if rest:
            require(len(p["stock_grid"][j]) == nx, "ragged stock grid")
        for i in ctx.steps(nx):
            require(g[j][i] <= 0, "target above initial stock")
            if rest:
                require(
                    g[j][i] <= p["stock_grid"][j][i] <= 0,
                    "previous stock outside target and blank",
                )
            deepest = max(deepest, -g[j][i] - p["floor"])
    rows = ceil((ny * c - 2 * r) / p["step"])
    levels = []
    # Bulk roughing leaves the terraces between stepdowns to the next pass.
    follow = ctx.getv(p, "follow_grid", False)
    profiles = []
    if follow:
        require(ctx.getv(p, "corner_band_mm", 0) == 0, "cannot combine profile finishing with corner restriction")
        # Compute each row's swept flat-end envelope once. At a given
        # stepdown only finish the heights in that band, not every Z in the CAD.
        for h in ctx.steps(rows + 1):
            y = r + (ny * c - 2 * r) * h / rows
            cells = []
            for j in ctx.steps(ny):
                dy = max(0, j * c - y, y - (j + 1) * c)
                if dy < r + p["side"]:
                    dx = sqrt(max(0, (r + p["side"]) ** 2 - dy**2))
                    # Lower the tip only by the minimum edge relief over this row.
                    q = max(0, dy - p["side"] - (r - corner))
                    relief = corner - sqrt(max(0, corner*corner-q*q))
                    for i in ctx.steps(nx):
                        cells.append([i*c-dx, (i+1)*c+dx, g[j][i]+p["floor"]-relief, p["stock_grid"][j][i]])
            profiles.append(ctx.grid_profile(r, nx*c-r, cells))
    bulk = follow or ctx.getv(p, "layer_only", False)
    shallowest = deepest
    for j in ctx.steps(ny):
        for i in ctx.steps(nx):
            if g[j][i] + p["floor"] < 0:
                if bulk:
                    shallowest = min(shallowest, -g[j][i] - p["floor"])
                else:
                    levels.append(-g[j][i] - p["floor"])
    if bulk and not follow and shallowest > 0:
        levels.append(shallowest)
    for k in ctx.steps(ceil(deepest / p["down"])):
        levels.append(min(deepest, (k + 1) * p["down"]))
    ordered = unique_sorted(levels)
    band = ctx.getv(p, "corner_band_mm", 0)
    flips = 0
    for k in ctx.steps(len(ordered)):
        z = -ordered[k]
        if band > 0:
            corners = inside_corners(ctx, g, z - p["floor"] + 1e-9, c)
        last = []
        for h in ctx.steps(rows + 1):
            y = r + (ny * c - 2 * r) * h / rows
            if follow:
                spans = []
                profile = profiles[h]
                pending = []
                for j in ctx.steps(len(profile)):
                    section = profile[j]
                    height = max(z, section[2])
                    if section[2] < -k * p["down"] - 1e-9 and section[3] > height + 1e-9:
                        if len(pending) > 0 and pending[1] == section[0] and pending[2] == height:
                            pending = [pending[0], section[1], height]
                        else:
                            if len(pending) > 0:
                                spans.append(pending)
                            pending = [section[0], section[1], height]
                if len(pending) > 0:
                    spans.append(pending)
            else:
                blocked = []
                wanted = []
                for j in ctx.steps(ny):
                    dy = max(0, j * c - y, y - (j + 1) * c)
                    if dy < r + p["side"]:
                        for i in ctx.steps(nx):
                            if g[j][i] + p["floor"] > z + 0.000000001:
                                lift = g[j][i] + p["floor"] - z
                                reach = r + p["side"]
                                if lift < corner:
                                    reach += sqrt(lift*(2*corner-lift)) - corner
                                if dy < reach:
                                    dx = sqrt(max(0, reach**2 - dy**2))
                                    blocked.append([i * c - dx, (i + 1) * c + dx])
                            if rest and dy < r and p["stock_grid"][j][i] > z + 0.000000001:
                                reach = sqrt(max(0, r * r - dy * dy))
                                wanted.append([i * c - reach, (i + 1) * c + reach])
                if not rest:
                    wanted.append([0, nx * c])
                spans = ctx.spans(r, nx * c - r, blocked, wanted)
            if band > 0:
                # Intersect the corner neighbourhood with reachable residual
                # stock. The original cutter clearance constraints still apply.
                zones = []
                for j in ctx.steps(len(corners)):
                    vertex = corners[j]
                    if abs(vertex[1] - y) <= band:
                        zones.append([vertex[0] - band, vertex[0] + band])
                clipped = []
                for j in ctx.steps(len(spans)):
                    pieces = ctx.spans(spans[j][0], spans[j][1], [], zones)
                    for t in ctx.steps(len(pieces)):
                        clipped.append(pieces[t])
                spans = clipped
            reverse = zigzag and h % 2 == 1
            if reverse:
                flips = flips + len(spans)
            if zigzag and len(spans) == 0:
                raster_end(ctx, last, p["safe"])
                last = []
            for i in ctx.steps(len(spans)):
                s = spans[-i - 1] if reverse else spans[i]
                cut_z = s[2] if follow else z
                if zigzag:
                    start = [s[1] if reverse else s[0], y, cut_z]
                    end = [s[0] if reverse else s[1], y, cut_z]
                    join = connect and i == 0 and len(last) > 0 and abs(last[0] - start[0]) < 1e-8 and abs(last[2] - cut_z) < 1e-9
                    # The two rows alone do not prove that a ridge between
                    # them is clear. Check the entire transverse sweep.
                    if join:
                        margin = r + p["side"]
                        for j in ctx.steps(ny):
                            if j * c < y + margin and (j + 1) * c > last[1] - margin:
                                for col in ctx.steps(nx):
                                    if g[j][col] + p["floor"] > cut_z + 1e-9:
                                        join = join and raster_box_clear(last, start, col*c, j*c, (col+1)*c, (j+1)*c, margin)
                    raster_span(ctx, last, start, end, p["safe"], join)
                    last = end
                else:
                    stroke(ctx, [[s[0], y, cut_z], [s[1], y, cut_z]], p["safe"])
        raster_end(ctx, last, p["safe"])
    # Grid samples use the stock corner as zero. Machine moves stay in the
    # user's setup frame, including when the model was translated or rotated.
    origin = ctx.getv(p, "grid_origin_mm", [])
    if len(origin) > 0:
        source = ctx.take_moves()
        for i in ctx.steps(len(source)):
            m = source[i]
            q = m["xyz"]
            ctx.move(m["kind"], q[0] + origin[0], q[1] + origin[1], q[2] + origin[2])
    return flips


def adaptive(ctx, p, method):
    r = p["dia"] / 2
    require(
        p["dia"] < p["pilot"] < p["hole_dia"],
        "ring clearing needs an open pilot larger than the tool",
    )
    co = cos(radians(p["engagement"]))
    si = sin(radians(p["engagement"]))
    for k in ctx.steps(ceil(p["depth"] / p["down"])):
        z = -min(p["depth"], (k + 1) * p["down"])
        cleared = p["pilot"] / 2
        ctx.move("rapid", 0, 0, p["safe"])
        ctx.move("entry", 0, 0, z)
        while cleared < p["hole_dia"] / 2 - 0.000000001:
            d = min(p["hole_dia"] / 2 - r, sqrt(cleared**2 - (r * si) ** 2) - r * co)
            pts = circle(ctx, 0, 0, d, z, z, 1, 1, p["chord"])
            for j in ctx.steps(len(pts)):
                q = pts[j]
                ctx.move("cut", q[0], q[1], q[2])
            if d >= p["hole_dia"] / 2 - r:
                cleared = p["hole_dia"] / 2
            else:
                require(
                    d + r - p["chord"] > cleared,
                    "chord tolerance too large for engagement limit",
                )
                cleared = d + r - p["chord"]
        ctx.move("retract", d, 0, p["safe"])


def channel_rough(ctx, p, method):
    rad = (p["channel"] - p["dia"]) / 2
    require(
        rad > 0 and p["step"] <= p["dia"] / 2,
        "roughing step or channel width incompatible",
    )
    count = ceil(p["length"] / p["step"])
    for k in ctx.steps(ceil(p["depth"] / p["down"])):
        z = -min(p["depth"], (k + 1) * p["down"])
        if method == "trochoid":
            require(rad <= p["dia"] / 2, "trochoid would leave centre material")
            n = count * max(24, ceil(2 * pi / (2 * acos(max(0, 1 - p["chord"] / rad)))))
            pts = []
            for i in ctx.steps(n + 1):
                a = 2 * pi * count * i / n
                pts.append([p["length"] * i / n + rad * sin(a), rad * cos(a), z])
            stroke(ctx, pts, p["safe"])
        else:
            rows = ceil(2 * rad / p["step"])
            for j in ctx.steps(rows + 1):
                for i in ctx.steps(count + 1):
                    stroke(
                        ctx,
                        [[p["length"] * i / count, -rad + 2 * rad * j / rows, z]],
                        p["safe"],
                    )


def cap_point(p, theta, phi):
    s = p["radius"] + p["dia"] / 2 + p["allow"] + p["chord"]
    return [
        s * sin(theta) * cos(phi),
        s * sin(theta) * sin(phi),
        s * cos(theta) - p["radius"] - p["dia"] / 2,
    ]


def latitude(ctx, p, theta, alpha, reverse):
    n = max(8, ceil(2 * pi * sin(theta) / alpha))
    pts = []
    for i in ctx.steps(n + 1):
        phi = 2 * pi * i / n
        pts.append(cap_point(p, theta, -phi if reverse else phi))
    stroke(ctx, pts, p["safe"] + p["allow"] + p["chord"])


def cap_finish(ctx, p, method, zigzag, connect):
    flips = 0
    r = p["dia"] / 2
    R = p["radius"]
    outer = R + r + p["allow"] + p["chord"]
    end = radians(p["cap"])
    alpha = min(0.15, 2 * acos((outer - p["chord"]) / outer))
    safe = p["safe"] + p["allow"] + p["chord"]
    if method == "scallop":
        h = p["scallop"]
        require(
            p["chord"] < h < r,
            "scallop must exceed chord tolerance and be below cutter radius",
        )
        target = R + p["allow"] + h
        co = (outer**2 + target**2 - r**2) / (2 * outer * target)
        da = 2 * acos(min(1, co))
        require(da > 0, "unresolvable meridional scallop")
    else:
        require(p["step"] <= 2 * r, "stepover exceeds diameter")
        da = p["step"] / R
    if method == "spiral":
        turns = max(1, ceil(end / da))
        n = ceil((end + 2 * pi * turns * sin(end)) / alpha)
        pts = []
        for i in ctx.steps(n + 1):
            pts.append(cap_point(p, end * i / n, 2 * pi * turns * i / n))
        stroke(ctx, pts, safe)
        latitude(ctx, p, end, alpha, False)
    else:
        boundary = 0
        if method == "steep_shallow":
            boundary = radians(p["split"])
            require(boundary < end, "split angle must lie inside spherical cap")
        if method == "radial" or method == "steep_shallow":
            stop = end if method == "radial" else boundary
            spokes = max(4, ceil(2 * pi * sin(stop) / da))
            nt = ceil(stop / alpha)
            pts = []
            for j in ctx.steps(spokes):
                reverse = zigzag and j % 2 == 1
                if reverse:
                    flips = flips + 1
                if reverse and connect:
                    # Follow the limiting latitude at the same chord tolerance.
                    count = max(1, ceil(2 * pi * sin(stop) / (spokes * alpha)))
                    for k in ctx.steps(count - 1):
                        pts.append(cap_point(p, stop, 2 * pi * (j - 1 + (k + 1) / count) / spokes))
                for i in ctx.steps(nt + 1):
                    if not connect or j == 0 or reverse or i > 0:
                        pts.append(cap_point(p, stop * (nt - i if reverse else i) / nt, 2 * pi * j / spokes))
                if not connect or j == spokes - 1:
                    stroke(ctx, pts, safe)
                    pts = []
        if method != "radial":
            if method == "scallop":
                layers = max(1, ceil(end / da))
            else:
                layers = max(1, ceil((cos(boundary) - cos(end)) * R / p["step"]))
            for j in ctx.steps(layers + 1):
                theta = (
                    end * j / layers
                    if method == "scallop"
                    else acos(
                        min(1, cos(boundary) - (cos(boundary) - cos(end)) * j / layers)
                    )
                )
                if theta < 0.0000001:
                    stroke(ctx, [cap_point(p, 0, 0)], safe)
                else:
                    latitude(ctx, p, theta, alpha, j % 2 == 1)
    return flips


def flow(ctx, p, method, zigzag, connect):
    a = p["rail0"]
    b = p["rail1"]
    require(len(a) == len(b), "guide curves need matching stations")
    ctx.guides(a, b, p["dia"], p["allow"], p["safe"], p["step"], p["spacing"], connect)
    return 0


def pencil(ctx, p, method):
    r = p["dia"] / 2
    z = (r + p["allow"]) * hypot(1, p["slope"]) - r
    stroke(ctx, [[0, 0, z], [p["length"], 0, z]], z + p["safe"])


def indexed(ctx, p, method):
    # Hole locations are in the already indexed fixture plane (Z=0).
    a = p["a_deg"]
    c = p["c_deg"] if method == "index5" else 0
    for i in ctx.steps(len(p["holes"])):
        q = p["holes"][i]
        ctx.joint("rapid", q[0], q[1], p["safe"], a, c)
        ctx.joint("entry", q[0], q[1], -p["depth"], a, c)
        ctx.joint("retract", q[0], q[1], p["safe"], a, c)


def fixed_plane(ctx, p, method, zigzag, connect):
    face = (
        method == "index4_face"
        or method == "index5_face"
        or method == "live_radial_flat"
    )
    pocket = (
        method == "index4_pocket"
        or method == "index5_pocket"
        or method == "live_face_pocket"
    )
    if face or pocket:
        flips = planar(ctx, p, "face" if face else "pocket", zigzag, connect)
    else:
        flips = slot(ctx, p, "slot", zigzag, connect)
    source = ctx.take_moves()
    indexed = (
        method == "index4_face"
        or method == "index4_pocket"
        or method == "index5_face"
        or method == "index5_pocket"
    )
    a = p["a_deg"] if indexed else 0
    c = 0 if method == "index4_face" or method == "index4_pocket" else p["c_deg"]
    radial = method == "live_radial_slot" or method == "live_radial_flat"
    for i in ctx.steps(len(source)):
        m = source[i]
        q = m["xyz"]
        if indexed:
            ctx.joint(m["kind"], q[0], q[1], q[2], a, c)
        elif radial:
            require(p["depth"] < p["radius"], "radial feature crosses spindle centre")
            # The slot starts at the axial station. Face sweeps can overrun both ends.
            y = q[1] - p["width"] / 2 if face else q[1]
            require(abs(y) <= p["radius"], "radial workplane extends beyond cylinder")
            ctx.joint(m["kind"], p["radius"] + q[2], y, -p["station"] - q[0], 0, c)
        else:
            x = q[0] - p["length"] / 2
            y = q[1] - p["width"] / 2 if pocket else q[1]
            require(
                hypot(x, y) + p["dia"] / 2 <= p["radius"],
                "end face feature outside bar",
            )
            ctx.joint(m["kind"], x, y, q[2], 0, c)
    return flips


def wrap_path(ctx, p, method):
    points = p["rot_path"] if method == "rotary_a" else p["wrap"]
    safe = p["radius"] + p["safe"]
    for i in ctx.steps(len(points)):
        q = points[i]
        angle = q[1] if method == "rotary_a" else degrees(q[1] / p["radius"])
        rr = q[2] if method == "rotary_a" else p["radius"] - p["depth"]
        require(0 < rr <= p["radius"], "cut radius outside blank")
        kind = "entry" if i == 0 else "cut"
        if method == "wrap_c":
            if i == 0:
                ctx.joint("rapid", safe, 0, -q[0], 0, angle)
            ctx.joint(kind, rr, 0, -q[0], 0, angle)
            if i == len(points) - 1:
                ctx.joint("retract", safe, 0, -q[0], 0, angle)
        else:
            if i == 0:
                ctx.joint("rapid", q[0], 0, safe, angle, 0)
            ctx.joint(kind, q[0], 0, rr, angle, 0)
            if i == len(points) - 1:
                ctx.joint("retract", q[0], 0, safe, angle, 0)


def ruled(ctx, p, method):
    low = p["ruled_low"]
    high = p["ruled_high"]
    require(len(low) == len(high), "guides must have matching stations")
    for i in ctx.steps(len(low)):
        a = low[i]
        b = high[i]
        dx = b[0] - a[0]
        dy = b[1] - a[1]
        dz = b[2] - a[2]
        h = hypot(hypot(dx, dy), dz)
        require(h > 0.0001 and h <= p["flute"], "guide ruling exceeds tool reach")
        axis = [dx / h, dy / h, dz / h]
        j = min(i, len(low) - 2)
        u = low[j]
        v = low[j + 1]
        tx = v[0] - u[0]
        ty = v[1] - u[1]
        tz = v[2] - u[2]
        nx = ty * axis[2] - tz * axis[1]
        ny = tz * axis[0] - tx * axis[2]
        nz = tx * axis[1] - ty * axis[0]
        mag = hypot(hypot(nx, ny), nz)
        require(mag > 0.0001, "edge tangent parallel to tool axis")
        normal = [nx / mag, ny / mag, nz / mag]
        if i == 0:
            first = normal
        if method == "swarf":
            require(
                hypot(
                    hypot(normal[0] - first[0], normal[1] - first[1]),
                    normal[2] - first[2],
                )
                < 0.000001,
                "side milling requires a common strip plane",
            )
        tip = [
            a[0] + normal[0] * p["dia"] / 2,
            a[1] + normal[1] * p["dia"] / 2,
            a[2] + normal[2] * p["dia"] / 2,
        ]
        clear = [
            tip[0] + normal[0] * p["safe"],
            tip[1] + normal[1] * p["safe"],
            tip[2] + normal[2] * p["safe"],
        ]
        if i == 0:
            ctx.pose("rapid", clear, axis)
        ctx.pose("entry" if i == 0 else "cut", tip, axis)
        if i == len(low) - 1:
            ctx.pose("retract", clear, axis)


def turn_face(ctx, p, method):
    for i in ctx.steps(ceil(p["depth"] / p["down"])):
        z = -min(p["depth"], (i + 1) * p["down"])
        ctx.move("rapid", p["stock_r"] + p["safe"], 0, z)
        ctx.move("entry", p["stock_r"], 0, z)
        ctx.move("cut", 0, 0, z)
        ctx.move("retract", 0, 0, z + p["safe"])
        ctx.move("rapid", p["stock_r"] + p["safe"], 0, z + p["safe"])


def turn_profile(ctx, p, method):
    prof = p["profile"]
    od = method == "turn_od"
    start = p["stock_r"] if od else p["bore_r"]
    clear = start + p["safe"] if od else max(0, start - p["safe"])
    span = 0
    for j in ctx.steps(len(prof)):
        q = prof[j]
        require(
            q[1] > 0 and (q[1] <= start if od else q[1] >= start),
            "profile on wrong side of stock",
        )
        require(
            (q[0] == 0 if j == 0 else q[0] > prof[j - 1][0]),
            "profile must start at the face and advance axially",
        )
        span = max(span, abs(q[1] - start))
    require(span > 0, "profile removes no stock")
    for i in ctx.steps(ceil(span / p["down"])):
        limit = (
            start - min(span, (i + 1) * p["down"])
            if od
            else start + min(span, (i + 1) * p["down"])
        )
        ctx.move("rapid", clear, 0, p["safe"])
        x = max(limit, prof[0][1]) if od else min(limit, prof[0][1])
        ctx.move("rapid", x, 0, p["safe"])
        for j in ctx.steps(len(prof)):
            q = prof[j]
            if j > 0:
                prev = prof[j - 1]
                if (prev[1] - limit) * (q[1] - limit) < 0:
                    t = (limit - prev[1]) / (q[1] - prev[1])
                    ctx.move("cut", limit, 0, -(prev[0] + t * (q[0] - prev[0])))
            x = max(limit, q[1]) if od else min(limit, q[1])
            ctx.move("entry" if j == 0 else "cut", x, 0, -q[0])
        ctx.move("retract", clear, 0, -prof[-1][0])


def turn_groove(ctx, p, method):
    width = p["tool_width"] if method == "part" else p["groove_width"]
    require(width >= p["tool_width"], "insert wider than groove")
    n = max(1, ceil((width - p["tool_width"]) / p["tool_width"]))
    slots = 1 if width == p["tool_width"] else n + 1
    total = p["stock_r"] if method == "part" else p["depth"]
    for i in ctx.steps(slots):
        offset = p["tool_width"] / 2 + (width - p["tool_width"]) * i / n
        for k in ctx.steps(ceil(total / p["down"])):
            cut = min(total, (k + 1) * p["down"])
            if method == "groove_face":
                require(
                    p["target_r"] + width <= p["stock_r"], "face groove outside blank"
                )
                x = p["target_r"] + offset
                ctx.move("rapid", x, 0, p["safe"])
                ctx.move("entry", x, 0, -cut)
                ctx.move("retract", x, 0, p["safe"])
            else:
                z = -p["station"] - offset
                outer = method != "groove_id"
                rad = p["stock_r"] if outer else p["bore_r"]
                clear = rad + p["safe"] if outer else max(0, rad - p["safe"])
                x = rad - cut if outer else rad + cut
                require(x >= 0, "groove passes spindle centre")
                ctx.move("rapid", clear, 0, z)
                ctx.move("entry", x, 0, z)
                ctx.move("retract", clear, 0, z)


def turn_thread(ctx, p, method):
    outer = p["thread_side"] == "outside"
    s = -1 if outer else 1
    lead = p["pitch"] * p["starts"]
    rot = 1 if p["hand"] == "right" else -1
    clear = max(0, p["radius"] - s * p["safe"])
    for i in ctx.steps(p["starts"]):
        phase = i * 360 / p["starts"]
        for j in ctx.steps(ceil(p["thread_depth"] / p["down"])):
            x = p["radius"] + s * min(p["thread_depth"], (j + 1) * p["down"])
            require(x > 0, "thread passes spindle centre")
            ctx.sync("rapid", clear, 0, 0, phase)
            ctx.sync("entry", x, 0, 0, phase)
            ctx.sync(
                "cut", x, 0, -p["turn_len"], phase + rot * 360 * p["turn_len"] / lead
            )
            ctx.sync(
                "retract",
                clear,
                0,
                -p["turn_len"],
                phase + rot * 360 * p["turn_len"] / lead,
            )


def live(ctx, p, method):
    for i in ctx.steps(p["count"]):
        c = 360 * i / p["count"]
        if method == "live_axial":
            ctx.joint("rapid", p["bolt"], 0, p["safe"], 0, c)
            ctx.joint("entry", p["bolt"], 0, -p["depth"], 0, c)
            ctx.joint("retract", p["bolt"], 0, p["safe"], 0, c)
        else:
            require(p["radius"] > p["depth"], "radial hole crosses axis")
            ctx.joint("rapid", p["radius"] + p["safe"], 0, -p["station"], 0, c)
            ctx.joint("entry", p["radius"] - p["depth"], 0, -p["station"], 0, c)
            ctx.joint("retract", p["radius"] + p["safe"], 0, -p["station"], 0, c)


def polar(ctx, p, method):
    pts = p["polar_path"]
    for i in ctx.steps(len(pts) - 1):
        a = pts[i]
        b = pts[i + 1]
        dx = b[0] - a[0]
        dy = b[1] - a[1]
        length = hypot(dx, dy)
        require(length > 0.0001, "coincident face contour points")
        t = max(0, min(1, -(a[0] * dx + a[1] * dy) / (length * length)))
        near = hypot(a[0] + t * dx, a[1] + t * dy)
        require(near > p["chord"], "polar contour crosses spindle singularity")
        far = max(hypot(a[0], a[1]), hypot(b[0], b[1]))
        # For polar-linear interpolation, |position''| <= 2|dr||da| + max(r) da².
        n = max(1, ceil(length * sqrt((2 / near + far / (near**2)) / (8 * p["chord"]))))
        for j in ctx.steps(n + 1):
            if i == 0 or j > 0:
                x = a[0] + dx * j / n
                y = a[1] + dy * j / n
                rad = hypot(x, y)
                c = degrees(atan2(y, x))
                if i == 0 and j == 0:
                    ctx.joint("rapid", rad, 0, p["safe"], 0, c)
                    ctx.joint("entry", rad, 0, -p["depth"], 0, c)
                else:
                    while c - last > 180:
                        c = c - 360
                    while c - last < -180:
                        c = c + 360
                    ctx.joint("cut", rad, 0, -p["depth"], 0, c)
                last = c
    ctx.joint("retract", rad, 0, p["safe"], 0, last)


def undercut_ball(ctx, p, method):
    # Ball follows the exterior of an exposed spherical band below its equator.
    r = p["dia"] / 2
    R = p["radius"]
    t0 = radians(p["start_angle"])
    t1 = radians(p["stop_angle"])
    require(t0 < t1 and p["step"] <= 2 * r, "invalid spherical band or stepover")
    s = R + r + p["allow"] + p["chord"]
    da = min(radians(8), 2 * acos((s - p["chord"]) / s))
    rings = max(1, ceil(R * (t1 - t0) / p["step"]))
    for j in ctx.steps(rings + 1):
        theta = t0 + (t1 - t0) * j / rings
        n = max(8, ceil(2 * pi * sin(theta) / da))
        for i in ctx.steps(n + 1):
            phi = 2 * pi * i / n if j % 2 == 0 else -2 * pi * i / n
            axis = [sin(theta) * cos(phi), sin(theta) * sin(phi), cos(theta)]
            tip = [(s - r) * axis[0], (s - r) * axis[1], (s - r) * axis[2]]
            clear = [
                tip[0] + p["safe"] * axis[0],
                tip[1] + p["safe"] * axis[1],
                tip[2] + p["safe"] * axis[2],
            ]
            if i == 0:
                ctx.pose("rapid", clear, axis)
            ctx.pose("entry" if i == 0 else "cut", tip, axis)
            if i == n:
                ctx.pose("retract", clear, axis)


def access_axis(axes, index, fallback):
    return axes[index] if len(axes) > 0 else fallback


def checked_native_side_link(ctx, link, axes, tip, axis, radius, clear_z, maximum, turns):
    oriented = len(axes) > 0
    require(not oriented or len(axes) == len(link), "native side exit axes changed; prepare this face again")
    require(2 <= len(link) <= turns+1+(1 if oriented else 0), "native side exit exceeds the prepared turn allowance")
    previous = tip
    previous_axis = axis
    lateral_legs = 0
    swivels = 0
    for i in ctx.steps(len(link)-1):
        point = link[i]
        direction = access_axis(axes,i,axis)
        dx = direction[0]-previous_axis[0]
        dy = direction[1]-previous_axis[1]
        dz = direction[2]-previous_axis[2]
        swiveling = hypot(hypot(dx,dy),dz) > 1e-7
        if swiveling:
            require(direction[2] > previous_axis[2]+1e-7
                    and abs(hypot(hypot(direction[0],direction[1]),direction[2])-1) < 1e-7
                    and direction[0]*previous_axis[0]+direction[1]*previous_axis[1]+direction[2]*previous_axis[2] >= 0.8660254037844386-1e-8,
                    "invalid native side exit axis change; prepare this face again")
            swivels = swivels+1
        moving = hypot(point[0]-previous[0]+radius*dx,point[1]-previous[1]+radius*dy) > 1e-6
        if moving:
            lateral_legs = lateral_legs+1
        lateral = hypot(point[0]-tip[0],point[1]-tip[1])
        require(lateral <= maximum+1e-7 and point[2]-previous[2]+radius*dz >= -1e-7
                and (moving or swiveling),
                "invalid native side exit waypoints; prepare this face again")
        previous = point
        previous_axis = direction
    require(1 <= lateral_legs <= turns, "native side exit exceeds the prepared turn allowance")
    require(swivels == (1 if oriented else 0), "invalid native side exit axis change; prepare this face again")
    mid = previous
    high = link[len(link)-1]
    high_axis = access_axis(axes,len(link)-1,axis)
    dz = high[2]-mid[2]
    require(abs(high[2]-clear_z) < 1e-7 and dz > 0,
            "invalid native side exit waypoints; prepare this face again")
    for k in ctx.steps(3):
        require(abs(high_axis[k]-previous_axis[k]) < 1e-7,
                "native side exit does not follow the prepared lift axis")
    for k in ctx.steps(2):
        require(abs((high[k]-mid[k])-dz*high_axis[k]/high_axis[2]) < 1e-7,
                "native side exit does not follow the prepared lift axis")
    return high


def native_ball_uv(ctx, p, method):
    source = p["native_source"]
    settings = source["settings"]
    require(settings["dia"] == p["dia"] and settings["allow"] == p["allow"] and settings["chord"] == p["chord"]
            and settings["safe"] == p["safe"] and settings["step"] == p["native_step_mm"],
            "native cutting settings changed; prepare this face again")
    # Reserve the chord tolerance and virtual NC error along the native normal.
    allowance = p["allow"] + p["chord"] + 0.00045
    radius = p["dia"] / 2
    clear_z = p["native_clearance_z"]
    rows = p["native_contact_rows"]
    rest = ctx.getv(source, "rest_axial", None)
    if rest != None:
        require(len(rest["rows"]) == len(rows), "native rest clearance rows changed; prepare this face again")
        for k in ctx.steps(3):
            require(rest["bounds_mm"][0][k] <= rest["bounds_mm"][1][k], "invalid native rest model bounds")
    search = ctx.getv(source, "axis_search", False)
    require(search or not ctx.getv(source, "ball_center_interpolation", False), "native ball-center interpolation requires prepared axis search data")
    travel = ctx.getv(source, "machine_travel", None)
    initial = ctx.getv(source, "initial_ac_deg", None)
    links = ctx.getv(source,"access_links",[])
    link_axes = ctx.getv(source,"access_axes",[])
    side_search = ctx.getv(source,"link_search",False)
    link_axis_search = ctx.getv(source,"link_axis_search",False)
    turns = ctx.getv(source,"link_max_turns",1)
    require(not side_search or (search and travel != None and ctx.getv(source,"link_side_mm",0) >= 0.1),
            "native side exit search requires alternate axes and machine travel")
    require(len(links) == 0 or (side_search and len(links) == len(rows)),
            "native side exit rows changed; prepare this face again")
    require(not link_axis_search or (side_search and ctx.getv(source,"ball_center_interpolation",False)),
            "native link axis search requires enabled side exit search")
    require(len(link_axes) == 0 or (link_axis_search and len(link_axes) == len(links)),
            "native side exit axes changed; prepare this face again")
    require((travel == None and initial == None) or (search and travel != None and initial != None),
            "native machine travel requires prepared branch data")
    require(ctx.getv(source,"fixture_bounds_mm",None) == None or (search and travel != None),
            "native fixture axis search requires alternate axes and machine travel")
    require(not search or ctx.getv(source, "cavity_tool", None) != None, "native axis search requires a verified tool assembly")
    for j in ctx.steps(len(rows)):
        row = rows[j]
        access = links[j] if len(links)>0 else [[],[]]
        axes = link_axes[j] if len(link_axes)>0 else [[],[]]
        require((len(access[0]) > 0 or len(axes[0]) == 0) and (len(access[1]) > 0 or len(axes[1]) == 0),
                "native side exit axes changed; prepare this face again")
        require(rest == None or len(rest["rows"][j]) == len(row), "native rest clearance contacts changed; prepare this face again")
        for i in ctx.steps(len(row)):
            item = row[i]
            require(len(item) == (3 if search else 2), "native contact is missing its prepared tool-axis data")
            contact = item[0]
            normal = item[1]
            axis = item[2] if search else normal
            require(axis[2] >= 0.1, "native tool axis must face setup +Z")
            tip = [contact[0] + allowance * normal[0], contact[1] + allowance * normal[1], contact[2] + allowance * normal[2]]
            if search:
                require(abs(hypot(hypot(normal[0], normal[1]), normal[2]) - 1) < 1e-7
                        and abs(hypot(hypot(axis[0], axis[1]), axis[2]) - 1) < 1e-7
                        and normal[0]*axis[0] + normal[1]*axis[1] + normal[2]*axis[2] >= 0.2 - 1e-9,
                        "native tool axis does not keep contact on the ball end")
                tip = [tip[0] + radius*(normal[0]-axis[0]), tip[1] + radius*(normal[1]-axis[1]), tip[2] + radius*(normal[2]-axis[2])]
            if i == 0 or i == len(row) - 1:
                require(clear_z >= tip[2] + p["safe"], "native face clearance is below the cut")
                lift = (clear_z - tip[2]) / axis[2]
                clear = [tip[0] + lift * axis[0], tip[1] + lift * axis[1], clear_z]
            if i == 0:
                clear_axis = axis
                if len(access[0]) > 0:
                    clear = checked_native_side_link(ctx,access[0],axes[0],tip,axis,radius,clear_z,source["link_side_mm"],turns)
                    clear_axis = access_axis(axes[0],len(access[0])-1,axis)
                ctx.pose("rapid", clear, clear_axis)
                if len(access[0]) > 0:
                    for k in ctx.steps(len(access[0])-1):
                        index = len(access[0])-2-k
                        ctx.pose("approach", access[0][index], access_axis(axes[0],index,axis))
            ctx.pose("entry" if i == 0 else "cut", tip, axis)
            if i == len(row) - 1:
                clear_axis = axis
                if len(access[1]) > 0:
                    clear = checked_native_side_link(ctx,access[1],axes[1],tip,axis,radius,clear_z,source["link_side_mm"],turns)
                    clear_axis = access_axis(axes[1],len(access[1])-1,axis)
                    for k in ctx.steps(len(access[1])-1):
                        ctx.pose("retract", access[1][k], access_axis(axes[1],k,axis))
                ctx.pose("retract", clear, clear_axis)


def cross2(a, b, c):
    return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])


def intersect2(a, b, c, d):
    if (
        max(a[0], b[0]) + 1e-9 < min(c[0], d[0])
        or max(c[0], d[0]) + 1e-9 < min(a[0], b[0])
        or max(a[1], b[1]) + 1e-9 < min(c[1], d[1])
        or max(c[1], d[1]) + 1e-9 < min(a[1], b[1])
    ):
        return False
    return (
        cross2(a, b, c) * cross2(a, b, d) <= 0
        and cross2(c, d, a) * cross2(c, d, b) <= 0
    )


def validate_ring(ctx, ring):
    n = len(ring)
    area = 0
    for i in ctx.steps(n):
        a = ring[i]
        b = ring[(i + 1) % n]
        require(hypot(a[0] - b[0], a[1] - b[1]) > 0.0001, "duplicate polygon vertices")
        area = area + a[0] * b[1] - a[1] * b[0]
        for j in ctx.steps(i):
            if j != i - 1 and (j != 0 or i != n - 1):
                require(
                    not intersect2(a, b, ring[j], ring[(j + 1) % n]),
                    "self-intersecting polygon",
                )
    require(abs(area) > 0.000001, "degenerate polygon")
    return 1 if area > 0 else -1


def crossing(ctx, ring, x, y):
    inside = False
    for j in ctx.steps(len(ring)):
        a = ring[j]
        b = ring[(j + 1) % len(ring)]
        if (a[1] > y) != (b[1] > y):
            if x < a[0] + (y - a[1]) * (b[0] - a[0]) / (b[1] - a[1]):
                inside = not inside
    return inside


def separated(ctx, a, b):
    for i in ctx.steps(len(a)):
        for j in ctx.steps(len(b)):
            require(
                not intersect2(a[i], a[(i + 1) % len(a)], b[j], b[(j + 1) % len(b)]),
                "polygon boundaries touch or intersect",
            )


def edge_band(ctx,a,b,y,rad):
    dx=b[0]-a[0]
    dy=b[1]-a[1]
    length=hypot(dx,dy)
    boundary = []
    for h in ctx.steps(2):
        p = a if h == 0 else b
        if abs(y - p[1]) < rad:
            off = sqrt(max(0, rad * rad - (y - p[1]) ** 2))
            boundary.append(p[0] - off)
            boundary.append(p[0] + off)
        sign = -1 if h == 0 else 1
        vy = a[1] + sign * rad * dx / length
        if abs(dy) > 1e-12:
            t = (y - vy) / dy
            if 0 <= t <= 1:
                boundary.append(a[0] + t * dx - sign * rad * dy / length)
        elif abs(y - a[1]) < rad:
            boundary.append(a[0])
            boundary.append(b[0])
    if len(boundary)>1:
        edges=sorted(boundary)
        return [edges[0],edges[-1]]
    return []


def line_spans(ctx, ring, y, rad):
    blocked = []
    # End disks plus parallel offset edges bound the capsule around each segment.
    xs = []
    for i in ctx.steps(len(ring)):
        a = ring[i]
        b = ring[(i + 1) % len(ring)]
        dx = b[0] - a[0]
        dy = b[1] - a[1]
        if (a[1] > y) != (b[1] > y):
            xs.append(a[0] + dx * (y - a[1]) / dy)
        tube=edge_band(ctx,a,b,y,rad)
        if len(tube)>0:
            blocked.append(tube)
    xs = sorted(xs)
    spans = []
    for k in ctx.steps(len(xs) // 2):
        spans.append([xs[2 * k], xs[2 * k + 1]])
    return [spans, blocked]


def segment_gap(q, a, b):
    dx = b[0] - a[0]
    dy = b[1] - a[1]
    x = q[0] - a[0]
    y = q[1] - a[1]
    t = min(1, max(0, (x * dx + y * dy) / (dx * dx + dy * dy)))
    return hypot(x - t * dx, y - t * dy)


def raster_ring_clear(ctx, a, b, ring, rad):
    # A short chord between valid rows can still clip a concave corner.
    for i in ctx.steps(len(ring)):
        c = ring[i - 1]
        d = ring[i]
        if intersect2(a, b, c, d) or min(
            segment_gap(c, a, b), segment_gap(a, c, d), segment_gap(b, c, d)
        ) < rad - 1e-9:
            return False
    return True


def polygon(ctx, p, method, zigzag, connect):
    flips = 0
    ring = p["boundary"]
    n = len(ring)
    orient = validate_ring(ctx, ring)
    rad = p["dia"] / 2 + p["side"]
    total = p["depth"] - p["floor"]
    require(total > 0, "floor allowance consumes depth")
    if method == "poly_profile":
        inset = rad if p["offset"] == "inside" else -rad
        path = []
        for i in ctx.steps(n):
            a = ring[i - 1]
            b = ring[i]
            c = ring[(i + 1) % n]
            require(
                orient * cross2(a, b, c) > 1e-8,
                "profile requires a strictly convex boundary",
            )
            len1 = hypot(b[0] - a[0], b[1] - a[1])
            len2 = hypot(c[0] - b[0], c[1] - b[1])
            n1 = [orient * (a[1] - b[1]) / len1, orient * (b[0] - a[0]) / len1]
            n2 = [orient * (b[1] - c[1]) / len2, orient * (c[0] - b[0]) / len2]
            d = 1 + n1[0] * n2[0] + n1[1] * n2[1]
            require(d > 1e-8, "unresolved profile corner")
            path.append(
                [b[0] + inset * (n1[0] + n2[0]) / d, b[1] + inset * (n1[1] + n2[1]) / d]
            )
        for i in ctx.steps(n):
            for j in ctx.steps(n):
                a = ring[j]
                b = ring[(j + 1) % n]
                require(
                    orient * cross2(a, b, path[i]) / hypot(b[0] - a[0], b[1] - a[1])
                    >= inset - 1e-7,
                    "cutter does not fit offset contour",
                )
        path.append(path[0])
        for k in ctx.steps(ceil(total / p["down"])):
            z = -min(total, (k + 1) * p["down"])
            pts = []
            for i in ctx.steps(len(path)):
                pts.append([path[i][0], path[i][1], z])
            stroke(ctx, pts, p["safe"])
    else:
        require(p["step"] <= p["dia"], "stepover exceeds diameter")
        xs = []
        ys = []
        for i in ctx.steps(n):
            xs.append(ring[i][0])
            ys.append(ring[i][1])
        xs = sorted(xs)
        ys = sorted(ys)
        lo = ys[0] + rad
        hi = ys[-1] - rad
        require(hi > lo, "cutter wider than pocket")
        islands = p["poly_islands"]
        for h in ctx.steps(len(islands)):
            v = islands[h]
            validate_ring(ctx, v)
            require(crossing(ctx, ring, v[0][0], v[0][1]), "island outside pocket")
            separated(ctx, ring, v)
            for j in ctx.steps(h):
                separated(ctx, v, islands[j])
                require(
                    not crossing(ctx, islands[j], v[0][0], v[0][1])
                    and not crossing(ctx, v, islands[j][0][0], islands[j][0][1]),
                    "nested islands",
                )
        strokes = 0
        rows = max(1, ceil((hi - lo) / p["step"]))
        for k in ctx.steps(ceil(total / p["down"])):
            z = -min(total, (k + 1) * p["down"])
            last = []
            for h in ctx.steps(rows + 1):
                y = lo + (hi - lo) * h / rows
                outer = line_spans(ctx, ring, y, rad)
                wanted = outer[0]
                blocked = outer[1]
                for j in ctx.steps(len(islands)):
                    island = line_spans(ctx, islands[j], y, rad)
                    for part in ctx.steps(2):
                        for t in ctx.steps(len(island[part])):
                            blocked.append(island[part][t])
                spans = ctx.spans(xs[0], xs[-1], blocked, wanted)
                reverse = zigzag and h % 2 == 1
                if reverse:
                    flips = flips + len(spans)
                if zigzag and len(spans) == 0:
                    raster_end(ctx, last, p["safe"])
                    last = []
                for i in ctx.steps(len(spans)):
                    s = spans[-i - 1] if reverse else spans[i]
                    if zigzag:
                        start = [s[1] if reverse else s[0], y, z]
                        end = [s[0] if reverse else s[1], y, z]
                        join = connect and i == 0 and len(last) > 0 and abs(last[0] - start[0]) <= p["step"]
                        if join:
                            join = raster_ring_clear(ctx, last, start, ring, rad)
                            for j in ctx.steps(len(islands)):
                                join = join and raster_ring_clear(ctx, last, start, islands[j], rad)
                        raster_span(ctx, last, start, end, p["safe"], join)
                        last = end
                    else:
                        stroke(ctx, [[s[0], y, z], [s[1], y, z]], p["safe"])
                    strokes = strokes + 1
            raster_end(ctx, last, p["safe"])
        require(strokes > 0, "no reachable pocket area")
    return flips


def pencil_rest(ctx, p, method, zigzag, connect):
    r = p["dia"] / 2
    R = p["previous_dia"] / 2
    require(
        R > r and p["step"] <= 2 * r,
        "rest finishing needs a smaller ball and overlapping passes",
    )
    slope = p["slope"]
    half = (R - r) * slope / hypot(1, slope)
    n = max(1, ceil(half / p["step"]))
    safe = slope * half + (r + p["allow"]) * hypot(1, slope) - r + p["safe"]
    pts = []
    for j in ctx.steps(2 * n + 1):
        y = half * (j - n) / n
        z = slope * abs(y) + (r + p["allow"]) * hypot(1, slope) - r
        reverse = zigzag and j % 2 == 1
        # The centre row splits the V, so each turn follows one planar flank.
        pts.append([p["length"] if reverse else 0, y, z])
        pts.append([0 if reverse else p["length"], y, z])
        if not connect or j == 2 * n:
            stroke(ctx, pts, safe)
            pts = []
    return n if zigzag else 0


def thread_external(ctx, p, method):
    rad = p["radius"] - p["thread_depth"] + p["dia"] / 2
    require(p["thread_depth"] < p["radius"], "thread passes centre")
    clear = p["radius"] + p["dia"] / 2 + p["safe"]
    sign = 1 if p["hand"] == "right" else -1
    pts = circle(
        ctx, 0, 0, rad, -p["depth"], 0, p["depth"] / p["pitch"], sign, p["chord"]
    )
    ctx.move("rapid", clear, 0, p["safe"])
    ctx.move("entry", clear, 0, -p["depth"])
    for i in ctx.steps(len(pts)):
        q = pts[i]
        ctx.move("cut", q[0], q[1], q[2])
    phi = sign * 2 * pi * p["depth"] / p["pitch"]
    ctx.move("cut", clear * cos(phi), clear * sin(phi), 0)
    ctx.move("retract", clear * cos(phi), clear * sin(phi), p["safe"])


def machine_program(ctx, p, method, axes, moves, rpm, feed, entry, linear, rotary):
    # Canonical words of the LinuxCNC virtual machine program. C-axis live tooling
    # requires a machine-specific spindle/servo handoff and is handled by events.
    turn = axes == "XZ_radius" or axes == "XZ+phase"
    indexed = axes == "XYZA" or axes == "XYZAC"
    require(
        turn or indexed or axes == "XYZ+phase",
        "live-tool C-axis NC needs an OEM spindle handoff",
    )
    mode = [
        ["G", 21],
        ["G", 90],
        ["G", 18 if turn else 17],
        ["G", 40],
        ["G", 49],
        ["G", 80],
        ["G", 54],
        ["G", 94],
        ["G", 97],
        ["G", 61.1],
    ]
    if turn:
        mode.append(["G", 8])
    lines = [mode]
    if method == "turn_thread":
        # The synchronized stroke starts in air. Additional axial approach
        # length shifts the phase at the face by 360/starts for each start.
        lead = p["pitch"] * p["starts"]
        od = p["thread_side"] == "outside"
        clear = p["radius"] + p["safe"] if od else max(0, p["radius"] - p["safe"])
        run_in = ceil(p["safe"] / lead) * lead
        lines.append([["G", 0], ["X", clear], ["Z", run_in + lead]])
        lines.append([["M", 3 if p["hand"] == "right" else 4], ["S", rpm]])
        for i in ctx.steps(p["starts"]):
            offset = (
                lead * i / p["starts"]
                if p["hand"] == "right"
                else lead * ((p["starts"] - i) % p["starts"]) / p["starts"]
            )
            z0 = run_in + offset
            for k in ctx.steps(ceil(p["thread_depth"] / p["down"])):
                cut = min(p["thread_depth"], (k + 1) * p["down"])
                x = p["radius"] - cut if od else p["radius"] + cut
                lines.append([["G", 0], ["X", clear], ["Z", z0]])
                lines.append([["G", 1], ["X", x], ["F", entry]])
                lines.append([["G", 33], ["Z", -p["turn_len"]], ["K", lead]])
                lines.append([["G", 0], ["X", clear]])
    elif method == "tap":
        q = p["holes"][0]
        lines.append([["G", 0], ["X", q[0]], ["Y", q[1]], ["Z", p["safe"]]])
        lines.append([["M", 3 if p["hand"] == "right" else 4], ["S", rpm]])
        for i in ctx.steps(len(p["holes"])):
            q = p["holes"][i]
            lines.append([["G", 0], ["X", q[0]], ["Y", q[1]], ["Z", p["safe"]]])
            lines.append([["G", 1], ["Z", 0], ["F", entry]])
            lines.append([["G", 33.1], ["Z", -p["depth"]], ["K", p["pitch"]]])
            lines.append([["G", 0], ["Z", p["safe"]]])
    else:
        for i in ctx.steps(len(moves)):
            m = moves[i]
            q = m["xyz"]
            rapid = m["kind"] == "rapid" or m["kind"] == "retract"
            g = 0 if i == 0 or (turn and rapid) else 1
            row = [["G", g], ["X", q[0]]]
            if not turn:
                row.append(["Y", q[1]])
            row.append(["Z", q[2]])
            if indexed:
                ac = m["ac_deg"]
                row.append(["A", ac[0]])
                if axes == "XYZAC":
                    row.append(["C", ac[1]])
            if i > 0 and g == 1:
                speed = entry if m["kind"] == "entry" else feed
                if indexed:
                    prev = moves[i - 1]["xyz"]
                    last = moves[i - 1]["ac_deg"]
                    dx = q[0] - prev[0]
                    dy = q[1] - prev[1]
                    dz = q[2] - prev[2]
                    travel = hypot(hypot(dx, dy), dz)
                    da = abs(ac[0] - last[0])
                    dc = abs(ac[1] - last[1])
                    # Include tangential travel on unwrapped rotary contours.
                    tangent = 0
                    if method == "wrap_a" or method == "rotary_a":
                        tangent = p["radius"] * radians(da)
                    minutes = max(
                        hypot(travel, tangent) / (linear if rapid else speed),
                        max(da, dc) / rotary,
                        max(abs(dx), abs(dy), abs(dz)) / linear,
                        0.02 / 60,
                    )
                    speed = 1 / minutes
                row.append(["F", speed])
            lines.append(row)
            if i == 0:
                lines.append([["M", 3], ["S", rpm]])
                if indexed:
                    lines.append([["G", 93]])
        if indexed:
            lines.append([["G", 94]])
    lines.append([["M", 5]])
    lines.append([["M", 2]])
    return lines


def adaptive_pocket(ctx, p, method):
    regions = p["prepared"]["regions"]
    for level in ctx.steps(ceil(p["depth"] / p["down"])):
        top = -min(p["depth"], level * p["down"])
        bottom = -min(p["depth"], (level + 1) * p["down"])
        for i in ctx.steps(len(regions)):
            reg = regions[i]
            x = reg["center"][0]
            y = reg["center"][1]
            start = reg["start"]
            r = hypot(start[0] - x, start[1] - y)
            require(
                0 < r <= p["prepared"]["diameter"] / 2, "invalid adaptive entry helix"
            )
            turns = max(1, ceil((top - bottom) / (2 * pi * r * tan(radians(3)))))
            pts = circle(ctx, x, y, r, top, bottom, turns, -1, 0.005)
            base = circle(ctx, x, y, r, bottom, bottom, 1, -1, 0.005)
            ctx.move("rapid", x + r, y, p["safe"])
            for j in ctx.steps(len(pts)):
                ctx.move("entry", pts[j][0], pts[j][1], pts[j][2])
            for j in ctx.steps(len(base)):
                ctx.move("cut", base[j][0], base[j][1], bottom)
            ctx.move("cut", start[0], start[1], bottom)
            runs = reg["runs"]
            for j in ctx.steps(len(runs)):
                run = runs[j]
                first = run[0]
                if j > 0:
                    ctx.move("rapid", first[0], first[1], p["safe"])
                    ctx.move("entry", first[0], first[1], bottom)
                for k in ctx.steps(len(run)):
                    q = run[k]
                    ctx.move("cut", q[0], q[1], bottom)
                last = run[-1]
                ctx.move("retract", last[0], last[1], p["safe"])


def xy_cross(a, b, p):
    return (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])


def facet_interval(ctx, tri, a, b, band, threshold):
    area = xy_cross(tri[0], tri[1], tri[2])
    if abs(area) < 1e-10:
        return [0, 0]
    if band != 0:
        u = [tri[1][0] - tri[0][0], tri[1][1] - tri[0][1], tri[1][2] - tri[0][2]]
        v = [tri[2][0] - tri[0][0], tri[2][1] - tri[0][1], tri[2][2] - tri[0][2]]
        steep = (
            hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2])
            >= abs(area) * threshold
        )
        if steep != (band == 1):
            return [0, 0]
    lo = 0
    hi = 1
    for k in ctx.steps(3):
        left = tri[k]
        right = tri[(k + 1) % 3]
        f = xy_cross(left, right, a) / area
        g = xy_cross(left, right, b) / area
        if f < 0 and g < 0:
            return [0, 0]
        if f < 0 and g >= 0:
            lo = max(lo, f / (f - g))
        if f >= 0 and g < 0:
            hi = min(hi, f / (f - g))
    return [lo, hi]


def mesh_intervals(ctx, p, a, b, band):
    mesh = p["surface_mesh"]
    spans = []
    threshold = tan(radians(ctx.getv(p, "split_angle", 45)))
    for i in ctx.steps(len(mesh)):
        v = facet_interval(ctx, mesh[i], a, b, band, threshold)
        if v[1] > v[0] + 1e-10:
            spans.append(v)
    return ctx.spans(0, 1, [], spans)


def link_surface_rows(ctx, p, moves, step):
    # These surface planners produce independent, already oriented strokes.
    # Keep the original tips and only replace a positioning sequence when
    # the entire short chord lies on the patch and clears the ball envelope.
    starts = []
    ends = []
    for i in ctx.steps(len(moves)):
        if moves[i]["kind"] == "entry":
            starts.append(i)
        if moves[i]["kind"] == "retract":
            ends.append(i - 1)
    mesh = p["surface_mesh"]
    # Avoid quadratic work on large imported faces. Keep the original lifts
    # if checking the turns would exceed the recipe workload budget.
    if len(starts) * len(mesh) > 40000:
        return moves
    prior = []
    prior_open = False
    for i in ctx.steps(len(starts)):
        first = starts[i]
        last = ends[i]
        a = moves[first]["xyz"]
        b = moves[last]["xyz"]
        opened = hypot(b[0] - a[0], b[1] - a[1]) > 1e-8
        join = False
        if opened and prior_open:
            gap = hypot(a[0] - prior[0], a[1] - prior[1])
            if 1e-9 < gap <= min(step, p["dia"]) + 1e-8 and abs(a[2] - prior[2]) <= step + 1e-8:
                spans = mesh_intervals(ctx, p, prior, a, 0)
                if len(spans) == 1 and spans[0][0] == 0 and spans[0][1] == 1:
                    z = ctx.ball_chord(mesh, prior, a, p["dia"] / 2, p["allow"])
                    join = prior[2] >= z[0] - 1e-9 and a[2] >= z[1] - 1e-9
        if not join:
            if i > 0:
                q = moves[ends[i - 1] + 1]["xyz"]
                ctx.move("retract", q[0], q[1], q[2])
            q = moves[first - 1]["xyz"]
            ctx.move("rapid", q[0], q[1], q[2])
        for j in ctx.steps(last - first + 1):
            q = moves[first + j]["xyz"]
            ctx.move("entry" if j == 0 and not join else "cut", q[0], q[1], q[2])
        prior = b
        prior_open = opened
    if len(ends) > 0:
        q = moves[ends[-1] + 1]["xyz"]
        ctx.move("retract", q[0], q[1], q[2])
    return ctx.take_moves()


def mesh_project_line(ctx, p, a, b, band, safe, last, join, reverse, retract):
    mesh = p["surface_mesh"]
    intervals = mesh_intervals(ctx, p, a, b, band)
    for i in ctx.steps(len(intervals)):
        v = intervals[-i - 1] if reverse else intervals[i]
        if reverse:
            v = [v[1], v[0]]
        x0 = a[0] + v[0] * (b[0] - a[0])
        y0 = a[1] + v[0] * (b[1] - a[1])
        x1 = a[0] + v[1] * (b[0] - a[0])
        y1 = a[1] + v[1] * (b[1] - a[1])
        if join and i == 0 and len(last) > 0:
            # Only connect adjacent rows inside one continuous slope band.
            gap = hypot(x0 - last[0], y0 - last[1])
            if 1e-7 < gap <= p["surface_step"] + 1e-9:
                first = [x0, y0, 0]
                spans = mesh_intervals(ctx, p, last, first, band)
                if len(spans) == 1 and spans[0][0] == 0 and spans[0][1] == 1:
                    link = ctx.ball_chord(mesh, last, first, p["dia"] / 2, p["allow"])
                    ctx.move("cut", last[0], last[1], link[0])
                    ctx.move("cut", x0, y0, link[1])
                    last = first
        n = max(1, ceil(hypot(x1 - x0, y1 - y0) / min(p["surface_step"], p["dia"] / 2)))
        for k in ctx.steps(n):
            start = [x0 + (x1 - x0) * k / n, y0 + (y1 - y0) * k / n, 0]
            end = [x0 + (x1 - x0) * (k + 1) / n, y0 + (y1 - y0) * (k + 1) / n, 0]
            height = ctx.ball_chord(mesh, start, end, p["dia"] / 2, p["allow"])
            if (
                len(last) == 0
                or (retract and i == 0 and k == 0)
                or hypot(start[0] - last[0], start[1] - last[1]) > 0.0000001
            ):
                if len(last) > 0:
                    ctx.move("retract", last[0], last[1], safe)
                ctx.move("rapid", start[0], start[1], safe)
                ctx.move("entry", start[0], start[1], height[0])
            else:
                ctx.move("cut", start[0], start[1], height[0])
            ctx.move("cut", end[0], end[1], height[1])
            last = end
    return [last, len(intervals)]


def surface_strip(ctx, p, axis, pos):
    # A parallel row and its incoming turn can only contact facets within
    # the adjacent stepover plus the entire ball envelope, including stock.
    mesh = p["surface_mesh"]
    reach = p["dia"] / 2 + p["allow"] + 0.001 + p["surface_step"] + 1e-7
    strip = []
    for i in ctx.steps(len(mesh)):
        f = mesh[i]
        if (min(f[0][axis], f[1][axis], f[2][axis]) <= pos + reach
            and max(f[0][axis], f[1][axis], f[2][axis]) >= pos - reach):
            strip.append(f)
    return {"surface_mesh":strip, "dia":p["dia"], "allow":p["allow"],
            "surface_step":p["surface_step"], "split_angle":p["split_angle"]}


def projected_layers(ctx, top, down, safe):
    # Clamp each chord upwards to the current Z limit. Keep the original
    # XY envelope and never bridge gaps between already cleared segments.
    source = ctx.take_moves()
    bottom = top
    for i in ctx.steps(len(source)):
        bottom = min(bottom, source[i]["xyz"][2])
    require(bottom < top, "no projected cut below stock top")
    for layer in ctx.steps(ceil((top - bottom) / down)):
        previous = top - layer * down
        limit = previous - down
        last = []
        for i in ctx.steps(len(source) - 1):
            a = source[i]["xyz"]
            b = source[i+1]["xyz"]
            if source[i+1]["kind"] == "cut" and min(a[2], b[2]) < previous - 1e-9:
                start = [a[0], a[1], max(a[2], limit)]
                end = [b[0], b[1], max(b[2], limit)]
                if len(last) == 0:
                    ctx.move("rapid", start[0], start[1], safe)
                    ctx.move("entry", start[0], start[1], start[2])
                # Adjacent chord solves can differ by roundoff at the same XY.
                if start[0] != end[0] or start[1] != end[1] or abs(start[2] - end[2]) > 1e-9:
                    ctx.move("cut", end[0], end[1], end[2])
                last = end
            elif len(last) > 0:
                raster_end(ctx, last, safe)
                last = []
        raster_end(ctx, last, safe)


def mesh_patterns(ctx, p, method, zigzag, connect):
    flips = 0
    # Radial rows can share a centre point even when lifting is requested.
    retract = zigzag and not connect
    mesh = p["surface_mesh"]
    lo = mesh[0][0]
    hi = lo
    for i in ctx.steps(len(mesh)):
        for k in ctx.steps(3):
            q = mesh[i][k]
            lo = [min(lo[0], q[0]), min(lo[1], q[1]), min(lo[2], q[2])]
            hi = [max(hi[0], q[0]), max(hi[1], q[1]), max(hi[2], q[2])]
    safe = hi[2] + p["safe"] + p["allow"] + 0.002
    down = ctx.getv(p, "down", 0)
    top = ctx.getv(p, "stock_top_mm", hi[2])
    if down > 0:
        require(top >= hi[2] - 1e-7, "projection stock top below model")
        safe = max(safe, top + p["safe"])
    step = p["surface_step"]
    require(step <= p["dia"], "mesh stepover exceeds cutter diameter")
    center = ctx.getv(p, "pattern_center", [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2])
    x = center[0]
    y = center[1]
    radius = hypot(
        max(abs(lo[0] - x), abs(hi[0] - x)), max(abs(lo[1] - y), abs(hi[1] - y))
    )
    require(radius > 0, "degenerate machining patch")
    last = []
    if method == "mesh_radial":
        n = max(3, ceil(2 * pi * radius / step))
        join = False
        for i in ctx.steps(n):
            t = 2 * pi * i / n
            reverse = zigzag and i % 2 == 1
            row = mesh_project_line(
                ctx,
                p,
                center,
                [x + radius * cos(t), y + radius * sin(t)],
                0,
                safe,
                last,
                join,
                reverse,
                retract,
            )
            last = row[0]
            join = connect and row[1] > 0
            if reverse:
                flips = flips + row[1]
    elif method == "mesh_spiral":
        turns = ceil(radius / step) + 1
        angle = 2 * pi * turns
        n = ceil(angle * sqrt((turns * step + step / pi) / (8 * p["chord"])))
        prior = center
        for i in ctx.steps(n):
            t = (i + 1) * angle / n
            r = t * step / (2 * pi)
            end = [x + r * cos(t), y + r * sin(t)]
            last = mesh_project_line(ctx, p, prior, end, 0, safe, last, False, False, False)[0]
            prior = end
    else:
        for band in ctx.steps(2):
            join = False
            span = hi[band] - lo[band]
            n = max(1, ceil(span / step))
            for i in ctx.steps(n + 1):
                pos = lo[band] + span * i / n
                a = [pos, lo[1]] if band == 0 else [lo[0], pos]
                b = [pos, hi[1]] if band == 0 else [hi[0], pos]
                reverse = zigzag and i % 2 == 1
                patch = surface_strip(ctx, p, band, pos) if len(mesh) > 100 else p
                row = mesh_project_line(ctx, patch, a, b, band + 1, safe, last, join, reverse, retract)
                last = row[0]
                join = connect and row[1] > 0
                if reverse:
                    flips = flips + row[1]
    require(len(last) > 0, "no reachable projected mesh curve")
    ctx.move("retract", last[0], last[1], safe)
    if down > 0:
        projected_layers(ctx, top, down, safe)
    return flips


def xy_arc(ctx, p, method):
    cx = p["arc_center"][0]
    cy = p["arc_center"][1]
    radius = p["radius"]
    sweep = radians(p["sweep_deg"])
    require(abs(sweep) > 1e-6, "arc sweep must be nonzero")
    start = radians(p["arc_start_deg"])
    sections = ceil(abs(sweep) / (pi / 2))
    tol = min(p["chord"], 0.01, radius / 100)
    steps = max(1, ceil(abs(sweep) / (sections * 2 * acos(1 - tol / radius))))
    x0 = cx + radius * cos(start)
    y0 = cy + radius * sin(start)
    for level in ctx.steps(ceil(p["depth"] / p["down"])):
        z = -min(p["depth"], (level + 1) * p["down"])
        ctx.move("rapid", x0, y0, p["safe"])
        ctx.move("entry", x0, y0, z)
        for i in ctx.steps(sections):
            for j in ctx.steps(steps):
                a = start + sweep * (i + (j + 1) / steps) / sections
                x = cx + radius * cos(a)
                y = cy + radius * sin(a)
                ctx.arc_move(x, y, z, j + 1 == steps, tol)
        ctx.move("retract", x, y, p["safe"])
