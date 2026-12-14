"""Automatic rest-material corner cleanup (mesh_rest_corner) in both cores."""

import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from axiscam import methods
from test_engine import NATIVE as RUST


def quad(a, b, c, d):
    return [[a, b, c], [a, c, d]]


def pocket(w=40, h=30, depth=10, rim=10):
    m = quad([0, 0, -depth], [w, 0, -depth], [w, h, -depth], [0, h, -depth])
    m += quad([0, 0, 0], [w, 0, 0], [w, 0, -depth], [0, 0, -depth])
    m += quad([w, 0, 0], [w, h, 0], [w, h, -depth], [w, 0, -depth])
    m += quad([w, h, 0], [0, h, 0], [0, h, -depth], [w, h, -depth])
    m += quad([0, h, 0], [0, 0, 0], [0, 0, -depth], [0, h, -depth])
    m += quad([-rim, -rim, 0], [w + rim, -rim, 0], [w, 0, 0], [0, 0, 0])
    m += quad([w + rim, -rim, 0], [w + rim, h + rim, 0], [w, h, 0], [w, 0, 0])
    m += quad([w + rim, h + rim, 0], [-rim, h + rim, 0], [0, h, 0], [w, h, 0])
    m += quad([-rim, h + rim, 0], [-rim, -rim, 0], [0, 0, 0], [0, h, 0])
    return m


def job(**changes):
    project = methods.example("mesh_rest_corner")
    project["parameters"].update(changes)
    return project


class RestCorner(unittest.TestCase):
    def test_same_ball_cleanup_uses_allowance_only_in_concave_areas(self):
        options = dict(previous_dia=4, previous_allow=0.32, allow=0.2, rest_mode="multi")
        valley = methods.plan(job(**options))
        self.assertGreater(valley["rest_passes"], 0)
        for m in valley["moves"]:
            self.assertLessEqual(abs(m["xyz"][0]-10), 1)
        slope = quad([0,0,-1], [20,0,-1], [20,20,-3], [0,20,-3])
        self.assertEqual(methods.plan(job(surface_mesh=slope, **options))["moves"], [])
        for dia, leave in [(4,0.2), (4,0.1), (8,0.32)]:
            with self.assertRaisesRegex(ValueError, "same-tool cleanup"):
                methods.plan(job(previous_dia=dia, previous_allow=leave, allow=0.2))

    def test_v_valley_pencil_follows_the_bottom(self):
        result = methods.plan(job())
        # A ball of radius R in a V with 26.57° flanks stops R(1/cos - 1) above the vertex.
        self.assertAlmostEqual(result["max_rest_mm"], 3 * (5**0.5 / 2 - 1), places=5)
        self.assertEqual(result["rest_passes"], 1)
        cuts = [m["xyz"] for m in result["moves"] if m["kind"] in ("entry", "cut")]
        self.assertTrue(all(abs(p[0] - 10) < 1e-9 for p in cuts))
        self.assertAlmostEqual(cuts[0][2], -6 + 2.001 * 5**0.5 / 2 - 2, places=9)
        self.assertEqual((cuts[0][1], cuts[-1][1]), (0, 20))

    def test_multi_covers_the_rest_band_both_ways(self):
        result = methods.plan(job(rest_mode="multi"))
        cuts = [m["xyz"] for m in result["moves"] if m["kind"] in ("entry", "cut")]
        xs = {round(p[0], 6) for p in cuts}
        self.assertLessEqual(max(xs) - min(xs), 4)
        self.assertGreater(result["rest_passes"], 10)
        lines = {m["path"] for m in result["moves"]}
        self.assertEqual(len(lines), result["rest_passes"])

    def test_pocket_corners_are_cleaned_at_the_wall_foot(self):
        result = methods.plan(job(surface_mesh=pocket(), dia=4, previous_dia=12))
        cuts = [m["xyz"] for m in result["moves"] if m["kind"] in ("entry", "cut")]
        floor = [p for p in cuts if p[2] < -9.9]
        self.assertTrue(floor)
        # Floor passes stay where the 4 mm ball still touches the floor next to a wall.
        for x, y, _ in floor:
            near = min(x, 40 - x, y, 30 - y)
            self.assertTrue(2 <= near <= 6, (x, y))
        for m in result["moves"]:
            if m["kind"] in ("rapid", "retract"):
                self.assertGreater(m["xyz"][2], 0)

    def test_rejections(self):
        with self.assertRaisesRegex(ValueError, "reference tool must be larger"):
            methods.plan(job(previous_dia=4))
        with self.assertRaisesRegex(ValueError, "no rest material"):
            flat = quad([0, 0, -1], [20, 0, -1], [20, 20, -1], [0, 20, -1])
            methods.plan(job(surface_mesh=flat))
        with self.assertRaisesRegex(ValueError, "stepover exceeds"):
            methods.plan(job(surface_step=5))

    def test_progress_is_reported(self):
        seen = []
        ctx = methods.Context()
        ctx.on_progress = lambda stage, done, total: seen.append((stage, done, total))
        from axiscam import rest_corner

        rest_corner.plan(ctx, job()["parameters"])
        self.assertEqual(seen[-1][0], "rest")
        self.assertEqual(seen[-1][1], seen[-1][2])

    @unittest.skipUnless(RUST.exists(), "Rust CLI not built")
    def test_rust_parity(self):
        for project in (job(), job(rest_mode="multi"), job(surface_mesh=pocket(), dia=4, previous_dia=12),
                        job(previous_dia=4,previous_allow=0.32,allow=0.2,rest_mode="multi"),
                        job(surface_mesh=pocket(16,12,4,2),previous_dia=4,previous_allow=0.1,allow=0.05,rest_mode="multi")):
            with tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp) / "job.json"
                path.write_text(json.dumps(project))
                out = subprocess.run([str(RUST), "plan", str(path)], capture_output=True, text=True, check=True)
                rust = json.loads(out.stdout)
                python = methods.plan(project)
                self.assertEqual(len(rust["moves"]), len(python["moves"]))
                for a, b in zip(rust["moves"], python["moves"]):
                    self.assertEqual((a["kind"], a["path"]), (b["kind"], b["path"]))
                    for u, v in zip(a["xyz"], b["xyz"]):
                        self.assertAlmostEqual(u, v, places=9)


if __name__ == "__main__":
    unittest.main()
