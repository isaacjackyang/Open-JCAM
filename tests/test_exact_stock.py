"""Analytic volume checks for OCCT solids, CAD precision and native CLI parity."""

import base64
from copy import deepcopy
import json
import math
from pathlib import Path
import subprocess
import unittest
from axiscam import exact_stock, methods, parts
from axiscam.step_import import import_file
from axiscam.exact_runner import run
from test_engine import ROOT, NATIVE, rust
from test_cutting_conditions import simple
from test_fixture_routing import rotary_project


def slot_part():
    p = simple("slot")
    p["operations"][0]["job"]["parameters"].update(length=8, depth=1, down=1, channel=4)
    p["inspection_stock"] = {
        "min_mm": [-4, -4, -2],
        "max_mm": [14, 6, 0],
        "pitch_mm": 0.25,
    }
    return p


def indexed_drill_part(c=0):
    p = rotary_project(90,c)
    p["operations"][0]["job"]["parameters"].update(holes=[[0,0]],depth=4)
    low = [-5,-3,-3] if c else [-3,-5,-3]
    high = [0,3,3] if c else [9,0,3]
    p["inspection_stock"] = {"min_mm":low,"max_mm":high,"pitch_mm":0.25}
    pivot = [3,-2,1]
    p["machine"]["pivot_mm"] = pivot
    p["setups"][0]["origin_mm"] = pivot
    return p


@unittest.skipUnless(Path("/usr/lib/freecad/lib").exists(), "requires native OCCT")
class ExactStock(unittest.TestCase):
    def test_indexed_drilling_in_one_material_frame(self):
        volume = lambda depth: math.pi * 1.5**2 * (depth - 1 / math.tan(math.radians(59)))
        for c in (0,90):
            with self.subTest(c=c):
                p = indexed_drill_part(c)
                if c == 0:
                    p["setups"].append(dict(p["setups"][0], id="second", wcs=55,
                                           model_origin_mm=[6,0,0], model_axes=[[0,0,1],[0,1,0],[-1,0,0]]))
                    p["operations"].append(dict(p["operations"][0], id="Second",setup="second"))
                report = parts.plan(p)
                code = parts.post(p)["nc"]
                self.assertEqual(code, rust("post",p)["nc"])
                entry = next(i for i,row in enumerate(report["trace"]) if row["kind"] == "entry")
                start = exact_stock.simulate({"project":p,"step":0})
                mid = exact_stock.simulate({"project":p,"step":entry-.25})
                end = exact_stock.simulate(p)
                native = rust("exact-stock",{"project":p,"display_mm":0.01})
                self.assertEqual(start["removed_mm3"],0)
                # The entry runs from 4 mm above the blank to a 4 mm depth.
                self.assertAlmostEqual(mid["removed_mm3"],volume(2),places=6)
                self.assertAlmostEqual(end["removed_mm3"],volume(4)*(2 if c == 0 else 1),places=6)
                self.assertAlmostEqual(end["removed_mm3"],native["removed_mm3"],places=6)
                self.assertEqual(end["positioning_contact_steps"],[])
                self.assertEqual({f["pass_index"] for f in end["faces"] if f["pass_index"] >= 0},
                                 {0,1} if c == 0 else {0})

    def test_indexed_mode_rejects_unverified_rotation(self):
        p = indexed_drill_part()
        unverified = deepcopy(p)
        unverified["inspection_stock"]["max_mm"] = [9,3,45]
        changing = deepcopy(p)
        changing["operations"][0] = dict(id="Wrap",tool=p["tools"][0]["id"],setup="top",
                                         job=methods.example("rotary_a"))
        for calculate in (exact_stock.simulate,lambda request:rust("exact-stock",request)):
            with self.assertRaisesRegex(ValueError,"cannot verify stock clearance while indexing"):
                calculate(unverified)
            with self.assertRaisesRegex(ValueError,"fixed rotary angles during cutting"):
                calculate(changing)

    def test_capsule_slot_checkpoint_colour_and_recut(self):
        p = slot_part()
        p["operations"].append(dict(p["operations"][0], id="repeat"))
        blank = exact_stock.simulate({"project": p, "step": 0})
        self.assertEqual(blank["removed_mm3"], 0)
        report = exact_stock.simulate(p)
        # Flat cutter footprint is a rectangle plus two exact semicircles.
        self.assertAlmostEqual(report["removed_mm3"], 8 * 4 + math.pi * 4, places=7)
        self.assertTrue(
            all(
                f["pass_index"] < 0
                or report["passes"][f["pass_index"]]["operation"] != "repeat"
                for f in report["faces"]
            )
        )
        check = rust("exact-stock", {"project": p, "display_mm": 0.01})
        self.assertAlmostEqual(
            check["remaining_mm3"], report["remaining_mm3"], places=7
        )
        self.assertEqual(report["target_status"], "no_target")

    def test_analytic_ball_drill_arc_and_tangency(self):
        worker = (ROOT / "axiscam/exact_worker.py").read_text()
        r = 1
        depth = 1
        length = 5
        for shape in ["flat", "ball", "drill", "arc", "tangent"]:
            tool = dict(
                shape="flat" if shape in ("arc", "tangent") else shape,
                radius_mm=r,
                flute_mm=5,
                angle_deg=90,
            )
            a = [0, 0, -depth]
            b = [length, 0, -depth]
            expected = 2 * r * length + math.pi * r * r
            if shape == "ball":
                expected = math.pi / 2 * length + 2 * math.pi / 3
            if shape == "drill":
                a = [0, 0, 2]
                b = [0, 0, -1]
                expected = math.pi / 3
            if shape == "arc":
                a = [3, 0, -1]
                b = [0, 3, -1]
                tool["arc_center"] = [0, 0]
                expected = 2 * 3 * math.pi / 2 + math.pi
            if shape == "tangent":
                a[2] = b[2] = 0
                expected = 0
            d = dict(
                bounds_mm=[[-3, -3, -4], [8, 6, 0]],
                bounds_source="explicit",
                tools=[tool],
                passes=[],
                segments=[[1, 0, 0, a, b, True], [2, 0, 0, b, a, True]],
                last_step=2,
                step=2,
                display_mm=0.05,
                setup={},
            )
            report = run(d, worker)
            self.assertAlmostEqual(report["removed_mm3"], expected, places=6, msg=shape)

    def test_partial_slot_and_pass_boundaries(self):
        from axiscam.stock_history import history

        project = slot_part()
        project["operations"].append(dict(project["operations"][0], id="repeat"))
        preview = {"project": project, "playback": True}
        grid = history(preview)
        native = rust("stock-history", preview)
        self.assertEqual(grid["passes"], native["passes"])
        self.assertEqual(len(grid["passes"]), 2)
        steps = [frame[0] for frame in grid["frames"]]
        self.assertTrue(any(step % 1 for step in steps))
        self.assertEqual(steps, [frame[0] for frame in native["frames"]])
        def heights(report):
            cells = {}
            for _, _, delta in report["frames"]:
                cells.update(zip(delta[::2], delta[1::2]))
            return cells
        self.assertEqual(heights(grid), heights(history(project)))
        stop = grid["passes"][1]["first_step"] - 1
        half = exact_stock.simulate({"project": project, "step": 3.5})
        full = exact_stock.simulate({"project": project, "step": stop})
        self.assertAlmostEqual(half["removed_mm3"], math.pi * 4 + 4 * 4)
        self.assertAlmostEqual(full["removed_mm3"], math.pi * 4 + 8 * 4)
        self.assertAlmostEqual(full["removed_mm3"], exact_stock.simulate(project)["removed_mm3"])

    def test_tangent_arc_slot_two_depths(self):
        project = json.loads((ROOT / "examples/arc.part.json").read_text())
        report = exact_stock.simulate(project)
        # A 270° centerline, radius 12, Ø4 cutter and total depth 4.
        area = 4 * (12 * 1.5 * math.pi) + math.pi * 2**2
        self.assertAlmostEqual(report["removed_mm3"], 4 * area, places=6)

    def test_native_target_follows_workpiece_placement(self):
        p=slot_part()
        p["inspection_stock"].update(min_mm=[0,0,-5],max_mm=[24,16,0])
        p["cad"]=import_file(ROOT / "examples/drill-plate.step")
        p["setups"][0]["model_origin_mm"]=[10,20,0]
        expected=exact_stock.simulate({"project":p,"step":0})
        # Rotate and translate both the solid and its setup. The stock comparison
        # must agree in setup coordinates, although the original STEP stays byte-identical.
        def point(q):
            return [50-q[1], q[0]+2, q[2]+3]
        cad=p["cad"]
        cad["exchange_placement"]={"rotation":[[0,-1,0],[1,0,0],[0,0,1]],"offset_mm":[50,2,3]}
        for face in cad["faces"]:
            face["triangles_mm"]=[[point(v) for v in tri] for tri in face["triangles_mm"]]
        for edge in cad["edges"]:
            edge["points_mm"]=[point(v) for v in edge["points_mm"]]
            if "circle" in edge:
                edge["circle"]["center_mm"]=point(edge["circle"]["center_mm"])
        p["setups"][0].update(model_origin_mm=point([10,20,0]), model_axes=[[0,1,0],[-1,0,0],[0,0,1]])
        for calculate in (exact_stock.simulate, lambda req:rust("exact-stock",req)):
            result=calculate({"project":p,"step":0})
            self.assertAlmostEqual(result["missing_mm3"],expected["missing_mm3"],places=6)
            self.assertAlmostEqual(result["residual_mm3"],expected["residual_mm3"],places=6)

    def test_native_target_and_iges_surface(self):
        p = slot_part()
        p["inspection_stock"].update(min_mm=[0, 0, -5], max_mm=[24, 16, 0])
        p["setups"][0]["model_origin_mm"] = [10, 20, 0]
        p["cad"] = import_file(ROOT / "examples/drill-plate.step")
        before = exact_stock.simulate({"project": p, "step": 0})
        self.assertAlmostEqual(before["gouge_mm3"], 0)
        self.assertGreater(before["residual_mm3"], 0)
        cut = exact_stock.simulate(p)
        self.assertGreater(cut["gouge_mm3"], 0)
        self.assertAlmostEqual(
            cut["removed_mm3"],
            before["residual_mm3"] - cut["residual_mm3"] + cut["gouge_mm3"],
            places=6,
        )
        path = ROOT / "examples/open-cylinder.igs"
        coarse = import_file(path, deflection_mm=0.1)
        fine = json.loads(
            subprocess.check_output(
                [NATIVE, "import-iges", path, "--deflection-mm", ".001"]
            )
        )
        self.assertEqual(coarse["kind"], "iges_topology")
        self.assertEqual(coarse["sha256"], fine["sha256"])
        self.assertGreater(
            len(fine["faces"][0]["triangles_mm"]),
            len(coarse["faces"][0]["triangles_mm"]),
        )
        self.assertEqual(base64.b64decode(fine["exchange_base64"]), path.read_bytes())
        p["cad"] = fine
        result = exact_stock.simulate(p)
        self.assertEqual(result["target_status"], "open_surface")
        self.assertNotIn("residual_mm3", result)
        p["cad"]["sha256"] = "wrong"
        with self.assertRaisesRegex(ValueError, "revision mismatch"):
            exact_stock.simulate(p)
