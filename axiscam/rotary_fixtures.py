"""Verify and reroute table-mounted fixtures on the machine-joint trace."""

from math import ceil, hypot

from .fixtures import envelope_corners, scene_fixture_corners
from .flow_recipes import add_axis, linear_frame, swept_collision, swept_pad, transformed_vertices
from .holder import holder_sections
from .recipes import require
from .regions import local_point


def has_scene_fixture(ctx, part):
    scene = ctx.getv(part, "scene_objects", [])
    for i in ctx.steps(len(scene)):
        if scene[i]["role"] == "fixture":
            return True
    return False


def rotary_fixture_mode(mode):
    return mode == "XYZA" or mode == "XYZAC" or mode == "tool_pose"


def rotary_box_body(ctx, setup, corners, frame, layout, margin, pivot):
    points = []
    origin = setup["origin_mm"]
    low = [1e20, 1e20, 1e20]
    high = [-1e20, -1e20, -1e20]
    arm = 0
    for i in ctx.steps(8):
        p = corners[i]
        q = [p[0]+origin[0], p[1]+origin[1], p[2]+origin[2]]
        points.append(q)
        low = [min(low[0],q[0]), min(low[1],q[1]), min(low[2],q[2])]
        high = [max(high[0],q[0]), max(high[1],q[1]), max(high[2],q[2])]
        arm = max(arm, hypot(hypot(q[0]-pivot[0],q[1]-pivot[1]),q[2]-pivot[2]))
    # Allow for readback tolerances on both rotary words and linear coordinates.
    return {"frame":frame,"axis_factors":linear_frame(frame,layout),"min_mm":low,"max_mm":high,
            "convex_vertices_mm":points,"margin_mm":margin + 0.000001 + arm*0.000000002}


def rotary_envelopes(ctx, part, setup, tool):
    machine = part["machine"]
    pivot = machine["pivot_mm"]
    frame = "table_a" if machine["model"] == "xyza" else "table_ac"
    layout = ctx.getv(machine,"layout","moving_spindle")
    scene = ctx.getv(part,"scene_objects",[])
    cfg = ctx.getv(part,"fixture_avoidance",{})
    fixtures = []
    for i in ctx.steps(len(scene)):
        obj = scene[i]
        if obj["role"] == "fixture":
            margin = ctx.getv(cfg,"clearance_mm",2) + ctx.getv(obj,"tolerance_mm",0)
            fixtures.append(rotary_box_body(ctx,setup,scene_fixture_corners(ctx,obj,setup),frame,layout,margin,pivot))
    bands = [[0,tool["stickout_mm"],tool["diameter_mm"]/2]]
    sections = holder_sections(ctx,tool)
    for i in ctx.steps(len(sections)):
        bands.append(sections[i])
    bodies = []
    for i in ctx.steps(len(bands)):
        band = bands[i]
        r = band[2]
        bodies.append({"frame":"spindle","axis_factors":linear_frame("spindle",layout),
                       "min_mm":[-r,-r,band[0]],"max_mm":[r,r,band[1]]})
    return {"fixtures":fixtures,"tool":bodies,"frame":frame,"layout":layout,"pivot":pivot}


def rotary_stock_body(ctx, part, setup, envelopes):
    voxels = ctx.getv(part,"milling_stock",None)
    stock = ctx.getv(part,"inspection_stock",{})
    if voxels != None:
        low = voxels["bounds_mm"][0]
        high = voxels["bounds_mm"][1]
        reference = voxels
    else:
        low = ctx.getv(stock,"min_mm",None)
        high = ctx.getv(stock,"max_mm",None)
        reference = ctx.lookup(part["setups"],part["operations"][0]["setup"])
    require(low != None and high != None, "rotary fixture avoidance requires explicit stock bounds or imported milling stock")
    require(low[0]<high[0] and low[1]<high[1] and low[2]<high[2], "invalid rotary fixture stock bounds")
    corners = envelope_corners(ctx,low,high)
    points = []
    for j in ctx.steps(8):
        p = corners[j]
        model = []
        for k in ctx.steps(3):
            model.append(reference["model_origin_mm"][k]+p[0]*reference["model_axes"][0][k]
                         +p[1]*reference["model_axes"][1][k]+p[2]*reference["model_axes"][2][k])
        points.append(local_point(model,setup))
    return rotary_box_body(ctx,setup,points,envelopes["frame"],envelopes["layout"],0,envelopes["pivot"])


def rotary_fixture_hit(ctx, envelopes, a, b):
    bodies = envelopes["tool"]
    fixtures = envelopes["fixtures"]
    for j in ctx.steps(len(fixtures)):
        body = fixtures[j]
        for k in ctx.steps(len(bodies)):
            if swept_collision(ctx,bodies[k],body,a,b,envelopes["pivot"],0,body["margin_mm"]):
                return True
    return False


def rotary_body_top(ctx, body, pose, pivot):
    points = transformed_vertices(ctx,body,pose,pivot,body["convex_vertices_mm"])
    top = points[0][2]
    for i in ctx.steps(len(points)-1):
        top = max(top,points[i+1][2])
    return top + body["margin_mm"]


def rotary_route_height(ctx, a, b, stock, envelopes, minimum):
    bodies = [stock]
    fixtures = envelopes["fixtures"]
    for i in ctx.steps(len(fixtures)):
        bodies.append(fixtures[i])
    count = max(1,ceil((abs(b[3]-a[3])+abs(b[4]-a[4]))/5))
    height = max(a[2],b[2],minimum)
    for i in ctx.steps(len(bodies)):
        body = bodies[i]
        # The pad bounds the height between the center and edges of each angular subspan.
        pad = swept_pad(body,a,b,envelopes["pivot"])/count
        for j in ctx.steps(count):
            t = (j+.5)/count
            mid = [0,0,0,a[3]+(b[3]-a[3])*t,a[4]+(b[4]-a[4])*t]
            height = max(height,rotary_body_top(ctx,body,mid,envelopes["pivot"])+pad+0.1)
    return height


def rotary_cutting(row):
    return row["kind"] == "cut" or row["kind"] == "entry"


def rotary_anchor(ctx, row, stock, envelopes):
    q = row["q"]
    return not rotary_cutting(row) and q[2] > rotary_body_top(ctx,stock,q,envelopes["pivot"]) and not rotary_fixture_hit(ctx,envelopes,q,q)


def rotary_link(ctx, row, q, kind):
    return {"op":row["op"],"tool":row["tool"],"kind":kind,"q":q,"source":-1,"link_role":"fixture_avoidance"}


def rotary_fixture_route(ctx, part, setup, envelopes, trace):
    machine = part["machine"]
    limits = machine["limits"]
    park = machine["park"]
    require(not rotary_fixture_hit(ctx,envelopes,park,park), "rotary park is inside the fixture clearance envelope")
    hits = [0]
    cuts = [0]
    for i in ctx.steps(len(trace)-1):
        a = trace[i]["q"]
        row = trace[i+1]
        b = row["q"]
        hit = rotary_fixture_hit(ctx,envelopes,a,b)
        hits.append(hits[i]+(1 if hit else 0))
        cuts.append(cuts[i]+(1 if rotary_cutting(row) else 0))
    lifts = 0
    skipped = 0
    ranges = []
    result = trace
    if hits[-1] > 0:
        stock = rotary_stock_body(ctx,part,setup,envelopes)
        cfg = ctx.getv(part,"fixture_avoidance",{})
        minimum = setup["origin_mm"][2] + ctx.getv(cfg,"safe_z_mm",5)
        last = len(trace)-1
        anchors = [0]
        for j in ctx.steps(last-1):
            if rotary_anchor(ctx,trace[j+1],stock,envelopes):
                anchors.append(j+1)
        anchors.append(last)
        result = [trace[0]]
        for i in ctx.steps(len(anchors)-1):
            start = anchors[i]
            stop = anchors[i+1]
            if hits[stop] == hits[start]:
                for j in ctx.steps(stop-start):
                    result.append(trace[start+j+1])
            else:
                a = trace[start]
                b = trace[stop]
                require(rotary_anchor(ctx,a,stock,envelopes) and rotary_anchor(ctx,b,stock,envelopes),
                        "no verified safe rejoin around rotary fixture")
                height = rotary_route_height(ctx,a["q"],b["q"],stock,envelopes,minimum)
                require(height <= limits[2][1]-0.000001,"rotary fixture lift exceeds machine Z travel")
                u = add_axis(a["q"],2,height)
                v = add_axis(b["q"],2,height)
                require(not rotary_fixture_hit(ctx,envelopes,a["q"],u) and not rotary_fixture_hit(ctx,envelopes,u,v)
                        and not rotary_fixture_hit(ctx,envelopes,v,b["q"]),"no verified safe lift around rotary fixture")
                if a["q"] != u:
                    result.append(rotary_link(ctx,a,u,"retract"))
                if u != v:
                    result.append(rotary_link(ctx,b,v,"rapid"))
                result.append(ctx.overlay(b,{"link_role":"fixture_avoidance"}))
                lifts = lifts+1
                count = cuts[stop]-cuts[start]
                skipped = skipped+count
                if count > 0:
                    first = -1
                    last_source = -1
                    for j in ctx.steps(stop-start):
                        row = trace[start+j+1]
                        if rotary_cutting(row):
                            if first == -1:
                                first = row["source"]
                            last_source = row["source"]
                    ranges.append({"first_source":first,"last_source":last_source,"feed_spans":count})
        require(cuts[-1] == 0 or skipped < cuts[-1],"rotary fixture blocks every cutting pass")
    return {"trace":result,"fixture_routing":{"mode":"rotary_z","lift_spans":lifts,"detours":0,
                                                "skipped_cut_spans":skipped,"skipped_ranges":ranges}}


def route_fixture_chain(ctx, part, reports, trace):
    if not has_scene_fixture(ctx,part):
        return {"operations":reports,"trace":trace}
    ops = []
    result = []
    start = 0
    for i in ctx.steps(len(reports)):
        rep = reports[i]
        rows = []
        while start < len(trace) and trace[start]["op"] == rep["id"]:
            rows.append(trace[start])
            start = start+1
        mode = rep["plan"]["coordinates"]
        if rotary_fixture_mode(mode):
            setup = ctx.lookup(part["setups"],rep["setup"])
            require(setup["escape"] == "Z" and (mode != "XYZA" or part["machine"]["park"][4] == 0),
                    "rotary fixture routing requires Z escape and the programmed rotary axes")
            tool = ctx.lookup(part["tools"],rep["tool"])
            routed = rotary_fixture_route(ctx,part,setup,rotary_envelopes(ctx,part,setup,tool),rows)
            rows = routed["trace"]
            rep = ctx.overlay(rep,{"plan":ctx.overlay(rep["plan"],{"fixture_routing":routed["fixture_routing"]})})
        ops.append(rep)
        for j in ctx.steps(len(rows)):
            result.append(rows[j])
    return {"operations":ops,"trace":result}


def verify_rotary_fixture_nc(ctx, part, reports, trace):
    if not has_scene_fixture(ctx,part):
        return True
    last = part["machine"]["park"]
    envelopes = None
    for i in ctx.steps(len(trace)):
        row = trace[i]
        if row["kind"] == "begin":
            envelopes = None
            rep = ctx.lookup(reports,row["op"])
            if rotary_fixture_mode(rep["plan"]["coordinates"]):
                setup = ctx.lookup(part["setups"],rep["setup"])
                tool = ctx.lookup(part["tools"],rep["tool"])
                envelopes = rotary_envelopes(ctx,part,setup,tool)
        if envelopes != None:
            require(not rotary_fixture_hit(ctx,envelopes,last,row["q"]),"NC readback enters rotary fixture clearance")
        last = row["q"]
    return True
