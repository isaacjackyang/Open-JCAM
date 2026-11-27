"""Geometric invariants, stock transfer, NC contracts and cross-engine conformance."""

import json
import math
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from axiscam import methods, nc, feature_stock
from scripts.compile_recipes import compile_library
from test_engine import ROOT, rust


def near_tree(test, a, b):
    if isinstance(a, dict):
        test.assertEqual(a.keys(), b.keys())
        for k in a:
            near_tree(test, a[k], b[k])
    elif isinstance(a, list):
        test.assertEqual(len(a), len(b))
        for x, y in zip(a, b):
            near_tree(test, x, y)
    elif isinstance(a, (int, float)):
        test.assertAlmostEqual(a, b, delta=1e-7)
    else:
        test.assertEqual(a, b)


def segment_distance(p, a, b):
    u, v = b[0] - a[0], b[1] - a[1]
    t = max(0, min(1, ((p[0] - a[0]) * u + (p[1] - a[1]) * v) / (u * u + v * v)))
    return math.hypot(p[0] - a[0] - u * t, p[1] - a[1] - v * t)


class Methods(unittest.TestCase):
    def test_catalog_and_default_jobs(self):
        self.assertEqual(
            compile_library(), json.loads((ROOT / "rust/src/recipes.json").read_text())
        )
        self.assertEqual(rust("methods", {}), methods.CATALOG)
        for k, s in methods.CATALOG["methods"].items():
            with self.subTest(method=k):
                j = methods.example(k)
                schema = rust("method-schema", j)
                py = methods.contract(k)
                schema["required"].sort()
                py["required"].sort()
                self.assertEqual(schema, py)
                path = methods.plan(j)
                self.assertTrue(path["moves"])
                near_tree(self, path, rust("plan", j))
                if s["axes"] == "XYZC":
                    with self.assertRaises(ValueError):
                        nc.post(j)
                    with self.assertRaises(ValueError):
                        rust("post", j)
                else:
                    code = nc.post(j)["nc"]
                    other = rust("post", j)["nc"]
                    nc.verify(j, other)
                    check = rust("verify", {"project": j, "nc": code})
                    self.assertIn("verification", check)

    def test_planar_controller_matrix(self):
        for key, spec in methods.CATALOG["methods"].items():
            if not spec["linear_nc"]:
                continue
            for dialect in ["siemens", "fanuc", "mitsubishi", "grbl"]:
                with self.subTest(method=key, post=dialect):
                    project = methods.example(key) | {"post": dialect}
                    code = nc.post(project)["nc"]
                    rust("verify", {"project": project, "nc": code})
                    nc.verify(project, rust("post", project)["nc"])

    def test_concave_polygon_and_island(self):
        j = methods.example("poly_pocket")
        p = j["parameters"]
        ring = [[0, 0], [27, 0], [27, 10], [20, 10], [20, 21], [0, 21]]
        island = [[6, 5], [12, 5], [9, 12]]
        p.update(boundary=ring, poly_islands=[island], side=0.35, floor=0.4)
        moves = methods.plan(j)["moves"]
        self.assertAlmostEqual(min(m["xyz"][2] for m in moves), 0.4 - p["depth"])
        for a, b in zip(moves, moves[1:]):
            if b["kind"] != "cut":
                continue
            for k in range(31):
                point = [u + (v - u) * k / 30 for u, v in zip(a["xyz"], b["xyz"])]
                for edges in [ring, island]:
                    d = min(
                        segment_distance(point, x, y)
                        for x, y in zip(edges, edges[1:] + edges[:1])
                    )
                    self.assertGreaterEqual(d + 1e-8, p["dia"] / 2 + p["side"])
                self.assertFalse(point[0] > 20 and point[1] > 10)
        p["poly_islands"] = [island, island]
        for f in [methods.plan, lambda j: rust("plan", j)]:
            with self.assertRaises(ValueError):
                f(j)

    def test_peck_and_synchronized_threads(self):
        j = methods.example("peck")
        j["parameters"]["holes"] = [[2, 7]]
        moves = methods.plan(j)["moves"]
        self.assertEqual(
            [m["xyz"][2] for m in moves if m["kind"] == "entry"], [-1.5, -3, -4]
        )
        self.assertTrue(all(m["xyz"][2] == 4 for m in moves if m["kind"] == "retract"))
        for hand, sign in [("left", -1), ("right", 1)]:
            t = methods.example("turn_thread")
            p = t["parameters"]
            p.update(starts=3, pitch=1.25, hand=hand, safe=4.5)
            paths = methods.plan(t)["moves"]
            self.assertEqual(
                {m["spindle_phase_deg"] for m in paths if m["kind"] == "entry"},
                {0, 120, 240},
            )
            for a, b in zip(paths, paths[1:]):
                if b["kind"] == "cut":
                    self.assertAlmostEqual(
                        b["spindle_phase_deg"] - a["spindle_phase_deg"],
                        sign * 360 * 20 / 3.75,
                    )
            code = nc.post(t)["nc"]
            self.assertIn("K3.7500000", code)
            for verify in [
                nc.verify,
                lambda t, n: rust("verify", {"project": t, "nc": n}),
            ]:
                with self.assertRaises(ValueError):
                    verify(t, code.replace("K3.75", "K3.76", 1))
            tap = methods.example("tap")
            tap["parameters"]["hand"] = hand
            self.assertIn("G33.1", nc.post(tap)["nc"])

    def test_height_grid_stock_transfer(self):
        j = methods.example("zrough")
        p = j["parameters"]
        first = feature_stock.simulate(j)
        near_tree(self, first, rust("simulate", j))
        grid = first["stock_grid"]
        self.assertEqual(grid[2][3], 0)
        self.assertIn(-4, grid[2])
        for y, row in enumerate(grid):
            for x, h in enumerate(row):
                self.assertLessEqual(p["top"][y][x], h)
        second = j | {
            "method": "rest_rough",
            "parameters": p | {"dia": 2, "step": 1, "stock_grid": grid},
        }
        rest = feature_stock.simulate(second)
        self.assertGreater(rest["removed_mm3"], 0)
        for a, b in zip(grid, rest["stock_grid"]):
            self.assertTrue(all(y <= x for x, y in zip(a, b)))
        second["parameters"]["stock_grid"] = p["top"]
        self.assertEqual(methods.plan(second)["moves"], [])
        self.assertEqual(rust("plan", second)["moves"], [])

    def test_mesh_cell_bound_including_vertical_wall(self):
        j = methods.example("mesh_rough")
        p = j["parameters"]
        p.update(nx=4, ny=3, cell=5, base=-8, mesh_origin=[10, 20, 30])
        # Sloping triangle has local height -6+x/2. The vertical wall at x=11
        # reaches only the second row; a cell-centre sampler would miss it.
        p["mesh"] = [
            [[10, 20, 24], [20, 20, 29], [10, 30, 24]],
            [[21, 26, 23], [21, 29, 23], [21, 27, 30]],
        ]
        result = methods.plan(j)
        near_tree(self, result, rust("plan", j))
        self.assertEqual(result["target_grid"][0][:2], [-3.5, -1])
        self.assertEqual(result["target_grid"][1][2], 0)
        self.assertEqual(result["target_grid"][2][3], -8)
        near_tree(self, feature_stock.simulate(j), rust("simulate", j))

    def test_spherical_ball_sweep(self):
        j = methods.example("scallop")
        p = j["parameters"]
        p.update(allow=0.2)
        rr = p["radius"]
        ball = p["dia"] / 2
        moves = methods.plan(j)["moves"]
        ring_angles = []
        for a, b in zip(moves, moves[1:]):
            tip = b["xyz"]
            if b["kind"] == "entry":
                ring_angles.append(math.atan2(math.hypot(*tip[:2]), tip[2] + rr + ball))
            if b["kind"] != "cut":
                continue
            v = [(x + y) / 2 for x, y in zip(a["xyz"], tip)]
            self.assertGreaterEqual(
                math.hypot(v[0], v[1], v[2] + rr + ball) - ball + 1e-8, rr + p["allow"]
            )
        outer = rr + ball + p["allow"] + p["chord"]
        for lo, hi in zip(ring_angles, ring_angles[1:]):
            half = (hi - lo) / 2
            ridge = outer * math.cos(half) - math.sqrt(
                ball**2 - (outer * math.sin(half)) ** 2
            )
            self.assertLessEqual(ridge - rr - p["allow"], p["scallop"] + 1e-8)

    def test_rotary_and_live_frames(self):
        j = methods.example("wrap_a")
        p = j["parameters"]
        p["wrap"] = [
            [0, 0],
            [5, 2 * math.pi * p["radius"]],
            [10, 3 * math.pi * p["radius"]],
        ]
        r = methods.plan(j)
        self.assertAlmostEqual(r["moves"][-1]["ac_deg"][0], 540)
        j["limits"]["A"] = [-180, 180]
        for planner in [methods.plan, lambda j: rust("plan", j)]:
            with self.assertRaises(ValueError):
                planner(j)
        for k, base in [("index5_pocket", "pocket"), ("live_radial_slot", "slot")]:
            j = methods.example(k)
            p = j["parameters"]
            p["c_deg"] = 31
            plain = methods.plan(methods.example(base))["moves"]
            r = methods.plan(j)["moves"]
            self.assertEqual(len(r), len(plain))
            for m, other in zip(r, plain):
                self.assertEqual(m["ac_deg"][1], 31)
                x, y, z = other["xyz"]
                self.assertEqual(
                    m["xyz"],
                    [x, y, z]
                    if k == "index5_pocket"
                    else [p["radius"] + z, y, -p["station"] - x],
                )

    @unittest.skipUnless(
        os.environ.get("RS274"), "requires LinuxCNC standalone interpreter"
    )
    def test_reference_interpreter(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            tbl = folder / "tool.tbl"
            tbl.write_text("T1 P1 Z0 D4\n")
            for k in [
                "poly_pocket",
                "tap",
                "zrough",
                "scallop",
                "surface_equidistant",
                "index5_pocket",
                "turn_thread",
                "turn_od",
            ]:
                with self.subTest(method=k):
                    src = folder / "operation.ngc"
                    src.write_text(nc.post(methods.example(k))["nc"])
                    res = subprocess.run(
                        [
                            os.environ["RS274"],
                            "-g",
                            "-t",
                            str(tbl),
                            "-v",
                            str(folder / "sim.var"),
                            str(src),
                        ],
                        cwd=folder,
                        text=True,
                        capture_output=True,
                        timeout=25,
                    )
                    self.assertEqual(res.returncode, 0, res.stderr)
                    self.assertIn("PROGRAM_END()", res.stdout, res.stderr)
