"""Climb, conventional and zigzag cutting directions in both cores."""

import copy
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from axiscam import direction, methods

ROOT = Path(__file__).resolve().parents[1]
RUST = ROOT / "rust" / "target" / "release" / "open-jcam"


def job(method, mode=None, **params):
    project = methods.example(method)
    project["parameters"].update(params)
    if mode:
        project["cut_direction"] = mode
    return project


def passes(result):
    out, cur = [], None
    for m in result["moves"]:
        if m["kind"] == "entry":
            cur = [m["xyz"]]
        elif m["kind"] == "cut" and cur is not None:
            cur.append(m["xyz"])
        elif cur is not None:
            out.append(cur)
            cur = None
    return out


def material_right(path, uncut):
    """Uncut side lies right of travel, i.e. climb milling with an M3 spindle."""
    d = [path[-1][0] - path[0][0], path[-1][1] - path[0][1]]
    return d[0] * uncut[1] - d[1] * uncut[0] < 0


class CutDirection(unittest.TestCase):
    def test_face_rows(self):
        # Face rows step over in +Y, so the uncut stock lies in +Y.
        for mode, right in (("climb", True), ("conventional", False)):
            for row in passes(methods.plan(job("face", mode))):
                self.assertEqual(material_right(row, [0, 1]), right, mode)
        rows = passes(methods.plan(job("face", "zigzag")))
        signs = [row[-1][0] > row[0][0] for row in rows]
        self.assertTrue(all(a != b for a, b in zip(signs, signs[1:])))

    def test_profiles_follow_the_material_side(self):
        cases = [("inside", "climb", True), ("inside", "conventional", False), ("outside", "climb", False), ("outside", "conventional", True)]
        for offset, mode, ccw in cases:
            for loop in passes(methods.plan(job("rect_profile", mode, offset=offset))):
                self.assertEqual(direction.area(loop) > 0, ccw, (offset, mode))

    def test_dome_waterlines_climb_clockwise(self):
        loops = [p for p in passes(methods.plan(job("waterline", "climb"))) if abs(direction.area(p)) > 1]
        self.assertTrue(loops)
        self.assertTrue(all(direction.area(p) < 0 for p in loops))

    def test_planned_and_exempt_jobs_stay_unchanged(self):
        for method in ("face", "drill", "helix_bore", "trochoid", "turn_od"):
            base = methods.plan(job(method))
            for mode in ("planned",) if method == "face" else ("planned", "climb"):
                result = methods.plan(job(method, mode))
                self.assertEqual(result["moves"], base["moves"], (method, mode))
        self.assertNotIn("reversed_passes", methods.plan(job("face", "planned")))

    def test_climb_and_conventional_are_complementary(self):
        for method in ("pocket", "poly_pocket", "zrough", "mesh_radial", "surface_equidistant"):
            a = methods.plan(job(method, "climb"))["reversed_passes"]
            b = methods.plan(job(method, "conventional"))["reversed_passes"]
            decided = len([p for p in passes(methods.plan(job(method))) if len(p) > 1])
            self.assertEqual(a + b, decided, method)

    def test_unknown_mode_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "cut_direction"):
            methods.plan(job("face", "both"))

    @unittest.skipUnless(RUST.exists(), "Rust CLI not built")
    def test_rust_parity(self):
        for method in ("face", "rect_profile", "pocket", "mesh_radial", "waterline", "surface_equidistant"):
            for mode in ("climb", "conventional", "zigzag"):
                project = job(method, mode)
                with tempfile.TemporaryDirectory() as tmp:
                    path = Path(tmp) / "job.json"
                    path.write_text(json.dumps(project))
                    out = subprocess.run([str(RUST), "plan", str(path)], capture_output=True, text=True, check=True)
                rust = json.loads(out.stdout)
                python = methods.plan(copy.deepcopy(project))
                self.assertEqual(rust["reversed_passes"], python["reversed_passes"])
                for a, b in zip(rust["moves"], python["moves"]):
                    self.assertEqual(a["kind"], b["kind"])
                    for u, v in zip(a["xyz"], b["xyz"]):
                        self.assertAlmostEqual(u, v, places=9)


if __name__ == "__main__":
    unittest.main()
