"""Every STEP tessellation read with the native engine goes to its mesh cache.

Within the inline limits the faces also keep their exact triangles; beyond them they carry a
preview. Every mesh method, equidistant, scallop and rest-corner finishing included, runs
natively on the cache.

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
        self.saved = {k: os.environ.get(k) for k in ("OPEN_JCAM_DATA_DIR", "OPEN_JCAM_NATIVE", "OPEN_JCAM_CAD_KERNEL")}
        # The stand-in Part module stands for FreeCAD, also when the engine links Open CASCADE.
        os.environ.update(OPEN_JCAM_DATA_DIR=str(folder / "data"), OPEN_JCAM_NATIVE=str(RUST),
                          OPEN_JCAM_CAD_KERNEL="freecad")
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

    def test_coarse_tessellation_is_cached_and_keeps_its_exact_faces(self):
        cad = self.read(0.05)
        inline = import_bytes(STEP, "dome.step", python=sys.executable, lib=str(self.lib))
        self.assertNotIn("mesh", inline)
        self.assertNotIn("mesh_facets", cad)
        self.assertEqual((cad["mesh"]["triangles"], cad["mesh"]["exact_faces"]), (42, True))
        self.assertEqual(len(cad["faces"][0]["triangles_mm"]), 2 * 4 * 4)
        self.assertEqual([f["triangles_mm"] for f in cad["faces"]], [f["triangles_mm"] for f in inline["faces"]])
        self.assertEqual(cad["edges"], inline["edges"])

    def test_python_tools_hand_cached_parts_to_the_native_engine(self):
        # A STEP part read with the native engine lives in its mesh cache, also when small. The
        # Python MCP tools and the Python CLI's NC readback hand it to the native engine.
        from axiscam import agent

        cad = self.read(0.05)
        self.assertIn("mesh", cad)
        job = dict(version=1, post="linuxcnc", feed_mm_min=1500, entry_feed_mm_min=300, spindle_rpm=12000)
        part = {
            "kind": "part", "version": 1, "name": "dome",
            "setups": [{"id": "top", "wcs": 54, "origin_mm": [0, 0, 0], "model_origin_mm": [0, 0, 34],
                        "model_axes": [[1, 0, 0], [0, 1, 0], [0, 0, 1]], "escape": "Z"}],
            "tools": [{"id": "T1", "slot": 1, "role": "flat", "diameter_mm": 6, "flute_mm": 12,
                       "stickout_mm": 20, "holder_diameter_mm": 20, "holder_length_mm": 30}],
            "operations": [{"id": "rough", "tool": "T1", "setup": "top", "faces": ["Face1"], "limit_to_faces": True,
                            "source_sha256": cad["sha256"], "source_deflection_mm": cad["deflection_mm"], "job": {
                **job, "method": "mesh_rough", "parameters": {
                    "mesh": [[[0, 0, -1], [1, 0, -1], [0, 1, -1]]], "mesh_origin": [0, 0, 0], "nx": 51, "ny": 51,
                    "cell": 1, "base": -6, "dia": 6, "step": 3, "down": 3, "side": 0.3, "floor": 0.3, "safe": 4}}}],
            "machine": {"model": "xyz", "park": [0, 0, 40, 0, 0], "pivot_mm": [0, 0, 0],
                        "limits": [[-200, 200]] * 3 + [[-720, 720]] * 2, "linear_rate": 2400,
                        "rotary_rate": 600, "bodies": [], "collision_pairs": [], "macros": [],
                        "layout": "c_frame_table_xy"},
            "cad": cad,
        }
        plan = agent.plan_toolpath(part)
        self.assertEqual(plan["operations"][0]["plan"]["native_mesh"]["drive"], 32)
        post = agent.postprocess(part)
        self.assertIn("T1 M6", post["nc"])
        verify = agent.verify_nc(part, nc=post["nc"])
        self.assertEqual((verify["verification"], verify["lines"]), ("part_machine_word_readback", post["nc"].count("\n")))
        self.assertIn("trace", agent.replay_rotary_nc(part, nc=post["nc"]))
        self.assertGreater(agent.estimate_machining_time(part)["programmed_motion_s"], 0)
        self.assertIn("operations", agent.recommend_cutting_data(part))
        folder = Path(self.tmp.name)
        source, program = folder / "dome.part.json", folder / "dome.ngc"
        source.write_text(json.dumps(part))
        program.write_text(post["nc"])
        self.assertEqual(self.cli(sys.executable, "-m", "axiscam", "verify", str(source), "--nc", str(program)), verify)
        replay = self.cli(sys.executable, "-m", "axiscam", "replay-nc", str(source), "--nc", str(program))
        self.assertEqual(replay, self.cli(str(RUST), "replay-nc", str(source), "--nc", str(program)))

    def test_facet_planners_match_on_the_cache_and_inline(self):
        # Equidistant, scallop and rest-corner finishing on the cached dome plan as on the same
        # faces inline, up to the cache's single precision.
        cad = self.read(0.02)
        self.assertTrue(cad["mesh"]["exact_faces"])
        origin = [0, 0, 34]
        inline = [[[q[0] - origin[0], q[1] - origin[1], q[2] - origin[2]] for q in t] for t in cad["faces"][0]["triangles_mm"]]
        handle = {"mesh_cache": cad["mesh"]["cache"], "faces": ["Face1"], "model_origin_mm": origin,
                  "model_axes": [[1, 0, 0], [0, 1, 0], [0, 0, 1]], "limit_to_faces": True}
        job = dict(version=1, post="linuxcnc", feed_mm_min=1500, entry_feed_mm_min=300, spindle_rpm=12000)
        cases = {
            "surface_equidistant": {"seed_edges": [[0, 0]], "surface_step": 2, "subdivisions": 1, "dia": 4, "allow": 0, "safe": 4},
            "mesh_scallop": {"seed_edges": [[0, 0]], "scallop": 0.05, "subdivisions": 1, "dia": 4, "allow": 0, "safe": 4},
            "mesh_rest_corner": {"dia": 4, "previous_dia": 10, "rest_mode": "pencil", "rest_min": 0.02,
                                 "surface_step": 1, "allow": 0, "safe": 4},
        }
        folder = Path(self.tmp.name)
        for method, params in cases.items():
            plans = []
            for mesh in (inline, handle):
                source = folder / f"{method}.json"
                source.write_text(json.dumps({**job, "method": method, "parameters": {**params, "surface_mesh": mesh}}))
                plans.append(self.cli(str(RUST), "plan", str(source)))
            a, b = (p["moves"] for p in plans)
            self.assertGreater(len(a), 2, method)
            if method == "mesh_rest_corner":
                # The same rest is detected; refining a pass between grid nodes may insert a few
                # more points in single precision.
                u, v = plans
                self.assertEqual((u["rest_nodes"], u["rest_passes"]), (v["rest_nodes"], v["rest_passes"]))
                self.assertAlmostEqual(u["max_rest_mm"], v["max_rest_mm"], delta=1e-5)
                self.assertEqual(len({m["path"] for m in a}), len({m["path"] for m in b}))
                self.assertLess(abs(len(a) - len(b)), 0.05 * len(a))
                continue
            self.assertEqual(len(a), len(b), method)
            for u, v in zip(a, b):
                self.assertEqual(u["kind"], v["kind"], method)
                for x, y in zip(u["xyz"], v["xyz"]):
                    self.assertAlmostEqual(x, y, delta=1e-3, msg=method)
            self.assertEqual(plans[1]["native_mesh"]["drive"], len(inline))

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
        # Equidistant and rest-corner finishing also run on the full cached dome, which no
        # project could carry inline; the Python CLI hands cached parts to the native engine.
        part["operations"][1]["job"] = {**job, "method": "surface_equidistant", "parameters": {
            "surface_mesh": placeholder, "seed_edges": [[0, 0]], "surface_step": 4, "subdivisions": 1,
            "dia": 4, "allow": 0, "safe": 4}}
        part["operations"].append({"id": "rest", "tool": "T2", "setup": "top", "faces": ["Face1"], "job": {
            **job, "method": "mesh_rest_corner", "parameters": {
                "surface_mesh": placeholder, "dia": 4, "previous_dia": 10, "rest_mode": "pencil", "rest_min": 0.02,
                "surface_step": 1, "allow": 0, "safe": 4}}, "source_sha256": cad["sha256"],
            "source_deflection_mm": cad["deflection_mm"]})
        source.write_text(json.dumps(part))
        plan = self.cli(sys.executable, "-m", "axiscam", "plan", str(source))
        _, equidistant, rest = plan["operations"]
        self.assertEqual(equidistant["plan"]["native_mesh"]["drive"], 80000)
        self.assertGreater(sum(m["kind"] == "cut" for m in equidistant["plan"]["moves"]), 100)
        self.assertEqual(rest["plan"]["method"], "mesh_rest_corner")

    def test_indexed_finishing_turns_the_cached_faces(self):
        # The indexed side finish picks the same A/C index and path from the cache as inline.
        from collections import namedtuple
        from axiscam.step_reader import write_face_mesh

        V = namedtuple("V", "x y z")
        part = json.loads((ROOT / "examples/indexed-side.part.json").read_text(encoding="utf-8"))
        folder = Path(self.tmp.name)
        facets, topology = folder / "facets.bin", folder / "cad.json"
        with facets.open("wb") as sink:
            sink.write(b"OJFACET1")
            for n, face in enumerate(part["cad"]["faces"], 1):
                tris = face["triangles_mm"]
                write_face_mesh(sink, n, [V(*q) for t in tris for q in t], [(3 * k, 3 * k + 1, 3 * k + 2) for k in range(len(tris))])
            sink.write((0).to_bytes(4, "little"))
        topology.write_text(json.dumps(part["cad"]))
        cached = native_engine.run(["attach-cad-mesh", topology, facets])
        self.assertTrue(cached["mesh"]["exact_faces"])
        plans = []
        for cad in (part["cad"], cached):
            source = folder / "indexed.part.json"
            source.write_text(json.dumps({**part, "cad": cad}))
            plans.append(self.cli(str(RUST), "plan", str(source))["operations"][0]["plan"])
        inline, native = plans
        self.assertEqual(native["indexed_ac"], inline["indexed_ac"])
        self.assertNotEqual(inline["indexed_ac"], [0, 0])
        self.assertEqual(native["indexed_workpiece"], inline["indexed_workpiece"])
        self.assertEqual(len(native["moves"]), len(inline["moves"]))
        for u, v in zip(inline["moves"], native["moves"]):
            for x, y in zip(u["xyz"], v["xyz"]):
                self.assertAlmostEqual(x, y, delta=1e-3)
        # Without the exact faces the turned workpiece is unknown, so no index is tried.
        cached["mesh"]["exact_faces"] = False
        source.write_text(json.dumps({**part, "cad": cached}))
        out = subprocess.run([str(RUST), "plan", str(source)], env=self.env, capture_output=True, text=True)
        self.assertIn("within 60000 facets", out.stderr)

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
