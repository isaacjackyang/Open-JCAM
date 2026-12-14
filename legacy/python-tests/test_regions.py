"""Region restriction is applied to complete strokes, NC, time and remaining stock."""

from copy import deepcopy
import math
import unittest
from axiscam import methods, parts
from test_engine import fixture, rust
from test_methods import near_tree


def face_project(region):
    p = fixture("arc.part.json")
    p["operations"][0].update(job=methods.example("face"), machining_region=region)
    return p


def moves(p):
    r = parts.plan(p)["operations"][0]["plan"]
    return r["moves"]


def strokes(row):
    return [(a["xyz"], b["xyz"]) for a, b in zip(row, row[1:]) if b["kind"] == "cut"]


def rectangle():
    return dict(
        source="sketch", side="inside", points_mm=[[2, 2], [28, 2], [28, 18], [2, 18]]
    )


class MachiningRegions(unittest.TestCase):
    def test_limit_and_exclude_with_actual_diameter_and_gap(self):
        p = face_project(rectangle())
        reg = p["operations"][0]["machining_region"]
        for side in ["inside", "outside"]:
            reg.update(side=side, clearance_mm=0.5)
            r = moves(p)
            native = rust("plan", p)["operations"][0]["plan"]["moves"]
            near_tree(self, r, native)
            for a, b in strokes(r):
                for t in range(21):
                    x, y = [a[k] + t / 20 * (b[k] - a[k]) for k in (0, 1)]
                    if side == "inside":
                        self.assertTrue(4.5 <= x <= 25.5 and 4.5 <= y <= 15.5)
                    else:
                        self.assertGreaterEqual(
                            math.hypot(max(2 - x, x - 28, 0), max(2 - y, y - 18, 0)),
                            2.5 - 1e-8,
                        )
            for a, b in zip(r, r[1:]):
                if b["kind"] == "rapid":
                    self.assertEqual(b["xyz"][2], a["xyz"][2])
            if side == "outside":
                # Middle scanline has two disjoint cutting strokes, requiring safe-Z travel.
                self.assertTrue(
                    any(max(a[0], b[0]) < 2 for a, b in strokes(r) if a[1] == 10)
                )
                self.assertTrue(
                    any(min(a[0], b[0]) > 28 for a, b in strokes(r) if a[1] == 10)
                )
            nc = parts.post(p)["nc"]
            self.assertEqual(parts.verify(p, nc), parts.post(p)["readback"])
        reg.update(side="inside", tool_reference="center", clearance_mm=0)
        self.assertAlmostEqual(
            min(min(a[0], b[0]) for a, b in strokes(moves(p))), 2, places=5
        )

    def test_directed_line_and_invalid_sketches(self):
        p = face_project(
            dict(source="sketch", side="left", points_mm=[[10, 0], [10, 10]])
        )
        reg = p["operations"][0]["machining_region"]
        for side in ["left", "right"]:
            reg["side"] = side
            r = moves(p)
            near_tree(self, r, rust("plan", p)["operations"][0]["plan"]["moves"])
            for a, b in strokes(r):
                self.assertTrue(
                    max(a[0], b[0]) <= 8 if side == "left" else min(a[0], b[0]) >= 12
                )
        reg.update(side="inside", points_mm=[[0, 0], [10, 10], [0, 10], [10, 0]])
        for plan in [parts.plan, lambda p: rust("plan", p)]:
            with self.assertRaisesRegex(ValueError, "self-intersecting"):
                plan(p)
        reg.update(points_mm=[[100, 0], [110, 0], [110, 8], [100, 8]])
        with self.assertRaisesRegex(ValueError, "no cutting"):
            parts.post(p)
        p["operations"][0]["job"] = methods.example("xy_arc")
        with self.assertRaisesRegex(ValueError, "fixed-axis milling"):
            parts.plan(p)

    def test_cad_face_projection_hole_and_internal_seams(self):
        p = face_project({})
        # A face with a square inner wire; triangle seams within each strip must disappear.
        cells = []
        for x in (0, 8, 16):
            for y in (0, 8, 16):
                if (x, y) == (8, 8):
                    continue
                a, b, c, d = [
                    [u + 40, v + 15, 1 + u / 10]
                    for u, v in [(x, y), (x + 8, y), (x + 8, y + 8), (x, y + 8)]
                ]
                cells.extend([[a, b, c], [d, c, a]])  # deliberately mixed winding
        cad = deepcopy(fixture("sloped-plate.part.json")["cad"])
        p["cad"] = cad
        cad["faces"][0]["triangles_mm"] = cells
        p["setups"][0]["model_origin_mm"] = [40, 15, 0]
        region = dict(
            source="faces",
            side="inside",
            ids=[cad["faces"][0]["id"]],
            source_sha256=cad["sha256"],
            source_deflection_mm=cad["deflection_mm"],
        )
        p["operations"][0]["machining_region"] = region
        r = moves(p)
        near_tree(self, r, rust("plan", p)["operations"][0]["plan"]["moves"])
        self.assertTrue(
            any(
                min(a[0], b[0]) < 3 and max(a[0], b[0]) > 21 and a[1] == 4
                for a, b in strokes(r)
            )
        )
        for a, b in strokes(r):
            for t in range(31):
                x = a[0] + (b[0] - a[0]) * t / 30
                y = a[1]
                self.assertGreaterEqual(
                    math.hypot(max(8 - x, x - 16, 0), max(8 - y, y - 16, 0)), 2 - 1e-8
                )
        region["source_sha256"] = "previous"
        with self.assertRaisesRegex(ValueError, "current STEP revision"):
            parts.post(p)

    def test_step_edge_loop_on_sloping_face_and_stock_transfer(self):
        p = fixture("sloped-plate.part.json")
        o = p["operations"][0]
        cad = p["cad"]
        top = next(f for f in cad["faces"] if f["id"] == "Face3")
        reg = dict(
            source="edges",
            side="inside",
            ids=list(reversed(top["edges"])),
            source_sha256=cad["sha256"],
            source_deflection_mm=cad["deflection_mm"],
        )
        o["machining_region"] = reg
        p["operations"] = p["operations"][:2]
        r = parts.plan(p)
        near_tree(self, r, rust("plan", p))
        reg["ids"] = reg["ids"][:-1]
        with self.assertRaises(ValueError):
            parts.plan(p)
        o["machining_region"] = dict(
            source="sketch", side="left", points_mm=[[16, 0], [16, 10]]
        )
        limited = parts.plan(p)["operations"]
        del o["machining_region"]
        full = parts.plan(p)["operations"]
        self.assertNotEqual(limited[0]["stock_grid"], full[0]["stock_grid"])
        self.assertEqual(
            limited[1]["job"]["parameters"]["stock_grid"], limited[0]["stock_grid"]
        )
        # All stock cells completely to the right remain at the initial stock top.
        cell = o["job"]["parameters"]["cell"]
        self.assertTrue(
            all(
                v == 0
                for row in limited[0]["stock_grid"]
                for i, v in enumerate(row)
                if i * cell >= 16
            )
        )
