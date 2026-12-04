"""Native rest finishing keeps original cuts and audits replacement motion."""

from copy import deepcopy
import math
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from axiscam import ac_nc, asset_store, milling_stock, parts
from axiscam.step_import import import_file, prepare_native
from native_spline_fixture import MODELS, generate_cavity_case
from native_spline_fixture import native_cad
import_file, prepare_native = native_cad(import_file, prepare_native)
from test_engine import ROOT, fixture, rust
from test_methods import near_tree


def cylinder_rest_project():
    p = fixture("indexed-side.part.json")
    setup = p["setups"][0]
    a = math.radians(12)
    c, s = math.cos(a), math.sin(a)
    setup.update(model_origin_mm=[0,0,12], model_axes=[[1,0,0],[0,c,-s],[0,s,c]])
    p["machine"].update(bodies=[], collision_pairs=[])
    p["tools"][2].update(diameter_mm=2, flute_mm=5)
    source = ROOT / "examples/open-cylinder.igs"
    p["cad"] = import_file(source)
    with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"OPEN_JCAM_DATA_DIR":directory}):
        digest = asset_store.store_file(source)["sha256"]
        job = prepare_native(dict(
            asset_sha256=digest, source_name=source.name, face="Face1", dia=2,
            step=1.5, chord=.05, allow=0, safe=1,
            model_origin_mm=setup["model_origin_mm"], model_axes=setup["model_axes"],
        ))["job"]
    p["operations"] = [dict(id="Finish", tool="T3", setup="top", faces=["Face1"],
                            source_sha256=digest, job=job)]
    first = next(row for row in parts.plan(p)["trace"] if row["kind"] == "cut")
    tip, axis = ac_nc.forward(first["q"], p["machine"]["pivot_mm"])
    center = [x + n - o for x,n,o in zip(tip,axis,setup["origin_mm"])]
    p["milling_stock"] = dict(
        kind="milling_voxel_stock", version=1, model_origin_mm=setup["model_origin_mm"],
        model_axes=setup["model_axes"], shape=[3,3,3], occupied=[13,14],
        bounds_mm=[[x-.75 for x in center],[x+.75 for x in center]], cad_sha256=digest,
    )
    return p


def cutting_rows(trace):
    return [row for row in trace if row["kind"] in ("entry", "cut")]


@unittest.skipUnless(MODELS, "requires FreeCAD or the committed CAD models")
class NativeRest(unittest.TestCase):
    def test_deep_trough_rejoins_within_a_single_pass(self):
        project = fixture("indexed-side.part.json")
        setup = project["setups"][0]
        tool = project["tools"][2]
        c, s = math.cos(math.radians(16)), math.sin(math.radians(16))
        setup["model_axes"] = [[1,0,0],[0,c,-s],[0,s,c]]
        tool.update(diameter_mm=2, flute_mm=3, stickout_mm=10, holder_diameter_mm=4, holder_length_mm=2)
        project["machine"].update(bodies=[], collision_pairs=[])
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"OPEN_JCAM_DATA_DIR":directory}):
            generate_cavity_case(directory)
            source = Path(directory) / "trough.step"
            project["cad"] = import_file(source)
            digest = asset_store.store_file(source)["sha256"]
            face = next(f["id"] for f in project["cad"]["faces"] if f["surface"] == "Part::GeomCylinder")
            request = dict(asset_sha256=digest, source_name=source.name, face=face, dia=2,
                           step=2, chord=.025, safe=1, rest_axial=True,
                           model_axes=setup["model_axes"], model_origin_mm=setup["model_origin_mm"],
                           tool_assembly={key:tool[key] for key in ("stickout_mm", "holder_diameter_mm", "holder_length_mm")})
            job = prepare_native(request)["job"]
            near_tree(self,job,rust("prepare-native-face",request)["job"])
        source = job["parameters"]["native_source"]
        self.assertTrue(all(all(row) for row in source["rest_axial"]["rows"]))
        op = dict(id="Finish", tool="T3", setup="top", faces=[face], source_sha256=digest, job=job)
        project["operations"] = [op]
        baseline = parts.plan(project)
        cuts = [r for r in baseline["trace"] if r["kind"] == "cut"]
        tip, axis = ac_nc.forward(cuts[len(cuts)//3]["q"],project["machine"]["pivot_mm"])
        center = [x+n for x,n in zip(tip,axis)]
        project["milling_stock"] = dict(
            kind="milling_voxel_stock", version=1, model_origin_mm=setup["model_origin_mm"],
            model_axes=setup["model_axes"], shape=[3,3,3], occupied=[13,14],
            bounds_mm=[[x-.3 for x in center],[x+.3 for x in center]], cad_sha256=digest,
        )
        previous = parts.replay_nc(project)
        op["voxel_rest"] = True
        report = parts.plan(project)
        near_tree(self,report,rust("plan",project))
        plan = report["operations"][0]["plan"]
        stats = plan["voxel_rest"]
        self.assertEqual(stats["retained_passes"],1)
        spans = stats["omitted_spans"]
        self.assertEqual(len(spans),2)
        self.assertEqual(len({span["path"] for span in spans}),1)
        self.assertLess(spans[0]["to_pose"],spans[1]["from_pose"])
        kept = [row for row in cutting_rows(baseline["trace"])
                if plan["moves"][row["source"]]["path"] not in stats["omitted_paths"]
                and not any(span["from_pose"] < row["source"] <= span["to_pose"] for span in spans)]
        self.assertEqual(cutting_rows(report["trace"]),kept)
        nc = parts.post(project)["nc"]
        self.assertEqual(nc,rust("post",project)["nc"])
        replay = parts.replay_nc(project,nc)
        near_tree(self,replay["plan"]["trace"],rust("replay-nc",{"project":project,"nc":nc})["plan"]["trace"])
        self.assertEqual(milling_stock.replay(project,previous["plan"]["operations"],previous["plan"]["trace"])["remaining"],
                         milling_stock.replay(project,replay["plan"]["operations"],replay["plan"]["trace"])["remaining"])

        # A mismatched saved axial pose cannot authorize removal of a cut.
        for span in spans:
            row = source["rest_axial"]["rows"][span["path"]]
            for certificate in row:
                certificate[2] += 1
        revised = parts.plan(project)
        self.assertEqual(revised["operations"][0]["plan"]["voxel_rest"]["omitted_spans"],[])
        self.assertGreater(len(cutting_rows(revised["trace"])),len(kept))

    def test_stock_pass_filter_preserves_cutting_poses_and_checks_rejoin(self):
        project = cylinder_rest_project()
        baseline = parts.plan(project)
        project["operations"][0]["voxel_rest"] = True
        report = parts.plan(project)
        near_tree(self,report,rust("plan",project))
        plan = report["operations"][0]["plan"]
        stats = plan["voxel_rest"]
        self.assertEqual(stats["candidate_passes"],7)
        self.assertGreater(stats["retained_passes"],0)
        self.assertLess(stats["retained_passes"],7)
        kept = [row for row in cutting_rows(baseline["trace"])
                if plan["moves"][row["source"]]["path"] not in stats["omitted_paths"]]
        self.assertEqual(cutting_rows(report["trace"]),kept)
        self.assertTrue(any(row.get("link_role") == "rest_clearance" for row in report["trace"]))
        nc = parts.post(project)["nc"]
        self.assertEqual(nc,rust("post",project)["nc"])
        replay = parts.replay_nc(project,nc)
        near_tree(self,replay["plan"]["trace"],rust("replay-nc",{"project":project,"nc":nc})["plan"]["trace"])

        project["milling_stock"]["occupied"] = []
        empty = parts.plan(project)
        near_tree(self,empty,rust("plan",project))
        self.assertEqual(empty["operations"][0]["plan"]["voxel_rest"]["retained_passes"],0)
        self.assertEqual(cutting_rows(empty["trace"]),[])
        # A large envelope can block machine-Z departure from the original
        # clearance poses. Retaining the original route remains possible.
        project["milling_stock"]["bounds_mm"] = [[-25,-25,-25],[25,25,25]]
        unclear = parts.plan(project)
        near_tree(self,unclear,rust("plan",project))
        self.assertEqual(cutting_rows(unclear["trace"]),cutting_rows(baseline["trace"]))

    def test_native_rest_uses_conservative_stock_after_preceding_nc(self):
        project = cylinder_rest_project()
        prefix = parts.replay_nc(project)
        stock = milling_stock.replay(project,prefix["plan"]["operations"],prefix["plan"]["trace"], conservative=True)
        self.assertEqual(stock["remaining"]["occupied"],[])
        coarse = deepcopy(project)
        coarse["milling_stock"].update(shape=[1,1,1], occupied=[0,1])
        centered = milling_stock.replay(coarse,prefix["plan"]["operations"],prefix["plan"]["trace"])
        conservative = milling_stock.replay(coarse,prefix["plan"]["operations"],prefix["plan"]["trace"], conservative=True)
        self.assertEqual(centered["remaining"]["occupied"],[])
        self.assertEqual(conservative["remaining"]["occupied"],[0,1])
        project["operations"].append(deepcopy(project["operations"][0]) | {
            "id":"Cleanup", "voxel_rest":True, "voxel_rest_source":"in_process",
        })
        plan = parts.plan(project)
        near_tree(self,plan,rust("plan",project))
        stats = plan["operations"][1]["plan"]["voxel_rest"]
        self.assertEqual(stats["source"],"in_process")
        self.assertEqual(stats["retained_passes"],0)
        self.assertTrue(all(row["op"] == "Finish" for row in cutting_rows(plan["trace"])))
        coarse["operations"] = project["operations"]
        coarse_plan = parts.plan(coarse)
        near_tree(self,coarse_plan,rust("plan",coarse))
        self.assertGreater(coarse_plan["operations"][1]["plan"]["voxel_rest"]["retained_passes"],0)
