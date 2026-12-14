"""Describe the work-coordinate stock, reference surfaces and cutter sweeps for replay."""

from .flow_recipes import cutting_sections, linear_frame, swept_collision
from .regions import dot3, local_point
from .recipes import require
from .rotary_fixtures import rotary_stock_body
from math import ceil, cos, radians, sin, tan


def stock_geometry(ctx, part, reports, trace):
    return replay_geometry(ctx, part, reports, trace, False, False)


def stock_transform(ctx, setup, reference, q, pivot):
    # Undo the table's outer A and inner C rotations, then change setups.
    a = radians(q[3])
    c = radians(q[4])
    sa = sin(a)
    ca = cos(a)
    sc = sin(c)
    cc = cos(c)
    axes = setup["model_axes"]
    columns = [[cc,-sc,0],[ca*sc,ca*cc,-sa],[sa*sc,sa*cc,ca]]
    basis = []
    for i in ctx.steps(3):
        col = columns[i]
        basis.append([col[0]*axes[0][0]+col[1]*axes[1][0]+col[2]*axes[2][0],
                      col[0]*axes[0][1]+col[1]*axes[1][1]+col[2]*axes[2][1],
                      col[0]*axes[0][2]+col[1]*axes[1][2]+col[2]*axes[2][2]])
    origin = setup["origin_mm"]
    dx = origin[0]-pivot[0]
    dy = origin[1]-pivot[1]
    dz = origin[2]-pivot[2]
    ref_axes = reference["model_axes"]
    offset = local_point(setup["model_origin_mm"],reference)
    rows = []
    for i in ctx.steps(3):
        axis = ref_axes[i]
        row = [dot3(axis,basis[0]),dot3(axis,basis[1]),dot3(axis,basis[2])]
        base = [dot3(axis,axes[0]),dot3(axis,axes[1]),dot3(axis,axes[2])]
        rows.append([row[0],row[1],row[2],offset[i]+dx*(row[0]-base[0])+dy*(row[1]-base[1])+dz*(row[2]-base[2])])
    return rows


def stock_joint(q, origin):
    return [q[0] - origin[0], q[1] - origin[1], q[2] - origin[2], q[3], q[4]]


def replay_tool(ctx, tool, job, rotary, exact):
    role = tool["role"]
    method = job["method"]
    p = job["parameters"]
    radius = tool["diameter_mm"] / 2
    flute = tool["flute_mm"]
    angle = ctx.getv(tool, "point_angle_deg", ctx.getv(p, "angle", 118))
    shape = {"tool": tool["id"], "shape": role, "radius_mm": radius,
             "flute_mm": flute, "angle_deg": angle}
    if role == "bull":
        return ctx.overlay(shape, {"corner_radius_mm":tool["corner_radius_mm"]})
    if role == "v":
        return ctx.overlay(shape, {"angle_deg":tool["v_angle_deg"],"tip_radius_mm":tool["tip_radius_mm"]})
    if method == "t_slot":
        require(exact, "T-slot undercuts require exact solid or voxel stock replay")
        return ctx.overlay(shape, {"shape":"flat","flute_mm":p["head_h"],"neck_diameter_mm":p["neck"],
                                   "stickout_mm":tool["stickout_mm"]})
    thread = method == "thread_mill" or method == "thread_external"
    hole_finish = method == "ream" or method == "bore" or method == "counterbore" or method == "enlarge"
    if exact and (thread or hole_finish):
        profile = cutting_sections(ctx, tool)
        require(len(profile) > 0, "exact thread milling requires measured cutting sections in the tool record"
                if thread else "exact hole finishing requires measured cutting sections in the tool record")
        sections = []
        for i in ctx.steps(len(profile)):
            s = profile[i]
            sections.append([s["start_mm"], s["end_mm"], s["start_diameter_mm"] / 2, s["end_diameter_mm"] / 2])
        return ctx.overlay(shape, {"shape": "cutting_profile", "sections": sections,
                                   "flute_mm": sections[len(sections) - 1][1]})
    if exact and (method == "engrave" or method == "chamfer" or method == "deburr" or method == "countersink"):
        require(0 < angle < 180, "pointed taper requires a tool angle below 180 degrees")
        slope = tan(radians(angle / 2))
        end_radius = min(radius, flute * slope)
        return ctx.overlay(shape, {"shape": "taper", "flute_mm": min(flute, radius / slope),
                                   "radius_mm": end_radius, "tip_radius_mm": 0, "end_radius_mm": end_radius})
    if exact and method == "dovetail":
        head = p["head_h"]
        require(head <= flute, "form cutter head height exceeds the cutting length in its tool record")
        top_radius = radius - head * tan(radians(p["flank"]))
        return ctx.overlay(shape, {"shape": "taper", "flute_mm": head,
                                   "tip_radius_mm": radius, "end_radius_mm": top_radius})
    require(
        role == "flat" or role == "ball"
        or (role == "drill" and (rotary or method == "drill" or method == "spot"
                                 or method == "peck" or method == "chip_break")),
        "unsupported cutter shape in stock replay",
    )
    return shape


def replay_geometry(ctx, part, reports, trace, rotary, exact):
    require(ctx.getv(part, "milling_stock", None) == None, "imported voxel stock requires verified NC replay")
    setup = ctx.lookup(part["setups"], reports[0]["setup"])
    origin = setup["origin_mm"]
    machine = part["machine"]
    previous = machine["park"]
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
            rotary or (rep["setup"] == setup["id"] and rep["plan"]["coordinates"] == "XYZ"),
            "stock replay requires one setup and fixed XYZ tool axes",
        )
        tool = ctx.lookup(part["tools"], rep["tool"])
        p = rep["job"]["parameters"]
        if i == 0 and not rotary and len(rep["target_grid"]) > 0:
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
        roles.append(replay_tool(ctx, tool, rep["job"], rotary, exact))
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
    cfg = ctx.getv(part, "inspection_stock", {})
    if ctx.getv(cfg, "min_mm", None) != None or ctx.getv(cfg, "max_mm", None) != None:
        require(
            ctx.getv(cfg, "min_mm", None) != None and ctx.getv(cfg, "max_mm", None) != None,
            "enter both stock corners",
        )
        bounds = [cfg["min_mm"], cfg["max_mm"]]
        source = "explicit"
    if rotary:
        require(len(bounds)>0, "rotary exact stock requires a configured blank or CAD envelope")
        blank_part = ctx.overlay(part,{"inspection_stock":{"min_mm":bounds[0],"max_mm":bounds[1]}})
        layout = ctx.getv(machine,"layout","moving_spindle")
        pivot = machine["pivot_mm"]
        table = "table_a" if machine["model"] == "xyza" else "table_ac"
        envelope = {"frame":table,"layout":layout,"pivot":pivot}
        if machine["model"] == "xyza":
            require(previous[4] == 0, "indexed exact stock requires zero C on an XYZA machine")
    labels = []
    frames = []
    rotary_axes = []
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
            if rotary:
                active = ctx.lookup(part["setups"],reports[n]["setup"])
                origin = active["origin_mm"]
                blank = rotary_stock_body(ctx,blank_part,active,envelope)
                r = roles[n]["radius_mm"]
                cutter = {"frame":"spindle","axis_factors":linear_frame("spindle",layout),
                          "min_mm":[-r,-r,0],"max_mm":[r,r,roles[n]["flute_mm"]]}
                transform = stock_transform(ctx,active,setup,previous,pivot)
                rotary_axes.append({"base":stock_transform(ctx,active,setup,[0,0,0,0,0],pivot),
                                    "pivot_mm":[pivot[0]-origin[0],pivot[1]-origin[1],pivot[2]-origin[2]]})
        q = m["q"]
        src = m["source"]
        cutting = m["kind"] == "entry" or m["kind"] == "cut"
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
        turning = rotary and (q[3] != previous[3] or q[4] != previous[4])
        if turning:
            require(machine["model"] == "xyzac" or q[4] == 0, "indexed exact stock requires zero C on an XYZA machine")
            if cutting:
                require(roles[n]["shape"] != "drill", "exact drill sweep requires fixed rotary angles during cutting")
                require(roles[n]["shape"] != "bull", "exact bull nose sweep requires fixed rotary angles during cutting")
                require(roles[n]["shape"] != "v", "exact V cutter sweep requires fixed rotary angles during cutting")
                require(roles[n]["shape"] != "taper", "exact taper sweep requires fixed rotary angles during cutting")
                require(roles[n]["shape"] != "cutting_profile", "exact cutting profiles require fixed rotary angles during cutting")
                segments.append([i,n,pass_id,stock_joint(previous,origin),stock_joint(q,origin),True])
            else:
                require(not swept_collision(ctx,cutter,blank,previous,q,pivot,0,blank["margin_mm"]+ctx.getv(m,"rtcp_tolerance_mm",0)),
                        "cannot verify stock clearance while indexing in exact mode")
            transform = stock_transform(ctx,active,setup,q,pivot)
        elif i > 0 and (
            q[0] != previous[0] or q[1] != previous[1] or q[2] != previous[2]
        ):
            a = [
                previous[0] - origin[0],
                previous[1] - origin[1],
                previous[2] - origin[2],
            ]
            b = [q[0] - origin[0], q[1] - origin[1], q[2] - origin[2]]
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
        if rotary:
            frames.append(transform)
        previous = q
    if source == "inferred":
        bounds = [path_lo, path_hi]
    require(len(bounds) > 0, "set stock bounds for material replay")
    lo = bounds[0]
    hi = bounds[1]
    w = hi[0] - lo[0]
    h = hi[1] - lo[1]
    require(min(w, h, hi[2] - lo[2]) > 0, "invalid inspection stock bounds")
    pitch = ctx.getv(cfg, "pitch_mm", max(0.01, max(w, h) / 384))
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
        "frames": frames,
        "rotary_axes": rotary_axes,
        "segments": segments,
        "last_step": len(trace) - 1,
    }


def exact_geometry(ctx, part, reports, trace):
    require(ctx.getv(part, "milling_stock", None) == None, "imported voxel stock requires verified NC replay")
    # Only the bounds and the machine trace are used; the display grid has no precision role.
    cfg = ctx.overlay(ctx.getv(part, "inspection_stock", {}), {"pitch_mm": 10000})
    model = part["machine"]["model"]
    data = replay_geometry(
        ctx, ctx.overlay(part, {"inspection_stock": cfg}), reports, trace, model == "xyza" or model == "xyzac", True
    )
    tools = []
    for i in ctx.steps(len(reports)):
        rep = reports[i]
        shape = ctx.overlay(data["shapes"][i], {"operation": rep["id"]})
        if rep["job"]["method"] == "xy_arc" and not ctx.getv(rep["plan"],"linearized_fixture_arc",False):
            shape = ctx.overlay(
                shape, {"arc_center": rep["job"]["parameters"]["arc_center"]}
            )
        tools.append(shape)
    result = {
        "bounds_mm": data["bounds_mm"],
        "bounds_source": data["bounds_source"],
        "segments": data["segments"],
        "frames": data["frames"],
        "rotary_axes": data["rotary_axes"],
        "tools": tools,
        "passes": data["passes"],
        "last_step": data["last_step"],
        "setup": ctx.lookup(part["setups"], data["setup"]),
    }
    if ctx.getv(part["machine"],"tcp","cam_axes") != "cam_axes":
        margins = []
        for i in ctx.steps(len(trace)):
            margins.append(ctx.getv(trace[i],"rtcp_tolerance_mm",0))
        result = ctx.overlay(result,{"path_tolerances_mm":margins})
    return result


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
