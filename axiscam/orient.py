"""Project upper mesh normals onto an A/C ball-end finishing motion."""

import json
import math
from importlib.resources import files
from jsonschema import Draft202012Validator
from . import surface, table

SCHEMA = json.loads(files("axiscam").joinpath("orientation.schema.json").read_text())
SCHEMA["properties"]["surface"] = surface.SCHEMA
for key in ("pivot_mm", "limits", "stock"):
    SCHEMA["properties"][key] = table.SCHEMA["properties"][key]

CENTER_TOL = 0.0005


def unit(v):
    length = math.hypot(*v)
    return [x / length for x in v]


def arc_angle(a, b):
    return 2 * math.atan2(math.dist(a, b), math.hypot(*(u + v for u, v in zip(a, b))))


def cross(a, b):
    return [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]


def facets(triangles):
    for a, b, c in triangles:
        u, v = ([p[k] - a[k] for k in range(3)] for p in (b, c))
        normal = cross(u, v)
        if normal[2]:
            sign = math.copysign(1, normal[2])
            yield a, u, v, normal[2], unit([sign * n for n in normal])


def direction(x, y, faces, along, lead, side, limit):
    top = -math.inf
    normal = None
    for a, u, v, det, n in faces:
        dx, dy = x - a[0], y - a[1]
        s, t = (dx * v[1] - dy * v[0]) / det, (u[0] * dy - u[1] * dx) / det
        z = a[2] + s * u[2] + t * v[2]
        if min(s, t, 1 - s - t) >= -1e-10 and z > top + 1e-9:
            top, normal = z, n
    if normal is None:
        raise ValueError("no upper mesh face at raster position")
    # Project the positive scan axis into the tangent plane. Keep the same
    # sign across alternating raster strokes, including their retracts.
    sideward = unit(cross(normal, along))
    tangent = cross(sideward, normal)
    axis = unit([n + lead * t + side * b for n, t, b in zip(normal, tangent, sideward)])
    xy = math.hypot(*axis[:2])
    if math.atan2(xy, axis[2]) > limit:
        if xy == 0:
            raise ValueError("tilt direction is undefined")
        return [
            axis[0] / xy * math.sin(limit),
            axis[1] / xy * math.sin(limit),
            math.cos(limit),
        ]
    return axis


def check_fixture_enclosures(job, poses, radius, margin):
    if not job.get("fixtures"):
        return
    tool = job["tool_assembly"]
    stick = tool["stickout_mm"]
    parts = [
        ("ball", radius, radius, radius),
        ("shank", radius, stick, radius),
        (
            "holder",
            stick,
            stick + tool["holder_length_mm"],
            tool["holder_diameter_mm"] / 2,
        ),
    ]
    for i, b in enumerate(poses):
        a = poses[max(0, i - 1)]
        angle = arc_angle(a["axis"], b["axis"])
        for name, low, high, r in parts:
            # Enclose every intermediate axial line segment using the endpoint
            # chords and a bound on the slerp arc's deviation from its chord.
            pad = r + high * angle**2 / 8 + 1e-9 + margin
            bounds = []
            for k in range(3):
                values = [
                    p["tip_mm"][k] + h * p["axis"][k]
                    for p in (a, b)
                    for h in (low, high)
                ]
                bounds.append((min(values) - pad, max(values) + pad))
            for f in job["fixtures"]:
                if all(
                    l <= hi and h >= lo
                    for (l, h), lo, hi in zip(bounds, f["min_mm"], f["max_mm"])
                ):
                    raise ValueError(
                        f"pose {i}: possible {name} overlap with fixture {f['id']}"
                    )


def plan(project, fixture_margin=0.0):
    json.dumps(project, allow_nan=False)
    err = next(Draft202012Validator(SCHEMA).iter_errors(project), None)
    if err:
        raise ValueError(f"{err.json_path}: {err.message}")
    job = project["surface"]
    moves = surface.plan(job)["moves"]
    radius = job["ball_diameter_mm"] / 2
    if (
        "stock" in project
        and project["stock"]["ball_diameter_mm"] != job["ball_diameter_mm"]
    ):
        raise ValueError("stock simulation and surface cutter diameters must match")
    faces = list(facets(job["triangles_mm"]))
    if len(moves) > 1024 or len(moves) * len(faces) > 2_000_000:
        raise ValueError("surface orientation workload exceeds limit")
    along = [0, 1, 0] if job.get("scan_axis") == "Y" else [1, 0, 0]
    lead, side = (
        math.tan(math.radians(project.get(k, 0))) for k in ("lead_deg", "side_deg")
    )
    limit = math.radians(project.get("max_tilt_deg", 60))
    poses = []
    source_kinds = []
    previous = None
    max_error = 0.0
    axes = [
        direction(m["xyz"][0], m["xyz"][1], faces, along, lead, side, limit)
        for m in moves
    ]
    if "axis_search" in project:
        from . import parts, flow_recipes

        if "tool_assembly" not in job:
            raise ValueError("axis search requires a tool assembly")
        centers = [[m["xyz"][0], m["xyz"][1], m["xyz"][2] + radius] for m in moves]
        axes = flow_recipes.search_tool_axes(
            parts.Context(), project, centers, axes, fixture_margin
        )
    for move, axis in zip(moves, axes):
        x, y, z = move["xyz"]
        center = [x, y, z + radius]
        start, d0 = previous or (center, axis)
        angle = arc_angle(axis, d0)
        count = max(1, math.ceil(angle * math.sqrt(radius / (8 * CENTER_TOL))))
        if len(poses) + count > 1024:
            raise ValueError("surface orientation exceeds 1024 poses")
        max_error = max(max_error, radius * (angle / count) ** 2 / 8)
        cutting = move["kind"] in ("cut", "entry") or (
            move["kind"] == "retract" and project.get("retract_mode") == "feed"
        )
        for j in range(1, count + 1):
            t = j / count
            if j == count:
                d = axis
            else:
                d = unit(
                    [
                        math.sin((1 - t) * angle) * u + math.sin(t * angle) * v
                        for u, v in zip(d0, axis)
                    ]
                )
            source_kinds.append(move["kind"])
            poses.append(
                {
                    "kind": "cut" if cutting else "position",
                    "tip_mm": [
                        u + (v - u) * t - radius * n
                        for u, v, n in zip(start, center, d)
                    ],
                    "axis": d,
                }
            )
        previous = center, axis
    check_fixture_enclosures(job, poses, radius, fixture_margin)
    motion = {k: project[k] for k in ("pivot_mm", "limits", "stock") if k in project}
    motion.update(machine="sim_ac", operation="sim5", poses=poses)
    samples = table.solve(motion)["samples"]
    jump = max(
        (
            abs(b["xyzac"][k] - a["xyzac"][k])
            for a, b in zip(samples, samples[1:])
            for k in (3, 4)
        ),
        default=0,
    )
    if jump > project.get("max_rotary_step_deg", 45) + 1e-8:
        raise ValueError("sampled rotary step exceeds limit")
    return dict(
        motion=motion,
        samples=samples,
        source_moves=len(moves),
        source_kinds=source_kinds,
        center_error_bound_mm=max_error,
        max_rotary_step_deg=jump,
        verification="virtual_mesh_ball_ac",
    )
