"""Intrinsic, boundary-seeded distance contours on a triangulated machining patch."""

from collections import defaultdict
from heapq import heappop, heappush
from math import ceil, dist, floor, hypot, inf, isfinite, sqrt
from . import recipes, surface


def edge(a, b):
    return (a, b) if a < b else (b, a)


def normal(f):
    a, b, c = f
    u = [b[i] - a[i] for i in range(3)]
    v = [c[i] - a[i] for i in range(3)]
    n = [
        u[1] * v[2] - u[2] * v[1],
        u[2] * v[0] - u[0] * v[2],
        u[0] * v[1] - u[1] * v[0],
    ]
    length = hypot(*n)
    if abs(n[2]) <= max(1e-12, length * 1e-8):
        raise ValueError("vertical or degenerate machining facet")
    return [x / (length if n[2] > 0 else -length) for x in n]


def orient(a, b, p):
    return (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])


class FacetIndex:
    """Static XY bounding boxes shared by overlap and swept-ball queries."""

    def __init__(self, boxes, ids):
        self.bounds = tuple(
            fn(boxes[i][k] for i in ids) for k, fn in enumerate((min, max, min, max))
        )
        self.ids = ids
        self.children = ()
        if len(ids) > 8:
            x, X, y, Y = self.bounds
            a = 0 if X - x >= Y - y else 2
            ids.sort(key=lambda i: (boxes[i][a] + boxes[i][a + 1], i))
            mid = len(ids) // 2
            self.children = (FacetIndex(boxes, ids[:mid]), FacetIndex(boxes, ids[mid:]))
            self.ids = ()

    def query(self, box):
        l, r, b, t = box
        x, X, y, Y = self.bounds
        if x > r or X < l or y > t or Y < b:
            return
        yield from self.ids
        for child in self.children:
            yield from child.query(box)


def validate_patch(mesh, seeds, boxes, index):
    owners = defaultdict(list)
    for fi, f in enumerate(mesh):
        for k in range(3):
            owners[edge(tuple(f[k]), tuple(f[(k + 1) % 3]))].append(fi)
    faces = [[] for _ in mesh]
    degree = defaultdict(int)
    for (a, b), ids in owners.items():
        if len(ids) == 1:
            degree[a] += 1
            degree[b] += 1
        elif len(ids) == 2:
            faces[ids[0]].append(ids[1])
            faces[ids[1]].append(ids[0])
        else:
            raise ValueError("non-manifold mesh edge")
    if any(n != 2 for n in degree.values()):
        raise ValueError("non-manifold boundary")
    seen = {0}
    stack = [0]
    while stack:
        for other in faces[stack.pop()]:
            if other not in seen:
                seen.add(other)
                stack.append(other)
    if len(seen) != len(mesh):
        raise ValueError("machining patch must be edge-connected")
    selected = set()
    for fi, k in seeds:
        fi, k = int(fi), int(k)
        if k > 2:
            raise ValueError("invalid edge index")
        if fi >= len(mesh):
            raise ValueError("unknown seed facet")
        ab = edge(tuple(mesh[fi][k]), tuple(mesh[fi][(k + 1) % 3]))
        if len(owners[ab]) != 1:
            raise ValueError("select boundary edges as seeds")
        selected.add(ab)
    # Separation test on projected convex triangles; shared edges are permitted.
    pairs = 0
    for fi, (left, right, low, high) in enumerate(boxes):
        for fj in index.query(boxes[fi]):
            if fj <= fi:
                continue
            xl, xh, yl, yh = boxes[fj]
            if xl >= right or xh <= left or yl >= high or yh <= low:
                continue
            pairs += 1
            if pairs > 2_000_000:
                raise ValueError("mesh overlap check exceeds budget")
            f, g = mesh[fi], mesh[fj]
            if not any(
                max(
                    orient(t[k], t[(k + 1) % 3], p) * (1 if orient(*t) > 0 else -1)
                    for p in other
                )
                <= 1e-12
                for t, other in [(f, g), (g, f)]
                for k in range(3)
            ):
                raise ValueError("overlapping XY projection")
    return selected


def refine(mesh, n, seeds):
    if len(mesh) * n * n > 60000:
        raise ValueError("subdivision exceeds mesh budget")
    points = []
    tris = []
    fixed = set()
    ids = {}
    vertices = {}
    seed_lines = {}
    for face, f in enumerate(mesh):
        original = [vertices.setdefault(tuple(p), len(vertices)) for p in f]
        local = {}
        flags = [edge(tuple(f[k]), tuple(f[(k + 1) % 3])) in seeds for k in range(3)]
        for i in range(n + 1):
            for j in range(n + 1 - i):
                w = [n - i - j, i, j]
                key = tuple(
                    sorted((v, weight) for v, weight in zip(original, w) if weight)
                )
                if key not in ids:
                    ids[key] = len(points)
                    points.append(
                        [sum(w[h] * f[h][k] for h in range(3)) / n for k in range(3)]
                    )
                idx = ids[key]
                local[i, j] = idx
                if any(flags[k] and w[(k + 2) % 3] == 0 for k in range(3)):
                    fixed.add(idx)
        for k, enabled in enumerate(flags):
            if enabled:
                chain = (
                    [local[t, 0] for t in range(n + 1)],
                    [local[n - t, t] for t in range(n + 1)],
                    [local[0, t] for t in range(n + 1)],
                )[k]
                for a, b in zip(chain, chain[1:]):
                    seed_lines[edge((a, a), (b, b))] = face
        for i in range(n):
            for j in range(n - i):
                tris.append((local[i, j], local[i + 1, j], local[i, j + 1], face))
                if i + j + 1 < n:
                    tris.append(
                        (local[i + 1, j], local[i + 1, j + 1], local[i, j + 1], face)
                    )
    return points, tris, fixed, seed_lines


def arrival(p, a, b, da, db):
    pa = dist(p, a)
    best = da + pa
    if not isfinite(db):
        return best
    pb = dist(p, b)
    ab = dist(a, b)
    best = min(best, db + pb)
    if ab <= 1e-12:
        return best
    slope = (db - da) / ab
    if abs(slope) >= 1:
        return best
    along = (pa * pa + ab * ab - pb * pb) / (2 * ab)
    height = sqrt(max(0, pa * pa - along * along))
    s = along - slope * height / sqrt(1 - slope * slope)
    if 0 < s < ab:
        candidate = da + s * slope + hypot(along - s, height)
        if candidate >= max(da, db) - 1e-10:
            best = min(best, candidate)
    return best


def distances(points, tris, fixed):
    adj = [[] for _ in points]
    for a, b, c, _ in tris:
        adj[a].append((b, c))
        adj[b].append((c, a))
        adj[c].append((a, b))
    d = [inf] * len(points)
    done = set()
    heap = []
    for i in fixed:
        d[i] = 0
        heappush(heap, (0, i))
    while heap:
        _, a = heappop(heap)
        if a in done:
            continue
        done.add(a)
        for u, v in adj[a]:
            for p, b in [(u, v), (v, u)]:
                if p in done:
                    continue
                val = arrival(
                    points[p], points[a], points[b], d[a], d[b] if b in done else inf
                )
                if val < d[p] - 1e-12:
                    d[p] = val
                    heappush(heap, (val, p))
    return d


def contours(points, tris, d, step, seed_lines):
    levels = 1 + floor((max(d) + 1e-9) / step)
    if levels > 4000:
        raise ValueError("too many surface passes")
    groups = [{} for _ in range(levels)]
    groups[0] = seed_lines
    count = len(seed_lines)
    for a, b, c, face in tris:
        nodes = (a, b, c)
        lo = max(1, ceil((min(d[i] for i in nodes) - 1e-9) / step))
        hi = min(levels - 1, floor((max(d[i] for i in nodes) + 1e-9) / step))
        for level in range(lo, hi + 1):
            hits = set()
            z = level * step
            for i, j in [(a, b), (b, c), (c, a)]:
                u, v = d[i] - z, d[j] - z
                if abs(u) <= 1e-9:
                    hits.add((i, i))
                elif abs(v) > 1e-9 and (u < 0) != (v < 0):
                    hits.add(edge(i, j))
            if len(hits) == 2:
                groups[level].setdefault(tuple(sorted(hits)), face)
                count += 1
                if count > 39000:
                    raise ValueError("surface contour budget exceeded")
    for level, segments in enumerate(groups):
        adj = defaultdict(list)
        for u, v in sorted(segments):
            adj[u].append(v)
            adj[v].append(u)

        def locate(key):
            a, b = key
            if a == b:
                return points[a]
            t = (level * step - d[a]) / (d[b] - d[a])
            return [u + t * (v - u) for u, v in zip(points[a], points[b])]

        for start in sorted(adj, key=lambda k: (len(adj[k]) == 2, k)):
            for nxt in adj[start]:
                current = start
                path = []
                while edge(current, nxt) in segments:
                    path.append(
                        (locate(current), locate(nxt), segments.pop(edge(current, nxt)))
                    )
                    current = nxt
                    if len(adj[current]) != 2:
                        break
                    nxt = next(
                        (v for v in adj[current] if edge(current, v) in segments),
                        current,
                    )
                if path:
                    yield level * step, path


def plan(ctx, p):
    full = p["surface_mesh"]
    mesh = full
    if "drive_facets" in p:
        ids = [int(i) for i in p["drive_facets"]]
        if ids != sorted(set(ids)) or ids[-1] >= len(full):
            raise ValueError("invalid surface facet selection")
        mesh = [full[i] for i in ids]
    step = p["surface_step"]
    r = p["dia"] / 2
    reach = r + p["allow"] + 0.001
    normals = [normal(f) for f in mesh]
    boxes = [
        (
            min(q[0] for q in f),
            max(q[0] for q in f),
            min(q[1] for q in f),
            max(q[1] for q in f),
        )
        for f in mesh
    ]
    index = FacetIndex(boxes, list(range(len(mesh))))
    seeds = validate_patch(mesh, p["seed_edges"], boxes, index)
    pts, tris, fixed, seed_lines = refine(mesh, int(p["subdivisions"]), seeds)
    ds = distances(pts, tris, fixed)
    # The drive patch defines distances, but neighbouring walls and floors
    # must still constrain the entire swept ball, including between tips.
    if full is not mesh:
        boxes = [(min(v[0] for v in f), max(v[0] for v in f),
                  min(v[1] for v in f), max(v[1] for v in f)) for f in full]
        index = FacetIndex(boxes, list(range(len(full))))
    safe = max(q[2] for f in full for q in f) + p["allow"] + p["safe"]
    strokes = []
    max_lift = 0
    for offset, segments in contours(pts, tris, ds, step, seed_lines):
        path = []
        contact = [segments[0][0]]
        for a, b, fi in segments:
            contact.append(b)
            for q in [a, b]:
                tip = [
                    q[k] + reach * normals[fi][k] - (r if k == 2 else 0)
                    for k in range(3)
                ]
                if not path or dist(path[-1], tip) > 1e-10:
                    path.append(tip)
        if len(path) < 2:
            continue
        lift = [0.0] * len(path)
        for i, (a, b) in enumerate(zip(path, path[1:])):
            box = (
                min(a[0], b[0]) - reach,
                max(a[0], b[0]) + reach,
                min(a[1], b[1]) - reach,
                max(a[1], b[1]) + reach,
            )
            dx = [v - u for u, v in zip(a, b)]
            for face in index.query(box):
                ctx.spend(1)
                f = full[face]
                xl, xh, yl, yh = boxes[face]
                if (
                    xl > max(a[0], b[0]) + reach
                    or xh < min(a[0], b[0]) - reach
                    or yl > max(a[1], b[1]) + reach
                    or yh < min(a[1], b[1]) - reach
                ):
                    continue
                ctx.spend(8)
                h = (
                    max(
                        surface.contact(a[0], a[1], t, reach)
                        for t in surface.prism_faces(f, dx)
                    )
                    - r
                    - a[2]
                )
                lift[i] = max(lift[i], h)
                lift[i + 1] = max(lift[i + 1], h)
        for tip, h in zip(path, lift):
            tip[2] += h
        max_lift = max(max_lift, max(lift))
        safe = max(safe, max(q[2] for q in path) + p["safe"])
        recipes.stroke(ctx, path, safe)
        strokes.append({"offset_mm": offset, "contact_mm": contact})
    if not strokes:
        raise ValueError("no surface contour found")
    for m in ctx.moves:
        if m["kind"] in ("rapid", "retract"):
            m["xyz"][2] = safe
    return {
        "surface_passes": strokes,
        "nc_margin_mm": 0.001,
        "max_ball_lift_mm": max_lift,
        "refined_triangles": len(tris),
        "max_distance_mesh_edge_mm": max(
            dist(f[k], f[(k + 1) % 3]) for f in mesh for k in range(3)
        )
        / int(p["subdivisions"]),
    }
