"""Omit native ball cutting only when the stock and replacement link both clear."""

from math import ceil, floor, hypot, radians, sqrt

from .fixtures import envelope_corners
from .flow_recipes import add_axis, check_twin_from
from .recipes import require
from .regions import dot3, local_point
from .replay_geometry import stock_transform
from .rotary_fixtures import (
    rotary_anchor, rotary_box_body, rotary_envelopes, rotary_fixture_hit,
    rotary_route_height, rotary_stock_body,
)


def packed_stock_hit(ctx, stock, lo, hi):
    packed = stock["occupied"]
    if len(packed) == 0:
        return False
    lower = stock["bounds_mm"][0]
    upper = stock["bounds_mm"][1]
    shape = stock["shape"]
    begin = []
    end = []
    for i in ctx.steps(3):
        pitch = (upper[i] - lower[i]) / shape[i]
        a = max(0, floor((lo[i] - lower[i]) / pitch))
        b = min(shape[i], ceil((hi[i] - lower[i]) / pitch))
        if a >= b:
            return False
        begin.append(a)
        end.append(b)
    for z in ctx.steps(end[2] - begin[2]):
        for y in ctx.steps(end[1] - begin[1]):
            base = ((begin[2]+z)*shape[1] + begin[1]+y)*shape[0]
            first = base+begin[0]
            left = 0
            right = len(packed)
            while left < right:
                mid = (left+right)//2
                if packed[mid] <= first:
                    left = mid+1
                else:
                    right = mid
            if left % 2 == 1 or (left < len(packed) and packed[left] < base+end[0]):
                return True
    return False


def rotary_voxel_vertical_clear(ctx, snapshot, setup, envelopes, a, b):
    origin = setup["origin_mm"]
    pivot = envelopes["pivot"]
    q = [a[0]-origin[0],a[1]-origin[1],a[2]-origin[2],a[3],a[4]]
    matrix = stock_transform(ctx,setup,snapshot,q,pivot)
    dz = b[2]-a[2]
    arm = hypot(hypot(a[0]-pivot[0],a[1]-pivot[1]),max(abs(a[2]-pivot[2]),abs(b[2]-pivot[2])))
    bodies = envelopes["tool"]
    for i in ctx.steps(len(bodies)):
        body = bodies[i]
        span = body["max_mm"]
        reach = hypot(hypot(span[0],span[1]),span[2])
        pad = 0.000001 + (arm+reach)*0.000000002
        low = []
        high = []
        for j in ctx.steps(3):
            row = matrix[j]
            offset = dot3(row,q)+row[3]
            drift = row[2]*dz
            lo = offset+min(0,drift)-pad
            hi = offset+max(0,drift)+pad
            for k in ctx.steps(3):
                left = row[k]*body["min_mm"][k]
                right = row[k]*span[k]
                lo = lo+min(left,right)
                hi = hi+max(left,right)
            low.append(lo)
            high.append(hi)
        if packed_stock_hit(ctx,snapshot,low,high):
            return False
    return True


def native_stock_hit(ctx, snapshot, setup, tool, pivot, a, b):
    if len(snapshot["occupied"]) == 0:
        return False
    origin = setup["origin_mm"]
    local_pivot = [pivot[0]-origin[0],pivot[1]-origin[1],pivot[2]-origin[2]]
    arm_a = hypot(hypot(a[0]-local_pivot[0],a[1]-local_pivot[1]),a[2]-local_pivot[2])
    arm_b = hypot(hypot(b[0]-local_pivot[0],b[1]-local_pivot[1]),b[2]-local_pivot[2])
    radius = tool["diameter_mm"]/2
    flute = tool["flute_mm"]
    arm = max(arm_a,arm_b) + max(flute,2*radius)+radius
    travel = hypot(hypot(b[0]-a[0],b[1]-a[1]),b[2]-a[2])
    rotation = radians(abs(b[3]-a[3])+abs(b[4]-a[4]))
    # Enclose the entire joint-linear span, even when both endpoints clear.
    pad = (travel+rotation*arm)/2 + 0.000001 + arm*0.000000002
    mid = [(a[0]+b[0])/2,(a[1]+b[1])/2,(a[2]+b[2])/2,(a[3]+b[3])/2,(a[4]+b[4])/2]
    matrix = stock_transform(ctx,setup,snapshot,mid,pivot)
    lo = []
    hi = []
    for k in ctx.steps(3):
        axis = matrix[k][2]
        tip = dot3(matrix[k],mid)+matrix[k][3]
        center = tip+axis*radius
        end = tip+axis*flute
        radial = radius*sqrt(max(0,1-axis*axis))
        lo.append(min(center-radius,end-radial)-pad)
        hi.append(max(center+radius,end+radial)+pad)
    return packed_stock_hit(ctx,snapshot,lo,hi)


def native_rest_cad_body(ctx, part, setup, report, envelopes):
    cad = part["cad"]
    source = report["job"]["parameters"]["native_source"]
    rest = ctx.getv(source,"rest_axial",{})
    bounds = ctx.getv(rest,"bounds_mm",ctx.getv(source,"cavity_bounds_mm",[]))
    margin = 0
    if len(bounds) == 0:
        lo = [1e20,1e20,1e20]
        hi = [-1e20,-1e20,-1e20]
        faces = cad["faces"]
        for i in ctx.steps(len(faces)):
            tris = faces[i]["triangles_mm"]
            for j in ctx.steps(len(tris)):
                for k in ctx.steps(3):
                    p = local_point(tris[j][k],setup)
                    lo = [min(lo[0],p[0]),min(lo[1],p[1]),min(lo[2],p[2])]
                    hi = [max(hi[0],p[0]),max(hi[1],p[1]),max(hi[2],p[2])]
        bounds = [lo,hi]
        margin = cad["deflection_mm"]
    return rotary_box_body(ctx,setup,envelope_corners(ctx,bounds[0],bounds[1]),envelopes["frame"],
                           envelopes["layout"],margin,envelopes["pivot"])


def rest_absolute_q(q, origin):
    return [q[0]+origin[0],q[1]+origin[1],q[2]+origin[2],q[3],q[4]]


def rest_test_row(report, q, kind):
    return {"op":report["id"],"tool":report["tool"],"kind":kind,"q":q,"source":-1}


def axial_stock_hit(ctx, snapshot, tool, matrix, q, lift, margin):
    if len(snapshot["occupied"]) == 0:
        return False
    r = tool["diameter_mm"]/2
    stickout = tool["stickout_mm"]
    bands = [[r,r,r], [r,stickout,r],
             [stickout,stickout+tool["holder_length_mm"],tool["holder_diameter_mm"]/2]]
    # Limit excess AABB around a lift oblique to the stock grid. Each piece
    # encloses a continuous axial sweep, including the spherical cutter tip.
    count = max(1,min(128,ceil(lift/max(0.5,r))))
    for j in ctx.steps(count):
        start = lift*j/count
        end = lift*(j+1)/count
        for i in ctx.steps(len(bands)):
            band = bands[i]
            lo = []
            hi = []
            for k in ctx.steps(3):
                axis = matrix[k][2]
                tip = dot3(matrix[k],q)+matrix[k][3]
                a = tip+(band[0]+start)*axis
                b = tip+(band[1]+end)*axis
                radial = band[2] if i == 0 else band[2]*sqrt(max(0,1-axis*axis))
                lo.append(min(a,b)-radial-margin)
                hi.append(max(a,b)+radial+margin)
            if packed_stock_hit(ctx,snapshot,lo,hi):
                return True
    return False


def native_link_stock_hit(ctx, snapshot, setup, tool, pivot, a, b, path_tolerance):
    origin = setup["origin_mm"]
    reach = tool["stickout_mm"]+tool["holder_length_mm"]+tool["holder_diameter_mm"]/2
    arm = 0
    mid = []
    for k in ctx.steps(3):
        arm = arm+max(abs(a[k]+origin[k]-pivot[k]),abs(b[k]+origin[k]-pivot[k]))**2
    for k in ctx.steps(5):
        mid.append((a[k]+b[k])/2)
    arm = sqrt(arm)+reach
    linear = hypot(hypot(b[0]-a[0],b[1]-a[1]),b[2]-a[2])
    turn = radians(abs(b[3]-a[3])+abs(b[4]-a[4]))
    # The cutter assembly at the midpoint, padded to cover the whole joint span.
    margin = (linear+arm*turn)/2+0.000001+arm*0.000000002+path_tolerance
    return axial_stock_hit(ctx,snapshot,tool,stock_transform(ctx,setup,snapshot,mid,pivot),mid,0,margin)


def verify_native_link_stock(ctx, part, setup, tool, plan, snapshot):
    require(snapshot != None,"native side exits require verified remaining stock or imported milling stock")
    if len(snapshot["occupied"]) == 0:
        return True
    machine = part["machine"]
    p = machine["park"]
    origin = setup["origin_mm"]
    parked = [p[0]-origin[0],p[1]-origin[1],p[2]-origin[2],p[3],p[4]]
    pivot = machine["pivot_mm"]
    samples = plan["samples"]
    last = parked
    for i in ctx.steps(len(samples)+3):
        check = True
        if i == 0 or i == len(samples)+1:
            path_point = samples[0]["xyzac"] if i == 0 else samples[len(samples)-1]["xyzac"]
            q = add_axis(path_point,2,parked[2])
        elif i == len(samples)+2:
            q = parked
        else:
            sample = samples[i-1]
            q = sample["xyzac"]
            check = plan["moves"][sample["pose"]]["kind"] != "cut"
        if check:
            require(not native_link_stock_hit(ctx,snapshot,setup,tool,pivot,last,q,0),
                    "native side exit intersects remaining stock; clear the access channel first")
        last = q
    return True


def verify_native_rtcp_links(ctx, part, reports, trace):
    machine = part["machine"]
    previous_reports = []
    snapshot = None
    for i in ctx.steps(len(trace)):
        row = trace[i]
        if row["kind"] == "begin":
            report = ctx.lookup(reports,row["op"])
            snapshot = None
            job = report["job"]
            source = ctx.getv(job["parameters"],"native_source",{})
            if len(ctx.getv(source,"access_links",[])) > 0:
                op = ctx.lookup(part["operations"],row["op"])
                if ctx.getv(op,"voxel_rest_source","imported") == "in_process":
                    snapshot = ctx.milling_stock_before(part,previous_reports,True)
                else:
                    snapshot = part["milling_stock"]
                setup = ctx.lookup(part["setups"],report["setup"])
                tool = ctx.lookup(part["tools"],row["tool"])
                origin = setup["origin_mm"]
            previous_reports.append(report)
        elif snapshot != None and len(snapshot["occupied"]) > 0 and row["kind"] != "cut":
            a = trace[i-1]["q"]
            b = row["q"]
            start = [a[0]-origin[0],a[1]-origin[1],a[2]-origin[2],a[3],a[4]]
            stop = [b[0]-origin[0],b[1]-origin[1],b[2]-origin[2],b[3],b[4]]
            require(not native_link_stock_hit(ctx,snapshot,setup,tool,machine["pivot_mm"],start,stop,
                                             ctx.getv(row,"rtcp_tolerance_mm",0)),
                    "RTCP native side exit intersects remaining stock")
    return True


def native_rest_link(ctx, part, setup, report, stock, envelopes, first, last, axial):
    origin = setup["origin_mm"]
    a = rest_absolute_q(first["xyzac"],origin)
    b = rest_absolute_q(last["xyzac"],origin)
    a_row = rest_test_row(report,a,"rapid")
    b_row = rest_test_row(report,b,"rapid")
    if axial == None and (not rotary_anchor(ctx,a_row,stock,envelopes) or not rotary_anchor(ctx,b_row,stock,envelopes)):
        return None
    height = rotary_route_height(ctx,a,b,stock,envelopes,max(a[2],b[2]))
    if height > part["machine"]["limits"][2][1]-0.000001:
        return None
    u = add_axis(a,2,height)
    v = add_axis(b,2,height)
    vertical = envelopes
    if axial != None:
        vertical = axial["base"]
        snapshot = axial["snapshot"]
        tool = axial["tool"]
        pivot = envelopes["pivot"]
        dz = max(abs(a[2]-pivot[2]),abs(b[2]-pivot[2]),abs(height-pivot[2]))
        arm = max(hypot(hypot(a[0]-pivot[0],a[1]-pivot[1]),dz),
                  hypot(hypot(b[0]-pivot[0],b[1]-pivot[1]),dz))
        margin = 0.000001 + (arm+tool["stickout_mm"]+tool["holder_length_mm"]+tool["holder_diameter_mm"])*0.000000002
        at_first = stock_transform(ctx,setup,snapshot,first["xyzac"],pivot)
        at_last = stock_transform(ctx,setup,snapshot,last["xyzac"],pivot)
        if (axial_stock_hit(ctx,snapshot,tool,at_first,first["xyzac"],height-a[2],margin)
                or axial_stock_hit(ctx,snapshot,tool,at_last,last["xyzac"],height-b[2],margin)):
            return None
    if rotary_fixture_hit(ctx,vertical,a,u) or rotary_fixture_hit(ctx,envelopes,u,v) or rotary_fixture_hit(ctx,vertical,v,b):
        return None
    audit = check_twin_from(ctx,part,[report],[rest_test_row(report,a,"begin"),rest_test_row(report,u,"retract"),
                              rest_test_row(report,v,"rapid"),b_row],a)
    if len(audit["issues"]) > 0:
        return None
    link = []
    local_height = height-origin[2]
    if a != u:
        link.append({"pose":first["pose"],"xyzac":add_axis(first["xyzac"],2,local_height),"kind":"retract"})
    if u != v:
        start = add_axis(first["xyzac"],2,local_height)
        end = add_axis(last["xyzac"],2,local_height)
        step = ctx.getv(report["job"],"max_rotary_step_deg",45)
        count = max(1,ceil(max(abs(v[3]-u[3]),abs(v[4]-u[4]))/step))
        for i in ctx.steps(count):
            q = end
            if i+1 < count:
                q = []
                for k in ctx.steps(5):
                    q.append(start[k]+(end[k]-start[k])*(i+1)/count)
            link.append({"pose":last["pose"],"xyzac":q,"kind":"rapid"})
    if v != b:
        link.append(ctx.overlay(last,{"kind":"rapid"}))
    return link


def axial_contact_matches(ctx, setup, pivot, q, certificate):
    if len(certificate) != 6:
        return False
    matrix = stock_transform(ctx,setup,setup,q,pivot)
    for k in ctx.steps(3):
        if (abs(matrix[k][2]-certificate[k+3]) > 0.0000000004
                or abs(dot3(matrix[k],q)+matrix[k][3]-certificate[k]) > 0.00001):
            return False
    return True


def native_rest_spans(ctx, part, setup, report, stock, envelopes, axial, certificates, path, start, stop):
    result = []
    skipped = []
    plan = report["plan"]
    samples = plan["samples"]
    moves = plan["moves"]
    first_pose = samples[start]["pose"]
    while moves[first_pose]["kind"] == "approach":
        first_pose = first_pose+1
    cursor = start
    copy_from = start
    left = -1
    right = -1
    while cursor < stop:
        pose = samples[cursor]["pose"]
        contact = pose-first_pose
        cutting = moves[pose]["kind"] == "entry" or moves[pose]["kind"] == "cut"
        boundary = (cursor == start or not cutting or native_stock_hit(
            ctx,axial["snapshot"],setup,axial["tool"],envelopes["pivot"],samples[cursor-1]["xyzac"],samples[cursor]["xyzac"]))
        if boundary:
            if right > left+1:
                link = native_rest_link(ctx,part,setup,report,stock,envelopes,samples[left],samples[right],axial)
                if link != None:
                    for j in ctx.steps(left+1-copy_from):
                        result.append(samples[copy_from+j])
                    for j in ctx.steps(len(link)):
                        result.append(link[j])
                    skipped.append({"path":path,"from_pose":samples[left]["pose"],"to_pose":samples[right]["pose"],"cut_segments":right-left})
                    copy_from = right+1
            left = -1
            right = -1
        # The final sample of a pose is the exact prepared contact. An
        # interpolated sample within that pose has no axial CAD clearance.
        if (cutting and 0 <= contact < len(certificates) and cursor+1 < stop and samples[cursor+1]["pose"] != pose
                and axial_contact_matches(ctx,setup,envelopes["pivot"],samples[cursor]["xyzac"],certificates[contact])):
            if left < 0:
                left = cursor
            else:
                right = cursor
        cursor = cursor+1
    for j in ctx.steps(stop-copy_from):
        result.append(samples[copy_from+j])
    return {"samples":result,"omitted_spans":skipped}


def native_rest_plan(ctx, part, setup, tool, report, snapshot, source):
    plan = report["plan"]
    moves = plan["moves"]
    samples = plan["samples"]
    pivot = part["machine"]["pivot_mm"]
    result = []
    skipped = []
    spans = []
    candidates = 0
    envelopes = None
    prepared = ctx.getv(report["job"]["parameters"]["native_source"],"rest_axial",None)
    certificates = []
    if prepared != None:
        assembly = prepared["tool"]
        if (tool["stickout_mm"] >= tool["diameter_mm"]/2 and assembly["stickout_mm"] == tool["stickout_mm"]
                and assembly["holder_length_mm"] == tool["holder_length_mm"]
                and assembly["holder_diameter_mm"] == tool["holder_diameter_mm"]):
            certificates = prepared["rows"]
    i = 0
    while i < len(samples):
        path = moves[samples[i]["pose"]]["path"]
        while i < len(samples) and moves[samples[i]["pose"]]["path"] == path and moves[samples[i]["pose"]]["kind"] == "rapid":
            result.append(samples[i])
            i = i+1
        anchor = i-1
        stop = i
        hits = anchor < 0
        while stop < len(samples) and moves[samples[stop]["pose"]]["path"] == path:
            if not hits:
                hits = native_stock_hit(ctx,snapshot,setup,tool,pivot,samples[stop-1]["xyzac"],samples[stop]["xyzac"])
            stop = stop+1
        partial = candidates < len(certificates) and stop > i
        path_index = candidates
        candidates = candidates+1
        link = None
        whole = not hits and anchor >= 0 and stop > i and moves[samples[stop-1]["pose"]]["kind"] == "retract"
        if whole or partial:
            if envelopes == None:
                base = rotary_envelopes(ctx,part,setup,tool)
                cad_body = native_rest_cad_body(ctx,part,setup,report,base)
                bodies = [cad_body]
                for j in ctx.steps(len(base["fixtures"])):
                    bodies.append(base["fixtures"][j])
                envelopes = ctx.overlay(base,{"fixtures":bodies})
                stock = rotary_stock_body(ctx,ctx.overlay(part,{"milling_stock":snapshot}),setup,envelopes)
                axial = {"base":base,"snapshot":snapshot,"tool":tool}
        if whole:
            link = native_rest_link(ctx,part,setup,report,stock,envelopes,samples[anchor],samples[stop-1],None)
        if link != None:
            for j in ctx.steps(len(link)):
                result.append(link[j])
            skipped.append(path)
        elif partial:
            trimmed = native_rest_spans(ctx,part,setup,report,stock,envelopes,axial,certificates[path_index],path,i,stop)
            for j in ctx.steps(len(trimmed["samples"])):
                result.append(trimmed["samples"][j])
            for j in ctx.steps(len(trimmed["omitted_spans"])):
                spans.append(trimmed["omitted_spans"][j])
        else:
            for j in ctx.steps(stop-i):
                result.append(samples[i+j])
        i = stop
    stats = {"mode":"native_ball","source":source,"candidate_passes":candidates,
             "retained_passes":candidates-len(skipped),"omitted_paths":skipped,"omitted_spans":spans}
    return ctx.overlay(report,{"plan":ctx.overlay(plan,{"samples":result,"voxel_rest":stats})})
