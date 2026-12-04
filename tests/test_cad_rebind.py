"""Known native geometry survives renumbering, and revised selections stay blocked."""

from copy import deepcopy
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from axiscam import asset_store, methods, parts
from axiscam.cad_rebind import compare
from axiscam.freecad_runtime import kernel_command, resolve_runtime
from axiscam.step_import import import_file
from test_engine import fixture, rust


def freecad_runtime():
    try:
        return resolve_runtime()
    except ValueError:
        return None


RUNTIME = freecad_runtime()


def build_revisions(directory):
    script = """
import sys
from pathlib import Path
sys.path.insert(0,sys.argv[1])
import FreeCAD as FC
import Part

root=Path(sys.argv[2])
base=Part.makeBox(12,8,4,FC.Vector(0,0,-4))
added=Part.makeBox(3,2,4,FC.Vector(20,0,-4))
bored=base.cut(Part.makeCylinder(.8,4,FC.Vector(6,4,-4)))
base.exportStep(str(root/'base.step'))
Part.Compound([added,base]).exportStep(str(root/'renumbered.step'))
Part.Compound([added,bored]).exportStep(str(root/'bored.step'))
Part.Compound([base,base.copy()]).exportStep(str(root/'duplicate.step'))
"""
    python, lib = RUNTIME
    subprocess.run(kernel_command(python, lib, script, lib, str(directory)), check=True, capture_output=True)


def top_face(cad):
    return next(f for f in cad["faces"] if all(p[2] == 0 for tri in f["triangles_mm"] for p in tri)
                and min(p[0] for tri in f["triangles_mm"] for p in tri) == 0)


def bound_part(cad):
    p = fixture("indexed-side.part.json")
    p["name"] = "CAD 換版驗收"
    p["machine"].update(bodies=[], collision_pairs=[])
    p["cad"] = cad
    f = top_face(cad)
    binding = dict(source_sha256=cad["sha256"], source_deflection_mm=cad["deflection_mm"])
    surface = methods.example("mesh_radial")
    surface["parameters"].update(dia=4,pattern_center=[6,4])
    p["operations"] = [
        dict(id="Finish",setup="top",tool="T3",job=surface,faces=[f["id"]],**binding,
             machining_region=dict(source="faces",side="inside",tool_reference="center",ids=[f["id"]],**binding)),
        dict(id="Profile",setup="top",tool="T1",job=methods.example("poly_profile"),boundary_edges=f["edges"],**binding),
    ]
    return p


# The FreeCAD worker and the native engine (FreeCAD's worker too, or its linked Open CASCADE when
# built with --features occt) must agree.
@unittest.skipUnless(RUNTIME, "requires FreeCAD")
class CADRebind(unittest.TestCase):
    def test_native_geometry_remaps_by_coverage_and_rejects_changed_or_duplicate_shapes(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict("os.environ", {"OPEN_JCAM_DATA_DIR":tmp}):
            root = Path(tmp)
            build_revisions(root)
            old = import_file(root/"base.step")
            new = import_file(root/"renumbered.step",deflection_mm=.1)
            old_top = top_face(old)
            request = {"previous":old,"current":new,"faces":[old_top["id"]],"edges":old_top["edges"]}
            result = compare(request)
            self.assertEqual(result,rust("compare-cad",request))
            mapped = result["faces"][old_top["id"]]
            self.assertEqual(mapped,{"status":"matched","id":top_face(new)["id"]})
            self.assertNotEqual(mapped["id"],old_top["id"])
            mapped_edges = {record["id"] for record in result["edges"].values()}
            self.assertEqual(mapped_edges,set(top_face(new)["edges"]))

            compact = {"previous":{k:v for k,v in old.items() if k!="exchange_base64"},
                       "current":{k:v for k,v in new.items() if k!="exchange_base64"},
                       "faces":request["faces"], "edges":request["edges"]}
            for key,name in (("previous","base.step"),("current","renumbered.step")):
                compact[key]["exchange_asset_sha256"] = asset_store.store_file(root/name)["sha256"]
            self.assertEqual(compare(compact),result)
            self.assertEqual(rust("compare-cad",compact),result)

            for filename,status in (("bored.step","changed"),("duplicate.step","ambiguous")):
                d = request | {"current":import_file(root/filename)}
                tested = compare(d)
                self.assertEqual(tested,rust("compare-cad",d))
                self.assertEqual(tested["faces"][old_top["id"]],{"status":status})

            placed = deepcopy(new)
            placed["exchange_placement"] = {"rotation":[[1,0,0],[0,1,0],[0,0,1]],"offset_mm":[0,0,1]}
            self.assertEqual(compare(request | {"current":placed})["faces"][old_top["id"]],{"status":"changed"})
            forged = deepcopy(compact)
            forged["current"]["sha256"] = old["sha256"]
            for calculate in (compare, lambda q:rust("compare-cad",q)):
                with self.assertRaisesRegex(ValueError,"disagrees"):
                    calculate(forged)

    def test_pending_geometry_and_region_block_planning_even_at_same_hash(self):
        with tempfile.TemporaryDirectory() as tmp:
            build_revisions(tmp)
            p = bound_part(import_file(Path(tmp)/"base.step"))
            self.assertTrue(parts.post(p)["nc"])
            for key,message in ((None,"CAD reference belongs to another revision"),
                                ("machining_region","select the machining region again")):
                changed = deepcopy(p)
                target = changed["operations"][0] if key is None else changed["operations"][0][key]
                target["geometry_rebind_required"] = True
                for calculate in (parts.plan,lambda q:rust("plan",q)):
                    with self.assertRaisesRegex(ValueError,message):
                        calculate(changed)


def linked_occt():
    from test_engine import NATIVE
    return NATIVE.is_file() and subprocess.run([str(NATIVE), "occt-version"], capture_output=True).returncode == 0


@unittest.skipUnless(linked_occt(), "requires the native engine with Open CASCADE linked in")
class LinkedRebind(unittest.TestCase):
    def revision(self, name):
        import base64, hashlib
        data = (Path(__file__).parents[1] / "examples" / name).read_bytes()
        return {"kind": "iges_topology" if name.endswith(".igs") else "step_topology",
                "sha256": hashlib.sha256(data).hexdigest(), "exchange_base64": base64.b64encode(data).decode()}

    def test_identical_revisions_match_in_place_and_moved_ones_change(self):
        for name, faces, edges in (("drill-plate.step", 10, 18), ("cylindrical-cap.step", 5, 9),
                                   ("open-cylinder.igs", 1, 4)):
            same = self.revision(name)
            ids = {"faces": [f"Face{i}" for i in range(1, faces + 2)], "edges": [f"Edge{i}" for i in range(1, edges + 2)]}
            result = rust("compare-cad", {"previous": same, "current": same, **ids})
            for key, count in (("faces", faces), ("edges", edges)):
                report = result[key]
                inside = [report[name] for name in ids[key][:count]]
                self.assertEqual({r.get("status") for r in inside}, {"matched"}, name)
                self.assertTrue(all(r["id"] == n for r, n in zip(inside, ids[key])), name)
                self.assertEqual(report[ids[key][-1]], {"status": "changed"})
            moved = same | {"exchange_placement": {"rotation": [[1, 0, 0], [0, 1, 0], [0, 0, 1]], "offset_mm": [0, 0, 1]}}
            result = rust("compare-cad", {"previous": same, "current": moved, **ids})
            self.assertEqual({r["status"] for k in ("faces", "edges") for r in result[k].values()}, {"changed"})
            result = rust("compare-cad", {"previous": moved, "current": moved, "faces": ["Face1"]})
            self.assertEqual(result["faces"]["Face1"], {"status": "matched", "id": "Face1"})

    def test_invalid_requests_are_refused(self):
        same = self.revision("drill-plate.step")
        flipped = same | {"exchange_placement": {"rotation": [[1, 0, 0], [0, 1, 0], [0, 0, -1]], "offset_mm": [0, 0, 0]}}
        for request, message in (({"previous": same, "current": same, "faces": ["Face0"]}, "invalid CAD entity IDs"),
                                 ({"previous": same, "current": flipped}, "preserve orientation"),
                                 ({"previous": same, "current": same | {"sha256": "0" * 64}}, "hash mismatch")):
            with self.assertRaisesRegex(Exception, message):
                rust("compare-cad", request)

    def test_python_tools_hand_both_to_the_linked_kernel(self):
        import base64, os
        from axiscam import agent, native_engine
        same = self.revision("cylindrical-cap.step")
        request = {"previous": same, "current": same, "faces": ["Face1"], "edges": ["Edge1"]}
        self.assertEqual(agent.compare_cad_geometry(request), rust("compare-cad", request))
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {"OPEN_JCAM_DATA_DIR": tmp}):
            data = base64.b64decode(same["exchange_base64"])
            face = {"asset_sha256": asset_store.store_asset(data)["sha256"], "source_name": "cylindrical-cap.step",
                    "face": "Face1", "dia": 2, "step": 1, "chord": .02, "safe": 2}
            prepared = agent.prepare_native_face(face)
            self.assertEqual(prepared, rust("prepare-native-face", face))
            self.assertEqual(prepared["source"]["surface_type"], "Part::GeomCylinder")
            self.assertGreater(len(prepared["job"]["parameters"]["native_contact_rows"]), 1)
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {"OPEN_JCAM_DATA_DIR": tmp}):
            # The workbench sends the exchange bytes inline; they are registered first.
            self.assertEqual(native_engine.prepare_native_face(face, inline=same["exchange_base64"]), prepared)
            with self.assertRaisesRegex(ValueError, "revision mismatch"):
                native_engine.prepare_native_face(face | {"asset_sha256": "0" * 64}, inline=same["exchange_base64"])
