"""Apply a native CAD revision, then repair an operation and its boundary separately."""

import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

from playwright.sync_api import expect, sync_playwright

from axiscam.step_import import import_file
from test_cad_rebind import bound_part, build_revisions, top_face
from test_native_rest import cylinder_rest_project
from test_parts import voxel_rest_project

ROOT = Path(__file__).resolve().parents[1]

with TemporaryDirectory() as directory, sync_playwright() as playwright:
    root = Path(directory)
    build_revisions(root)
    old, moved, bored = [import_file(root/name) for name in ("base.step","renumbered.step","bored.step")]
    env = {**os.environ,"OPEN_JCAM_DATA_DIR":directory}
    server = subprocess.Popen([sys.executable,str(ROOT/"scripts/open_workbench.py"),"--no-browser"],
                              stdout=subprocess.PIPE,text=True,env=env)
    try:
        browser = playwright.chromium.launch(executable_path=os.getenv("CHROMIUM"),args=["--no-sandbox"])
        page = browser.new_page(viewport={"width":1600,"height":1000})
        errors = []
        page.on("pageerror",lambda error:errors.append(str(error)))
        page.goto(server.stdout.readline().strip())
        button = lambda name: page.get_by_role("button",name=name,exact=True)
        status = page.locator("#status")
        p = bound_part(old)
        p["tool_library_name"] = "CAD rebind tools"
        page.evaluate("p => openPart(p,0,'cad')",p)
        page.get_by_label("曲面離散弦差 mm").fill("0.1")
        button("依弦差重新讀取曲面").click()
        expect(status).to_contain_text("已載入 base.step")
        button("以此版本更新目前零件模型").click()
        expect(status).to_contain_text("沿用 3 組幾何，0 組待重選")
        assert page.evaluate("partDraft.operations[0].machining_region.source_deflection_mm") == .1

        def replace(filename, counts):
            page.locator("#file").set_input_files(str(root/filename))
            expect(status).to_contain_text("已載入 " + filename)
            button("以此版本更新目前零件模型").click()
            expect(status).to_contain_text(counts)

        replace("renumbered.step","沿用 3 組幾何，0 組待重選")
        current = page.evaluate("partDraft.operations")
        new_top = top_face(moved)
        assert current[0]["faces"] == current[0]["machining_region"]["ids"] == [new_top["id"]]
        assert set(current[1]["boundary_edges"]) == set(new_top["edges"])
        button("驗證整件").click()
        expect(button("回讀並匯出整件 NC")).to_be_enabled(timeout=30000)

        replace("bored.step","沿用 1 組幾何，2 組待重選")
        button("驗證整件").click()
        expect(page.get_by_text("CAD reference belongs to another revision",exact=False).first).to_be_visible()
        expect(button("回讀並匯出整件 NC")).to_be_disabled()
        with page.expect_download() as download:
            button("儲存零件專案").click()
        project_bytes = Path(download.value.path()).read_bytes()
        saved = json.loads(project_bytes)
        assert saved["operations"][0]["geometry_rebind_required"]
        assert saved["operations"][0]["machining_region"]["geometry_rebind_required"]
        page.locator("#file").set_input_files({"name":"pending.part.json","mimeType":"application/json","buffer":project_bytes})
        expect(status).to_contain_text("已開啟 pending.part.json")
        page.evaluate("openPart(partDraft,0,'cad'); selectTreeItem({kind:'op',index:0});")
        new_face = top_face(bored)["id"]
        page.get_by_label("STEP 原生面",exact=True).select_option([new_face])
        button("重新計算刀路").click()
        expect(status).to_contain_text("已套用選取，整件仍有待修正的 CAD 參照")
        assert page.evaluate("!partDraft.operations[0].geometry_rebind_required && partDraft.operations[0].machining_region.geometry_rebind_required")
        button("詳細設定").click()
        region = page.locator("#machining-region")
        region.locator(":scope > summary").click()
        region.get_by_label("STEP 原生面",exact=True).select_option([new_face])
        button("套用加工範圍").click()
        expect(status).to_contain_text("已套用加工範圍")
        assert page.evaluate("!cadRebindPending(partDraft)")
        button("驗證整件").click()
        expect(button("回讀並匯出整件 NC")).to_be_enabled(timeout=30000)

        # Reissuing the IGES header changes the asset hash. Preparing a new
        # native job must still happen even when the physical face is unchanged.
        native = cylinder_rest_project()
        native.pop("milling_stock")
        native["tool_library_name"] = "Native rebind tools"
        raw = (ROOT/"examples/open-cylinder.igs").read_bytes()
        (root/"reissued.igs").write_bytes(b"REISSUED  " + raw[10:])
        page.evaluate("p => openPart(p,0,'cad')",native)
        with page.expect_response(lambda reply: reply.url.endswith("/prepare-native-face")) as prepared:
            replace("reissued.igs","沿用 1 組幾何，0 組待重選")
        assert prepared.value.ok,prepared.value.text()
        assert page.evaluate("partDraft.operations[0].job.parameters.native_source.sha256 === partDraft.cad.sha256")
        assert page.evaluate("async () => !!(await nativeCall('plan',partDraft)).trace.length")

        assert page.evaluate("""async () => {
          const faces = [{id:'Face1',surface:'STL',triangles_mm:[[[0,0,0],[1,0,0],[0,1,0]]]}];
          const old = {kind:'step_topology',sha256:'same',deflection_mm:.01,faces,edges:[]};
          const reordered = {...old,sha256:'new',faces:[{...faces[0],id:'Face2',triangles_mm:[[[0,1,0],[0,0,0],[1,0,0]]]}]};
          const scaled = {...old,faces:[{...faces[0],triangles_mm:[[[0,0,0],[25.4,0,0],[0,25.4,0]]]}]};
          const match = await compareCadPicks(old,reordered,['Face1'],[]);
          const changed = await compareCadPicks(old,scaled,['Face1'],[]);
          return match.faces.Face1.id === 'Face2' && !sameCadModel(old,scaled) && !changed.faces.Face1;
        }""")

        stock_part = voxel_rest_project()
        first = stock_part["operations"][0]
        first["voxel_rest"] = True
        stock_part["operations"].append(first | {"id":"Cleanup", "voxel_rest_source":"in_process",
            "machining_region":{"source":"sketch","side":"left","points_mm":[[0,0],[12,0]]}})
        page.evaluate("p => openPart(p,1)",stock_part)
        region.locator(":scope > summary").click()
        button("套用加工範圍").click()
        expect(status).to_contain_text("已套用加工範圍")
        assert not errors,errors
        browser.close()
    finally:
        server.terminate()
        server.wait(timeout=10)
