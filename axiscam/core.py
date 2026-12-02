"""Three-axis flat-end milling in work coordinates, in millimetres."""

import math
from importlib.resources import files
import json

from jsonschema import Draft202012Validator

SCHEMA = json.loads(files("axiscam").joinpath("project.schema.json").read_text(encoding="utf-8"))
VALIDATOR = Draft202012Validator(SCHEMA)
MAX_CELLS = 250_000
MAX_VISITS = 5_000_000


def prepare(job):
    json.dumps(job, allow_nan=False)
    errors = next(VALIDATOR.iter_errors(job), None)
    if errors:
        raise ValueError(f"{errors.json_path}: {errors.message}")
    setup = job["setup"]
    tools = setup["tools"]
    for key in ("id", "slot"):
        if len({t[key] for t in tools}) != len(tools):
            raise ValueError(f"duplicate tool {key}")
    tool = next((t for t in tools if t["id"] == job["tool_id"]), None)
    if not tool or tool["type"] != "endmill" or tool["remaining_min"] <= 0:
        raise ValueError("select an available flat end mill")
    opt = setup["options"]
    entry = opt.get("entry", "ramp")
    if entry == "plunge" and "ramp_angle" in opt:
        raise ValueError("ramp_angle requires ramp entry")
    w, h, thick = job["stock_mm"]
    radius = tool["diameter_mm"] / 2
    clearance = opt.get("clearance", 5)
    path = []
    sweeps = []
    for index, cut in enumerate(job["paths"]):
        points = cut["points"]
        depth = cut["depth_mm"] - opt.get("floor_stock", 0)
        if not 0 < depth <= min(thick, tool["overhang_mm"]):
            raise ValueError(f"path {index}: invalid depth or tool reach")
        if any(
            not (radius <= x <= w - radius and radius <= y <= h - radius)
            for x, y in points
        ):
            raise ValueError(f"path {index}: cutter crosses stock boundary")
        start, second = points[:2]
        first_length = math.dist(start, second)
        for a, b in zip(points, points[1:]):
            if math.dist(a, b) < 0.0001:
                raise ValueError(f"path {index}: coincident points")
            sweeps.append((a, b, depth))

        def move(kind, p, z):
            path.append({"kind": kind, "xyz": [*p, z], "path": index})

        move("rapid", start, clearance)
        move("entry", start, 0)
        if entry == "ramp":
            run = depth / math.tan(math.radians(opt.get("ramp_angle", 3)))
            if run > first_length + 1e-9:
                raise ValueError(f"path {index}: first segment too short for ramp")
            ramp_end = [a + (b - a) * run / first_length for a, b in zip(start, second)]
            move("entry", ramp_end, -depth)
        move("cut" if entry == "ramp" else "entry", start, -depth)
        for p in points[1:]:
            move("cut", p, -depth)
        move("retract", points[-1], clearance)
    return tool, path, sweeps


def effective_rates(job):
    from .cutting_data import centerline_rates
    from .parts import Context
    return centerline_rates(Context(),job)


def simulate(job):
    tool, path, sweeps = prepare(job)
    w, h, _ = job["stock_mm"]
    step = job["setup"]["options"].get("voxel", 0.25)
    nx, ny = math.ceil(w / step), math.ceil(h / step)
    if nx * ny > MAX_CELLS:
        raise ValueError("grid exceeds 250000 cells")
    dx, dy = w / nx, h / ny
    radius = tool["diameter_mm"] / 2
    depths = [0.0] * (nx * ny)
    visits = 0
    for (x, y), (u, v), depth in sweeps:
        i0 = max(0, math.floor((min(x, u) - radius) / dx))
        i1 = min(nx, math.ceil((max(x, u) + radius) / dx))
        j0 = max(0, math.floor((min(y, v) - radius) / dy))
        j1 = min(ny, math.ceil((max(y, v) + radius) / dy))
        visits += (i1 - i0) * (j1 - j0)
        if visits > MAX_VISITS:
            raise ValueError("sweep workload exceeds limit")
        vx, vy = u - x, v - y
        length2 = vx * vx + vy * vy
        for j in range(j0, j1):
            py = (j + 0.5) * dy - y
            for i in range(i0, i1):
                px = (i + 0.5) * dx - x
                t = min(1, max(0, (px * vx + py * vy) / length2))
                if (px - t * vx) ** 2 + (py - t * vy) ** 2 <= radius**2 + 1e-12:
                    cell = j * nx + i
                    depths[cell] = max(depths[cell], depth)
    return {
        "moves": path,
        "stock_mm": job["stock_mm"],
        "tool_diameter_mm": 2 * radius,
        "grid": {"nx": nx, "ny": ny, "depth_mm": depths},
        "removed_mm3": math.fsum(depths) * dx * dy,
        "verification": "flat_end_stock_only",
        "effective_rates":effective_rates(job),
    }


def plan(job):
    return {"moves": prepare(job)[1]}
