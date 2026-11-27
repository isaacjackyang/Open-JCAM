"""Independent checks of mesh normals, ball compensation and rotary solutions."""

import math
import unittest
from axiscam import orient, surface, volume
from test_engine import fixture, rust


def project():
    return fixture("freeform.orientation.json")


def engines(p):
    return orient.plan(p), rust("orient", p)


def center(p, r):
    return [v + r * n for v, n in zip(p["tip_mm"], p["axis"])]


class SurfaceMotion(unittest.TestCase):
    def test_plane_and_tilt_options(self):
        p = project()
        p.update(lead_deg=0, side_deg=0)
        z = lambda x, y: 0.25 * x - 0.5 * y
        a, b, c, d = [[x, y, z(x, y)] for x, y in [(0, 0), (4, 0), (4, 4), (0, 4)]]
        # Mix windings and add a lower face that must never steer the cutter.
        p["surface"]["triangles_mm"] = [
            [[0, 0, -5], [4, 0, -5], [4, 4, -5]],
            [a, b, c],
            [d, c, a],
        ]
        n = [-0.25, 0.5, 1]
        n = [v / math.hypot(*n) for v in n]
        for result in engines(p):
            orig = surface.plan(p["surface"])["moves"]
            for pose, move in zip(result["motion"]["poses"], orig, strict=True):
                self.assertLess(math.dist(pose["axis"], n), 1e-10)
                x, y, z = move["xyz"]
                self.assertLess(math.dist(center(pose, 2), [x, y, z + 2]), 1e-9)
        p["surface"]["triangles_mm"] = [
            [[x, y, 0] for x, y, _ in tri] for tri in ([a, b, c], [a, c, d])
        ]
        p.update(lead_deg=35, side_deg=0, max_tilt_deg=20)
        p["surface"]["scan_axis"] = "Y"
        for result in engines(p):
            for pose in result["motion"]["poses"]:
                self.assertLess(
                    math.dist(
                        pose["axis"],
                        [0, math.sin(math.radians(20)), math.cos(math.radians(20))],
                    ),
                    1e-10,
                )

    def test_freeform_centers_and_ac(self):
        p = project()
        py, rs = engines(p)
        self.assertEqual(len(py["samples"]), len(rs["samples"]))
        for a, b in zip(py["samples"], rs["samples"]):
            self.assertEqual(a["pose"], b["pose"])
            self.assertLess(math.dist(a["xyzac"], b["xyzac"]), 1e-8)
        original = surface.plan(p["surface"])["moves"]
        for result in (py, rs):
            poses = result["motion"]["poses"]
            self.assertGreater(len(poses), len(original))
            idx = 0
            # Each source move ends at its compensated ball centre. Every
            # subdivided chord lies on the original linear centre trajectory.
            for i, m in enumerate(original):
                a, b = (
                    [*move["xyz"][:2], move["xyz"][2] + 2]
                    for move in (original[max(0, i - 1)], m)
                )
                while True:
                    c = center(poses[idx], 2)
                    self.assertAlmostEqual(
                        math.dist(a, c) + math.dist(c, b), math.dist(a, b), places=8
                    )
                    idx += 1
                    if math.dist(c, b) < 1e-8:
                        break
            self.assertEqual(idx, len(poses))
            bound = result["center_error_bound_mm"]
            self.assertLessEqual(bound, 0.0005)
            for a, b in zip(poses, poses[1:]):
                direction = [u + v for u, v in zip(a["axis"], b["axis"])]
                norm = math.hypot(*direction)
                actual = [
                    (s + t) / 2 + 2 * d / norm
                    for s, t, d in zip(a["tip_mm"], b["tip_mm"], direction)
                ]
                desired = [(s + t) / 2 for s, t in zip(center(a, 2), center(b, 2))]
                self.assertLessEqual(math.dist(actual, desired), bound + 1e-11)
            moving = False
            for a, b in zip(result["samples"], result["samples"][1:]):
                _, _, _, ad, cd = b["xyzac"]
                ar, cr = map(math.radians, (ad, cd))
                self.assertLess(
                    math.dist(
                        [
                            math.sin(ar) * math.sin(cr),
                            math.sin(ar) * math.cos(cr),
                            math.cos(ar),
                        ],
                        b["axis"],
                    ),
                    1e-8,
                )
                if poses[b["pose"]]["kind"] == "cut" and all(
                    abs(u - v) > 0.01 for u, v in zip(a["xyzac"][3:], b["xyzac"][3:])
                ):
                    moving = True
            self.assertTrue(moving)

    def test_retract_material_contact(self):
        p = project()
        for mode in ("position", "feed"):
            p["retract_mode"] = mode
            py, rs = engines(p)
            reports = [volume.simulate(py["motion"]), rust("volume", rs["motion"])]
            for report in reports:
                expected = [13, 28, 58] if mode == "position" else []
                self.assertEqual(report["position_contact_poses"], expected)
                if mode == "position":
                    self.assertAlmostEqual(report["removed_mm3"], 338.75)
                else:
                    self.assertGreater(report["removed_mm3"], 338.75)

    def test_limits_and_fixture(self):
        p = project()
        for change in [
            dict(max_rotary_step_deg=0.01),
            dict(limits=p["limits"] | {"Z": [100, 101]}),
            dict(stock=p["stock"] | {"ball_diameter_mm": 1}),
            dict(lead_deg=46),
        ]:
            for fn in (orient.plan, lambda x: rust("orient", x)):
                with self.assertRaises(ValueError):
                    fn(p | change)
        tool = {"stickout_mm": 14, "holder_length_mm": 10, "holder_diameter_mm": 2}
        p["surface"]["tool_assembly"] = tool
        # For the constant tilted path this box is beyond the vertical pass
        # envelope and meets the tilted holder at the beginning of a stroke.
        p.update(lead_deg=35, side_deg=0)
        p["surface"]["triangles_mm"] = [[[0, 0, 0], [3, 0, 0], [0, 3, 0]]]
        p["surface"]["fixtures"] = [
            dict(id="jaw", min_mm=[9, -1, 15], max_mm=[10, 1, 17])
        ]
        self.assertEqual(surface.plan(p["surface"])["fixture_hits"], [])
        for fn in (orient.plan, lambda x: rust("orient", x)):
            with self.assertRaisesRegex(ValueError, "holder overlap with fixture jaw"):
                fn(p)
        p["surface"]["fixtures"][0].update(
            min_mm=[100, 100, 100], max_mm=[102, 102, 102]
        )
        for result in engines(p):
            self.assertTrue(result["samples"])
