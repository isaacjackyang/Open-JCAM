"""Geometric invariants, stock transfer, NC contracts and cross-engine conformance."""

import json
import math
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from axiscam import ac_nc, asset_store, methods, nc, feature_stock, parts, table
from axiscam.ac_kinematics import NativeTravel, forward_vector
from axiscam.step_import import import_file, prepare_native
from scripts.compile_recipes import compile_library
from test_engine import ROOT, fixture, rust
from native_spline_fixture import generate_axis_search_cases, generate_cavity_case, generate_spline_cases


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
    def test_projection_across_steep_and_shallow_strips(self):
        # Exercise the large-mesh strip filter and a change in slope within a pass.
        def vertex(x, y):
            return [x, y, -5 + 0.1*y + 1.4*max(0, x-6)]

        mesh = []
        for x in range(8):
            for y in range(7):
                a, b = vertex(x, y), vertex(x+1, y)
                c, d = vertex(x+1, y+1), vertex(x, y+1)
                mesh.extend([[a, b, c], [a, c, d]])
        job = methods.example("mesh_steep_shallow")
        job["parameters"].update(surface_mesh=mesh, dia=2, surface_step=0.8,
                                 allow=0.1, stock_top_mm=0, down=2, safe=3)
        for retract in [True, False]:
            with self.subTest(retract=retract):
                job.update(cut_direction="zigzag", zigzag_retract=retract)
                near_tree(self, methods.plan(job), rust("plan", job))

    def test_single_ball_layers_keep_clearance_and_limit_depth(self):
        job = methods.example("mesh_steep_shallow")
        a, b, c, d = [0,0,-5], [10,0,-5], [10,6,-5], [0,6,-5]
        job.update(cut_direction="zigzag",zigzag_retract=True)
        job["parameters"].update(surface_mesh=[[a,b,c],[a,c,d]], dia=2,
                                 allow=0.2, stock_top_mm=1, down=2, safe=3, surface_step=1)
        result = methods.plan(job)
        near_tree(self,result,rust("plan",job))
        moves = result["moves"]
        cuts = [m["xyz"][2] for m in moves if m["kind"]=="cut"]
        self.assertEqual(sorted({round(z,3) for z in cuts}), [-4.799,-3,-1])
        self.assertTrue(all(m["xyz"][2]>=4 for m in moves if m["kind"] in ("rapid","retract")))
        self.assertTrue(all(b<=a+1e-8 for a,b in zip(cuts,cuts[1:])))
        job["parameters"]["stock_top_mm"] = -6
        for planner in (methods.plan,lambda j:rust("plan",j)):
            with self.assertRaisesRegex(ValueError,"projection stock top below model"):
                planner(job)

    def test_single_flat_finish_respects_stock_and_swept_radius(self):
        job = methods.example("rest_flat")
        top = [[-3.3]*4+[-1.1]*4 for _ in range(5)]
        stock = [[-3.2]*4+[-1.0]*4 for _ in range(5)]
        job.update(cut_direction="zigzag",zigzag_retract=False)
        job["parameters"].update(top=top, stock_grid=stock, cell=1, dia=2,
                                 step=0.5, down=2, side=0, floor=0, follow_grid=True)
        result = methods.plan(job)
        near_tree(self,result,rust("plan",job))
        points = [m["xyz"] for m in result["moves"] if m["kind"] in ("entry","cut")]
        self.assertEqual({q[2] for q in points},{-3.3,-1.1})
        self.assertTrue(all(x<=3+1e-8 for x,y,z in points if z < -1.1))
        job["parameters"]["stock_grid"]=top
        for planner in (methods.plan,lambda j:rust("plan",j)):
            self.assertEqual(planner(job)["moves"],[])

    def test_corner_cleanup_stays_on_accessible_inside_corners(self):
        job = methods.example("rest_flat")
        top = [[-5 if 1 <= i < 15 and 1 <= j < 15 else 0 for i in range(16)] for j in range(16)]
        job["parameters"].update(top=top, stock_grid=[[0]*16 for _ in top], cell=1,
                                 step=0.75, down=2, dia=2, side=0, floor=0,
                                 layer_only=True, corner_band_mm=2.5)
        result = methods.plan(job)
        near_tree(self, result, rust("plan",job))
        tips = [m["xyz"] for m in result["moves"] if m["kind"] == "cut"]
        self.assertEqual({p[2] for p in tips}, {-2, -4, -5})
        self.assertTrue(all(abs(x-8) >= 4 and abs(y-8) >= 4 for x,y,z in tips))
        job["parameters"]["stock_grid"] = top
        for planner in (methods.plan, lambda j: rust("plan",j)):
            self.assertEqual(planner(job)["moves"], [])

    def test_offset_roughing_grid_and_rest_follow_placed_cad(self):
        part = fixture("sloped-plate.part.json")
        part["operations"] = part["operations"][:2]
        rough = part["operations"][0]
        rough["faces"] = [f["id"] for f in part["cad"]["faces"]]
        rough["job"]["parameters"].update(layer_only=True, grid_origin_mm=[0,0,0])
        rough["job"]["cut_direction"] = "zigzag"
        original = parts.plan(part)
        delta = [-13,7,3]
        for face in part["cad"]["faces"]:
            for tri in face["triangles_mm"]:
                for point in tri:
                    point[:] = [v+d for v,d in zip(point,delta)]
        rough["job"]["parameters"]["grid_origin_mm"] = delta
        for shifted in [parts.plan(part), rust("plan",part)]:
            for before, after in zip(original["operations"],shifted["operations"]):
                for a, b in zip(before["stock_grid"], after["stock_grid"], strict=True):
                    for u, v in zip(a, b, strict=True):
                        self.assertAlmostEqual(u, v, places=9)
                self.assertEqual(len(before["plan"]["moves"]),len(after["plan"]["moves"]))
                for a,b in zip(before["plan"]["moves"],after["plan"]["moves"]):
                    for v,d,w in zip(a["xyz"],delta,b["xyz"]):
                        self.assertAlmostEqual(v+d,w,places=8)
        rough["job"]["parameters"]["grid_origin_mm"] = [0,0,0]
        for planner in (parts.plan,lambda p:rust("plan",p)):
            with self.assertRaisesRegex(ValueError,"exceeds roughing stock grid"):
                planner(part)

    @unittest.skipUnless(Path("/usr/lib/freecad/lib/Part.so").is_file(), "requires FreeCAD/OCCT")
    def test_native_search_replans_for_travel_and_uses_available_ac_branch(self):
        from copy import deepcopy
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {"OPEN_JCAM_DATA_DIR": tmp}):
            generate_axis_search_cases(tmp)
            source = Path(tmp) / "search-undercut.step"
            cad = import_file(source)
            tool = dict(stickout_mm=10, holder_diameter_mm=4, holder_length_mm=5)
            project = fixture("indexed-side.part.json")
            project["cad"] = cad
            machine = project["machine"]
            machine.update(bodies=[], collision_pairs=[], park=[0,0,65,0,0], pivot_mm=[-2,1,0],
                           limits=[[-80,80],[-70,70],[-35,90],[-62,60],[-110,5]])
            project["setups"][0]["origin_mm"] = [-5,3,2]
            project["tools"][2].update(tool, diameter_mm=2, flute_mm=5)
            travel = {k:machine[k] for k in ("park", "pivot_mm", "limits")} | {"origin_mm":[-5,3,2]}
            request = dict(asset_sha256=asset_store.store_file(source)["sha256"], source_name=source.name,
                           face="Face1", dia=2, step=2, chord=.035, allow=.05, safe=1,
                           axis_search=True, tool_assembly=tool)
            job = prepare_native(request)["job"]
            project["operations"] = [dict(id="limited", setup="top", tool="T3", faces=["Face1"],
                                          source_sha256=cad["sha256"], job=job)]
            with self.assertRaisesRegex(ValueError, "machine travel exceeded"):
                parts.post(project)

            request["machine_travel"] = travel
            prepared = prepare_native(request)
            near_tree(self, prepared, rust("prepare-native-face", request))
            near_tree(self, prepared["source"]["initial_ac_deg"], [-60,-90])
            self.assertEqual(prepared["job"]["limits"]["X"], [-75,85])
            self.assertEqual(prepared["job"]["pivot_mm"], [3,-2,-2])
            project["operations"][0]["job"] = prepared["job"]
            code = parts.post(project)["nc"]
            trace = parts.replay_nc(project, code)["plan"]["trace"]
            near_tree(self, trace, rust("replay-nc", {"project":project,"nc":code})["plan"]["trace"])
            for move in trace:
                for coordinate, (lo, hi) in zip(move["q"], machine["limits"]):
                    self.assertLessEqual(lo, coordinate)
                    self.assertLessEqual(coordinate, hi)
                if move["kind"] == "cut":
                    near_tree(self, move["q"][3:], [-60,-90])

            stale = deepcopy(project)
            stale["machine"]["limits"][4][0] = -115
            for plan in (parts.plan, lambda p: rust("plan", p)):
                with self.assertRaisesRegex(ValueError, "machine travel changed"):
                    plan(stale)
            for index, constrained in ((0,[0,0]), (3,[-10,10])):
                blocked = deepcopy(request)
                blocked["machine_travel"]["limits"][index] = constrained
                for prepare in (prepare_native, lambda spec: rust("prepare-native-face", spec)):
                    with self.assertRaisesRegex(ValueError, "no safe direction for row 1"):
                        prepare(blocked)

        # C170 is closer to park, but only C-190 can continue across the seam
        # without exceeding the upper stop at C185.
        limits = [[-100,100]]*3 + [[0,80],[-200,185]]
        machine = dict(origin_mm=[0,0,0], pivot_mm=[0,0,0], park=[0,0,65,0,0], limits=limits)
        travel = NativeTravel(machine, 1)
        start = ([0,0,0], forward_vector(math.radians(45), math.radians(170)))
        end = ([4,0,0], forward_vector(math.radians(45), math.radians(200)))
        initial = travel.start(start)
        self.assertEqual({round(c) for _,c in initial}, {-190,170})
        reachable = travel.advance(start, end, initial)
        seed = list(min(reachable.values(), key=travel.seed_cost))
        near_tree(self, seed, [45,-190])
        motion = dict(machine="sim_ac", operation="sim5", pivot_mm=[0,0,0], limits=dict(zip("XYZAC", limits)),
                      ball_center_offset_mm=1, initial_ac_deg=seed,
                      poses=[dict(kind="cut", tip_mm=travel.tip_pose(p)[0], axis=p[1]) for p in (start,end)])
        result = table.solve(motion)
        near_tree(self, result, rust("solve", motion))
        near_tree(self, result["samples"][-1]["xyzac"][3:], [45,-160])

    @unittest.skipUnless(Path("/usr/lib/freecad/lib/Part.so").is_file(), "requires FreeCAD/OCCT")
    def test_native_axis_search_changes_direction_midpass_on_center_chord(self):
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {"OPEN_JCAM_DATA_DIR": tmp}):
            generate_axis_search_cases(tmp)
            source = Path(tmp) / "search-continuous.step"
            cad = import_file(source, deflection_mm=.12)
            face = next(f["id"] for f in cad["faces"] if f["surface"] == "Part::GeomCylinder")
            tool = dict(stickout_mm=3, holder_diameter_mm=1.6, holder_length_mm=1)
            project = fixture("indexed-side.part.json")
            project["cad"] = cad
            machine = project["machine"]
            machine.update(bodies=[], collision_pairs=[], limits=machine["limits"][:3] + [[-65,65],[-90,90]])
            travel = {k:machine[k] for k in ("park", "pivot_mm", "limits")} | {"origin_mm":[0,0,0]}
            request = dict(asset_sha256=asset_store.store_file(source)["sha256"], source_name=source.name,
                           face=face, dia=1.2, step=1.2, chord=.04, allow=.03, safe=1,
                           axis_search=True, tool_assembly=tool, machine_travel=travel)
            outcome = prepare_native(request)
            near_tree(self, outcome, rust("prepare-native-face", request))
            job = outcome["job"]
            r = request["dia"] / 2
            self.assertTrue(job["parameters"]["native_source"]["ball_center_interpolation"])
            rows = job["parameters"]["native_contact_rows"]
            for row in rows:
                self.assertGreater(len({tuple(axis) for _, _, axis in row}), 1)
                self.assertGreater(row[0][2][0] * row[0][0][0], 0)
                self.assertGreater(row[-1][2][0] * row[-1][0][0], 0)
                self.assertLess(row[0][2][0] * row[-1][2][0], 0)

            plan = methods.plan(job)
            near_tree(self, plan, rust("plan", job))
            self.assertEqual(plan["motion"]["ball_center_offset_mm"], r)
            centers = [[x + r*d for x,d in zip(move["xyz"], move["axis"])] for move in plan["moves"]]
            tilted_cut = False
            for sample in plan["samples"]:
                pose, t = sample["pose"], sample["t"]
                if pose == 0 or plan["moves"][pose]["kind"] != "cut":
                    continue
                a, b = centers[pose-1], centers[pose]
                expected = [x + (y-x)*t for x,y in zip(a,b)]
                actual = [x + r*d for x,d in zip(sample["tip_mm"], sample["axis"])]
                near_tree(self, expected, actual)
                tilted_cut |= t < 1 and math.dist(plan["moves"][pose-1]["axis"], sample["axis"]) > 1e-5
            self.assertTrue(tilted_cut)

            project["tools"][2].update(tool, diameter_mm=1.2, flute_mm=1.8)
            project["operations"] = [dict(id="continuous", setup="top", tool="T3", faces=[face],
                                          source_sha256=cad["sha256"], job=job)]
            code = parts.post(project)["nc"]
            replay = parts.replay_nc(project, code)
            trace = replay["plan"]["trace"]
            near_tree(self, trace, rust("replay-nc", {"project":project,"nc":code})["plan"]["trace"])
            self.assertTrue(any(b["kind"] == "cut" and min(abs(b["q"][i] - a["q"][i]) for i in (3,4)) > 1e-6
                                for a,b in zip(trace, trace[1:])))
            expected_radius = 50 - r - request["allow"] - request["chord"] - .00045
            for a, b in zip(trace, trace[1:]):
                if b["kind"] != "cut":
                    continue
                tip, axis = ac_nc.forward([(x+y)/2 for x,y in zip(a["q"], b["q"])], [0,0,0])
                radial = math.hypot(tip[0] + r*axis[0], tip[2] + r*axis[2] - 40)
                self.assertLessEqual(radial, expected_radius + .00045)
                self.assertGreaterEqual(radial, expected_radius - request["chord"] - .00045)

    @unittest.skipUnless(Path("/usr/lib/freecad/lib/Part.so").is_file(), "requires FreeCAD/OCCT")
    def test_native_axis_search_preserves_ball_center_and_rejects_closed_approach(self):
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {"OPEN_JCAM_DATA_DIR": tmp}):
            generate_axis_search_cases(tmp)
            tool = dict(stickout_mm=10, holder_diameter_mm=4, holder_length_mm=5)
            for name in ("search-roof.step", "search-undercut.step", "search-undercut.igs", "search-closed.step"):
                with self.subTest(name=name):
                    path = Path(tmp) / name
                    undercut = "undercut" in name
                    request = dict(asset_sha256=asset_store.store_file(path)["sha256"], source_name=name,
                                   face="Face1", dia=2, step=2, chord=.035, allow=.05,
                                   safe=1, axis_search=True, tool_assembly=tool)
                    for prepare in (prepare_native, lambda spec: rust("prepare-native-face", spec)):
                        with self.assertRaisesRegex(ValueError, "selected tool assembly"):
                            prepare(request | {"tool_assembly":None})
                        if name == "search-closed.step":
                            with self.assertRaisesRegex(ValueError, "no safe direction for row 1"):
                                prepare(request)
                        else:
                            with self.assertRaisesRegex(ValueError, "exterior approach|clearance is blocked"):
                                prepare(request | {"axis_search":False})
                    if name == "search-closed.step":
                        continue
                    outcome = prepare_native(request)
                    near_tree(self, outcome, rust("prepare-native-face", request))
                    job = outcome["job"]
                    self.assertTrue(job["parameters"]["native_source"]["axis_search"])
                    moves = methods.plan(job)["moves"]
                    cuts = [move for move in moves if move["kind"] in ("entry", "cut")]
                    rows = job["parameters"]["native_contact_rows"]
                    self.assertEqual(len(cuts), sum(len(row) for row in rows))
                    for row in rows:
                        self.assertTrue(all(axis == row[0][2] for _, _, axis in row))
                        self.assertTrue(any(math.dist(axis, normal) > .1 for _, normal, axis in row))
                    for (contact, normal, axis), move in zip((q for row in rows for q in row), cuts):
                        self.assertGreaterEqual(sum(a*b for a,b in zip(axis, normal)), .2)
                        self.assertGreater(axis[2], 0)
                        if undercut:
                            self.assertLess(normal[2], 0)
                        expected = [p + (1 + .05 + .035 + .00045)*n for p,n in zip(contact, normal)]
                        actual = [p + d for p,d in zip(move["xyz"], move["axis"])]
                        near_tree(self, expected, actual)

                    cad = import_file(path, deflection_mm=.12)
                    project = fixture("indexed-side.part.json")
                    project["cad"] = cad
                    project["machine"].update(bodies=[], collision_pairs=[])
                    project["tools"][2].update(tool, diameter_mm=2, flute_mm=5)
                    project["operations"] = [dict(id="shadow", setup="top", tool="T3", faces=["Face1"],
                                                  source_sha256=cad["sha256"], job=job)]
                    code = parts.post(project)["nc"]
                    replay = parts.replay_nc(project, code)
                    native = rust("replay-nc", {"project":project,"nc":code})
                    self.assertEqual(native["readback"], replay["readback"])
                    trace = replay["plan"]["trace"]
                    near_tree(self, trace, native["plan"]["trace"])
                    for previous, move in zip(trace, trace[1:]):
                        if move["kind"] != "cut":
                            continue
                        center, axis = ac_nc.forward([(a+b)/2 for a,b in zip(previous["q"], move["q"])], [0,0,0])
                        radius = math.hypot(center[0]+axis[0], center[2]+axis[2])
                        if undercut:
                            self.assertGreaterEqual(radius, 11.05 - 1e-6)
                        else:
                            self.assertLessEqual(radius, 8.95 + 1e-6)

    @unittest.skipUnless(Path("/usr/lib/freecad/lib/Part.so").is_file(), "requires FreeCAD/OCCT")
    def test_native_cavity_with_verified_tool_and_park(self):
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {"OPEN_JCAM_DATA_DIR": tmp}):
            generate_cavity_case(tmp)
            tool = dict(stickout_mm=10, holder_diameter_mm=4, holder_length_mm=5)
            c, s = math.cos(math.radians(16)), math.sin(math.radians(16))
            axes = [[1, 0, 0], [0, c, -s], [0, s, c]]
            for name in ("trough.step", "trough.igs"):
                with self.subTest(name=name):
                    path = Path(tmp) / name
                    cad = import_file(path, deflection_mm=.12)
                    request = dict(asset_sha256=asset_store.store_file(path)["sha256"], source_name=name,
                                   face="Face1", model_axes=axes, dia=2, step=2, chord=.025, allow=.05,
                                   safe=1, tool_assembly=tool)
                    result = prepare_native(request)
                    near_tree(self, result, rust("prepare-native-face", request))
                    self.assertEqual(result["source"]["cavity_tool"], tool)
                    job = result["job"]
                    for row in job["parameters"]["native_contact_rows"]:
                        for point, normal in row:
                            radial = [point[0], -s * point[1] + c * point[2]]
                            normal_radial = [normal[0], -s * normal[1] + c * normal[2]]
                            self.assertAlmostEqual(math.hypot(*radial), 10, delta=2e-6)
                            self.assertAlmostEqual(sum(a*b for a,b in zip(radial, normal_radial)), -10, delta=2e-6)
                    project = fixture("indexed-side.part.json")
                    project["cad"] = cad
                    project["machine"].update(bodies=[], collision_pairs=[])
                    project["setups"][0]["model_axes"] = axes
                    project["tools"][2].update(tool, diameter_mm=2, flute_mm=5)
                    project["operations"] = [dict(id="trough", setup="top", tool="T3", faces=["Face1"],
                                                  source_sha256=cad["sha256"], job=job)]
                    code = parts.post(project)["nc"]
                    report = parts.replay_nc(project, code)
                    traces = report["plan"]["trace"]
                    native = rust("replay-nc", {"project":project, "nc":code})
                    self.assertEqual(native["readback"], report["readback"])
                    near_tree(self, traces, native["plan"]["trace"])
                    simultaneous = False
                    for a, b in zip(traces, traces[1:]):
                        if b["kind"] != "cut":
                            continue
                        simultaneous |= min(abs(b["q"][i] - a["q"][i]) for i in (3, 4)) > 1e-6
                        mid = [(u+v)/2 for u,v in zip(a["q"], b["q"])]
                        tip, direction = ac_nc.forward(mid, project["machine"]["pivot_mm"])
                        ball = [x+y for x,y in zip(tip, direction)]
                        self.assertLessEqual(math.hypot(ball[0], -s*ball[1]+c*ball[2]), 9 - request["allow"] + 1e-6)
                    self.assertTrue(simultaneous)

                    if name == "trough.step":
                        blocked = request | {"tool_assembly":tool | {"stickout_mm":2.1, "holder_diameter_mm":12}}
                        for prepare in (prepare_native, lambda spec: rust("prepare-native-face", spec)):
                            with self.assertRaisesRegex(ValueError, "holder clearance is blocked"):
                                prepare(blocked)
                            with self.assertRaisesRegex(ValueError, "selected tool assembly"):
                                prepare(request | {"tool_assembly":None})
                            with self.assertRaisesRegex(ValueError, "concave face radius"):
                                prepare(request | {"dia":20})
                        for plan in (parts.plan, lambda p: rust("plan", p)):
                            project["machine"]["park"][2] = 7
                            with self.assertRaisesRegex(ValueError, "park height"):
                                plan(project)
                            project["machine"]["park"][2] = 55
                            project["tools"][2]["holder_length_mm"] = 6
                            with self.assertRaisesRegex(ValueError, "tool assembly changed"):
                                plan(project)
                            project["tools"][2]["holder_length_mm"] = 5
                            project["tools"][2]["flute_mm"] = 1.8
                            with self.assertRaisesRegex(ValueError, "flute length"):
                                plan(project)
                            project["tools"][2]["flute_mm"] = 5
            sphere_request = dict(asset_sha256=asset_store.store_file(Path(tmp) / "bowl.step")["sha256"],
                                  source_name="bowl.step", face="Face1", tool_assembly=tool,
                                  dia=2, step=2, chord=.025, safe=1)
            sphere = prepare_native(sphere_request)
            near_tree(self, sphere, rust("prepare-native-face", sphere_request))
            self.assertEqual(sphere["source"]["surface_type"], "Part::GeomSphere")
            for row in sphere["job"]["parameters"]["native_contact_rows"]:
                for point, normal in row:
                    self.assertAlmostEqual(sum(x*y for x,y in zip(point, normal)), -10, delta=2e-6)

    @unittest.skipUnless(Path("/usr/lib/freecad/lib/Part.so").is_file(), "requires FreeCAD/OCCT")
    def test_native_trimmed_spline_following(self):
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {"OPEN_JCAM_DATA_DIR": tmp}):
            generate_spline_cases(tmp)
            c, s = math.cos(math.radians(30)), math.sin(math.radians(30))
            origin = [0, 0, 3]
            axes = [[1, 0, 0], [0, c, -s], [0, s, c]]

            def to_model(point):
                return [sum(axes[i][k] * value for i, value in enumerate(point)) + origin[k] for k in range(3)]

            for name in ("trim.step", "trim.igs", "blocked.step"):
                with self.subTest(name=name):
                    path = Path(tmp) / name
                    cad = import_file(path, deflection_mm=.12)
                    face = next(f["id"] for f in cad["faces"] if f["surface"] == "Part::GeomBSplineSurface")
                    request = dict(asset_sha256=asset_store.store_file(path)["sha256"], source_name=name, face=face,
                                   model_axes=axes, model_origin_mm=origin, step=1.5, chord=.02, allow=.1, safe=1)
                    if name == "blocked.step":
                        for prepare in (prepare_native, lambda spec: rust("prepare-native-face", spec)):
                            with self.assertRaisesRegex(ValueError, "clearance|entry|retract"):
                                prepare(request)
                        continue
                    result = prepare_native(request)
                    near_tree(self, result, rust("prepare-native-face", request))
                    job = result["job"]
                    rows = job["parameters"]["native_contact_rows"]
                    ys = []
                    for row in rows:
                        ys.append(round(row[0][0][1], 4))
                        for point, normal in row:
                            self.assertAlmostEqual(point[1], row[0][0][1], places=5)
                            x, y, _ = to_model(point)
                            self.assertGreaterEqual(math.hypot(x, y), 1.25 - 1e-5)
                            self.assertLessEqual(1.25 * x + y, 13.25 + 1e-5)
                            self.assertAlmostEqual(math.hypot(*normal), 1, places=8)
                        for (a, _), (b, _) in zip(row, row[1:]):
                            x, y, _ = to_model([(u + v) / 2 for u, v in zip(a, b)])
                            self.assertGreaterEqual(math.hypot(x, y), 1.25 - .01)
                    self.assertGreater(len(ys), len(set(ys)), "a section across the hole must split into separate passes")
                    code = nc.post(job)["nc"]
                    report = rust("verify", {"project": job, "nc": code})
                    self.assertLessEqual(report["max_interpolation_bound_mm"], ac_nc.MAX_ERROR)
                    blocks, _, _ = ac_nc.prepare(job)
                    radius = job["parameters"]["dia"] / 2
                    centers = []
                    simultaneous = False
                    for i, ((_, a, _), (pose, b, _)) in enumerate(zip(blocks, blocks[1:])):
                        if pose["kind"] != "cut":
                            continue
                        simultaneous |= all(abs(b[k] - a[k]) > 1e-6 for k in (3, 4))
                        if i % 12 == 0:
                            tip, normal = ac_nc.forward([(u + v) / 2 for u, v in zip(a, b)], job["pivot_mm"])
                            centers.append(to_model([p + radius * n for p, n in zip(tip, normal)]))
                    self.assertTrue(simultaneous)
                    check = subprocess.run(["/usr/bin/python3", "-c", """
import sys, json
sys.path.insert(0, '/usr/lib/freecad/lib')
import FreeCAD, Part
shape = Part.read(sys.argv[1])
print(min(Part.Vertex(FreeCAD.Vector(*q)).distToShape(shape)[0] for q in json.load(sys.stdin)))
""", str(path)], input=json.dumps(centers), check=True, capture_output=True, text=True)
                    self.assertGreaterEqual(float(check.stdout.strip().splitlines()[-1]), radius + request["allow"] - 1e-6)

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

    @unittest.skipUnless(Path("/usr/lib/freecad/lib/Part.so").is_file(), "requires FreeCAD/OCCT")
    def test_native_ball_finishing(self):
        from unittest.mock import patch

        generate = """
import sys
sys.path.insert(0, '/usr/lib/freecad/lib')
import FreeCAD, Part
sphere = Part.Sphere()
sphere.Radius = 12
face = sphere.toShape(.4, 1.2, .55, 1)
face.exportStep(sys.argv[1] + '/cap.step')
face.exportIges(sys.argv[1] + '/cap.igs')
sphere.toShape(0, 2 * 3.141592653589793, .55, 1).exportStep(sys.argv[1] + '/seam.step')
face.reverse()
face.exportStep(sys.argv[1] + '/inside.step')
"""
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {"OPEN_JCAM_DATA_DIR": tmp}):
            subprocess.run(["/usr/bin/python3", "-c", generate, tmp], check=True, capture_output=True)
            angle = math.radians(12)
            c, s = math.cos(angle), math.sin(angle)
            axes, origin = [[1, 0, 0], [0, c, -s], [0, s, c]], [1.2, -1, 3.1]
            center = [-sum(a * b for a, b in zip(row, origin)) for row in axes]
            placement = {"offset_mm": [2, 0, 0], "rotation": [[0, -1, 0], [1, 0, 0], [0, 0, 1]]}
            center[0] += 2
            inputs = dict(face="Face1", step=1.5, chord=.02, allow=.1, safe=1,
                          model_axes=axes, model_origin_mm=origin, exchange_placement=placement)
            for name in ("cap.step", "cap.igs", "seam.step", "inside.step"):
                digest = asset_store.store_file(Path(tmp) / name)["sha256"]
                request = inputs | {"source_name": name, "asset_sha256": digest}
                if name.startswith(("seam", "inside")):
                    with self.assertRaisesRegex(ValueError, "trim|seam|exterior"):
                        prepare_native(request)
                    continue
                prepared = prepare_native(request)
                near_tree(self, prepared, rust("prepare-native-face", request))
                self.assertEqual(prepared["source"]["sha256"], digest)
                job = prepared["job"]
                for row in job["parameters"]["native_contact_rows"]:
                    for point, normal in row:
                        self.assertAlmostEqual(math.dist(center, point), 12, places=7)
                        self.assertLess(math.dist(normal, [(x-y)/12 for x, y in zip(point, center)]), 1e-8)
                near_tree(self, methods.plan(job), rust("plan", job))
                py_nc, rs_nc = nc.post(job)["nc"], rust("post", job)["nc"]
                python_check = nc.verify(job, rs_nc)
                rust_check = rust("verify", {"project": job, "nc": py_nc})
                self.assertEqual(python_check["feed_blocks"], rust_check["feed_blocks"])
                self.assertLessEqual(python_check["max_interpolation_bound_mm"], ac_nc.MAX_ERROR)
                blocks, _, _ = ac_nc.prepare(job)
                radius = job["parameters"]["dia"] / 2
                simultaneous = False
                for (_, start, _), (pose, end, _) in zip(blocks, blocks[1:]):
                    if pose["kind"] != "cut":
                        continue
                    simultaneous |= abs(end[3] - start[3]) > 1e-6 and abs(end[4] - start[4]) > 1e-6
                    for alpha in (0, .25, .5, .75, 1):
                        q = [a + alpha * (b-a) for a, b in zip(start, end)]
                        tip, axis = ac_nc.forward(q, job["pivot_mm"])
                        ball = [p + radius * n for p, n in zip(tip, axis)]
                        self.assertGreaterEqual(math.dist(ball, center), 12 + radius + inputs["allow"] - 1e-8)
                self.assertTrue(simultaneous)
                project = fixture("indexed-side.part.json")
                project["cad"] = import_file(Path(tmp) / name, deflection_mm=.2)
                project["cad"]["exchange_placement"] = placement
                project["setups"][0].update(model_axes=axes, model_origin_mm=origin)
                project["operations"] = [dict(id="finish", setup="top", tool="T3", faces=["Face1"],
                                              source_sha256=digest, job=job)]
                part_nc = parts.post(project)["nc"]
                replay = rust("replay-nc", {"project": project, "nc": part_nc})
                self.assertTrue(any(m.get("nc_line") is not None and m["kind"] == "cut" for m in replay["plan"]["trace"]))
                for target, key, changed, diagnostic in (
                    (project["cad"], "sha256", "1" * 64, "revision changed"),
                    (project["cad"], "exchange_placement", placement | {"offset_mm": [0, 0, 0]}, "placement changed"),
                    (project["setups"][0], "model_origin_mm", [0, 0, 0], "setup changed"),
                    (project["tools"][2], "diameter_mm", 6, "cutting settings changed"),
                ):
                    previous = target[key]
                    target[key] = changed
                    for plan in (parts.plan, lambda workpiece: rust("plan", workpiece)):
                        with self.assertRaisesRegex(ValueError, diagnostic):
                            plan(project)
                    target[key] = previous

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
