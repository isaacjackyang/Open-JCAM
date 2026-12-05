"""The native planner can leave a roofed groove through a cleared side channel."""

from copy import deepcopy
import math
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from axiscam import ac_nc, asset_store, methods, parts
from axiscam.step_import import import_file, prepare_native
from native_spline_fixture import MODELS, generate_axis_search_cases
from native_spline_fixture import native_cad
import_file, prepare_native = native_cad(import_file, prepare_native)
from test_engine import fixture, rust
from test_fixture_routing import clamp
from test_methods import near_tree


def side_exit_fixture(source):
    part = fixture("indexed-side.part.json")
    part["cad"] = import_file(source)
    machine = part["machine"]
    machine.update(bodies=[], collision_pairs=[])
    machine["limits"][3:] = [[-5,5],[-180,180]]
    tool = part["tools"][2]
    tool.update(diameter_mm=1.2, flute_mm=1.8, stickout_mm=2.5, holder_diameter_mm=1.6, holder_length_mm=1)
    face = next(f["id"] for f in part["cad"]["faces"] if f["surface"] == "Part::GeomCylinder")
    digest = part["cad"]["sha256"]
    part["milling_stock"] = dict(kind="milling_voxel_stock", version=1, model_origin_mm=[0,0,0],
        model_axes=[[1,0,0],[0,1,0],[0,0,1]], shape=[3,3,3], occupied=[],
        bounds_mm=[[-8,-5,-12],[8,12,0]], cad_sha256=digest)
    part["operations"] = []
    request = dict(asset_sha256=digest, source_name=source.name, face=face,
        dia=1.2, step=1.2, chord=.04, allow=0, safe=1, axis_search=True,
        tool_assembly={k:tool[k] for k in ("stickout_mm","holder_diameter_mm","holder_length_mm")},
        machine_travel={k:machine[k] for k in ("park","pivot_mm","limits")} | {"origin_mm":[0,0,0]})
    return part, request


def baffled_exit_fixture(source):
    part, request = side_exit_fixture(source)
    part["milling_stock"]["bounds_mm"] = [[-13,-16,-12],[13,15,0]]
    return part, request


def swivel_exit_fixture(source):
    part, request = side_exit_fixture(source)
    part["machine"]["limits"][3] = [-20,20]
    part["milling_stock"]["bounds_mm"] = [[-30,-20,-13],[30,20,11]]
    return part, request | {"link_search":True, "link_side_mm":3}


def scene_axis_fixture(source):
    part, request = side_exit_fixture(source)
    part["machine"]["limits"][3] = [-75,75]
    part["milling_stock"]["bounds_mm"] = [[-10,-10,-20],[30,20,10]]
    part["fixture_avoidance"] = dict(strategy="lift",clearance_mm=.02,safe_z_mm=1)
    low, high = [12,2.5,-5], [12.6,3.5,-4.5]
    part["scene_objects"] = [clamp("clamp",low,high)]
    return part, request, [[[x-.02 for x in low],[x+.02 for x in high]]]


@unittest.skipUnless(MODELS, "requires FreeCAD or the committed CAD models")
class SideExit(unittest.TestCase):
    def test_scene_fixture_axes_preserve_contacts_and_all_six_passes(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"OPEN_JCAM_DATA_DIR":directory}):
            generate_axis_search_cases(directory)
            path = Path(directory) / "search-undercut.step"
            part, request, bounds = scene_axis_fixture(path)
            asset_store.store_file(path)
            baseline = prepare_native(request)
            request["fixture_bounds_mm"] = bounds
            prepared = prepare_native(request)
            near_tree(self,prepared,rust("prepare-native-face",request))
            with self.assertRaisesRegex(ValueError,"invalid native fixture bounds"):
                prepare_native(request | {"fixture_bounds_mm":[bounds[0][::-1]]})
            with self.assertRaisesRegex(ValueError,"requires alternate axes and machine travel"):
                prepare_native(request | {"machine_travel":None})
            swallowed = deepcopy(bounds)
            swallowed[0][0] = [8,-1,-9]
            swallowed[0][1] = [14,7,1]
            with self.assertRaisesRegex(ValueError,"found no safe direction"):
                prepare_native(request | {"fixture_bounds_mm":swallowed})

        op = dict(id="Finish",tool="T3",setup="top",job=baseline["job"],
                  faces=[request["face"]],source_sha256=request["asset_sha256"])
        part["operations"] = [op]
        before = parts.plan(part)["operations"][0]["plan"]["fixture_routing"]
        self.assertGreater(before["skipped_cut_spans"],0)
        before_rows = baseline["job"]["parameters"]["native_contact_rows"]
        after_rows = prepared["job"]["parameters"]["native_contact_rows"]
        self.assertEqual(len(after_rows),6)
        self.assertEqual([[item[:2] for item in row] for row in before_rows],
                         [[item[:2] for item in row] for row in after_rows])
        self.assertTrue(any(old[2] != new[2] for a,b in zip(before_rows,after_rows) for old,new in zip(a,b)))
        op["job"] = prepared["job"]
        code = parts.post(part)["nc"]
        self.assertEqual(code,rust("post",part)["nc"])
        replay = parts.replay_nc(part,code)["plan"]
        near_tree(self,replay,rust("replay-nc",{"project":part,"nc":code})["plan"])
        self.assertEqual(replay["operations"][0]["plan"]["fixture_routing"]["skipped_cut_spans"],0)
        self.assertEqual({row["path"] for row in replay["operations"][0]["plan"]["moves"] if row["kind"] == "cut"},set(range(6)))

        moved = deepcopy(part)
        moved["scene_objects"][0]["offset_mm"][1] = .5
        wider = deepcopy(part)
        wider["fixture_avoidance"]["clearance_mm"] = .03
        reference = deepcopy(part)
        reference["scene_objects"].append(clamp("reference",[-30]*3,[30]*3) | {"role":"reference"})
        for post in (parts.post,lambda value:rust("post",value)):
            self.assertEqual(post(reference)["nc"],code)
            for invalid in (moved,wider):
                with self.assertRaisesRegex(ValueError,"native scene fixtures changed"):
                    post(invalid)

    def test_narrow_slot_requires_a_change_of_axis_before_lifting(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"OPEN_JCAM_DATA_DIR":directory}):
            generate_axis_search_cases(directory)
            path = Path(directory) / "search-swivel.step"
            part, request = swivel_exit_fixture(path)
            asset_store.store_file(path)
            with self.assertRaisesRegex(ValueError,"requires enabled side exit search"):
                prepare_native(request | {"link_search":False, "link_axis_search":True})
            with self.assertRaisesRegex(ValueError,"found no safe direction"):
                prepare_native(request)
            request["link_axis_search"] = True
            prepared = prepare_native(request)
            near_tree(self,prepared,rust("prepare-native-face",request))
            narrow = deepcopy(request)
            narrow["machine_travel"]["limits"][4] = [-5,5]
            with self.assertRaisesRegex(ValueError,"found no safe direction"):
                prepare_native(narrow)

        source = prepared["source"]
        self.assertEqual(len(source["access_links"]),2)
        self.assertAlmostEqual(abs(source["initial_ac_deg"][1]),90)
        self.assertTrue(all(axes == [[0,0,1],[0,0,1]] for row in source["access_axes"] for axes in row))
        job = prepared["job"]
        moves = methods.plan(job)["moves"]
        self.assertTrue(all(move["axis"][-1] < 1 for move in moves if move["kind"] in ("entry","cut")))
        self.assertTrue(all(move["axis"] == [0,0,1] for move in moves if move["kind"] in ("rapid","approach","retract")))
        part["operations"] = [dict(id="Swivel",tool="T3",setup="top",job=job,
                                   faces=[source["face"]],source_sha256=source["sha256"])]
        code = parts.post(part)["nc"]
        self.assertEqual(code,rust("post",part)["nc"])
        trace = parts.replay_nc(part,code)["plan"]["trace"]
        near_tree(self,trace,rust("replay-nc",{"project":part,"nc":code})["plan"]["trace"])
        swivel = next(row for row in trace if row["kind"] == "retract" and 5 < abs(row["q"][3]) < 10)
        self.assertTrue(swivel["nc_line"])
        tip, axis = ac_nc.forward(swivel["q"],part["machine"]["pivot_mm"])
        self.assertTrue(math.isclose(math.hypot(*axis),1))
        center = [x+.6*d for x,d in zip(tip,axis)]
        low, high = ([x+offset for x in center] for offset in (-.1,.1))
        blocked = deepcopy(part)
        blocked["milling_stock"].update(occupied=[13,14],bounds_mm=[low,high])
        clamped = deepcopy(part)
        clamped["scene_objects"] = [clamp("slot",low,high)]
        invalid = deepcopy(part)
        axes = invalid["operations"][0]["job"]["parameters"]["native_source"]["access_axes"]
        axes[0][0].pop()
        for post in (parts.post,lambda value:rust("post",value)):
            with self.assertRaisesRegex(ValueError,"intersects remaining stock"):
                post(blocked)
            with self.assertRaisesRegex(ValueError,"enters fixture or machine clearance"):
                post(clamped)
            with self.assertRaisesRegex(ValueError,"side exit axes changed"):
                post(invalid)

    def test_baffles_need_multiple_verified_turns(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"OPEN_JCAM_DATA_DIR":directory}):
            generate_axis_search_cases(directory)
            path = Path(directory) / "search-baffled-exit.step"
            part, request = baffled_exit_fixture(path)
            asset_store.store_file(path)
            request.update(link_search=True,link_side_mm=30)
            with self.assertRaisesRegex(ValueError,"found no safe direction"):
                prepare_native(request)
            with self.assertRaisesRegex(ValueError,"invalid native side exit search settings"):
                prepare_native(request | {"link_max_turns":2.5})
            request["link_max_turns"] = 4
            prepared = prepare_native(request)
            near_tree(self,prepared,rust("prepare-native-face",request))

        source = prepared["source"]
        self.assertEqual(source["link_max_turns"],4)
        self.assertEqual(len(source["access_links"]),2)
        self.assertTrue(all(len(link) == 5 for row in source["access_links"] for link in row))
        job = prepared["job"]
        moves = methods.plan(job)["moves"]
        for path_index,(entry,retract) in enumerate(source["access_links"]):
            row = [move for move in moves if move["path"] == path_index]
            self.assertEqual([move["xyz"] for move in row[:5]],entry[::-1])
            self.assertEqual([move["kind"] for move in row[:5]],["rapid","approach","approach","approach","approach"])
            self.assertEqual([move["xyz"] for move in row[-5:]],retract)
            self.assertTrue(all(move["kind"] == "retract" for move in row[-5:]))

        op = dict(id="Baffles",tool="T3",setup="top",job=job,faces=[source["face"]],source_sha256=source["sha256"])
        part["operations"] = [op]
        code = parts.post(part)["nc"]
        self.assertEqual(code,rust("post",part)["nc"])
        replay = parts.replay_nc(part,code)["plan"]["trace"]
        near_tree(self,replay,rust("replay-nc",{"project":part,"nc":code})["plan"]["trace"])
        corner = source["access_links"][0][0][2]
        low = [x-.2 for x in corner]
        high = [x+.2 for x in corner]
        blocked = deepcopy(part)
        blocked["milling_stock"].update(occupied=[13,14],bounds_mm=[low,high])
        clamped = deepcopy(part)
        clamped["scene_objects"] = [clamp("corner",low,high)]
        invalid = deepcopy(part)
        invalid["operations"][0]["job"]["parameters"]["native_source"]["link_max_turns"] = 3
        for post in (parts.post,lambda value:rust("post",value)):
            with self.assertRaisesRegex(ValueError,"intersects remaining stock"):
                post(blocked)
            with self.assertRaisesRegex(ValueError,"enters fixture or machine clearance"):
                post(clamped)
            with self.assertRaisesRegex(ValueError,"exceeds the prepared turn allowance"):
                post(invalid)

    def test_roof_blocks_direct_axis_and_stock_gates_prepared_links(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"OPEN_JCAM_DATA_DIR":directory}):
            generate_axis_search_cases(directory)
            path = Path(directory) / "search-side-exit.step"
            part, request = side_exit_fixture(path)
            asset_store.store_file(path)
            with self.assertRaisesRegex(ValueError,"found no safe direction"):
                prepare_native(request)
            with self.assertRaisesRegex(ValueError,"found no safe direction"):
                prepare_native(request | {"link_search":True,"link_side_mm":2})
            request.update(link_search=True,link_side_mm=20)
            result = prepare_native(request)
            near_tree(self,result,rust("prepare-native-face",request))

        source = result["source"]
        self.assertTrue(all(len(entry) == len(retract) == 2 for entry,retract in source["access_links"]))
        job = result["job"]
        for post in (ac_nc.post, lambda value:rust("post",value)):
            with self.assertRaisesRegex(ValueError,"require part stock verification"):
                post(job)

        cutter = methods.plan(job)
        self.assertEqual(sum(move["kind"] == "approach" for move in cutter["moves"]),len(source["access_links"]))
        for row in cutter["moves"]:
            self.assertEqual(row["axis"],[0,0,1])
        part["operations"] = [dict(id="Finish",tool="T3",setup="top",job=job,
                                  faces=[source["face"]],source_sha256=source["sha256"])]
        plan = parts.plan(part)
        near_tree(self,plan,rust("plan",part))
        nc = parts.post(part)["nc"]
        self.assertEqual(nc,rust("post",part)["nc"])
        replay = parts.replay_nc(part,nc)["plan"]["trace"]
        near_tree(self,replay,rust("replay-nc",{"project":part,"nc":nc})["plan"]["trace"])
        self.assertTrue(any(row["kind"] == "approach" and row["source"] >= 0 and row["nc_line"] for row in replay))

        no_stock = deepcopy(part)
        no_stock.pop("milling_stock")
        blocked = deepcopy(part)
        clamped = deepcopy(part)
        approach = next(row for row in replay if row["kind"] == "approach" and row["source"] >= 0)
        tip, axis = ac_nc.forward(approach["q"],part["machine"]["pivot_mm"])
        center = [x+.6*d for x,d in zip(tip,axis)]
        blocked["milling_stock"].update(occupied=[13,14],bounds_mm=[[x-.3 for x in center],[x+.3 for x in center]])
        clamped["scene_objects"] = [clamp("channel",[x-.3 for x in center],[x+.3 for x in center])]
        for post in (parts.post,lambda value:rust("post",value)):
            with self.assertRaisesRegex(ValueError,"require verified remaining stock"):
                post(no_stock)
            with self.assertRaisesRegex(ValueError,"intersects remaining stock"):
                post(blocked)
            with self.assertRaisesRegex(ValueError,"enters fixture or machine clearance"):
                post(clamped)

        cut = next(row for row in replay if row["kind"] == "cut" and 1.2 < row["q"][0] < 1.8 and row["q"][1] == 6)
        tip, axis = ac_nc.forward(cut["q"],part["machine"]["pivot_mm"])
        center = [x+.6*d for x,d in zip(tip,axis)]
        part["milling_stock"].update(occupied=[13,14],bounds_mm=[[x-.15 for x in center],[x+.15 for x in center]])
        simulated = parts.replay_nc(part)["milling_replay"]
        self.assertEqual(simulated["remaining"]["occupied"],[])
        self.assertTrue(simulated["events"])
        part["operations"].append(deepcopy(part["operations"][0]) | {
            "id":"Cleanup", "voxel_rest":True, "voxel_rest_source":"in_process",
        })
        with_prefix = parts.plan(part)
        near_tree(self,with_prefix,rust("plan",part))
        self.assertEqual(with_prefix["operations"][1]["plan"]["voxel_rest"]["source"],"in_process")
