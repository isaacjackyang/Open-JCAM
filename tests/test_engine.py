"""Release qualification for the two engines, including independent analytic checks."""

import asyncio
import base64
from copy import deepcopy
from hashlib import sha256
import json
import math
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from axiscam import core, nc, parts, table, turn, volume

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
    def test_python_command_json_uses_utf8_without_locale_defaults(self):
        env = os.environ | {"LC_ALL": "C", "PYTHONCOERCECLOCALE": "0",
                            "PYTHONUTF8": "0", "PYTHONIOENCODING": "ascii"}
        argv = [sys.executable, "-m", "open_jcam"]
        catalog = subprocess.check_output([*argv, "methods"], cwd=ROOT, env=env)
        self.assertIn("銑", catalog.decode("utf-8"))
        project = fixture("indexed-side.part.json")
        project["operations"][0]["id"] = "銑輪廓"
        request = json.dumps(project, ensure_ascii=False).encode("utf-8")
        result = subprocess.check_output([*argv, "plan"], cwd=ROOT, env=env, input=request)
        self.assertEqual(json.loads(result)["operations"][0]["id"], "銑輪廓")

    def test_stdio_servers_with_real_client(self):
        async def exercise(command, args, directory):
            params = StdioServerParameters(
                command=command, args=args, cwd=str(ROOT),
                env={"OPEN_JCAM_DATA_DIR": directory},
            )
            async with (
                stdio_client(params) as (read, write),
                ClientSession(read, write) as session,
            ):
                await session.initialize()
                tools = await session.list_tools()
                self.assertEqual(len(tools.tools), 34)
                if Path("/usr/lib/freecad/lib").exists():
                    import base64
                    file=ROOT/"examples/sloped-plate.step"
                    topology=await session.call_tool("import_step",{"step_base64":base64.b64encode(file.read_bytes()).decode(),"source_name":file.name})
                    self.assertFalse(topology.isError,topology.content)
                    iges=ROOT/"examples/open-cylinder.igs"
                    r=await session.call_tool("import_iges",{"iges_base64":base64.b64encode(iges.read_bytes()).decode(),"deflection_mm":.01})
                    self.assertFalse(r.isError,r.content)
                    self.assertEqual(json.loads(r.content[0].text)["kind"],"iges_topology")
                    asset = await session.call_tool("store_asset", {"data_base64":base64.b64encode(iges.read_bytes()).decode()})
                    digest = json.loads(asset.content[0].text)["sha256"]
                    comparison = await session.call_tool("compare_cad_geometry", {"request":{
                        "previous":json.loads(r.content[0].text),
                        "current":{"kind":"iges_topology","sha256":digest,"exchange_asset_sha256":digest},
                        "faces":["Face1"],
                    }})
                    self.assertFalse(comparison.isError,comparison.content)
                    self.assertEqual(json.loads(comparison.content[0].text)["faces"]["Face1"],
                                     {"status":"matched","id":"Face1"})
                    c, s = math.cos(math.radians(12)), math.sin(math.radians(12))
                    prepared = await session.call_tool("prepare_native_face", {"request":{
                        "asset_sha256":digest, "source_name":iges.name, "face":"Face1", "step":1.5, "safe":1,
                        "model_axes":[[1, 0, 0], [0, c, -s], [0, s, c]], "model_origin_mm":[0, 0, 12],
                    }})
                    self.assertFalse(prepared.isError, prepared.content)
                    job = json.loads(prepared.content[0].text)["job"]
                    self.assertEqual(job["method"], "native_ball_uv")
                    post = await session.call_tool("postprocess", {"project":job})
                    self.assertFalse(post.isError, post.content)
                    r=await session.call_tool("exact_stock",{"project":fixture("arc.part.json"),"step":0})
                    self.assertFalse(r.isError,r.content)
                    self.assertAlmostEqual(json.loads(r.content[0].text)["removed_mm3"],0)
                    self.assertEqual(len(json.loads(topology.content[0].text)["faces"]),6)
                collision=await session.call_tool("postprocess",{"project":fixture("sleeve-collision.part.json")})
                self.assertTrue(collision.isError)
                data = fixture("slot.project.json")
                ac = fixture("freeform.orientation.json")
                indexed = fixture("indexed-side.part.json")
                g93 = nc.post(ac)["nc"]
                for name, params in [
                    ("replay_rotary_nc", {"project": indexed, "nc": parts.post(indexed)["nc"]}),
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

                async def tool(name, params):
                    response = await session.call_tool(name, params)
                    self.assertFalse(response.isError, response.content)
                    return json.loads(response.content[0].text)

                request = {"request_id": "slot-test", "command": "simulate", "project": data}
                job = await tool("start_job", request)
                self.assertEqual((await tool("start_job", request))["job_id"], job["job_id"])
                conflict = await session.call_tool("start_job", request | {"command": "plan"})
                self.assertTrue(conflict.isError)
                self.assertIn("JOB_REQUEST_CONFLICT", conflict.content[0].text)
                handle = {"job_id": job["job_id"]}
                async with asyncio.timeout(20):
                    while job["state"] == "running":
                        await asyncio.sleep(0.02)
                        job = await tool("get_job", handle)
                self.assertEqual(job["state"], "completed", job)
                self.assertAlmostEqual(job["result"]["removed_mm3"], 536.56, 5)
                self.assertEqual(await tool("cancel_job", handle), job)

                large = fixture("sloped-plate.part.json")
                large["operations"] = [
                    deepcopy(large["operations"][-1]) | {"id": f"drill-{i}"}
                    for i in range(64)
                ]
                await tool("start_job", {"request_id": "cancel-test", "command": "plan", "project": large})
                handle = {"job_id": "cancel-test"}
                cancelled = await tool("cancel_job", handle)
                self.assertEqual(cancelled["state"], "cancelled", cancelled)
                self.assertNotIn("result", cancelled)
                self.assertEqual(await tool("get_job", handle), cancelled)

                saved = await tool("project_revision", {
                    "project_id": "fixture-part", "expected_revision": 0, "project": indexed,
                })
                self.assertEqual(saved["revision"], 1)
                self.assertEqual(await tool("project_revision", {"project_id": "fixture-part"}), saved)
                self.assertEqual(await tool("project_revision", {
                    "project_id": "fixture-part", "revision_number": 1,
                }), saved)
                pinned = {"project_id": "fixture-part", "revision_number": 1}
                request = {"request_id": "pinned-post", "command": "post", "revision": pinned}
                job = await tool("start_job", request)
                self.assertEqual(job["source_revision"], pinned)
                updated = deepcopy(indexed)
                updated["operations"][0]["id"] = "changed-id"
                await tool("project_revision", {
                    "project_id": "fixture-part", "expected_revision": 1, "project": updated,
                })
                handle = {"job_id": job["job_id"]}
                async with asyncio.timeout(20):
                    while job["state"] == "running":
                        await asyncio.sleep(0.02)
                        job = await tool("get_job", handle)
                self.assertEqual(job["state"], "completed", job)
                self.assertEqual(job["source_revision"], pinned)
                self.assertEqual(job["progress"], {"stage": "postprocess", "done": 1, "total": 1})
                mapping = job["result"]["readback"]["source_map"]
                self.assertTrue(any(entry["op"] == indexed["operations"][0]["id"] for entry in mapping))
                self.assertFalse(any(entry["op"] == "changed-id" for entry in mapping))
                self.assertEqual(await tool("start_job", request), job)
                changed = await session.call_tool("start_job", request | {
                    "revision": pinned | {"revision_number": 2},
                })
                self.assertTrue(changed.isError)
                self.assertIn("JOB_REQUEST_CONFLICT", changed.content[0].text)
                for invalid in (
                    request | {"project": indexed},
                    request | {"revision": {"project_id": "fixture-part"}},
                    request | {"revision": pinned | {"revision_number": 999}},
                ):
                    response = await session.call_tool("start_job", invalid)
                    self.assertTrue(response.isError)

        for command, args in ((sys.executable, ["-m", "axiscam", "mcp"]), (str(NATIVE), ["mcp"])):
            with TemporaryDirectory() as directory:
                asyncio.run(exercise(command, args, directory))

    def test_asset_references_are_shared_by_the_two_mcp_servers(self):
        async def exercise(directory):
            env = {"OPEN_JCAM_DATA_DIR": directory}
            python = StdioServerParameters(command=sys.executable, args=["-m", "axiscam", "mcp"], cwd=str(ROOT), env=env)
            native = StdioServerParameters(command=str(NATIVE), args=["mcp"], cwd=str(ROOT), env=env)

            async def call(session, name, args):
                reply = await session.call_tool(name, args)
                self.assertFalse(reply.isError, reply.content)
                return json.loads(reply.content[0].text)

            async with (
                stdio_client(python) as (pr, pw), ClientSession(pr, pw) as py,
                stdio_client(native) as (rr, rw), ClientSession(rr, rw) as rs,
            ):
                await py.initialize()
                await rs.initialize()
                source = ROOT / "examples/sloped-plate.step"
                raw = source.read_bytes()
                cli = subprocess.run(
                    [sys.executable, "-m", "open_jcam", "asset-put", str(source)],
                    cwd=ROOT, env={**os.environ, **env}, check=True, capture_output=True,
                )
                cad = json.loads(cli.stdout)
                self.assertEqual(cad, {"sha256": sha256(raw).hexdigest(), "size_bytes": len(raw)})
                self.assertEqual(await call(rs, "store_asset", {"data_base64": base64.b64encode(raw).decode()}), cad)
                for engine in (py, rs):
                    chunk = await call(engine, "get_asset", {"sha256": cad["sha256"], "offset": 3, "max_bytes": 11})
                    self.assertEqual(base64.b64decode(chunk["data_base64"]), raw[3:14])
                    self.assertEqual(chunk["next_offset"], 14)
                    eof = await call(engine, "get_asset", {"sha256": cad["sha256"], "offset": len(raw)})
                    self.assertIsNone(eof["next_offset"])
                    self.assertEqual(eof["data_base64"], "")
                    for digest, offset in (("../bad", 0), (cad["sha256"], len(raw) + 1)):
                        reply = await engine.call_tool("get_asset", {"sha256": digest, "offset": offset})
                        self.assertTrue(reply.isError)

                part = fixture("arc.part.json")
                draft = await call(py, "postprocess", {"project": part, "store_nc": True})
                ref = draft["nc_asset"]
                self.assertNotIn("nc", draft)
                self.assertEqual(draft, await call(rs, "postprocess", {"project": part, "store_nc": True}))
                code = parts.post(part)["nc"]
                self.assertEqual(ref, {"sha256": sha256(code.encode()).hexdigest(), "size_bytes": len(code)})
                request = {"project": part, "nc_asset_sha256": ref["sha256"]}
                self.assertEqual(await call(rs, "verify_nc", request), draft["readback"])
                timeline = await call(py, "replay_rotary_nc", request)
                self.assertEqual(timeline["readback"], draft["readback"])
                self.assertEqual(timeline, await call(rs, "replay_rotary_nc", request))
                nc_cli = subprocess.run(
                    [str(NATIVE), "verify", str(ROOT / "examples/arc.part.json"), "--nc-asset", ref["sha256"]],
                    cwd=ROOT, env={**os.environ, **env}, check=True, capture_output=True,
                )
                self.assertEqual(json.loads(nc_cli.stdout), draft["readback"])

                if Path("/usr/lib/freecad/lib").exists():
                    step = {"asset_sha256": cad["sha256"], "source_name": source.name}
                    topology = await call(rs, "import_step", step)
                    self.assertEqual(topology, await call(py, "import_step", step))
                    self.assertNotIn("exchange_base64", topology)
                    self.assertEqual(topology["exchange_asset_sha256"], cad["sha256"])
                    project = fixture("sloped-plate.part.json") | {"cad": topology}
                    for engine in (py, rs):
                        exact = await call(engine, "exact_stock", {"project": project, "step": 0})
                        self.assertAlmostEqual(exact["removed_mm3"], 0)
                    iges = ROOT / "examples/open-cylinder.igs"
                    encoded = base64.b64encode(iges.read_bytes()).decode()
                    asset = await call(rs, "store_asset", {"data_base64": encoded})
                    args = {"asset_sha256": asset["sha256"], "source_name": iges.name}
                    parsed = await call(py, "import_iges", args)
                    self.assertEqual(parsed["kind"], "iges_topology")
                    self.assertEqual(parsed, await call(rs, "import_iges", args))

                (Path(directory) / "assets" / f"{ref['sha256']}.bin").write_bytes(b"changed")
                for engine in (py, rs):
                    damaged = await engine.call_tool("verify_nc", request)
                    self.assertTrue(damaged.isError)
                    self.assertIn("does not match its content", damaged.content[0].text)

        with TemporaryDirectory() as directory:
            asyncio.run(exercise(directory))

    def test_retained_jobs_reopen_in_the_other_mcp_service(self):
        async def exercise(directory):
            python = StdioServerParameters(
                command=sys.executable, args=["-m", "axiscam", "mcp"], cwd=str(ROOT),
                env={"OPEN_JCAM_DATA_DIR": directory},
            )
            native = StdioServerParameters(
                command=str(NATIVE), args=["mcp"], cwd=str(ROOT), env={"OPEN_JCAM_DATA_DIR": directory},
            )

            async def call(session, name, params):
                result = await session.call_tool(name, params)
                self.assertFalse(result.isError, result.content)
                return json.loads(result.content[0].text)

            async def wait_for_archive(report):
                path = Path(directory) / "jobs" / f"{report['job_id']}.json"
                async with asyncio.timeout(20):
                    while not path.is_file():
                        await asyncio.sleep(0.03)

            project = fixture("indexed-side.part.json")
            revision = {"project_id": "retained", "revision_number": 1}
            request = {"request_id": "post-1", "command": "post", "revision": revision, "retain": True}
            async with stdio_client(python) as (read, write), ClientSession(read, write) as session:
                await session.initialize()
                await call(session, "project_revision", {
                    "project_id": "retained", "expected_revision": 0, "project": project,
                })
                started = await call(session, "start_job", request)
                self.assertTrue(started["job_id"].startswith("saved-job-"))
                await wait_for_archive(started)
                self.assertEqual((await call(session, "start_job", request))["job_id"], started["job_id"])
                completed = await call(session, "get_job", {"job_id": started["job_id"]})
                self.assertEqual(completed["state"], "completed")
                self.assertEqual(completed["engine"], "python")
                self.assertEqual(completed["source_revision"], revision)
                self.assertIn("nc", completed["result"])
                invalid = await session.call_tool("start_job", {
                    "request_id": "inline", "command": "plan", "project": project, "retain": True,
                })
                self.assertTrue(invalid.isError)

            async with stdio_client(native) as (read, write), ClientSession(read, write) as session:
                await session.initialize()
                handle = {"job_id": completed["job_id"]}
                self.assertEqual(await call(session, "get_job", handle), completed)
                self.assertEqual(await call(session, "cancel_job", handle), completed)
                # Publish a failure in Rust and reopen it in Python.
                await call(session, "project_revision", {
                    "project_id": "retained", "expected_revision": 1,
                    "project": fixture("sleeve-collision.part.json"),
                })
                failing = await call(session, "start_job", request | {
                    "request_id": "post-2", "revision": revision | {"revision_number": 2},
                })
                await wait_for_archive(failing)
                failed = await call(session, "get_job", {"job_id": failing["job_id"]})
                self.assertEqual(failed["state"], "failed")
                self.assertEqual(failed["engine"], "rust")
                self.assertIn("collision", failed["error"])
                self.assertNotIn("result", failed)

                large = fixture("sloped-plate.part.json")
                large["operations"] = [
                    deepcopy(large["operations"][-1]) | {"id": f"drill-{i}"}
                    for i in range(64)
                ]
                await call(session, "project_revision", {
                    "project_id": "retained", "expected_revision": 2, "project": large,
                })
                pending = await call(session, "start_job", request | {
                    "request_id": "cancel-3", "command": "plan",
                    "revision": revision | {"revision_number": 3},
                })
                cancelled = await call(session, "cancel_job", {"job_id": pending["job_id"]})
                self.assertEqual(cancelled["state"], "cancelled")
                self.assertNotIn("result", cancelled)

            async with stdio_client(python) as (read, write), ClientSession(read, write) as session:
                await session.initialize()
                self.assertEqual(await call(session, "get_job", {"job_id": failed["job_id"]}), failed)
                self.assertEqual(await call(session, "get_job", {"job_id": completed["job_id"]}), completed)
                self.assertEqual(await call(session, "get_job", {"job_id": cancelled["job_id"]}), cancelled)

        with TemporaryDirectory() as directory:
            asyncio.run(exercise(directory))
            self.assertEqual(len(list((Path(directory) / "jobs").glob("saved-job-*.json"))), 3)

    def test_running_retained_jobs_survive_restart_and_recover_a_lost_worker(self):
        async def exercise(directory):
            env = {"OPEN_JCAM_DATA_DIR": directory}
            python = StdioServerParameters(command=sys.executable, args=["-m", "open_jcam", "mcp"], cwd=str(ROOT), env=env)
            native = StdioServerParameters(command=str(NATIVE), args=["mcp"], cwd=str(ROOT), env=env)

            async def call(session, name, args):
                result = await session.call_tool(name, args)
                self.assertFalse(result.isError, result.content)
                return json.loads(result.content[0].text)

            async def wait_for(path):
                async with asyncio.timeout(30):
                    while not path.is_file():
                        await asyncio.sleep(.02)

            project = fixture("sloped-plate.part.json")
            drill = project["operations"][-1]
            project["operations"] = [deepcopy(drill) | {"id": f"Hole-{i}"} for i in range(96)]
            source = {"project_id": "session-restart", "revision_number": 1}
            request = {"command": "plan", "retain": True, "revision": source}
            for index, (first, second, engine) in enumerate(((python, native, "python"), (native, python, "rust"))):
                job_request = request | {"request_id": f"restart-{index}"}
                async with stdio_client(first) as (read, write), ClientSession(read, write) as session:
                    await session.initialize()
                    if index == 0:
                        await call(session, "project_revision", {
                            "project_id": source["project_id"], "expected_revision": 0, "project": project,
                        })
                    started = await call(session, "start_job", job_request)
                    self.assertEqual(started["state"], "running")
                    self.assertEqual(started["engine"], engine)
                target = Path(directory) / "jobs" / f"{started['job_id']}.json"
                if sys.platform != "win32":
                    # Detached workers can finish without a running MCP service.
                    await wait_for(target)
                # The Windows MCP client closes a Job Object that can terminate
                # the worker too. The next service must recover the same request.
                finished_before_reconnect = target.is_file()
                async with stdio_client(second) as (read, write), ClientSession(read, write) as session:
                    await session.initialize()
                    retried = await call(session, "start_job", job_request)
                    self.assertEqual(retried["job_id"], started["job_id"])
                    async with asyncio.timeout(30):
                        while retried["state"] == "running":
                            await asyncio.sleep(.05)
                            retried = await call(session, "get_job", {"job_id": started["job_id"]})
                    self.assertEqual(retried["state"], "completed")
                    if finished_before_reconnect:
                        self.assertEqual(retried["engine"], engine)
                    self.assertEqual(retried["source_revision"], source)
                    self.assertEqual(len(retried["result"]["operations"]), 96)
                    conflict = await session.call_tool("start_job", job_request | {"command": "post"})
                    self.assertTrue(conflict.isError)
                    self.assertIn("JOB_REQUEST_CONFLICT", conflict.content[0].text)

            if sys.platform == "win32":
                return
            import signal
            async with stdio_client(python) as (read, write), ClientSession(read, write) as session:
                await session.initialize()
                started = await call(session, "start_job", request | {"request_id": "lost-worker"})
                handle = {"job_id": started["job_id"]}
                jobs = Path(directory) / "jobs"
                attempt = jobs / "pending" / started["job_id"] / "attempt.json"
                await wait_for(attempt)
                # The test owns this detached process group and its calculation process.
                worker_pid = int(json.loads(attempt.read_bytes())["log"].split("-")[1])
                os.killpg(worker_pid, signal.SIGKILL)
                self.assertFalse((jobs / f"{started['job_id']}.json").exists())
            async with stdio_client(native) as (read, write), ClientSession(read, write) as session:
                await session.initialize()
                async with asyncio.timeout(30):
                    while (recovered := await call(session, "get_job", handle))["state"] == "running":
                        await asyncio.sleep(.1)
                self.assertEqual(recovered["state"], "completed")
                self.assertEqual(recovered["engine"], "rust")
                self.assertEqual(recovered["source_revision"], source)
                self.assertEqual(len(recovered["result"]["operations"]), 96)

        with TemporaryDirectory() as directory:
            asyncio.run(exercise(directory))

    def test_mcp_job_assets_reassemble_in_the_other_engine(self):
        from axiscam import asset_store
        from unittest.mock import patch

        # A multibyte character can cross an asset boundary. Decode only after reassembly.
        with (TemporaryDirectory() as directory,
              patch.dict(os.environ, {"OPEN_JCAM_DATA_DIR": directory}),
              patch.object(asset_store, "MAX_BYTES", 31)):
            original = {"道次": "切削" * 30}
            manifest = asset_store.store_report(original)
            self.assertGreater(len(manifest["assets"]), 1)
            payload = b"".join(asset_store.read_asset(item["sha256"]) for item in manifest["assets"])
            self.assertEqual(len(payload), manifest["size_bytes"])
            self.assertEqual(json.loads(payload), original)

        async def exercise(directory):
            env = {"OPEN_JCAM_DATA_DIR": directory}
            python = StdioServerParameters(command=sys.executable, args=["-m", "open_jcam", "mcp"], cwd=str(ROOT), env=env)
            native = StdioServerParameters(command=str(NATIVE), args=["mcp"], cwd=str(ROOT), env=env)

            async def call(session, name, args):
                result = await session.call_tool(name, args)
                self.assertFalse(result.isError, result.content)
                return json.loads(result.content[0].text)

            project = fixture("indexed-side.part.json")
            project["operations"][0]["id"] = "銑輪廓"
            async with (stdio_client(python) as (rp, wp), stdio_client(native) as (rr, wr),
                        ClientSession(rp, wp) as py, ClientSession(rr, wr) as rs):
                for session in (py, rs):
                    await session.initialize()
                for engine, other in ((py, rs), (rs, py)):
                    request = {"request_id": "plan-assets", "command": "plan", "project": project}
                    started = await call(engine, "start_job", request)
                    handle = {"job_id": started["job_id"]}
                    async with asyncio.timeout(20):
                        while (summary := await call(engine, "get_job", handle | {"result_mode": "summary"}))["state"] == "running":
                            await asyncio.sleep(.02)
                    self.assertEqual(summary["state"], "completed")
                    self.assertNotIn("result", summary)
                    completed = await call(engine, "start_job", request | {"result_mode": "assets"})
                    self.assertNotIn("result", completed)
                    manifest = completed["result_assets"]
                    self.assertEqual(manifest["media_type"], "application/json")
                    data = bytearray()
                    for item in manifest["assets"]:
                        offset = 0
                        payload = bytearray()
                        while offset is not None:
                            chunk = await call(other, "get_asset", {"sha256": item["sha256"], "offset": offset, "max_bytes": 1024})
                            payload.extend(base64.b64decode(chunk["data_base64"]))
                            offset = chunk["next_offset"]
                        self.assertEqual(len(payload), item["size_bytes"])
                        self.assertEqual(sha256(payload).hexdigest(), item["sha256"])
                        data.extend(payload)
                    self.assertEqual(len(data), manifest["size_bytes"])
                    inline = await call(engine, "get_job", handle)
                    self.assertEqual(json.loads(data), inline["result"])
                    self.assertIn("銑輪廓", data.decode("utf-8"))

        with TemporaryDirectory() as directory:
            asyncio.run(exercise(directory))

    def test_project_revision_shared_by_native_and_python(self):
        with TemporaryDirectory() as directory:
            env = {**os.environ, "OPEN_JCAM_DATA_DIR": directory}
            python = [sys.executable, "-m", "open_jcam", "project-revision"]
            native = [str(NATIVE), "project-revision"]
            project_id = "workpiece-a"
            project = fixture("indexed-side.part.json")

            def invoke(caller, request):
                return subprocess.run(caller, input=json.dumps({"project_id": project_id} | request),
                                      env=env, text=True, capture_output=True)

            initial = invoke(python, {"expected_revision": 0, "project": project})
            self.assertEqual(initial.returncode, 0, initial.stderr)
            self.assertEqual(json.loads(invoke(native, {}).stdout), json.loads(initial.stdout))

            # Concurrent saves based on the same revision must have one winner.
            requests = [project | {"name": "Python snapshot"}, project | {"name": "Rust snapshot"}]
            children = [subprocess.Popen(caller, env=env, stdin=subprocess.PIPE,
                                         stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                        for caller in (python, native)]
            for child, snapshot in zip(children, requests):
                child.stdin.write(json.dumps({"project_id": project_id, "project": snapshot, "expected_revision": 1}))
                child.stdin.close()
                child.stdin = None
            results = [child.communicate(timeout=20) for child in children]
            self.assertEqual(sorted(child.returncode for child in children), [0, 2])
            self.assertTrue(any("REVISION_CONFLICT" in error for _, error in results))
            self.assertEqual(json.loads(invoke(python, {"revision_number": 1}).stdout)["project"], project)
            self.assertEqual(json.loads(invoke(native, {}).stdout)["revision"], 2)
