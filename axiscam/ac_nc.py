"""LinuxCNC G93 post for the virtual outer-A, inner-C table with identity joints."""

import math
import re
from collections import Counter
from . import orient, table, volume, methods

AXES = "XYZAC"
HEADER = [
    "(OPEN-JCAM VIRTUAL AC - START AT FIRST G0 POSE)",
    "G21 G90 G17 G40 G49 G80 G54 G94 G97 G61.1",
]
END = ["G94", "M5", "M2"]
WORD = re.compile(r"([A-Z])([+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+))", re.ASCII)
MAX_ERROR = 0.00045


def quantized(s):
    return [float(f"{v:.8f}") for v in s["xyzac"]]


def forward(q, pivot):
    x, y, z = [v - o for v, o in zip(q, pivot)]
    a, c = map(math.radians, q[3:])
    sa, ca, sc, cc = math.sin(a), math.cos(a), math.sin(c), math.cos(c)
    ry = y * ca + z * sa
    return (
        [
            pivot[0] + x * cc + ry * sc,
            pivot[1] - x * sc + ry * cc,
            pivot[2] - y * sa + z * ca,
        ],
        [sa * sc, sa * cc, ca],
    )


def endpoint(s, q, pivot):
    tip, axis = forward(q, pivot)
    return math.dist(tip, s["tip_mm"]), math.dist(axis, s["axis"])


def bound(a, b, qa, qb, pivot, extent):
    # The joint-linear FK second derivative bounds the deviation from its
    # endpoint chord. The intended direction also has slerp curvature theta².
    # For center-anchored ball motion the intended curvature acts at h - radius
    # rather than h from the tip. Both distances are bounded by the tool extent.
    turn = sum(math.radians(abs(v - u)) for u, v in zip(qa[3:], qb[3:]))
    arm = max(math.dist(q[:3], pivot) for q in (qa, qb))
    tip_curve = (turn**2 * arm + 2 * turn * math.dist(qa[:3], qb[:3])) / 8
    angle = orient.arc_angle(a["axis"], b["axis"])
    axis_curve = (turn**2 + angle**2) / 8
    ea, eb = endpoint(a, qa, pivot), endpoint(b, qb, pivot)
    return max(ea[0], eb[0]) + tip_curve + extent * (max(ea[1], eb[1]) + axis_curve)


def prepare(project, *, part_kinematics=False):
    if "method" in project:
        result=methods.plan(project)
        if "motion" not in result:raise ValueError("tool poses required for XYZAC")
        result["source_kinds"]=[m["kind"] for m in result["moves"]]
        job=project
    else:
        result = orient.plan(project, fixture_margin=MAX_ERROR)
        job = project["surface"]
    if not part_kinematics and job.get("parameters", {}).get("native_source", {}).get("access_links"):
        raise ValueError("native side exits require part stock verification")
    if not part_kinematics and job["post"] != "linuxcnc":
        raise ValueError("virtual XYZAC post requires LinuxCNC")
    motion = result["motion"]
    opt = {
        k: v["default"]
        for k, v in orient.SCHEMA["properties"]["ac_post"]["properties"].items()
    }
    opt.update(project.get("ac_post", {}))
    tool = job.get("tool_assembly")
    if "method" in job and job["method"] == "native_ball_uv":
        tool = job["parameters"]["native_source"].get("cavity_tool")
    extent = (
        tool["stickout_mm"] + tool["holder_length_mm"]
        if tool
        else max(job["parameters"].get("flute",0),job["parameters"]["dia"]/2) if "method" in job else job["ball_diameter_mm"] / 2
    )
    counts = [1] * len(motion["poses"])
    while True:
        samples = table.solve(motion, counts)["samples"]
        sizes = Counter(s["pose"] for s in samples)
        refine = set()
        for a, b in zip(samples, samples[1:]):
            qa, qb = quantized(a), quantized(b)
            if (
                max(abs(v - u) for u, v in zip(qa[3:], qb[3:]))
                > project.get("max_rotary_step_deg", 45) + 1e-8
            ):
                raise ValueError("rotary branch change exceeds posting limit")
            if (
                bound(a, b, qa, qb, project["pivot_mm"], extent)
                > opt["interpolation_mm"]
            ):
                refine.add(b["pose"])
        if not refine:
            break
        for i in refine:
            counts[i] = 2 * sizes[i]
    blocks = []
    for sample in samples:
        sample["kind"] = motion["poses"][sample["pose"]]["kind"]
        q = quantized(sample)
        if any(
            not lo <= v <= hi
            for k, v in zip(AXES, q)
            for lo, hi in (project["limits"][k],)
        ):
            raise ValueError("rounded coordinate outside axis limits")
        if not blocks:
            blocks.append((sample, q, 0))
            continue
        previous, start, _ = blocks[-1]
        if start == q:
            if (
                math.dist(previous["tip_mm"], sample["tip_mm"]) > 1e-12
                or math.dist(previous["axis"], sample["axis"]) > 1e-12
            ):
                raise ValueError("movement below NC resolution")
            continue
        kind = result["source_kinds"][sample["pose"]]
        if kind == "entry":
            feed = job["entry_feed_mm_min"]
        elif motion["poses"][sample["pose"]]["kind"] == "cut":
            feed = job["feed_mm_min"]
        else:
            feed = opt["link_mm_min"]
        minutes = max(
            math.dist(previous["tip_mm"], sample["tip_mm"]) / feed,
            max(abs(v - u) for u, v in zip(start[:3], q[:3])) / opt["linear_mm_min"],
            max(abs(v - u) for u, v in zip(start[3:], q[3:])) / opt["rotary_deg_min"],
            opt["min_block_s"] / 60,
        )
        blocks.append((sample, q, 1 / minutes))
    return blocks, extent, opt["interpolation_mm"]


def coord(q):
    return " ".join(f"{k}{v:.8f}" for k, v in zip(AXES, q))


def post(project):
    plan = prepare(project)
    blocks = plan[0]
    lines = [
        *HEADER,
        "G0 " + coord(blocks[0][1]),
        f"M3 S{project.get('surface',project)['spindle_rpm']:.0f}",
        "G93",
    ]
    lines.extend(f"G1 {coord(q)} F{f:.8f}" for _, q, f in blocks[1:])
    nc = "\n".join([*lines, *END]) + "\n"
    return dict(
        extension="ngc",
        nc=nc,
        post="linuxcnc",
        verification="virtual_ac_draft",
        readback=readback(project, nc, plan),
    )


def decode(line, mode, number):
    fields = {}
    compact = "".join(line.split())
    words = list(WORD.finditer(compact))
    if "".join(m.group() for m in words) != compact:
        raise ValueError(f"line {number}: invalid NC syntax")
    for match in words:
        key, value = match.groups()
        if key in fields or not math.isfinite(float(value)):
            raise ValueError(f"line {number}: invalid or duplicate word")
        fields[key] = float(value)
    if set(fields) != set("G" + AXES + ("F" if mode else "")) or fields["G"] != mode:
        raise ValueError(f"line {number}: expected explicit G{mode} XYZAC block")
    return [fields[k] for k in AXES], fields.get("F", 0)


def readback(project, nc, plan, stock_sim=False):
    blocks, extent, tolerance = plan
    numbered = [
        (i, s.strip().upper()) for i, s in enumerate(nc.splitlines(), 1) if s.strip()
    ]
    lines = [s for _, s in numbered]
    if (
        len(lines) != len(blocks) + 7
        or lines[1] != HEADER[1]
        or lines[0] not in (HEADER[0], "(AXISCAM VIRTUAL AC - START AT FIRST G0 POSE)")
        or lines[3:5] != [f"M3 S{project.get('surface',project)['spindle_rpm']:.0f}", "G93"]
        or lines[-3:] != END
    ):
        raise ValueError("invalid XYZAC program envelope, spindle or block count")
    pivot = project["pivot_mm"]
    seconds = max_bound = max_tip = max_axis = 0.0
    previous = None
    trace = []
    sources = []
    for i, (sample, _, expected) in enumerate(blocks):
        number, line = numbered[i + 4 if i else 2]
        q, f = decode(line, int(i != 0), number)
        if any(abs(v - u) > 5.01e-9 for v, u in zip(q, sample["xyzac"])):
            raise ValueError(f"line {number}: axis differs from toolpath")
        if any(
            not project["limits"][k][0] <= v <= project["limits"][k][1]
            for k, v in zip(AXES, q)
        ):
            raise ValueError(f"line {number}: axis outside travel")
        tip, axis = endpoint(sample, q, pivot)
        max_tip = max(max_tip, tip)
        max_axis = max(max_axis, math.degrees(2 * math.asin(min(1, axis / 2))))
        if previous is not None:
            if f <= 0 or abs(f - expected) > 5.01e-9:
                raise ValueError(f"line {number}: incorrect inverse time feed")
            max_bound = max(
                max_bound, bound(blocks[i - 1][0], sample, previous, q, pivot, extent)
            )
            if max_bound > tolerance:
                raise ValueError(
                    f"line {number}: joint interpolation tolerance exceeded"
                )
            seconds += 60 / f
        if stock_sim:
            sources.append(number)
            positions = (
                [q]
                if previous is None
                else [[(u + v) / 2 for u, v in zip(previous, q)], q]
            )
            for pos in positions:
                tip_mm, direction = forward(pos, pivot)
                trace.append(dict(pose=i, tip_mm=tip_mm, axis=direction))
        previous = q
    if stock_sim:
        if "stock" not in project:
            raise ValueError("solid stock required for NC simulation")
        report = volume.sweep(project["stock"], trace, [b[0] for b in blocks])
        report["position_contact_lines"] = [
            sources[i] for i in report.pop("position_contact_poses")
        ]
        report["verification"] = "sampled_linuxcnc_ball_stock"
        return report
    return dict(
        verification="linuxcnc_g93_virtual_readback",
        feed_blocks=len(blocks) - 1,
        programmed_seconds=seconds,
        max_endpoint_tip_mm=max_tip,
        max_endpoint_axis_deg=max_axis,
        max_interpolation_bound_mm=max_bound,
        initial_xyzac=blocks[0][1],
    )


def simulate(project, nc):
    return readback(project, nc, prepare(project), stock_sim=True)


def verify(project, nc):
    return readback(project, nc, prepare(project))
