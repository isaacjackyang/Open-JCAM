"""Qualification of the part workflow across the two independent runtimes."""

from copy import deepcopy
import json
import math
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest

from axiscam import parts, methods, flow_recipes
from axiscam.live_stock import runs
from test_engine import ROOT, fixture, rust
from test_methods import near_tree


def sleeve():
    return fixture("sleeve.part.json")


def plate():
    return fixture("sloped-plate.part.json")


def single(project, method, tool):
    op = project["operations"][0] | {
        "id": method,
        "tool": tool,
        "job": methods.example(method),
    }
    for k in ("faces", "edge", "stock_from", "source_sha256"):
        op.pop(k, None)
    return project | {"operations": [op]}


def rtcp_trim_project():
    project = single(plate(), "trim5", "T1")
    project.pop("cad")
    project["machine"].update(model="xyzac", bodies=[], collision_pairs=[],
                              pivot_mm=[2,-3,4], park=[8,4,32,0,0], tcp="linuxcnc_xyzac_trt")
    project["setups"][0]["origin_mm"] = [1,2,3]
    project["tools"][0].update(flute_mm=12, stickout_mm=28)
    job = project["operations"][0]["job"]
    job["spindle_rpm"] = 200
    job["parameters"].update(ruled_low=[[-1,0,-.5],[1,0,-.5]],
                             ruled_high=[[-.7,.7,4],[1.3,-.7,4]])
    project["inspection_stock"] = dict(min_mm=[-4,-4,-4], max_mm=[4,4,0], pitch_mm=.5)
    return project


def voxel_rest_project(method="rest_rough"):
    project = single(fixture("arc.part.json"), method, "T2")
    project.pop("cad", None)
    operation = project["operations"][0]
    operation["job"]["parameters"].update(
        top=[[-4]*5 + [0]*2 + [-4]*5 for _ in range(8)],
        stock_grid=[[0]*12 for _ in range(8)], cell=1, step=1, down=2,
        side=0.2, floor=0.25,
    )
    occupied = runs((z*8 + y)*12 + x for z in range(6) for y in range(8) for x in range(12)
                    if z < 2 or x in (5, 6) or (2 <= y < 4 and x in (2, 9) and z in (4, 5)))
    setup = project["setups"][0]
    project["milling_stock"] = dict(
        kind="milling_voxel_stock", version=1, model_axes=setup["model_axes"],
        model_origin_mm=setup["model_origin_mm"], bounds_mm=[[0, 0, -6], [12, 8, 0]],
        shape=[12, 8, 6], occupied=occupied,
    )
    return project


class PartProjects(unittest.TestCase):
    def test_auto_voxel_preview_preserves_fine_grid_on_reload(self):
        project = fixture("indexed-side.part.json")
        project["inspection_stock"] = {"min_mm": [-1, 0, -10], "max_mm": [33, 27, 0]}
        result = parts.replay_nc(project)["milling_replay"]
        self.assertEqual(result["initial"]["shape"], [128, 102, 38])
        self.assertTrue(result["events"])
        restart = project | {"milling_stock": result["remaining"]}
        for replay in (parts.replay_nc(restart), rust("replay-nc", restart)):
            self.assertEqual(replay["milling_replay"]["initial"], result["remaining"])
            self.assertEqual(replay["milling_replay"]["events"], [])

    def test_in_process_voxel_rest_recomputes_after_upstream_edits(self):
        p = voxel_rest_project()
        first = p["operations"][0]
        first["voxel_rest"] = True
        follow = deepcopy(first) | {"id":"cleanup", "voxel_rest_source":"in_process"}
        p["operations"].append(follow)
        report = parts.plan(p)
        near_tree(self, report, rust("plan", p))
        stats = report["operations"][1]["plan"]["voxel_rest"]
        self.assertEqual(stats, {"candidate_passes":28, "retained_passes":0, "source":"in_process"})
        initial = deepcopy(p)
        initial["operations"].pop()
        self.assertEqual(parts.replay_nc(p)["milling_replay"]["remaining"],
                         parts.replay_nc(initial)["milling_replay"]["remaining"])
        self.assertEqual(parts.post(p)["nc"], rust("post", p)["nc"])

        # An upstream change can leave the two islands for the cleanup again.
        first["job"]["parameters"]["top"] = [[0]*12 for _ in range(8)]
        report = parts.plan(p)
        near_tree(self, report, rust("plan", p))
        self.assertEqual(report["operations"][1]["plan"]["voxel_rest"]["retained_passes"],12)

        p["operations"].pop(0)
        for calculate in (parts.plan,lambda project:rust("plan", project)):
            with self.assertRaisesRegex(ValueError,"requires a preceding operation"):
                calculate(p)

    def test_in_process_voxel_rest_can_start_from_a_virtual_blank(self):
        p = voxel_rest_project("rest_flat")
        p.pop("milling_stock")
        p["inspection_stock"] = {"min_mm":[0,0,-6],"max_mm":[12,8,0],"pitch_mm":1}
        prefix = parts.replay_nc(p)["milling_replay"]["remaining"]
        expected = deepcopy(p)
        expected["milling_stock"] = prefix
        expected["operations"][0]["voxel_rest"] = True
        p["operations"].append(deepcopy(p["operations"][0]) | {
            "id":"cleanup", "voxel_rest":True, "voxel_rest_source":"in_process",
        })
        report = parts.plan(p)
        near_tree(self, report, rust("plan", p))
        self.assertEqual(report["operations"][1]["plan"]["moves"],
                         parts.plan(expected)["operations"][0]["plan"]["moves"])

    def test_voxel_rest_trim_keeps_target_and_disjoint_material(self):
        for method in ("rest_rough", "rest_flat"):
            with self.subTest(method=method):
                project = voxel_rest_project(method)
                baseline = parts.plan(project)["operations"][0]["plan"]
                project["operations"][0]["voxel_rest"] = True
                report = parts.plan(project)
                near_tree(self, report, rust("plan", project))
                planned = report["operations"][0]["plan"]
                self.assertEqual(planned["verification"], "sampled_voxel_rest")
                self.assertEqual(planned["voxel_rest"]["candidate_passes"],
                                 sum(m["kind"] == "cut" for m in baseline["moves"]))
                self.assertGreater(planned["voxel_rest"]["retained_passes"], 0)
                self.assertLess(planned["voxel_rest"]["retained_passes"], planned["voxel_rest"]["candidate_passes"])
                for i in range(0, len(planned["moves"]), 4):
                    rapid, entry, cut, retract = planned["moves"][i:i+4]
                    self.assertEqual([m["kind"] for m in (rapid, entry, cut, retract)],
                                     ["rapid", "entry", "cut", "retract"])
                    self.assertEqual(rapid["xyz"][:2], entry["xyz"][:2])
                    self.assertEqual(retract["xyz"][:2], cut["xyz"][:2])
                    a, b = sorted((entry["xyz"][0], cut["xyz"][0]))
                    self.assertTrue(1 <= a < b <= 4 or 8 <= a < b <= 11, (a, b))
                    self.assertGreaterEqual(cut["xyz"][2], -3.75)
                code = parts.post(project)["nc"]
                replay = parts.replay_nc(project, code)["milling_replay"]
                near_tree(self, replay, rust("replay-nc", {"project":project, "nc":code})["milling_replay"])
                before = project["milling_stock"]["occupied"]
                after = replay["remaining"]["occupied"]
                self.assertTrue(replay["events"])
                self.assertLess(sum(b-a for a,b in zip(after[::2],after[1::2])),
                                sum(b-a for a,b in zip(before[::2],before[1::2])))
                # The target's standing wall and bottom two voxel layers remain.
                for z in range(6):
                    for y in range(8):
                        for x in range(12) if z < 2 else (5, 6):
                            index = (z*8+y)*12+x
                            self.assertTrue(any(a <= index < b for a,b in zip(after[::2],after[1::2])))

    def test_voxel_rest_respects_material_frame_and_rejects_invalid_clearance(self):
        project = voxel_rest_project()
        operation = project["operations"][0]
        operation["voxel_rest"] = True
        original = parts.plan(project)["operations"][0]["plan"]["moves"]
        self.assertTrue(original)
        # The setup uses an opposite Y convention. Reverse the snapshot's Z index
        # so the same cuttable layers land in the setup's upper stock.
        stock = project["milling_stock"]
        indices = (i for a,b in zip(stock["occupied"][::2], stock["occupied"][1::2]) for i in range(a,b))
        stock.update(model_origin_mm=[0, 8, 0], model_axes=[[1,0,0],[0,-1,0],[0,0,-1]],
                     bounds_mm=[[0, 0, 0], [12, 8, 6]],
                     occupied=runs(sorted((5-i//96)*96 + i%96 for i in indices)))
        reoriented = parts.plan(project)
        near_tree(self, reoriented, rust("plan", project))
        moved = reoriented["operations"][0]["plan"]["moves"]
        self.assertEqual(sorted(tuple(m["xyz"]) for m in moved),
                         sorted((x, 8-y, z) for x,y,z in (m["xyz"] for m in original)))
        project["milling_stock"]["occupied"] = []
        empty = parts.plan(project)
        near_tree(self, empty, rust("plan", project))
        self.assertEqual(empty["operations"][0]["plan"]["moves"], [])
        empty = parts.replay_nc(project)
        self.assertEqual(empty["milling_replay"]["events"], [])
        self.assertEqual(empty["milling_replay"], rust("replay-nc", project)["milling_replay"])

        project = voxel_rest_project()
        project["operations"][0]["voxel_rest"] = True
        too_short = deepcopy(project)
        next(t for t in too_short["tools"] if t["id"] == "T2")["flute_mm"] = 1
        low_park = deepcopy(project)
        low_park["machine"]["park"][2] = 0
        misplaced = deepcopy(project)
        misplaced["milling_stock"]["model_origin_mm"] = [0, 0, 1]
        for invalid, reason in ((too_short, "deeper than the tool flute"),
                                (low_park, "park height must clear"),
                                (misplaced, "remaining stock below setup Z zero"),
                                ({k:v for k,v in project.items() if k != "milling_stock"}, "requires imported milling stock")):
            for plan in (parts.plan, lambda p: rust("plan", p)):
                with self.assertRaisesRegex(ValueError, reason):
                    plan(invalid)

    def test_milling_voxels_follow_material_across_a_saved_flip(self):
        project = single(fixture("arc.part.json"), "drill", "T4")
        project.pop("cad", None)
        project["inspection_stock"] = {"min_mm":[0, 0, -6], "max_mm":[12, 12, 0], "pitch_mm":1}
        top = project["operations"][0]
        top["job"]["parameters"].update(holes=[[4,7]], depth=3.5)
        project["setups"].append(project["setups"][0] | {
            "id":"flipped", "wcs":55, "origin_mm":[4,-5,2], "model_origin_mm":[0,12,-6],
            "model_axes":[[1,0,0],[0,-1,0],[0,0,-1]],
        })
        first = parts.replay_nc(project)["milling_replay"]
        self.assertEqual(first, rust("replay-nc", project)["milling_replay"])
        snapshot = json.loads(json.dumps(first["remaining"]))

        def filled(stock, x, y, z):
            nx, ny, _ = stock["shape"]
            i = (z * ny + y) * nx + x
            packed = stock["occupied"]
            return any(a <= i < b for a, b in zip(packed[::2], packed[1::2]))

        self.assertEqual([filled(snapshot, 3, 6, z) for z in range(6)], [True]*3 + [False]*3)
        through = deepcopy(top)
        through.update(id="through", setup="flipped")
        through["job"]["parameters"].update(holes=[[4,5]], depth=6.8)
        project["operations"].append(through)
        whole = parts.replay_nc(project)["milling_replay"]
        self.assertEqual(whole, rust("replay-nc", project)["milling_replay"])
        restart = project | {"operations":[through], "milling_stock":snapshot}
        restart.pop("inspection_stock")
        second = parts.replay_nc(restart)["milling_replay"]
        self.assertEqual(second, rust("replay-nc", restart)["milling_replay"])
        self.assertEqual(second["initial"], snapshot)
        self.assertEqual(second["remaining"], whole["remaining"])
        self.assertTrue(second["events"])
        self.assertFalse(any(filled(second["remaining"], 3, 6, z) for z in range(6)))
        self.assertTrue(all(filled(second["remaining"], 1, 1, z) for z in range(6)))
        restart["milling_stock"] = second["remaining"]
        self.assertEqual(parts.replay_nc(restart)["milling_replay"]["events"], [])
        for bad, message in ((snapshot | {"occupied":[0,4,3,5]}, "occupancy intervals"),
                             (snapshot | {"model_axes":[[1,0,0],[0,-1,0],[0,0,1]]}, "right-handed"),
                             (snapshot | {"cad_sha256":"foreign"}, "different CAD revision")):
            invalid = restart | {"milling_stock":bad}
            for plan in (parts.plan, lambda p: rust("plan", p)):
                with self.assertRaisesRegex(ValueError, message):
                    plan(invalid)

    def test_rotary_readback_replay(self):
        projects = (fixture("indexed-side.part.json"), fixture("fourth-axis.part.json"),
                    single(plate(), "swarf", "T1"))
        for project in projects:
            if project["operations"][0]["id"] == "swarf":
                project.pop("cad")
                project["machine"].update(model="xyzac", bodies=[], collision_pairs=[])
                project["tools"][0].update(flute_mm=12, stickout_mm=28)
                project["operations"][0]["job"]["spindle_rpm"] = 200
            with self.subTest(method=project["operations"][0]["job"]["method"]):
                nc = "\n" + parts.post(project)["nc"]
                replay = parts.replay_nc(project, nc)
                request = {"project": project, "nc": nc}
                near_tree(self, replay, rust("replay-nc", request))
                trace = replay["plan"]["trace"]
                self.assertTrue(any(abs(row["q"][3]) > 1 for row in trace))
                self.assertEqual(trace[-1]["q"], project["machine"]["park"])
                self.assertAlmostEqual(
                    replay["elapsed_motion_s"], parts.estimate_time(project)["programmed_motion_s"],
                    delta=0.00001,
                )
                inverse_time = False
                by_line = {row["nc_line"]: row for row in trace if row["nc_line"]}
                for line, text in enumerate(nc.splitlines(), 1):
                    if text == "G93":
                        inverse_time = True
                    elif text == "G94":
                        inverse_time = False
                    if line in by_line:
                        self.assertTrue(text.startswith("G1 "))
                        row = by_line[line]
                        words = {token[0]: float(token[1:]) for token in text.split()}
                        for i, axis in enumerate("XYZAC"):
                            if axis in words:
                                self.assertAlmostEqual(row["q"][i], words[axis])
                        if inverse_time:
                            self.assertAlmostEqual(row["motion_s"], 60 / words["F"])
                bad = nc.replace("G93\n", "G94\n", 1)
                self.assertNotEqual(nc, bad)
                for read in (parts.replay_nc, lambda p, n: rust("replay-nc", {"project": p, "nc": n})):
                    with self.assertRaisesRegex(ValueError, "line"):
                        read(project, bad)

    def test_linuxcnc_rtcp_posts_workpiece_coordinates_and_audits_readback(self):
        project = rtcp_trim_project()
        output = parts.post(project)
        self.assertEqual(output, rust("post", project))
        code = output["nc"]
        lines = code.splitlines()
        self.assertEqual([line for line in lines if line in ("M428","M429")],["M429","M428","M429"])
        self.assertLess(lines.index("G43 H1"),lines.index("M428"))
        replay = parts.replay_nc(project,code)
        trace = replay["plan"]["trace"]
        near_tree(self,replay,rust("replay-nc",{"project":project,"nc":code}))
        self.assertEqual(trace[-1]["q"],project["machine"]["park"])
        self.assertEqual(replay["readback"]["tcp"],"linuxcnc_xyzac_trt")
        self.assertEqual(parts.verify(project,code),output["readback"])
        self.assertTrue(replay["milling_replay"]["events"])
        self.assertAlmostEqual(replay["elapsed_motion_s"],parts.estimate_time(project)["programmed_motion_s"],places=5)
        sample = next(row for row in reversed(trace) if row["kind"] == "cut")
        words = {word[0]:float(word[1:]) for word in lines[sample["nc_line"]-1].split()}
        origin = project["setups"][0]["origin_mm"]
        pivot = project["machine"]["pivot_mm"]
        x,y,z = [v-o for v,o in zip(sample["q"],pivot)]
        a,c = [math.radians(words[key]) for key in "AC"]
        v = y*math.cos(a)+z*math.sin(a)
        point = [x*math.cos(c)+v*math.sin(c), -x*math.sin(c)+v*math.cos(c), -y*math.sin(a)+z*math.cos(a)]
        for i,key in enumerate("XYZ"):
            self.assertAlmostEqual(point[i]+pivot[i]-origin[i],words[key])
        self.assertGreater(math.dist([words[key]+origin[i] for i,key in enumerate("XYZ")],sample["q"][:3]),.01)
        for run in (parts.replay_nc,lambda p,n:rust("replay-nc",{"project":p,"nc":n})):
            with self.assertRaisesRegex(ValueError,"line"):
                run(project, code.replace("M428","M429"))

        indexed = fixture("indexed-side.part.json")
        indexed["machine"]["tcp"] = project["machine"]["tcp"]
        self.assertNotIn("M428",parts.post(indexed)["nc"].splitlines())
        project["operations"][0]["job"]["post"] = "fanuc"
        for run in (parts.post,lambda p:rust("post",p)):
            with self.assertRaisesRegex(ValueError,"RTCP reference profile requires LinuxCNC"):
                run(project)

    def test_five_axis_machine_profile_requires_controller_rtcp(self):
        project = rtcp_trim_project()
        project["machine_profile_architecture"] = "sim_ac"
        for post in (parts.post, lambda p: rust("post", p)):
            self.assertIn("M428", post(project)["nc"].splitlines())
        for mode in (None, "cam_axes"):
            with self.subTest(mode=mode):
                if mode is None:
                    project["machine"].pop("tcp", None)
                else:
                    project["machine"]["tcp"] = mode
                for post in (parts.post, lambda p: rust("post", p)):
                    with self.assertRaisesRegex(ValueError, "requires controller RTCP"):
                        post(project)

        indexed = fixture("indexed-side.part.json")
        indexed["machine_profile_architecture"] = "xyz_ac"
        for post in (parts.post, lambda p: rust("post", p)):
            self.assertNotIn("M428", post(indexed)["nc"].splitlines())

    def test_rtcp_stationary_tip_exposes_midspan_axis_overtravel(self):
        project = rtcp_trim_project()
        report = parts.plan(project)["operations"]
        project["setups"][0]["origin_mm"] = [0,0,0]
        edge = 5*math.sqrt(3)
        park = [edge,-5,0,0,-30]
        stop = [edge,5,0,0,30]
        project["machine"].update(pivot_mm=[0,0,0],park=park)
        project["machine"]["limits"][0] = [-100,9]
        base = {"op":"trim5","tool":"T1","source":-1}
        trace = [base | {"kind":"begin","q":park},base | {"source":1,"kind":"cut","q":stop},
                 base | {"kind":"park","q":park}]
        plan = {"operations":report,"trace":trace}
        ctx = parts.Context()
        self.assertFalse(flow_recipes.check_twin(ctx,project,report,trace)["issues"])
        project["tools"][0]["gauge_length_mm"] = 40
        profiles = (("linuxcnc_xyzac_trt","linuxcnc"),("mitsubishi_m800v_type1","mitsubishi"),
                    ("fanuc_30i_type1","fanuc"),("siemens_840d_traori","siemens"))
        for profile,dialect in profiles:
            with self.subTest(profile=profile):
                project["machine"]["tcp"] = profile
                report[0]["job"]["post"] = dialect
                groups = flow_recipes.part_blocks(ctx,project,report,trace)
                lines = parts.program(groups)[0]
                _, decoded = parts.read_motion(ctx,project,plan,None,groups=groups)
                cuts = [row for row in decoded if row["kind"] == "cut"]
                self.assertGreater(len(cuts),2)
                self.assertGreater(max(row["q"][0] for row in cuts),9.999)
                self.assertEqual(len({row["nc_line"] for row in cuts}),1)
                for row in cuts:
                    self.assertAlmostEqual(math.hypot(*row["q"][:2]),10,places=6)
                    self.assertGreater(row["rtcp_tolerance_mm"],0)
                if dialect in ("mitsubishi", "fanuc"):
                    stationary = lines[cuts[0]["nc_line"]-1]
                    self.assertRegex(stationary,r"^G1 A0\.0+ C30\.0+ F[0-9.]+$")
                    feed = float(stationary.split(" F")[-1])
                    self.assertAlmostEqual(sum(row["motion_s"] for row in cuts),3600/feed)
                if dialect == "siemens":
                    stationary = lines[cuts[0]["nc_line"]-1]
                    self.assertTrue(stationary.startswith("G1 X10.0000000 Y0.0000000 Z0.0000000 A0.0000000 C30.0000000 "))
                    self.assertEqual(lines[cuts[0]["nc_line"]-2],"G93")
                    feed = float(stationary.split(" F")[-1])
                    self.assertAlmostEqual(sum(row["motion_s"] for row in cuts),60/feed)
                with self.assertRaisesRegex(ValueError,"machine travel exceeded"):
                    flow_recipes.check_twin(ctx,project,report,decoded)

    def test_fanuc_type1_rtcp_at_nonzero_entry_pose_and_multiple_gauges(self):
        project = rtcp_trim_project()
        project["machine"]["tcp"] = "fanuc_30i_type1"
        tool = project["tools"][0]
        tool.update(gauge_length_mm=40, offset=6)
        project["tools"].append(tool | {"id":"T5", "slot":5, "gauge_length_mm":75.25, "offset":9})
        setup = project["setups"][0]
        project["setups"].append(setup | {"id":"side", "wcs":55, "origin_mm":[2,-3,4]})
        first = project["operations"][0]
        first["job"]["post"] = "fanuc"
        project["operations"].append(deepcopy(first) | {"id":"second", "tool":"T5", "setup":"side"})
        output = parts.post(project)
        self.assertEqual(output,rust("post",project))
        code = output["nc"]
        replay = parts.replay_nc(project,code)
        self.assertEqual(replay["readback"]["tcp"], "fanuc_30i_type1")
        self.assertEqual(parts.verify(project,code),output["readback"])
        near_tree(self,replay,rust("replay-nc",{"project":project,"nc":code}))
        self.assertTrue(replay["milling_replay"]["events"])
        self.assertAlmostEqual(replay["elapsed_motion_s"],parts.estimate_time(project)["programmed_motion_s"],places=5)
        trace = replay["plan"]["trace"]
        lines = code.splitlines()
        for op, setup, gauge, h in (("trim5",setup,40,6),("second",project["setups"][1],75.25,9)):
            origin = setup["origin_mm"]
            samples = [sample for sample in trace if sample["op"] == op]
            for sample in samples:
                self.assertAlmostEqual(sample["gauge_z_mm"],sample["q"][2]+gauge)
            switches = [(i,item) for i,sample in enumerate(samples) for item in sample["nc_auxiliary"]
                        if item["words"][0] in (["G",43.4],["G",49])]
            self.assertEqual([item["words"][0][1] for _,item in switches],[49,43.4,49])
            for i,item in switches:
                mode = item["words"][0][1]
                words = dict(item["words"][3:])
                previous = samples[max(i-1,0)]
                axis_z = words["Z"] + origin[2] + (gauge if mode == 43.4 else 0)
                self.assertAlmostEqual(axis_z,previous["gauge_z_mm"],places=6)
                if mode == 43.4:
                    self.assertEqual(words["H"],h)
                    entry_c = previous["q"][4]
                    self.assertGreater(abs(entry_c),1)
                else:
                    self.assertNotIn("H",words)
            middle = next(m for m in reversed(samples) if m["kind"] == "cut")
            words = {word[0]:float(word[1:]) for word in lines[middle["nc_line"]-1].split()}
            xyz = [words[key]+origin[i] for i,key in enumerate("XYZ")]
            self.assertGreater(math.dist(xyz,middle["q"][:3]),.01)
        self.assertIn("\nM0\nG55 G17 G94\nT5 M6\n",code)
        self.assertEqual(trace[-1]["q"],project["machine"]["park"])

        for read in (parts.replay_nc,lambda p,n:rust("replay-nc",{"project":p,"nc":n})):
            with self.assertRaisesRegex(ValueError,"line"):
                read(project, code.replace(" H6 "," H7 ",1))
        plan = parts.plan(project)
        ctx = parts.Context()
        groups = flow_recipes.part_blocks(ctx,project,plan["operations"],plan["trace"])
        cancel = next(row for group in groups for row in group["rows"] if row[0] == ["G",49])
        cancel[3][1] -= 40
        with self.assertRaisesRegex(ValueError,"transition changes the spindle position"):
            parts.read_motion(ctx,project,plan,None,groups=groups)

        for post in (parts.post, lambda p:rust("post", p)):
            unmeasured = deepcopy(project)
            del unmeasured["tools"][0]["gauge_length_mm"]
            with self.assertRaisesRegex(ValueError,"measured gauge length"):
                post(unmeasured)
            conflicting_h = deepcopy(project)
            conflicting_h["tools"][-1]["offset"] = 6
            with self.assertRaisesRegex(ValueError,"H offset has conflicting measured gauge lengths"):
                post(conflicting_h)
            wrong_post = deepcopy(project)
            wrong_post["operations"][0]["job"]["post"] = "linuxcnc"
            with self.assertRaisesRegex(ValueError,"FANUC Type 1 RTCP requires the FANUC post"):
                post(wrong_post)

    def test_siemens_840d_traori_restores_work_offsets_and_cutting_edges(self):
        project = rtcp_trim_project()
        project["machine"]["tcp"] = "siemens_840d_traori"
        project["tools"][0]["offset"] = 6
        project["tools"].append(project["tools"][0] | {"id":"T5", "slot":5, "offset":9})
        setup = project["setups"][0]
        setup["wcs"] = 58
        project["setups"].append(setup | {"id":"side", "wcs":59, "origin_mm":[2,-3,4]})
        first = project["operations"][0]
        first["job"]["post"] = "siemens"
        project["operations"].append(deepcopy(first) | {"id":"second", "tool":"T5", "setup":"side"})
        output = parts.post(project)
        self.assertEqual(output,rust("post",project))
        code = output["nc"]
        lines = code.splitlines()
        self.assertEqual(lines.count("TRAORI"),2)
        self.assertEqual(lines.count("TRAFOOF"),3)
        self.assertIn("\nM0\nG94\nT5\nM6\nG506 G17 D9\n",code)
        for frame in ("G505 G17 D6", "G506 G17 D9"):
            self.assertIn(f"\nTRAORI\n{frame}\nORIWKS\nORIAXESFR\nG93\nG1 ",code)
            self.assertIn(f"\nTRAFOOF\n{frame}\nG93\nG1 ",code)
        self.assertFalse(any(line.startswith(("G58 ","G59 ")) for line in lines))
        replay = parts.replay_nc(project,code)
        self.assertEqual(replay["readback"]["tcp"],"siemens_840d_traori")
        self.assertEqual(parts.verify(project,code),output["readback"])
        near_tree(self,replay,rust("replay-nc",{"project":project,"nc":code}))
        self.assertTrue(replay["milling_replay"]["events"])
        self.assertAlmostEqual(replay["elapsed_motion_s"],parts.estimate_time(project)["programmed_motion_s"],places=5)
        self.assertEqual(replay["plan"]["trace"][-1]["q"],project["machine"]["park"])
        altered = code.replace("\nTRAORI\n", "\n\ntraori\n",1)
        for read in (parts.replay_nc,lambda p,n:rust("replay-nc",{"project":p,"nc":n})):
            trace = read(project,altered)["plan"]["trace"]
            switch = next(aux for sample in trace for aux in sample["nc_auxiliary"]
                          if aux["words"] == [["TRAORI",0]])
            self.assertEqual(altered.splitlines()[switch["line"]-1],"traori")
            for bad in (code.replace("\nTRAORI\n","\nTRAORI(2)\n",1),
                        code.replace("\nORIAXESFR\n","\nORIAXES\n",1),
                        code.replace("\nTRAFOOF\nG506 G17 D9\n","\nTRAFOOF\nG506 G17 D1\n")):
                with self.assertRaisesRegex(ValueError,"line"):
                    read(project,bad)

        plan = parts.plan(project)
        ctx = parts.Context()
        groups = flow_recipes.part_blocks(ctx,project,plan["operations"],plan["trace"])
        switch_group = next(group for group in groups if [["TRAORI",0]] in group["rows"])
        switch_group["rows"].remove([["G",505],["G",17],["D",6]])
        with self.assertRaisesRegex(ValueError,"invalid Siemens orientation mode sequence"):
            parts.read_motion(ctx,project,plan,None,groups=groups)

        indexed = fixture("indexed-side.part.json")
        indexed["machine"]["tcp"] = "siemens_840d_traori"
        for op in indexed["operations"]:
            op["job"]["post"] = "siemens"
        indexed_result = parts.post(indexed)
        self.assertNotIn("TRAORI",indexed_result["nc"].splitlines())
        self.assertNotIn("tcp",indexed_result["readback"])
        self.assertEqual(indexed_result,rust("post",indexed))

        first["job"]["post"] = "linuxcnc"
        for post in (parts.post,lambda p:rust("post",p)):
            with self.assertRaisesRegex(ValueError,"Siemens TRAORI requires the Siemens post"):
                post(project)

    def test_mitsubishi_type1_rtcp_restores_offsets_and_times_g94(self):
        project = rtcp_trim_project()
        project["machine"]["tcp"] = "mitsubishi_m800v_type1"
        project["operations"][0]["job"]["post"] = "mitsubishi"
        project["tools"][0]["offset"] = 6
        output = parts.post(project)
        self.assertEqual(output,rust("post",project))
        code = output["nc"]
        lines = code.splitlines()
        enable = lines.index("G43.4 H6 P1")
        cancel = lines.index("G49")
        self.assertLess(lines.index("G43 H6"),enable)
        self.assertLess(enable,cancel)
        self.assertEqual(lines[cancel+1],"G43 H6")
        self.assertTrue(lines[cancel+2].startswith("G1 "))
        self.assertNotIn("G93",lines)
        replay = parts.replay_nc(project,code)
        near_tree(self,replay,rust("replay-nc",{"project":project,"nc":code}))
        self.assertEqual(parts.verify(project,code),output["readback"])
        self.assertEqual(replay["readback"]["tcp"],project["machine"]["tcp"])
        self.assertEqual(replay["plan"]["trace"][-1]["q"],project["machine"]["park"])
        self.assertTrue(replay["milling_replay"]["events"])
        self.assertAlmostEqual(replay["elapsed_motion_s"],parts.estimate_time(project)["programmed_motion_s"],places=5)
        for read in (parts.replay_nc,lambda p,n:rust("replay-nc",{"project":p,"nc":n})):
            for bad in (code.replace("G43.4 H6 P1","G43 H6 P1"),
                        code.replace("G43.4 H6 P1","G43.4 H6 P2")):
                with self.assertRaisesRegex(ValueError,"line"):
                    read(project,bad)
        project["operations"][0]["job"]["post"] = "linuxcnc"
        for post in (parts.post,lambda p:rust("post",p)):
            with self.assertRaisesRegex(ValueError,"Mitsubishi Type 1 RTCP requires the Mitsubishi post"):
                post(project)

    def test_rotary_replay_of_virtual_controller_posts(self):
        for name in ("fourth-axis.part.json", "indexed-side.part.json"):
            project = fixture(name)
            for dialect in ("fanuc", "mitsubishi", "siemens"):
                with self.subTest(part=name, post=dialect):
                    for op in project["operations"]:
                        op["job"]["post"] = dialect
                    code = parts.post(project)["nc"]
                    python = parts.replay_nc(project, code)
                    request = {"project": project, "nc": code}
                    near_tree(self, python, rust("replay-nc", request))
                    steps = [row for row in python["plan"]["trace"] if row["nc_line"]]
                    self.assertTrue(any(abs(row["q"][3]) > 1 for row in steps))
                    self.assertTrue(all(code.splitlines()[row["nc_line"] - 1].startswith("G1 ")
                                        for row in steps))

    def test_xyzc_replay_and_auxiliary_nc_lines(self):
        project = sleeve()
        code = parts.post(project)["nc"]
        replay = parts.replay_nc(project, code)
        near_tree(self, replay, rust("replay-nc", {"project": project, "nc": code}))
        trace = replay["plan"]["trace"]
        self.assertTrue(any(row["op"] == "wrap" and abs(row["q"][4]) > 1 for row in trace))
        self.assertEqual(trace[-1]["q"], project["machine"]["park"])
        actions = [action for row in trace for action in row["nc_auxiliary"]]
        code_lines = code.splitlines()
        self.assertTrue(any(["M", 66] in action["words"] for action in actions))
        self.assertTrue(any(["M", 6] in action["words"] for action in actions))
        for action in actions:
            self.assertEqual(
                [(word[0], float(word[1:])) for word in code_lines[action["line"] - 1].split()],
                [(letter, value) for letter, value in action["words"]],
            )
        self.assertTrue(replay["simulation"]["chuck_stock"]["rows"])
        stock = replay["chuck_replay"]
        nx = stock["shape"][0]

        def voxels(rows):
            return {i * nx + x for i, row in enumerate(rows)
                    for lo, hi in zip(row[::2], row[1::2]) for x in range(lo, hi)}

        remaining = voxels(stock["initial_rows"])
        operations = set()
        previous = 0
        for step, ranges in stock["events"]:
            self.assertGreater(step, previous)
            self.assertIn(trace[step]["kind"], ("entry", "cut"))
            self.assertGreater(trace[step]["nc_line"], 0)
            removed = {i for lo, hi in zip(ranges[::2], ranges[1::2]) for i in range(lo, hi)}
            self.assertTrue(removed and removed <= remaining)
            remaining -= removed
            operations.add(trace[step]["op"])
            previous = step
        self.assertEqual(operations, {"OD", "bolt", "wrap"})
        self.assertEqual(remaining, voxels(replay["simulation"]["chuck_stock"]["rows"]))

        def native_replay(part, nc=None):
            request = part if nc is None else {"project": part, "nc": nc}
            return rust("replay-nc", request)

        for load in (parts.replay_nc, native_replay):
            with self.assertRaisesRegex(ValueError, "incorrect machine word|invalid machine word"):
                load(project, code.replace("M66", "M67", 1))
            with self.assertRaisesRegex(ValueError, "collision"):
                load(fixture("sleeve-collision.part.json"))

    def test_synchronized_replay_counts_threading_and_tap_return(self):
        tap = single(plate(), "tap", "T4")
        tap["machine"]["model"] = "xyzac"
        tap["operations"][0]["job"]["spindle_rpm"] = 250
        threaded = fixture("reclamp-thread.part.json")
        left = fixture("reclamp-thread.part.json")
        left["operations"][-1]["job"]["parameters"]["hand"] = "left"
        for project, gcode in ((threaded, "G33 "), (left, "G33 "), (tap, "G33.1000000 ")):
            with self.subTest(gcode=gcode):
                code = parts.post(project)["nc"]
                replay = parts.replay_nc(project, code)
                near_tree(self, replay, rust("replay-nc", {"project": project, "nc": code}))
                self.assertAlmostEqual(replay["elapsed_motion_s"],
                                       parts.estimate_time(project)["programmed_motion_s"], delta=0.0001)
                source = code.splitlines()
                steps = [row for row in replay["plan"]["trace"]
                         if row["nc_line"] and source[row["nc_line"] - 1].startswith(gcode)]
                self.assertTrue(steps)
                for m in steps:
                    sync = m["spindle_sync"]
                    self.assertEqual(sync["phase_reference"], "nominal_index")
                    self.assertAlmostEqual(abs(sync["signed_revolutions"]), m["motion_s"] * sync["nominal_rpm"] / 60)
                if gcode == "G33 ":
                    self.assertTrue(all(s["op"] == "back-thread" and s["motion_s"] > 0 for s in steps))
                    expected_direction = -1 if project is left else 1
                    self.assertTrue(all(s["spindle_sync"]["direction"] == expected_direction for s in steps))
                    events = replay["chuck_replay"]["events"]
                    thread_events = [i for i, _ in events if replay["plan"]["trace"][i]["op"] == "back-thread"]
                    self.assertGreater(len(thread_events), 1)
                    self.assertTrue(all(replay["plan"]["trace"][i] in steps for i in thread_events))
                else:
                    for down, up in zip(steps[::2], steps[1::2]):
                        self.assertEqual((down["kind"], up["kind"]), ("cut", "sync_reverse"))
                        self.assertEqual(down["nc_line"], up["nc_line"])
                        self.assertAlmostEqual(down["motion_s"], up["motion_s"])
                        self.assertEqual(up["q"][2], 0)
                        self.assertAlmostEqual(down["spindle_sync"]["signed_revolutions"], -up["spindle_sync"]["signed_revolutions"])

    def test_native_arcs_replay_each_sample_with_one_nc_line_per_quadrant(self):
        project = fixture("arc.part.json")
        project["setups"][0]["origin_mm"] = [3, -4, 2]
        job = project["operations"][0]["job"]
        cases = ((360, "linuxcnc", "xyzac", "G3"), (-281.33, "siemens", "xyzac", "G2"),
                 (360, "grbl", "xyz", "G3"))
        for sweep, post, machine, g in cases:
            with self.subTest(sweep=sweep, post=post, machine=machine):
                project["machine"]["model"] = machine
                job["parameters"]["sweep_deg"] = sweep
                job["post"] = post
                nc = parts.post(project)["nc"]
                result = parts.replay_nc(project, nc)
                near_tree(self, result, rust("replay-nc", {"project": project, "nc": nc}))
                cut = [row for row in result["plan"]["trace"] if row["kind"] == "cut"]
                self.assertGreater(len(cut), 4)
                code_lines = nc.splitlines()
                lines = {row["nc_line"] for row in cut}
                levels = math.ceil(job["parameters"]["depth"] / job["parameters"]["down"])
                self.assertEqual(len(lines), 4 * levels)
                self.assertTrue(all(code_lines[number - 1].startswith(g + " ") for number in lines))
                expected_s = 60 * levels * math.radians(abs(sweep)) * job["parameters"]["radius"] / job["feed_mm_min"]
                self.assertAlmostEqual(sum(row["motion_s"] for row in cut), expected_s, delta=1e-5)

    @unittest.skipUnless(os.getenv("RS274"), "requires independent LinuxCNC interpreter")
    def test_rotary_replay_against_linuxcnc(self):
        project = fixture("indexed-side.part.json")
        code = parts.post(project)["nc"]
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            table, source = folder / "tool.tbl", folder / "indexed.ngc"
            table.write_text("T3 P3 Z0 D4\n")
            source.write_text(code)
            result = subprocess.run(
                [os.environ["RS274"], "-g", "-t", str(table), "-v", "sim.var", str(source)],
                cwd=folder, capture_output=True, text=True, timeout=25,
            )
        self.assertEqual(result.returncode, 0, result.stderr)
        feed = re.findall(r"STRAIGHT_FEED\(([^)]+)\)", result.stdout)
        trace = parts.replay_nc(project, code)["plan"]["trace"]
        motions = [row for row in trace if row["nc_line"]]
        self.assertEqual(len(feed), len(motions))
        for coordinates, motion in zip(feed, motions):
            x, y, z, a, _, c = map(float, coordinates.split(","))
            for expected, actual in zip([x, y, z, a, c], motion["q"]):
                self.assertAlmostEqual(expected, actual, delta=0.000051)

    def test_machine_profile_keeps_indexing_distinct_from_simultaneous_motion(self):
        project = fixture("fourth-axis.part.json")
        project["machine_profile_architecture"] = "xyz_a"
        joint = next(k for k, spec in methods.CATALOG["methods"].items() if spec["machine"] == "sim_a")
        project["operations"][0]["job"] = methods.example(joint)
        for plan in (parts.plan, lambda part: rust("plan", part)):
            with self.assertRaisesRegex(ValueError, "simultaneous rotary motion"):
                plan(project)
            with self.assertRaisesRegex(ValueError, "differs from physical axes"):
                plan(project | {"machine_profile_architecture": "xyzc"})

    def test_cad_revision_selection_and_causal_stock(self):
        project = plate()
        report = parts.plan(project)
        near_tree(self, report, rust("plan", project))
        ops = report["operations"]
        self.assertEqual(
            ops[1]["job"]["parameters"]["stock_grid"], ops[0]["stock_grid"]
        )
        self.assertEqual(ops[1]["job"]["parameters"]["top"], ops[0]["target_grid"])
        self.assertEqual(
            [r["q"] for r in report["trace"] if r["kind"] == "park"],
            [project["machine"]["park"]] * 4,
        )
        for key, value in [("source_sha256", "stale"), ("faces", ["Face999"])]:
            wrong = deepcopy(project)
            wrong["operations"][0][key] = value
            for plan in (parts.plan, lambda j: rust("plan", j)):
                with self.assertRaises(ValueError):
                    plan(wrong)
        for origin in ("finish", "missing"):
            wrong = deepcopy(project)
            wrong["operations"][1]["stock_from"] = origin
            with self.assertRaises(ValueError):
                parts.plan(wrong)
        wrong = deepcopy(project)
        wrong["operations"][1]["job"]["parameters"]["cell"] = 2
        with self.assertRaisesRegex(ValueError, "spacing"):
            parts.plan(wrong)

    def test_rest_stock_transfer_between_perpendicular_xy_frames(self):
        project = plate()
        project["operations"] = project["operations"][:2]
        original = parts.plan(project)["operations"][0]
        prior = original["stock_grid"]
        width = len(prior[0])
        height = len(prior)
        pitch = original["job"]["parameters"]["cell"]
        shift_z = 0.5
        destination = project["setups"][0] | {
            "id": "reclamp",
            "wcs": 55,
            "model_origin_mm": [width * pitch, 0, shift_z],
            "model_axes": [[0, 1, 0], [-1, 0, 0], [0, 0, 1]],
        }
        project["setups"].append(destination)
        project["operations"][1]["setup"] = destination["id"]
        report = parts.plan(project)
        near_tree(self, report, rust("plan", project))
        rest = report["operations"][1]

        def rotate(grid):
            return [[grid[x][width - 1 - y] - shift_z for x in range(height)] for y in range(width)]

        self.assertEqual(rest["job"]["parameters"]["top"], rotate(original["target_grid"]))
        self.assertEqual(rest["job"]["parameters"]["stock_grid"], rotate(prior))
        self.assertTrue(any(move["kind"] == "cut" for move in rest["plan"]["moves"]))
        cases = (
            ({"model_origin_mm": [width * pitch + pitch / 2, 0, 0]}, "whole-cell"),
            ({"model_origin_mm": [0, 0, 0]}, "destination grid corner"),
            ({"model_origin_mm": [width * pitch, 0, -1]}, "above setup Z zero"),
            ({"model_axes": [[1, 0, 0], [0, -1, 0], [0, 0, -1]]}, "same-direction"),
        )
        for patch, message in cases:
            with self.subTest(message=message):
                project["setups"][1] = destination | patch
                for plan in (parts.plan, lambda part: rust("plan", part)):
                    with self.assertRaisesRegex(ValueError, message):
                        plan(project)

    def test_reprojected_stock_for_different_spacing_and_tilt(self):
        project = plate()
        project["operations"] = project["operations"][:2]
        original = parts.plan(project)["operations"][0]
        source_pitch = original["job"]["parameters"]["cell"]
        ny, nx = len(original["stock_grid"]), len(original["stock_grid"][0])
        floor_z, pitch = -6, 3.5
        dest = project["setups"][0] | {"id": "reclamp", "wcs": 55}
        project["setups"].append(dest)
        op = project["operations"][1]
        op.update(setup=dest["id"], stock_transfer={})
        op["job"]["parameters"]["cell"] = pitch
        turn = math.radians(30)
        c, s = math.cos(turn), math.sin(turn)
        frames = (
            ([[c,s,0],[-s,c,0],[0,0,1]], [-.2, -nx*source_pitch*s-.2, 1], None),
            ([[1,0,0],[0,c,s],[0,-s,c]], [-.2, s*floor_z-.2, 1], floor_z),
            ([[1,0,0],[0,-1,0],[0,0,-1]], [0,-ny*source_pitch,-floor_z+1], floor_z),
        )
        native = lambda part: rust("plan", part)
        for axes, datum, bottom in frames:
            with self.subTest(axes=axes):
                origin = [sum(axes[j][i] * datum[j] for j in range(3)) for i in range(3)]
                dest.update(model_origin_mm=origin, model_axes=axes)
                op["stock_transfer"] = {} if bottom is None else {"source_bottom_mm": bottom}
                planned = parts.plan(project)
                near_tree(self, planned, native(project))
                rest = planned["operations"][1]
                rebuilt = rest["job"]["parameters"]
                self.assertEqual(rebuilt["cell"], pitch)
                self.assertEqual("stock_bottom_mm" in rest, bottom is not None)

                def witness_grid(grid, dst):
                    # Every interior sample of a source material column must lie below the destination upper bound.
                    for row in range(ny):
                        for col in range(nx):
                            top = grid[row][col]
                            zs = [top] if bottom is None else [bottom, (bottom + top) / 2, top]
                            for u in (.01, .51, .99):
                                for v in (.01, .51, .99):
                                    for z in zs:
                                        source = [(col+u)*source_pitch, (row+v)*source_pitch, z]
                                        x, y, height = [sum(a*b for a, b in zip(axis, source)) - datum[j]
                                                        for j, axis in enumerate(axes)]
                                        i, k = math.floor(x / pitch), math.floor(y / pitch)
                                        self.assertTrue(0 <= k < len(dst) and 0 <= i < len(dst[k]))
                                        self.assertGreaterEqual(dst[k][i] + 1e-8, height)

                witness_grid(original["stock_grid"], rebuilt["stock_grid"])
                witness_grid(original["target_grid"], rebuilt["top"])
                if axes[2][2] == -1:
                    self.assertEqual(rebuilt["stock_grid"], rebuilt["top"])
                    self.assertFalse(any(m["kind"] == "cut" for m in rest["plan"]["moves"]))
                else:
                    self.assertTrue(any(m["kind"] == "cut" for m in rest["plan"]["moves"]))
                    if bottom is not None:
                        nc = parts.post(project)["nc"]
                        self.assertIn("verification", rust("verify", {"project": project, "nc": nc}))

        child = deepcopy(op)
        child.update(id="second-rest", stock_from=op["id"], stock_transfer={})
        project["operations"].append(child)
        chained = parts.plan(project)
        near_tree(self, chained, native(project))
        self.assertAlmostEqual(chained["operations"][2]["stock_bottom_mm"], chained["operations"][1]["stock_bottom_mm"])
        child["stock_transfer"] = {"source_bottom_mm": -.5}
        for plan in (parts.plan, native):
            with self.assertRaisesRegex(ValueError, "discard inherited stock"):
                plan(project)
        project["operations"].pop()

        for value, diagnostic in (({}, "requires a source stock bottom"),
                                  ({"source_bottom_mm": -.5}, "above a source grid height")):
            op["stock_transfer"] = value
            for plan in (parts.plan, native):
                with self.assertRaisesRegex(ValueError, diagnostic):
                    plan(project)
        op["stock_transfer"] = {"source_bottom_mm": floor_z}
        op["job"]["parameters"]["cell"] = .25
        for plan in (parts.plan, native):
            with self.assertRaisesRegex(ValueError, "use a larger spacing"):
                plan(project)

    def test_intermediate_rotation_and_assembly_reach(self):
        moving = {
            "id": "jaw",
            "frame": "chuck_c",
            "min_mm": [9, -1, -1],
            "max_mm": [11, 1, 1],
        }
        fixed = {
            "id": "vise",
            "frame": "fixed",
            "min_mm": [-1, 9, -1],
            "max_mm": [1, 11, 1],
        }
        a = [0, 0, 0, 0, 0]
        b = [0, 0, 0, 0, 180]
        for left, right, expected in [(a, a, False), (b, b, False), (a, b, True)]:
            self.assertEqual(
                flow_recipes.collision(
                    parts.Context(), moving, fixed, left, right, [0, 0, 0], 0
                ),
                expected,
            )
        j = single(sleeve(), "wrap_c", "T3")
        j["machine"].update(bodies=[moving, fixed], collision_pairs=[["jaw", "vise"]])
        p = j["operations"][0]["job"]["parameters"]
        p["wrap"] = [[0, 0], [6, p["radius"] * math.pi]]
        for run in [parts.simulate, lambda j: rust("simulate", j)]:
            self.assertTrue(any(h["pair"] == ["jaw", "vise"] for h in run(j)["issues"]))
        self.assertRaises(ValueError, parts.post, j)
        j = plate()
        j["tools"][3].update(flute_mm=1, stickout_mm=1)
        for run in [parts.simulate, lambda j: rust("simulate", j)]:
            self.assertTrue(
                any(
                    h["op"] == "holes" and h["pair"] == ["holder", "workpiece"]
                    for h in run(j)["issues"]
                )
            )

    def test_turning_analytic_volume_and_live_cut_continuity(self):
        ctx = parts.Context()
        blank = dict(
            radius_mm=14, bore_mm=0, length_mm=20, radial_bins=70, axial_bins=20
        )
        moves = [dict(kind="entry", xyz=[12, 0, 0]), dict(kind="cut", xyz=[12, 0, -20])]
        sim = flow_recipes.lathe_stock(ctx, blank, [], moves, "turn_od", {})
        self.assertAlmostEqual(sim["removed_mm3"], math.pi * (14**2 - 12**2) * 20, 8)
        self.assertEqual(
            flow_recipes.lathe_stock(ctx, blank, sim["occupied"], moves, "turn_od", {})[
                "removed_mm3"
            ],
            0,
        )
        j = sleeve()
        j["operations"].insert(2, j["operations"][1] | {"id": "same_holes"})
        sim = parts.simulate(j)
        near_tree(self, sim, rust("simulate", j))
        cuts = sim["turning"]
        self.assertGreater(cuts[1]["removed_cells"], 0)
        self.assertEqual(cuts[2]["removed_cells"], 0)
        s = sim["chuck_stock"]
        n = s["shape"][0]
        pitch = s["xy_pitch_mm"]

        def occupied(x, y, z):
            row = s["rows"][
                int(-z / s["z_pitch_mm"]) * n + int((y - s["xy_min_mm"]) / pitch)
            ]
            ix = int((x - s["xy_min_mm"]) / pitch)
            return any(a <= ix < b for a, b in zip(row[::2], row[1::2]))

        self.assertFalse(occupied(8, 0, -1))
        self.assertTrue(occupied(4, 2, -1))

    def test_live_tool_handoffs_and_timeout(self):
        base = sleeve()
        for name, spec in methods.CATALOG["methods"].items():
            if spec["axes"] != "XYZC":
                continue
            with self.subTest(method=name):
                tool = next(t for t in base["tools"] if t["role"] == spec["tool_role"])
                j = single(deepcopy(base), name, tool["id"])
                j["machine"].pop("turn_blank")
                p = j["operations"][0]["job"]["parameters"]
                if "dia" in p:
                    j["tools"][tool["slot"] - 1]["diameter_mm"] = p["dia"]
                out = parts.post(j)
                nc = out["nc"]
                self.assertEqual(out, rust("post", j))
                self.assertLess(nc.index("M101"), nc.index("M102"))
                self.assertLess(nc.index("M105"), nc.index("M106"))
                self.assertLess(nc.index("M106"), nc.index("M107"))
                self.assertIn("M66 P0 L3", nc)
                self.assertIn("(abort,Open-JCAM input timeout)", nc)
                self.assertEqual("M104" in nc, name not in ("polar", "wrap_c"))
        j = base
        nc = parts.post(j)["nc"]
        for a, b in [
            ("M101", "M102"),
            ("T1 M6", "T3 M6"),
            ("G54", "G55"),
            ("LT 0", "GT 0"),
            ("F2400.", "F2450."),
        ]:
            edited = nc.replace(a, b, 1)
            self.assertNotEqual(edited, nc)
            for verify in (
                parts.verify,
                lambda j, n: rust("verify", {"project": j, "nc": n}),
            ):
                with self.assertRaises(ValueError):
                    verify(j, edited)

    def test_holder_nose_against_machine_components(self):
        part = fixture("arc.part.json")
        part["operations"][0]["job"]["parameters"]["sweep_deg"] = 10
        part["machine"]["bodies"] = [
            dict(id=name,frame="spindle",min_mm=[7.4,-.1,z],max_mm=[7.6,.1,z+.15])
            for name,z in [("front",18.05),("body",21.05)]
        ]
        part["machine"]["collision_pairs"] = [["holder","front"],["holder","body"]]
        for size,expected in [(0,{"front","body"}),(2,{"body"})]:
            part["tools"][0]["holder_chamfer_mm"] = size
            for calculate in (parts.simulate, lambda p: rust("simulate",p)):
                self.assertEqual({r["pair"][1] for r in calculate(part)["issues"]},expected)

    def test_two_diameter_holder_has_a_square_shoulder_and_only_one_chamfer(self):
        part = fixture("arc.part.json")
        part["operations"][0]["job"]["parameters"]["sweep_deg"] = 10
        tool = part["tools"][0]
        tool.update(holder_front_step={"diameter_mm": 8, "length_mm": 6}, holder_chamfer_mm=1)
        probes = [("nose", 3.7, 18.02), ("front", 3.7, 20),
                  ("below_shoulder", 7.4, 23.7), ("above_shoulder", 7.4, 24.02)]
        part["machine"]["bodies"] = [
            dict(id=name, frame="spindle", min_mm=[r,-.05,z], max_mm=[r+.05,.05,z+.05])
            for name,r,z in probes]
        part["machine"]["collision_pairs"] = [["holder",name] for name,_,_ in probes]
        for simulate in (parts.simulate, lambda p: rust("simulate",p)):
            self.assertEqual({row["pair"][1] for row in simulate(part)["issues"]}, {"front","above_shoulder"})
        for change in ({"diameter_mm":16}, {"length_mm":tool["holder_length_mm"]}, {"length_mm":.5}):
            invalid=deepcopy(part)
            invalid["tools"][0]["holder_front_step"].update(change)
            for plan in (parts.plan, lambda p: rust("plan",p)):
                with self.assertRaisesRegex(ValueError, "holder|chamfer"):
                    plan(invalid)

    def test_chamfer_sweeps_workpiece_facet(self):
        part = fixture("arc.part.json")
        part["operations"][0]["job"]["parameters"]["sweep_deg"] = 10
        part["cad"] = plate()["cad"]
        part["cad"]["faces"] = part["cad"]["faces"][:1]
        facet = part["cad"]["faces"][0]
        for z, size, expected in [(14.2,0,True),(14.2,2,False),(17,2,True)]:
            facet["triangles_mm"] = [[[19.4,0,z],[19.6,0,z],[19.4,.2,z]]]
            part["tools"][0]["holder_chamfer_mm"] = size
            for calculate in (parts.simulate, lambda p: rust("simulate",p)):
                hits = [r["pair"] for r in calculate(part)["issues"]]
                self.assertEqual(["holder","workpiece"] in hits, expected)

    def test_multi_setup_and_controller_profiles(self):
        j = single(plate(), "peck", "T4")
        other = deepcopy(j["setups"][0])
        other.update(id="back", wcs=55, origin_mm=[10, 0, 0])
        j["setups"].append(other)
        j["operations"].append(
            j["operations"][0]
            | {
                "id": "second",
                "setup": "back",
                "job": deepcopy(j["operations"][0]["job"]),
            }
        )
        for post in ("linuxcnc", "siemens", "mitsubishi", "fanuc", "grbl"):
            with self.subTest(post=post):
                for op in j["operations"]:
                    op["job"]["post"] = post
                out = parts.post(j)
                self.assertEqual(out, rust("post", j))
                self.assertIn("M0\nG55", out["nc"])
                self.assertEqual(out["nc"].count("M6"), 0 if post == "grbl" else 1)
                self.assertEqual(
                    out["readback"]["lines"],
                    out["readback"]["source_map"][-1]["last_line"],
                )
        j["tools"].append(j["tools"][-1] | {"id": "extra", "slot": 8})
        j["operations"][1]["tool"] = "extra"
        with self.assertRaisesRegex(ValueError, "preset tool"):
            parts.post(j)

    def test_synchronous_combined_and_machine_speed(self):
        for job in [
            single(plate(), "tap", "T4"),
            single(sleeve(), "turn_thread", "T1"),
        ]:
            op = job["operations"][0]
            op["job"]["spindle_rpm"] = 250
            p = op["job"]["parameters"]
            p["hand"] = "left"
            tap = op["job"]["method"] == "tap"
            if not tap:
                p.update(starts=3, pitch=1.25)
            out = parts.post(job)
            self.assertEqual(out, rust("post", job))
            nc = out["nc"]
            self.assertIn("S250 M4", nc)
            if tap:
                self.assertEqual(nc.count("G33.1000000"), len(p["holes"]))
            else:
                self.assertIn("K3.7500000", nc)
                trace = parts.plan(job)["trace"]
                entries = {round(m["q"][2], 4) for m in trace if m["kind"] == "entry"}
                self.assertEqual(entries, {7.5, 8.75, 10})
            op["job"]["spindle_rpm"] = 10000
            with self.assertRaisesRegex(ValueError, "synchronous feed"):
                parts.post(job)

    def test_measured_pivot_and_degenerate_data(self):
        points = fixture("virtual-pivot.calibration.json")
        result = parts.calibrate(points)
        self.assertEqual(result, rust("calibrate", points))
        self.assertEqual(result["pivot_mm"], [1, 2, 3])
        points["a_points"][1][0] += 0.1
        for run in (parts.calibrate, lambda j: rust("calibrate", j)):
            with self.assertRaises(ValueError):
                run(points)

    @unittest.skipUnless(
        os.environ.get("RS274"), "requires independent LinuxCNC interpreter"
    )
    def test_reference_interpreter_combined_with_tool_table(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tbl = root / "tool.tbl"
            tbl.write_text("".join(f"T{i} P{i} D3 Z0\n" for i in range(1, 5)))
            for project in [
                plate(),
                single(plate(), "tap", "T4"),
                single(sleeve(), "turn_thread", "T1"),
            ]:
                if len(project["operations"]) == 1:
                    project["operations"][0]["job"]["spindle_rpm"] = 200
                src = root / "part.ngc"
                src.write_text(parts.post(project)["nc"])
                proc = subprocess.run(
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
                self.assertIn("PROGRAM_END()", proc.stdout, proc.stderr)
                self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_native_step_edge_loop_and_indexed_side(self):
        j = plate()
        j = single(j, "poly_pocket", "T1")
        op = j["operations"][0]
        j["setups"][0]["model_origin_mm"][2] = -9
        op.update(
            boundary_edges=["Edge4", "Edge2", "Edge3", "Edge1"],
            source_sha256=j["cad"]["sha256"],
        )
        report = parts.plan(j)
        near_tree(self, report, rust("plan", j))
        p = report["operations"][0]["job"]["parameters"]
        self.assertEqual(
            {tuple(q) for q in p["boundary"]}, {(0, 0), (32, 0), (0, 24), (32, 24)}
        )
        self.assertEqual(p["poly_islands"], [])
        op["boundary_edges"].pop()
        with self.assertRaises(ValueError):
            parts.plan(j)
        j = fixture("indexed-side.part.json")
        report = parts.plan(j)
        near_tree(self, report, rust("plan", j))
        ac = report["operations"][0]["plan"]["indexed_ac"]
        self.assertEqual(ac, [90, 0])
        for a, b in zip(report["trace"], report["trace"][1:]):
            if a["q"][3:] != b["q"][3:]:
                self.assertEqual(a["q"][:3], j["machine"]["park"][:3])
                self.assertEqual(a["q"][:3], b["q"][:3])
        self.assertEqual(parts.post(j), rust("post", j))
        j["operations"][0]["indexed_ac_options"] = [[0, 0], [-90, 0]]
        for run in (parts.plan, lambda j: rust("plan", j)):
            with self.assertRaises(ValueError):
                run(j)

    def test_mesh_scallop_against_independent_points(self):
        job = fixture("mesh-scallop.method.json")
        res = methods.plan(job)
        p = job["parameters"]
        r = p["dia"] / 2
        near_tree(self, res, rust("plan", job))
        sweeps = []
        for a, b in zip(res["moves"], res["moves"][1:]):
            if b["kind"] == "cut":
                a, b = a["xyz"], b["xyz"]
                sweeps.append(([a[0], a[1], a[2] + r], [v - u for u, v in zip(a, b)]))
        for f in p["surface_mesh"]:
            a, b, c = f
            u = [y - x for x, y in zip(a, b)]
            v = [y - x for x, y in zip(a, c)]
            n = [
                u[1] * v[2] - u[2] * v[1],
                u[2] * v[0] - u[0] * v[2],
                u[0] * v[1] - u[1] * v[0],
            ]
            scale = math.copysign(math.hypot(*n), n[2])
            for i in range(6):
                for j in range(6 - i):
                    q = [
                        a[k]
                        + (u[k] * i + v[k] * j) / 5
                        + n[k] / scale * (p["allow"] + p["scallop"])
                        for k in range(3)
                    ]

                    def distance(seg):
                        start, d = seg
                        delta = [v - u for u, v in zip(start, q)]
                        t = max(
                            0,
                            min(
                                1,
                                sum(x * y for x, y in zip(delta, d))
                                / (sum(x * x for x in d) or 1),
                            ),
                        )
                        return math.hypot(*(x - t * y for x, y in zip(delta, d)))

                    self.assertLessEqual(min(map(distance, sweeps)), r - 0.00099)
        p["scallop"] = r
        self.assertRaises(ValueError, methods.plan, job)

    @unittest.skipUnless(
        Path("/usr/lib/freecad/lib").is_dir(),
        "requires FreeCAD with its Python modules",
    )
    def test_native_preparers_and_island_allowance(self):
        from test_methods import segment_distance

        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            dest = tmp / "out.json"
            src = ROOT / "examples"
            subprocess.run(
                [
                    "/usr/bin/python3",
                    str(ROOT / "scripts/import_topology.py"),
                    str(src / "sloped-plate.step"),
                    str(dest),
                ],
                check=True,
                capture_output=True,
            )
            cad = json.loads(dest.read_text())
            expected = fixture("sloped-plate.cad.json")
            self.assertEqual(cad["sha256"], expected["sha256"])
            self.assertEqual(
                [f["edges"] for f in cad["faces"]],
                [f["edges"] for f in expected["faces"]],
            )
            subprocess.run(
                [
                    "/usr/bin/python3",
                    str(ROOT / "scripts/prepare_adaptive.py"),
                    str(src / "adaptive-source.json"),
                    str(dest),
                ],
                check=True,
                capture_output=True,
            )
            j = json.loads(dest.read_text())
            moves = methods.plan(j)["moves"]
            near_tree(self, moves, rust("plan", j)["moves"])
            source = fixture("adaptive-source.json")
            edges = [
                (a, b)
                for ring in [source["boundary"], *source["islands"]]
                for a, b in zip(ring, ring[1:] + ring[:1])
            ]
            clearance = (
                source["diameter_mm"] / 2 + source["side_mm"] - source["tolerance_mm"]
            )
            for a, b in zip(moves, moves[1:]):
                if (
                    b["kind"] not in ("cut", "entry")
                    or min(a["xyz"][2], b["xyz"][2]) >= 0
                ):
                    continue
                u, v = a["xyz"][:2], b["xyz"][:2]
                for x, y in edges:
                    self.assertGreaterEqual(
                        min(segment_distance(q, x, y) for q in (u, v)), clearance
                    )
                    if u != v:
                        self.assertGreaterEqual(
                            min(segment_distance(q, u, v) for q in (x, y)), clearance
                        )

    def test_convex_components_with_overlapping_bounding_boxes(self):
        j = single(sleeve(), "live_axial", "T2")
        j["machine"].pop("turn_blank")
        a = dict(
            id="body",
            frame="fixed",
            min_mm=[0, 0, 0],
            max_mm=[2, 2, 2],
            convex_vertices_mm=[[0, 0, 0], [2, 0, 0], [0, 2, 0], [0, 0, 2]],
        )
        b = dict(
            id="jaw",
            frame="chuck_c",
            min_mm=[0, 0, 0],
            max_mm=[2, 2, 2],
            convex_vertices_mm=[[2, 2, 2], [0, 2, 2], [2, 0, 2], [2, 2, 0]],
        )
        j["machine"].update(bodies=[a, b], collision_pairs=[["body", "jaw"]])
        # Keep C stationary; both boxes coincide, but x+y+z separates the two hulls.
        j["operations"][0]["job"]["parameters"]["count"] = 1
        for run in (parts.simulate, lambda j: rust("simulate", j)):
            self.assertFalse(run(j)["issues"])
        b["convex_vertices_mm"][0] = [0.5, 0.5, 0.5]
        for run in (parts.simulate, lambda j: rust("simulate", j)):
            self.assertTrue(run(j)["issues"])

    def test_catalog_in_full_virtual_machine_programs(self):
        for name, spec in methods.CATALOG["methods"].items():
            if name == "native_ball_uv":
                continue  # The original exchange and bound face are covered in test_native_ball_finishing.
            with self.subTest(method=name):
                axes = spec["axes"]
                lathe = axes in ("XZ_radius", "XZ+phase", "XYZC")
                j = single(sleeve() if lathe else plate(), name, "T1")
                j.pop("cad", None)
                machine = j["machine"]
                machine.pop("turn_blank", None)
                model = (
                    "xyzc"
                    if lathe
                    else "xyza"
                    if axes == "XYZA"
                    else "xyzac"
                    if axes in ("XYZAC", "tool_pose")
                    else "xyz"
                )
                machine.update(model=model, bodies=[], collision_pairs=[])
                job = j["operations"][0]["job"]
                p = job["parameters"]
                job["spindle_rpm"] = 200
                diameter = p.get(
                    "dia", p.get("hole_dia", p.get("prepared", {}).get("diameter", 4))
                )
                j["tools"][0].update(
                    role=spec["tool_role"],
                    diameter_mm=diameter,
                    flute_mm=p.get("flute", 12),
                    stickout_mm=28,
                )
                if name == "t_slot":
                    j["tools"][0].update(neck_diameter_mm=p["neck"], head_thickness_mm=p["head_h"])
                py = parts.post(j)["nc"]
                native = rust("post", j)["nc"]
                if py != native:
                    parts.verify(j, native)
                    rust("verify", {"project": j, "nc": py})
                self.assertTrue(py.endswith("M2\n"))

    def test_c_frame_sign_and_part_line_numbers(self):
        part = fixture("fourth-axis.part.json")
        self.assertEqual(parts.post(part), rust("post", part))
        # Tool and XY table maintain the programmed relative position as XY axes move.
        for frame, relative in [("table", [-10, 4, 0]), ("spindle", [0, 0, 8])]:
            base = {
                "frame": frame,
                "min_mm": [0, 0, 0],
                "max_mm": [1, 1, 1],
                "axis_factors": flow_recipes.linear_frame(frame, "c_frame_table_xy"),
            }
            p = flow_recipes.transformed_vertices(
                parts.Context(), base, [10, -4, 8, 0, 0], [0, 0, 0], [[0, 0, 0]]
            )
            self.assertEqual(p[0], relative)
        nc = parts.post(part)["nc"]
        edited = "\n" + nc.replace("\n", "\n\n", 1)
        result = parts.verify(part, edited)
        self.assertEqual(result, rust("verify", {"project": part, "nc": edited}))
        self.assertEqual(result["source_map"][0]["first_line"], 2)
        self.assertEqual(
            result["source_map"][-1]["last_line"], len(edited.splitlines())
        )

        job = sleeve()
        txt = "\n" + parts.post(job)["nc"]
        lines = txt.splitlines()
        i = next(i for i, v in enumerate(lines) if v.startswith("M105 P"))
        lines[i] = lines[i].replace("M105", "M106")
        tampered = "\n".join(lines)
        for verify in (
            parts.verify,
            lambda j, n: rust("verify", {"project": j, "nc": n}),
        ):
            with self.assertRaisesRegex(ValueError, rf"line {i + 1}:.*operation bolt"):
                verify(job, tampered)
