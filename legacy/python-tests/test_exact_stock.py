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
from axiscam.freecad_runtime import resolve_runtime
from test_engine import ROOT, NATIVE, rust
from test_cutting_conditions import simple
from test_fixture_routing import rotary_project
from test_parts import rtcp_trim_project

def has_freecad():
    try:
        resolve_runtime()
        return True
    except ValueError:
        return False


FREECAD = has_freecad()


def linked_occt():
    """Whether the native engine links Open CASCADE (and OPEN_JCAM_CAD_KERNEL does not select
    FreeCAD), so the B-rep checks need no FreeCAD."""
    if not NATIVE.is_file():
        return False
    p = subprocess.run([str(NATIVE), "occt-version"], capture_output=True, text=True)
    return p.returncode == 0


OCCT = linked_occt()


def read_cad(path, deflection_mm=0.05):
    """Read STEP or IGES with the engine's linked Open CASCADE, or else with FreeCAD."""
    if not OCCT:
        return import_file(path, deflection_mm=deflection_mm)
    command = "import-iges" if Path(path).suffix.lower() in (".igs", ".iges") else "import-step"
    p = subprocess.run([str(NATIVE), command, str(path), "--deflection-mm", str(deflection_mm)],
                       capture_output=True, text=True)
    if p.returncode:
        raise ValueError(p.stderr)
    return json.loads(p.stdout)


def kernel(descriptor, worker):
    """Run an exact-stock descriptor in the engine's linked Open CASCADE, or else in FreeCAD's
    worker. OPEN_JCAM_CAD_KERNEL=freecad selects FreeCAD throughout."""
    if not OCCT:
        return run(descriptor, worker)
    return rust("exact-run", descriptor)


def slot_part():
    p = simple("slot")
    p["operations"][0]["job"]["parameters"].update(length=8, depth=1, down=1, channel=4)
    p["inspection_stock"] = {
        "min_mm": [-4, -4, -2],
        "max_mm": [14, 6, 0],
        "pitch_mm": 0.25,
    }
    return p


def v_cutter_part(method="engrave"):
    p = simple(method)
    params = p["operations"][0]["job"]["parameters"]
    p["inspection_stock"] = {"min_mm": [-4, -4, -5], "max_mm": [12, 4, 0], "pitch_mm": .5}
    if method == "engrave":
        params["width_path"] = [[0, 0, 1], [8, 0, 1]]
    else:
        params["path"] = [[0, 0], [8, 0]]
        p["inspection_stock"]["min_mm"][1] = 0
    return p


def thread_mill_part():
    p = simple("drill")
    p["tools"][0]["diameter_mm"] = 4
    p["tools"][1].update(role="form", diameter_mm=3)
    p["tools"][1]["thread_mill_sections"] = [
        dict(start_mm=.1, end_mm=.35, start_diameter_mm=2, end_diameter_mm=3),
        dict(start_mm=.35, end_mm=.6, start_diameter_mm=3, end_diameter_mm=2),
    ]
    p["operations"][0]["job"]["parameters"].update(holes=[[0, 0]], depth=4)
    job = methods.example("thread_mill")
    job["parameters"].update(holes=[[0, 0]], hole_dia=5, pilot=4, depth=1.5, pitch=1, chord=.05)
    p["operations"].append(dict(id="Thread", tool="T2", setup="top", job=job))
    p["inspection_stock"] = {"min_mm": [-4, -4, -5], "max_mm": [4, 4, 0], "pitch_mm": .5}
    return p


def hole_finish_part(method="counterbore"):
    p = simple("drill")
    p["tools"][0].update(diameter_mm=4, point_angle_deg=180)
    p["tools"][1].update(role="drill", diameter_mm=6, cutting_sections=[
        dict(start_mm=0, end_mm=.5, start_diameter_mm=4.5, end_diameter_mm=6),
        dict(start_mm=.5, end_mm=1.2, start_diameter_mm=6, end_diameter_mm=6),
    ])
    p["operations"][0]["job"]["parameters"].update(holes=[[0, 0]], depth=6)
    job = methods.example(method)
    job["parameters"].update(holes=[[0, 0]], hole_dia=6, pilot=4, depth=3)
    p["operations"].append(dict(id="Finish", tool="T2", setup="top", job=job))
    p["inspection_stock"] = {"min_mm": [-4, -4, -7], "max_mm": [4, 4, 0], "pitch_mm": .5}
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


def rotary_slot_part():
    p = indexed_drill_part()
    job = methods.example("rotary_a")
    job["parameters"].update(rot_path=[[0, 0, 14], [2, .4, 13.8]])
    p["operations"] = [dict(id="Wrap", tool="T1", setup="top", job=job)]
    p["inspection_stock"].update(min_mm=[-3, -3, 12], max_mm=[5, 3, 14.5])
    return p


def five_axis_trim_part():
    def tool_axis(a, c):
        a, c = math.radians(a), math.radians(c)
        return [math.sin(a)*math.sin(c), math.sin(a)*math.cos(c), math.cos(a)]

    p = indexed_drill_part(90)
    job = methods.example("trim5")
    low = [[0, 0, -.4], [2, 0, -.7]]
    high = [[x + 4*v for x, v in zip(tip, tool_axis(a,c))]
            for tip, a, c in zip(low, [5, 5.25], [10, 10.25])]
    job["parameters"].update(ruled_low=low, ruled_high=high, dia=4, flute=8, safe=4)
    p["operations"] = [dict(id="Five", setup="top", tool="T1", job=job)]
    p["inspection_stock"].update(min_mm=[-3, -4, -1.5], max_mm=[6, 0, 0])
    return p


@unittest.skipUnless(FREECAD or OCCT, "requires FreeCAD or a native engine built with Open CASCADE")
class ExactStock(unittest.TestCase):
    def test_hole_finishing_subtracts_only_the_reamed_or_bored_annulus(self):
        # The first half millimetre sweeps the taper, then the full cylinder.
        # The prior 4 mm hole extends beyond the entire finishing depth.
        lead = .5 * ((2.25**2 + 2.25 * 3 + 3**2) / 3 - 2**2)
        pilot = 6 * 2**2 * math.pi
        expected = pilot + math.pi * (lead + 2.5 * (3**2 - 2**2))
        for method in ("ream", "bore", "counterbore", "enlarge"):
            with self.subTest(method=method):
                p = hole_finish_part(method)
                trace = parts.plan(p)["trace"]
                last_begin = max(i for i, move in enumerate(trace) if move["kind"] == "begin")
                enter = next(i for i in range(last_begin, len(trace)) if trace[i]["kind"] == "entry")
                for simulate in (exact_stock.simulate, lambda req: rust("exact-stock", req)):
                    self.assertAlmostEqual(simulate({"project": p, "step": enter - 1})["removed_mm3"], pilot, places=6)
                    final = simulate(p)
                    self.assertAlmostEqual(final["removed_mm3"], expected, places=6)
                    self.assertEqual({-1, 0, 1}, {f["pass_index"] for f in final["faces"]})
                    self.assertTrue(any(f["surface"] == "Part::GeomCone" and f["pass_index"] == 1 for f in final["faces"]))

    def test_common_cutting_fields_and_legacy_profile_agree(self):
        p = thread_mill_part()
        after = len(parts.plan(p)["trace"]) - 4
        old = exact_stock.simulate({"project": p, "step": after - .5})
        tool = p["tools"][1]
        tool["cutting_sections"] = tool.pop("thread_mill_sections")
        new = rust("exact-stock", {"project": p, "step": after - .5})
        self.assertAlmostEqual(old["removed_mm3"], new["removed_mm3"], places=6)
        tool["thread_mill_sections"] = tool["cutting_sections"]
        for plan in (parts.plan, lambda proj: rust("plan", proj)):
            with self.assertRaisesRegex(ValueError, "provide one cutting profile per tool"):
                plan(p)
        p = hole_finish_part()
        del p["tools"][1]["cutting_sections"]
        self.assertEqual(parts.post(p)["nc"], rust("post", p)["nc"])
        for simulate in (exact_stock.simulate, lambda req: rust("exact-stock", req)):
            with self.assertRaisesRegex(ValueError, "exact hole finishing requires measured cutting sections"):
                simulate(p)

    def test_internal_thread_mill_uses_measured_teeth_after_a_pilot(self):
        p = thread_mill_part()
        trace = parts.plan(p)["trace"]
        start = max(i for i, m in enumerate(trace) if m["kind"] == "begin")
        engaged = next(i for i in range(start, len(trace)) if trace[i]["kind"] == "cut")
        step = engaged + 2.5
        outputs = []
        for simulate in (exact_stock.simulate, lambda req: rust("exact-stock", req)):
            pilot = simulate({"project": p, "step": engaged - 1})
            partial = simulate({"project": p, "step": step})
            final = simulate({"project": p})
            self.assertLess(pilot["removed_mm3"], partial["removed_mm3"])
            self.assertLess(partial["removed_mm3"], final["removed_mm3"])
            self.assertAlmostEqual(final["removed_mm3"], 42.415791740178406, places=6)
            self.assertEqual({-1, 0, 1}, {face["pass_index"] for face in final["faces"]})
            self.assertTrue(any(f["surface"] == "Part::GeomCone" and f["pass_index"] == 1 for f in final["faces"]))
            outputs.append(partial["removed_mm3"])
        self.assertAlmostEqual(*outputs, places=6)

    def test_external_thread_mill_uses_cylindrical_and_separated_sections(self):
        p = thread_mill_part()
        p["operations"] = p["operations"][1:]
        job = methods.example("thread_external")
        job["parameters"].update(radius=2.5, thread_depth=.5, depth=1, pitch=1, chord=.1, hand="left")
        p["operations"][0]["job"] = job
        p["inspection_stock"].update(min_mm=[-2.4, -.3, -1], max_mm=[2.4, .3, 0])
        p["tools"][1]["thread_mill_sections"] = [
            dict(start_mm=.1, end_mm=.25, start_diameter_mm=3, end_diameter_mm=3),
            dict(start_mm=.45, end_mm=.6, start_diameter_mm=2.5, end_diameter_mm=3),
        ]
        first = exact_stock.simulate(p)
        other = rust("exact-stock", p)
        self.assertGreater(first["removed_mm3"], .05)
        self.assertAlmostEqual(first["removed_mm3"], other["removed_mm3"], places=6)
        self.assertTrue(any(f["surface"] == "Part::GeomCylinder" and f["pass_index"] >= 0 for f in first["faces"]))
        self.assertTrue(any(f["surface"] == "Part::GeomCone" and f["pass_index"] >= 0 for f in first["faces"]))

    def test_thread_profile_is_required_only_for_exact_stock_and_validated_in_both_engines(self):
        p = thread_mill_part()
        profile = p["tools"][1].pop("thread_mill_sections")
        self.assertEqual(parts.post(p)["nc"], rust("post", p)["nc"])
        for simulate in (exact_stock.simulate, lambda proj: rust("exact-stock", proj)):
            with self.assertRaisesRegex(ValueError, "requires measured cutting sections"):
                simulate(p)
        for key, value, diagnostic in (
            ("start_mm", .2, "must be ordered"),
            ("end_mm", 100, "within the flute length"),
            ("start_diameter_mm", 3.1, "crest diameter must match"),
        ):
            with self.subTest(key=key):
                p["tools"][1]["thread_mill_sections"] = deepcopy(profile)
                p["tools"][1]["thread_mill_sections"][1][key] = value
                for plan in (parts.plan, lambda proj: rust("plan", proj)):
                    with self.assertRaisesRegex(ValueError, diagnostic):
                        plan(p)

        p = thread_mill_part()
        tool = p["tools"][1]
        tool.update(remaining_min=.00001, sister_group="threads")
        spare = deepcopy(tool)
        spare.update(id="ThreadSpare", slot=5, remaining_min=10)
        p["tools"].append(spare)
        for plan in (parts.plan, lambda proj: rust("plan", proj)):
            spare["thread_mill_sections"][0]["start_diameter_mm"] = 2.0
            self.assertEqual(plan(p)["operations"][1]["tool"], "ThreadSpare")
            spare["thread_mill_sections"][0]["start_diameter_mm"] = 2.4
            with self.assertRaisesRegex(ValueError, "no qualified sister tool"):
                plan(p)

    def test_tapered_cutter_removes_analytic_grooves_and_edge_bevels(self):
        for method in ("engrave", "chamfer", "deburr"):
            with self.subTest(method=method):
                p = v_cutter_part(method)
                expected = 2 + math.pi / 24
                if method != "engrave":
                    expected /= 2
                for simulate in (exact_stock.simulate, lambda part: rust("exact-stock", part)):
                    stock = simulate(p)
                    self.assertAlmostEqual(stock["removed_mm3"], expected, places=6)
                    self.assertTrue(any(f["surface"] == "Part::GeomCone" and f["pass_index"] == 0 for f in stock["faces"]))

        p = v_cutter_part()
        p["tools"][0]["point_angle_deg"] = 60
        slope = math.tan(math.radians(30))
        expected = 2 * slope + math.pi * slope**2 / 24
        self.assertAlmostEqual(exact_stock.simulate(p)["removed_mm3"], expected, places=6)
        p["tools"][0]["point_angle_deg"] = 180
        for simulate in (exact_stock.simulate, lambda part: rust("exact-stock", part)):
            with self.assertRaisesRegex(ValueError, "tool angle below 180"):
                simulate(p)

    def test_sloped_engraving_preserves_partial_sweeps_and_direction(self):
        p = v_cutter_part()
        path = p["operations"][0]["job"]["parameters"]["width_path"]
        path[-1][2] = 2
        cut = next(i for i, m in enumerate(parts.plan(p)["trace"]) if m["kind"] == "cut")
        for fraction in (.5, 1):
            with self.subTest(fraction=fraction):
                length, depth, rise = 8 * fraction, .5 + .5 * fraction, .5 * fraction
                half = math.acos(rise / length)
                # The cap is above stock. Integrate the leading conical flank
                # only up to the stock plane over the linear move.
                expected = (math.pi * depth**3 / 3 + (length * math.sin(half) - rise * half)
                            * (depth**2 - depth * rise + rise**2 / 3))
                request = {"project": p, "step": cut - 1 + fraction}
                self.assertAlmostEqual(exact_stock.simulate(request)["removed_mm3"], expected, places=6)
                self.assertAlmostEqual(rust("exact-stock", request)["removed_mm3"], expected, places=6)
        path.reverse()
        self.assertAlmostEqual(exact_stock.simulate(p)["removed_mm3"], expected, places=6)

    def test_form_tools_reuse_prepared_slots_and_pilot_holes(self):
        for method in ("t_slot", "dovetail", "countersink"):
            with self.subTest(method=method):
                axial = method == "countersink"
                p = simple("drill" if axial else "slot")
                first = p["operations"][0]["job"]["parameters"]
                p["tools"][1].update(role="drill" if axial else "form", diameter_mm=4)
                job = methods.example(method)
                p["operations"].append(dict(id="finish", tool="T2", setup="top", job=job))
                if axial:
                    p["tools"][0]["diameter_mm"] = 1.5
                    first.update(holes=[[0, 0]], depth=3)
                    job["parameters"].update(holes=[[0, 0]], hole_dia=3, pilot=1.5, angle=90)
                    p["inspection_stock"] = {"min_mm": [-4,-4,-5], "max_mm": [8,4,0], "pitch_mm": .5}
                    expected = math.pi * ((1.5**3 - .75**3) / 3 - .75**2 * (1.5 - .75))
                else:
                    p["tools"][0]["diameter_mm"] = 3
                    first.update(length=8, channel=3, depth=4, down=4)
                    job["parameters"]["length"] = 8
                    p["inspection_stock"] = {"min_mm": [0,-4,-6], "max_mm": [8,4,0], "pitch_mm": .5}
                    slope = math.tan(math.radians(15)) if method == "dovetail" else 0
                    height = min(2, 1 / (2 * slope)) if slope else 2
                    expected = 8 * (height - slope * height**2)
                step = next(i for i, m in enumerate(parts.plan(p)["trace"])
                            if m["kind"] == "begin" and m["op"] == "finish")
                initial = exact_stock.simulate({"project": p, "step": step})["removed_mm3"]
                for simulate in (exact_stock.simulate, lambda part: rust("exact-stock", part)):
                    stock = simulate(p)
                    self.assertAlmostEqual(stock["removed_mm3"] - initial, expected, places=6)
                    self.assertEqual({f["pass_index"] for f in stock["faces"]}, {-1, 0, 1})

    def test_dense_rtcp_trim_preserves_bounds_and_rewinds(self):
        project = rtcp_trim_project()
        request = {"project": project, "sweep_mm": .05}
        earlier = exact_stock.simulate(request | {"step": 12.5})
        later = exact_stock.simulate(request | {"step": 18})
        complete = exact_stock.simulate(request)
        self.assertGreater(complete["last_step"], 500)
        self.assertLess(earlier["removed_mm3"], later["removed_mm3"])
        self.assertLess(later["removed_mm3"], complete["removed_mm3"])
        for sample in (earlier, later, complete):
            sweep = sample["rotary_sweep"]
            low, high = sweep["removed_mm3_range"]
            self.assertAlmostEqual(low, sample["removed_mm3"])
            self.assertAlmostEqual(low + sample["remaining_mm3"], sample["stock_mm3"])
            self.assertLess(low, high)
            self.assertLessEqual(high, sample["stock_mm3"])
            self.assertLessEqual(sweep["error_mm"], .05)
            self.assertEqual({face["pass_index"] for face in sample["faces"]}, {-1, 0})
        self.assertLess(complete["rotary_sweep"]["subdivisions"], 100)
        rewound = rust("exact-stock", request | {"step": 12.5})
        self.assertEqual(rewound["rotary_sweep"]["bounds_method"], earlier["rotary_sweep"]["bounds_method"])
        for a, b in zip(rewound["rotary_sweep"]["removed_mm3_range"], earlier["rotary_sweep"]["removed_mm3_range"]):
            self.assertAlmostEqual(a, b, places=6)

    def test_five_axis_sweeps_bracket_analytic_ball_cap(self):
        worker = (ROOT / "axiscam/exact_worker.py").read_text()
        # The ball center stays at the pivot during A/C interpolation. The
        # cylinder stays above the blank, leaving an analytic spherical cap.
        expected = math.pi * .4**2 * (1 - .4 / 3)
        for c in (0, 24):
            with self.subTest(c=c):
                request = dict(
                    bounds_mm=[[-2, -2, -2], [2, 2, -.6]], bounds_source="explicit",
                    tools=[dict(shape="ball",radius_mm=1,flute_mm=2,angle_deg=118)],
                    rotary_axes=[dict(base=[[1,0,0,0], [0,1,0,0], [0,0,1,0]],pivot_mm=[0,0,0])],
                    segments=[[1,0,0,[0,0,-1,0,0],[0,0,-1,25,c],True]],
                    passes=[], setup={}, last_step=1, step=1, display_mm=.1,
                )
                coarse = kernel(request | {"sweep_mm":.1}, worker)["rotary_sweep"]
                fine = kernel(request | {"sweep_mm":.025}, worker)["rotary_sweep"]
                for envelope in (coarse, fine):
                    low, high = envelope["removed_mm3_range"]
                    self.assertLessEqual(low,expected)
                    self.assertGreaterEqual(high,expected)
                    self.assertLessEqual(envelope["error_mm"],envelope["tolerance_mm"])
                self.assertGreater(fine["subdivisions"],coarse["subdivisions"])
                self.assertLess(fine["error_mm"], coarse["error_mm"])

    def test_rotary_flat_sweep_fractional_steps_and_engine_parity(self):
        p = rotary_slot_part()
        self.assertEqual(parts.post(p)["nc"], rust("post", p)["nc"])
        before = exact_stock.simulate({"project":p,"step":3,"sweep_mm":.08})
        midway = exact_stock.simulate({"project":p,"step":3.5,"sweep_mm":.08})
        end = exact_stock.simulate({"project":p,"sweep_mm":.08})
        native = rust("exact-stock",{"project":p,"sweep_mm":.08})
        self.assertAlmostEqual(before["removed_mm3"],2 * math.pi,places=6)
        self.assertLess(before["removed_mm3"],midway["removed_mm3"])
        self.assertLess(midway["removed_mm3"],end["removed_mm3"])
        self.assertLess(end["removed_mm3"],end["rotary_sweep"]["removed_mm3_range"][1])
        for actual, expected in zip(native["rotary_sweep"]["removed_mm3_range"], end["rotary_sweep"]["removed_mm3_range"]):
            self.assertAlmostEqual(actual,expected,places=6)
        for calculate in (exact_stock.simulate,lambda req:rust("exact-stock",req)):
            with self.assertRaisesRegex(ValueError,"rotary sweep tolerance"):
                calculate({"project":p,"sweep_mm":.0001})

    def test_five_axis_trim_tracks_xyzac_and_sweeps_to_completion(self):
        p = five_axis_trim_part()
        trace = parts.plan(p)["trace"]
        self.assertTrue(any(b["kind"] == "cut" and all(x != y for x,y in zip(a["q"],b["q"]))
                            for a,b in zip(trace,trace[1:])))
        request = {"project":p,"sweep_mm":.08}
        end = exact_stock.simulate(request)
        native = rust("exact-stock",request)
        interval = end["rotary_sweep"]["removed_mm3_range"]
        self.assertGreater(interval[0],0)
        self.assertGreater(interval[1],interval[0])
        for actual, expected in zip(native["rotary_sweep"]["removed_mm3_range"],interval):
            self.assertAlmostEqual(actual,expected,places=6)

        p["machine"]["tcp"] = "linuxcnc_xyzac_trt"
        decoded = parts.motion_plan(p)["trace"]
        first_cut = next(i for i,row in enumerate(decoded) if row["kind"] == "cut")
        request = {"project":p,"step":first_cut,"sweep_mm":.08}
        checkpoint = exact_stock.simulate(request)["rotary_sweep"]
        self.assertGreater(checkpoint["subdivisions"],0)
        self.assertLess(checkpoint["removed_mm3_range"][0],checkpoint["removed_mm3_range"][1])
        native = rust("exact-stock",request)["rotary_sweep"]
        for actual,expected in zip(native["removed_mm3_range"],checkpoint["removed_mm3_range"]):
            self.assertAlmostEqual(actual,expected,places=6)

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
        for calculate in (exact_stock.simulate,lambda request:rust("exact-stock",request)):
            with self.assertRaisesRegex(ValueError,"cannot verify stock clearance while indexing"):
                calculate(unverified)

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
            report = kernel(d, worker)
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
        p["cad"]=read_cad(ROOT / "examples/drill-plate.step")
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
        p["cad"] = read_cad(ROOT / "examples/drill-plate.step")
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
        coarse = read_cad(path, deflection_mm=0.1)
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
