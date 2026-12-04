"""A STEP tessellation beyond the inline limits goes to the native mesh cache.

FreeCAD is not needed: a stand-in `Part` module serves the reader a 50 x 50 mm block whose top
is a dome rising from Z30 to Z34, tessellated on a grid that refines with the chord tolerance.
The real reader, both CLIs and the native engine run unchanged around it.
"""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from axiscam import native_engine  # noqa: E402
from axiscam.step_import import import_bytes  # noqa: E402

RUST = ROOT / "rust/target/release" / ("open-jcam.exe" if sys.platform == "win32" else "open-jcam")

FAKE_PART = r'''
import math


class Vector:
    def __init__(self, x, y, z):
        self.x, self.y, self.z = x, y, z


class BoundBox:
    def __init__(self, lo, hi):
        self.XMin, self.YMin, self.ZMin = lo
        self.XMax, self.YMax, self.ZMax = hi


class Geometry:
    def __init__(self, type_id):
        self.TypeId = type_id


class Circle(Geometry):
    def __init__(self, center, radius):
        super().__init__("Part::GeomCircle")
        self.Center, self.Axis, self.Radius = Vector(*center), Vector(0, 0, 1), radius


class Edge:
    Degenerated = False

    def __init__(self, curve, points, closed=False):
        self.Curve, self.points, self.closed = curve, points, closed
        self.Length = (2 * math.pi * curve.Radius if isinstance(curve, Circle)
                       else sum(math.dist(a, b) for a, b in zip(points, points[1:])))

    def discretize(self, Deflection):
        return [Vector(*p) for p in self.points]

    def isClosed(self):
        return self.closed


def dome(d):
    n = min(500, max(2, round(0.2 / d)))
    z = lambda x, y: 30 + 4 * math.sin(math.pi * x / 50) * math.sin(math.pi * y / 50)
    vs = [Vector(50 * i / n, 50 * j / n, z(50 * i / n, 50 * j / n)) for i in range(n + 1) for j in range(n + 1)]
    fs = []
    for i in range(n):
        for j in range(n):
            a, b, c, e = i * (n + 1) + j, (i + 1) * (n + 1) + j, (i + 1) * (n + 1) + j + 1, i * (n + 1) + j + 1
            fs += [(a, b, c), (a, c, e)]
    return vs, fs


def quad(*corners):
    return lambda d: ([Vector(*p) for p in corners], [(0, 1, 2), (0, 2, 3)])


class Face:
    def __init__(self, type_id, tessellation, edges):
        self.Surface, self.tessellation, self.Edges = Geometry(type_id), tessellation, edges

    def tessellate(self, deflection):
        return self.tessellation(deflection)


class Shape:
    def __init__(self):
        line = lambda a, b: Edge(Geometry("Part::GeomLine"), [a, b])
        rim = [line((0, 0, 30), (50, 0, 30)), line((50, 0, 30), (50, 50, 30)),
               line((50, 50, 30), (0, 50, 30)), line((0, 50, 30), (0, 0, 30))]
        hole = Edge(Circle((25, 25, 0), 3), [(25 + 3 * math.cos(k * math.pi / 8), 25 + 3 * math.sin(k * math.pi / 8), 0)
                                             for k in range(17)], closed=True)
        self.Edges = rim + [hole]
        plane = "Part::GeomPlane"
        self.Faces = [
            Face("Part::GeomBSplineSurface", dome, rim),
            Face(plane, quad((0, 0, 0), (50, 0, 0), (50, 0, 30), (0, 0, 30)), rim[:1]),
            Face(plane, quad((50, 0, 0), (50, 50, 0), (50, 50, 30), (50, 0, 30)), rim[1:2]),
            Face(plane, quad((50, 50, 0), (0, 50, 0), (0, 50, 30), (50, 50, 30)), rim[2:3]),
            Face(plane, quad((0, 50, 0), (0, 0, 0), (0, 0, 30), (0, 50, 30)), rim[3:]),
            Face(plane, quad((0, 0, 0), (0, 50, 0), (50, 50, 0), (50, 0, 0)), [hole]),
        ]
        self.BoundBox = BoundBox((0, 0, 0), (50, 50, 34))
        solid = Shape.__new__(Shape)
        solid.Faces, solid.BoundBox = self.Faces, self.BoundBox
        self.Solids = [solid]

    def isNull(self):
        return False

    def findSubShape(self, sub):
        group = self.Edges if isinstance(sub, Edge) else self.Faces
        return ("Edge" if group is self.Edges else "Face", group.index(sub) + 1)


def read(path):
    return Shape()
'''

STEP = b"ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n"


class CachedStepMesh(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        folder = Path(self.tmp.name)
        self.lib = folder / "occt"
        self.lib.mkdir()
        (self.lib / "FreeCAD.py").write_text("", encoding="utf-8")
        (self.lib / "Part.py").write_text(FAKE_PART, encoding="utf-8")
        self.step = folder / "dome.step"
        self.step.write_bytes(STEP)
        self.saved = {k: os.environ.get(k) for k in ("OPEN_JCAM_DATA_DIR", "OPEN_JCAM_NATIVE")}
        os.environ.update(OPEN_JCAM_DATA_DIR=str(folder / "data"), OPEN_JCAM_NATIVE=str(RUST))
        self.env = {**os.environ, "AXISCAM_FREECAD_PYTHON": sys.executable, "AXISCAM_FREECAD_LIB": str(self.lib)}
        self.env.pop("PYTHONPATH", None)

    def tearDown(self):
        for k, v in self.saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.tmp.cleanup()

    def cli(self, *cmd):
        out = subprocess.run(cmd, cwd=ROOT, env=self.env, capture_output=True, text=True)
        self.assertEqual(out.returncode, 0, out.stderr)
        return json.loads(out.stdout)

    def read(self, deflection):
        return native_engine.import_cad(STEP, "dome.step", python=sys.executable, lib=str(self.lib),
                                        deflection_mm=deflection)

    def test_coarse_tessellation_stays_inline(self):
        cad = self.read(0.05)
        self.assertNotIn("mesh", cad)
        self.assertNotIn("mesh_facets", cad)
        self.assertEqual(len(cad["faces"][0]["triangles_mm"]), 2 * 4 * 4)
        self.assertEqual(cad, import_bytes(STEP, "dome.step", python=sys.executable, lib=str(self.lib)))

    def test_fine_tessellation_is_cached_and_machined_natively(self):
        # At the finest chord, 0.001 mm, 200 x 200 grid cells: 80000 dome facets, beyond the
        # 60000 a project carries inline. A finer chord is refused.
        with self.assertRaisesRegex(ValueError, "between 0.001 and 1000 mm"):
            self.read(0.0005)
        with self.assertRaisesRegex(ValueError, "exceeds 60000 facets"):
            import_bytes(STEP, "dome.step", python=sys.executable, lib=str(self.lib), deflection_mm=0.001)
        cad = self.read(0.001)
        mesh = cad["mesh"]
        self.assertNotIn("mesh_facets", cad)
        self.assertEqual((mesh["triangles"], mesh["faces"], mesh["unit"]), (80010, 6, "mm"))
        self.assertEqual(mesh["bounds_mm"], [[0, 0, 0], [50, 50, 34]])
        self.assertTrue((Path(os.environ["OPEN_JCAM_DATA_DIR"]) / "meshes" / (mesh["cache"] + ".ojm")).is_file())
        dome, *planes = cad["faces"]
        self.assertEqual((dome["triangle_count"], dome["surface"]), (80000, "Part::GeomBSplineSurface"))
        self.assertLessEqual(len(dome["triangles_mm"]), 20000)
        self.assertAlmostEqual(dome["bounds_mm"][1][2], 34, places=4)
        # Planar faces keep their exact triangles; the B-rep edges and the hole circle stay.
        self.assertTrue(all(len(f["triangles_mm"]) == f["triangle_count"] == 2 for f in planes))
        hole = next(e for e in cad["edges"] if "circle" in e)
        self.assertEqual(hole["circle"]["radius_mm"], 3)
        self.assertEqual(planes[-1]["edges"], [hole["id"]])
        self.assertEqual(cad["deflection_mm"], 0.001)
        self.assertIn("exchange_base64", cad)
        # Both CLIs read the file the same way and land on the same cache entry.
        python = self.cli(sys.executable, "-m", "axiscam", "import-step", str(self.step), "--deflection-mm", "0.001")
        rust = self.cli(str(RUST), "import-step", str(self.step), "--deflection-mm", "0.001")
        self.assertEqual(python, rust)
        self.assertEqual(rust["mesh"], mesh)

        # Rough the dome with the walls as check faces, then finish it radially with a ball.
        tool = dict(flute_mm=12, stickout_mm=20, holder_diameter_mm=20, holder_length_mm=30)
        job = dict(version=1, post="linuxcnc", feed_mm_min=1500, entry_feed_mm_min=300, spindle_rpm=12000)
        placeholder = [[[0, 0, -1], [1, 0, -1], [0, 1, -1]]]
        part = {
            "kind": "part", "version": 1, "name": "dome",
            "setups": [{"id": "top", "wcs": 54, "origin_mm": [0, 0, 0], "model_origin_mm": [0, 0, 34],
                        "model_axes": [[1, 0, 0], [0, 1, 0], [0, 0, 1]], "escape": "Z"}],
            "tools": [{"id": "T1", "slot": 1, "role": "flat", "diameter_mm": 6, **tool},
                      {"id": "T2", "slot": 2, "role": "ball", "diameter_mm": 4, **tool}],
            "operations": [
                {"id": "rough", "tool": "T1", "setup": "top", "faces": ["Face1"], "limit_to_faces": True, "job": {
                    **job, "method": "mesh_rough", "parameters": {
                        "mesh": placeholder, "mesh_origin": [0, 0, 0], "nx": 101, "ny": 101, "cell": 0.5,
                        "base": -6, "dia": 6, "step": 2.4, "down": 2, "side": 0.3, "floor": 0.3, "safe": 4}}},
                {"id": "finish", "tool": "T2", "setup": "top", "faces": ["Face1"], "limit_to_faces": True, "job": {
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
        source = Path(self.tmp.name) / "dome.part.json"
        source.write_text(json.dumps(part))
        plan = self.cli(str(RUST), "plan", str(source))
        rough, finish = plan["operations"]
        self.assertEqual(rough["plan"]["native_mesh"]["drive"], 80000)
        cuts = [m["xyz"] for m in finish["plan"]["moves"] if m["kind"] == "cut"]
        self.assertGreater(len(cuts), 500)
        self.assertAlmostEqual(max(p[2] for p in cuts), 0.001, delta=5e-4)
        stock = self.cli(str(RUST), "simulate", str(source))["mesh_stock"]
        self.assertEqual((stock["gouge_cells"], stock["rapid_into_stock"]), (0, None))
        self.assertLess(stock["mean_remaining_mm"], 0.5)
        nc = self.cli(str(RUST), "post", str(source))
        self.assertIn("T2 M6", nc["nc"])
        # Methods that need the full face triangles in the project say so on a cached mesh.
        part["operations"][1]["job"]["method"] = "surface_equidistant"
        source.write_text(json.dumps(part))
        out = subprocess.run([str(RUST), "plan", str(source)], env=self.env, capture_output=True, text=True)
        self.assertNotEqual(out.returncode, 0)

    def test_corrupt_facet_file_is_rejected(self):
        cad = json.loads(json.dumps(self.read(0.05)))
        facets = Path(self.tmp.name) / "facets.bin"
        topology = Path(self.tmp.name) / "cad.json"
        topology.write_text(json.dumps(cad))
        for raw in (b"OJFACET1", b"NOTFACET\0\0\0\0", b"OJFACET1" + (7).to_bytes(4, "little") + bytes(8) + bytes(4)):
            facets.write_bytes(raw)
            with self.assertRaisesRegex(ValueError, "invalid CAD facet file"):
                native_engine.run(["attach-cad-mesh", topology, facets])


if __name__ == "__main__":
    unittest.main()
