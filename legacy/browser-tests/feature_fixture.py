"""Synthetic STEP topology for hole and pocket recognition.

A 60 x 40 x 10 mm plate, top at Z0: a closed pocket 5 mm deep with a square
boss rising to Z-2, an open step 3 mm deep along +X, two through holes of 6 mm,
a blind 4 mm hole 6 mm deep and a 6/10 mm counterbore 4 mm deep, through, and a 4 mm pin on the step.
Flat faces are tessellated on a 0.5 mm grid so circular openings keep
material right at their radius.
"""

import math

CELL = 0.5
THROUGH = [(5, 5, 3), (5, 35, 3)]
BLIND = (38, 20, 2, 6)
COUNTERBORE = (38, 34, 3, 5, 4)


def grid_face(fid, x0, y0, x1, y1, z, keep):
    tris = []
    nx, ny = round((x1 - x0) / CELL), round((y1 - y0) / CELL)
    for i in range(nx):
        for j in range(ny):
            a, b = x0 + i * CELL, y0 + j * CELL
            if keep(a + CELL / 2, b + CELL / 2):
                p, q, r, s = [a, b, z], [a + CELL, b, z], [a + CELL, b + CELL, z], [a, b + CELL, z]
                tris += [[p, q, r], [p, r, s]]
    return {"id": fid, "surface": "Part::GeomPlane", "edges": [], "triangles_mm": tris}


def rect(fid, x0, y0, x1, y1, z):
    a, b, c, d = [x0, y0, z], [x1, y0, z], [x1, y1, z], [x0, y1, z]
    return {"id": fid, "surface": "Part::GeomPlane", "edges": [], "triangles_mm": [[a, b, c], [a, c, d]]}


def circle(eid, x, y, r, z):
    pts = [[x + r * math.cos(a), y + r * math.sin(a), z] for a in (k * math.pi / 16 for k in range(33))]
    return {"id": eid, "curve": "Part::GeomCircle", "points_mm": pts,
            "circle": {"center_mm": [x, y, z], "axis": [0, 0, 1], "radius_mm": r}}


def outside(x, y, holes):
    return all(math.hypot(x - cx, y - cy) > r for cx, cy, r in holes)


def model():
    bx, by, br, bd = BLIND
    cx, cy, cr, cR, cd = COUNTERBORE
    top_holes = THROUGH + [(bx, by, br), (cx, cy, cR)]
    through = THROUGH + [(cx, cy, cr)]
    faces = [
        grid_face("Top", 0, 0, 45, 40, 0,
                  lambda x, y: not (10 < x < 30 and 10 < y < 30) and outside(x, y, top_holes)),
        grid_face("Bottom", 0, 0, 60, 40, -10, lambda x, y: outside(x, y, through)),
        grid_face("PocketFloor", 10, 10, 30, 30, -5, lambda x, y: not (18 < x < 22 and 18 < y < 22)),
        rect("BossTop", 18, 18, 22, 22, -2),
        grid_face("StepFloor", 45, 0, 60, 40, -3, lambda x, y: math.hypot(x - 54, y - 22) > 2),
        {"id": "BlindBottom", "surface": "Part::GeomPlane", "edges": ["B2"],
         "triangles_mm": [[[bx, by, -bd], *[[bx + br * math.cos(a), by + br * math.sin(a), -bd]
                                              for a in (k * math.pi / 16, (k + 1) * math.pi / 16)]] for k in range(32)]},
        grid_face("CounterboreStep", cx - cR, cy - cR, cx + cR, cy + cR, -cd,
                  lambda x, y: cr < math.hypot(x - cx, y - cy) <= cR),
        # A vertical wall: it covers no XY area and must not hide anything.
        {"id": "Wall", "surface": "Part::GeomPlane", "edges": [],
         "triangles_mm": [[[10, 10, 0], [30, 10, 0], [30, 10, -5]], [[10, 10, 0], [30, 10, -5], [10, 10, -5]]]},
    ]
    edges = []
    for i, (x, y, r) in enumerate(THROUGH):
        edges += [circle(f"H{i + 1}", x, y, r, 0), circle(f"H{i + 1}b", x, y, r, -10)]
    edges += [circle("B1", bx, by, br, 0), circle("B2", bx, by, br, -bd)]
    edges += [circle("C1", cx, cy, cR, 0), circle("C2", cx, cy, cR, -cd),
              circle("C3", cx, cy, cr, -cd), circle("C4", cx, cy, cr, -10)]
    # A round pin standing on the step: its circles are not a hole, and it is an island of the step.
    faces.append(grid_face("PinTop", 52, 20, 56, 24, -1, lambda x, y: math.hypot(x - 54, y - 22) <= 2))
    edges += [circle("Pin1", 54, 22, 2, -1), circle("Pin2", 54, 22, 2, -3)]
    return {"kind": "step_topology", "source": "features.step", "sha256": "features", "deflection_mm": 0.05,
            "faces": faces, "edges": edges}
