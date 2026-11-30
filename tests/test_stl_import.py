"""STL surfaces become selectable faces and edges in each core independently."""

import base64
import hashlib
import json
from pathlib import Path
import struct
import subprocess
import sys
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


if __name__ == "__main__":
    unittest.main()
