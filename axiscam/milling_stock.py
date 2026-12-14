"""Verified-NC voxel replay and portable milling stock in a material frame."""

import math
from .ac_nc import forward
from .live_stock import frame, convert, runs
from .methods import merge

CELL_LIMIT = 1_500_000


def validate_snapshot(part):
    stock = part.get("milling_stock")
    if stock is None:
        return
    if part["machine"]["model"] not in ("xyz", "xyza", "xyzac"):
        raise ValueError("voxel stock requires a supported milling machine")
    axes = stock["model_axes"]
    if (any(abs(sum(x * y for x, y in zip(a, b)) - (i == j)) > 1e-6
            for i, a in enumerate(axes) for j, b in enumerate(axes))
            or sum(axes[2][k] * (axes[0][i] * axes[1][j] - axes[0][j] * axes[1][i])
                   for i, j, k in ((0, 1, 2), (1, 2, 0), (2, 0, 1))) < 0):
        raise ValueError("voxel stock requires a right-handed orthonormal frame")
    lo, hi = stock["bounds_mm"]
    size = list(map(int, stock["shape"]))
    cells = math.prod(size)
    if cells > CELL_LIMIT or any((b - a) / n < 1e-9 for a, b, n in zip(lo, hi, size)):
        raise ValueError("invalid voxel stock bounds or grid size")
    packed = stock["occupied"]
    previous = 0
    if len(packed) % 2:
        raise ValueError("invalid voxel occupancy intervals")
    for a, b in zip(packed[::2], packed[1::2]):
        if not previous <= a < b <= cells:
            raise ValueError("invalid voxel occupancy intervals")
        previous = b
    cad = part.get("cad", {})
    if "exchange_placement" in stock and "cad_sha256" not in stock:
        raise ValueError("voxel stock placement requires a CAD revision")
    if "cad_sha256" in stock and (stock["cad_sha256"] != cad.get("sha256")
                                 or stock.get("exchange_placement") != cad.get("exchange_placement")):
        raise ValueError("voxel stock belongs to a different CAD revision or placement")


def initial_snapshot(part, reference, divisions=32):
    if "milling_stock" in part:
        return part["milling_stock"]
    settings = part.get("inspection_stock", {})
    lo, hi = settings.get("min_mm"), settings.get("max_mm")
    cad = part.get("cad")
    if lo is None and hi is None and cad:
        lo, hi = [math.inf] * 3, [-math.inf] * 3
        from_model = frame({"model_origin_mm": [0, 0, 0], "model_axes": [[1,0,0], [0,1,0], [0,0,1]]}, reference)
        for face in cad["faces"]:
            for triangle in face["triangles_mm"]:
                for point in triangle:
                    for i, v in enumerate(convert(from_model, point)):
                        lo[i], hi[i] = min(lo[i], v), max(hi[i], v)
    if lo is None or hi is None or any(not math.isfinite(a) or not math.isfinite(b) or a >= b for a, b in zip(lo, hi)):
        raise ValueError("milling voxel replay requires a finite CAD envelope or configured blank")
    span = [b - a for a, b in zip(lo, hi)]
    pitch = settings.get("pitch_mm", max(span) / divisions)
    shape = [math.ceil(v / pitch) for v in span]
    count = math.prod(shape)
    if count > CELL_LIMIT:
        raise ValueError("milling voxel replay exceeds grid budget; increase the pitch")
    if any(v / n < 1e-9 for v, n in zip(span, shape)):
        raise ValueError("invalid voxel stock bounds or grid size")
    snapshot = dict(kind="milling_voxel_stock", version=1, model_axes=reference["model_axes"],
                    model_origin_mm=reference["model_origin_mm"], bounds_mm=[lo, hi], shape=shape, occupied=[0, count])
    if cad:
        snapshot["cad_sha256"] = cad["sha256"]
        if "exchange_placement" in cad:
            snapshot["exchange_placement"] = cad["exchange_placement"]
    return snapshot


def inspection_replay(part, operations, trace):
    # Only refine the NC preview. Rest planning has its own sampling contract.
    if "milling_stock" not in part and "pitch_mm" not in part.get("inspection_stock", {}):
        for divisions in (128, 80, 48):
            try:
                return replay(part, operations, trace, divisions=divisions)
            except ValueError as error:
                if not str(error).endswith("budget; increase the pitch"):
                    raise
    return replay(part, operations, trace)


def replay(part, operations, trace, *, conservative=False, divisions=32):
    setups = {s["id"]: s for s in part["setups"]}
    start = initial_snapshot(part, setups[operations[0]["setup"]], divisions)
    tools = {t["id"]: t for t in part["tools"]}
    frames = {op["id"]: (setups[op["setup"]]["origin_mm"], frame(setups[op["setup"]], start)) for op in operations}
    lo, hi = start["bounds_mm"]
    size = list(map(int, start["shape"]))
    nx, ny, nz = size
    stride = nx * ny
    pitch = [(b - a) / n for a, b, n in zip(lo, hi, size)]
    cell_radius = math.hypot(*pitch) / 2 + 1e-8
    centers = [[a + (i + .5) * d for i in range(n)] for a, d, n in zip(lo, pitch, size)]
    occupied = bytearray(stride * nz)
    for a, b in zip(start["occupied"][::2], start["occupied"][1::2]):
        occupied[int(a):int(b)] = b"\x01" * int(b - a)
    pivot = part["machine"]["pivot_mm"]
    mode = part["machine"]["model"]
    events = []
    visits = samples = 0
    for i in range(1, len(trace)):
        move = trace[i]
        if not move["nc_line"] or move["kind"] not in ("entry", "cut"):
            continue
        tool = tools[move["tool"]]
        role = tool["role"]
        if role not in ("flat", "ball", "bull", "t_slot", "v", "drill"):
            raise ValueError("unsupported milling cutter in voxel replay")
        r, flute = tool["diameter_mm"] / 2, tool["flute_mm"]
        if role == "t_slot":
            flute = tool["head_thickness_mm"]
        corner = tool.get("corner_radius_mm", 0)
        if role == "v":
            tip_r = tool["tip_radius_mm"]
            half = math.radians(tool["v_angle_deg"]/2)
            tangent = tip_r*math.cos(half)
            shift = tip_r*(1/math.sin(half)-1)
            cot = 1/math.tan(half)
        slope = 1 / math.tan(math.radians(tool.get("point_angle_deg", 118) / 2)) if role == "drill" else 0
        origin, transform = frames[move["op"]]
        a, b = trace[i - 1]["q"], move["q"]
        delta = [v - u for u, v in zip(a, b)]
        arm = max(math.dist(a[:3], pivot), math.dist(b[:3], pivot)) + flute + r
        turn = math.radians(abs(delta[3]) + abs(delta[4]))
        count = max(1, math.ceil((math.hypot(*delta[:3]) + turn * arm) / (min(pitch) * .5)))
        samples += count + 1
        if samples > 150000:
            raise ValueError("milling voxel replay exceeds sweep sampling budget; increase the pitch")
        gone = []
        for j in range(count + 1):
            q = [u + d * j / count for u, d in zip(a, delta)]
            if mode == "xyz":
                q[3] = 0
            if mode != "xyzac":
                q[4] = 0
            p, axis = forward(q, pivot)
            tip = convert(transform, [v - o for v, o in zip(p, origin)])
            axis = convert(transform, axis, vector=True)
            end = [v + d * flute for v, d in zip(tip, axis)]
            # Project the cutter disk onto each axis to skip layers beyond the flute.
            margin = [r * math.sqrt(max(0, 1 - a*a)) + 1e-8 for a in axis]
            bounds = [(max(0, math.floor((min(v, w) - m - l) / d)), min(n, math.ceil((max(v, w) + m - l) / d)))
                      for v, w, m, l, d, n in zip(tip, end, margin, lo, pitch, size)]
            visits += math.prod(max(0, end - begin) for begin, end in bounds)
            if visits > 30_000_000:
                raise ValueError("milling voxel replay exceeds intersection budget; increase the pitch")
            for z in range(*bounds[2]):
                dz = centers[2][z] - tip[2]
                for y in range(*bounds[1]):
                    dy = centers[1][y] - tip[1]
                    first = z * stride + y * nx
                    for x in range(*bounds[0]):
                        index = first + x
                        if not occupied[index]:
                            continue
                        dx = centers[0][x] - tip[0]
                        h = dx * axis[0] + dy * axis[1] + dz * axis[2]
                        if h < -1e-9 or h > flute + 1e-9:
                            continue
                        radial = max(0, dx*dx + dy*dy + dz*dz - h*h)
                        cap = max(0, r - h) if role == "ball" else 0
                        if role == "v":
                            pad = cell_radius if conservative else 0
                            rho = math.sqrt(radial)+pad
                            height = (tip_r-math.sqrt(max(0,tip_r**2-rho**2))
                                      if rho <= tangent else rho*cot-shift)
                            cut = rho <= r and h+pad <= flute and h-pad >= height
                        elif role == "bull":
                            pad = cell_radius if conservative else 0
                            q = max(0, math.sqrt(radial) + pad - (r - corner))
                            cut = (h >= pad and h+pad <= flute and
                                   q*q + max(0, corner - (h-pad))**2 <= corner**2 + 1e-9)
                        elif conservative:
                            # Keep a cell unless its circumscribed sphere fits
                            # in one of the cutter's solid components.
                            inner = r-cell_radius
                            if inner <= 0 or h+cell_radius > flute:
                                continue
                            in_cylinder = radial <= inner*inner
                            if role == "ball":
                                cut = (radial + (h-r)**2 <= inner*inner or
                                       (in_cylinder and h-cell_radius >= r))
                            else:
                                cut = in_cylinder and h-cell_radius >= slope*(math.sqrt(radial)+cell_radius)
                        else:
                            cut = radial + cap*cap <= r*r + 1e-9 and h + 1e-9 >= slope * math.sqrt(radial)
                        if cut:
                            occupied[index] = 0
                            gone.append(index)
        if gone:
            events.append([i, runs(sorted(gone))])
    remaining = start | {"occupied": runs(i for i, value in enumerate(occupied) if value)}
    return {"initial": start, "events": events, "remaining": remaining}


def material_boxes(snapshot, setup):
    nx, ny, nz = map(int, snapshot["shape"])
    lo, hi = snapshot["bounds_mm"]
    dx, dy, dz = [(b - a) / n for a, b, n in zip(lo, hi, (nx, ny, nz))]
    transform = frame(snapshot, setup)
    packed = snapshot["occupied"]
    for start, stop in zip(packed[::2], packed[1::2]):
        i, stop = int(start), int(stop)
        while i < stop:
            row, x = divmod(i, nx)
            z, y = divmod(row, ny)
            run = min(stop - i, nx - x)
            half = [dx * run / 2, dy / 2, dz / 2]
            center = convert(transform, [lo[0] + x * dx + half[0],
                                         lo[1] + y * dy + half[1],
                                         lo[2] + z * dz + half[2]])
            span = [sum(abs(v) * r for v, r in zip(axis, half)) for axis in transform[0]]
            yield ([p - r for p, r in zip(center, span)], [p + r for p, r in zip(center, span)])
            i += run


def clip_rest(snapshot, setup, tool, plan, park_z):
    boxes = list(material_boxes(snapshot, setup))
    moves = plan["moves"]
    radius, flute = tool["diameter_mm"] / 2, tool["flute_mm"]
    top = max((high[2] for _, high in boxes), default=-math.inf)
    if top > 1e-8:
        raise ValueError("voxel rest machining requires the remaining stock below setup Z zero")
    safe = max((m["xyz"][2] for m in moves), default=0.)
    if moves and safe < top + 1e-7:
        raise ValueError("voxel rest safe plane must clear the remaining stock")
    if moves and park_z < top + 1e-7:
        raise ValueError("voxel rest park height must clear the remaining stock")
    output = []
    candidate_passes = 0
    last_band = None
    visits = 0
    for before, after in zip(moves, moves[1:]):
        if after["kind"] != "cut":
            continue
        candidate_passes += 1
        x0, y, z = before["xyz"]
        x1, hy, hz = after["xyz"]
        if abs(hy-y) > 1e-8 or abs(hz-z) > 1e-8:
            raise ValueError("voxel rest machining requires horizontal X passes")
        if last_band != (y, z):
            visits += len(boxes)
            if visits > 12000000:
                raise ValueError("voxel rest intersection budget exceeded; increase the rest spacing")
            intervals = []
            for low, high in boxes:
                dy = max(0., low[1] - y, y - high[1])
                if dy >= radius or high[2] <= z + 1e-8 or low[2] >= z + flute - 1e-8:
                    continue
                reach = math.sqrt(max(0., radius * radius - dy * dy))
                intervals.append((low[0] - reach, high[0] + reach))
            bands = merge(intervals, -math.inf, math.inf)
            last_band = (y, z)
        lo, hi = min(x0, x1), max(x0, x1)
        for a, b in (bands if x0 <= x1 else reversed(bands)):
            a, b = max(a, lo), min(b, hi)
            if b - a <= 1e-8:
                continue
            if z + flute < top - 1e-8:
                raise ValueError("voxel rest cut is deeper than the tool flute below remaining stock top")
            if len(output) >= 40000:
                raise ValueError("voxel rest exceeds cutter location budget; increase the rest spacing")
            start, end = (a, b) if x0 <= x1 else (b, a)
            path = len(output) // 4
            output.extend(dict(kind=kind, xyz=xyz, path=path) for kind, xyz in (
                ("rapid", [start, y, safe]), ("entry", [start, y, z]),
                ("cut", [end, y, z]), ("retract", [end, y, safe]),
            ))
    return plan | {"moves": output, "verification": "sampled_voxel_rest",
                   "voxel_rest": {"candidate_passes": candidate_passes, "retained_passes": len(output) // 4}}
