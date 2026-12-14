"""Automatic rest-material corner cleanup on a triangle mesh.

The previous (reference) ball and the current ball are both dropped onto the
mesh on a regular XY grid. The surface each ball can actually leave behind is
the lower envelope of its spheres. Where the reference envelope stays above
the current envelope by more than ``rest_min``, material remains in a corner
that the current tool can still remove.

``rest_mode`` chooses the toolpath:

* ``pencil``: one pass along each detected corner (hyperMILL 一刀清角).
* ``multi``: parallel passes in X and Y over the whole rest band (多刀清角).

The Rust core (rust/src/rest_corner.rs) implements the same steps.
"""

import math
from . import surface

NODE_LIMIT = 250000
CONTACT_LIMIT = 30000000
MOVE_LIMIT = 40000
OFFSETS = sorted(
    [
        (dj, di)
        for dj in range(-2, 3)
        for di in range(-2, 3)
        if (dj or di) and dj * dj + di * di <= 6
    ],
    key=lambda o: (o[0] * o[0] + o[1] * o[1], o[0], o[1]),
)


class Field:
    """Ball drop heights on the mesh, with a facet bucket index."""

    def __init__(self, mesh, lo, size, allow):
        self.mesh = mesh
        self.lo = lo
        self.size = size
        self.allow = allow
        self.count = 0
        self.bins = {}
        self.boxes = []
        for n, f in enumerate(mesh):
            box = [
                min(q[0] for q in f),
                max(q[0] for q in f),
                min(q[1] for q in f),
                max(q[1] for q in f),
            ]
            self.boxes.append(box)
            for bj in range(self.cell(box[2], 1), self.cell(box[3], 1) + 1):
                for bi in range(self.cell(box[0], 0), self.cell(box[1], 0) + 1):
                    self.bins.setdefault((bi, bj), []).append(n)

    def cell(self, v, k):
        return math.floor((v - self.lo[k]) / self.size)

    def tip(self, x, y, r):
        reach = r + self.allow + 0.001
        bi = self.cell(x, 0)
        bj = self.cell(y, 1)
        best = -math.inf
        for oj in (-1, 0, 1):
            for oi in (-1, 0, 1):
                for n in self.bins.get((bi + oi, bj + oj), ()):
                    box = self.boxes[n]
                    if (
                        box[0] > x + reach
                        or box[1] < x - reach
                        or box[2] > y + reach
                        or box[3] < y - reach
                    ):
                        continue
                    self.count += 1
                    if self.count > CONTACT_LIMIT:
                        raise ValueError("rest detection workload exceeds budget")
                    best = max(best, surface.contact(x, y, self.mesh[n], reach))
        if best == -math.inf:
            return None
        return best - r


def disk(r, g):
    """Grid offsets within a ball radius and the sphere depth at each one."""
    n = math.floor(r / g)
    out = []
    for dj in range(-n, n + 1):
        for di in range(-n, n + 1):
            d2 = (di * g) * (di * g) + (dj * g) * (dj * g)
            if d2 <= r * r:
                out.append((dj, di, math.sqrt(r * r - d2)))
    return out


def envelope(tips, i, j, r, offsets):
    """Lowest point that any placed ball sphere reaches above node (i, j)."""
    ny = len(tips)
    nx = len(tips[0])
    best = math.inf
    for dj, di, h in offsets:
        jj = j + dj
        ii = i + di
        if jj < 0 or jj >= ny or ii < 0 or ii >= nx:
            continue
        t = tips[jj][ii]
        if t is None:
            continue
        best = min(best, t + r - h)
    return best


def runs(flags):
    """Index ranges of consecutive true values."""
    out = []
    start = -1
    for k, v in enumerate(flags):
        if v and start < 0:
            start = k
        if not v and start >= 0:
            out.append((start, k - 1))
            start = -1
    if start >= 0:
        out.append((start, len(flags) - 1))
    return out


def refine(field, a, b, r, depth, out):
    """Insert exact ball heights where a straight chord would gouge."""
    m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
    z = field.tip(m[0], m[1], r)
    if z is None or depth >= 4 or z <= (a[2] + b[2]) / 2 + 0.001:
        return
    m.append(z)
    refine(field, a, m, r, depth + 1, out)
    out.append(m)
    refine(field, m, b, r, depth + 1, out)


def inside_turn(tips, i, j, pitch):
    # A uniform allowance reduction also leaves stock on planes. Restrict
    # same-tool cleanup to concave turns in the reachable tip surface.
    z = tips[j][i]
    for dj, di in ((0, 1), (1, 0), (1, 1), (1, -1)):
        if j < dj or j+dj >= len(tips) or i < abs(di) or i+abs(di) >= len(tips[0]):
            continue
        a, b = tips[j-dj][i-di], tips[j+dj][i+di]
        if a is None or b is None:
            continue
        distance = pitch * math.hypot(di, dj)
        if math.atan2(a-z, distance) + math.atan2(b-z, distance) > 0.15:
            return True
    return False


def plan(ctx, p):
    mesh = p["surface_mesh"]
    r = p["dia"] / 2
    big = p["previous_dia"] / 2
    allow = p["allow"]
    step = p["surface_step"]
    least = p["rest_min"]
    same = "previous_allow" in p
    extra = p.get("previous_allow", allow) - allow
    if same and (abs(big-r) > 1e-8 or extra <= 0):
        raise ValueError("same-tool cleanup requires equal diameters and a larger previous allowance")
    if not same and big <= r + 0.001:
        raise ValueError("reference tool must be larger than the current tool")
    if step > p["dia"]:
        raise ValueError("mesh stepover exceeds cutter diameter")
    lo = [mesh[0][0][0], mesh[0][0][1]]
    hi = [lo[0], lo[1]]
    top = mesh[0][0][2]
    for f in mesh:
        for q in f:
            lo = [min(lo[0], q[0]), min(lo[1], q[1])]
            hi = [max(hi[0], q[0]), max(hi[1], q[1])]
            top = max(top, q[2])
    g = min(step, r / 2)
    nx = math.ceil((hi[0] - lo[0]) / g) + 1
    ny = math.ceil((hi[1] - lo[1]) / g) + 1
    if nx * ny > NODE_LIMIT:
        raise ValueError("rest detection grid exceeds budget; increase the stepover")
    field = Field(mesh, lo, big + allow + extra + 0.001, allow)
    xs = [lo[0] + i * g for i in range(nx)]
    ys = [lo[1] + j * g for j in range(ny)]
    small = []
    large = []
    for j in range(ny):
        small.append([field.tip(x, ys[j], r) for x in xs])
        # Increase the contact offset, keeping the physical ball radius
        # unchanged for both the tip position and the swept envelope.
        prior = [field.tip(x, ys[j], big + extra) for x in xs]
        large.append([z + extra if z is not None else None for z in prior])
        ctx.progress("rest", j + 1, ny)
    near = disk(r, g)
    far = disk(big, g)
    ref = [[None] * nx for _ in range(ny)]
    nodes = 0
    deepest = 0
    for j in range(ny):
        for i in range(nx):
            if small[j][i] is None or large[j][i] is None:
                continue
            if same and not inside_turn(small, i, j, g):
                continue
            floor = envelope(small, i, j, r, near)
            if large[j][i] - floor <= least:
                continue
            top_of_rest = envelope(large, i, j, big, far)
            if top_of_rest - floor > least:
                ref[j][i] = top_of_rest
                nodes += 1
                deepest = max(deepest, top_of_rest - floor)
    # A node is a tool position when the current ball placed there cuts
    # below the reference envelope somewhere inside its own footprint.
    rest = [[None] * nx for _ in range(ny)]
    for j in range(ny):
        for i in range(nx):
            tip = small[j][i]
            if tip is None:
                continue
            gain = 0
            for dj, di, h in near:
                jj = j + dj
                ii = i + di
                if jj < 0 or jj >= ny or ii < 0 or ii >= nx or ref[jj][ii] is None:
                    continue
                gain = max(gain, ref[jj][ii] - least - (tip + r - h))
            if gain > 0:
                rest[j][i] = gain
    strokes = []
    if p["rest_mode"] == "multi":
        k = max(1, math.floor(step / g + 0.5))
        for axis in range(2):
            lines = range(0, ny, k) if axis == 0 else range(0, nx, k)
            order = 0
            for line in lines:
                if axis == 0:
                    flags = [rest[line][i] is not None for i in range(nx)]
                else:
                    flags = [rest[j][line] is not None for j in range(ny)]
                found = [s for s in runs(flags) if s[1] > s[0]]
                if not found:
                    continue
                if order % 2:
                    found = [(b, a) for a, b in reversed(found)]
                order += 1
                for a, b in found:
                    span = range(a, b + 1) if a <= b else range(a, b - 1, -1)
                    strokes.append(
                        [(line, s) if axis == 0 else (s, line) for s in span]
                    )
    else:
        # Pencil points are crest nodes of the removal depth across X or Y.
        chosen = set()
        for j in range(ny):
            for i in range(nx):
                v = rest[j][i]
                if v is None:
                    continue
                for dj, di in ((0, 1), (1, 0)):
                    # Outside the grid counts as level ground, not as a drop.
                    lo_v = v
                    hi_v = v
                    if j - dj >= 0 and i - di >= 0:
                        lo_v = rest[j - dj][i - di] or 0
                    if j + dj < ny and i + di < nx:
                        hi_v = rest[j + dj][i + di] or 0
                    if v >= lo_v and v >= hi_v and v > min(lo_v, hi_v) + 1e-6:
                        chosen.add((j, i))
        degree = {
            c: sum((c[0] + o[0], c[1] + o[1]) in chosen for o in OFFSETS)
            for c in chosen
        }
        left = set(chosen)
        while left:
            start = min(left, key=lambda c: (degree[c], c[0], c[1]))
            left.discard(start)
            chain = [start]
            while True:
                cur = chain[-1]
                nxt = None
                for o in OFFSETS:
                    c = (cur[0] + o[0], cur[1] + o[1])
                    if c in left:
                        nxt = c
                        break
                if nxt is None:
                    break
                left.discard(nxt)
                chain.append(nxt)
            if len(chain) >= 3:
                strokes.append(chain)
    if not strokes and not same:
        raise ValueError("no rest material above the minimum thickness")
    paths = []
    highest = -math.inf
    count = 0
    for stroke in strokes:
        pts = [[xs[i], ys[j], small[j][i]] for j, i in stroke]
        path = [pts[0]]
        for a, b in zip(pts, pts[1:]):
            refine(field, a, b, r, 0, path)
            path.append(b)
        count += len(path) + 2
        if count > MOVE_LIMIT:
            raise ValueError("operation exceeds cutter location budget")
        highest = max(highest, max(q[2] for q in path))
        paths.append(path)
    safe = max(top + p["safe"] + allow + 0.002, highest + p["safe"])
    for path in paths:
        ctx.move("rapid", path[0][0], path[0][1], safe)
        for n, q in enumerate(path):
            ctx.move("entry" if n == 0 else "cut", q[0], q[1], q[2])
        ctx.move("retract", path[-1][0], path[-1][1], safe)
    return {
        "rest_nodes": nodes,
        "max_rest_mm": deepest,
        "rest_passes": len(paths),
        "detection_grid_mm": g,
        "reference_dia_mm": p["previous_dia"],
    }
