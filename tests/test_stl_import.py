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

    def test_small_files_keep_the_shared_document(self):
        cad = self.run_cli(str(RUST), "import-stl", "examples/crown.stl")
        self.assertNotIn("mesh", cad)
        self.assertEqual(cad, import_bytes((ROOT / "examples/crown.stl").read_bytes(), "crown.stl", "mm"))


if __name__ == "__main__":
    unittest.main()
