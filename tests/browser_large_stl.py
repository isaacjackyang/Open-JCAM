"""A large STL in the desktop workbench: native import, then native planning and posting of
a part on the cached mesh from the shipped page; the offline page explains its limit. A STEP
read at a chord fine enough to exceed the inline facet limit lands in the same cache."""

import json
import os
import struct
import subprocess
import sys
import tempfile
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tests"))
from test_step_mesh import FAKE_PART, STEP  # noqa: E402

data = tempfile.TemporaryDirectory()
env = {**os.environ, "OPEN_JCAM_DATA_DIR": data.name, "OPEN_JCAM_CAD_KERNEL": "freecad"}
# The stand-in Open CASCADE module of test_step_mesh serves the workbench's STEP reader.
occt = Path(data.name) / "occt"
occt.mkdir()
(occt / "FreeCAD.py").write_text("", encoding="utf-8")
(occt / "Part.py").write_text(FAKE_PART, encoding="utf-8")
server = subprocess.Popen(
    [sys.executable, str(ROOT / "scripts/open_workbench.py"), "--no-browser",
     "--python", sys.executable, "--freecad-lib", str(occt)],
    stdout=subprocess.PIPE,
    text=True,
    env=env,
)


def test_part(cad):
    cap = next(f["id"] for f in cad["faces"] if f["bounds_mm"][1][2] == 36)
    tool = dict(flute_mm=8, stickout_mm=18, holder_diameter_mm=16, holder_length_mm=25)
    job = dict(version=1, post="linuxcnc", feed_mm_min=1200, entry_feed_mm_min=300, spindle_rpm=12000)
    return {
        "kind": "part", "version": 1, "name": "TEST",
        "setups": [{"id": "top", "wcs": 54, "origin_mm": [0, 0, 0], "model_origin_mm": [-25, -25, 36],
                    "model_axes": [[1, 0, 0], [0, 1, 0], [0, 0, 1]], "escape": "Z"}],
        "tools": [{"id": "T3", "slot": 3, "role": "ball", "diameter_mm": 4, **tool}],
        "operations": [{
            "id": "finish", "tool": "T3", "setup": "top", "faces": [cap],
            "source_sha256": cad["sha256"], "source_deflection_mm": cad["deflection_mm"],
            "job": {**job, "method": "mesh_radial", "parameters": {
                "surface_mesh": [[[0, 0, -1], [1, 0, -1], [0, 1, -1]]], "dia": 4, "allow": 0, "safe": 4,
                "surface_step": 2, "pattern_center": [25, 25]}},
        }],
        "machine": {"model": "xyz", "park": [0, 0, 40, 0, 0], "pivot_mm": [0, 0, 0],
                    "limits": [[-200, 200]] * 3 + [[-720, 720]] * 2, "linear_rate": 2400, "rotary_rate": 600,
                    "bodies": [], "collision_pairs": [], "macros": [], "layout": "c_frame_table_xy"},
        "cad": cad,
    }


try:
    url = server.stdout.readline().strip()
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM"), args=["--no-sandbox"])
        page = browser.new_page(viewport={"width": 1400, "height": 1000})
        page.set_default_timeout(120000)
        expect.set_options(timeout=120000)
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(url)
        # TEST.stl holds 250366 facets: the local workbench hands it to the native mesh engine.
        page.get_by_label("STEP 模型檔").set_input_files(str(ROOT / "examples/TEST.stl"))
        expect(page.get_by_role("heading", name="TEST.stl")).to_be_visible()
        cad = page.evaluate("cadModel")
        assert cad["mesh"]["triangles"] == 250366 and len(cad["faces"]) == 8, cad["mesh"]
        assert (Path(data.name) / "meshes" / (cad["mesh"]["cache"] + ".ojm")).is_file()
        # Above 20 MB the upload streams to disk: two TEST parts side by side, 25 MB.
        raw = (ROOT / "examples/TEST.stl").read_bytes()
        count = struct.unpack_from("<I", raw, 80)[0]
        records = bytearray(raw[84:])
        for i in range(count):
            at = 50 * i + 12
            for k in range(3):
                x = struct.unpack_from("<f", records, at + 12 * k)[0]
                struct.pack_into("<f", records, at + 12 * k, x + 100)
        double = Path(data.name) / "TEST-pair.stl"
        double.write_bytes(raw[:80] + struct.pack("<I", 2 * count) + raw[84:] + records)
        assert double.stat().st_size > 20e6
        page.get_by_label("STEP 模型檔").set_input_files(str(double))
        expect(page.get_by_role("heading", name="TEST-pair.stl")).to_be_visible()
        pair = page.evaluate("cadModel")
        assert pair["mesh"]["triangles"] == 2 * count and len(pair["faces"]) == 16, pair["mesh"]
        assert pair["mesh"]["bounds_mm"] == [[-25, -25, 0], [125, 25, 36]], pair["mesh"]["bounds_mm"]
        # The in-page WebAssembly core cannot read the cache; the page routes the part to /native.
        result = page.evaluate(
            """async part=>{const stages=new Set();
              const plan=await nativeCall('plan',part,p=>stages.add(p.stage));
              const nc=await nativeCall('post',part);
              return {stages:[...stages],moves:plan.operations[0].plan.moves.length,
                      native:plan.operations[0].plan.native_mesh,nc:nc.nc.slice(0,400),lines:nc.readback.lines};}""",
            test_part(cad),
        )
        assert "operation" in result["stages"] and "trace" in result["stages"], result["stages"]
        assert result["native"]["triangles"] > 100000 and result["moves"] > 1000, result
        assert "T3 M6" in result["nc"] and result["lines"] > result["moves"] // 2, result
        bad = test_part(cad)
        bad["cad"]["mesh"]["cache"] = "0" * 64 + "-mm"
        failure = page.evaluate("part=>nativeCall('plan',part).then(()=>'',e=>e.message)", bad)
        assert failure, "a missing mesh cache must fail"

        # A STEP at the finest chord, 0.001 mm: 80000 dome facets go to the native mesh cache, the
        # B-rep edges and surface types stay, and the part plans through /native.
        page.get_by_label("曲面離散弦差 mm").fill("0.001")
        dome = Path(data.name) / "dome.step"
        dome.write_bytes(STEP)
        page.get_by_label("STEP 模型檔").set_input_files(str(dome))
        expect(page.get_by_role("heading", name="dome.step")).to_be_visible()
        step = page.evaluate("cadModel")
        assert step["kind"] == "step_topology" and step["mesh"]["triangles"] == 80010, step.get("mesh")
        assert step["faces"][0]["surface"] == "Part::GeomBSplineSurface"
        assert any("circle" in e for e in step["edges"])
        assert (Path(data.name) / "meshes" / (step["mesh"]["cache"] + ".ojm")).is_file()
        offered = page.evaluate("[...document.querySelectorAll('select option')].map(o=>o.value)")
        assert "mesh_radial" in offered and "drill" in offered, offered
        # Every mesh method runs natively on the cache, equidistant and scallop finishing included.
        assert {"surface_equidistant", "mesh_scallop", "mesh_rest_corner"} <= set(offered), offered
        part = test_part(cad)
        part["cad"] = step
        part["setups"][0]["model_origin_mm"] = [0, 0, 34]
        operation = part["operations"][0]
        operation.update(faces=["Face1"], limit_to_faces=True, source_sha256=step["sha256"],
                         source_deflection_mm=step["deflection_mm"])
        moves = page.evaluate("part=>nativeCall('plan',part).then(r=>r.operations[0].plan.moves.length)", part)
        assert moves > 500, moves
        operation["job"] = {**operation["job"], "method": "surface_equidistant", "parameters": {
            "surface_mesh": operation["job"]["parameters"]["surface_mesh"], "seed_edges": [[0, 0]],
            "surface_step": 4, "subdivisions": 1, "dia": 4, "allow": 0, "safe": 4}}
        plan = page.evaluate("part=>nativeCall('plan',part).then(r=>r.operations[0].plan)", part)
        assert plan["native_mesh"]["drive"] == 80000 and len(plan["moves"]) > 100, plan["native_mesh"]
        assert not errors, errors

        # The offline page keeps its 20 MB in-page importer and points to the desktop workbench.
        offline = browser.new_page()
        offline.goto((ROOT / "dist/Open-JCAM-Setup.html").as_uri())
        message = offline.evaluate(
            "stlCad(new File([new Uint8Array(21e6)],'big.stl'),'mm').then(()=>'',e=>e.message)"
        )
        assert "20 MB" in message and "open_workbench.py" in message, message
        message = offline.evaluate(
            "nativeCall('plan',{cad:{mesh:{cache:'x'}}}).then(()=>'',e=>e.message)"
        )
        assert "open_workbench.py" in message, message
        browser.close()
    print("large STL workbench passed")
finally:
    server.terminate()
    server.wait()
    data.cleanup()
