"""Inverse and forward kinematics for virtual A (outer X), C (inner Z) tables."""

import json
import math
from importlib.resources import files
from jsonschema import Draft202012Validator
from .ac_kinematics import equivalents, forward_vector, interpolate_pose, inverse_joints

SCHEMA = json.loads(files("axiscam").joinpath("table.schema.json").read_text(encoding="utf-8"))
MODES = {
    "xyz": ["mill"],
    "xyz_a": ["mill", "index4"],
    "xyz_ac": ["mill", "index4", "index5"],
    "sim_a": ["mill", "index4", "sim4"],
    "sim_ac": ["mill", "index4", "index5", "sim4", "sim5"],
}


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
    travel = [limits[k] for k in "XYZAC"]
    result = []
    prev = motion.get("initial_ac_deg", (0.0, 0.0))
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
            tip, direction = interpolate_pose((start["tip_mm"], d0), (pose["tip_mm"], axis), angle, t, center_offset)
            def cost(q):
                ad, cd = q[-2:]
                return ((ad - prev[0]) ** 2 + (cd - prev[1]) ** 2, -ad, -cd)

            values = min(inverse_joints(tip, direction, prev[1], pivot, travel, mode), key=cost, default=None)
            if values is None:
                raise ValueError(f"pose {i}: no feasible axis solution")
            prev = values[-2:]
            result.append(
                {"pose": i, "t": t, "tip_mm": tip, "axis": direction, "xyzac": values}
            )
    return {
        "samples": result,
        "units": ["mm", "mm", "mm", "deg", "deg"],
        "verification": "sampled_virtual_kinematics",
    }
