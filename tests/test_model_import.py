import json
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


def binary_stl(tris):
    data = bytearray(
        b"solid binary mesh".ljust(80, b"\0") + struct.pack("<I", len(tris))
    )
    for tri in tris:
        data.extend(
            struct.pack("<12fH", 0, 0, 0, *(v for point in tri for v in point), 0)
        )
    return bytes(data)


class ImportSurface(unittest.TestCase):
    def test_binary_units_and_invalid_file_preserves_project(self):
        with tempfile.TemporaryDirectory() as d:
            source = Path(d) / "plate.stl"
            project = Path(d) / "plate.json"
            source.write_bytes(binary_stl([[[0, 0, 0], [1, 0, 0.5], [0, 1, 0.5]]]))
            cmd = [
                sys.executable,
                str(ROOT / "scripts/import_surface.py"),
                str(source),
                str(project),
                "--stl-unit",
                "inch",
            ]
            subprocess.run(cmd, capture_output=True, check=True)
            before = project.read_bytes()
            job = json.loads(before)
            self.assertEqual(job["triangles_mm"][0][1], [25.4, 0, 12.7])
            source.write_bytes(source.read_bytes()[:-2])
            self.assertNotEqual(subprocess.run(cmd, capture_output=True).returncode, 0)
            self.assertEqual(before, project.read_bytes())

    def test_ascii_fixture(self):
        with tempfile.TemporaryDirectory() as d:
            dst = Path(d) / "crown.json"
            subprocess.run(
                [
                    sys.executable,
                    str(ROOT / "scripts/import_surface.py"),
                    str(ROOT / "examples/crown.stl"),
                    str(dst),
                    "--stl-unit",
                    "mm",
                ],
                capture_output=True,
                check=True,
            )
            self.assertEqual(
                json.loads(dst.read_text())["triangles_mm"],
                json.loads((ROOT / "examples/crown.surface.json").read_text())[
                    "triangles_mm"
                ],
            )
