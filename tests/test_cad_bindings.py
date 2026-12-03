"""Hole, face, profile and edge-finishing operations bound to picked CAD geometry in both cores."""

from copy import deepcopy
import math
import unittest

from axiscam import methods, parts
from axiscam.recipes import point_segment
from test_engine import fixture, rust
from test_methods import near_tree


def circle_edge(eid, x, y, r, z=0.0):
    pts = [[x + r * math.cos(a), y + r * math.sin(a), z] for a in (i * math.pi / 8 for i in range(17))]
    return {"id": eid, "curve": "Part::GeomCircle", "points_mm": pts,
            "circle": {"center_mm": [x, y, z], "axis": [0, 0, 1], "radius_mm": r}}


def line_edge(eid, a, b):
    return {"id": eid, "curve": "Part::GeomLine", "points_mm": [a, b]}


def rect_face(fid, x0, y0, x1, y1, z):
    a, b, c, d = [x0, y0, z], [x1, y0, z], [x1, y1, z], [x0, y1, z]
    return {"id": fid, "surface": "Part::GeomPlane", "edges": [], "triangles_mm": [[a, b, c], [a, c, d]]}


# An L-shaped outline at the stock top, holes of two sizes and a step face 2 mm down.
L_SHAPE = [[0, 0, 0], [40, 0, 0], [40, 15, 0], [15, 15, 0], [15, 30, 0], [0, 30, 0]]
CAD = {
    "kind": "step_topology", "source": "bindings.step", "sha256": "bindings", "deflection_mm": 0.05,
    "faces": [rect_face("Step", 10, 5, 50, 35, -2), rect_face("Top", 0, 0, 60, 40, 0),
              {"id": "Slope", "surface": "Part::GeomPlane", "edges": [],
               "triangles_mm": [[[0, 0, -1], [10, 0, -2], [10, 10, -2]]]}],
    "edges": [circle_edge("H1", 10, 10, 3), circle_edge("H2", 30, 10, 3), circle_edge("H3", 50, 10, 4),
              circle_edge("Deep", 20, 20, 3, -5)]
    + [line_edge(f"L{i + 1}", L_SHAPE[i], L_SHAPE[(i + 1) % 6]) for i in range(6)],
}


def project(method, tool, **binding):
    part = fixture("sloped-plate.part.json")
    part["cad"] = deepcopy(CAD)
    part["tools"].append({"id": "T5", "slot": 5, "role": "form", "diameter_mm": 6, "flute_mm": 8,
                          "stickout_mm": 18, "holder_diameter_mm": 16, "holder_length_mm": 25})
    for tid, slot, role, dia in (("T6", 6, "flat", 10), ("T7", 7, "drill", 6), ("T8", 8, "form", 4)):
        part["tools"].append({"id": tid, "slot": slot, "role": role, "diameter_mm": dia, "flute_mm": 8,
                              "stickout_mm": 18, "holder_diameter_mm": 16, "holder_length_mm": 25})
    job = methods.example(method)
    op = {"id": "OP1", "setup": "top", "tool": tool, "job": job, "source_sha256": "bindings"} | binding
    part["operations"] = [op]
    return part


def both(part):
    py = parts.plan(part)
    near_tree(self_test, py, rust("plan", part))
    return py["operations"][0]


self_test = None


class CadBindings(unittest.TestCase):
    def setUp(self):
        global self_test
        self_test = self

    def test_every_hole_method_takes_picked_circles(self):
        for method, tool in [("spot", "T4"), ("drill", "T4"), ("peck", "T4"), ("chip_break", "T4"),
                             ("ream", "T7"), ("bore", "T7"), ("counterbore", "T7"), ("enlarge", "T7"),
                             ("countersink", "T7"), ("helix_bore", "T1"), ("thread_mill", "T8"), ("tap", "T4")]:
            with self.subTest(method=method):
                part = project(method, tool, hole_edges=["H1", "H2"])
                p = part["operations"][0]["job"]["parameters"]
                if "pilot" in p:
                    p["pilot"] = 4.5 if method != "thread_mill" else 5
                if method == "thread_mill":
                    p["hole_dia"] = 6
                op = both(part)
                q = op["job"]["parameters"]
                self.assertEqual(q["holes"], [[10, 10], [30, 10]])
                if method in ("ream", "bore", "counterbore", "enlarge", "countersink", "helix_bore"):
                    self.assertEqual(q["hole_dia"], 6)
                elif "hole_dia" in q:
                    self.assertEqual(q["hole_dia"], p["hole_dia"])

    def test_hole_rejections(self):
        for method, edges, message in [("ream", ["H1", "H3"], "one diameter"),
                                       ("drill", ["Deep"], "setup Z0"),
                                       ("index4", ["H1"], "hole operation"),
                                       ("drill", ["L1"], "circular")]:
            with self.subTest(method=method, edges=edges):
                part = project(method, "T4", hole_edges=edges)
                if "pilot" in part["operations"][0]["job"]["parameters"]:
                    part["operations"][0]["job"]["parameters"]["pilot"] = 4.5
                for plan in (parts.plan, lambda j: rust("plan", j)):
                    with self.assertRaisesRegex(ValueError, message):
                        plan(part)

    def test_face_mill_down_to_picked_face(self):
        part = project("face", "T6", faces=["Step"])
        op = both(part)
        q = op["job"]["parameters"]
        self.assertEqual((q["length"], q["width"], q["depth"], q["face_origin"]), (40, 30, 2, [10, 5]))
        cuts = [m["xyz"] for m in op["plan"]["moves"] if m["kind"] in ("entry", "cut")]
        xs = [c[0] for c in cuts]
        ys = [c[1] for c in cuts]
        self.assertEqual((min(xs), max(xs)), (5, 55))
        self.assertEqual((min(ys), max(ys)), (5, 35))
        self.assertAlmostEqual(min(c[2] for c in cuts), -2 + q["floor"])
        for faces, message in [(["Top"], "setup Z0"), (["Slope"], "flat faces")]:
            for plan in (parts.plan, lambda j: rust("plan", j)):
                with self.assertRaisesRegex(ValueError, message):
                    plan(project("face", "T6", faces=faces))

    def test_concave_profile_keeps_cutter_off_the_outline(self):
        ring = [q[:2] for q in L_SHAPE]
        for offset in ("inside", "outside"):
            with self.subTest(offset=offset):
                part = project("poly_profile", "T1", boundary_edges=["L3", "L1", "L2", "L4", "L5", "L6"])
                part["operations"][0]["job"]["parameters"]["offset"] = offset
                op = both(part)
                p = op["job"]["parameters"]
                rad = p["dia"] / 2 + p["side"]
                cuts = [m["xyz"] for m in op["plan"]["moves"] if m["kind"] in ("entry", "cut")]
                gap = min(point_segment(c, ring[i], ring[(i + 1) % 6]) for c in cuts for i in range(6))
                self.assertAlmostEqual(gap, rad, delta=0.0011)
                # The reflex corner (15, 15) is reached by the inside path and wrapped by the outside one.
                near = min(math.hypot(c[0] - 15, c[1] - 15) for c in cuts)
                if offset == "inside":
                    self.assertAlmostEqual(near, rad, delta=0.0011)
                else:
                    self.assertAlmostEqual(near, rad * math.sqrt(2), places=6)

    def test_profile_rejects_a_notch_narrower_than_the_cutter(self):
        job = methods.example("poly_profile")
        job["parameters"]["boundary"] = [[0, 0], [40, 0], [40, 15], [25, 15], [25, 3], [22, 3], [22, 15], [0, 15]]
        for plan in (methods.plan, lambda j: rust("plan", j)):
            with self.assertRaisesRegex(ValueError, "offset contour"):
                plan(job)

    def test_chamfer_follows_an_open_edge_chain(self):
        for method in ("chamfer", "deburr"):
            with self.subTest(method=method):
                part = project(method, "T5", boundary_edges=["L2", "L1", "L3"])
                op = both(part)
                self.assertEqual(op["job"]["parameters"]["path"], [[0, 0], [40, 0], [40, 15], [15, 15]])
        for plan in (parts.plan, lambda j: rust("plan", j)):
            with self.assertRaisesRegex(ValueError, "disconnected"):
                plan(project("chamfer", "T5", boundary_edges=["L1", "L4"]))


if __name__ == "__main__":
    unittest.main()
