"""Linear XYZ post and modal readback for the supported three-axis milling dialects."""

import json
from importlib.resources import files
import math
import re

from .core import prepare, effective_rates
from . import surface, ac_nc, methods, feature_nc

POSTS = json.loads(files("axiscam").joinpath("posts.json").read_text(encoding="utf-8"))


def output_path(job):
    if isinstance(job,dict) and "method" in job:
        result=methods.plan(job)
        if result["coordinates"]!="XYZ":
            raise ValueError("this operation requires a dedicated machine post")
        moves=result["moves"]
        if not moves:raise ValueError("operation contains no cutting moves")
        return moves,job["post"],{},max(m["xyz"][2] for m in moves),job["parameters"]["safe"]
    if isinstance(job,dict) and job.get("strategy") == "ball_parallel":
        result = surface.plan(job)
        if result["fixture_hits"]:
            hit = result["fixture_hits"][0]
            raise ValueError(
                f"fixture collision: {hit['fixture']} at move {hit['move_index']}"
            )
        return (
            result["moves"],
            job["post"],
            {},
            result["clearance_z_mm"],
            job["clearance_mm"],
        )
    _, moves, _ = prepare(job)
    setup = job["setup"]
    opt = setup["options"]
    clearance = opt.get("clearance", 5)
    feature = min(
        clearance, *(p["depth_mm"] - opt.get("floor_stock", 0) for p in job["paths"])
    )
    return moves, setup["post"], opt, clearance, feature


def post(job):
    if methods.dedicated_post(job):return feature_nc.post(job)
    if isinstance(job,dict) and ("surface" in job or methods.is_pose(job)):
        return ac_nc.post(job)
    moves, dialect, opt, safe, feature = output_path(job)
    if "setup" in job:
        job = job | effective_rates(job)
    if dialect not in POSTS:
        raise ValueError("NC dialect not implemented for this operation")
    inches = opt.get("nc_units") == "inch"
    scale = 25.4 if inches else 1
    clearance = safe / scale
    profile = POSTS[dialect]
    unit = profile["inch" if inches else "metric"]
    precision = 4 if inches else 3
    quantum = scale * 10**-precision
    if (
        min(
            job["feed_mm_min"],
            job["entry_feed_mm_min"],
            feature,
        )
        <= quantum / 2
    ):
        raise ValueError("parameter below NC output resolution")
    lines = [
        f"G90 G17 G94 G54 G{unit}",
        profile["reset"],
        f"G0 Z{clearance:.{precision}f}",
        f"M3 S{job['spindle_rpm']:.0f}",
    ]
    for move in moves:
        rapid = move["kind"] in ("rapid", "retract")
        line = "G0" if rapid else "G1"
        for axis, value in zip("XYZ", move["xyz"]):
            line += f" {axis}{value / scale:.{precision}f}"
        if not rapid:
            feed = (
                job["entry_feed_mm_min"]
                if move["kind"] == "entry"
                else job["feed_mm_min"]
            )
            line += f" F{feed / scale:.{precision}f}"
        lines.append(line)
    lines.extend(["M5", "M30"])
    if opt.get("sequence") == "numbered":
        lines = [f"N{10 * i} {line}" for i, line in enumerate(lines, 1)]
    lines = profile["header"] + lines + profile["footer"]
    return {
        "extension": profile["extension"],
        "nc": "\n".join(lines) + "\n",
        "post": dialect,
        "verification": "draft",
    }


WORD = re.compile(r"([A-Z])([+-]?(?:\d+(?:\.\d*)?|\.\d+))")
MODES = {
    90: "absolute",
    17: "plane",
    94: "feed_mode",
    54: "wcs",
    40: "radius_comp",
    49: "length_comp",
}


def verify(job, nc):
    if methods.dedicated_post(job):return feature_nc.verify_words(feature_nc.expected(job),nc)
    """Independently decode the emitted linear subset, including setup and spindle state."""
    if isinstance(job,dict) and ("surface" in job or methods.is_pose(job)):
        return ac_nc.verify(job,nc)
    moves, dialect, opt, safe, _ = output_path(job)
    if "setup" in job:
        job = job | effective_rates(job)
    if dialect not in POSTS:
        raise ValueError("unsupported NC dialect")
    profile = POSTS[dialect]
    inches = opt.get("nc_units") == "inch"
    expected_unit = profile["inch" if inches else "metric"]
    tolerance = (0.5e-4 * 25.4 if inches else 0.5e-3) + 1e-10
    required = set(MODES.values()) | {"units"}
    if dialect in ("fanuc", "mitsubishi"):
        required.add("cycle_cancel")
    state = {}
    point = [None, None, None]
    index = -1
    feed = speed = 0
    running = ended = False
    motion = None
    blocks = [line.strip().upper() for line in nc.splitlines() if line.strip()]
    prefix, suffix = profile["header"], profile["footer"]
    if blocks[: len(prefix)] != prefix or suffix and blocks[-len(suffix) :] != suffix:
        raise ValueError("incorrect program envelope for dialect")
    for lineno, raw in enumerate(
        blocks[len(prefix) : len(blocks) - len(suffix)], len(prefix) + 1
    ):
        text = raw.strip().upper()
        if not text:
            continue

        def fail(reason):
            raise ValueError(f"line {lineno}: {reason}")

        if ended:
            fail("command after program end")
        words = list(WORD.finditer(text))
        if not words or "".join(m.group() for m in words) != "".join(text.split()):
            fail("unrecognized NC syntax")
        values = {}
        groups = set()
        for word in words:
            key, number = word.groups()
            v = float(number)
            if not math.isfinite(v):
                fail("nonfinite number")
            if key == "G":
                if v in (0, 1):
                    group = "motion"
                    motion = v
                elif v in (20, 21, 700, 710):
                    group = "units"
                    if v != expected_unit:
                        fail("unexpected unit")
                    state[group] = 25.4 if v in (20, 700) else 1.0
                elif v == 80 and dialect in ("fanuc", "mitsubishi"):
                    group = "cycle_cancel"
                    state[group] = v
                elif v in MODES and not (v == 49 and dialect == "siemens"):
                    group = MODES[v]
                    state[group] = v
                else:
                    fail("unsupported G code")
                if group in groups:
                    fail("conflicting modal group")
                groups.add(group)
            elif key == "D" and v == 0 and dialect == "siemens":
                state["length_comp"] = 0
            elif key in "XYZFSMN" and key not in values:
                values[key] = v
            else:
                fail("unsupported or repeated word")
        if "M" in values and (any(k in values for k in "XYZ") or groups):
            fail("combined motion and auxiliary block")
        if "S" in values:
            speed = values["S"]
        if "F" in values:
            if "units" not in state or values["F"] <= 0:
                fail("feed before units")
            feed = values["F"] * state["units"]
        if "M" in values:
            code = values["M"]
            if code == 3:
                running = True
            elif code == 5:
                running = False
            elif code == 30 and not running:
                ended = True
            else:
                fail("unsupported auxiliary state")
        if not any(k in values for k in "XYZ"):
            continue
        if not required.issubset(state) or motion is None:
            fail("initial modal state incomplete")
        scale = state["units"]
        for i, axis in enumerate("XYZ"):
            if axis in values:
                point[i] = values[axis] * scale
        if index == -1:
            if (
                motion != 0
                or point[:2] != [None, None]
                or abs(point[2] - safe) > tolerance
            ):
                fail("expected initial clearance move")
        else:
            if index >= len(moves):
                fail("extra motion")
            move = moves[index]
            rapid = move["kind"] in ("rapid", "retract")
            if motion != (0 if rapid else 1) or any(
                a is None or abs(a - b) > tolerance for a, b in zip(point, move["xyz"])
            ):
                fail("motion differs from toolpath")
            if not rapid:
                target = (
                    job["entry_feed_mm_min"]
                    if move["kind"] == "entry"
                    else job["feed_mm_min"]
                )
                if (
                    not running
                    or speed != job["spindle_rpm"]
                    or abs(feed - target) > tolerance
                ):
                    fail("feed or spindle differs from project")
        index += 1
    if not ended or index != len(moves):
        raise ValueError("incomplete NC program")
    return {
        "verification": "linear_nc_readback",
        "moves_checked": index,
        "tolerance_mm": tolerance,
    }
