"""Independent surface-distance, cutter-envelope and topology tests."""

import math
import unittest
from axiscam import methods, surface
from test_engine import rust
from test_methods import near_tree

METHOD = "surface_equidistant"


class SurfaceDistance(unittest.TestCase):
    def test_drive_patch_keeps_vertical_wall_in_sweep(self):
        a, b, c, d = [0,0,0], [10,0,0], [10,8,0], [0,8,0]
        e, f = [10,0,5], [0,0,5]
        job = self.project(surface_mesh=[[a,b,e],[a,b,c],[a,e,f],[a,c,d]],
                           drive_facets=[1,3], seed_edges=[[0,0]], allow=0)
        result = methods.plan(job)
        near_tree(self, result, rust("plan", job))
        self.assertGreater(result["max_ball_lift_mm"], 4.99)
        self.assertTrue(all(q[2] == 0 for s in result["surface_passes"] for q in s["contact_mm"]))
        for ids in ([1,1], [3,1], [1,4]):
            job["parameters"]["drive_facets"] = ids
            for planner in (methods.plan, lambda j: rust("plan", j)):
                with self.assertRaisesRegex(ValueError, "invalid surface facet selection"):
                    planner(job)

    def project(self, **params):
        job = methods.example(METHOD)
        job["parameters"].update(params)
        return job

    def test_folded_strip_and_envelope(self):
        j = self.project()
        result = methods.plan(j)
        near_tree(self, result, rust("plan", j))
        self.assertEqual(
            [s["offset_mm"] for s in result["surface_passes"]], list(range(14))
        )
        for s in result["surface_passes"]:
            for _, y, _ in s["contact_mm"]:
                intrinsic = (
                    y
                    if y <= 4
                    else 4 + 1.25 * (y - 4)
                    if y <= 8
                    else 9 + math.hypot(4, 1) * (y - 8) / 4
                )
                self.assertAlmostEqual(intrinsic, s["offset_mm"], places=8)
        self.assertGreater(result["max_ball_lift_mm"], 0.1)
        p = j["parameters"]
        r = p["dia"] / 2
        for a, b in zip(result["moves"], result["moves"][1:]):
            if b["kind"] != "cut":
                continue
            for k in range(9):
                x, y, z = [u + (v - u) * k / 8 for u, v in zip(a["xyz"], b["xyz"])]
                height = max(surface.contact(x, y, t, r) for t in p["surface_mesh"])
                self.assertGreaterEqual(z + r + 1e-8, height)

    def test_tilted_plane_true_contact_and_changed_seed(self):
        a, b, c, d = [0, 0, 0], [8, 0, 0], [8, 6, 8], [0, 6, 8]
        j = self.project(
            surface_mesh=[[a, b, c], [a, c, d]],
            surface_step=2,
            allow=0.2,
            subdivisions=6,
        )
        out = methods.plan(j)
        near_tree(self, out, rust("plan", j))
        for s in out["surface_passes"]:
            for x, y, z in s["contact_mm"]:
                self.assertAlmostEqual(y, 0.6 * s["offset_mm"])
                self.assertAlmostEqual(z, 0.8 * s["offset_mm"])
        # On the slope (upward unit normal [0,-.8,.6]), sphere centre
        # comes from normal offset, not a vertical displacement of the tip.
        start = out["moves"][1]["xyz"]
        q = out["surface_passes"][0]["contact_mm"][0]
        self.assertAlmostEqual(start[1], q[1] - 2.201 * 0.8)
        self.assertAlmostEqual(start[2], q[2] + 2.201 * 0.6 - 2)
        j["parameters"]["seed_edges"] = [[0, 1]]
        for s in methods.plan(j)["surface_passes"]:
            for x, _, _ in s["contact_mm"]:
                self.assertAlmostEqual(x, 8 - s["offset_mm"])

    def test_doubly_curved_annular_patch(self):
        n = 16
        radius = 14
        rings = [
            [
                [
                    radius * math.sin(t) * math.cos(2 * math.pi * i / n),
                    radius * math.sin(t) * math.sin(2 * math.pi * i / n),
                    radius * math.cos(t),
                ]
                for i in range(n)
            ]
            for t in [0.35, 0.45, 0.55, 0.65, 0.75]
        ]
        mesh = []
        seeds = []
        for l, (a, b) in enumerate(zip(rings, rings[1:])):
            for i in range(n):
                k = (i + 1) % n
                if l == 0:
                    seeds.append([len(mesh), 0])
                mesh.extend([[a[i], a[k], b[k]], [a[i], b[k], b[i]]])
        j = self.project(
            surface_mesh=mesh, seed_edges=seeds, subdivisions=2, surface_step=1, dia=1.2
        )
        out = methods.plan(j)
        native = rust("plan", j)
        near_tree(self, out, native)
        for result in [out, native]:
            self.assertEqual(
                [p["offset_mm"] for p in result["surface_passes"]], list(range(6))
            )
            for p in result["surface_passes"]:
                self.assertEqual(p["contact_mm"][0], p["contact_mm"][-1])
                for x, y, z in p["contact_mm"]:
                    self.assertLess(
                        abs(
                            radius * (math.atan2(math.hypot(x, y), z) - 0.35)
                            - p["offset_mm"]
                        ),
                        0.11,
                    )

    def test_hole_splits_lanes(self):
        mesh = []
        seeds = []
        for y in range(3):
            for x in range(3):
                if (x, y) == (1, 1):
                    continue
                a, b, c, d = (
                    [2 * x, 2 * y, 0],
                    [2 * x + 2, 2 * y, 0],
                    [2 * x + 2, 2 * y + 2, 0],
                    [2 * x, 2 * y + 2, 0],
                )
                if y == 0:
                    seeds.append([len(mesh), 0])
                mesh.extend([[a, b, c], [a, c, d]])
        j = self.project(
            surface_mesh=mesh, seed_edges=seeds, subdivisions=4, surface_step=0.75
        )
        out = methods.plan(j)
        near_tree(self, out, rust("plan", j))
        split = [p for p in out["surface_passes"] if p["offset_mm"] == 3]
        self.assertEqual(len(split), 2)
        for p in out["surface_passes"]:
            for a, b in zip(p["contact_mm"], p["contact_mm"][1:]):
                x, y, _ = [(u + v) / 2 for u, v in zip(a, b)]
                self.assertFalse(2 + 1e-8 < x < 4 - 1e-8 and 2 + 1e-8 < y < 4 - 1e-8)
        self.assertEqual(
            sum(m["kind"] == "retract" for m in out["moves"]),
            len(out["surface_passes"]),
        )

    def test_invalid_patch_or_seed(self):
        mesh = self.project()["parameters"]["surface_mesh"]
        for change in [
            dict(seed_edges=[[0, 2]]),
            dict(seed_edges=[[0, 3]]),
            dict(seed_edges=[[99, 0]]),
            dict(surface_mesh=mesh + [mesh[0]]),
            dict(surface_mesh=mesh + [[[20, 20, 0], [21, 20, 0], [21, 21, 0]]]),
            dict(surface_mesh=[[[0, 0, 0], [1, 0, 0], [1, 0, 2]]]),
            dict(
                surface_mesh=[
                    [[0, 0, 0], [3, 0, 0], [0, 3, 0]],
                    [[0, 0, 0], [3, 0, 0], [1, 1, 1]],
                ]
            ),
        ]:
            j = self.project(**change)
            for planner in [methods.plan, lambda j: rust("plan", j)]:
                with self.assertRaises(ValueError):
                    planner(j)
