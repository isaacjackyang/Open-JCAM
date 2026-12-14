"""Conservative projection of material columns into a fixed-axis rest grid."""

from math import ceil, floor
from .recipes import require
from .regions import dot3, local_point


def transfer_basis(ctx, source, destination):
    base = source["model_axes"]
    rows = []
    for i in ctx.steps(3):
        r = destination["model_axes"][i]
        rows.append([dot3(r, base[0]), dot3(r, base[1]), dot3(r, base[2])])
    return rows


def transfer_cross(a, b):
    return [a[1]*b[2] - a[2]*b[1], a[2]*b[0] - a[0]*b[2], a[0]*b[1] - a[1]*b[0]]


def transfer_inverse(ctx, matrix):
    a = transfer_cross(matrix[1], matrix[2])
    b = transfer_cross(matrix[2], matrix[0])
    c = transfer_cross(matrix[0], matrix[1])
    determinant = dot3(a, matrix[0])
    require(determinant > 0.999, "invalid stock transfer frame")
    inverse = []
    for i in ctx.steps(3):
        inverse.append([a[i] / determinant, b[i] / determinant, c[i] / determinant])
    return inverse


def transfer_point(p, matrix, offset):
    return [dot3(p, matrix[0]) + offset[0], dot3(p, matrix[1]) + offset[1], dot3(p, matrix[2]) + offset[2]]


def transfer_bounds(ctx, lo, hi, matrix, offset):
    mins = []
    maxs = []
    for k in ctx.steps(3):
        v = matrix[k]
        center = (dot3(v, lo) + dot3(v, hi)) / 2 + offset[k]
        radius = (abs(v[0]) * (hi[0]-lo[0]) + abs(v[1]) * (hi[1]-lo[1]) + abs(v[2]) * (hi[2]-lo[2])) / 2
        mins.append(center - radius)
        maxs.append(center + radius)
    return [mins, maxs]


def clip_column_plane(ctx, poly, axis, edge, sign):
    clipped = []
    for i in ctx.steps(len(poly)):
        a = poly[i - 1]
        b = poly[i]
        start = sign * (a[axis] - edge)
        end = sign * (b[axis] - edge)
        if (start < 0) != (end < 0):
            t = start / (start - end)
            clipped.append([a[0] + t*(b[0]-a[0]), a[1] + t*(b[1]-a[1]), a[2] + t*(b[2]-a[2])])
        if end >= 0:
            clipped.append(b)
    return clipped


def clipped_column_top(ctx, poly, lo, hi, highest):
    poly = clip_column_plane(ctx, poly, 0, lo[0], 1)
    poly = clip_column_plane(ctx, poly, 0, hi[0], -1)
    poly = clip_column_plane(ctx, poly, 1, lo[1], 1)
    poly = clip_column_plane(ctx, poly, 1, hi[1], -1)
    for k in ctx.steps(len(poly)):
        highest = max(highest, poly[k][2])
    return highest


def prism_column_top(ctx, box, matrix, offset, low, high, largest, parallel):
    x = box[0]
    y = box[1]
    d = box[2]
    bottom = box[3]
    top = box[4]
    a = transfer_point([x, y, top], matrix, offset)
    b = transfer_point([x+d, y, top], matrix, offset)
    c = transfer_point([x+d, y+d, top], matrix, offset)
    e = transfer_point([x, y+d, top], matrix, offset)
    largest = clipped_column_top(ctx, [a, b, c, e], low, high, largest)
    if parallel:
        return largest
    f = transfer_point([x, y, bottom], matrix, offset)
    g = transfer_point([x+d, y, bottom], matrix, offset)
    h = transfer_point([x+d, y+d, bottom], matrix, offset)
    j = transfer_point([x, y+d, bottom], matrix, offset)
    # The top of a clipped prism is attained on an original prism face.
    largest = clipped_column_top(ctx, [f, g, h, j], low, high, largest)
    largest = clipped_column_top(ctx, [a, b, g, f], low, high, largest)
    largest = clipped_column_top(ctx, [b, c, h, g], low, high, largest)
    largest = clipped_column_top(ctx, [c, e, j, h], low, high, largest)
    return clipped_column_top(ctx, [e, a, f, j], low, high, largest)


def transfer_upper(z, bottom):
    # Round toward remaining material and keep the empty-cell sentinel exact.
    return min(0, ceil(z * 1000) / 1000) if z > bottom else bottom


def resample_stock_grid(ctx, source, destination, stock, target, sp, dp, source_floor):
    matrix = transfer_basis(ctx, source, destination)
    offset = local_point(source["model_origin_mm"], destination)
    parallel = abs(matrix[2][2] - 1) < 1e-9 and abs(matrix[2][0]) + abs(matrix[2][1]) + abs(matrix[0][2]) + abs(matrix[1][2]) < 1e-9
    require(parallel or source_floor != None, "tilted stock transfer requires a source stock bottom")
    if parallel:
        matrix = [[matrix[0][0], matrix[0][1], 0], [matrix[1][0], matrix[1][1], 0], [0, 0, 1]]
    width = len(stock[0])
    height = len(stock)
    deepest = 0
    highest = -10000
    for y in ctx.steps(height):
        previous = stock[y]
        ideal = target[y]
        for x in ctx.steps(width):
            deepest = min(deepest, previous[x], ideal[x])
            highest = max(highest, previous[x], ideal[x])
    bottom = deepest if source_floor == None else source_floor
    require(bottom <= deepest + 1e-9, "source stock bottom is above a source grid height")
    bottom = min(bottom, deepest)
    # The legacy grid omits its thickness. In parallel frames it affects only the padding height.
    src_low = [0, 0, bottom]
    src_high = [width*sp, height*sp, highest]
    bounds = transfer_bounds(ctx, src_low, src_high, matrix, offset)
    lo = bounds[0]
    hi = bounds[1]
    require(min(lo[0], lo[1]) >= -1e-8, "destination origin must be below the stock footprint in setup XY")
    require(hi[2] <= 1e-8, "destination stock top is above setup Z zero")
    require(lo[2] >= -10000, "reprojected stock lies below the supported depth")
    nx = max(2, ceil(hi[0] / dp - 1e-10))
    ny = max(2, ceil(hi[1] / dp - 1e-10))
    require(max(nx, ny) <= 48, "reprojected stock grid exceeds 48 cells per side; use a larger spacing")
    inverse = transfer_inverse(ctx, matrix)
    back = [-dot3(inverse[0], offset), -dot3(inverse[1], offset), -dot3(inverse[2], offset)]
    new_stock = []
    new_target = []
    visits = 0
    for j in ctx.steps(ny):
        stock_row = []
        target_row = []
        for i in ctx.steps(nx):
            low = [i*dp - 1e-9, j*dp - 1e-9, lo[2]]
            high = [(i+1)*dp + 1e-9, (j+1)*dp + 1e-9, hi[2]]
            back_bounds = transfer_bounds(ctx, low, high, inverse, back)
            first_x = max(0, floor(back_bounds[0][0] / sp - 1e-9))
            last_x = min(width, ceil(back_bounds[1][0] / sp + 1e-9))
            first_y = max(0, floor(back_bounds[0][1] / sp - 1e-9))
            last_y = min(height, ceil(back_bounds[1][1] / sp + 1e-9))
            columns = max(0, last_x - first_x)
            rows = max(0, last_y - first_y)
            visits = visits + rows * columns
            require(visits <= (90000 if parallel else 20000), "stock transfer intersection budget exceeded")
            sz = lo[2]
            tz = lo[2]
            for iy in ctx.steps(rows):
                y = first_y + iy
                srow = stock[y]
                trow = target[y]
                for ix in ctx.steps(columns):
                    x = first_x + ix
                    st = srow[x]
                    tt = trow[x]
                    if source_floor == None or st > bottom:
                        sz = prism_column_top(ctx, [x*sp, y*sp, sp, bottom, st], matrix, offset, low, high, sz, parallel)
                    if source_floor == None or tt > bottom:
                        tz = prism_column_top(ctx, [x*sp, y*sp, sp, bottom, tt], matrix, offset, low, high, tz, parallel)
            stock_row.append(transfer_upper(max(sz, tz), lo[2]))
            target_row.append(transfer_upper(tz, lo[2]))
        new_stock.append(stock_row)
        new_target.append(target_row)
    return {"stock_grid": new_stock, "top": new_target, "bottom_mm": lo[2] if source_floor != None else None}
