"""Dependency-free virtual-table geometry shared with the native CAD worker."""

import math


def equivalents(angle, bounds):
    lo, hi = bounds
    return (
        angle + 360 * k
        for k in range(
            math.ceil((lo - angle - 1e-8) / 360),
            math.floor((hi - angle + 1e-8) / 360) + 1,
        )
    )


def forward_vector(a, c):
    sa, ca = math.sin(a), math.cos(a)
    return [sa * math.sin(c), sa * math.cos(c), ca]


def interpolate_pose(start, end, angle, t, center_offset):
    p, d0 = start
    q, axis = end
    tip = [u + (v - u) * t for u, v in zip(p, q)]
    if angle < 1e-7:
        blended = [u + t * (v - u) for u, v in zip(d0, axis)]
        length = math.hypot(*blended)
        direction = [v / length for v in blended]
    else:
        left = math.sin((1 - t) * angle) / math.sin(angle)
        right = math.sin(t * angle) / math.sin(angle)
        direction = [left * u + right * v for u, v in zip(d0, axis)]
    if center_offset:
        tip = [v + center_offset * (u + (w-u)*t - d)
               for v, u, w, d in zip(tip, d0, axis, direction)]
    return tip, direction


def inverse_joints(tip, direction, previous_c, pivot, limits, mode="sim5"):
    x, y, z = direction
    if mode == "mill":
        pairs = [(0.0, 0.0)]
    elif mode in ("index4", "sim4"):
        pairs = [(a, 0.0) for a in equivalents(math.degrees(math.atan2(y, z)), limits[3])]
    else:
        a = math.degrees(math.atan2(math.hypot(x, y), z))
        c = previous_c if math.hypot(x, y) < 1e-10 else math.degrees(math.atan2(x, y))
        pairs = ((u, v) for tilt, spin in ((a, c), (-a, c + 180))
                 for u in equivalents(tilt, limits[3]) for v in equivalents(spin, limits[4]))
    px, py, pz = [v - o for v, o in zip(tip, pivot)]
    for ad, cd in pairs:
        ar, cr = math.radians(ad), math.radians(cd)
        if math.dist(direction, forward_vector(ar, cr)) > 1e-7:
            continue
        rx = px * math.cos(cr) - py * math.sin(cr)
        ry = px * math.sin(cr) + py * math.cos(cr)
        values = [pivot[0] + rx, pivot[1] + ry * math.cos(ar) - pz * math.sin(ar),
                  pivot[2] + ry * math.sin(ar) + pz * math.cos(ar), ad, cd]
        if all(lo - 1e-8 <= v <= hi + 1e-8 for (lo, hi), v in zip(limits, values)):
            yield values


class NativeTravel:
    """Carry feasible rotary branches through a native ball-center path."""

    def __init__(self, machine, radius):
        origin = machine["origin_mm"]
        self.pivot = [p - o for p, o in zip(machine["pivot_mm"], origin)]
        self.limits = [[a - shift, b - shift] for (a, b), shift in zip(machine["limits"], [*origin, 0, 0])]
        self.park_z = machine["park"][2] - origin[2]
        self.park_ac = tuple(machine["park"][3:])
        self.radius = radius

    def tip_pose(self, pose):
        center, axis = pose
        return ([p - self.radius * d for p, d in zip(center, axis)], list(axis))

    def start(self, pose, departure=None):
        tip, axis = self.tip_pose(pose)
        spins = {self.park_ac[1]}
        if departure is not None and math.hypot(*axis[:2]) < 1e-10:
            # At A=0 the vertical axis leaves C free. Seed C for the coming
            # tilt so the post can establish that branch at machine park.
            spins.update(q[4] for q in self.rotary_branches(departure))
        return {tuple(q[3:]): tuple(q[3:]) for spin in sorted(spins)
                for q in inverse_joints(tip, axis, spin, self.pivot, self.limits) if q[2] <= self.park_z}

    def rotary_branches(self, axis):
        limits = [(-math.inf,math.inf)]*3 + self.limits[3:]
        return inverse_joints(self.pivot, list(axis), self.park_ac[1], self.pivot, limits)

    def supports_axis(self, axis):
        return next(self.rotary_branches(axis), None) is not None

    def advance(self, start, stop, states):
        a, b = self.tip_pose(start), self.tip_pose(stop)
        angle = math.acos(max(-1, min(1, sum(x*y for x, y in zip(a[1], b[1])))))
        count = max(1, math.ceil(math.dist(a[0], b[0])/2 - 1e-10), math.ceil(math.degrees(angle)/2 - 1e-10))
        if count > 20000:
            return {}
        for i in range(1, count + 1):
            tip, axis = interpolate_pose(a, b, angle, i/count, self.radius) if i < count else b
            following = {}
            candidates_by_spin = {}
            at_pole = math.hypot(*axis[:2]) < 1e-10
            for previous, seed in states.items():
                spin = previous[1] if at_pole else 0
                if spin not in candidates_by_spin:
                    candidates_by_spin[spin] = [tuple(q[3:]) for q in inverse_joints(tip, axis, spin, self.pivot, self.limits)]
                for pair in candidates_by_spin[spin]:
                    if abs(pair[0]-previous[0]) <= 45 + 1e-8 and abs(pair[1]-previous[1]) <= 45 + 1e-8:
                        following[pair] = min(seed, following.get(pair, seed), key=self.seed_cost)
            if not following:
                return {}
            states = following
        return states

    def finish(self, pose, states):
        tip, axis = self.tip_pose(pose)
        return {pair: seed for pair, seed in states.items()
                if any(q[2] <= self.park_z and math.dist(q[3:], pair) < 1e-8
                       for q in inverse_joints(tip, axis, pair[1], self.pivot, self.limits))}

    def seed_cost(self, pair):
        return (math.dist(pair, self.park_ac), -pair[0], -pair[1])
