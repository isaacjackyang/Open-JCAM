"""Geometric acceptance cases independent of either implementation's drop cutter."""

import json
import math
import unittest

from axiscam import nc, surface, surface_stock
from test_engine import rust, fixture


def panel(x0, x1, y0, y1, height):
    a, b, c, d = [
        [x, y, height(x, y)] for x, y in [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]
    ]
    return [[a, b, c], [a, c, d]]


class SurfaceFinish(unittest.TestCase):
    def setUp(self):
        self.job = fixture("crown.surface.json")

    def compare(self, j):
        p = surface.plan(j)
        r = rust("surface", j)
        self.assertEqual(
            (p["stroke_count"], p["layer_count"]), (r["stroke_count"], r["layer_count"])
        )
        self.assertEqual(len(p["moves"]), len(r["moves"]))
        self.assertAlmostEqual(p["max_segment_lift_mm"], r["max_segment_lift_mm"], 7)
        for a, b in zip(p["moves"], r["moves"]):
            self.assertEqual((a["kind"], a["path"]), (b["kind"], b["path"]))
            self.assertLess(math.dist(a["xyz"], b["xyz"]), 1e-7)
        return p

    def test_inclined_face_and_units(self):
        z = lambda x, y: 0.4 * x + 0.2 * y - 8
        j = self.job | dict(triangles_mm=panel(0, 20, 0, 12, z), stock_top_mm=5)
        result = self.compare(j)
        r = j["ball_diameter_mm"] / 2
        expected = (r + 0.001) * math.sqrt(1 + 0.4**2 + 0.2**2) - r
        interior = [
            m["xyz"]
            for m in result["moves"]
            if m["kind"] == "cut" and 5 <= m["xyz"][0] <= 15 and 3 <= m["xyz"][1] <= 9
        ]
        self.assertTrue(interior)
        for x, y, h in interior:
            self.assertAlmostEqual(h - z(x, y), expected, 8)
        # Translation in negative WCS Z must preserve geometry and the initial absolute clearance.
        j["triangles_mm"] = [
            [[x, y, h - 100] for x, y, h in f] for f in j["triangles_mm"]
        ]
        j["stock_top_mm"] -= 100
        for dialect in nc.POSTS:
            j["post"] = dialect
            for code in (nc.post(j)["nc"], rust("post", j)["nc"]):
                self.assertEqual(
                    nc.verify(j, code)["moves_checked"], len(result["moves"])
                )
                self.assertEqual(
                    rust("verify", {"project": j, "nc": code})["moves_checked"],
                    len(result["moves"]),
                )

    def test_ridge_between_endpoints(self):
        ridge = lambda x, y: 6 - 0.6 * abs(x - 10)
        j = self.job | dict(
            triangles_mm=panel(0, 10, 0, 4, ridge) + panel(10, 20, 0, 4, ridge),
            step_mm=20,
            stock_top_mm=6,
        )
        p = self.compare(j)
        self.assertGreater(p["max_segment_lift_mm"], 4)
        # Independent continuous check on the ridge crest against the emitted, rounded ball-centre segment.
        code = rust("post", j)["nc"]
        lines = [s for s in code.splitlines() if s.startswith("G1 X")]
        for start, finish in zip(lines[::2], lines[1::2]):

            def coord(line):
                return [float(w[1:]) for w in line.split()[1:4]]

            a = coord(start)
            b = coord(finish)
            a[2] += 3
            b[2] += 3
            q = [10, a[1], 6]
            d = [v - u for u, v in zip(a, b)]
            t = max(
                0,
                min(
                    1,
                    sum((v - u) * k for v, u, k in zip(q, a, d))
                    / sum(k * k for k in d),
                ),
            )
            self.assertGreaterEqual(
                math.dist(q, [u + t * k for u, k in zip(a, d)]), 3 - 1e-10
            )

    def test_gap_thin_island_and_vertical_wall(self):
        tris = (
            panel(0, 4, 0, 4, lambda x, y: 0)
            + panel(12, 16, 0, 4, lambda x, y: 1)
            + panel(20, 24, 0.11, 0.15, lambda x, y: 2)
        )
        # Vertical face restricts a neighbouring tool but cannot introduce a centreline in the air gap.
        tris.append([[4, 0, 0], [4, 4, 0], [4, 2, 3]])
        j = self.job | dict(triangles_mm=tris)
        p = self.compare(j)
        self.assertTrue(
            any(m["kind"] == "cut" and m["xyz"][0] >= 20 for m in p["moves"])
        )
        for l, r in zip(p["moves"], p["moves"][1:]):
            if l["xyz"][0] <= 4 and r["xyz"][0] >= 12:
                self.assertEqual((l["kind"], r["kind"]), ("retract", "rapid"))
        wall = j | {"triangles_mm": [tris[-1]]}
        for f in (surface.plan, lambda v: rust("surface", v)):
            with self.assertRaises(ValueError):
                f(wall)

    def test_stepdown_both_scan_axes(self):
        j = self.job | dict(scan_axis="Y", stepdown_mm=1.2)
        result = self.compare(j)
        self.assertGreater(result["layer_count"], 1)
        per_layer = len(result["moves"]) // result["layer_count"]
        for i, m in enumerate(result["moves"]):
            self.assertGreaterEqual(
                m["xyz"][2] + 1e-9, j["stock_top_mm"] - (1 + i // per_layer) * 1.2
            )
            if m["kind"] == "cut":
                self.assertAlmostEqual(m["xyz"][0], result["moves"][i - 1]["xyz"][0])

    def test_scallop_and_removed_volume(self):
        j = self.job | dict(
            triangles_mm=panel(0, 12, 0, 4, lambda x, y: 0),
            stock_top_mm=4,
            stock_bottom_mm=-1,
            audit_pitch_mm=2,
        )
        expected = 0.001 + 3 - math.sqrt(8)
        for result in (surface_stock.simulate(j), rust("simulate", j)):
            self.assertEqual(result["compared_cells"], 12)
            self.assertEqual(result["max_gouge_mm"], 0)
            self.assertAlmostEqual(result["max_remaining_mm"], expected, 8)
            self.assertAlmostEqual(result["removed_mm3"], 48 * (4 - expected), 7)

    def test_holder_only_and_mid_rapid_contacts(self):
        fixture_box = lambda name, lo, hi: dict(id=name, min_mm=lo, max_mm=hi)
        cuts = panel(0, 4, 0, 4, lambda x, y: 0) + panel(14, 18, 0, 4, lambda x, y: 0)
        j = self.job | dict(
            triangles_mm=cuts,
            ball_diameter_mm=2,
            stock_top_mm=4,
            tool_assembly=dict(stickout_mm=5, holder_diameter_mm=6, holder_length_mm=6),
            fixtures=[
                fixture_box("bridge", [8, -0.2, 7.8], [9, 0.2, 8.2]),
                fixture_box("jaw", [1, -2.5, 6], [3, -2, 7]),
            ],
        )
        p = self.compare(j)
        hits = p["fixture_hits"]
        self.assertEqual(hits, rust("surface", j)["fixture_hits"])
        self.assertTrue(
            any(
                h["fixture"] == "bridge"
                and h["component"] == "ball"
                and h["kind"] == "rapid"
                for h in hits
            )
        )
        self.assertEqual(
            {h["component"] for h in hits if h["fixture"] == "jaw"}, {"holder"}
        )
        for f in (nc.post, lambda v: rust("post", v)):
            with self.assertRaisesRegex(ValueError, "fixture collision"):
                f(j)
        j["fixtures"] = [fixture_box("clear", [30, 30, 30], [32, 32, 32])]
        self.assertEqual(self.compare(j)["fixture_hits"], [])
        nc.verify(j, rust("post", j)["nc"])
        del j["tool_assembly"]
        for f in (surface.plan, lambda v: rust("surface", v)):
            with self.assertRaisesRegex(ValueError, "assembly"):
                f(j)

    def test_holder_chamfer_clears_nose_but_preserves_body_collision(self):
        assembly = dict(stickout_mm=5, holder_diameter_mm=8, holder_length_mm=6)
        job = self.job | dict(
            triangles_mm=panel(0, 4, 0, 4, lambda x, y: 0),
            ball_diameter_mm=2, stepover_mm=1, stock_top_mm=4, tool_assembly=assembly,
            fixtures=[
                dict(id="front", min_mm=[1,-3.7,5.05], max_mm=[3,-3.55,5.25]),
                dict(id="body", min_mm=[1,-3.7,7.25], max_mm=[3,-3.55,7.5]),
            ],
        )
        for size, expected in [(0, {"front","body"}), (2, {"body"})]:
            assembly.update(holder_chamfer_mm=size, holder_chamfer_angle_deg=45)
            for calculate in (surface.plan, lambda j: rust("surface",j)):
                self.assertEqual({r["fixture"] for r in calculate(job)["fixture_hits"]}, expected)
        assembly["holder_chamfer_angle_deg"] = 80
        for calculate in (surface.plan, lambda j: rust("surface",j)):
            with self.assertRaisesRegex(ValueError, "chamfer exceeds"):
                calculate(job)

    def test_two_diameter_surface_assembly(self):
        assembly = dict(stickout_mm=5, holder_diameter_mm=8, holder_length_mm=8,
                        holder_front_step={"diameter_mm": 4, "length_mm": 4}, holder_chamfer_mm=1)
        probes = [("nose", -1.8, 5.05), ("front", -1.8, 6.5),
                  ("below", -3.6, 8.6), ("rear", -3.6, 9.1)]
        job = self.job | dict(triangles_mm=panel(0,4,0,4,lambda x,y:0), ball_diameter_mm=2,
                              stepover_mm=1, stock_top_mm=4, tool_assembly=assembly,
                              fixtures=[dict(id=id,min_mm=[1,y,z],max_mm=[3,y+.05,z+.05]) for id,y,z in probes])
        for plan in (surface.plan,lambda p:rust("surface",p)):
            self.assertEqual({h["fixture"] for h in plan(job)["fixture_hits"]},{"front","rear"})

    def test_invalid_input_limits(self):
        for patch in (
            {"stock_top_mm": 0},
            {"stock_bottom_mm": 2},
            {"stepover_mm": 7},
            {"triangles_mm": []},
            {"step_mm": 0.01, "triangles_mm": panel(0, 400, 0, 4, lambda x, y: 0)},
        ):
            for f in (surface.plan, lambda v: rust("surface", v)):
                with self.assertRaises(ValueError):
                    f(self.job | patch)
