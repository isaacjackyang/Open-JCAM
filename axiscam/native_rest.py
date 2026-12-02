"""Omit native ball passes only when the stock and replacement link both clear."""

from math import ceil, floor, hypot, radians, sqrt

from .fixtures import envelope_corners
from .flow_recipes import add_axis, check_twin_from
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
    bounds = ctx.getv(source,"cavity_bounds_mm",[])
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


def native_rest_link(ctx, part, setup, report, stock, envelopes, first, last):
    origin = setup["origin_mm"]
    a = rest_absolute_q(first["xyzac"],origin)
    b = rest_absolute_q(last["xyzac"],origin)
    a_row = rest_test_row(report,a,"rapid")
    b_row = rest_test_row(report,b,"rapid")
    if not rotary_anchor(ctx,a_row,stock,envelopes) or not rotary_anchor(ctx,b_row,stock,envelopes):
        return None
    height = rotary_route_height(ctx,a,b,stock,envelopes,max(a[2],b[2]))
    if height > part["machine"]["limits"][2][1]-0.000001:
        return None
    u = add_axis(a,2,height)
    v = add_axis(b,2,height)
    if rotary_fixture_hit(ctx,envelopes,a,u) or rotary_fixture_hit(ctx,envelopes,u,v) or rotary_fixture_hit(ctx,envelopes,v,b):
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


def native_rest_plan(ctx, part, setup, tool, report, snapshot, source):
    plan = report["plan"]
    moves = plan["moves"]
    samples = plan["samples"]
    pivot = part["machine"]["pivot_mm"]
    result = []
    skipped = []
    candidates = 0
    envelopes = None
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
        candidates = candidates+1
        link = None
        if not hits and anchor >= 0 and stop > i and moves[samples[stop-1]["pose"]]["kind"] == "retract":
            if envelopes == None:
                base = rotary_envelopes(ctx,part,setup,tool)
                cad_body = native_rest_cad_body(ctx,part,setup,report,base)
                bodies = [cad_body]
                for j in ctx.steps(len(base["fixtures"])):
                    bodies.append(base["fixtures"][j])
                envelopes = ctx.overlay(base,{"fixtures":bodies})
                stock = rotary_stock_body(ctx,ctx.overlay(part,{"milling_stock":snapshot}),setup,envelopes)
            link = native_rest_link(ctx,part,setup,report,stock,envelopes,samples[anchor],samples[stop-1])
        if link != None:
            for j in ctx.steps(len(link)):
                result.append(link[j])
            skipped.append(path)
        else:
            for j in ctx.steps(stop-i):
                result.append(samples[i+j])
        i = stop
    stats = {"mode":"native_ball","source":source,"candidate_passes":candidates,
             "retained_passes":candidates-len(skipped),"omitted_paths":skipped}
    return ctx.overlay(report,{"plan":ctx.overlay(plan,{"samples":result,"voxel_rest":stats})})
