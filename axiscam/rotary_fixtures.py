"""Verify and reroute table-mounted fixtures on the machine-joint trace."""

from math import ceil, hypot

from .fixtures import envelope_corners, scene_fixture_corners
from .flow_recipes import turning_model, add_axis, check_twin_from, linear_frame, rotated_box, swept_collision, swept_pad, transformed_vertices
from .holder import holder_sections
from .recipes import require
from .regions import dot3, local_point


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
    model = machine["model"]
    frame = "chuck_c" if turning_model(model) else "table_a" if model == "xyza" else "table_ac" if model == "xyzac" else "table"
    layout = ctx.getv(machine,"layout","moving_spindle")
    scene = ctx.getv(part,"scene_objects",[])
    cfg = ctx.getv(part,"fixture_avoidance",{})
    fixtures = []
    for i in ctx.steps(len(scene)):
        obj = scene[i]
        if obj["role"] == "fixture":
            margin = ctx.getv(cfg,"clearance_mm",2) + ctx.getv(obj,"tolerance_mm",0)
            body = rotary_box_body(ctx,setup,scene_fixture_corners(ctx,obj,setup),frame,layout,margin,pivot)
            fixtures.append(ctx.overlay(body,{"scene_id":obj["id"]}))
    bands = [[0,tool["stickout_mm"],tool["diameter_mm"]/2]]
    sections = holder_sections(ctx,tool)
    for i in ctx.steps(len(sections)):
        bands.append(sections[i])
    bodies = []
    radial = tool["role"] == "live_radial" or tool["role"] == "turn"
    for i in ctx.steps(len(bands)):
        band = bands[i]
        r = band[2]
        bodies.append({"frame":"spindle","axis_factors":linear_frame("spindle",layout),
                       "min_mm":[band[0],-r,-r] if radial else [-r,-r,band[0]],
                       "max_mm":[band[1],r,r] if radial else [r,r,band[1]]})
    components = []
    selected = ctx.getv(machine,"fixture_clearance_bodies",[])
    for i in ctx.steps(len(selected)):
        body = ctx.lookup(machine["bodies"],selected[i])
        for k in ctx.steps(3):
            require(body["min_mm"][k] < body["max_mm"][k],"invalid fixture clearance component bounds")
        components.append(ctx.overlay(body,{"axis_factors":linear_frame(body["frame"],layout)}))
    require(ctx.unique(components,"id"),"duplicate fixture clearance component")
    return {"fixtures":fixtures,"tool":bodies,"components":components,"frame":frame,"layout":layout,"pivot":pivot}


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


def fixture_pair_hit(ctx, body, fixture, a, b, pivot, tolerance):
    ring = ctx.getv(fixture,"spin_radius",[])
    if len(ring) == 0:
        return swept_collision(ctx,body,fixture,a,b,pivot,0,fixture["margin_mm"]+tolerance)
    if body["frame"] == "chuck_c":
        # Both bodies rotate rigidly together, so their separation is constant.
        zero = [0,0,0,0,0]
        return swept_collision(ctx,body,fixture["unspun"],zero,zero,pivot,0,fixture["margin_mm"])
    low_at_a = rotated_box(ctx,body,a,pivot)
    low_at_b = rotated_box(ctx,body,b,pivot)
    pad = fixture["margin_mm"]+swept_pad(body,a,b,pivot)+0.000001
    low = []
    high = []
    for k in ctx.steps(3):
        low.append(min(low_at_a[0][k],low_at_b[0][k])-pad)
        high.append(max(low_at_a[1][k],low_at_b[1][k])+pad)
    if high[2] < fixture["min_mm"][2] or low[2] > fixture["max_mm"][2]:
        return False
    near = hypot(max(0,low[0]-pivot[0],pivot[0]-high[0]),max(0,low[1]-pivot[1],pivot[1]-high[1]))
    far = hypot(max(abs(low[0]-pivot[0]),abs(high[0]-pivot[0])),max(abs(low[1]-pivot[1]),abs(high[1]-pivot[1])))
    return near <= ring[1] and far >= ring[0]


def scene_component_hit(ctx, envelopes, a, b):
    components = envelopes["components"]
    fixtures = envelopes["fixtures"]
    for j in ctx.steps(len(fixtures)):
        body = fixtures[j]
        if ctx.getv(body,"scene_id",None) != None:
            for k in ctx.steps(len(components)):
                if fixture_pair_hit(ctx,components[k],body,a,b,envelopes["pivot"],ctx.getv(envelopes,"path_tolerance_mm",0)):
                    return True
    return False


def rotary_fixture_hit(ctx, envelopes, a, b):
    fixtures = envelopes["fixtures"]
    bodies = envelopes["tool"]
    for j in ctx.steps(len(fixtures)):
        for k in ctx.steps(len(bodies)):
            if fixture_pair_hit(ctx,bodies[k],fixtures[j],a,b,envelopes["pivot"],ctx.getv(envelopes,"path_tolerance_mm",0)):
                return True
    if len(envelopes["components"]) > 0:
        return scene_component_hit(ctx,envelopes,a,b)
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


def rotary_fixture_route(ctx, part, setup, report, envelopes, trace, recover):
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
    recovered = 0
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
                count = cuts[stop]-cuts[start]
                salvaged = ctx.recover_rotary_cuts(part,setup,report,stock,envelopes,trace,hits,start,stop,minimum) if recover and count > 0 else None
                if salvaged != None:
                    for j in ctx.steps(len(salvaged["trace"])):
                        result.append(salvaged["trace"][j])
                    for j in ctx.steps(len(salvaged["skipped_ranges"])):
                        ranges.append(salvaged["skipped_ranges"][j])
                    lifts = lifts+salvaged["lifts"]
                    skipped = skipped+count-salvaged["retained"]
                    recovered = recovered+salvaged["retained"]
                else:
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
    require(recovered == 0 or len(result) <= max(60000,len(trace)),"rotary fixture routing exceeds toolpath budget")
    stats = {"mode":"rotary_z","lift_spans":lifts,"detours":0,"skipped_cut_spans":skipped,"skipped_ranges":ranges}
    if recover:
        stats = ctx.overlay(stats,{"recovered_cut_spans":recovered})
    return {"trace":result,"fixture_routing":stats}


def chuck_fixture_radius(ctx, body, pivot):
    points = body["convex_vertices_mm"]
    radius = 0
    for i in ctx.steps(len(points)):
        radius = max(radius,hypot(points[i][0]-pivot[0],points[i][1]-pivot[1]))
    return radius


def chuck_spinning_envelopes(ctx, envelopes):
    pivot = envelopes["pivot"]
    fixtures = []
    for i in ctx.steps(len(envelopes["fixtures"])):
        body = envelopes["fixtures"][i]
        radius = chuck_fixture_radius(ctx,body,pivot)
        lo = body["min_mm"]
        hi = body["max_mm"]
        inner = hypot(max(0,lo[0]-pivot[0],pivot[0]-hi[0]),max(0,lo[1]-pivot[1],pivot[1]-hi[1]))
        fixtures.append({"frame":"fixed","min_mm":[pivot[0]-radius,pivot[1]-radius,body["min_mm"][2]],
                         "max_mm":[pivot[0]+radius,pivot[1]+radius,body["max_mm"][2]],"margin_mm":body["margin_mm"],
                         "spin_radius":[inner,radius],"scene_id":body["scene_id"],"unspun":body})
    return ctx.overlay(envelopes,{"fixtures":fixtures})


def chuck_blank_bounds(ctx, part, setup):
    blank = ctx.getv(part["machine"],"turn_blank",None)
    require(blank != None,"chuck fixture avoidance requires explicit cylindrical stock")
    first = ctx.lookup(part["setups"],part["operations"][0]["setup"])
    p = first["model_origin_mm"]
    axis = first["model_axes"][2]
    end = [p[0]-blank["length_mm"]*axis[0],p[1]-blank["length_mm"]*axis[1],p[2]-blank["length_mm"]*axis[2]]
    a = local_point(p,setup)
    b = local_point(end,setup)
    # Bound the cylinder after reclamping, retaining its exact z extent if coaxial.
    r = blank["radius_mm"]*(1+0.000004)
    z = setup["model_axes"][2]
    thickness = r*hypot(dot3(z,first["model_axes"][0]),dot3(z,first["model_axes"][1]))
    origin_z = setup["origin_mm"][2]
    return {"radius":r+max(hypot(a[0],a[1]),hypot(b[0],b[1])),
            "low_z":origin_z+min(a[2],b[2])-thickness,
            "high_z":origin_z+max(a[2],b[2])+thickness}


def chuck_stock_clear(ctx, blank, envelopes, a, b):
    pivot = envelopes["pivot"]
    for i in ctx.steps(len(envelopes["tool"])):
        body = envelopes["tool"][i]
        low = body["min_mm"]
        high = body["max_mm"]
        if min(a[2],b[2])+low[2] <= blank["high_z"]+0.000001 and max(a[2],b[2])+high[2] >= blank["low_z"]-0.000001:
            x = max(0,min(a[0],b[0])+low[0]-pivot[0],pivot[0]-max(a[0],b[0])-high[0])
            y = max(0,min(a[1],b[1])+low[1]-pivot[1],pivot[1]-max(a[1],b[1])-high[1])
            if hypot(x,y) <= blank["radius"]+0.000001:
                return False
    return True


def chuck_anchor(ctx, row, blank, envelopes):
    q = row["q"]
    return (not rotary_cutting(row) and row["kind"] != "sync_reverse"
            and chuck_stock_clear(ctx,blank,envelopes,q,q) and not rotary_fixture_hit(ctx,envelopes,q,q))


def chuck_clearance(ctx, part, setup, blank, envelopes, axis):
    pivot = envelopes["pivot"]
    cfg = ctx.getv(part,"fixture_avoidance",{})
    height = pivot[0]+blank["radius"] if axis == 0 else blank["high_z"]
    for i in ctx.steps(len(envelopes["fixtures"])):
        body = envelopes["fixtures"][i]
        extent = body["max_mm"][axis]
        if axis == 0 and body["frame"] == "chuck_c":
            extent = pivot[0]+chuck_fixture_radius(ctx,body,pivot)
        height = max(height,extent+body["margin_mm"])
    tool_front = 0
    for i in ctx.steps(len(envelopes["tool"])):
        tool_front = min(tool_front,envelopes["tool"][i]["min_mm"][axis])
    for i in ctx.steps(len(envelopes["components"])):
        body = envelopes["components"][i]
        if body["axis_factors"][axis] == 1:
            tool_front = min(tool_front,body["min_mm"][axis])
    height = height-tool_front+0.1
    return max(height,setup["origin_mm"][2]+ctx.getv(cfg,"safe_z_mm",5)) if axis == 2 else height


def chuck_rejoin(ctx, part, setup, report, blank, envelopes, a, b):
    main = 0 if setup["escape"] == "X" else 2
    start = a["q"]
    end = b["q"]
    for i in ctx.steps(2):
        axis = main if i == 0 else 2-main
        height = max(chuck_clearance(ctx,part,setup,blank,envelopes,axis),start[axis],end[axis])
        if height <= part["machine"]["limits"][axis][1]-0.000001:
            u = add_axis(start,axis,height)
            v = add_axis(end,axis,height)
            if (chuck_stock_clear(ctx,blank,envelopes,start,u) and chuck_stock_clear(ctx,blank,envelopes,u,v)
                    and chuck_stock_clear(ctx,blank,envelopes,v,end) and not rotary_fixture_hit(ctx,envelopes,start,u)
                    and not rotary_fixture_hit(ctx,envelopes,u,v) and not rotary_fixture_hit(ctx,envelopes,v,end)):
                left = rotary_link(ctx,a,u,"retract")
                across = rotary_link(ctx,b,v,"rapid")
                right = ctx.overlay(b,{"link_role":"fixture_avoidance"})
                audit = check_twin_from(ctx,part,[report],[rotary_link(ctx,a,start,"begin"),left,across,right],start)
                if len(audit["issues"]) == 0:
                    rows = []
                    if start != u:
                        rows.append(left)
                    if u != v:
                        rows.append(across)
                    rows.append(right)
                    return {"axis":axis,"rows":rows}
    return None


def chuck_fixture_route(ctx, part, setup, report, envelopes, trace):
    require(part["machine"]["park"][3] == 0,"chuck fixture routing requires A parked at zero")
    spin = chuck_spinning_envelopes(ctx,envelopes)
    park = trace[0]["q"]
    require(not rotary_fixture_hit(ctx,spin,park,park),"park is inside the spinning chuck fixture clearance")
    turning = report["plan"]["coordinates"] != "XYZC"
    if turning:
        envelopes = spin
    hits = [0]
    cuts = [0]
    for i in ctx.steps(len(trace)-1):
        row = trace[i+1]
        hit = rotary_fixture_hit(ctx,envelopes,trace[i]["q"],row["q"])
        require(not (hit and turning and (rotary_cutting(row) or row["kind"] == "sync_reverse")),
                "spinning chuck fixture obstructs turning or synchronized cut")
        hits.append(hits[i]+(1 if hit else 0))
        cuts.append(cuts[i]+(1 if rotary_cutting(row) else 0))
    result = trace
    ranges = []
    lifted_x = 0
    lifted_z = 0
    skipped = 0
    if hits[-1] > 0:
        blank = chuck_blank_bounds(ctx,part,setup)
        last = len(trace)-1
        anchors = [0]
        for i in ctx.steps(last-1):
            if chuck_anchor(ctx,trace[i+1],blank,envelopes):
                anchors.append(i+1)
        anchors.append(last)
        result = [trace[0]]
        for i in ctx.steps(len(anchors)-1):
            start = anchors[i]
            stop = anchors[i+1]
            count = cuts[stop]-cuts[start]
            if hits[stop] == hits[start]:
                for j in ctx.steps(stop-start):
                    result.append(trace[start+j+1])
            else:
                require(not turning or count == 0,"no verified chuck bypass that preserves the turning cut")
                a = trace[start]
                b = trace[stop]
                require(chuck_anchor(ctx,a,blank,envelopes) and chuck_anchor(ctx,b,blank,envelopes),"no verified safe rejoin around chuck fixture")
                link = chuck_rejoin(ctx,part,setup,report,blank,envelopes,a,b)
                require(link != None,"no verified X or Z escape around chuck fixture within machine travel")
                for j in ctx.steps(len(link["rows"])):
                    result.append(link["rows"][j])
                lifted_x = lifted_x+(1 if link["axis"] == 0 else 0)
                lifted_z = lifted_z+(1 if link["axis"] == 2 else 0)
                skipped = skipped+count
                if count > 0:
                    first = -1
                    final = -1
                    for j in ctx.steps(stop-start):
                        row = trace[start+j+1]
                        if rotary_cutting(row):
                            if first == -1:
                                first = row["source"]
                            final = row["source"]
                    ranges.append({"first_source":first,"last_source":final,"feed_spans":count})
        require(cuts[-1] == 0 or skipped < cuts[-1],"chuck fixture blocks every cutting pass")
        require(len(result) <= 60000,"chuck fixture routing exceeds toolpath budget")
    stats = {"mode":"chuck","lift_spans":lifted_x+lifted_z,"radial_lifts":lifted_x,"axial_lifts":lifted_z,
             "detours":0,"skipped_cut_spans":skipped,"skipped_ranges":ranges}
    planned = {"fixture_routing":stats}
    if skipped > 0:
        moves = []
        origin = setup["origin_mm"]
        for i in ctx.steps(len(result)):
            row = result[i]
            q = row["q"]
            moves.append({"kind":row["kind"],"xyz":[q[0]-origin[0],q[1]-origin[1],q[2]-origin[2]],"ac_deg":[q[3],q[4]]})
        planned = ctx.overlay(planned,{"effective_moves":moves})
    return {"trace":result,"plan":planned}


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
        if turning_model(part["machine"]["model"]):
            setup = ctx.lookup(part["setups"],rep["setup"])
            tool = ctx.lookup(part["tools"],rep["tool"])
            routed = chuck_fixture_route(ctx,part,setup,rep,rotary_envelopes(ctx,part,setup,tool),rows)
            rows = routed["trace"]
            rep = ctx.overlay(rep,{"plan":ctx.overlay(rep["plan"],routed["plan"])})
        elif rotary_fixture_mode(mode):
            setup = ctx.lookup(part["setups"],rep["setup"])
            require(setup["escape"] == "Z" and (mode != "XYZA" or part["machine"]["park"][4] == 0),
                    "rotary fixture routing requires Z escape and the programmed rotary axes")
            tool = ctx.lookup(part["tools"],rep["tool"])
            envelopes = rotary_envelopes(ctx,part,setup,tool)
            native = ctx.getv(rep["job"]["parameters"],"native_source",{})
            if len(ctx.getv(native,"access_links",[])) > 0:
                # Low waypoints in a verified cavity path have no general Z exit.
                for j in ctx.steps(len(rows)-1):
                    require(not rotary_fixture_hit(ctx,envelopes,rows[j]["q"],rows[j+1]["q"]),
                            "native side exit route enters fixture or machine clearance")
            else:
                cfg = ctx.getv(part,"fixture_avoidance",{})
                recover = (ctx.getv(cfg,"recover_cuts",False) and rep["job"]["method"] != "native_ball_uv"
                           and (tool["role"] == "flat" or tool["role"] == "ball"))
                routed = rotary_fixture_route(ctx,part,setup,rep,envelopes,rows,recover)
                rows = routed["trace"]
                rep = ctx.overlay(rep,{"plan":ctx.overlay(rep["plan"],{"fixture_routing":routed["fixture_routing"]})})
        elif len(ctx.getv(part["machine"],"fixture_clearance_bodies",[])) > 0:
            setup = ctx.lookup(part["setups"],rep["setup"])
            tool = ctx.lookup(part["tools"],rep["tool"])
            envelopes = rotary_envelopes(ctx,part,setup,tool)
            for j in ctx.steps(len(rows)-1):
                require(not scene_component_hit(ctx,envelopes,rows[j]["q"],rows[j+1]["q"]),"scene fixture intersects configured machine component")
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
            mode = rep["plan"]["coordinates"]
            if turning_model(part["machine"]["model"]) or rotary_fixture_mode(mode):
                setup = ctx.lookup(part["setups"],rep["setup"])
                tool = ctx.lookup(part["tools"],rep["tool"])
                envelopes = rotary_envelopes(ctx,part,setup,tool)
                if turning_model(part["machine"]["model"]):
                    spin = chuck_spinning_envelopes(ctx,envelopes)
                    require(not rotary_fixture_hit(ctx,spin,row["q"],row["q"]),"NC readback park enters chuck fixture clearance")
                    if mode != "XYZC":
                        envelopes = spin
            elif len(ctx.getv(part["machine"],"fixture_clearance_bodies",[])) > 0:
                setup = ctx.lookup(part["setups"],rep["setup"])
                tool = ctx.lookup(part["tools"],rep["tool"])
                envelopes = ctx.overlay(rotary_envelopes(ctx,part,setup,tool),{"tool":[]})
        if envelopes != None:
            pad = ctx.getv(row,"rtcp_tolerance_mm",0)
            current = ctx.overlay(envelopes,{"path_tolerance_mm":pad}) if pad > 0 else envelopes
            require(not rotary_fixture_hit(ctx,current,last,row["q"]),"NC readback enters rotary fixture clearance")
        last = row["q"]
    return True
