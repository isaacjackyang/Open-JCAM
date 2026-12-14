"""Shared metric cutting-data calculations for workpiece grades and physical tools."""

from math import ceil, pi
from .recipes import require


def cutting_feed_limit(ctx, machine):
    return min(
        machine["linear_rate"],
        ctx.getv(machine, "max_cutting_feed_mm_min", machine["linear_rate"]),
    )


def cutting_values(ctx, part, op, tool):
    job = op["job"]
    p = job["parameters"]
    material = ctx.getv(part, "material_id", "")
    if material == "" or ctx.getv(op, "manual_cutting", False):
        return {"rates": {}, "parameters": {}, "automatic": False}
    level = ctx.getv(part, "speed_level", "normal")
    gear = ctx.speed_profile(level)
    profile = ctx.material_profile(material)
    substrate = ctx.getv(tool, "substrate", "carbide")
    flutes = ctx.getv(tool, "flutes", 2)
    dia = tool["diameter_mm"]
    role = tool["role"]
    method = job["method"]
    machine = part["machine"]
    speed_dia = dia
    vc = profile[substrate] * profile["speed_factor"]
    chip = min(dia, 20) * profile["chip_ratio"] * (0.8 if substrate == "hss" else 1)
    chip = min(chip, ctx.getv(profile, "max_chip_mm", chip))
    per_rev = chip * flutes
    synced = method == "tap" or method == "turn_thread"
    if role == "turn":
        stock_radius = ctx.getv(ctx.getv(machine, "turn_blank", {}), "radius_mm", 0)
        speed_dia = 2 * max(
            stock_radius, ctx.getv(p, "stock_r", 0), ctx.getv(p, "radius", 0)
        )
        require(
            speed_dia > 0, "turning cutting data requires a workpiece stock diameter"
        )
        per_rev = min(0.25, max(0.04, speed_dia * 0.004))
    if role == "drill" or method == "live_axial" or method == "live_radial":
        vc = vc * (0.35 if method == "ream" or synced else 0.65)
        per_rev = 3 * chip
    if (
        role == "form"
        or role == "t_slot"
        or role == "v"
        or method == "slot"
        or method == "live_face_slot"
        or method == "live_radial_slot"
    ):
        vc = vc * 0.75
        per_rev = per_rev * 0.7
    if synced:
        per_rev = p["pitch"] * ctx.getv(p, "starts", 1)
        if role == "turn":
            vc = vc * 0.5
    feed_limit = min(10000, cutting_feed_limit(ctx, machine))
    raw_rpm = 1000 * vc / (pi * speed_dia)
    rpm_limit = ctx.getv(machine, "max_spindle_rpm", 6000)
    # Scale the achievable baseline so low also slows a spindle-limited tool.
    baseline = min(raw_rpm, rpm_limit, feed_limit / per_rev)
    if not synced:
        per_rev = per_rev * gear["load_factor"]
        if (
            role != "drill"
            and role != "turn"
            and method != "live_axial"
            and method != "live_radial"
        ):
            per_rev = min(per_rev, flutes * ctx.getv(profile, "max_chip_mm", per_rev))
    rpm = -ceil(-min(baseline * gear["speed_factor"], rpm_limit, feed_limit / per_rev))
    axial = dia * profile["axial_ratio"] * gear["engagement_factor"]
    radial = dia * profile["radial_ratio"] * gear["engagement_factor"]
    require(rpm >= 1, "cutting data outside machine speed and feed limits")
    feed = max(0.01, rpm * per_rev)
    rates = {
        "spindle_rpm": rpm,
        "feed_mm_min": feed,
        "entry_feed_mm_min": feed
        if synced or role == "drill"
        else max(0.01, feed * 0.32),
    }
    changes = {}
    if role != "turn":
        if ctx.getv(p, "down", 0) > 0:
            changes = ctx.overlay(
                changes,
                {"down": max(0.01, min(tool["flute_mm"], axial))},
            )
        width = max(0.01, radial * (0.5 if role == "ball" else 1))
        if ctx.getv(p, "step", 0) > 0:
            changes = ctx.overlay(changes, {"step": width})
        if ctx.getv(p, "surface_step", 0) > 0:
            changes = ctx.overlay(changes, {"surface_step": width})
        if ctx.getv(p, "peck", 0) > 0:
            changes = ctx.overlay(
                changes,
                {"peck": max(0.01, min(tool["flute_mm"], axial * 2))},
            )
    return {
        "automatic": True,
        "material_id": material,
        "substrate": substrate,
        "flutes": flutes,
        "cutting_diameter_mm": speed_dia,
        "speed_level": level,
        "target_vc_m_min": vc * gear["speed_factor"],
        "actual_vc_m_min": pi * speed_dia * rpm / 1000,
        "feed_per_rev_mm": feed / rpm,
        "feed_per_tooth_mm": None
        if synced
        or role == "drill"
        or role == "turn"
        or method == "live_axial"
        or method == "live_radial"
        else feed / (rpm * flutes),
        "rates": rates,
        "parameters": changes,
    }


def part_cutting(ctx, part):
    rows = []
    ops = part["operations"]
    for i in ctx.steps(len(ops)):
        op = ops[i]
        rows.append(
            cutting_values(ctx, part, op, ctx.lookup(part["tools"], op["tool"]))
        )
    return {"operations": rows}


def centerline_rates(ctx, job):
    opts = job["setup"]["options"]
    level = ctx.getv(opts, "speed_level", "normal")
    rpm = job["spindle_rpm"]
    feed = job["feed_mm_min"]
    entry = job["entry_feed_mm_min"]
    if (
        level == "normal"
        and ctx.getv(opts, "max_spindle_rpm", rpm) >= rpm
        and ctx.getv(opts, "max_cutting_feed_mm_min", max(feed, entry))
        >= max(feed, entry)
    ):
        return {"spindle_rpm": rpm, "feed_mm_min": feed, "entry_feed_mm_min": entry}
    # Legacy manual values remain the normal baseline. Explicit machine caps also apply in normal.
    rpm_cap = ctx.getv(opts, "max_spindle_rpm", rpm if level == "normal" else 6000)
    feed_cap = ctx.getv(
        opts, "max_cutting_feed_mm_min", max(feed, entry) if level == "normal" else 2400
    )
    gear = ctx.speed_profile(level)
    ratio = max(feed, entry) / rpm
    baseline = min(rpm, rpm_cap, feed_cap / ratio)
    speed = max(
        1,
        -ceil(
            -min(
                rpm_cap,
                baseline * gear["speed_factor"],
                feed_cap / (ratio * gear["load_factor"]),
            )
        ),
    )
    factor = speed / rpm * gear["load_factor"]
    return {
        "spindle_rpm": speed,
        "feed_mm_min": min(feed_cap, feed * factor),
        "entry_feed_mm_min": min(feed_cap, entry * factor),
    }
