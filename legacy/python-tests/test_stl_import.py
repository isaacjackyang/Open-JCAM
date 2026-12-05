"""STL surfaces become selectable faces and edges in each core independently."""

import base64
import hashlib
import json
import math
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest

from axiscam import methods

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from axiscam.stl_import import import_bytes, import_request

RUST = ROOT / "rust/target/release" / ("open-jcam.exe" if sys.platform == "win32" else "open-jcam")
BOX = [(0, 0, 0), (10, 0, 0), (10, 8, 0), (0, 8, 0), (0, 0, 5), (10, 0, 5), (10, 8, 5), (0, 8, 5)]
SIDES = [(0, 2, 1), (0, 3, 2), (4, 5, 6), (4, 6, 7), (0, 1, 5), (0, 5, 4), (1, 2, 6), (1, 6, 5), (2, 3, 7), (2, 7, 6), (3, 0, 4), (3, 4, 7)]


def ascii_stl(tris):
    body = "".join(
        "facet normal 0 0 0\nouter loop\n" + "".join(f"vertex {x} {y} {z}\n" for x, y, z in t) + "endloop\nendfacet\n"
        for t in tris
    )
    return f"solid test\n{body}endsolid test\n".encode()


def binary_stl(tris):
    data = bytearray(b"binary".ljust(80, b"\0") + struct.pack("<I", len(tris)))
    for t in tris:
        data.extend(struct.pack("<12fH", 0, 0, 0, *(v for p in t for v in p), 0))
    return bytes(data)


class StlTopology(unittest.TestCase):
    def test_box_splits_into_six_faces_and_twelve_creases(self):
        raw = ascii_stl([[BOX[a], BOX[b], BOX[c]] for a, b, c in SIDES])
        cad = import_bytes(raw, "box.stl", "mm")
        self.assertEqual(cad["kind"], "step_topology")
        self.assertEqual(cad["sha256"], hashlib.sha256(raw).hexdigest())
        self.assertEqual(len(cad["faces"]), 6)
        self.assertEqual(len(cad["edges"]), 12)
        self.assertTrue(all(len(f["edges"]) == 4 for f in cad["faces"]))

    def test_open_patch_has_one_boundary_loop_and_inch_scaling(self):
        tris = [[(0, 0, 0), (1, 0, 0), (1, 1, 0)], [(0, 0, 0), (1, 1, 0), (0, 1, 0)]]
        cad = import_bytes(binary_stl(tris), "patch.stl", "inch")
        self.assertEqual(len(cad["faces"]), 1)
        self.assertEqual(len(cad["edges"]), 1)
        loop = cad["edges"][0]["points_mm"]
        self.assertEqual(loop[0], loop[-1])
        self.assertEqual(max(p[0] for p in loop), 25.4)

    def test_request_and_errors(self):
        raw = ascii_stl([[BOX[a], BOX[b], BOX[c]] for a, b, c in SIDES])
        req = {"stl_base64": base64.b64encode(raw).decode(), "source": "box.stl", "unit": "mm"}
        self.assertEqual(import_request(req), import_bytes(raw, "box.stl", "mm"))
        for bad in (b"solid a\nendsolid a\n", b"solid a\nfacet normal 0 0 0\nouter loop\nvertex 0 0 x\n"):
            with self.assertRaises(ValueError):
                import_bytes(bad, "bad.stl", "mm")
        with self.assertRaises(ValueError):
            import_bytes(raw, "box.stl", "cm")

    def test_python_cli(self):
        out = subprocess.run(
            [sys.executable, "-m", "axiscam", "import-stl", str(ROOT / "examples/crown.stl")],
            cwd=ROOT, capture_output=True, text=True, check=True,
        )
        self.assertEqual(json.loads(out.stdout)["source"], "crown.stl")

    @unittest.skipUnless(RUST.exists(), "build rust/target/release/open-jcam for the parity check")
    def test_rust_cli_matches(self):
        for unit in ("mm", "inch"):
            rust = subprocess.run([str(RUST), "import-stl", str(ROOT / "examples/crown.stl"), "--stl-unit", unit],
                                  capture_output=True, text=True, check=True)
            raw = (ROOT / "examples/crown.stl").read_bytes()
            self.assertEqual(json.loads(rust.stdout), import_bytes(raw, "crown.stl", unit))


@unittest.skipUnless(RUST.exists(), "build rust/target/release/open-jcam for the native mesh engine")
class NativeMesh(unittest.TestCase):
    """The default test part: TEST.stl holds 250366 facets, beyond the small importer's budget."""

    def setUp(self):
        self.data = tempfile.TemporaryDirectory()
        self.env = {**__import__("os").environ, "OPEN_JCAM_DATA_DIR": self.data.name, "OPEN_JCAM_NATIVE": str(RUST)}

    def tearDown(self):
        self.data.cleanup()

    def run_cli(self, *cmd):
        out = subprocess.run(cmd, cwd=ROOT, env=self.env, capture_output=True, text=True, check=True)
        return json.loads(out.stdout)

    def test_test_part_segments_like_its_step_model(self):
        raw = (ROOT / "examples/TEST.stl").read_bytes()
        with self.assertRaisesRegex(ValueError, "exceeds 20000 facets"):
            import_bytes(raw, "TEST.stl", "mm")
        cad = self.run_cli(str(RUST), "import-stl", "examples/TEST.stl")
        self.assertEqual(cad["sha256"], hashlib.sha256(raw).hexdigest())
        mesh = cad["mesh"]
        self.assertEqual((mesh["triangles"], mesh["faces"], mesh["unit"]), (250366, 8, "mm"))
        self.assertEqual(mesh["bounds_mm"], [[-25, -25, 0], [25, 25, 36]])
        self.assertEqual(mesh["cache"], cad["sha256"] + "-mm")
        self.assertTrue((Path(self.data.name) / "meshes" / (mesh["cache"] + ".ojm")).is_file())
        faces = cad["faces"]
        self.assertEqual(sum(f["triangle_count"] for f in faces), 250366)
        self.assertTrue(all(len(f["triangles_mm"]) <= min(f["triangle_count"], 20000) for f in faces))
        # Top, four walls, bottom, the spherical cap (Z30 to Z36) and the dome recess (Z0 to Z8).
        tops = sorted((round(f["bounds_mm"][0][2], 3), round(f["bounds_mm"][1][2], 3)) for f in faces)
        self.assertEqual(tops, [(0, 0), (0, 8.003), (0, 30), (0, 30), (0, 30), (0, 30), (30, 30), (30, 36)])
        cap = next(f for f in faces if f["bounds_mm"][1][2] == 36)
        self.assertAlmostEqual(cap["area_mm2"], 2 * math.pi * 21.75 * 6, delta=0.5)
        # The Python CLI hands the same file to the native engine.
        self.assertEqual(self.run_cli(sys.executable, "-m", "axiscam", "import-stl", "examples/TEST.stl"), cad)
        # An inch import is a separate cache entry scaled by 25.4.
        inch = self.run_cli(str(RUST), "import-stl", "examples/TEST.stl", "--stl-unit", "inch")
        # The cache stores single precision, as binary STL does: well under a micron here.
        for got, want in zip(inch["mesh"]["bounds_mm"][1], [635, 635, 914.4]):
            self.assertAlmostEqual(got, want, delta=1e-4)
        self.assertEqual(inch["mesh"]["cache"], cad["sha256"] + "-inch")

    def test_test_part_posts_native_mesh_operations(self):
        """Rough and radially finish the full-resolution TEST.stl through the whole part chain:
        native planning on the cached mesh, trace, assembly sweep against every facet, post."""
        cad = self.run_cli(str(RUST), "import-stl", "examples/TEST.stl")
        cap = next(f["id"] for f in cad["faces"] if f["bounds_mm"][1][2] == 36)
        top = next(f["id"] for f in cad["faces"] if f["bounds_mm"][0][2] == 30 == f["bounds_mm"][1][2])
        tool = dict(flute_mm=8, stickout_mm=18, holder_diameter_mm=16, holder_length_mm=25)
        job = dict(version=1, post="linuxcnc", feed_mm_min=1200, entry_feed_mm_min=300, spindle_rpm=12000)
        placeholder = [[[0, 0, -1], [1, 0, -1], [0, 1, -1]]]
        part = {
            "kind": "part", "version": 1, "name": "TEST",
            "setups": [{"id": "top", "wcs": 54, "origin_mm": [0, 0, 0], "model_origin_mm": [-25, -25, 36],
                        "model_axes": [[1, 0, 0], [0, 1, 0], [0, 0, 1]], "escape": "Z"}],
            "tools": [{"id": "T1", "slot": 1, "role": "flat", "diameter_mm": 4, **tool},
                      {"id": "T3", "slot": 3, "role": "ball", "diameter_mm": 4, **tool}],
            "operations": [
                {"id": "rough", "tool": "T1", "setup": "top", "faces": [top, cap], "job": {
                    **job, "method": "mesh_rough", "parameters": {
                        "mesh": placeholder, "mesh_origin": [0, 0, 0], "nx": 100, "ny": 100, "base": -36,
                        "cell": 0.5, "dia": 4, "step": 1.6, "down": 2, "side": 0.3, "floor": 0.3, "safe": 4}}},
                {"id": "finish", "tool": "T3", "setup": "top", "faces": [cap], "job": {
                    **job, "method": "mesh_radial", "parameters": {
                        "surface_mesh": placeholder, "dia": 4, "allow": 0, "safe": 4, "surface_step": 2,
                        "pattern_center": [25, 25]}}},
            ],
            "machine": {"model": "xyz", "park": [0, 0, 40, 0, 0], "pivot_mm": [0, 0, 0],
                        "limits": [[-200, 200]] * 3 + [[-720, 720]] * 2, "linear_rate": 2400,
                        "rotary_rate": 600, "bodies": [], "collision_pairs": [], "macros": [],
                        "layout": "c_frame_table_xy"},
            "cad": cad,
        }
        for op in part["operations"]:
            op.update(source_sha256=cad["sha256"], source_deflection_mm=cad["deflection_mm"])
        source = Path(self.data.name) / "test.part.json"
        source.write_text(json.dumps(part))
        plan = self.run_cli(str(RUST), "plan", str(source))
        rough, finish = plan["operations"]
        self.assertEqual(rough["plan"]["native_mesh"]["drive"], sum(
            f["triangle_count"] for f in cad["faces"] if f["id"] in (top, cap)))
        self.assertGreater(len(finish["plan"]["moves"]), 1000)
        # The radial finish follows the cap up to its Z36 crown (Z0 in the setup), keeping the
        # recipe library's 0.001 mm contact clearance.
        cuts = [m["xyz"] for m in finish["plan"]["moves"] if m["kind"] == "cut"]
        self.assertAlmostEqual(max(p[2] for p in cuts), 0.001, delta=5e-4)
        # A scene placement moves the cached mesh with the preview: shifting the model 10 mm in X
        # and the setup origin with it leaves the toolpath unchanged.
        part["cad"]["exchange_placement"] = {"offset_mm": [10, 0, 0], "rotation": [[1, 0, 0], [0, 1, 0], [0, 0, 1]]}
        part["setups"][0]["model_origin_mm"] = [-15, -25, 36]
        placed = Path(self.data.name) / "placed.part.json"
        placed.write_text(json.dumps(part))
        moved = self.run_cli(str(RUST), "plan", str(placed))
        self.assertEqual([op["plan"]["moves"] for op in moved["operations"]],
                         [op["plan"]["moves"] for op in plan["operations"]])
        nc = self.run_cli(str(RUST), "post", str(source))
        self.assertEqual((nc["post"], nc["verification"]), ("linuxcnc", "virtual_part_program"))
        self.assertIn("T3 M6", nc["nc"])
        self.assertGreater(nc["readback"]["lines"], len(cuts) // 2)
        # The Z-map stock of both operations against the full mesh: no gouge, no rapid in stock,
        # the roughing allowance left on the top, and the square block corners out of reach.
        stock = self.run_cli(str(RUST), "simulate", str(source))["mesh_stock"]
        self.assertEqual((stock["gouge_cells"], stock["rapid_into_stock"], stock["skipped"]), (0, None, []))
        self.assertTrue(all(o["removed_mm3"] > 0 for o in stock["operations"]))
        self.assertAlmostEqual(stock["max_remaining_mm"], 6, places=6)
        self.assertLess(stock["mean_remaining_mm"], 0.5)
        # NC replay simulates the read-back program the same way.
        replay = self.run_cli(str(RUST), "replay-nc", str(source))["simulation"]["mesh_stock"]
        self.assertEqual(replay["gouge_cells"], 0)
        self.assertAlmostEqual(replay["mean_remaining_mm"], stock["mean_remaining_mm"], delta=0.01)
        # A slot 7 mm deep cuts 1 mm into the 6 mm high top plane: the simulation finds it.
        slot = methods.example("slot")
        slot["parameters"].update(depth=7, length=10, channel=4)
        part["operations"] = [{"id": "slot", "tool": "T1", "setup": "top", "job": slot}]
        part["setups"][0]["model_origin_mm"] = [-25, -25, 36]
        part["cad"].pop("exchange_placement")
        source.write_text(json.dumps(part))
        stock = self.run_cli(str(RUST), "simulate", str(source))["mesh_stock"]
        self.assertGreater(stock["gouge_cells"], 0)
        self.assertAlmostEqual(stock["gouge_max_mm"], 1, places=6)

    def test_small_files_keep_the_shared_document(self):
        cad = self.run_cli(str(RUST), "import-stl", "examples/crown.stl")
        self.assertNotIn("mesh", cad)
        self.assertEqual(cad, import_bytes((ROOT / "examples/crown.stl").read_bytes(), "crown.stl", "mm"))


if __name__ == "__main__":
    unittest.main()
