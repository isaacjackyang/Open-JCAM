"""Portable axial holder envelopes measured from the cutting tip."""

from math import radians, tan
from .recipes import require


def holder_nose(ctx, tool):
    depth = ctx.getv(tool, "holder_chamfer_mm", 0)
    angle = ctx.getv(tool, "holder_chamfer_angle_deg", 45)
    step = ctx.getv(tool, "holder_front_step", None)
    if step != None:
        require(0 < step["diameter_mm"] < tool["holder_diameter_mm"] and 0 < step["length_mm"] < tool["holder_length_mm"], "front holder step must be narrower and shorter than the holder")
        require(depth <= step["length_mm"], "holder chamfer exceeds front step length")
    radius = (step["diameter_mm"] if step != None else tool["holder_diameter_mm"]) / 2
    nose = radius - depth * tan(radians(angle))
    require(depth <= tool["holder_length_mm"] and nose >= -1e-9, "holder chamfer exceeds holder dimensions")
    return max(0, nose)


def holder_sections(ctx, tool):
    # Upper-end radius encloses every cross section in each axial band.
    radius = tool["holder_diameter_mm"] / 2
    stick = tool["stickout_mm"]
    step = ctx.getv(tool, "holder_front_step", {})
    front_radius = ctx.getv(step, "diameter_mm", tool["holder_diameter_mm"]) / 2
    shoulder = stick + ctx.getv(step, "length_mm", tool["holder_length_mm"])
    end = stick + tool["holder_length_mm"]
    depth = ctx.getv(tool, "holder_chamfer_mm", 0)
    nose = holder_nose(ctx, tool)
    sections = []
    if depth > 0:
        for i in ctx.steps(8):
            sections.append([stick + depth*i/8, stick + depth*(i+1)/8, nose + (front_radius-nose)*(i+1)/8])
    if stick + depth < shoulder:
        sections.append([stick + depth, shoulder, front_radius])
    if shoulder < end:
        sections.append([shoulder, end, radius])
    return sections
