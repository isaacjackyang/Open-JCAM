"""Inverse and forward kinematics for virtual A (outer X), C (inner Z) tables."""

import json
import math
from importlib.resources import files
from jsonschema import Draft202012Validator

SCHEMA = json.loads(files("axiscam").joinpath("table.schema.json").read_text())
MODES = {
    "xyz": ["mill"],
    "xyz_a": ["mill", "index4"],
    "xyz_ac": ["mill", "index4", "index5"],
    "sim_a": ["mill", "index4", "sim4"],
    "sim_ac": ["mill", "index4", "index5", "sim4", "sim5"],
}


def equivalents(angle, bounds):
    lo, hi = bounds
    return (
        angle + 360 * k
        for k in range(
            math.ceil((lo - angle - 1e-8) / 360),
            math.floor((hi - angle + 1e-8) / 360) + 1,
        )
    )


def forward_vector(a, c):
    sa, ca = math.sin(a), math.cos(a)
    return [sa * math.sin(c), sa * math.cos(c), ca]


def solve(motion, min_counts=None):
    json.dumps(motion, allow_nan=False)
    error = next(Draft202012Validator(SCHEMA).iter_errors(motion), None)
    if error:
        raise ValueError(f"{error.json_path}: {error.message}")
    mode = motion["operation"]
    if mode not in MODES[motion["machine"]]:
        raise ValueError("machine cannot perform requested motion")
    limits = motion["limits"]
    if any(lo > hi for lo, hi in limits.values()):
        raise ValueError("reversed axis limits")
    for name in "AC":
        if limits[name][1] - limits[name][0] > 1440:
            raise ValueError("rotary span exceeds virtual model")
    pivot = motion["pivot_mm"]
    center_offset = motion.get("ball_center_offset_mm", 0)
    result = []
    prev = (0.0, 0.0)
    for i, pose in enumerate(motion["poses"]):
        axis = pose["axis"]
        if abs(math.hypot(*axis) - 1) > 1e-8:
            raise ValueError(f"pose {i}: expected unit tool axis")
        start = motion["poses"][max(i - 1, 0)]
        d0 = start["axis"]
        angle = math.acos(max(-1, min(1, sum(a * b for a, b in zip(axis, d0)))))
        if angle > math.pi - 1e-7:
            raise ValueError("antipodal tool axes require intermediate pose")
        if (
            i
            and mode in ("index4", "index5")
            and pose["kind"] == "cut"
            and angle > 1e-7
        ):
            raise ValueError(
                f"pose {i}: rotary axes must stay fixed during indexed cut"
            )
        # Stabilize refinement at integral step counts across both post engines.
        epsilon = 1e-10 if min_counts is not None else 0.0
        count = max(
            min_counts[i] if min_counts is not None else 1,
            math.ceil(math.dist(start["tip_mm"], pose["tip_mm"]) / 2 - epsilon),
            math.ceil(math.degrees(angle) / 2 - epsilon),
        )
        if len(result) + count > 20000:
            raise ValueError("axis sample limit exceeded")
        for j in range(1, count + 1):
            t = j / count
            tip = [u + (v - u) * t for u, v in zip(start["tip_mm"], pose["tip_mm"])]
            if angle < 1e-7:
                blended = [u + t * (v - u) for u, v in zip(d0, axis)]
                length = math.hypot(*blended)
                direction = [v / length for v in blended]
            else:
                left, right = (
                    math.sin((1 - t) * angle) / math.sin(angle),
                    math.sin(t * angle) / math.sin(angle),
                )
                direction = [left * u + right * v for u, v in zip(d0, axis)]
            if center_offset:
                tip = [v + center_offset * (u + (w-u)*t - d)
                       for v, u, w, d in zip(tip, d0, axis, direction)]
            x, y, z = direction
            if mode == "mill":
                pairs = [(0.0, 0.0)]
            elif mode in ("index4", "sim4"):
                pairs = [
                    (a, 0.0)
                    for a in equivalents(math.degrees(math.atan2(y, z)), limits["A"])
                ]
            else:
                a = math.degrees(math.atan2(math.hypot(x, y), z))
                c = (
                    prev[1]
                    if math.hypot(x, y) < 1e-10
                    else math.degrees(math.atan2(x, y))
                )
                pairs = [
                    (u, v)
                    for tilt, spin in ((a, c), (-a, c + 180))
                    for u in equivalents(tilt, limits["A"])
                    for v in equivalents(spin, limits["C"])
                ]
            candidates = []
            for ad, cd in pairs:
                ar, cr = math.radians(ad), math.radians(cd)
                if math.dist(direction, forward_vector(ar, cr)) > 1e-7:
                    continue
                px, py, pz = [v - o for v, o in zip(tip, pivot)]
                rx = px * math.cos(cr) - py * math.sin(cr)
                ry = px * math.sin(cr) + py * math.cos(cr)
                values = [
                    pivot[0] + rx,
                    pivot[1] + ry * math.cos(ar) - pz * math.sin(ar),
                    pivot[2] + ry * math.sin(ar) + pz * math.cos(ar),
                    ad,
                    cd,
                ]
                if all(
                    limits[k][0] - 1e-8 <= v <= limits[k][1] + 1e-8
                    for k, v in zip("XYZAC", values)
                ):
                    cost = ((ad - prev[0]) ** 2 + (cd - prev[1]) ** 2, -ad, -cd)
                    candidates.append((cost, values))
            if not candidates:
                raise ValueError(f"pose {i}: no feasible axis solution")
            _, values = min(candidates)
            prev = values[-2:]
            result.append(
                {"pose": i, "t": t, "tip_mm": tip, "axis": direction, "xyzac": values}
            )
    return {
        "samples": result,
        "units": ["mm", "mm", "mm", "deg", "deg"],
        "verification": "sampled_virtual_kinematics",
    }
