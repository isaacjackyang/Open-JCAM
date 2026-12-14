"""Geometric and controller regressions for STEP machining and the virtual twins."""

from copy import deepcopy
import json
import math
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from axiscam import methods, nc, orient, parts
from axiscam.step_import import import_file
from test_engine import ROOT, NATIVE, fixture, rust
from test_methods import near_tree


class VirtualRelease(unittest.TestCase):
    def test_xyz_c_pair_and_nc_interlock(self):
        good, bad = [
            fixture(name + ".part.json") for name in ("sleeve", "sleeve-collision")
        ]

        def differences(a, b):
            if isinstance(a, dict):
                return sum(differences(a[k], b[k]) for k in a)
            if isinstance(a, list):
                return sum(map(differences, a, b))
            return int(a != b)

        self.assertEqual(differences(good, bad), 1)
        for project in (good, bad):
            py = parts.simulate(project)
            native = rust("simulate", project)
            self.assertEqual(py["issues"], native["issues"])
            self.assertEqual(py["coverage"], native["coverage"])
            self.assertEqual(len(py["coverage"]["pairs"]), 9)
            self.assertEqual(py["coverage"]["physical_calibration"], "unverified")
            if project is good:
                self.assertEqual(py["issues"], [])
            else:
                self.assertTrue(
                    any(
                        "holder" in h["pair"] and h["op"] == "wrap" and h["source"] == 3
                        for h in py["issues"]
                    )
                )
                for post in (parts.post, lambda j: rust("post", j)):
                    with self.assertRaisesRegex(ValueError, "collision"):
                        post(project)
        good["machine"]["collision_pairs"] = []
        cov = parts.simulate(good)["coverage"]
        self.assertEqual(cov["machine_pairs_status"], "not_configured")
        self.assertCountEqual(cov["unpaired_components"], cov["components"])

    def test_arc_dialects_and_sister_reservations(self):
        project = fixture("arc.part.json")
        op = project["operations"][0]
        for dialect in ("linuxcnc", "fanuc", "siemens", "mitsubishi", "grbl"):
            for sign in (-1, 1):
                op["job"]["post"] = dialect
                op["job"]["parameters"]["sweep_deg"] = 270 * sign
                result = parts.post(project)
                posted = rust("post", project)
                self.assertEqual(result["readback"], posted["readback"])
                arcs = [l for l in result["nc"].splitlines() if " I" in l]
                self.assertEqual(len(arcs), 6)
                self.assertTrue(
                    all(l.startswith("G3 " if sign == 1 else "G2 ") for l in arcs)
                )
                xy = [
                    [float(w[1:]) for w in l.split() if w[0] in "XY"] for l in arcs[:3]
                ]
                self.assertEqual(xy, [[0, 12 * sign], [-12, 0], [0, -12 * sign]])
                with self.assertRaises(ValueError):
                    parts.verify(
                        project,
                        result["nc"].replace(
                            arcs[0], arcs[0].replace("I-12", "I-11"), 1
                        ),
                    )
        op["job"]["post"] = "fanuc"
        base = project["tools"][0]
        base.update(sister_group="A", remaining_min=0)
        sister = dict(
            base, id="spare", slot=5, remaining_min=10, offset=15, occupied_slots=2
        )
        project["tools"].append(sister)
        project["machine"]["magazine_capacity"] = 6
        project["operations"].append(deepcopy(op) | {"id": "OP2"})
        before = deepcopy(project)
        reports = parts.plan(project)["operations"]
        self.assertEqual([r["tool"] for r in reports], ["spare"] * 2)
        self.assertAlmostEqual(
            reports[-1]["remaining_after_min"], 10 - 2 * reports[0]["cut_minutes"]
        )
        self.assertAlmostEqual(
            reports[0]["cut_minutes"],
            2 * (1.5 * math.pi * 12) / 240 + (6 + 8) / op["job"]["entry_feed_mm_min"],
        )
        self.assertIn("H15", parts.post(project)["nc"])
        near_tree(self, reports, rust("plan", project)["operations"])
        self.assertEqual(project, before)
        sister["remaining_min"] = reports[0]["cut_minutes"] * 1.5
        with self.assertRaises(ValueError):
            parts.plan(project)
        project["machine"]["magazine_capacity"] = 5
        with self.assertRaises(ValueError):
            parts.plan(project)

    @unittest.skipUnless(os.getenv("RS274"), "requires LinuxCNC reference interpreter")
    def test_reference_interpreter_arcs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tbl = root / "tools.tbl"
            tbl.write_text("T1 P1 D4 Z0\n")
            src = root / "arc.ngc"
            src.write_text(parts.post(fixture("arc.part.json"))["nc"])
            res = subprocess.run(
                [
                    os.environ["RS274"],
                    "-g",
                    "-t",
                    str(tbl),
                    "-v",
                    str(root / "vars"),
                    str(src),
                ],
                cwd=tmp,
                capture_output=True,
                text=True,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(res.stdout.count("ARC_FEED("), 6, res.stdout[-1000:])

    def test_cycle_time_arc_and_machine_events(self):
        p = fixture("arc.part.json")
        op = p["operations"][0]
        job = op["job"]
        r = parts.estimate_time(p)
        near_tree(self, r, rust("estimate-time", p))
        row = r["operations"][0]
        self.assertAlmostEqual(
            row["cutting_s"], 60 * 2 * 1.5 * math.pi * 12 / job["feed_mm_min"]
        )
        self.assertAlmostEqual(row["entry_s"], 60 * (6 + 8) / job["entry_feed_mm_min"])
        self.assertAlmostEqual(
            row["positioning_s"], (12 + 36 + 6 + math.hypot(12, 12) + 8 + 36 + 12) / 40
        )
        self.assertEqual(r["untimed_count"], 3)
        self.assertIsNone(r["estimated_cycle_s"])
        baseline = parts.post(p)["nc"]
        p["machine"]["timing"] = dict(
            tool_change_s=12, spindle_start_s=3, spindle_stop_s=1
        )
        timed = parts.estimate_time(p)
        self.assertAlmostEqual(
            timed["estimated_cycle_s"], r["programmed_motion_s"] + 16
        )
        self.assertEqual(baseline, parts.post(p)["nc"])
        p["operations"].append(deepcopy(op) | {"id": "repeat"})
        timed = parts.estimate_time(p)
        self.assertEqual(timed["operations"][1]["tool_change_s"], 0)
        job["post"] = "grbl"
        p["operations"][1]["job"]["post"] = "grbl"
        self.assertTrue(
            all(
                row["tool_change_s"] == 0
                for row in parts.estimate_time(p)["operations"]
            )
        )

    def test_cycle_time_rotary_sync_and_timeout(self):
        p = fixture("sleeve.part.json")
        report = parts.estimate_time(p)
        near_tree(self, report, rust("estimate-time", p))
        nc_text = parts.post(p)["nc"]
        # XYZC live movement blocks carry inverse-time feed. The program uses
        # G94 for the lathe operation, and only G93 blocks contribute here.
        inverse = False
        seconds = 0
        for line in nc_text.splitlines():
            w = line.split()
            if "G93" in w:
                inverse = True
            if "G94" in w:
                inverse = False
            if inverse and w[0] == "G1":
                seconds += 60 / float(next(v[1:] for v in w if v.startswith("F")))
        self.assertAlmostEqual(
            seconds,
            sum(row["programmed_motion_s"] for row in report["operations"][1:]),
            places=5,
        )
        p["machine"]["timing"] = dict(
            tool_change_s=0, spindle_start_s=0, spindle_stop_s=0
        )
        for m in p["machine"]["macros"]:
            m["expected_s"] = 0.75
            m["timeout_s"] = 19
        timed = parts.estimate_time(p)
        count = sum(
            e["kind"] == "macro" for row in timed["operations"] for e in row["events"]
        )
        self.assertAlmostEqual(
            timed["estimated_cycle_s"],
            seconds + report["operations"][0]["programmed_motion_s"] + 0.75 * count,
            places=5,
        )
        p = fixture("arc.part.json")
        p["operations"] = [
            dict(id="tap", tool="T4", setup="top", job=methods.example("tap"))
        ]
        job = p["operations"][0]["job"]
        job["spindle_rpm"] = 200
        out = parts.estimate_time(p)["operations"][0]
        self.assertEqual(
            sum(e["id"] == "tap_reverse_s" for e in out["events"]),
            len(job["parameters"]["holes"]),
        )
        trace = parts.plan(p)["trace"]
        last = p["machine"]["park"]
        synclength = 0
        for rec in trace:
            if rec["kind"] in ("cut", "sync_reverse"):
                synclength += abs(rec["q"][2] - last[2])
            last = rec["q"]
        self.assertAlmostEqual(
            out["cutting_s"], 60 * synclength / (200 * job["parameters"]["pitch"])
        )

    def test_cavity_requires_changing_tilt(self):
        p = fixture("cavity.orientation.json")
        nominal = deepcopy(p)
        nominal.pop("axis_search")
        for solve in (orient.plan, lambda j: rust("orient", j)):
            with self.assertRaises(ValueError):
                solve(nominal)
        result = orient.plan(p)
        native = rust("orient", p)
        near_tree(self, result, native)
        dirs = [x["axis"][0] for x in result["samples"]]
        self.assertLess(min(dirs), -0.45)
        self.assertGreater(max(dirs), 0.45)
        self.assertGreater(nc.post(p)["readback"]["feed_blocks"], len(dirs))
        box = p["surface"]["fixtures"][0]
        box.update(min_mm=[-100, -100, -100], max_mm=[100, 100, 100])
        with self.assertRaises(ValueError):
            orient.plan(p)

    def test_reclamp_thread_keeps_material(self):
        project = fixture("reclamp-thread.part.json")
        project["operations"].append(
            deepcopy(project["operations"][-1]) | {"id": "repeat"}
        )
        sim = parts.simulate(project)
        other = rust("simulate", project)
        self.assertEqual(sim["chuck_stock"]["rows"], other["chuck_stock"]["rows"])
        removal = [r["removed_mm3"] for r in sim["turning"]]
        self.assertGreater(removal[-3], 0)
        self.assertGreater(removal[-2], 0)
        self.assertEqual(removal[-1], 0)
        project["operations"][-1]["job"]["parameters"]["hand"] = "left"
        self.assertGreater(parts.simulate(project)["turning"][-1]["removed_mm3"], 0)

    def test_projected_mesh_chords_preserve_gap(self):
        mesh = [[[x, 0, -1], [x + 4, 0, 0], [x + 4, 4, 0]] for x in [0, 8]]
        mesh += [[[x, 0, -1], [x + 4, 4, 0], [x, 4, -1]] for x in [0, 8]]
        for name in ["mesh_radial", "mesh_spiral", "mesh_steep_shallow"]:
            job = methods.example(name)
            p = job["parameters"]
            p["surface_mesh"] = mesh
            if "pattern_center" in p:
                p["pattern_center"] = [6, 2]
            r = methods.plan(job)["moves"]
            near_tree(self, r, rust("plan", job)["moves"])
            for a, b in zip(r, r[1:]):
                if b["kind"] != "cut":
                    continue
                x, y, z = [(u + v) / 2 for u, v in zip(a["xyz"], b["xyz"])]
                self.assertTrue(x < 4.00001 or x > 7.99999)
                self.assertGreaterEqual(z + 1e-7, -1 + (x if x < 5 else x - 8) / 4)

    @unittest.skipUnless(Path("/usr/lib/freecad/lib").exists(), "requires FreeCAD")
    def test_native_step_holes_and_setup(self):
        path = ROOT / "examples/drill-plate.step"
        cad = import_file(path)
        with tempfile.TemporaryDirectory() as data:
            native = json.loads(subprocess.check_output(
                [NATIVE, "import-step", path], env=os.environ | {"OPEN_JCAM_DATA_DIR": data}))
        # The native engine also caches the tessellation; the faces keep the same triangles.
        self.assertTrue(native.pop("mesh")["exact_faces"])
        for f in native["faces"]:
            for key in ("triangle_count", "area_mm2", "bounds_mm"):
                f.pop(key)
        self.assertEqual(cad, native)
        for f in cad["faces"]:
            self.assertLessEqual(set(f["edges"]), {e["id"] for e in cad["edges"]})
        project = fixture("sloped-plate.part.json")
        project["cad"] = cad
        project["setups"][0]["model_origin_mm"] = [10, 20, 0]
        op = dict(
            id="drill",
            setup="top",
            tool="T4",
            job=methods.example("drill"),
            hole_edges=["Edge10", "Edge11"],
            source_sha256=cad["sha256"],
        )
        project["operations"] = [op]
        for plan in (parts.plan, lambda j: rust("plan", j)):
            self.assertEqual(
                plan(project)["operations"][0]["job"]["parameters"]["holes"],
                [[6, 8], [18, 8]],
            )
            with self.assertRaisesRegex(ValueError, "tessellation"):
                plan(project|{"operations":[op|{"source_deflection_mm":cad["deflection_mm"]*2}]})
            for wrong in (["Edge1"], ["Edge15"], ["Edge10", "Edge10"], []):
                with self.assertRaises(ValueError):
                    plan(project | {"operations": [op | {"hole_edges": wrong}]})
        s = project["setups"][0]
        s["model_axes"] = [[0, 1, 0], [-1, 0, 0], [0, 0, 1]]
        self.assertEqual(
            parts.plan(project)["operations"][0]["job"]["parameters"]["holes"],
            [[8, -6], [8, -18]],
        )

    def test_step_rough_preserves_outside_drive(self):
        p = fixture("sloped-plate.part.json")
        op = p["operations"][0]
        p["operations"] = [op]
        op["limit_to_faces"] = True
        # Drive one half of the horizontal projection. A narrow drive/mask boundary
        # may leave extra stock. The other half must remain at stock top.
        face = next(f for f in p["cad"]["faces"] if f["id"] == op["faces"][0])
        face["triangles_mm"] = face["triangles_mm"][:1]
        report = parts.plan(p)["operations"][0]
        near_tree(self, report, rust("plan", p)["operations"][0])
        grid = report["plan"]["target_grid"]
        self.assertTrue(any(n == 0 for r in grid for n in r))
        self.assertTrue(any(n < 0 for r in grid for n in r))
