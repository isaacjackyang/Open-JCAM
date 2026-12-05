"""Use the shipped workbench to move between CAD, machine profiles and part snapshots."""

import json
import os
import subprocess
import sys
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.sync_api import expect, sync_playwright
from test_parts import rtcp_trim_project

ROOT = Path(__file__).resolve().parents[1]


@contextmanager
def server(directory):
    process = subprocess.Popen(
        [sys.executable, ROOT / "scripts/open_workbench.py", "--no-browser"],
        env={**os.environ, "OPEN_JCAM_DATA_DIR": directory},
        stdout=subprocess.PIPE, text=True,
    )
    try:
        yield process.stdout.readline().strip()
    finally:
        process.terminate()
        process.wait(10)


with TemporaryDirectory() as directory, sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM"), args=["--no-sandbox"])
    page = browser.new_page(viewport={"width": 1440, "height": 950})
    page.set_default_timeout(90000)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("dialog", lambda dialog: dialog.accept())
    btn = lambda name: page.get_by_role("button", name=name, exact=True).first
    status = page.locator("#status")

    def download(label):
        with page.expect_download() as item:
            btn(label).click()
        return json.loads(Path(item.value.path()).read_bytes())

    with server(directory) as url:
        page.goto(url)
        expect(page.get_by_role("heading", name="CAD 加工工作區")).to_be_visible()
        expect(page.locator("#workspace > .ws-group")).to_have_count(3)
        page.get_by_label("工序目的地").select_option("new")
        page.get_by_label("STEP 原生面").select_option("Face3")
        page.get_by_label("STEP 視角").select_option("top")
        btn("加工選項").click()
        page.get_by_label("搜尋加工行為").fill("max_spindle_rpm")
        expect(page.get_by_text("找不到符合的設定。")).to_be_visible()
        btn("管理機台設定檔").click()
        name = page.get_by_label("機台名稱", exact=True)
        name.fill("小型銑床")
        page.get_by_label("機台配置", exact=True).select_option("compact")
        page.get_by_label("機台後處理風格").select_option("fanuc")
        btn("儲存機台設定檔").click()
        expect(status).to_contain_text("已儲存「小型銑床」")
        btn("設為新專案預設機台").click()
        expect(status).to_contain_text("新專案將使用「小型銑床」")
        original = download("匯出機台設定檔")
        stale_status = page.evaluate("""async () => (await fetch("/machine-library", {
            method: "POST", headers: {"Content-Type":"application/json",
                "X-AxisCAM-Key":document.querySelector('meta[name="axiscam-step"]').content},
            body: JSON.stringify({revision:0,profiles:[],defaultId:null})
        })).status""")
        assert stale_status == 409
        btn("工件與模型").click()
        expect(page.get_by_label("STEP 原生面")).to_have_values(["Face3"])
        expect(page.get_by_label("STEP 視角")).to_have_value("top")
        btn("從選取幾何建立工序").click()
        expect(page.get_by_label("零件名稱")).to_have_value("sloped-plate", timeout=90000)
        part = download("儲存零件專案")
        assert part["machine_profile_name"] == original["name"]
        assert part["machine_profile_architecture"] == original["architecture"]
        assert part["machine"]["max_spindle_rpm"] == 3000
        assert part["operations"][0]["job"]["post"] == "fanuc"
        assert part["operations"][0]["faces"] == ["Face3"]
        btn("機台設定檔").click()
        name.fill("精修銑床")
        page.get_by_label("主軸上限 rpm", exact=True).fill("2800")
        btn("儲存機台設定檔").click()
        expect(status).to_contain_text("已儲存「精修銑床」")
        btn("加工工序").click()
        assert download("儲存零件專案") == part
        btn("機台設定檔").click()
        btn("套用已存機台至目前零件").click()
        expect(status).to_contain_text("已套用機台", timeout=90000)
        updated = download("儲存零件專案")
        assert updated["machine_profile_name"] == "精修銑床"
        assert updated["machine"]["max_spindle_rpm"] == 2800
    with server(directory) as url:
        page.goto(url)
        expect(btn("精修銑床")).to_be_visible()
        btn("精修銑床").click()
        expect(name).to_have_value("精修銑床")
        btn("刪除機台設定檔").click()
        expect(page.get_by_label("機台庫").locator("option")).to_have_count(0)
        page.get_by_label("匯入機台設定檔").set_input_files(
            {"name":"mill.machine.json","mimeType":"application/json","buffer":json.dumps(original).encode()}
        )
        expect(name).to_have_value("小型銑床")
        btn("儲存機台設定檔").click()
        expect(status).to_contain_text("已儲存「小型銑床」")
        assert download("匯出機台設定檔") == original
        part = rtcp_trim_project()
        part["machine"].pop("tcp")
        part["tool_library_name"] = "RTCP 試驗刀庫"
        page.evaluate("p => openPart(p, 0, 'cad')",part)
        btn("機台設定檔").click()
        btn("新增機台").click()
        page.get_by_label("設定檔機台架構").select_option("sim_ac")
        expect(page.get_by_label("五軸刀尖點補償")).to_have_value("linuxcnc_xyzac_trt")
        expect(page.get_by_label("五軸刀尖點補償").locator('option[value="cam_axes"]')).to_have_count(0)
        name.fill("RTCP 試驗機")
        btn("儲存機台設定檔").click()
        expect(status).to_contain_text("已儲存「RTCP 試驗機」")
        profile = download("匯出機台設定檔")
        assert profile["machine"]["tcp"] == "linuxcnc_xyzac_trt"
        btn("套用已存機台至目前零件").click()
        expect(status).to_contain_text("已套用機台「RTCP 試驗機」")
        assert page.evaluate("partDraft.machine.tcp") == "linuxcnc_xyzac_trt"
        btn("工件與模型").click()
        page.get_by_role("tab", name="數位雙生模擬").click()
        expect(page.get_by_text("已回讀控制器 RTCP · LinuxCNC XYZAC")).to_be_visible(timeout=90000)
        btn("機台設定檔").click()
        btn("新增機台").click()
        page.get_by_label("設定檔機台架構").select_option("sim_ac")
        page.get_by_label("機台後處理風格").select_option("mitsubishi")
        expect(page.get_by_label("五軸刀尖點補償")).to_have_value("mitsubishi_m800v_type1")
        name.fill("三菱 RTCP 試驗機")
        btn("儲存機台設定檔").click()
        expect(status).to_contain_text("已儲存「三菱 RTCP 試驗機」")
        assert download("匯出機台設定檔")["machine"]["tcp"] == "mitsubishi_m800v_type1"
        btn("套用已存機台至目前零件").click()
        expect(status).to_contain_text("已套用機台「三菱 RTCP 試驗機」")
        btn("工件與模型").click()
        page.get_by_role("tab", name="數位雙生模擬").click()
        expect(page.get_by_text("已回讀控制器 RTCP · 三菱 M800V／M80V Type 1")).to_be_visible(timeout=90000)
        code = page.evaluate("async () => (await nativeCall('post',partDraft)).nc")
        assert "G43.4 H1 P1" in code.splitlines()
        btn("加工工序").click()
        page.get_by_text("整件刀庫", exact=True).click()
        page.get_by_label("整件刀庫項目").select_option(index=0)
        page.get_by_label("量測刀長（主軸量規面至刀尖）mm").fill("58.25")
        btn("儲存整件刀庫").click()
        expect(page.get_by_label("量測刀長（主軸量規面至刀尖）mm")).to_be_hidden()
        assert page.evaluate("partDraft.tools.find(t => t.id === 'T1').gauge_length_mm") == 58.25
        btn("機台設定檔").click()
        btn("新增機台").click()
        page.get_by_label("設定檔機台架構").select_option("sim_ac")
        page.get_by_label("機台後處理風格").select_option("fanuc")
        expect(page.get_by_label("五軸刀尖點補償")).to_have_value("fanuc_30i_type1")
        name.fill("FANUC RTCP 試驗機")
        btn("儲存機台設定檔").click()
        expect(status).to_contain_text("已儲存「FANUC RTCP 試驗機」")
        assert download("匯出機台設定檔")["machine"]["tcp"] == "fanuc_30i_type1"
        btn("套用已存機台至目前零件").click()
        expect(status).to_contain_text("已套用機台「FANUC RTCP 試驗機」")
        btn("工件與模型").click()
        page.get_by_role("tab", name="數位雙生模擬").click()
        expect(page.get_by_text("已回讀控制器 RTCP · FANUC 30i Type 1")).to_be_visible(timeout=90000)
        code = page.evaluate("async () => (await nativeCall('post',partDraft)).nc")
        assert any(line.startswith("G43.4 G1 G94 Z") and " H1 " in line for line in code.splitlines())
        btn("機台設定檔").click()
        btn("新增機台").click()
        page.get_by_label("設定檔機台架構").select_option("sim_ac")
        page.get_by_label("機台後處理風格").select_option("siemens")
        expect(page.get_by_label("五軸刀尖點補償")).to_have_value("siemens_840d_traori")
        name.fill("Siemens RTCP 試驗機")
        btn("儲存機台設定檔").click()
        expect(status).to_contain_text("已儲存「Siemens RTCP 試驗機」")
        assert download("匯出機台設定檔")["machine"]["tcp"] == "siemens_840d_traori"
        btn("套用已存機台至目前零件").click()
        expect(status).to_contain_text("已套用機台「Siemens RTCP 試驗機」")
        btn("工件與模型").click()
        page.get_by_role("tab", name="數位雙生模擬").click()
        expect(page.get_by_text("已回讀控制器 RTCP · Siemens 840D sl TRAORI")).to_be_visible(timeout=90000)
        code = page.evaluate("async () => (await nativeCall('post',partDraft)).nc")
        assert "\nTRAORI\nG54 G17 D1\nORIWKS\nORIAXESFR\n" in code
    assert not errors, errors
    browser.close()
print("CAD picks, profile CRUD, post inheritance, part snapshots, file round trip and server restart passed.")
