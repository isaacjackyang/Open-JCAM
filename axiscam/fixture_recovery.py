"""Keep clear rotary milling feeds between verified fixture rejoin paths."""

from math import ceil

from .flow_recipes import add_axis, check_twin_from, swept_collision
from .rotary_fixtures import rotary_cutting, rotary_fixture_hit, rotary_link, rotary_route_height


def recovery_lift_clear(ctx, part, setup, stock, envelopes, a, b):
    voxels = ctx.getv(part,"milling_stock",None)
    if voxels != None:
        return ctx.rotary_voxel_vertical_clear(voxels,setup,envelopes,a,b)
    bodies = envelopes["tool"]
    for i in ctx.steps(len(bodies)):
        if swept_collision(ctx,bodies[i],stock,a,b,envelopes["pivot"],0,stock["margin_mm"]):
            return False
    return True


def recovery_link(ctx, part, setup, report, stock, env, a, b, minimum, finish):
    start = a["q"]
    stop = b["q"]
    height = rotary_route_height(ctx,start,stop,stock,env,minimum)
    if height > part["machine"]["limits"][2][1]-0.000001:
        return None
    u = add_axis(start,2,height)
    v = add_axis(stop,2,height)
    if (rotary_fixture_hit(ctx,env,start,u) or rotary_fixture_hit(ctx,env,u,v) or rotary_fixture_hit(ctx,env,v,stop)
            or not recovery_lift_clear(ctx,part,setup,stock,env,start,u)
            or not recovery_lift_clear(ctx,part,setup,stock,env,v,stop)):
        return None
    up = rotary_link(ctx,a,u,"retract")
    across = rotary_link(ctx,b,v,"rapid")
    down = ctx.overlay(b,{"link_role":"fixture_avoidance"}) if finish else rotary_link(ctx,b,stop,"rapid")
    audit = check_twin_from(ctx,part,[report],[rotary_link(ctx,a,start,"begin"),up,across,down],start)
    if len(audit["issues"]) > 0:
        return None
    path = []
    if start[2] != height:
        path.append(up)
    if u[0] != v[0] or u[1] != v[1] or u[3] != v[3] or u[4] != v[4]:
        step = ctx.getv(report["job"],"max_rotary_step_deg",45)
        count = max(1,ceil(max(abs(u[3]-v[3]),abs(u[4]-v[4]))/step))
        for i in ctx.steps(count):
            q = v
            if i+1 < count:
                q = []
                for k in ctx.steps(5):
                    q.append(u[k]+(v[k]-u[k])*(i+1)/count)
            path.append(ctx.overlay(across,{"q":q}))
    if stop[2] != height or finish:
        path.append(down)
    return path


def recovered_omissions(ctx, trace, start, stop, retained):
    ranges = []
    keep = 0
    count = 0
    first = -1
    last = -1
    for j in ctx.steps(stop-start):
        i = start+j+1
        row = trace[i]
        used = keep < len(retained) and retained[keep] == i
        if used:
            keep = keep+1
        if used or not rotary_cutting(row):
            if count > 0:
                ranges.append({"first_source":first,"last_source":last,"feed_spans":count})
                count = 0
        else:
            if count == 0:
                first = row["source"]
            last = row["source"]
            count = count+1
    if count > 0:
        ranges.append({"first_source":first,"last_source":last,"feed_spans":count})
    return ranges


def recover_rotary_cuts(ctx, part, setup, report, stock, env, trace, hits, start, stop, minimum):
    result = []
    retained = []
    from_row = trace[start]
    finish = trace[stop]
    closing = []
    lifts = 0
    i = start+1
    while i < stop:
        if rotary_cutting(trace[i]) and hits[i] == hits[i-1]:
            # Keep original feed spans in consecutive collision-free runs.
            first = i-1
            while i < stop and rotary_cutting(trace[i]) and hits[i] == hits[i-1]:
                i = i+1
            last = i-1
            into = None
            while first < last and into == None:
                into = recovery_link(ctx,part,setup,report,stock,env,from_row,trace[first],minimum,False)
                if into == None:
                    first = first+1
            out = None
            while into != None and last > first and out == None:
                out = recovery_link(ctx,part,setup,report,stock,env,trace[last],finish,minimum,True)
                if out == None:
                    last = last-1
            if out != None:
                for j in ctx.steps(len(into)):
                    result.append(into[j])
                for j in ctx.steps(last-first):
                    k = first+j+1
                    retained.append(k)
                    result.append(trace[k])
                lifts = lifts+(1 if len(into) > 0 else 0)
                from_row = trace[last]
                closing = out
        else:
            i = i+1
    if len(retained) == 0:
        return None
    for j in ctx.steps(len(closing)):
        result.append(closing[j])
    return {"trace":result,"retained":len(retained),"lifts":lifts+1,
            "skipped_ranges":recovered_omissions(ctx,trace,start,stop,retained)}
