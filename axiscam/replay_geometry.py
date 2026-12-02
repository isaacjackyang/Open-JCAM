"""Describe the work-coordinate stock, reference surfaces and cutter sweeps for replay."""

from .regions import local_point
from .recipes import require
from math import ceil


def stock_geometry(ctx, part, reports, trace):
    require(ctx.getv(part, "milling_stock", None) == None, "imported voxel stock requires verified NC replay")
    setup = ctx.lookup(part["setups"], reports[0]["setup"])
    origin = setup["origin_mm"]
    previous = part["machine"]["park"]
    segments = []
    target = []
    grid = []
    grid_cell = 0
    bounds = []
    source = "path_bounds"
    roles = []
    for i in ctx.steps(len(reports)):
        rep = reports[i]
        require(
            rep["setup"] == setup["id"] and rep["plan"]["coordinates"] == "XYZ",
            "stock replay requires one setup and fixed XYZ tool axes",
        )
        tool = ctx.lookup(part["tools"], rep["tool"])
        role = tool["role"]
        method = rep["job"]["method"]
        require(
            role == "flat"
            or role == "ball"
            or (
                role == "drill"
                and (
                    method == "drill"
                    or method == "spot"
                    or method == "peck"
                    or method == "chip_break"
                )
            ),
            "unsupported cutter shape in stock replay",
        )
        p = rep["job"]["parameters"]
        if i == 0 and len(rep["target_grid"]) > 0:
            grid = rep["target_grid"]
            grid_cell = p["cell"]
            low = -0.001
            for j in ctx.steps(len(grid)):
                for k in ctx.steps(len(grid[j])):
                    low = min(low, grid[j][k])
            bounds = [
                [0, 0, min(ctx.getv(p, "base", low), low)],
                [len(grid[0]) * grid_cell, len(grid) * grid_cell, 0],
            ]
            source = "operation_grid"
        roles.append(
            {
                "tool": tool["id"],
                "shape": role,
                "radius_mm": tool["diameter_mm"] / 2,
                "angle_deg": ctx.getv(
                    tool, "point_angle_deg", ctx.getv(p, "angle", 118)
                ),
            }
        )
    records = ctx.getv(ctx.getv(part, "cad", {}), "faces", [])
    have_cad = False
    for i in ctx.steps(len(records)):
        tris = records[i]["triangles_mm"]
        for j in ctx.steps(len(tris)):
            tri = []
            for k in ctx.steps(3):
                q = local_point(tris[j][k], setup)
                tri.append(q)
                if not have_cad:
                    cad_lo = q
                    cad_hi = q
                    have_cad = True
                cad_lo = [
                    min(cad_lo[0], q[0]),
                    min(cad_lo[1], q[1]),
                    min(cad_lo[2], q[2]),
                ]
                cad_hi = [
                    max(cad_hi[0], q[0]),
                    max(cad_hi[1], q[1]),
                    max(cad_hi[2], q[2]),
                ]
            target.append(tri)
    if len(bounds) == 0 and have_cad:
        bounds = [
            [cad_lo[0], cad_lo[1], min(cad_lo[2], max(0, cad_hi[2]) - 0.01)],
            [cad_hi[0], cad_hi[1], max(0, cad_hi[2])],
        ]
        source = "cad_bounds"
    labels = []
    n = -1
    last_path = -2
    pass_id = -1
    for i in ctx.steps(len(trace)):
        m = trace[i]
        if m["kind"] == "begin":
            n = n + 1
            last_path = -2
            pass_id = -1
            moves = reports[n]["plan"]["moves"]
        q = m["q"]
        src = m["source"]
        if src >= 0:
            path = moves[src]["path"]
            if path != last_path:
                pass_id = len(labels)
                labels.append(
                    {
                        "operation": reports[n]["id"],
                        "tool": roles[n]["tool"],
                        "path": path,
                        "first_step": i,
                    }
                )
                last_path = path
        if i > 0 and (
            q[0] != previous[0] or q[1] != previous[1] or q[2] != previous[2]
        ):
            a = [
                previous[0] - origin[0],
                previous[1] - origin[1],
                previous[2] - origin[2],
            ]
            b = [q[0] - origin[0], q[1] - origin[1], q[2] - origin[2]]
            cutting = m["kind"] == "entry" or m["kind"] == "cut"
            segments.append([i, n, pass_id, a, b, cutting])
            if m["kind"] == "cut":
                r = roles[n]["radius_mm"]
                if len(bounds) == 0 and source == "path_bounds":
                    path_lo = [b[0] - r, b[1] - r, min(-0.01, b[2])]
                    path_hi = [b[0] + r, b[1] + r, max(0, b[2])]
                    source = "inferred"
                if source == "inferred":
                    path_lo = [
                        min(path_lo[0], a[0] - r, b[0] - r),
                        min(path_lo[1], a[1] - r, b[1] - r),
                        min(path_lo[2], a[2], b[2]),
                    ]
                    path_hi = [
                        max(path_hi[0], a[0] + r, b[0] + r),
                        max(path_hi[1], a[1] + r, b[1] + r),
                        max(path_hi[2], a[2], b[2]),
                    ]
        previous = q
    if source == "inferred":
        bounds = [path_lo, path_hi]
    cfg = ctx.getv(part, "inspection_stock", {})
    if ctx.getv(cfg, "min_mm", None) != None or ctx.getv(cfg, "max_mm", None) != None:
        require(
            ctx.getv(cfg, "min_mm", None) != None
            and ctx.getv(cfg, "max_mm", None) != None,
            "enter both stock corners",
        )
        bounds = [cfg["min_mm"], cfg["max_mm"]]
        source = "explicit"
    require(len(bounds) > 0, "set stock bounds for material replay")
    lo = bounds[0]
    hi = bounds[1]
    w = hi[0] - lo[0]
    h = hi[1] - lo[1]
    require(min(w, h, hi[2] - lo[2]) > 0, "invalid inspection stock bounds")
    pitch = ctx.getv(cfg, "pitch_mm", max(0.01, max(w, h) / 128))
    nx = ceil(w / pitch)
    ny = ceil(h / pitch)
    require(
        nx * ny <= 250000, "material replay exceeds 250000 cells; increase grid pitch"
    )
    return {
        "setup": setup["id"],
        "bounds_mm": bounds,
        "bounds_source": source,
        "nx": nx,
        "ny": ny,
        "cell_mm": [w / nx, h / ny],
        "triangles": target,
        "grid": grid,
        "grid_cell": grid_cell,
        "shapes": roles,
        "passes": labels,
        "segments": segments,
        "last_step": len(trace) - 1,
    }


def exact_geometry(ctx, part, reports, trace):
    require(ctx.getv(part, "milling_stock", None) == None, "imported voxel stock requires verified NC replay")
    # Only the bounds and the machine trace are used; the display grid has no precision role.
    cfg = ctx.overlay(ctx.getv(part, "inspection_stock", {}), {"pitch_mm": 10000})
    data = stock_geometry(
        ctx, ctx.overlay(part, {"inspection_stock": cfg}), reports, trace
    )
    tools = []
    for i in ctx.steps(len(reports)):
        rep = reports[i]
        t = ctx.lookup(part["tools"], rep["tool"])
        shape = ctx.overlay(
            data["shapes"][i], {"flute_mm": t["flute_mm"], "operation": rep["id"]}
        )
        if rep["job"]["method"] == "xy_arc" and not ctx.getv(rep["plan"],"linearized_fixture_arc",False):
            shape = ctx.overlay(
                shape, {"arc_center": rep["job"]["parameters"]["arc_center"]}
            )
        tools.append(shape)
    return {
        "bounds_mm": data["bounds_mm"],
        "bounds_source": data["bounds_source"],
        "segments": data["segments"],
        "tools": tools,
        "passes": data["passes"],
        "last_step": data["last_step"],
        "setup": ctx.lookup(part["setups"], data["setup"]),
    }


def playback_segments(ctx, segments, shapes):
    # Split long cutting moves for incremental display. Keep integral trace
    # positions at the original NC endpoints and leave positioning moves intact.
    result = []
    for i in ctx.steps(len(segments)):
        move = segments[i]
        a = move[3]
        b = move[4]
        length = max(abs(b[0] - a[0]), abs(b[1] - a[1]), abs(b[2] - a[2]))
        radius = shapes[move[1]]["radius_mm"]
        count = min(8, max(1, ceil(length / max(1, radius)))) if move[5] else 1
        previous = a
        for j in ctx.steps(count):
            t = (j + 1) / count
            end = b
            if j + 1 < count:
                end = []
                for k in ctx.steps(3):
                    end.append(a[k] + t * (b[k] - a[k]))
            result.append([move[0] - 1 + t, move[1], move[2], previous, end, move[5]])
            previous = end
    return result
