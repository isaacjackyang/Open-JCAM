"""Portable part planning, kinematics and virtual controller recipes."""

from math import atan2, acos, tan, sin, cos, pi, radians, sqrt, hypot, ceil, floor
from .recipes import require


from .cutting_data import cutting_feed_limit, cutting_values
from .holder import holder_nose, holder_sections
from .fixtures import fixture_boxes, fixture_route, native_fixture_bounds, verify_fixture_trace
from .links import apply_links
from .regions import clip_region,clip_z_range,dot3,local_point,step_ring
from .stock_transfer import resample_stock_grid

def turning_model(model):
    return model == "xz" or model == "xzc" or model == "xyzc"


def check_native_binding(ctx, part, op, setup, p):
    cad = ctx.getv(part, "cad", {})
    source = p["native_source"]
    faces = ctx.getv(op, "faces", [])
    require(len(faces) == 1 and source["face"] == faces[0], "select and prepare one native CAD face")
    require(ctx.getv(cad, "sha256", "") == source["sha256"]
            and ctx.getv(op, "source_sha256", "") == source["sha256"],
            "native CAD revision changed; prepare this face again")
    ctx.lookup(cad["faces"], faces[0])
    for i in ctx.steps(3):
        require(abs(source["model_origin_mm"][i] - setup["model_origin_mm"][i]) < 1e-9,
                "native CAD setup changed; prepare this face again")
        for j in ctx.steps(3):
            require(abs(source["model_axes"][i][j] - setup["model_axes"][i][j]) < 1e-9,
                    "native CAD setup changed; prepare this face again")
    placement = ctx.getv(cad, "exchange_placement", {"offset_mm": [0, 0, 0], "rotation": [[1, 0, 0], [0, 1, 0], [0, 0, 1]]})
    original = source["exchange_placement"]
    for i in ctx.steps(3):
        require(abs(placement["offset_mm"][i] - original["offset_mm"][i]) < 1e-9,
                "native CAD placement changed; prepare this face again")
        for j in ctx.steps(3):
            require(abs(placement["rotation"][i][j] - original["rotation"][i][j]) < 1e-9,
                    "native CAD placement changed; prepare this face again")
    prepared_fixtures = ctx.getv(source,"fixture_bounds_mm",None)
    if prepared_fixtures != None:
        boxes = native_fixture_bounds(ctx,part,setup)
        require(len(boxes) == len(prepared_fixtures),"native scene fixtures changed; prepare this face again")
        for i in ctx.steps(len(boxes)):
            for j in ctx.steps(2):
                for k in ctx.steps(3):
                    require(abs(boxes[i][j][k]-prepared_fixtures[i][j][k]) < 1e-8,
                            "native scene fixtures changed; prepare this face again")


def check_cavity_tool_and_park(ctx, machine, setup, tool, source, plan):
    envelope = source["cavity_tool"]
    require(setup["escape"] == "Z", "native cavity machining requires axial Z escape")
    require(tool["flute_mm"] >= tool["diameter_mm"], "native cavity ball cutter requires flute length at least the ball diameter")
    require(envelope["stickout_mm"] == tool["stickout_mm"]
            and envelope["holder_diameter_mm"] == tool["holder_diameter_mm"]
            and envelope["holder_length_mm"] == tool["holder_length_mm"],
            "native cavity tool assembly changed; prepare this face again")
    bounds = ctx.getv(source, "cavity_bounds_mm", [])
    require(len(bounds) == 2, "native cavity machining requires verified model bounds")
    span = []
    origin = setup["origin_mm"]
    pivot = machine["pivot_mm"]
    for i in ctx.steps(3):
        require(bounds[0][i] <= bounds[1][i], "invalid native cavity model bounds")
        span.append(max(abs(bounds[0][i]+origin[i]-pivot[i]), abs(bounds[1][i]+origin[i]-pivot[i])))
    park_z = machine["park"][2]
    samples = plan["samples"]
    approach_z = max(samples[0]["xyzac"][2], samples[len(samples)-1]["xyzac"][2]) + origin[2]
    require(park_z > pivot[2] + hypot(hypot(span[0], span[1]), span[2]) + 0.001 and park_z >= approach_z,
            "native cavity park height must clear the rotating workpiece and axial approach")


def native_travel_limits(ctx, travel, machine, setup):
    origin = setup["origin_mm"]
    require(machine["model"] == "xyzac", "native machine travel requires an A/C table")
    for i in ctx.steps(3):
        require(abs(origin[i] - travel["origin_mm"][i]) < 1e-9
                and abs(machine["pivot_mm"][i] - travel["pivot_mm"][i]) < 1e-9,
                "machine travel changed; prepare this native face again")
    limits = []
    for i in ctx.steps(5):
        lo = machine["limits"][i][0]
        hi = machine["limits"][i][1]
        require(abs(lo - travel["limits"][i][0]) < 1e-9 and abs(hi - travel["limits"][i][1]) < 1e-9
                and abs(machine["park"][i] - travel["park"][i]) < 1e-9,
                "machine travel changed; prepare this native face again")
        shift = origin[i] if i < 3 else 0
        limits.append([lo-shift, hi-shift])
    return {"X":limits[0], "Y":limits[1], "Z":limits[2], "A":limits[3], "C":limits[4]}


def resolve_cad(ctx, part, op, setup, p, method):
    require(not ctx.getv(op,"geometry_rebind_required",False), "CAD reference belongs to another revision")
    faces = ctx.getv(op, "faces", [])
    eid = ctx.getv(op, "edge", "")
    boundary = ctx.getv(op, "boundary_edges", [])
    islands = ctx.getv(op, "island_edges", [])
    require(len(islands) == 0 or len(boundary) > 0, "islands need a STEP outer loop")
    holes = ctx.getv(op, "hole_edges", [])
    groups = (
        (1 if len(faces) > 0 else 0)
        + (1 if eid != "" else 0)
        + (1 if len(boundary) > 0 else 0)
        + (1 if len(holes) > 0 else 0)
    )
    require(groups <= 1, "select one CAD geometry type per operation")
    require(
        groups > 0 or ctx.getv(op, "source_sha256", "") == "",
        "select machining geometry",
    )
    if method == "native_ball_uv":
        check_native_binding(ctx, part, op, setup, p)
        return p
    if groups > 0:
        cad = ctx.getv(part, "cad", {})
        require(
            ctx.getv(cad, "sha256", "missing") == ctx.getv(op, "source_sha256", ""),
            "CAD reference belongs to another revision",
        )
        require(
            ctx.getv(op, "source_deflection_mm", cad["deflection_mm"])
            == cad["deflection_mm"],
            "CAD reference belongs to another tessellation",
        )
        if len(holes) > 0:
            require(
                method == "drill" or method == "peck",
                "selected hole edges require drilling",
            )
            centers = []
            for i in ctx.steps(len(holes)):
                rec = ctx.lookup(cad["edges"], holes[i])
                circle = ctx.getv(rec, "circle", None)
                require(circle != None, "select a full circular STEP edge")
                q = local_point(circle["center_mm"], setup)
                require(
                    abs(q[2]) < 0.00001
                    and abs(abs(dot3(circle["axis"], setup["model_axes"][2])) - 1)
                    < 0.000001,
                    "hole opening must lie in setup Z0",
                )
                for j in ctx.steps(len(centers)):
                    require(
                        hypot(q[0] - centers[j][0], q[1] - centers[j][1]) > 0.00001,
                        "duplicate STEP hole center",
                    )
                centers.append([q[0], q[1]])
            p = ctx.overlay(p, {"holes": centers})
        if len(boundary) > 0:
            require(
                method == "poly_profile" or method == "poly_pocket",
                "selected edge loop requires a polygon operation",
            )
            p = ctx.overlay(p, {"boundary": step_ring(ctx, cad, boundary, setup, True)})
            if method == "poly_pocket":
                rings = []
                for i in ctx.steps(len(islands)):
                    rings.append(step_ring(ctx, cad, islands[i], setup, True))
                p = ctx.overlay(p, {"poly_islands": rings})
            else:
                require(len(islands) == 0, "profile accepts one contour")
        if len(faces) > 0:
            require(
                method == "mesh_rough"
                or method == "mesh_scallop"
                or method == "mesh_radial"
                or method == "mesh_spiral"
                or method == "mesh_steep_shallow"
                or method == "mesh_rest_corner"
                or method == "surface_equidistant",
                "wrong operation for selected CAD faces",
            )
            mesh = []
            records = cad["faces"]
            for i in ctx.steps(len(faces)):
                # Whole-workpiece batches retain the source face order.
                if i < len(records) and records[i]["id"] == faces[i]:
                    f = records[i]
                else:
                    f = ctx.lookup(records, faces[i])
                tris = f["triangles_mm"]
                for j in ctx.steps(len(tris)):
                    tri = tris[j]
                    mesh.append(
                        [
                            local_point(tri[0], setup),
                            local_point(tri[1], setup),
                            local_point(tri[2], setup),
                        ]
                    )
            if method == "mesh_rough":
                count = len(mesh)
                if ctx.getv(op, "limit_to_faces", False):
                    records = cad["faces"]
                    for ri in ctx.steps(len(records)):
                        record = records[ri]
                        chosen = False
                        for ix in ctx.steps(len(faces)):
                            if faces[ix] == record["id"]:
                                chosen = True
                        if not chosen:
                            tris = record["triangles_mm"]
                            for ti in ctx.steps(len(tris)):
                                f = tris[ti]
                                mesh.append(
                                    [
                                        local_point(f[0], setup),
                                        local_point(f[1], setup),
                                        local_point(f[2], setup),
                                    ]
                                )
                    p = ctx.overlay(p, {"cad_drive_count": count})
                p = ctx.overlay(p, {"mesh": mesh, "mesh_origin": [0, 0, 0]})
            else:
                p = ctx.overlay(p, {"surface_mesh": mesh})
        if eid != "":
            require(method == "engrave", "selected CAD edge requires engraving")
            record = ctx.lookup(cad["edges"], eid)
            line = record["points_mm"]
            width = p["width_path"][0][2]
            curve = []
            for i in ctx.steps(len(line)):
                q = local_point(line[i], setup)
                require(
                    abs(q[2]) < 0.000001,
                    "CAD engraving edge must lie in setup Z0 plane",
                )
                curve.append([q[0], q[1], width])
            p = ctx.overlay(p, {"width_path": curve})
    return p


def rotate_about(q, pivot, a, c):
    x = q[0] - pivot[0]
    y = q[1] - pivot[1]
    z = q[2] - pivot[2]
    u = x * cos(c) - y * sin(c)
    v = x * sin(c) + y * cos(c)
    return [
        pivot[0] + u,
        pivot[1] + v * cos(a) - z * sin(a),
        pivot[2] + v * sin(a) + z * cos(a),
    ]


def rtcp_workpiece_pose(q, pivot, origin):
    a = radians(q[3])
    c = radians(q[4])
    x = q[0] - pivot[0]
    y = q[1] - pivot[1]
    z = q[2] - pivot[2]
    # Undo A before C. The post writes the cutter tip relative to the active WCS.
    v = y*cos(a) + z*sin(a)
    return [
        pivot[0] + x*cos(c) + v*sin(c) - origin[0],
        pivot[1] - x*sin(c) + v*cos(c) - origin[1],
        pivot[2] - y*sin(a) + z*cos(a) - origin[2],
        q[3], q[4],
    ]


def rtcp_machine_pose(pose, pivot, origin):
    # These are the tip-referenced axes. The controller applies the active
    # tool table gauge offset to the spindle joint.
    p = [pose[0]+origin[0], pose[1]+origin[1], pose[2]+origin[2]]
    q = rotate_about(p,pivot,radians(pose[3]),radians(pose[4]))
    return [q[0],q[1],q[2],pose[3],pose[4]]


def fanuc_frame_coordinates(q, pivot, origin, frame):
    # WKP=0 fixes the programming frame to the table pose at G43.4.
    pose = rtcp_workpiece_pose(q, pivot, origin)
    at_enable = rtcp_machine_pose([pose[0],pose[1],pose[2],frame[3],frame[4]], pivot, origin)
    return [at_enable[0]-origin[0], at_enable[1]-origin[1], at_enable[2]-origin[2]]


def fanuc_frame_workpiece(words, pivot, origin, frame):
    point = [words[0]+origin[0], words[1]+origin[1], words[2]+origin[2], frame[3], frame[4]]
    pose = rtcp_workpiece_pose(point, pivot, origin)
    return [pose[0], pose[1], pose[2], words[3], words[4]]


def programmed_xyz_distance(a, b):
    return hypot(hypot(b[0]-a[0],b[1]-a[1]),b[2]-a[2])


def nc_xyz_words(point):
    # The part post serializes XYZ to seven decimal places.
    return [floor(point[0]*10000000+.5)/10000000,
            floor(point[1]*10000000+.5)/10000000,
            floor(point[2]*10000000+.5)/10000000]


def rtcp_machine_span(ctx, start, stop, pivot, origin):
    turn = radians(abs(stop[3]-start[3])+abs(stop[4]-start[4]))
    dx = stop[0]-start[0]
    dy = stop[1]-start[1]
    dz = stop[2]-start[2]
    span = hypot(hypot(dx,dy),dz)
    ox = origin[0]-pivot[0]
    oy = origin[1]-pivot[1]
    oz = origin[2]-pivot[2]
    arm = max(hypot(hypot(start[0]+ox,start[1]+oy),start[2]+oz),
              hypot(hypot(stop[0]+ox,stop[1]+oy),stop[2]+oz))
    # For a linear TCP and joint angles the rotational composition contributes
    # at most turn^2 * arm + 2 * turn * span to the second derivative.
    bound = (turn*turn*arm + 2*turn*span)/8
    count = max(1,ceil(sqrt(bound/0.0002)))
    require(count <= 4096,"RTCP block exceeds the machine replay subdivision budget")
    samples = []
    for i in ctx.steps(count-1):
        t = (i+1)/count
        pose = []
        for k in ctx.steps(5):
            pose.append(start[k]+t*(stop[k]-start[k]))
        samples.append(rtcp_machine_pose(pose,pivot,origin))
    return {"samples":samples,"error_mm":bound/(count*count)}


def indexed_trial(ctx, part, op, setup, job, ac):
    machine = part["machine"]
    pivot = machine["pivot_mm"]
    origin = setup["origin_mm"]
    local = [pivot[0] - origin[0], pivot[1] - origin[1], pivot[2] - origin[2]]
    a = radians(ac[0])
    c = radians(ac[1])
    p = job["parameters"]
    faces = p["surface_mesh"]
    target = []
    for j in ctx.steps(len(faces)):
        tri = faces[j]
        target.append(
            [
                rotate_about(tri[0], local, a, c),
                rotate_about(tri[1], local, a, c),
                rotate_about(tri[2], local, a, c),
            ]
        )
    candidate = ctx.overlay(
        job, {"parameters": ctx.overlay(p, {"surface_mesh": target})}
    )
    planned = ctx.trial_finish(candidate)
    if planned == None:
        return None
    full = []
    radius = 0
    records = part["cad"]["faces"]
    for i in ctx.steps(len(records)):
        tris = records[i]["triangles_mm"]
        for j in ctx.steps(len(tris)):
            tri = []
            for k in ctx.steps(3):
                pt = local_point(tris[j][k], setup)
                radius = max(
                    radius,
                    hypot(hypot(pt[0] - local[0], pt[1] - local[1]), pt[2] - local[2]),
                )
                tri.append(rotate_about(pt, local, a, c))
            full.append(tri)
    # Every index move occurs at park. The complete rotating part lies inside this sphere.
    if machine["park"][2] <= pivot[2] + radius + 0.001:
        return None
    mode = "XYZAC" if machine["model"] == "xyzac" else "XYZA"
    planned = ctx.overlay(
        planned,
        {
            "coordinates": mode,
            "machine": machine["model"],
            "indexed_ac": ac,
            "indexed_workpiece": full,
        },
    )
    rep = {
        "id": op["id"],
        "tool": op["tool"],
        "setup": op["setup"],
        "job": candidate,
        "plan": planned,
    }
    trace = build_trace(ctx, [rep], [setup], machine)
    for i in ctx.steps(len(trace)):
        q = trace[i]["q"]
        for k in ctx.steps(5):
            if q[k] < machine["limits"][k][0] or q[k] > machine["limits"][k][1]:
                return None
    if not ctx.clear_access(part, [rep], trace):
        return None
    check = check_twin(ctx, part, [rep], trace)
    if len(check["issues"]) > 0:
        return None
    return rep


def choose_index(ctx, part, op, setup, job, options):
    model = part["machine"]["model"]
    require(
        (model == "xyza" or model == "xyzac") and setup["escape"] == "Z",
        "indexed meshes need a rotary table and axial escape",
    )
    require(
        (job["method"] == "surface_equidistant" or job["method"] == "mesh_scallop")
        and len(ctx.getv(op, "faces", [])) > 0,
        "indexed mesh needs selected STEP finishing faces",
    )
    for i in ctx.steps(len(options)):
        ac = options[i]
        if model == "xyzac" or ac[1] == 0:
            result = indexed_trial(ctx, part, op, setup, job, ac)
            if result != None:
                return result
    require(
        False,
        "no candidate index clears the part, tool assembly, machine limits and enabled component pairs",
    )


def holder_body(ctx, start, end, radius, radial, rings):
    body = {"id": "holder", "frame": "spindle",
            "min_mm": [start,-radius,-radius] if radial else [-radius,-radius,start],
            "max_mm": [end,radius,radius] if radial else [radius,radius,end]}
    if len(rings) == 0:
        return body
    # The two cylinders must remain separate convex bodies at the square shoulder.
    points = []
    for k in ctx.steps(len(rings)):
        for i in ctx.steps(16):
            theta = (2*i+1)*pi/16
            x = rings[k][1] * cos(theta) / cos(pi/16)
            y = rings[k][1] * sin(theta) / cos(pi/16)
            z = rings[k][0]
            points.append([z,x,y] if radial else [x,y,z])
    return ctx.overlay(body, {"convex_vertices_mm": points})


def transfer_stock_grid(ctx, source, destination, stock, target, pitch):
    # A heightfield survives fixture changes that preserve the material's up
    # direction and map complete cells onto one another without interpolation.
    u = source["model_axes"]
    v = destination["model_axes"]
    require(abs(dot3(u[2], v[2]) - 1) < 1e-9,
            "previous stock requires parallel, same-direction setup Z axes")
    origin = local_point(destination["model_origin_mm"], source)
    ox = floor(origin[0] / pitch + 0.5)
    oy = floor(origin[1] / pitch + 0.5)
    require(abs(origin[0] / pitch - ox) < 1e-8 and abs(origin[1] / pitch - oy) < 1e-8,
            "previous stock needs a whole-cell setup origin")
    x0 = dot3(v[0], u[0])
    x1 = dot3(v[0], u[1])
    y0 = dot3(v[1], u[0])
    y1 = dot3(v[1], u[1])
    a = floor(x0 + 0.5)
    b = floor(x1 + 0.5)
    c = floor(y0 + 0.5)
    d = floor(y1 + 0.5)
    require(max(abs(x0 - a), abs(x1 - b), abs(y0 - c), abs(y1 - d)) < 1e-9
            and a * d - b * c == 1 and abs(a) + abs(b) == 1 and abs(c) + abs(d) == 1,
            "previous stock requires a multiple of 90 degrees around setup Z")
    width = len(stock[0])
    height = len(stock)
    require(ox == (width if a + c < 0 else 0) and oy == (height if b + d < 0 else 0),
            "previous stock must start at the destination grid corner")
    nx = width if a != 0 else height
    ny = height if d != 0 else width
    base_x = ox + min(0, a + c)
    base_y = oy + min(0, b + d)
    new_stock = []
    new_target = []
    for j in ctx.steps(ny):
        stock_row = []
        target_row = []
        for i in ctx.steps(nx):
            x = base_x + a * i + c * j
            y = base_y + b * i + d * j
            z = stock[y][x] - origin[2]
            require(z <= 1e-9, "destination stock top is above setup Z zero")
            stock_row.append(min(0, z))
            target_row.append(min(0, target[y][x] - origin[2]))
        new_stock.append(stock_row)
        new_target.append(target_row)
    return {"top": new_target, "stock_grid": new_stock}


def rest_candidate(ctx, job):
    p = job["parameters"]
    top = p["top"]
    blank = []
    for y in ctx.steps(len(top)):
        row = []
        for x in ctx.steps(len(top[y])):
            row.append(0)
        blank.append(row)
    # The candidate sweep starts with the entire target grid in scope. The
    # material snapshot then clips it. Skin and side pad cover NC rounding.
    settings = ctx.overlay(p, {"stock_grid": blank, "side": min(10000, p["side"] + 0.000001),
                               "floor": min(10000, p["floor"] + 0.000001)})
    return ctx.child_plan(ctx.overlay(job, {"parameters": settings}))


def cutting_sections(ctx, tool):
    return ctx.getv(tool, "cutting_sections", ctx.getv(tool, "thread_mill_sections", []))


def validate_cutting_sections(ctx, tool):
    legacy = ctx.getv(tool, "thread_mill_sections", None)
    require(legacy == None or tool["role"] == "form", "thread mill sections require a form tool")
    require(legacy == None or ctx.getv(tool, "cutting_sections", None) == None,
            "provide one cutting profile per tool")
    sections = cutting_sections(ctx, tool)
    if len(sections) == 0:
        return None
    require(tool["role"] == "form" or tool["role"] == "drill",
            "cutting sections require a form tool or drill tool")
    previous = 0
    crest = 0
    for i in ctx.steps(len(sections)):
        section = sections[i]
        start = section["start_mm"]
        end = section["end_mm"]
        require(previous <= start and end - start >= 0.001 - 1e-9 and end <= tool["flute_mm"],
                "cutting sections must be ordered, at least 0.001 mm long and within the flute length")
        previous = end
        crest = max(crest, section["start_diameter_mm"], section["end_diameter_mm"])
    require(abs(crest - tool["diameter_mm"]) < 0.000001,
            "cutting section crest diameter must match the tool diameter")


def same_cutting_sections(ctx, t, base):
    left = cutting_sections(ctx, t)
    right = cutting_sections(ctx, base)
    if len(left) != len(right):
        return False
    for i in ctx.steps(len(left)):
        a = left[i]
        b = right[i]
        if a["start_mm"] != b["start_mm"] or a["end_mm"] != b["end_mm"]:
            return False
        if a["start_diameter_mm"] != b["start_diameter_mm"] or a["end_diameter_mm"] != b["end_diameter_mm"]:
            return False
    return True


def prepare_part(ctx, part):
    tools = part["tools"]
    setups = part["setups"]
    ops = part["operations"]
    require(len(ops)>0,"add an operation before planning the workpiece")
    machine = part["machine"]
    require(
        ctx.unique(tools, "id")
        and ctx.unique(tools, "slot")
        and ctx.unique(setups, "id")
        and ctx.unique(setups, "wcs")
        and ctx.unique(ops, "id"),
        "duplicate setup, WCS, tool slot or operation",
    )
    for i in ctx.steps(len(tools)):
        holder_nose(ctx, tools[i])
        validate_cutting_sections(ctx, tools[i])
        t = tools[i]
        corner = ctx.getv(t, "corner_radius_mm", 0)
        neck = ctx.getv(t, "neck_diameter_mm", 0)
        head = ctx.getv(t, "head_thickness_mm", 0)
        if t["role"] == "v":
            tip = ctx.getv(t, "tip_radius_mm", -1)
            require(0 <= tip < t["diameter_mm"]/2 and 2*tip <= t["flute_mm"]
                    and 0 < ctx.getv(t, "v_angle_deg", 0) < 180, "invalid V cutter angle, radius or flute length")
        else:
            require(ctx.getv(t,"tip_radius_mm",None) == None and ctx.getv(t,"v_angle_deg",None) == None,
                    "V cutter geometry requires a V cutter")
        if t["role"] == "bull":
            require(0 < corner < t["diameter_mm"]/2 and corner <= t["flute_mm"],
                    "invalid bull nose radius or flute length")
        else:
            require(corner == 0, "corner radius requires a bull nose tool")
        if t["role"] == "t_slot":
            require(0 < neck < t["diameter_mm"] and 0 < head <= t["flute_mm"] and head < t["stickout_mm"],
                    "invalid T-slot neck diameter or head thickness")
        else:
            require(head == 0 and neck == 0, "head and neck dimensions require a T-slot tool")
    for i in ctx.steps(len(setups)):
        axes = setups[i]["model_axes"]
        for j in ctx.steps(3):
            for k in ctx.steps(3):
                require(
                    abs(dot3(axes[j], axes[k]) - (1 if j == k else 0)) < 0.000001,
                    "setup axes must be orthonormal",
                )
        a = axes[0]
        b = axes[1]
        require(
            dot3(
                [
                    a[1] * b[2] - a[2] * b[1],
                    a[2] * b[0] - a[0] * b[2],
                    a[0] * b[1] - a[1] * b[0],
                ],
                axes[2],
            )
            > 0.99999,
            "left-handed setup",
        )
    cad = ctx.getv(part, "cad", {})
    require(
        ctx.unique(ctx.getv(cad, "faces", []), "id")
        and ctx.unique(ctx.getv(cad, "edges", []), "id"),
        "duplicate STEP topology identifier",
    )
    require(
        ctx.unique(machine["macros"], "id") and ctx.unique(machine["macros"], "code"),
        "duplicate machine macro action or code",
    )
    require(
        turning_model(machine["model"]) or ctx.getv(machine, "turn_blank", None) == None,
        "turning blank needs a lathe",
    )
    model = machine["model"]
    blank = ctx.getv(machine, "turn_blank", {})
    grip = ctx.getv(blank, "grip_mm", 0)
    if ctx.getv(blank, "radius_mm", 0) > 0:
        require(blank["bore_mm"] < blank["radius_mm"] and grip < blank["length_mm"], "invalid turning blank or grip")
    architecture = ctx.getv(part, "machine_profile_architecture", "")
    if architecture != "":
        models = {"xyz": "xyz", "xyz_a": "xyza", "sim_a": "xyza", "xyz_ac": "xyzac", "sim_ac": "xyzac", "xz": "xz", "xzc": "xzc", "xyzc": "xyzc"}
        require(models[architecture] == model, "machine profile architecture differs from physical axes")
    park = machine["park"]
    require((model != "xz" and model != "xzc") or park[1] == 0, "park commands an absent Y axis")
    require(
        (model == "xyzac" or model == "xyza" or park[3] == 0)
        and (model == "xyzac" or model == "xzc" or model == "xyzc" or park[4] == 0),
        "park commands an absent rotary axis",
    )
    require(ctx.unique(ctx.getv(part,"scene_objects",[]),"id"), "duplicate scene object identifier")
    reports = []
    total = 0
    for i in ctx.steps(len(ops)):
        ctx.progress("operation", i, len(ops))
        op = ops[i]
        job = op["job"]
        method = ctx.getv(job, "method", "")
        tool = ctx.lookup(tools, op["tool"])
        setup = ctx.lookup(setups, op["setup"])
        user_blocks(ctx, machine["macros"], ctx.getv(op, "before", []))
        user_blocks(ctx, machine["macros"], ctx.getv(op, "after", []))
        if architecture != "":
            required = ctx.method_machine(method)
            if required == "sim_a" or required == "sim_ac":
                require(architecture == "sim_ac" or architecture == required, "operation requires simultaneous rotary motion")
            if required == "sim_ac":
                require(ctx.getv(machine, "tcp", "cam_axes") != "cam_axes",
                        "five-axis simultaneous work on a machine profile requires controller RTCP")
        role = ctx.tool_class(method)
        bull = tool["role"] == "bull"
        tee = tool["role"] == "t_slot"
        vee = tool["role"] == "v"
        require(tool["role"] == role or (bull and role == "flat")
                or (vee and (method == "engrave" or method == "chamfer" or method == "deburr" or method == "countersink"))
                or (method == "t_slot" and tool["role"] == "form"), "incompatible tool role")
        require(tool["flute_mm"] <= tool["stickout_mm"], "flute exceeds stickout")
        raw = ctx.getv(job, "parameters", None)
        require(raw != None, "missing method parameters")
        p = resolve_cad(ctx, part, op, setup, raw, method)
        dia = tool["diameter_mm"]
        if vee:
            p = ctx.overlay(p, {"v_diameter_mm":dia, "tip_radius_mm":tool["tip_radius_mm"], "angle":tool["v_angle_deg"]})
        else:
            require(ctx.getv(p,"tip_radius_mm",0) == 0, "tip radius requires a V cutter")
        if bull:
            p = ctx.overlay(p, {"corner_radius_mm":tool["corner_radius_mm"]})
        else:
            require(ctx.getv(p,"corner_radius_mm",0) == 0, "corner radius requires a bull nose tool")
        if tee:
            p = ctx.overlay(p, {"neck":tool["neck_diameter_mm"], "head_h":tool["head_thickness_mm"]})
        if method == "t_slot":
            require(p["head_h"] <= tool["flute_mm"] and p["lip"]+p["head_h"] < tool["stickout_mm"],
                    "T-slot cutter head or reach exceeds tool limits")
        if ctx.getv(p, "dia", -1) != -1:
            p = ctx.overlay(p, {"dia": dia})
        if (
            method == "ream"
            or method == "bore"
            or method == "counterbore"
            or method == "enlarge"
        ):
            require(
                abs(dia - p["hole_dia"]) < 0.000001,
                "fixed-size cutter must match the programmed hole",
            )
        if method == "countersink":
            require(dia >= p["hole_dia"], "countersink is smaller than the opening")
        if ctx.getv(p, "flute", -1) != -1:
            p = ctx.overlay(p, {"flute": tool["flute_mm"]})
        if method == "adaptive_pocket":
            require(
                abs(p["prepared"]["diameter"] - dia) < 0.000001,
                "regenerate adaptive paths for this cutter",
            )
        cutting = cutting_values(ctx,part,op,tool)
        job = ctx.overlay(job,cutting["rates"])
        p = ctx.overlay(p,cutting["parameters"])
        require(job["spindle_rpm"] <= ctx.getv(machine,"max_spindle_rpm",100000), "spindle speed exceeds configured machine maximum")
        previous = ctx.getv(op, "stock_from", "")
        transfer = ctx.getv(op, "stock_transfer", None)
        voxel_rest = ctx.getv(op, "voxel_rest", False)
        voxel_source = ctx.getv(op, "voxel_rest_source", "imported")
        native_rest = voxel_rest and method == "native_ball_uv"
        require(voxel_rest or voxel_source != "in_process", "in-process stock source requires voxel rest machining")
        if voxel_rest:
            require(native_rest or method == "rest_rough" or method == "rest_flat", "voxel stock clipping requires a supported rest operation")
            require(setup["escape"] == "Z" and ctx.getv(op, "links", None) == None
                    and len(ctx.getv(op, "indexed_ac_options", [])) == 0,
                    "native voxel rest machining requires Z escape and the prepared links" if native_rest
                    else "voxel rest machining requires fixed-axis vertical entry and retract")
            if voxel_source == "in_process":
                require(len(reports) > 0, "in-process voxel rest machining requires a preceding operation")
            else:
                require(ctx.getv(part, "milling_stock", None) != None, "voxel stock clipping requires imported milling stock")
        stock_bottom = None
        require(transfer == None or previous != "", "stock reprojection requires previous stock")
        if previous != "":
            require(
                method == "rest_rough" or method == "rest_flat",
                "stock reference requires a rest operation",
            )
            parent = ctx.lookup(reports, previous)
            require(
                len(parent["stock_grid"]) > 0,
                "incompatible previous stock type",
            )
            prior = parent["job"]["parameters"]
            source = ctx.lookup(setups, parent["setup"])
            stock_bottom = ctx.getv(parent, "stock_bottom_mm", None)
            grids = {"top": parent["target_grid"], "stock_grid": parent["stock_grid"]}
            grid_origin = ctx.getv(prior, "grid_origin_mm", [0, 0, 0])
            if grid_origin[0] != 0 or grid_origin[1] != 0 or grid_origin[2] != 0:
                require(parent["setup"] == op["setup"] and transfer == None,
                        "offset stock grid requires the same setup and spacing")
            if ctx.getv(prior, "grid_origin_mm", None) != None or ctx.getv(p, "grid_origin_mm", None) != None:
                grids = ctx.overlay(grids, {"grid_origin_mm": grid_origin})
            if parent["setup"] != op["setup"] or transfer != None:
                require(
                    parent["plan"]["coordinates"] == "XYZ"
                    and len(ctx.getv(parent["plan"], "indexed_ac", [])) == 0
                    and len(ctx.getv(op, "indexed_ac_options", [])) == 0,
                    "previous stock transfer requires fixed-axis source and destination",
                )
            if transfer != None:
                bottom = ctx.getv(transfer, "source_bottom_mm", stock_bottom)
                require(stock_bottom == None or bottom <= stock_bottom + 1e-9,
                        "source stock bottom would discard inherited stock")
                rebuilt = resample_stock_grid(ctx, source, setup, parent["stock_grid"], parent["target_grid"],
                                              prior["cell"], p["cell"], bottom)
                stock_bottom = rebuilt["bottom_mm"]
                grids = {"top": rebuilt["top"], "stock_grid": rebuilt["stock_grid"]}
            else:
                require(abs(prior["cell"] - p["cell"]) < 0.000001, "incompatible stock grid spacing")
                if parent["setup"] != op["setup"]:
                    grids = transfer_stock_grid(ctx, source, setup, parent["stock_grid"], parent["target_grid"], p["cell"])
                    if stock_bottom != None:
                        stock_bottom = stock_bottom - local_point(setup["model_origin_mm"], source)[2]
            p = ctx.overlay(p, grids)
        final = ctx.overlay(job, {"parameters": p})
        if ctx.getv(job, "pivot_mm", None) != None:
            origin = setup["origin_mm"]
            pivot = machine["pivot_mm"]
            final = ctx.overlay(
                final,
                {
                    "pivot_mm": [
                        pivot[0] - origin[0],
                        pivot[1] - origin[1],
                        pivot[2] - origin[2],
                    ]
                },
            )
        if method == "native_ball_uv":
            travel = ctx.getv(p["native_source"], "machine_travel", None)
            if travel != None:
                final = ctx.overlay(final, {"limits":native_travel_limits(ctx, travel, machine, setup)})
        options = ctx.getv(op, "indexed_ac_options", [])
        if len(options) > 0:
            selected = choose_index(ctx, part, op, setup, final, options)
            plan = selected["plan"]
            final = selected["job"]
        elif voxel_rest and not native_rest:
            plan = rest_candidate(ctx, final)
        else:
            plan = ctx.child_plan(final)
        if vee:
            for j in ctx.steps(len(plan["moves"])):
                require(plan["moves"][j]["xyz"][2] >= -tool["flute_mm"]-1e-9, "V cutter depth exceeds flute length")
        if method == "native_ball_uv" and ctx.getv(p["native_source"], "cavity_tool", None) != None:
            check_cavity_tool_and_park(ctx, machine, setup, tool, p["native_source"], plan)
        if ctx.getv(op,"machining_region",None)!=None and (not voxel_rest or len(plan["moves"]) > 0):
            require(ctx.can_clip(method) and plan["coordinates"]=="XYZ" and len(options)==0,"machining region requires a supported fixed-axis milling operation")
            plan=clip_region(ctx,part,op,setup,tool,plan)
        if ctx.getv(op,"links",None)!=None:
            require(ctx.can_clip(method) and plan["coordinates"]=="XYZ" and len(options)==0,"custom links require a supported fixed-axis milling operation")
            plan=apply_links(ctx,part,ctx.overlay(op,{"job":final}),setup,tool,plan)
        if (ctx.getv(op,"z_range",None)!=None or ctx.getv(op,"safe_plane_mm",None)!=None) and (not voxel_rest or len(plan["moves"]) > 0):
            require(ctx.can_clip(method) and plan["coordinates"]=="XYZ" and len(options)==0,"Z range and safe plane require a supported fixed-axis milling operation")
            plan=clip_z_range(ctx,op,plan)
        if voxel_rest and not native_rest:
            material = ctx.milling_stock_before(part,reports,False) if voxel_source == "in_process" else part["milling_stock"]
            plan = ctx.voxel_rest_plan(material, setup, tool, plan, park[2] - setup["origin_mm"][2])
            if voxel_source == "in_process":
                plan = ctx.overlay(plan,{"voxel_rest":ctx.overlay(plan["voxel_rest"],{"source":"in_process"})})
        coordinates = plan["coordinates"]
        if coordinates == "XYZ" or coordinates == "XYZ+phase":
            boxes = fixture_boxes(ctx,part,setup,tool)
            if len(boxes) > 0:
                plan = fixture_route(ctx,part,setup,final,plan,boxes)
        model = machine["model"]
        require(
            (coordinates == "XYZ" and not turning_model(model))
            or (
                (
                    coordinates == "XZ_radius"
                    or coordinates == "XZ+phase"
                    or (coordinates == "XYZC" and model != "xz")
                )
                and turning_model(model)
            )
            or (coordinates == "XYZA" and (model == "xyza" or model == "xyzac"))
            or (
                (coordinates == "tool_pose" or coordinates == "XYZAC")
                and model == "xyzac"
            )
            or (coordinates == "XYZ+phase" and not turning_model(model)),
            "operation incompatible with machine",
        )
        if (
            coordinates == "XYZ"
            or coordinates == "XYZ+phase"
            or coordinates == "XZ_radius"
            or coordinates == "XZ+phase"
        ):
            require(
                park[3] == 0 and park[4] == 0,
                "fixed-axis operations require rotary park at zero",
            )
        if turning_model(model):
            if grip > 0:
                for j in ctx.steps(len(plan["moves"])):
                    require(plan["moves"][j]["xyz"][2] > grip - blank["length_mm"], "tool tip reaches reserved chuck grip")
            require(
                abs(setup["origin_mm"][0] - machine["pivot_mm"][0]) < 0.000001
                and abs(setup["origin_mm"][1] - machine["pivot_mm"][1]) < 0.000001,
                "turning setup must be centred on spindle axis",
            )
        stock = []
        target = []
        if (
            method == "mesh_rough"
            or method == "zrough"
            or method == "semi"
            or method == "rest_flat"
            or method == "rest_rough"
        ):
            target = ctx.getv(plan, "target_grid", ctx.getv(p, "top", []))
            if not voxel_rest:
                sim = ctx.child_stock(final,plan)
                stock = sim["stock_grid"]
        total = total + len(plan["moves"])
        require(total <= 60000, "part toolpath budget exceeded")
        report = {
            "id": op["id"],
            "setup": op["setup"],
            "tool": op["tool"],
            "job": final,
            "cutting_data": cutting,
            "plan": plan,
            "stock_grid": stock,
            "target_grid": target,
        }
        if stock_bottom != None:
            report = ctx.overlay(report, {"stock_bottom_mm": stock_bottom})
        if method == "native_ball_uv":
            side_exit = len(ctx.getv(p["native_source"],"access_links",[])) > 0
            if native_rest or side_exit:
                material = ctx.milling_stock_before(part,reports,True) if voxel_source == "in_process" else ctx.getv(part,"milling_stock",None)
                if side_exit:
                    ctx.verify_native_link_stock(part,setup,tool,plan,material)
                if native_rest:
                    report = ctx.native_rest_plan(part,setup,tool,report,material,voxel_source)
        reports.append(report)
    ctx.progress("operation", len(ops), len(ops))
    return reserve_tools(ctx, part, reports)


def at_station(a, b, coordinate, value, other):
    delta = b[coordinate] - a[coordinate]
    if abs(delta) < 0.0000000001:
        return a[other]
    t = max(0, min(1, (value - a[coordinate]) / delta))
    return a[other] + t * (b[other] - a[other])


def lathe_stock(ctx, blank, old, moves, method, p):
    nz = blank["axial_bins"]
    nr = blank["radial_bins"]
    radius = blank["radius_mm"]
    dz = blank["length_mm"] / nz
    dr = radius / nr
    require(blank["bore_mm"] < radius, "invalid turning blank")
    # Each meridional cell represents an annulus. OD/ID profiles bound material
    # on the stock side of the tip. Groove centres use the actual insert width.
    limits = []
    face = method == "turn_face" or method == "groove_face"
    inner = method == "turn_id" or method == "groove_id"
    width = ctx.getv(p, "tool_width", 0)
    for i in ctx.steps(nr if face else nz):
        station = (i + 0.5) * dr if face else -(i + 0.5) * dz
        bound = 0 if face or inner else radius
        for j in ctx.steps(len(moves) - 1):
            m = moves[j + 1]
            if m["kind"] == "cut" or m["kind"] == "entry":
                a = moves[j]["xyz"]
                b = m["xyz"]
                axis = 0 if face else 2
                other = 2 if face else 0
                if (
                    min(a[axis], b[axis]) - width / 2
                    <= station
                    <= max(a[axis], b[axis]) + width / 2
                ):
                    val = at_station(a, b, axis, station, other)
                    if abs(a[axis] - b[axis]) < 0.0000000001:
                        val = (
                            max(a[other], b[other])
                            if inner
                            else min(a[other], b[other])
                        )
                    bound = max(bound, val) if inner else min(bound, val)
        limits.append(bound)
    grid = []
    removed = 0
    for z in ctx.steps(nz):
        row = []
        for r in ctx.steps(nr):
            rr = (r + 0.5) * dr
            occupied = old[z][r] if len(old) > 0 else rr >= blank["bore_mm"]
            if face:
                remains = -(z + 0.5) * dz <= limits[r]
            else:
                remains = rr >= limits[z] if inner else rr <= limits[z]
            row.append(occupied and remains)
            if occupied and not remains:
                removed = removed + pi * (2 * r + 1) * dr * dr * dz
        grid.append(row)
    return {
        "occupied": grid,
        "removed_mm3": removed,
        "axial_pitch_mm": dz,
        "radial_pitch_mm": dr,
    }


def add_axis(q, axis, x):
    return [
        x if axis == 0 else q[0],
        x if axis == 1 else q[1],
        x if axis == 2 else q[2],
        x if axis == 3 else q[3],
        x if axis == 4 else q[4],
    ]


def check_lathe_axes(ctx, machine, trace):
    model = machine["model"]
    if model == "xz" or model == "xzc":
        for i in ctx.steps(len(trace)):
            q = trace[i]["q"]
            require(q[1] == 0 and q[3] == 0 and (model != "xz" or q[4] == 0), "lathe motion commands an absent axis")
    return True


def build_trace(ctx, reports, setups, machine):
    ctx.progress("trace", 0, 1)
    trace = []
    park = machine["park"]
    q = park
    for i in ctx.steps(len(reports)):
        rep = reports[i]
        setup = ctx.lookup(setups, rep["setup"])
        op = rep["id"]
        tool = rep["tool"]
        axis = 0 if setup["escape"] == "X" else 2
        origin = setup["origin_mm"]
        plan = rep["plan"]
        trace.append({"op": op, "tool": tool, "kind": "begin", "q": q, "source": -1})
        moves = plan["moves"]
        orientation = ctx.getv(plan, "indexed_ac", [])
        if len(orientation) == 0 and (
            plan["coordinates"] == "XYZA" or plan["coordinates"] == "XYZAC"
        ):
            method = rep["job"]["method"]
            if (
                method == "index4"
                or method == "index5"
                or method == "index4_face"
                or method == "index5_face"
                or method == "index4_pocket"
                or method == "index5_pocket"
            ):
                orientation = moves[0]["ac_deg"]
        if len(orientation) > 0:
            q = [park[0], park[1], park[2], orientation[0], orientation[1]]
            trace.append(
                {"op": op, "tool": tool, "kind": "index", "q": q, "source": -1}
            )
        pose = plan["coordinates"] == "tool_pose"
        samples = ctx.getv(plan, "samples", [])
        default_ac = ctx.getv(plan, "indexed_ac", [0, 0])
        for j in ctx.steps(len(samples) if pose else len(moves)):
            if pose:
                sample = samples[j]
                src = sample["pose"]
                joint = sample["xyzac"]
                pos = [
                    joint[0] + origin[0],
                    joint[1] + origin[1],
                    joint[2] + origin[2],
                    joint[3],
                    joint[4],
                ]
            else:
                src = j
                m = moves[j]
                xyz = m["xyz"]
                if rep["job"]["method"] == "turn_thread" and (
                    m["kind"] == "rapid" or m["kind"] == "entry"
                ):
                    p = rep["job"]["parameters"]
                    lead = p["pitch"] * p["starts"]
                    start = j // (4 * ceil(p["thread_depth"] / p["down"]))
                    phase = (
                        start
                        if p["hand"] == "right"
                        else (p["starts"] - start) % p["starts"]
                    )
                    xyz = [
                        xyz[0],
                        xyz[1],
                        ceil(p["safe"] / lead) * lead + lead * phase / p["starts"],
                    ]
                ac = ctx.getv(m, "ac_deg", default_ac)
                pos = [
                    xyz[0] + origin[0],
                    xyz[1] + origin[1],
                    xyz[2] + origin[2],
                    ac[0],
                    ac[1],
                ]
            if j == 0:
                q = add_axis(pos, axis, park[axis])
                trace.append(
                    {"op": op, "tool": tool, "kind": "approach", "q": q, "source": -1}
                )
            q = pos
            segment_pad = ctx.getv(moves[src], "arc_tolerance_mm", 0)
            record = {
                "op": op,
                "tool": tool,
                "kind": ctx.getv(sample, "kind", moves[src]["kind"]) if pose else moves[src]["kind"],
                "q": q,
                "source": src,
                "feed_mm_min": ctx.getv(moves[src], "feed_mm_min", 0),
                "arc_tolerance_mm": segment_pad,
            }
            if pose and ctx.getv(sample,"kind",None) != None:
                record = ctx.overlay(record,{"link_role":"rest_clearance"})
            trace.append(record)
        q = add_axis(q, axis, park[axis])
        trace.append({"op": op, "tool": tool, "kind": "escape", "q": q, "source": -1})
        if len(orientation) > 0:
            q = [park[0], park[1], park[2], orientation[0], orientation[1]]
            trace.append(
                {"op": op, "tool": tool, "kind": "return", "q": q, "source": -1}
            )
        q = park
        trace.append({"op": op, "tool": tool, "kind": "park", "q": q, "source": -1})
    ctx.progress("trace", 1, 1)
    return trace


def linear_frame(frame, layout):
    if layout == "c_frame_table_xy":
        if frame == "spindle":
            return [0, 0, 1]
        if frame == "x_slide":
            return [-1, 0, 0]
        if (
            frame == "xy_slide"
            or frame == "table"
            or frame == "table_a"
            or frame == "table_ac"
        ):
            return [-1, -1, 0]
    return [
        1 if frame == "spindle" or frame == "x_slide" or frame == "xy_slide" else 0,
        1 if frame == "spindle" or frame == "xy_slide" else 0,
        1 if frame == "spindle" else 0,
    ]


def transformed_vertices(ctx, body, q, pivot, vertices):
    f = body["frame"]
    linear = ctx.getv(body, "axis_factors", linear_frame(f, "moving_spindle"))
    lo = body["min_mm"]
    hi = body["max_mm"]
    a = radians(q[3]) if f == "table_a" or f == "table_ac" else 0
    c = radians(q[4]) if f == "chuck_c" or f == "table_ac" else 0
    sa = sin(a)
    ca = cos(a)
    sc = sin(c)
    cc = cos(c)
    result = []
    for i in ctx.steps(len(vertices) if len(vertices) > 0 else 8):
        x = hi[0] if i % 2 == 1 else lo[0]
        y = hi[1] if (i // 2) % 2 == 1 else lo[1]
        z = hi[2] if i >= 4 else lo[2]
        if len(vertices) > 0:
            x = vertices[i][0]
            y = vertices[i][1]
            z = vertices[i][2]
        if f == "table_a" or f == "table_ac" or f == "chuck_c":
            u = (x - pivot[0]) * cc - (y - pivot[1]) * sc
            v = (x - pivot[0]) * sc + (y - pivot[1]) * cc
            w = z - pivot[2]
            x = pivot[0] + u
            y = pivot[1] + v * ca - w * sa
            z = pivot[2] + v * sa + w * ca
        result.append(
            [x + q[0] * linear[0], y + q[1] * linear[1], z + q[2] * linear[2]]
        )
    return result


def rotated_box(ctx, body, q, pivot):
    corners = transformed_vertices(ctx, body, q, pivot, [])
    lower = corners[0]
    upper = corners[0]
    for i in ctx.steps(7):
        v = corners[i + 1]
        lower = [min(lower[0], v[0]), min(lower[1], v[1]), min(lower[2], v[2])]
        upper = [max(upper[0], v[0]), max(upper[1], v[1]), max(upper[2], v[2])]
    return [lower, upper]


def minus3(a, b):
    return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]


def support_min(ctx, points, d):
    best = points[0]
    value = dot3(best, d)
    for i in ctx.steps(len(points) - 1):
        p = points[i + 1]
        x = dot3(p, d)
        if x < value:
            best = p
            value = x
    return best


def hull_gap(ctx, x, y, required):
    # A support-plane gap lower-bounds the hull distance. Gilbert iterations
    # only choose probe directions: a capped search can never certify a false gap.
    d = minus3(x[0], y[0])
    if dot3(d, d) < 1e-18:
        d = [1, 0, 0]
    best = 0
    for i in ctx.steps(24):
        dd = dot3(d, d)
        if dd < 1e-18:
            return best
        w = minus3(support_min(ctx, x, d), support_min(ctx, y, [-d[0], -d[1], -d[2]]))
        best = max(best, dot3(w, d) / sqrt(dd))
        if best > required:
            return best
        step = minus3(w, d)
        ss = dot3(step, step)
        if ss < 1e-18:
            return best
        t = max(0, min(1, -dot3(d, step) / ss))
        if t < 1e-12:
            return best
        d = [d[0] + t * step[0], d[1] + t * step[1], d[2] + t * step[2]]
    return best


def swept_pad(body, a, b, pivot):
    f = body["frame"]
    da = abs(radians(b[3] - a[3])) if f == "table_a" or f == "table_ac" else 0
    dc = abs(radians(b[4] - a[4])) if f == "table_ac" or f == "chuck_c" else 0
    lo = body["min_mm"]
    hi = body["max_mm"]
    arm = hypot(
        hypot(
            max(abs(lo[0] - pivot[0]), abs(hi[0] - pivot[0])),
            max(abs(lo[1] - pivot[1]), abs(hi[1] - pivot[1])),
        ),
        max(abs(lo[2] - pivot[2]), abs(hi[2] - pivot[2])),
    )
    return arm * (da + dc) / 2


def collision(ctx, u, v, a, b, pivot, depth):
    return swept_collision(ctx, u, v, a, b, pivot, depth, 0)


def swept_collision(ctx, u, v, a, b, pivot, depth, pad):
    m = [
        (a[0] + b[0]) / 2,
        (a[1] + b[1]) / 2,
        (a[2] + b[2]) / 2,
        (a[3] + b[3]) / 2,
        (a[4] + b[4]) / 2,
    ]
    x = rotated_box(ctx, u, m, pivot)
    y = rotated_box(ctx, v, m, pivot)
    margin = swept_pad(u, a, b, pivot) + swept_pad(v, a, b, pivot) + 0.000001 + pad
    contact = True
    fu = ctx.getv(u, "axis_factors", linear_frame(u["frame"], "moving_spindle"))
    fv = ctx.getv(v, "axis_factors", linear_frame(v["frame"], "moving_spindle"))
    translation2 = 0
    for k in ctx.steps(3):
        gap = max(y[0][k] - x[1][k], x[0][k] - y[1][k])
        if gap > 0:
            contact = False
        linear = abs((b[k] - a[k]) * (fu[k] - fv[k])) / 2
        translation2 = translation2 + linear * linear
        if gap > margin + linear:
            return False
    hu = ctx.getv(u, "convex_vertices_mm", [])
    hv = ctx.getv(v, "convex_vertices_mm", [])
    if len(hu) > 0 or len(hv) > 0:
        needed = margin + sqrt(translation2)
        gap = hull_gap(
            ctx,
            transformed_vertices(ctx, u, m, pivot, hu),
            transformed_vertices(ctx, v, m, pivot, hv),
            needed,
        )
        if gap > needed:
            return False
        if gap > 0.000001:
            contact = False
    if contact or depth >= 10:
        return True
    return swept_collision(ctx, u, v, a, m, pivot, depth + 1, pad) or swept_collision(
        ctx, u, v, m, b, pivot, depth + 1, pad
    )


def collision_coverage(ctx, part, reports):
    machine = part["machine"]
    bodies = machine["bodies"]
    pairs = machine["collision_pairs"]
    ids = []
    unpaired = []
    for i in ctx.steps(len(bodies)):
        name = bodies[i]["id"]
        ids.append(name)
        used = False
        for j in ctx.steps(len(pairs)):
            if pairs[j][0] == name or pairs[j][1] == name:
                used = True
        if not used:
            unpaired.append(name)
    checks = []
    for i in ctx.steps(len(reports)):
        rep = reports[i]
        plan = rep["plan"]
        p = rep["job"]["parameters"]
        indexed = ctx.getv(plan, "indexed_ac", None) != None
        mesh = (
            ctx.getv(part, "cad", None) != None
            or ctx.getv(p, "surface_mesh", None) != None
            or ctx.getv(p, "mesh", None) != None
        )
        checks.append(
            {
                "op": rep["id"],
                "workpiece_envelopes": ["ball", "shank", "holder"]
                if indexed
                or (
                    ctx.getv(part, "cad", None) != None
                    and plan["coordinates"] == "XYZ"
                    and ctx.tool_class(rep["job"]["method"]) == "ball"
                )
                else ["shank", "holder"]
                if mesh and plan["coordinates"] == "XYZ"
                else [],
                "travel_checked": True,
            }
        )
    coverage = {
        "machine_pairs_status": "configured_pairs_only"
        if len(pairs) > 0
        else "not_configured",
        "components": ids,
        "pairs": pairs,
        "unpaired_components": unpaired,
        "operations": checks,
        "physical_calibration": "unverified",
        "excluded": [
            "unlisted_component_pairs",
            "internal_toolchange_motion",
            "servo_and_plc_dynamics",
        ],
    }
    fixture_components = ctx.getv(machine,"fixture_clearance_bodies",[])
    if len(fixture_components) > 0:
        coverage = ctx.overlay(coverage,{"fixture_clearance_bodies":fixture_components})
    return coverage


def check_twin(ctx, part, reports, trace):
    return check_twin_from(ctx,part,reports,trace,part["machine"]["park"])


def check_twin_from(ctx, part, reports, trace, initial):
    machine = part["machine"]
    bodies = machine["bodies"]
    layout = ctx.getv(machine, "layout", "moving_spindle")
    require(
        layout != "c_frame_table_xy" or not turning_model(machine["model"]),
        "C-frame layout requires a mill",
    )
    resolved = []
    pairs = machine["collision_pairs"]
    require(ctx.unique(bodies, "id"), "duplicate machine component")
    for j in ctx.steps(len(bodies)):
        body = bodies[j]
        require(
            body["id"] != "holder" and body["id"] != "shank",
            "reserved tool assembly id",
        )
        for k in ctx.steps(3):
            require(body["min_mm"][k] < body["max_mm"][k], "invalid component bounds")
        resolved.append(
            ctx.overlay(body, {"axis_factors": linear_frame(body["frame"], layout)})
        )
        pts = ctx.getv(body, "convex_vertices_mm", [])
        for i in ctx.steps(len(pts)):
            for k in ctx.steps(3):
                require(
                    body["min_mm"][k] <= pts[i][k] <= body["max_mm"][k],
                    "convex vertex outside declared component bounds",
                )
    coverage = collision_coverage(ctx, part, reports)
    bodies = resolved
    limits = machine["limits"]
    issues = []
    last = initial
    for i in ctx.steps(len(trace)):
        rec = trace[i]
        q = rec["q"]
        arc_pad = ctx.getv(rec, "arc_tolerance_mm", 0)
        tcp_pad = ctx.getv(rec, "rtcp_tolerance_mm", 0)
        for k in ctx.steps(5):
            pad = max(arc_pad,tcp_pad) if k < 2 else tcp_pad if k == 2 else 0
            require(
                limits[k][0] + pad <= q[k] <= limits[k][1] - pad
                and (pad == 0 or limits[k][0] + pad <= last[k] <= limits[k][1] - pad),
                "machine travel exceeded",
            )
        if rec["kind"] == "begin":
            t = ctx.lookup(part["tools"], rec["tool"])
            stick = t["stickout_mm"]
            flute = t["flute_mm"]
            length = t["holder_length_mm"]
            r = t["diameter_mm"] / 2
            if t["role"] == "t_slot":
                r = t["neck_diameter_mm"] / 2
                flute = t["head_thickness_mm"]
            h = t["holder_diameter_mm"] / 2
            radial = t["role"] == "live_radial"
            step = ctx.getv(t, "holder_front_step", {})
            shoulder = stick + ctx.getv(step, "length_mm", length)
            front = ctx.getv(step, "diameter_mm", 2*h)/2
            depth = ctx.getv(t, "holder_chamfer_mm", 0)
            rings = []
            if depth > 0 or shoulder < stick+length:
                rings = [[stick, holder_nose(ctx,t)], [stick+depth,front], [shoulder,front]]
            holder = holder_body(ctx,stick,shoulder,front,radial,rings)
            rear = None
            if shoulder < stick+length:
                rear = holder_body(ctx,shoulder,stick+length,h,radial,[[shoulder,h],[stick+length,h]])
                rear = ctx.overlay(rear, {"axis_factors": linear_frame("spindle", layout)})
            shank = {
                "id": "shank",
                "frame": "spindle",
                "min_mm": [flute, -r, -r] if radial else [-r, -r, flute],
                "max_mm": [stick, r, r] if radial else [r, r, stick],
            }
            holder = ctx.overlay(
                holder, {"axis_factors": linear_frame("spindle", layout)}
            )
            shank = ctx.overlay(
                shank, {"axis_factors": linear_frame("spindle", layout)}
            )
        for j in ctx.steps(len(pairs)):
            pair = pairs[j]
            require(pair[0] != pair[1], "self collision pair")
            u = (
                holder
                if pair[0] == "holder"
                else shank
                if pair[0] == "shank"
                else ctx.lookup(bodies, pair[0])
            )
            v = (
                holder
                if pair[1] == "holder"
                else shank
                if pair[1] == "shank"
                else ctx.lookup(bodies, pair[1])
            )
            margin = max(arc_pad,tcp_pad)
            hit = swept_collision(ctx, u, v, last, q, machine["pivot_mm"], 0, margin)
            if not hit and rear != None and (pair[0] == "holder" or pair[1] == "holder"):
                hit = swept_collision(ctx, rear if pair[0] == "holder" else u, rear if pair[1] == "holder" else v, last, q, machine["pivot_mm"], 0, margin)
            if hit:
                issues.append(
                    {
                        "op": rec["op"],
                        "source": rec["source"],
                        "sample": i,
                        "pair": pair,
                    }
                )
                require(len(issues) <= 1000, "too many overlapping enclosures")
        last = q
    turning = []
    blank = ctx.getv(machine, "turn_blank", {})
    if ctx.getv(blank, "axial_bins", 0) > 0:
        old = []
        first_setup = reports[0]["setup"]
        for i in ctx.steps(len(reports)):
            rep = reports[i]
            if rep["plan"]["coordinates"] != "XZ_radius" or rep["setup"] != first_setup:
                turning.append(
                    {"id": rep["id"], "state": "non_axisymmetric_or_reclamped"}
                )
                return {"issues": issues, "turning": turning, "coverage": coverage}
            sim = lathe_stock(
                ctx,
                blank,
                old,
                rep["plan"]["moves"],
                rep["job"]["method"],
                rep["job"]["parameters"],
            )
            old = sim["occupied"]
            turning.append(
                ctx.overlay(sim, {"id": rep["id"], "state": "axisymmetric_stock"})
            )
    return {"issues": issues, "turning": turning, "coverage": coverage}


def fit_pivot(ctx, measured, axis, tol):
    require(len(measured) >= 3, "three noncollinear measurements required")
    i = 1 if axis == "A" else 0
    j = 2 if axis == "A" else 1
    k = 0 if axis == "A" else 2
    p = measured[0]
    xx = 0
    xy = 0
    yy = 0
    bx = 0
    by = 0
    for n in ctx.steps(len(measured) - 1):
        q = measured[n + 1]
        x = q[i] - p[i]
        y = q[j] - p[j]
        z = (x * x + y * y) / 2
        xx = xx + x * x
        xy = xy + x * y
        yy = yy + y * y
        bx = bx + x * z
        by = by + y * z
    det = xx * yy - xy * xy
    require(det > 0.00000001 * (xx + yy) ** 2, "insufficient angular spread")
    cx = p[i] + (bx * yy - by * xy) / det
    cy = p[j] + (by * xx - bx * xy) / det
    radius = hypot(cx - p[i], cy - p[j])
    require(radius > tol, "probe radius too small")
    error = 0
    for n in ctx.steps(len(measured)):
        q = measured[n]
        error = max(error, abs(radius - hypot(q[i] - cx, q[j] - cy)), abs(q[k] - p[k]))
    require(error <= tol, "rotary calibration residual exceeds tolerance")
    return [cx, cy, error]


def calibrate(ctx, data):
    a = fit_pivot(ctx, data["a_points"], "A", data["tolerance_mm"])
    c = fit_pivot(ctx, data["c_points"], "C", data["tolerance_mm"])
    require(
        abs(a[0] - c[1]) <= data["tolerance_mm"], "rotary axes do not share a pivot"
    )
    return {
        "pivot_mm": [c[0], (a[0] + c[1]) / 2, a[1]],
        "max_residual_mm": max(a[2], c[2], abs(a[0] - c[1])),
        "verification": "nominal_X_Z_axes_circle_fit",
    }


def macro_blocks(ctx, macros, name, arg):
    rec = ctx.lookup(macros, name)
    code = rec["code"]
    row = [["M", code]]
    if arg > 0:
        row.append(["P", arg])
    result = [row]
    if rec["input"] >= 0:
        result.append(
            [
                ["M", 66],
                ["P", rec["input"]],
                ["L", 3 if rec["level"] == 1 else 4],
                ["Q", rec["timeout_s"]],
            ]
        )
        result.append([["guard", 1]])
    return result


def live_blocks(ctx, macros, dialect, name, arg):
    if dialect == "linuxcnc":
        return macro_blocks(ctx, macros, name, arg)
    # A PLC handshake cannot be inferred from the controller brand.
    # Keep the configured signals explicit in a non-executable virtual block.
    rec = ctx.lookup(macros, name)
    row = [["M", rec["code"]]]
    if arg > 0:
        row.append(["P", arg])
    result = [row]
    if rec["input"] >= 0:
        result.append([["JCAM_WAIT", 0], ["P", rec["input"]], ["L", rec["level"]], ["Q", rec["timeout_s"]]])
    return result


def user_blocks(ctx, macros, names):
    rows = []
    for i in ctx.steps(len(names)):
        name = names[i]
        require(
            name != "orient"
            and name != "engage_c"
            and name != "release_c"
            and name != "clamp"
            and name != "unclamp"
            and name != "live_start"
            and name != "live_stop",
            "reserved spindle action in operation hooks",
        )
        batch = macro_blocks(ctx, macros, name, 0)
        for j in ctx.steps(len(batch)):
            rows.append(batch[j])
    return rows


def fanuc_length_block(tip, origin, gauge, offset, feed):
    # The start block targets the tip with H applied. The cancel block
    # targets the unchanged spindle gauge point with compensation off.
    row = [["G",43.4 if offset > 0 else 49], ["G",1], ["G",94],
           ["Z",tip-origin if offset > 0 else tip+gauge-origin]]
    if offset > 0:
        row.append(["H",offset])
    row.append(["F",feed])
    return row


def siemens_840d_wcs(wcs):
    return wcs if wcs <= 57 else wcs + 447


def part_blocks(ctx, part, reports, trace):
    ctx.progress("postprocess", 0, 1)
    machine = part["machine"]
    macros = machine["macros"]
    cut_limit = cutting_feed_limit(ctx, machine)
    require(
        ctx.unique(macros, "id") and ctx.unique(macros, "code"),
        "duplicate machine macro action or code",
    )
    dialect = reports[0]["job"]["post"]
    profile = ctx.getv(machine,"tcp","cam_axes")
    linuxcnc_tcp = profile == "linuxcnc_xyzac_trt"
    mitsubishi_tcp = profile == "mitsubishi_m800v_type1"
    fanuc_tcp = profile == "fanuc_30i_type1"
    siemens_tcp = profile == "siemens_840d_traori"
    if linuxcnc_tcp:
        require(dialect == "linuxcnc" and machine["model"] == "xyzac",
                "RTCP reference profile requires LinuxCNC and an XYZAC table")
        for i in ctx.steps(len(macros)):
            require(macros[i]["code"] != 428 and macros[i]["code"] != 429,
                    "RTCP profile reserves M428 and M429")
    if mitsubishi_tcp:
        require(dialect == "mitsubishi" and machine["model"] == "xyzac",
                "Mitsubishi Type 1 RTCP requires the Mitsubishi post and an XYZAC table")
    if fanuc_tcp:
        require(dialect == "fanuc" and machine["model"] == "xyzac",
                "FANUC Type 1 RTCP requires the FANUC post and an XYZAC table")
    if siemens_tcp:
        require(dialect == "siemens" and machine["model"] == "xyzac",
                "Siemens TRAORI requires the Siemens post and an XYZAC table")
    lathe = turning_model(machine["model"])
    require(not lathe or dialect != "grbl", "GRBL has no virtual lathe post")
    diameter = lathe and (dialect == "fanuc" or dialect == "mitsubishi")
    feed_mode = 98 if diameter else 94
    if diameter:
        header = [[["percent", 0]], [["O", 300]], [["G", 21], ["G", 18], ["G", 40], ["G", 97], ["G", 98]]]
    elif dialect == "linuxcnc":
        header = [
            [
                ["G", 21],
                ["G", 90],
                ["G", 40],
                ["G", 49],
                ["G", 80],
                ["G", 94],
                ["G", 97],
                ["G", 61.1],
            ]
        ]
    elif dialect == "siemens":
        header = [[["G", 710], ["G", 90], ["G", 40], ["D", 0], ["G", 94], ["G", 60]]]
        if siemens_tcp:
            header.append([["TRAFOOF", 0]])
    elif dialect == "grbl":
        header = [[["G", 21], ["G", 90], ["G", 40], ["G", 49], ["G", 94]]]
    else:
        mode_reset = [["G", 21], ["G", 90], ["G", 40]]
        if not fanuc_tcp:
            mode_reset.append(["G", 49])
        mode_reset.append(["G", 80])
        mode_reset.append(["G", 94])
        mode_reset.append(["G", 61])
        header = [
            [["percent", 0]],
            [["O", 300]],
            mode_reset,
        ]
    header.append([["M", 5]])
    if linuxcnc_tcp:
        header.append([["M", 429]])
    blocks = [{"op": "", "source": -1, "rows": header}]
    last = machine["park"]
    last_slot = -1
    old_wcs = -1
    tcp = False
    fanuc_frame = last
    fanuc_lengths = []
    for i in ctx.steps(len(trace)):
        rec = trace[i]
        kind = rec["kind"]
        q = rec["q"]
        rows = []
        seconds = 0
        if kind == "begin":
            rep = ctx.lookup(reports, rec["op"])
            job = rep["job"]
            require(
                job["post"] == dialect, "all operations must use the same controller"
            )
            op = ctx.lookup(part["operations"], rec["op"])
            setup = ctx.lookup(part["setups"], op["setup"])
            tool = ctx.lookup(part["tools"], rep["tool"])
            length_offset = ctx.getv(tool,"offset",tool["slot"])
            if siemens_tcp:
                # Reapply the active frame and cutting edge after transformation changes.
                siemens_frame = [["G",siemens_840d_wcs(setup["wcs"])], ["G",17],
                                 ["D",ctx.getv(tool,"offset",1)]]
            gauge = ctx.getv(tool,"gauge_length_mm",0) if fanuc_tcp else 0
            if fanuc_tcp:
                require(gauge > 0,"FANUC Type 1 RTCP requires each programmed tool's measured gauge length")
                switch_feed = min(job["entry_feed_mm_min"],cut_limit)
            origin = setup["origin_mm"]
            mode = rep["plan"]["coordinates"]
            tcp_operation = profile != "cam_axes" and mode == "tool_pose"
            if fanuc_tcp and tcp_operation:
                for h in ctx.steps(len(fanuc_lengths)):
                    saved = fanuc_lengths[h]
                    require(saved[0] != length_offset or saved[1] == gauge,
                            "FANUC RTCP H offset has conflicting measured gauge lengths")
                fanuc_lengths.append([length_offset,gauge])
            native_arc = job["method"] == "xy_arc" and not ctx.getv(rep["plan"],"linearized_fixture_arc",False)
            if native_arc and dialect == "linuxcnc":
                rows.append([["G", 91.1]])
            live = mode == "XYZC"
            indexed = live and job["method"] != "polar" and job["method"] != "wrap_c"
            active = False
            clamped = False
            sync = mode == "XYZ+phase" or mode == "XZ+phase"
            require(
                dialect == "linuxcnc"
                or mode == "XYZ"
                or lathe
                or (
                    dialect != "grbl"
                    and (mode == "XYZA" or mode == "XYZAC" or mode == "tool_pose")
                ),
                "this multi-axis or synchronous program requires the virtual LinuxCNC profile",
            )
            require(
                dialect == "linuxcnc"
                or (
                    len(ctx.getv(op, "before", [])) == 0
                    and len(ctx.getv(op, "after", [])) == 0
                ),
                "OEM hooks need the configured LinuxCNC macro profile",
            )
            pitch = 0
            if sync:
                p = job["parameters"]
                pitch = p["pitch"] * ctx.getv(p, "starts", 1)
                require(
                    job["spindle_rpm"] * pitch <= cut_limit,
                    "synchronous feed exceeds the machine feed limit",
                )
            if old_wcs != -1 and old_wcs != setup["wcs"]:
                rows.append([["M", 0]])
            old_wcs = setup["wcs"]
            if siemens_tcp:
                rows.append([["G", 94]])
            else:
                rows.append(
                    [
                        ["G", siemens_840d_wcs(setup["wcs"]) if lathe and dialect == "siemens" else setup["wcs"]],
                        ["G", 18 if mode == "XZ_radius" or mode == "XZ+phase" else 17],
                        ["G", feed_mode],
                    ]
                )
            if lathe and dialect == "siemens":
                rows.append([["DIAMOF", 0]])
            if lathe and dialect == "linuxcnc":
                rows.append([["G", 8]])
            if last_slot != tool["slot"]:
                if diameter:
                    require(tool["slot"] <= 99 and length_offset <= 99, "lathe T word requires a two-digit station and offset")
                    rows.append([["T", 100 * tool["slot"] + length_offset]])
                elif dialect == "grbl":
                    require(
                        last_slot == -1,
                        "stock GRBL requires one preset tool per program",
                    )
                elif dialect == "siemens":
                    rows.append([["T", tool["slot"]]])
                    rows.append([["M", 6]])
                    if not siemens_tcp:
                        rows.append([["D", ctx.getv(tool, "offset", 1)]])
                else:
                    rows.append([["T", tool["slot"]], ["M", 6]])
                    if not fanuc_tcp:
                        rows.append([["G", 43], ["H", length_offset]])
                last_slot = tool["slot"]
            if fanuc_tcp:
                rows.append(fanuc_length_block(last[2],origin[2],gauge,0,switch_feed))
            if siemens_tcp:
                rows.append(siemens_frame)
            aux = user_blocks(ctx, macros, ctx.getv(op, "before", []))
            for h in ctx.steps(len(aux)):
                rows.append(aux[h])
            if live:
                names = ["orient", "engage_c", "unclamp"]
                for k in ctx.steps(len(names)):
                    aux = live_blocks(ctx, macros, dialect, names[k], 0)
                    for h in ctx.steps(len(aux)):
                        rows.append(aux[h])
            else:
                rows.append(
                    [
                        ["S", job["spindle_rpm"]],
                        ["M", 4 if sync and p["hand"] == "left" else 3],
                    ]
                )
        else:
            # Keep machine-coordinate escape, indexing and fixture transitions
            # on their planned joint paths. Apply TCP within the work path.
            role = ctx.getv(rec,"link_role","")
            next_tcp = tcp_operation and rec["source"] >= 0 and role != "fixture_avoidance" and role != "rest_clearance"
            if next_tcp != tcp:
                if linuxcnc_tcp:
                    rows.append([["M",428 if next_tcp else 429]])
                elif fanuc_tcp:
                    if next_tcp:
                        fanuc_frame = last
                    offset = length_offset if next_tcp else 0
                    rows.append(fanuc_length_block(last[2],origin[2],gauge,offset,switch_feed))
                elif siemens_tcp:
                    rows.append([["TRAORI" if next_tcp else "TRAFOOF", 0]])
                    rows.append(siemens_frame)
                    if next_tcp:
                        rows.append([["ORIWKS", 0]])
                        rows.append([["ORIAXESFR", 0]])
                elif next_tcp:
                    require(length_offset > 0,"Mitsubishi Type 1 RTCP requires a tool length offset")
                    rows.append([["G",43.4],["H",length_offset],["P",1]])
                else:
                    rows.append([["G",49]])
                    rows.append([["G",43],["H",length_offset]])
                tcp = next_tcp
            dc = abs(q[4] - last[4])
            da = abs(q[3] - last[3])
            changing = indexed and dc > 0.00000001
            if active and (kind == "escape" or kind == "park" or changing):
                aux = live_blocks(ctx, macros, dialect, "live_stop", 0)
                for h in ctx.steps(len(aux)):
                    rows.append(aux[h])
                active = False
            if clamped and (kind == "escape" or kind == "park" or changing):
                aux = live_blocks(ctx, macros, dialect, "unclamp", 0)
                for h in ctx.steps(len(aux)):
                    rows.append(aux[h])
                clamped = False
            cutting = kind == "entry" or kind == "cut"
            if indexed and changing:
                require(not cutting, "C rotation while indexed tool is cutting")
            if live and cutting and not active:
                if indexed:
                    aux = live_blocks(ctx, macros, dialect, "clamp", 0)
                    for h in ctx.steps(len(aux)):
                        rows.append(aux[h])
                    clamped = True
                aux = live_blocks(ctx, macros, dialect, "live_start", job["spindle_rpm"])
                for h in ctx.steps(len(aux)):
                    rows.append(aux[h])
                active = True
            feed = (
                job["entry_feed_mm_min"]
                if kind == "entry"
                else job["feed_mm_min"]
                if cutting
                else machine["linear_rate"]
            )
            override=ctx.getv(rec,"feed_mm_min",0)
            feed = min(override if override>0 else feed, cut_limit if cutting else machine["linear_rate"])
            travel = hypot(hypot(q[0] - last[0], q[1] - last[1]), q[2] - last[2])
            rotated = mode == "tool_pose" or mode == "XYZAC" or mode == "XYZA" or live
            if native_arc and kind == "entry":
                arc_start = q
            if native_arc and kind == "cut":
                move = rep["plan"]["moves"][rec["source"]]
                if move["arc_end"]:
                    sweep = abs(job["parameters"]["sweep_deg"])
                    seconds = (
                        60
                        * job["parameters"]["radius"]
                        * radians(sweep)
                        / ceil(radians(sweep) / (pi / 2))
                        / feed
                    )
                    center = job["parameters"]["arc_center"]
                    rows.append(
                        [
                            ["G", 3 if job["parameters"]["sweep_deg"] > 0 else 2],
                            ["X", q[0] - origin[0]],
                            ["Y", q[1] - origin[1]],
                            ["I", center[0] - (arc_start[0] - origin[0])],
                            ["J", center[1] - (arc_start[1] - origin[1])],
                            ["F", feed],
                        ]
                    )
                    arc_start = q
            elif sync and kind == "cut":
                seconds = (
                    60
                    * travel
                    * (2 if mode == "XYZ+phase" else 1)
                    / (job["spindle_rpm"] * pitch)
                )
                rows.append(
                    [
                        ["G", 33.1 if mode == "XYZ+phase" else 32 if dialect == "fanuc" else 33],
                        ["Z", q[2] - origin[2]],
                        ["F" if diameter else "K", pitch],
                    ]
                )
            elif kind != "sync_reverse" and (
                travel > 0.00000001 or da + dc > 0.00000001
            ):
                pivot = machine["pivot_mm"]
                if tcp and fanuc_tcp:
                    coordinates = fanuc_frame_coordinates(q,pivot,origin,fanuc_frame)
                elif tcp:
                    coordinates = rtcp_workpiece_pose(q,pivot,origin)
                else:
                    coordinates = [q[0]-origin[0],q[1]-origin[1],q[2]+gauge-origin[2]]
                row = [["G", 1]]
                rotary_only = False
                g94_tcp = tcp and (mitsubishi_tcp or fanuc_tcp)
                if g94_tcp:
                    if fanuc_tcp:
                        start = fanuc_frame_coordinates(last,pivot,origin,fanuc_frame)
                    else:
                        start = rtcp_workpiece_pose(last,pivot,origin)
                    words = nc_xyz_words(coordinates)
                    commanded_travel = programmed_xyz_distance(nc_xyz_words(start),words)
                    rotary_only = commanded_travel == 0 and da+dc > 0
                    require(rotary_only or commanded_travel > 0,
                            "G94 RTCP movement below NC resolution")
                    coordinates = words
                if not rotary_only:
                    row.append(["X",coordinates[0] * 2 if diameter else coordinates[0]])
                    if machine["model"] != "xz" and machine["model"] != "xzc":
                        row.append(["Y",coordinates[1]])
                    row.append(["Z",coordinates[2]])
                if mode == "tool_pose" or mode == "XYZA" or mode == "XYZAC":
                    row.append(["A", q[3]])
                if mode == "tool_pose" or mode == "XYZAC" or live:
                    row.append(["C", q[4]])
                if rotated:
                    arm = (
                        max(
                            hypot(
                                hypot(q[0] - pivot[0], q[1] - pivot[1]), q[2] - pivot[2]
                            ),
                            hypot(
                                hypot(last[0] - pivot[0], last[1] - pivot[1]),
                                last[2] - pivot[2],
                            ),
                        )
                        + tool["stickout_mm"]
                    )
                    if tcp:
                        if g94_tcp:
                            travel = commanded_travel
                        else:
                            start = rtcp_workpiece_pose(last,pivot,origin)
                            travel = programmed_xyz_distance(start,coordinates)
                    rate = min(feed,machine["linear_rate"]) if tcp else feed
                    duration = max(
                        0.02 / 60,
                        (travel + arm * radians(da + dc)) / rate,
                        max(da, dc) / machine["rotary_rate"],
                    )
                    if mitsubishi_tcp or g94_tcp:
                        # At G94, TCP translation is measured in the table
                        # frame. Rotary-only blocks use degrees. Outside TCP,
                        # Mitsubishi combines linear and angular command distance.
                        angular_distance = hypot(da,dc)
                        distance = hypot(travel,angular_distance)
                        if tcp:
                            distance = angular_distance if rotary_only else travel
                        programmed_feed = distance/duration
                        if fanuc_tcp and rotary_only:
                            programmed_feed = min(programmed_feed,machine["rotary_rate"])
                        programmed_feed = floor(programmed_feed*10000000)/10000000
                        require(programmed_feed > 0,"G94 feed is below NC resolution")
                        row.append(["F",programmed_feed])
                        seconds = 60*distance/programmed_feed
                    else:
                        rows.append([["G", 93]])
                        seconds = 60 * duration
                        row.append(["F", 1 / duration])
                else:
                    seconds = 60 * travel / feed
                    row.append(["F", feed])
                rows.append(row)
            if kind == "park":
                rows.append([["G", feed_mode]])
                if live:
                    aux = live_blocks(ctx, macros, dialect, "release_c", 0)
                    for h in ctx.steps(len(aux)):
                        rows.append(aux[h])
                rows.append([["M", 5]])
                aux = user_blocks(ctx, macros, ctx.getv(op, "after", []))
                for h in ctx.steps(len(aux)):
                    rows.append(aux[h])
        if len(rows) > 0:
            blocks.append(
                {
                    "op": rec["op"],
                    "source": rec["source"],
                    "trace_index": i,
                    "rows": rows,
                    "motion_kind": kind,
                    "programmed_s": seconds,
                }
            )
        last = q
    footer = [[["M", 2 if dialect == "linuxcnc" else 30]]]
    if dialect == "fanuc" or dialect == "mitsubishi":
        footer.append([["percent", 0]])
    blocks.append({"op": "", "source": -1, "rows": footer})
    ctx.progress("postprocess", 1, 1)
    return blocks


def nc_setup(ctx, part, operation):
    return ctx.lookup(part["setups"], ctx.lookup(part["operations"], operation)["setup"])


def nc_arc_samples(ctx, q, row, origin, count):
    x = q[0]
    y = q[1]
    ox = 0
    oy = 0
    feed = 0
    for j in ctx.steps(len(row)):
        key = row[j][0]
        value = row[j][1]
        if key == "X":
            x = value + origin[0]
        elif key == "Y":
            y = value + origin[1]
        elif key == "I":
            ox = value
        elif key == "J":
            oy = value
        elif key == "F":
            feed = value
    cx = q[0] + ox
    cy = q[1] + oy
    dx = x - cx
    dy = y - cy
    radius = hypot(ox, oy)
    angle = atan2(-ox * dy + oy * dx, -ox * dx - oy * dy)
    direction = 1 if row[0][1] == 3 else -1
    require(
        count > 0 and feed > 0 and radius > 0 and abs(radius - hypot(dx, dy)) < 0.000001
        and direction * angle > 0 and abs(angle) <= pi / 2 + 0.000001,
        "invalid rotary replay XY arc",
    )
    duration = 60 * radius * abs(angle) / feed / count
    samples = []
    start = atan2(-oy, -ox)
    for j in ctx.steps(count):
        a = start + angle * (j + 1) / count
        samples.append(
            [x if j + 1 == count else cx + radius * cos(a),
             y if j + 1 == count else cy + radius * sin(a), q[2], q[3], q[4]]
        )
    return {"samples": samples, "motion_s": duration}


def fanuc_switch_check(ctx, row, tip_z, origin_z, gauge, offset):
    z = None
    h = 0
    feed = 0
    linear = False
    units_per_minute = False
    for k in ctx.steps(len(row)):
        key = row[k][0]
        value = row[k][1]
        if key == "Z":
            z = value
        elif key == "H":
            h = value
        elif key == "F":
            feed = value
        elif key == "G" and value == 1:
            linear = True
        elif key == "G" and value == 94:
            units_per_minute = True
    require(z != None and h == offset and linear and units_per_minute and feed > 0,
            "invalid FANUC RTCP length transition")
    target_tip = z + origin_z - (0 if offset > 0 else gauge)
    require(abs(target_tip-tip_z) < 0.000001, "FANUC RTCP transition changes the spindle position")
    return target_tip


def rotary_nc_trace(ctx, part, trace, groups):
    ctx.progress("readback", 0, 1)
    machine = part["machine"]
    q = machine["park"]
    dialect = part["operations"][0]["job"]["post"]
    diameter = turning_model(machine["model"]) and (dialect == "fanuc" or dialect == "mitsubishi")
    elapsed = 0
    inverse_time = False
    profile = ctx.getv(machine,"tcp","cam_axes")
    linuxcnc_tcp = profile == "linuxcnc_xyzac_trt"
    mitsubishi_tcp = profile == "mitsubishi_m800v_type1"
    fanuc_tcp = profile == "fanuc_30i_type1"
    siemens_tcp = profile == "siemens_840d_traori"
    rtcp_inverse_time = linuxcnc_tcp or siemens_tcp
    tcp = False
    gauge = 0
    fanuc_frame = q
    siemens_frame_ready = False
    siemens_orientation = 0
    spindle_rpm = 0
    spindle_direction = 0
    return_line = 0
    return_position = q
    return_duration = 0
    return_sync = {}
    arc = []
    arc_start = 0
    arc_line = 0
    arc_duration = 0
    result = []
    group_index = 0
    for i in ctx.steps(len(trace)):
        rec = trace[i]
        if fanuc_tcp and rec["kind"] == "begin":
            tool = ctx.lookup(part["tools"],rec["tool"])
            gauge = tool["gauge_length_mm"]
            length_offset = ctx.getv(tool,"offset",tool["slot"])
        if siemens_tcp and rec["kind"] == "begin":
            setup = nc_setup(ctx, part, rec["op"])
            tool = ctx.lookup(part["tools"],rec["tool"])
            siemens_work_offset = siemens_840d_wcs(setup["wcs"])
            siemens_edge = ctx.getv(tool,"offset",1)
            siemens_frame_ready = False
        line = 0
        duration = 0
        auxiliary = []
        sync = None
        tcp_samples = []
        tcp_pad = 0
        if return_line != 0:
            require(rec["kind"] == "sync_reverse", "missing synchronized tap return")
            q = return_position
            duration = return_duration
            line = return_line
            return_line = 0
            sync = return_sync
        # A native arc ends at one emitted block but spans several audit samples.
        if len(arc) == 0 and rec["kind"] == "cut" and ctx.getv(rec, "arc_tolerance_mm", 0) > 0 and group_index < len(groups):
            pending = groups[group_index]
            for j in ctx.steps(len(pending["rows"])):
                row = pending["rows"][j]
                if row[0][0] == "G" and (row[0][1] == 2 or row[0][1] == 3):
                    if siemens_tcp:
                        require(siemens_frame_ready and not tcp and not inverse_time,
                                "Siemens arc replay requires the active work offset and cutting edge")
                    origin = nc_setup(ctx, part, rec["op"])["origin_mm"]
                    curve = nc_arc_samples(ctx, q, row, origin, pending["trace_index"] - i + 1)
                    arc = curve["samples"]
                    arc_start = i
                    arc_line = pending["line_numbers"][j]
                    arc_duration = curve["motion_s"]
        if len(arc) > 0:
            q = arc[i - arc_start]
            duration = arc_duration
            line = arc_line
            if i - arc_start + 1 == len(arc):
                arc = []
        if group_index < len(groups) and groups[group_index]["trace_index"] == i:
            group = groups[group_index]
            group_index = group_index + 1
            for j in ctx.steps(len(group["rows"])):
                row = group["rows"][j]
                mitsubishi_enable = mitsubishi_tcp and row[0][0] == "G" and row[0][1] == 43.4
                mitsubishi_cancel = mitsubishi_tcp and tcp and row[0][0] == "G" and row[0][1] == 49
                fanuc_switch = fanuc_tcp and row[0][0] == "G" and (row[0][1] == 43.4 or row[0][1] == 49)
                has_auxiliary = mitsubishi_enable or mitsubishi_cancel or fanuc_switch
                if siemens_tcp:
                    keyword = row[0][0]
                    if keyword == "TRAORI" or keyword == "TRAFOOF":
                        enable = keyword == "TRAORI"
                        require(line == 0 and enable != tcp and (not enable or rec["source"] >= 0),
                                "invalid Siemens TRAORI mode switch")
                        tcp = enable
                        siemens_frame_ready = False
                        siemens_orientation = 0
                        has_auxiliary = True
                    elif keyword == "G" and row[0][1] == siemens_work_offset:
                        require(len(row) == 3 and row[1][0] == "G" and row[1][1] == 17
                                and row[2][0] == "D" and row[2][1] == siemens_edge,
                                "invalid Siemens work offset or cutting edge")
                        siemens_frame_ready = True
                        has_auxiliary = True
                    elif keyword == "ORIWKS" or keyword == "ORIAXESFR":
                        require(tcp and siemens_frame_ready and line == 0
                                and siemens_orientation == (0 if keyword == "ORIWKS" else 1),
                                "invalid Siemens orientation mode sequence")
                        siemens_orientation = siemens_orientation + 1
                        has_auxiliary = True
                for k in ctx.steps(len(row)):
                    key = row[k][0]
                    if key == "M" or key == "S" or key == "T" or key == "JCAM_WAIT":
                        has_auxiliary = True
                    if key == "S":
                        spindle_rpm = row[k][1]
                    if key == "M" and (row[k][1] == 3 or row[k][1] == 4 or row[k][1] == 5):
                        spindle_direction = 1 if row[k][1] == 3 else -1 if row[k][1] == 4 else 0
                if has_auxiliary:
                    auxiliary.append({"line": group["line_numbers"][j], "words": row})
                if linuxcnc_tcp and row[0][0] == "M":
                    if row[0][1] == 428:
                        require(not tcp and rec["source"] >= 0 and line == 0,"invalid RTCP enable")
                        tcp = True
                    elif row[0][1] == 429:
                        require(tcp and line == 0,"invalid RTCP cancel")
                        tcp = False
                if mitsubishi_enable:
                    require(not tcp and not inverse_time and rec["source"] >= 0 and line == 0,
                            "invalid Mitsubishi RTCP enable")
                    tcp = True
                elif mitsubishi_cancel:
                    require(line == 0,"invalid Mitsubishi RTCP cancel")
                    tcp = False
                if fanuc_switch:
                    enable = row[0][1] == 43.4
                    require(line == 0 and (enable != tcp or rec["kind"] == "begin")
                            and (not enable or rec["source"] >= 0), "invalid FANUC RTCP mode switch")
                    origin = nc_setup(ctx,part,rec["op"])["origin_mm"]
                    tip_z = fanuc_switch_check(ctx,row,q[2],origin[2],gauge,length_offset if enable else 0)
                    q = add_axis(q,2,tip_z)
                    tcp = enable
                    inverse_time = False
                    if enable:
                        fanuc_frame = q
                if row[0][0] == "G":
                    g = row[0][1]
                    if g == 93 or g == 94 or (diameter and g == 98):
                        inverse_time = g == 93
                    require((g != 2 and g != 3) or line == group["line_numbers"][j],
                            "XY arc does not match the virtual trace")
                    if g == 1 or g == 32 or g == 33 or g == 33.1:
                        require(line == 0, "multiple NC moves for one trace sample")
                        if siemens_tcp:
                            require(siemens_frame_ready and (not tcp or siemens_orientation == 2),
                                    "Siemens motion requires the work offset, cutting edge and orientation mode")
                        origin = nc_setup(ctx, part, rec["op"])["origin_mm"]
                        previous = q
                        coordinate_offset = [origin[0],origin[1],origin[2]-gauge]
                        programmed_start = q
                        if tcp:
                            require(g == 1 and inverse_time == rtcp_inverse_time,
                                    "RTCP requires the controller's linear interpolation feed mode")
                            programmed_start = rtcp_workpiece_pose(q,machine["pivot_mm"],origin)
                            q = programmed_start
                            if fanuc_tcp:
                                xyz = fanuc_frame_coordinates(previous,machine["pivot_mm"],origin,fanuc_frame)
                                q = [xyz[0],xyz[1],xyz[2],q[3],q[4]]
                            coordinate_offset = [0,0,0]
                        feed = 0
                        lead = 0
                        linear_command = False
                        for k in ctx.steps(len(row)):
                            key = row[k][0]
                            value = row[k][1]
                            if key == "X":
                                q = add_axis(q, 0, (value / 2 if diameter else value) + coordinate_offset[0])
                                linear_command = True
                            elif key == "Y":
                                q = add_axis(q, 1, value + coordinate_offset[1])
                                linear_command = True
                            elif key == "Z":
                                q = add_axis(q, 2, value + coordinate_offset[2])
                                linear_command = True
                            elif key == "A":
                                q = add_axis(q, 3, value)
                            elif key == "C":
                                q = add_axis(q, 4, value)
                            elif key == "F" and g == 1:
                                feed = value
                            elif key == "K" or key == "F":
                                lead = value
                                feed = value * spindle_rpm
                        if tcp:
                            if fanuc_tcp:
                                if linear_command:
                                    q = fanuc_frame_workpiece(q,machine["pivot_mm"],origin,fanuc_frame)
                                else:
                                    q = [programmed_start[0],programmed_start[1],programmed_start[2],q[3],q[4]]
                            tcp_travel = programmed_xyz_distance(programmed_start,q)
                            span = rtcp_machine_span(ctx,programmed_start,q,machine["pivot_mm"],origin)
                            tcp_samples = span["samples"]
                            tcp_pad = span["error_mm"]
                            q = rtcp_machine_pose(q,machine["pivot_mm"],origin)
                        require(feed > 0, "rotary NC replay requires positive feed")
                        travel = programmed_xyz_distance(previous,q)
                        if mitsubishi_tcp or (fanuc_tcp and tcp):
                            turn = hypot(q[3]-previous[3],q[4]-previous[4])
                            if tcp:
                                travel = tcp_travel if linear_command else turn
                            else:
                                travel = hypot(travel,turn)
                        duration = 60 / feed if g == 1 and inverse_time else 60 * travel / feed
                        line = group["line_numbers"][j]
                        if g == 32 or g == 33 or g == 33.1:
                            require(lead > 0 and spindle_direction != 0, "rotary NC replay requires synchronized spindle direction and lead")
                            sync = {"lead_mm": lead, "nominal_rpm": spindle_rpm,
                                    "signed_revolutions": spindle_direction * travel / lead,
                                    "direction": spindle_direction, "phase_reference": "nominal_index"}
                        if g == 33.1:
                            return_line = line
                            return_position = previous
                            return_duration = duration
                            return_sync = ctx.overlay(sync, {"direction": -spindle_direction,
                                                            "signed_revolutions": -sync["signed_revolutions"]})
        for k in ctx.steps(5):
            require(abs(q[k] - rec["q"][k]) < 0.000001,
                    "rotary NC endpoint differs from the virtual machine trace")
        if len(tcp_samples) > 0:
            duration = duration/(len(tcp_samples)+1)
            require(len(result)+len(tcp_samples) < 250000,"RTCP replay exceeds machine sample budget")
            for j in ctx.steps(len(tcp_samples)):
                elapsed = elapsed+duration
                middle = ctx.overlay(rec,{
                    "q":tcp_samples[j], "nc_line":line, "nc_auxiliary":[],
                    "motion_s":duration, "elapsed_motion_s":elapsed, "rtcp_tolerance_mm":tcp_pad,
                })
                if fanuc_tcp:
                    middle = ctx.overlay(middle,{"gauge_z_mm":tcp_samples[j][2]+gauge})
                result.append(middle)
        elapsed = elapsed + duration
        sample = ctx.overlay(rec, {
            "q": q, "nc_line": line, "nc_auxiliary": auxiliary,
            "motion_s": duration, "elapsed_motion_s": elapsed,
        })
        if sync != None:
            sample = ctx.overlay(sample, {"spindle_sync": sync})
        if tcp_pad > 0:
            sample = ctx.overlay(sample,{"rtcp_tolerance_mm":tcp_pad})
        if fanuc_tcp:
            sample = ctx.overlay(sample,{"gauge_z_mm":q[2]+gauge})
        result.append(sample)
    require(return_line == 0 and len(arc) == 0, "incomplete rotary NC motion")
    require(not tcp,"RTCP mode remained active at program end")
    ctx.progress("readback", 1, 1)
    return result


def swept_axis_box(ctx, u, v, d, e, lo, hi, r, pad):
    lower = []
    upper = []
    for k in ctx.steps(3):
        a = u[k] + lo * d[k]
        b = u[k] + hi * d[k]
        c = v[k] + lo * e[k]
        h = v[k] + hi * e[k]
        lower.append(min(a, b, c, h) - r - pad)
        upper.append(max(a, b, c, h) + r + pad)
    return [lower, upper]


def overlap_list(ctx, box, obstacles):
    for i in ctx.steps(len(obstacles)):
        f = obstacles[i]
        if (
            box[0][0] <= f[1][0]
            and box[1][0] >= f[0][0]
            and box[0][1] <= f[1][1]
            and box[1][1] >= f[0][1]
            and box[0][2] <= f[1][2]
            and box[1][2] >= f[0][2]
        ):
            return True
    return False


def axis_transition(ctx, u, v, d, e, tool, sections, r, flute, faces, fixtures, angle, margin):
    stick = tool["stickout_mm"] - r
    end = stick + tool["holder_length_mm"]
    pad = angle * angle * max(abs(end), r) / 8 + margin + 0.001
    for i in ctx.steps(len(sections)):
        band = sections[i]
        holder = swept_axis_box(ctx, u, v, d, e, band[0]-r, band[1]-r, band[2], pad)
        if overlap_list(ctx, holder, faces) or overlap_list(ctx, holder, fixtures):
            return False
    shank = swept_axis_box(ctx, u, v, d, e, flute - r, stick, r, pad)
    if overlap_list(ctx, shank, faces):
        return False
    # The cylindrical flute starts at the ball equator. Its radial projection
    # on coordinate k is r*sqrt(1-axis[k]^2). Same-sign slerp endpoints
    # bound |axis[k]| below throughout a shortest arc.
    barrel = swept_axis_box(
        ctx,
        u,
        v,
        d,
        e,
        0,
        flute - r,
        0,
        angle * angle * (flute - r) / 8 + margin + 0.001,
    )
    low = []
    high = []
    for k in ctx.steps(3):
        axis_min = min(abs(d[k]), abs(e[k])) if d[k] * e[k] > 0 else 0
        extent = r * sqrt(max(0, 1 - axis_min * axis_min))
        low.append(barrel[0][k] - extent)
        high.append(barrel[1][k] + extent)
    if overlap_list(ctx, [low, high], faces):
        return False
    whole = swept_axis_box(ctx, u, v, d, e, 0, stick, r, pad)
    return not overlap_list(ctx, whole, fixtures)


def search_tool_axes(ctx, project, centers, nominal, margin):
    config = project["axis_search"]
    job = project["surface"]
    tool = job["tool_assembly"]
    r = job["ball_diameter_mm"] / 2
    sections = holder_sections(ctx, tool)
    flute = config["flute_mm"]
    require(r <= flute <= tool["stickout_mm"], "invalid cutting length in axis search")
    fixtures = []
    source = ctx.getv(job, "fixtures", [])
    for i in ctx.steps(len(source)):
        fixtures.append([source[i]["min_mm"], source[i]["max_mm"]])
    faces = []
    mesh = job["triangles_mm"]
    for i in ctx.steps(len(mesh)):
        tri = mesh[i]
        low = []
        high = []
        for k in ctx.steps(3):
            low.append(min(tri[0][k], tri[1][k], tri[2][k]))
            high.append(max(tri[0][k], tri[1][k], tri[2][k]))
        faces.append([low, high])
    tilt = radians(config["search_tilt_deg"])
    require(
        tilt <= radians(ctx.getv(project, "max_tilt_deg", 60)),
        "search tilt exceeds allowed tilt",
    )
    options = [[0, 0, 1]]
    for i in ctx.steps(config["azimuths"]):
        t = 2 * pi * i / config["azimuths"]
        options.append([cos(t) * sin(tilt), sin(t) * sin(tilt), cos(tilt)])
    dirs = []
    parents = []
    costs = []
    for i in ctx.steps(len(centers)):
        choices = [nominal[i]]
        for k in ctx.steps(len(options)):
            choices.append(options[k])
        prev = dirs[i - 1] if i > 0 else choices
        row = []
        back = []
        for j in ctx.steps(len(choices)):
            opt = choices[j]
            best = 1e20
            parent = -1
            for k in ctx.steps(len(prev) if i > 0 else 1):
                d = prev[k] if i > 0 else opt
                angle = acos(max(-1, min(1, dot3(d, opt))))
                deviation = acos(max(-1, min(1, dot3(nominal[i], opt))))
                score = (costs[k] if i > 0 else 0) + angle + deviation * 0.15
                if (
                    score < best - 1e-10
                    and angle <= radians(config["max_change_deg"]) + 1e-10
                ):
                    u = centers[i - 1] if i > 0 else centers[i]
                    if axis_transition(
                        ctx,
                        u,
                        centers[i],
                        d,
                        opt,
                        tool,
                        sections,
                        r,
                        flute,
                        faces,
                        fixtures,
                        angle,
                        margin,
                    ):
                        best = score
                        parent = k
            row.append(best)
            back.append(parent)
        costs = row
        dirs.append(choices)
        parents.append(back)
    best = 1e20
    winner = -1
    for j in ctx.steps(len(costs)):
        if costs[j] < best - 1e-10:
            best = costs[j]
            winner = j
    require(winner >= 0, "no collision-free path through tool-axis candidates")
    reverse = []
    for j in ctx.steps(len(dirs)):
        i = len(dirs) - 1 - j
        reverse.append(dirs[i][winner])
        winner = parents[i][winner]
    result = []
    for i in ctx.steps(len(reverse)):
        result.append(reverse[len(reverse) - 1 - i])
    return result


def life_minutes(ctx, machine, rep, setup, tool):
    trace = build_trace(ctx, [rep], [setup], machine)
    last = machine["park"]
    minutes = 0
    cut_limit = cutting_feed_limit(ctx, machine)
    job = rep["job"]
    mode = rep["plan"]["coordinates"]
    for i in ctx.steps(len(trace)):
        m = trace[i]
        q = m["q"]
        kind = m["kind"]
        if kind == "cut" or kind == "entry" or kind == "sync_reverse":
            length = hypot(hypot(q[0] - last[0], q[1] - last[1]), q[2] - last[2])
            if kind == "cut" and job["method"] == "xy_arc" and not ctx.getv(rep["plan"],"linearized_fixture_arc",False):
                r = job["parameters"]["radius"]
                length = (
                    2 * r * atan2(length, sqrt(max(0, 4 * r * r - length * length)))
                )
            feed = min(
                job["entry_feed_mm_min"] if kind == "entry" else job["feed_mm_min"],
                cut_limit,
            )
            override=ctx.getv(m,"feed_mm_min",0)
            if override>0:
                feed=min(override,cut_limit)
            if (mode == "XZ+phase" or mode == "XYZ+phase") and kind != "entry":
                feed = (
                    job["spindle_rpm"]
                    * job["parameters"]["pitch"]
                    * ctx.getv(job["parameters"], "starts", 1)
                )
            da = abs(q[3] - last[3])
            dc = abs(q[4] - last[4])
            if (
                mode == "tool_pose"
                or mode == "XYZAC"
                or mode == "XYZA"
                or mode == "XYZC"
            ):
                origin = machine["pivot_mm"]
                arm = (
                    max(
                        hypot(
                            hypot(q[0] - origin[0], q[1] - origin[1]), q[2] - origin[2]
                        ),
                        hypot(
                            hypot(last[0] - origin[0], last[1] - origin[1]),
                            last[2] - origin[2],
                        ),
                    )
                    + tool["stickout_mm"]
                )
                minutes = minutes + max(
                    0.02 / 60,
                    (length + arm * radians(da + dc)) / feed,
                    max(da, dc) / machine["rotary_rate"],
                )
            else:
                minutes = minutes + length / feed
        last = q
    return minutes


def qualified_sister(ctx, t, base):
    group = ctx.getv(base, "sister_group", "")
    step = ctx.getv(t, "holder_front_step", {})
    base_step = ctx.getv(base, "holder_front_step", {})
    return (
        group != ""
        and ctx.getv(t, "sister_group", "") == group
        and t["role"] == base["role"]
        and t["diameter_mm"] == base["diameter_mm"]
        and ctx.getv(t,"corner_radius_mm",0) == ctx.getv(base,"corner_radius_mm",0)
        and ctx.getv(t,"tip_radius_mm",0) == ctx.getv(base,"tip_radius_mm",0)
        and ctx.getv(t,"v_angle_deg",0) == ctx.getv(base,"v_angle_deg",0)
        and ctx.getv(t,"neck_diameter_mm",0) == ctx.getv(base,"neck_diameter_mm",0)
        and ctx.getv(t,"head_thickness_mm",0) == ctx.getv(base,"head_thickness_mm",0)
        and ctx.getv(t,"substrate","carbide") == ctx.getv(base,"substrate","carbide")
        and ctx.getv(t,"flutes",2) == ctx.getv(base,"flutes",2)
        and t["flute_mm"] == base["flute_mm"]
        and t["stickout_mm"] == base["stickout_mm"]
        and t["holder_diameter_mm"] == base["holder_diameter_mm"]
        and t["holder_length_mm"] == base["holder_length_mm"]
        and ctx.getv(step, "diameter_mm", 0) == ctx.getv(base_step, "diameter_mm", 0)
        and ctx.getv(step, "length_mm", 0) == ctx.getv(base_step, "length_mm", 0)
        and ctx.getv(t,"holder_chamfer_mm",0) == ctx.getv(base,"holder_chamfer_mm",0)
        and (ctx.getv(t,"holder_chamfer_mm",0) == 0 or ctx.getv(t,"holder_chamfer_angle_deg",45) == ctx.getv(base,"holder_chamfer_angle_deg",45))
        and ctx.getv(t, "point_angle_deg", 180)
        == ctx.getv(base, "point_angle_deg", 180)
        and ctx.getv(t, "thread_angle_deg", 60)
        == ctx.getv(base, "thread_angle_deg", 60)
        and same_cutting_sections(ctx, t, base)
    )


def reserve_tools(ctx, part, reports):
    tools = part["tools"]
    machine = part["machine"]
    capacity = ctx.getv(machine, "magazine_capacity", 999)
    tracked = False
    for i in ctx.steps(len(tools)):
        t = tools[i]
        start = t["slot"]
        end = start + ctx.getv(t, "occupied_slots", 1) - 1
        require(end <= capacity, "tool exceeds magazine capacity")
        for j in ctx.steps(i):
            u = tools[j]
            require(
                end < u["slot"]
                or start >= u["slot"] + ctx.getv(u, "occupied_slots", 1),
                "overlapping physical magazine slots",
            )
        if ctx.getv(t, "remaining_min", -1) >= 0:
            tracked = True
    if not tracked:
        return reports
    result = []
    for i in ctx.steps(len(reports)):
        rep = reports[i]
        t = ctx.lookup(tools, rep["tool"])
        if ctx.getv(t, "remaining_min", -1) >= 0:
            setup = ctx.lookup(part["setups"], rep["setup"])
            need = life_minutes(ctx, machine, rep, setup, t)
            found = False
            for j in ctx.steps(len(tools) + 1):
                candidate = t if j == 0 else tools[j - 1]
                if not found and (j == 0 or qualified_sister(ctx, candidate, t)):
                    left = ctx.getv(candidate, "remaining_min", -1)
                    for k in ctx.steps(len(result)):
                        if result[k]["tool"] == candidate["id"]:
                            left = left - ctx.getv(result[k], "cut_minutes", 0)
                    if left > 0 and left >= need:
                        rep = ctx.overlay(
                            rep,
                            {
                                "requested_tool": t["id"],
                                "tool": candidate["id"],
                                "cut_minutes": need,
                                "remaining_after_min": left - need,
                            },
                        )
                        found = True
            require(found, "insufficient tool life and no qualified sister tool")
        result.append(rep)
    return result


def time_event(ctx, profile, macros, row, combined_tool_word):
    # Count the macro and its completion wait as one action. M66 Q is a timeout.
    for j in ctx.steps(len(row)):
        word = row[j]
        k = word[0]
        v = word[1]
        key = ""
        if k == "M":
            if v == 6:
                key = "tool_change_s"
            elif v == 0:
                key = "setup_change_s"
            elif v == 3 or v == 4:
                key = "spindle_start_s"
            elif v == 5:
                key = "spindle_stop_s"
            elif v >= 100:
                for n in ctx.steps(len(macros)):
                    if macros[n]["code"] == v:
                        return {
                            "kind": "macro",
                            "id": macros[n]["id"],
                            "seconds": ctx.getv(macros[n], "expected_s", None),
                        }
        elif k == "T" and combined_tool_word:
            key = "tool_change_s"
        elif k == "G" and (v == 32 or v == 33 or v == 33.1):
            key = "sync_engage_s"
        if key != "":
            return {
                "kind": "machine",
                "id": key,
                "seconds": ctx.getv(profile, key, None),
            }
    return None


def estimate_cycle(ctx, part, groups):
    machine = part["machine"]
    profile = ctx.getv(machine, "timing", {})
    macros = machine["macros"]
    index = 1
    ops = part["operations"]
    dialect = ops[0]["job"]["post"]
    combined_tool_word = turning_model(machine["model"]) and (dialect == "fanuc" or dialect == "mitsubishi")
    result = []
    spindle_running = False
    motion = 0
    extras = 0
    pending = 0
    for i in ctx.steps(len(ops)):
        op = ops[i]["id"]
        cutting = 0
        entry = 0
        positioning = 0
        change = 0
        aux = 0
        missing = 0
        events = []
        while index < len(groups) and groups[index]["op"] == op:
            g = groups[index]
            index = index + 1
            seconds = g["programmed_s"]
            kind = g["motion_kind"]
            if kind == "entry":
                entry = entry + seconds
            elif kind == "cut":
                cutting = cutting + seconds
            else:
                positioning = positioning + seconds
            rows = g["rows"]
            for j in ctx.steps(len(rows)):
                event = time_event(ctx, profile, macros, rows[j], combined_tool_word)
                if (
                    event != None
                    and event["kind"] == "machine"
                    and event["id"] == "spindle_start_s"
                ):
                    spindle_running = True
                if (
                    event != None
                    and event["kind"] == "machine"
                    and event["id"] == "spindle_stop_s"
                ):
                    if not spindle_running:
                        event = None
                    spindle_running = False
                if event != None:
                    events.append(event)
                    if (
                        event["id"] == "sync_engage_s"
                        and event["kind"] == "machine"
                        and ops[i]["job"]["method"] == "tap"
                    ):
                        events.append(
                            {
                                "kind": "machine",
                                "id": "tap_reverse_s",
                                "seconds": ctx.getv(profile, "tap_reverse_s", None),
                            }
                        )
        for e in ctx.steps(len(events)):
            event = events[e]
            secs = event["seconds"]
            if secs == None:
                missing = missing + 1
            elif event["kind"] == "machine" and event["id"] == "tool_change_s":
                change = change + secs
            else:
                aux = aux + secs
        programmed = cutting + entry + positioning
        known = programmed + change + aux
        result.append(
            {
                "op": op,
                "cutting_s": cutting,
                "entry_s": entry,
                "positioning_s": positioning,
                "tool_change_s": change,
                "auxiliary_s": aux,
                "programmed_motion_s": programmed,
                "known_total_s": known,
                "estimated_cycle_s": known if missing == 0 else None,
                "untimed_count": missing,
                "events": events,
            }
        )
        motion = motion + programmed
        extras = extras + change + aux
        pending = pending + missing
    return {
        "operations": result,
        "programmed_motion_s": motion,
        "known_total_s": motion + extras,
        "estimated_cycle_s": motion + extras if pending == 0 else None,
        "untimed_count": pending,
        "basis": "programmed_feed_and_configured_machine_actions",
        "excluded": [
            "axis_acceleration_and_jerk",
            "controller_lookahead",
            "feed_override",
            "unplanned_stops",
        ],
    }

