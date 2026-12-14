"""Climb, conventional and zigzag cutting directions in both cores."""

import copy
import unittest

from axiscam import direction, methods, nc, recipes
from test_engine import NATIVE as RUST, rust as native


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
    def test_retract_preserves_alternating_cut_direction(self):
        face = job("face", "zigzag", width=8, step=2, depth=2, down=2)
        continuous = methods.plan(face)
        self.assertEqual(continuous, methods.plan(face | {"zigzag_retract": False}))
        joined, = passes(continuous)
        lifted = methods.plan(face | {"zigzag_retract": True})
        self.assertEqual(passes(lifted), [joined[i:i+2] for i in range(0, 10, 2)])
        self.assertEqual([m["kind"] for m in lifted["moves"]], ["rapid", "entry", "cut", "retract"] * 5)
        for m in lifted["moves"]:
            if m["kind"] in ("rapid", "retract"):
                self.assertEqual(m["xyz"][2], face["parameters"]["safe"])
        for mode in ("climb", "conventional", "planned"):
            p = job("face", mode)
            self.assertEqual(methods.plan(p), methods.plan(p | {"zigzag_retract": True}))
        with self.assertRaisesRegex(ValueError, "zigzag_retract"):
            methods.plan(face | {"zigzag_retract": "false"})

    @unittest.skipUnless(RUST.exists(), "Rust CLI not built")
    def test_retract_across_strategies(self):
        for method in ("face", "pocket", "poly_pocket", "zrough", "mesh_rough", "slot", "index4_face",
                       "index5_pocket", "live_radial_slot", "flow", "radial", "steep_shallow", "mesh_radial",
                       "mesh_steep_shallow", "pencil_rest", "surface_equidistant", "mesh_scallop"):
            with self.subTest(method=method):
                p = job(method, "zigzag")
                lifted = p | {"zigzag_retract": True}
                rows = passes(methods.plan(lifted))
                self.assertGreater(len(rows), len(passes(methods.plan(p))))
                self.assertEqual(len(rows), len(passes(methods.plan(job(method)))))
                other = passes(native("plan", lifted))
                self.assertEqual(len(rows), len(other))
                for a, b in zip(rows, other):
                    self.assertEqual(len(a), len(b))
                    for x, y in zip(a[0] + a[-1], b[0] + b[-1]):
                        self.assertAlmostEqual(x, y, places=8)

    def test_face_rows(self):
        # Face rows step over in +Y, so the uncut stock lies in +Y.
        for mode, right in (("climb", True), ("conventional", False)):
            for row in passes(methods.plan(job("face", mode))):
                self.assertEqual(material_right(row, [0, 1]), right, mode)
        for method in ("face", "index4_face", "index5_face", "live_radial_flat"):
            layers = passes(methods.plan(job(method, "zigzag", width=8, step=2, depth=4, down=2)))
            self.assertEqual(len(layers), 2, method)
            axis = 2 if method == "live_radial_flat" else 0
            for layer in layers:
                self.assertEqual(len(layer), 10)
                self.assertEqual(len({p[2-axis] for p in layer}), 1)
                signs = [b[axis] > a[axis] for a, b in zip(layer[::2], layer[1::2])]
                self.assertTrue(all(a != b for a, b in zip(signs, signs[1:])))
                for a, b in zip(layer[1::2], layer[2::2]):
                    self.assertEqual(a[axis], b[axis])
                    self.assertEqual(b[1] - a[1], 2)

    def test_split_rows_keep_clear_of_islands(self):
        island = [[8, 4], [12, 4], [12, 8], [8, 8]]
        for method, shape in [
            ("pocket", dict(width=12, length=20, islands=[[8, 4, 12, 8]])),
            ("poly_pocket", dict(boundary=[[0, 0], [20, 0], [20, 12], [0, 12]], poly_islands=[island])),
        ]:
            result = methods.plan(job(method, "zigzag", depth=2, down=2, step=2, dia=4, **shape))
            paths = passes(result)
            self.assertGreater(len(paths), 1)
            rows = []
            for path in paths:
                for a, b in zip(path, path[1:]):
                    self.assertTrue(recipes.raster_ring_clear(methods.Context(), a, b, island, 2))
                    if a[1] == b[1]:
                        rows.append((a[1], a[0], b[0]))
            self.assertEqual([r for r in rows if r[0] == 4], [(4, 18, 14), (4, 6, 2)])
            self.assertEqual([r for r in rows if r[0] == 6], [(6, 2, 6), (6, 14, 18)])

    def test_concave_corner_blocks_short_turn(self):
        # Both endpoints are clear, but the intervening point is too close.
        ring = [[0, 0], [20, 0], [20, 4], [14, 5], [20, 6], [20, 10], [0, 10]]
        self.assertFalse(recipes.raster_ring_clear(methods.Context(), [12.2, 4], [12.2, 6], ring, 2))

    def test_adjacent_surface_rows_do_not_bridge_missing_faces(self):
        mesh = []
        for lo, hi in [(0, 2), (2.5, 4)]:
            a, b, c, d = [0, lo, 0], [8, lo, 0], [8, hi, 0], [0, hi, 0]
            mesh.extend([[a, b, c], [a, c, d]])
        project = job("mesh_steep_shallow", "zigzag", surface_mesh=mesh, surface_step=1)
        plans = [methods.plan(project)]
        if RUST.exists():
            plans.append(native("plan", project))
        for plan in plans:
            first, second = passes(plan)
            self.assertEqual(first[-1][:2], [8, 2])
            self.assertEqual(second[0][:2], [8, 3])
            self.assertTrue(all(p[1] <= 2 for p in first))
            self.assertTrue(all(p[1] >= 2.5 for p in second))

    def test_surface_and_grid_turns(self):
        for method in ("zrough", "mesh_rough", "flow", "radial", "mesh_radial", "mesh_steep_shallow", "pencil_rest"):
            original = passes(methods.plan(job(method)))
            rows = passes(methods.plan(job(method, "zigzag")))
            self.assertLess(len(rows), len(original), method)
            if method in ("flow", "radial", "pencil_rest"):
                self.assertEqual(len(rows), 1)
        slots = passes(methods.plan(job("slot", "zigzag", channel=4, dia=4)))
        self.assertEqual(slots[0][-1][:2], slots[1][0][:2])
        wide = passes(methods.plan(job("slot", "zigzag")))
        self.assertEqual(len(wide), 2)
        for layer in wide:
            self.assertAlmostEqual(layer[1][0], layer[2][0])
            self.assertAlmostEqual(layer[1][0], layer[-1][0])

    @unittest.skipUnless(RUST.exists(), "Rust CLI not built")
    def test_zigzag_nc_roundtrip(self):
        for method in ("face", "pocket", "poly_pocket", "zrough", "mesh_rough", "slot", "index4_face",
                       "index5_pocket", "mesh_radial", "flow", "radial", "mesh_steep_shallow", "pencil_rest",
                       "surface_equidistant", "mesh_scallop"):
            with self.subTest(method=method):
                project = job(method, "zigzag")
                native("verify", {"project": project, "nc": nc.post(project)["nc"]})
                nc.verify(project, native("post", project)["nc"])
                if method in ("face", "poly_pocket", "index5_pocket", "mesh_radial", "surface_equidistant"):
                    lifted = project | {"zigzag_retract": True}
                    native("verify", {"project": lifted, "nc": nc.post(lifted)["nc"]})
                    nc.verify(lifted, native("post", lifted)["nc"])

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
        full = ("face", "rect_profile", "pocket", "mesh_radial", "waterline", "surface_equidistant")
        for method in full + ("mesh_scallop", "mesh_rest_corner", "poly_pocket", "zrough", "mesh_rough", "index4_face", "index5_pocket",
                              "live_radial_slot", "live_radial_flat", "flow", "radial", "mesh_steep_shallow", "pencil_rest"):
            for mode in (("climb", "conventional", "zigzag") if method in full else ("zigzag",)):
                project = job(method, mode)
                rust = native("plan", project)
                python = methods.plan(copy.deepcopy(project))
                self.assertEqual(rust["reversed_passes"], python["reversed_passes"])
                self.assertEqual(len(rust["moves"]), len(python["moves"]), (method, mode))
                for a, b in zip(rust["moves"], python["moves"]):
                    self.assertEqual(a.get("path"), b.get("path"))
                    self.assertEqual(a.get("ac_deg"), b.get("ac_deg"))
                    self.assertEqual(a["kind"], b["kind"])
                    for u, v in zip(a["xyz"], b["xyz"]):
                        self.assertAlmostEqual(u, v, places=9)


if __name__ == "__main__":
    unittest.main()
