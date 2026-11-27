"""Release qualification for the two engines, including independent analytic checks."""

import asyncio
from copy import deepcopy
import json
import math
from pathlib import Path
import subprocess
import sys
import unittest

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from axiscam import core, nc, table, turn, volume

ROOT = Path(__file__).resolve().parents[1]
NATIVE = (
    ROOT
    / "rust"
    / "target"
    / "release"
    / ("open-jcam.exe" if sys.platform == "win32" else "open-jcam")
)


def fixture(name):
    return json.loads((ROOT / "examples" / name).read_text())


def rust(command, project):
    p = subprocess.run(
        [str(NATIVE), command],
        input=json.dumps(project),
        text=True,
        capture_output=True,
    )
    if p.returncode:
        raise ValueError(p.stderr)
    return json.loads(p.stdout)


class Machining(unittest.TestCase):
    def setUp(self):
        self.job = fixture("slot.project.json")

    def test_straight_slot(self):
        expected = (40 * 6 + math.pi * 9) * 2
        py = core.simulate(self.job)
        native = rust("simulate", self.job)
        self.assertEqual(py["grid"], native["grid"])
        self.assertAlmostEqual(py["removed_mm3"], native["removed_mm3"], places=8)
        self.assertLess(abs(py["removed_mm3"] / expected - 1), 0.02)
        self.assertEqual(py["moves"][0]["xyz"], [10, 15, 5])
        self.assertEqual(py["moves"][-1]["xyz"], [50, 15, 5])
        self.assertEqual(py["grid"]["depth_mm"][0], 0)

    def test_overlap_and_allowance(self):
        j = self.job
        j["setup"]["options"].update(entry="plunge", floor_stock=0.5)
        j["paths"] *= 2
        j["paths"].append({"points": [[30, 6], [30, 24]], "depth_mm": 3})
        p = core.simulate(j)
        n = rust("simulate", j)
        self.assertEqual(n["grid"], p["grid"])
        self.assertAlmostEqual(n["removed_mm3"], p["removed_mm3"], 8)
        grid = p["grid"]["depth_mm"]
        nx = p["grid"]["nx"]
        self.assertEqual(grid[150 * nx + 300], 2.5)
        self.assertEqual(grid[150 * nx + 120], 1.5)
        self.assertEqual(p["moves"][2]["kind"], "entry")

    def test_reject_invalid_projects(self):
        for change in (
            {"tool_id": "absent"},
            {"stock_mm": [11, 10, 1]},
            {"paths": [{"points": [[10, 10], [10, 10]], "depth_mm": 2}]},
        ):
            for f in (core.simulate, lambda j: rust("simulate", j)):
                with self.assertRaises(ValueError):
                    f(self.job | change)
        for opt in (
            {"entry": "helix"},
            {"entry": "plunge", "ramp_angle": 3},
            {"voxel": 0.001},
            {"floor_stock": 2},
        ):
            j = deepcopy(self.job)
            j["setup"]["options"] = opt
            for f in (core.simulate, lambda j: rust("simulate", j)):
                with self.assertRaises(ValueError):
                    f(j)

    def test_dialect_roundtrip_and_tamper(self):
        for dialect in nc.POSTS:
            for unit in ("inch", "mm"):
                j = deepcopy(self.job)
                j["setup"]["post"] = dialect
                j["setup"]["options"].update(nc_units=unit, sequence="numbered")
                for generated in (nc.post(j), rust("post", j)):
                    program = generated["nc"]
                    self.assertEqual(nc.verify(j, program)["moves_checked"], 6)
                    self.assertEqual(
                        rust("verify", {"project": j, "nc": program})["moves_checked"],
                        6,
                    )
                    for bad in (
                        program.replace("M3 S6000", "M3 S5000"),
                        program.replace("G1 X", "G0 X", 1),
                        program.replace("M30", "M99"),
                        program.replace("G54", "G55"),
                        program.replace("M5", ""),
                    ):
                        with self.assertRaises(ValueError):
                            nc.verify(j, bad)
                        with self.assertRaises(ValueError):
                            rust("verify", {"project": j, "nc": bad})


class Kinematics(unittest.TestCase):
    def test_roundtrip(self):
        m = fixture("five-axis.motion.json")
        m["pivot_mm"] = [1.2, -2, 4.1]
        py = table.solve(m)["samples"]
        native = rust("solve", m)["samples"]
        self.assertEqual(len(py), len(native))
        for p, n in zip(py, native):
            self.assertLess(math.dist(p["xyzac"], n["xyzac"]), 1e-7)
            x, y, z, a, c = n["xyzac"]
            ar, cr = math.radians(a), math.radians(c)
            # Invert the two rotations on the commanded translation to recover TCP in work coordinates.
            x, y, z = [v - o for v, o in zip([x, y, z], m["pivot_mm"])]
            v = y * math.cos(ar) + z * math.sin(ar)
            w = -y * math.sin(ar) + z * math.cos(ar)
            recovered = [
                x * math.cos(cr) + v * math.sin(cr),
                -x * math.sin(cr) + v * math.cos(cr),
                w,
            ]
            self.assertLess(
                math.dist(
                    [q + o for q, o in zip(recovered, m["pivot_mm"])], n["tip_mm"]
                ),
                1e-7,
            )
            self.assertLess(math.dist(table.forward_vector(ar, cr), n["axis"]), 1e-7)

    def test_index_interlock_and_limits(self):
        m = fixture("five-axis.motion.json")
        m.update(machine="xyz_ac", operation="index5")
        for f in (table.solve, lambda j: rust("solve", j)):
            with self.assertRaises(ValueError):
                f(m)
        for p in m["poses"]:
            p["kind"] = "position"
        m["poses"].append(m["poses"][-1] | {"kind": "cut", "tip_mm": [36, 21, 0]})
        for f in (table.solve, lambda j: rust("solve", j)):
            self.assertEqual(
                f(m)["samples"][-1]["xyzac"][3:], f(m)["samples"][-2]["xyzac"][3:]
            )
        m["limits"]["X"] = [0, 1]
        for f in (table.solve, lambda j: rust("solve", j)):
            with self.assertRaises(ValueError):
                f(m)

    def test_internal_ball_sweep(self):
        m = fixture("five-axis.motion.json")
        m["stock"] = {
            "origin_mm": [0, 0, 0],
            "size_mm": [18, 12, 12],
            "pitch_mm": 0.2,
            "ball_diameter_mm": 4,
        }
        m["poses"] = [
            {"kind": "cut", "tip_mm": [x, 6, 3], "axis": [0, 0, 1]} for x in (3, 15)
        ]
        p = volume.simulate(m)
        r = rust("volume", m)
        self.assertEqual(p["removed"], r["removed"])
        analytic = math.pi * 4 * 12 + 4 * math.pi * 8 / 3
        self.assertLess(abs(p["removed_mm3"] / analytic - 1), 0.025)
        nx, ny, _ = p["dimensions"]
        ix, iy = 45, 30
        self.assertIn((25 * ny + iy) * nx + ix, p["removed"])
        self.assertNotIn((55 * ny + iy) * nx + ix, p["removed"])
        m["poses"][0]["kind"] = "position"
        self.assertIn(0, volume.simulate(m)["position_contact_poses"])

    def test_millturn_interlocks(self):
        sequence = fixture("xyzc.sequence.json")
        self.assertEqual(turn.audit(sequence), rust("audit", sequence))
        for skip in (3, 4, 8, 13, 16):
            bad = deepcopy(sequence)
            bad["events"].pop(skip)
            for f in (turn.audit, lambda j: rust("audit", j)):
                with self.assertRaises(ValueError):
                    f(bad)
        m = dict(
            code="M250",
            phase="idle",
            action="test",
            completion="signal",
            signal="done",
            mutex="fixture",
        )
        seq = sequence | {
            "m_codes": [m],
            "events": [
                {"action": "begin_aux", "ref": "test"},
                {"action": "finish_aux", "ref": "test", "ack": "done"},
            ],
        }
        self.assertEqual(turn.audit(seq), rust("audit", seq))
        seq["events"][1]["ack"] = "wrong"
        for f in (turn.audit, lambda j: rust("audit", j)):
            with self.assertRaises(ValueError):
                f(seq)


class AgentIntegration(unittest.TestCase):
    def test_stdio_servers_with_real_client(self):
        async def exercise(command, args):
            params = StdioServerParameters(command=command, args=args, cwd=str(ROOT))
            async with (
                stdio_client(params) as (read, write),
                ClientSession(read, write) as session,
            ):
                await session.initialize()
                tools = await session.list_tools()
                self.assertEqual(len(tools.tools), 25)
                if Path("/usr/lib/freecad/lib").exists():
                    import base64
                    file=ROOT/"examples/sloped-plate.step"
                    topology=await session.call_tool("import_step",{"step_base64":base64.b64encode(file.read_bytes()).decode(),"source_name":file.name})
                    self.assertFalse(topology.isError,topology.content)
                    iges=ROOT/"examples/open-cylinder.igs"
                    r=await session.call_tool("import_iges",{"iges_base64":base64.b64encode(iges.read_bytes()).decode(),"deflection_mm":.01})
                    self.assertFalse(r.isError,r.content)
                    self.assertEqual(json.loads(r.content[0].text)["kind"],"iges_topology")
                    r=await session.call_tool("exact_stock",{"project":fixture("arc.part.json"),"step":0})
                    self.assertFalse(r.isError,r.content)
                    self.assertAlmostEqual(json.loads(r.content[0].text)["removed_mm3"],0)
                    self.assertEqual(len(json.loads(topology.content[0].text)["faces"]),6)
                collision=await session.call_tool("postprocess",{"project":fixture("sleeve-collision.part.json")})
                self.assertTrue(collision.isError)
                data = fixture("slot.project.json")
                ac = fixture("freeform.orientation.json")
                g93 = nc.post(ac)["nc"]
                for name, params in [
                    ("postprocess", {"project": ac}),
                    ("verify_nc", {"project":ac,"nc":g93}),
                    ("simulate_nc_stock", {"project":ac,"nc":g93}),
                    ("list_capabilities", {}),
                    ("machining_methods", {}),
                    ("machining_materials", {}),
                    ("stock_history", {"project":fixture("arc.part.json") | {"inspection_stock":{"min_mm":[-10,-10,-4],"max_mm":[10,10,0],"pitch_mm":2}}}),
                    ("recommend_cutting_data", {"project": fixture("arc.part.json") | {"material_id":"7075-T6"}}),
                    ("part_schema", {}),
                    ("estimate_machining_time", {"project":fixture("arc.part.json")}),
                    ("calibrate_pivot", {"measurements":fixture("virtual-pivot.calibration.json")}),
                    ("postprocess", {"project":fixture("sleeve.part.json")}),
                    ("machining_methods", {"method":"index5_pocket"}),
                    ("machining_methods", {"method":"surface_equidistant"}),
                    ("plan_toolpath", {"project":fixture("equidistant.method.json")}),
                    ("plan_toolpath", {"project":fixture("turn_thread.method.json")}),
                    ("postprocess", {"project":fixture("poly_pocket.method.json")}),
                    ("simulate", {"project":fixture("zrough.method.json")}),
                    ("project_schema", {}),
                    ("surface_schema", {}),
                    ("surface_motion_schema", {}),
                    ("plan_surface_motion", {"project":fixture("freeform.orientation.json")}),
                    ("plan_toolpath", {"project":fixture("crown.surface.json")}),
                    ("simulate", {"project":fixture("crown.surface.json")}),
                    ("postprocess", {"project":fixture("crown.surface.json")}),
                    ("plan_toolpath", {"project": data}),
                    ("simulate", {"project": data}),
                    ("postprocess", {"project": data}),
                    ("verify_nc", {"project": data, "nc": nc.post(data)["nc"]}),
                    (
                        "simulate_ball_stock",
                        {"motion": fixture("five-axis.motion.json")},
                    ),
                    ("table_motion_schema", {}),
                    (
                        "solve_table_motion",
                        {"motion": fixture("five-axis.motion.json")},
                    ),
                    ("millturn_schema", {}),
                    ("audit_millturn", {"sequence": fixture("xyzc.sequence.json")}),
                ]:
                    res = await session.call_tool(name, params)
                    self.assertFalse(res.isError, (name, res))
                    if name=="simulate" and params["project"].get("strategy")=="ball_parallel":
                        measured=json.loads(res.content[0].text);self.assertEqual(measured["max_gouge_mm"],0);self.assertNotIn("target_z_mm",measured)
                    elif name=="simulate" and "method" in params["project"]:
                        measured=json.loads(res.content[0].text);self.assertGreater(measured["removed_mm3"],0);self.assertIn("stock_grid",measured)
                    elif name == "simulate":
                        self.assertAlmostEqual(
                            json.loads(res.content[0].text)["removed_mm3"], 536.56, 5
                        )
                bad = await session.call_tool("simulate", {"project": {}})
                self.assertTrue(bad.isError)

        asyncio.run(exercise(sys.executable, ["-m", "axiscam", "mcp"]))
        asyncio.run(exercise(str(NATIVE), ["mcp"]))
