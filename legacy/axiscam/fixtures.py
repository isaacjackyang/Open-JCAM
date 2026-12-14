"""Fixed-axis fixture avoidance. Scene envelopes are in model coordinates."""

from math import hypot
from .holder import holder_sections
from .recipes import require, unique_sorted
from .regions import local_point, lerp_xyz, dot3


def envelope_corners(ctx, low, high):
    points = []
    for j in ctx.steps(8):
        points.append([low[0] if j % 2 == 0 else high[0], low[1] if j // 2 % 2 == 0 else high[1], low[2] if j < 4 else high[2]])
    return points


def scene_fixture_corners(ctx, obj, setup):
    low = obj["min_mm"]
    high = obj["max_mm"]
    delta = obj["offset_mm"]
    rotation = ctx.getv(obj,"rotation",[[1,0,0],[0,1,0],[0,0,1]])
    for r in ctx.steps(3):
        for s in ctx.steps(3):
            require(abs(dot3(rotation[r],rotation[s])-(1 if r==s else 0)) < 1e-6,"invalid fixture rotation")
    a = rotation[0]
    b = rotation[1]
    require(dot3([a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]],rotation[2])>0.99999,"mirrored fixture rotation")
    require(low[0] <= high[0] and low[1] <= high[1] and low[2] <= high[2], "invalid fixture extents")
    corners = envelope_corners(ctx, low, high)
    result = []
    for j in ctx.steps(8):
        corner = corners[j]
        result.append(local_point([dot3(rotation[0],corner)+delta[0], dot3(rotation[1],corner)+delta[1], dot3(rotation[2],corner)+delta[2]], setup))
    return result


def native_fixture_bounds(ctx, part, setup):
    scene = ctx.getv(part,"scene_objects",[])
    clearance = ctx.getv(ctx.getv(part,"fixture_avoidance",{}),"clearance_mm",2)
    boxes = []
    for i in ctx.steps(len(scene)):
        obj = scene[i]
        if obj["role"] == "fixture":
            points = scene_fixture_corners(ctx,obj,setup)
            pad = clearance + ctx.getv(obj,"tolerance_mm",0)
            low = []
            high = []
            for k in ctx.steps(3):
                lo = points[0][k]
                hi = lo
                for j in ctx.steps(len(points)):
                    lo = min(lo,points[j][k])
                    hi = max(hi,points[j][k])
                low.append(lo-pad)
                high.append(hi+pad)
            boxes.append([low,high])
    return boxes


def fixture_boxes(ctx, part, setup, tool):
    boxes = []
    scene = ctx.getv(part, "scene_objects", [])
    cfg = ctx.getv(part, "fixture_avoidance", {})
    clearance = ctx.getv(cfg, "clearance_mm", 2)
    bands = [[0, max(tool["diameter_mm"], tool["holder_diameter_mm"]) / 2]]
    if ctx.getv(tool,"holder_front_step",None) != None:
        bands = [[0,tool["diameter_mm"]/2]]
        sections = holder_sections(ctx,tool)
        for j in ctx.steps(len(sections)):
            bands.append([sections[j][0], sections[j][2]])
    for i in ctx.steps(len(scene)):
        obj = scene[i]
        if obj["role"] == "fixture":
            points = scene_fixture_corners(ctx, obj, setup)
            xmin = points[0][0]
            xmax = xmin
            ymin = points[0][1]
            ymax = ymin
            top = points[0][2]
            for j in ctx.steps(8):
                p = points[j]
                xmin = min(xmin, p[0])
                xmax = max(xmax, p[0])
                ymin = min(ymin, p[1])
                ymax = max(ymax, p[1])
                top = max(top, p[2])
            margin = clearance + ctx.getv(obj, "tolerance_mm", 0)
            for j in ctx.steps(len(bands)):
                radius = bands[j][1]
                boxes.append([xmin-radius-margin, xmax+radius+margin, ymin-radius-margin, ymax+radius+margin, top+margin-bands[j][0]])
    return boxes


def fixture_span(ctx, a, b, box, pad):
    # Interval in the buffered XY rectangle below its safe top.
    start = 0
    end = 1
    for k in ctx.steps(3):
        lo = box[2*k]-pad if k < 2 else -1e20
        hi = box[2*k+1]+pad if k < 2 else box[4]+pad
        d = b[k]-a[k]
        if abs(d) < 1e-12:
            if a[k] < lo or a[k] > hi:
                return []
        else:
            s = (lo-a[k])/d
            t = (hi-a[k])/d
            start = max(start, min(s,t))
            end = min(end, max(s,t))
    return [start,end] if start <= end else []


def fixture_clear(ctx, a, b, boxes):
    for i in ctx.steps(len(boxes)):
        if len(fixture_span(ctx, a, b, boxes[i], 0)) > 0:
            return False
    return True


def inside_travel(q, limits, origin):
    return limits[0][0] <= q[0]+origin[0] <= limits[0][1] and limits[1][0] <= q[1]+origin[1] <= limits[1][1] and limits[2][0] <= q[2]+origin[2] <= limits[2][1]


def fixture_bypass(ctx, a, b, box, boxes, limits, origin):
    # Try both sides of both axes. Reject any leg crossing another clamp.
    best = []
    length = 1e30
    for j in ctx.steps(4):
        side = box[j]+(-0.05 if j%2 == 0 else 0.05)
        u = [side,a[1],a[2]] if j < 2 else [a[0],side,a[2]]
        v = [side,b[1],a[2]] if j < 2 else [b[0],side,a[2]]
        if inside_travel(u,limits,origin) and inside_travel(v,limits,origin) and fixture_clear(ctx,a,u,boxes) and fixture_clear(ctx,u,v,boxes) and fixture_clear(ctx,v,b,boxes):
            dist = hypot(a[0]-u[0],a[1]-u[1])+hypot(u[0]-v[0],u[1]-v[1])+hypot(v[0]-b[0],v[1]-b[1])
            if dist < length:
                best = [u,v]
                length = dist
    return best


def fixture_link(ctx, move, xyz, kind):
    return ctx.overlay(move, {"kind":kind, "xyz":xyz, "link_role":"fixture_avoidance", "feed_mm_min":0})


def fixture_stock_top(ctx, part, setup, stock):
    # Replay stock is defined in the first operation's setup coordinates.
    base = ctx.lookup(part["setups"],part["operations"][0]["setup"])
    if base["id"] == setup["id"]:
        return stock["max_mm"][2]
    lo = stock["min_mm"]
    hi = stock["max_mm"]
    highest = -1e20
    for i in ctx.steps(8):
        x = lo[0] if i%2==0 else hi[0]
        y = lo[1] if i//2%2==0 else hi[1]
        z = lo[2] if i<4 else hi[2]
        q = []
        for k in ctx.steps(3):
            q.append(base["model_origin_mm"][k]+x*base["model_axes"][0][k]+y*base["model_axes"][1][k]+z*base["model_axes"][2][k])
        highest = max(highest,local_point(q,setup)[2])
    return highest


def fixture_route(ctx, part, setup, job, plan, boxes):
    require(plan["coordinates"] == "XYZ" and setup["escape"] == "Z" and len(ctx.getv(plan,"indexed_ac",[])) == 0, "fixture routing requires fixed XYZ linear milling or drilling")
    cfg = ctx.getv(part,"fixture_avoidance",{})
    method = ctx.getv(cfg,"strategy","lift")
    safe = max(ctx.getv(cfg,"safe_z_mm",5),ctx.getv(job["parameters"],"safe",5))
    stock = ctx.getv(part,"inspection_stock",None)
    if stock != None:
        safe = max(safe,fixture_stock_top(ctx,part,setup,stock)+ctx.getv(cfg,"clearance_mm",2))
    high = safe
    for i in ctx.steps(len(boxes)):
        high = max(high,boxes[i][4]+0.1)
    limits = part["machine"]["limits"]
    origin = setup["origin_mm"]
    moves = plan["moves"]
    park = [part["machine"]["park"][0]-origin[0],part["machine"]["park"][1]-origin[1],part["machine"]["park"][2]-origin[2]]
    require(fixture_clear(ctx,park,park,boxes),"park position is inside the fixture clearance envelope")
    if len(moves) > 0:
        first = moves[0]["xyz"]
        last = moves[-1]["xyz"]
        approach = [first[0],first[1],park[2]]
        escape = [last[0],last[1],park[2]]
        # Include obstructed inter-operation travel in the same routing pass.
        extended = []
        if not fixture_clear(ctx,park,approach,boxes) or not fixture_clear(ctx,approach,first,boxes):
            extended.append(fixture_link(ctx,moves[0],park,"rapid"))
            extended.append(fixture_link(ctx,moves[0],approach,"rapid"))
        for j in ctx.steps(len(moves)):
            extended.append(moves[j])
        if not fixture_clear(ctx,last,escape,boxes) or not fixture_clear(ctx,escape,park,boxes):
            extended.append(fixture_link(ctx,moves[-1],escape,"retract"))
            extended.append(fixture_link(ctx,moves[-1],park,"rapid"))
        moves = extended
    result = []
    skipped = 0
    bypasses = 0
    lifts = 0
    if len(moves) > 0:
        start = moves[0]["xyz"]
        if fixture_clear(ctx,start,start,boxes):
            result.append(moves[0])
        else:
            result.append(fixture_link(ctx,moves[0],[start[0],start[1],high],"rapid"))
            lifts = lifts+1
    for i in ctx.steps(max(0,len(moves)-1)):
        move = moves[i+1]
        a = moves[i]["xyz"]
        b = move["xyz"]
        times = [0,1]
        intervals = []
        for j in ctx.steps(len(boxes)):
            span = fixture_span(ctx,a,b,boxes[j],0.05)
            if len(span) > 0:
                times.append(span[0])
                times.append(span[1])
                intervals.append([span[0],span[1],j])
        cuts = unique_sorted(times)
        for k in ctx.steps(len(cuts)-1):
            t = (cuts[k]+cuts[k+1])/2
            hit = -1
            for j in ctx.steps(len(intervals)):
                if intervals[j][0] <= t and t <= intervals[j][1]:
                    hit = intervals[j][2]
            u = lerp_xyz(a,b,cuts[k])
            v = lerp_xyz(a,b,cuts[k+1])
            last = result[-1]["xyz"]
            if hit >= 0:
                detour = []
                height = max(safe,u[2],v[2])
                # Without explicit stock extents use the overflight route.
                if method == "detour" and stock != None and height < high:
                    detour = fixture_bypass(ctx,[u[0],u[1],height],[v[0],v[1],height],boxes[hit],boxes,limits,origin)
                if len(detour) == 0:
                    height = max(high,u[2],v[2])
                    lifts = lifts+1
                else:
                    bypasses = bypasses+1
                if abs(last[2]-height)>1e-9:
                    result.append(fixture_link(ctx,move,[u[0],u[1],height],"retract" if last[2]<height else "entry"))
                for j in ctx.steps(len(detour)):
                    result.append(fixture_link(ctx,move,detour[j],"rapid"))
                result.append(fixture_link(ctx,move,[v[0],v[1],height],"rapid"))
                if move["kind"] == "cut" or move["kind"] == "entry":
                    skipped = skipped+1
            else:
                if abs(last[2]-u[2])>1e-9:
                    result.append(fixture_link(ctx,move,u,"entry" if last[2]>u[2] else "retract"))
                result.append(ctx.overlay(move,{"xyz":v}))
        require(len(result)<=60000,"fixture routing exceeds toolpath budget")
    return ctx.overlay(plan,{"moves":result,"fixture_boxes":boxes,"linearized_fixture_arc":job["method"]=="xy_arc","fixture_routing":{"lift_spans":lifts,"detours":bypasses,"skipped_cut_spans":skipped}})


def verify_fixture_trace(ctx, part, reports, trace):
    if len(ctx.getv(part,"scene_objects",[])) == 0:
        return True
    ctx.progress("fixtures", 0, 1)
    # Check the authoritative machine trace, including approaches and returns to park.
    last = part["machine"]["park"]
    prior = ""
    boxes = []
    origin = [0,0,0]
    for i in ctx.steps(len(trace)):
        rec = trace[i]
        if rec["op"] != prior:
            prior = rec["op"]
            rep = ctx.lookup(reports,prior)
            boxes = ctx.getv(rep["plan"],"fixture_boxes",[])
            origin = ctx.lookup(part["setups"],rep["setup"])["origin_mm"]
        q = rec["q"]
        if len(boxes)>0:
            require(abs(last[3])+abs(last[4])+abs(q[3])+abs(q[4]) < 1e-9,"fixture routing needs stationary zero rotary axes including park")
            require(inside_travel(q,part["machine"]["limits"],[0,0,0]),"fixture route exceeds machine travel")
            a = [last[0]-origin[0],last[1]-origin[1],last[2]-origin[2]]
            b = [q[0]-origin[0],q[1]-origin[1],q[2]-origin[2]]
            require(fixture_clear(ctx,a,b,boxes),"no verified fixture-free route including park and approach")
        last = q
    return True
