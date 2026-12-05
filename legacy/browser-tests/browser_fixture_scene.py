"""Classify a solid of a real STEP assembly, plan around its clamp and export NC."""
import hashlib
import json
import os
import re
from pathlib import Path
import subprocess
import sys
import tempfile

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory() as tmp:
    path = Path(tmp) / "plate-and-clamp.step"
    make = """
import sys
sys.path.insert(0,sys.argv[2])
import FreeCAD
import Part
FreeCAD.newDocument("FixtureAssembly")
v=FreeCAD.Vector
plate=Part.makeBox(36,10,4,v(0,-5,-4))
clamp=Part.makeBox(2,2,12,v(17,-1,0))
Part.Compound([plate,clamp]).exportStep(sys.argv[1])
"""
    subprocess.run([os.getenv("AXISCAM_FREECAD_PYTHON", "/usr/bin/python3"), "-c", make,
                    str(path), os.getenv("AXISCAM_FREECAD_LIB","/usr/lib/freecad/lib")], check=True)
    server = subprocess.Popen([sys.executable, ROOT/"scripts/open_workbench.py","--no-browser"],
                              stdout=subprocess.PIPE,text=True,env={**os.environ,"OPEN_JCAM_DATA_DIR":tmp})
    try:
        with sync_playwright() as pw:
            browser=pw.chromium.launch(executable_path=os.getenv("CHROMIUM"),args=["--no-sandbox"])
            page=browser.new_page(viewport={"width":1480,"height":990})
            page.set_default_timeout(60000)
            expect.set_options(timeout=60000)
            errors=[]
            page.on("pageerror",lambda e: errors.append(str(e)))
            page.goto(server.stdout.readline().strip())
            btn=lambda s:page.get_by_role("button",name=s,exact=True)
            btn("新增工件專案").click()
            page.get_by_label("工件專案名稱").fill("底板與壓板")
            btn("建立並切換工件").click()
            page.get_by_label("STEP 模型檔").set_input_files(path)
            expect(page.get_by_role("heading",name=path.name)).to_be_visible()
            btn("場景物件與治具").click()
            page.get_by_label("STEP 視角").select_option("top")
            board=page.get_by_label("場景零件預覽")
            box=board.bounding_box()
            board.click(position={"x":box["width"]/2,"y":box["height"]/2})
            expect(page.get_by_label("場景零件選取")).to_have_value("primary-Solid2")
            board.click(position={"x":box["width"]*0.36,"y":box["height"]/2})
            expect(page.get_by_label("場景零件選取")).to_have_value("primary-Solid1")
            btn("設為加工工件，其餘實體轉為治具").click()
            expect(page.get_by_label("零件用途")).to_have_value("fixture")
            with page.expect_download() as dl:
                btn("儲存工件專案").click()
            split=json.loads(Path(dl.value.path()).read_bytes())
            assert len(split["scene_objects"])==1 and len(split["cad"]["components"])==1
            assert split["cad"]["sha256"]!=hashlib.sha256(path.read_bytes()).hexdigest()
            # Two references imported together, without replacing the workpiece or clamp.
            fs=[{"name":f"gauge-{n}.stl","mimeType":"application/octet-stream",
                 "buffer":(ROOT/"examples/crown.stl").read_bytes()} for n in (1,2)]
            page.get_by_label("場景物件檔").set_input_files(fs)
            expect(page.get_by_label("場景零件選取").locator("option")).to_have_count(4)
            for f in fs:
                listing=page.get_by_label("場景零件選取")
                item=listing.locator("option",has_text=f["name"]).get_attribute("value")
                listing.select_option(item)
                page.get_by_label("零件用途").select_option("reference")
                page.get_by_label("模型 X 偏移 mm").fill("50")
                btn("套用物件設定").click()
            # Restore the same file with work already saved, including explicit stock.
            from axiscam import methods
            job=methods.example("slot")
            job["parameters"]["channel"]=4
            with page.expect_download() as dl:
                btn("儲存工件專案").click()
            part=json.loads(Path(dl.value.path()).read_bytes())
            assert [o["role"] for o in part["scene_objects"]]==["fixture","reference","reference"]
            part["operations"]=[dict(id="OP1",setup="top",tool="T1",job=job)]
            part["inspection_stock"]=dict(min_mm=[-5,-7,-5],max_mm=[40,7,0],pitch_mm=1)
            page.get_by_label("工件專案檔").set_input_files({"name":"clamped.part.json","mimeType":"application/json","buffer":json.dumps(part).encode()})
            expect(page.locator("#status")).to_contain_text("clamped.part.json")
            btn("場景物件與治具").click()
            page.get_by_label("遇到治具時").select_option("detour")
            btn("套用避讓設定").click()
            btn("預覽治具避讓刀路").click()
            expect(page.get_by_text("黃色為避讓段。",exact=False)).to_contain_text(re.compile(r"側繞 [1-9][0-9]* 段"))
            if os.getenv("SCENE_SCREENSHOT"):
                page.evaluate("window.scrollTo(0,0)")
                page.screenshot(path=os.environ["SCENE_SCREENSHOT"])
            btn("切削模擬").click()
            expect(page.locator("#material-inspection canvas").first).to_be_visible()
            btn("輸出 G code").click()
            expect(btn("回讀並匯出整件 NC")).to_be_enabled()
            with page.expect_download() as dl:
                btn("回讀並匯出整件 NC").click()
            nc=Path(dl.value.path()).read_text()
            assert "G1" in nc and "Y-11." in nc

            rotary=json.loads((ROOT/"examples/fourth-axis.part.json").read_bytes())
            rotary["operations"]=rotary["operations"][-1:]
            rotary["tool_library_name"]="旋轉避讓驗收刀庫"
            rotary["inspection_stock"]=dict(min_mm=[-2,-7,-1],max_mm=[20,1,1],pitch_mm=1)
            rotary["fixture_avoidance"]=dict(strategy="lift",safe_z_mm=5,clearance_mm=.25)
            rotary["scene_objects"]=[dict(id="jaw",name="壓板",role="fixture",min_mm=[-.4,-3,-.4],
                max_mm=[.4,-2,.4],offset_mm=[0,0,0],mesh=[[[0,0,0],[1,1,1],[1,0,1]]])]
            page.evaluate("p => {cadTwinMode = false; openPart(p, 0, 'cad')}",rotary)
            btn("場景物件與治具").click()
            btn("預覽治具避讓刀路").click()
            expect(page.get_by_text("黃色為旋轉治具避讓。",exact=False)).to_contain_text("保留材料 1 個進給段")
            btn("返回加工幾何").click()
            page.get_by_role("tab",name="數位雙生模擬").click()
            expect(page.get_by_text("資料來源：已回讀 NC",exact=False)).to_be_visible()
            expect(page.get_by_text("因旋轉治具避讓保留了 1 個進給段的材料。",exact=False)).to_be_visible()

            from test_fixture_routing import chuck_project, recovery_contour
            recovered=recovery_contour()
            recovered["tool_library_name"]="刀路重接驗收刀庫"
            page.evaluate("p => {cadTwinMode = false; openPart(p, 0, 'cad')}",recovered)
            btn("場景物件與治具").click()
            recover=page.get_by_label("保留可安全重接的切削段")
            expect(recover).not_to_be_checked()
            recover.check()
            btn("套用避讓設定").click()
            btn("預覽治具避讓刀路").click()
            expect(page.get_by_text("黃色為旋轉治具避讓。",exact=False)).to_contain_text("已重接並保留 9 個進給段。")
            btn("返回加工幾何").click()
            page.get_by_role("tab",name="數位雙生模擬").click()
            expect(page.get_by_text("資料來源：已回讀 NC",exact=False)).to_be_visible()
            expect(page.get_by_text("Contour 已重接並保留 9 個進給段。")).to_be_visible()

            chuck=chuck_project("bolt",[0,-8,-3])
            chuck["tool_library_name"]="車銑避讓驗收刀庫"
            chuck["machine"]["fixture_clearance_bodies"]=["turret"]
            page.evaluate("p => {cadTwinMode = false; openPart(p, 0, 'cad')}",chuck)
            btn("場景物件與治具").click()
            btn("預覽治具避讓刀路").click()
            expect(page.get_by_text("黃色為卡盤治具避讓。",exact=False)).to_contain_text("X 退刀 1 段，Z 退刀 0 段，保留材料 1 個進給段")
            btn("返回加工幾何").click()
            page.get_by_role("tab",name="數位雙生模擬").click()
            expect(page.get_by_text("資料來源：已回讀 NC",exact=False)).to_be_visible()
            expect(page.get_by_text("因旋轉治具避讓保留了 1 個進給段的材料。",exact=False)).to_be_visible()
            expect(page.get_by_text("已對場景治具檢查的機件：turret")).to_be_visible()
            assert not errors, errors
            browser.close()
    finally:
        server.terminate()
        server.wait()
print("STEP assembly split, fixture roles, fixed-axis export and table and chuck fixture replay passed.")
