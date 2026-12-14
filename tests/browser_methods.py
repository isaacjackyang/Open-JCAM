"""Offline end-to-end coverage for selecting, modifying and exporting each family."""

import json
import os
from pathlib import Path
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1]
with sync_playwright() as pw:
    browser = pw.chromium.launch(
        executable_path=os.environ.get("CHROMIUM"), args=["--no-sandbox"]
    )
    page = browser.new_page(viewport={"width": 1440, "height": 950})
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.context.set_offline(True)
    page.set_content((root / "dist/Open-JCAM-Setup.html").read_text())
    page.get_by_role("button", name="工法庫", exact=True).click()
    family = page.get_by_label("工法分類")
    operation = page.get_by_label("加工工法", exact=True)

    def ready():
        page.get_by_text("已產生 ", exact=False).filter(visible=True).first.wait_for()
        assert page.get_by_role("button", name="下載刀位").is_enabled()

    ready()
    number = page.get_by_label("刀號",exact=True)
    size = page.get_by_label("選擇直徑",exact=True)
    tool_type = page.get_by_label("刀型",exact=True)
    tool_type.select_option("ball")
    assert page.get_by_role("button",name="加入零件工序").is_disabled()
    assert page.get_by_label("相容工法").is_visible()
    tool_type.select_option("flat")
    size.select_option("2")
    assert number.input_value() == "2"
    number.fill("3")
    assert "占用" in page.locator(".pick-info").inner_text()
    assert page.get_by_role("button",name="計算工法刀路").is_disabled()
    page.get_by_role("button",name="自動對應").click()
    assert page.get_by_label("刀路刀具").input_value() == "T2"
    page.get_by_label("刀路刀具").select_option("T1")
    assert number.input_value() == "1" and not number.is_editable()
    assert page.locator('[data-param="dia"]').input_value() == "4"
    page.get_by_role("button",name="手動選刀").click()
    size.select_option("4")
    number.fill("7")
    with page.expect_download() as file:
        page.get_by_role("button", name="儲存工法專案").click()
    saved = Path(file.value.path()).read_bytes()
    assert json.loads(saved)["method"] == "poly_pocket"
    assert json.loads(saved)["tool_selection"] == {"mode":"manual","slot":7,"diameter_mm":4}
    page.get_by_text("編輯加工參數與幾何").click()
    boundary = page.locator("#content textarea").first
    original = boundary.input_value()
    for invalid in ("null", "{}", "[[1,2],[3,4],[5]]"):
        boundary.fill(invalid)
        assert boundary.get_attribute("aria-invalid") == "true"
        assert page.get_by_role("button", name="加入零件工序").is_disabled()
    boundary.fill("[")
    assert page.get_by_role("button", name="計算工法刀路").is_disabled()
    operation.select_option("slot")
    operation.select_option("poly_pocket")
    assert boundary.input_value() == "["
    assert page.get_by_role("button", name="計算工法刀路").is_disabled()
    page.get_by_role("button", name="還原上次有效值").click()
    assert boundary.input_value() == original
    diameter = page.locator('[data-param="dia"]')
    page.get_by_role("radio", name="等角總覽").click()
    diameter.fill("5")
    assert page.get_by_label("圖解參數").input_value() == "dia"
    assert page.locator(".guide-detail strong").inner_text() == "5 mm"
    assert page.get_by_label("試算刀具直徑 mm").input_value() == "5"
    page.get_by_role("radio", name="逐項小圖").click()
    page.locator('[data-guide="dia"] .guide-thumb').click()
    assert page.locator("dialog .guide-detail svg").is_visible()
    page.keyboard.press("Escape")
    page.locator(".guide-dialog").wait_for(state="detached")
    diameter.fill("4")
    boundary.fill(original)
    assert page.get_by_role("button", name="下載刀位").is_disabled()
    page.get_by_role("button", name="計算工法刀路").click()
    ready()
    with page.expect_download() as nc:
        page.get_by_role("button", name="回讀並匯出工法 NC").click()
    assert "M30" in Path(nc.value.path()).read_text()
    for group, key in [
        (2, "tap"),
        (3, "zrough"),
        (4, "scallop"),
        (5, "index5_pocket"),
        (6, "live_radial_slot"),
    ]:
        family.select_option(str(group))
        operation.select_option(key)
        ready()
        direction = page.get_by_label("切削方向", exact=True)
        if group == 2:
            assert direction.count() == 0
        if group in (5, 6):
            assert direction.locator("option").all_text_contents() == ["依工法預設", "來回"]
            turn = page.get_by_label("折返方式", exact=True)
            assert not turn.is_visible()
            direction.select_option("zigzag")
            assert turn.locator("option").all_text_contents() == ["不提刀", "提刀"]
            assert turn.input_value() == "stay"
            page.get_by_role("button", name="計算工法刀路").click()
            ready()
            with page.expect_download() as toolpath:
                page.get_by_role("button", name="下載刀位").click()
            plan = json.loads(Path(toolpath.value.path()).read_text())
            assert plan["cut_direction"] == "zigzag"
            if group == 5:
                assert any(a["kind"] == b["kind"] == "cut" and a["xyz"][1] != b["xyz"][1]
                           for a, b in zip(plan["moves"], plan["moves"][1:]))
            turn.select_option("retract")
            assert page.get_by_role("button", name="下載刀位").is_disabled()
            page.get_by_role("button", name="計算工法刀路").click()
            ready()
            with page.expect_download() as raised:
                page.get_by_role("button", name="下載刀位").click()
            lifted = json.loads(Path(raised.value.path()).read_text())
            assert sum(m["kind"] == "retract" for m in lifted["moves"]) > sum(
                m["kind"] == "retract" for m in plan["moves"])
            with page.expect_download() as saved_job:
                page.get_by_role("button", name="儲存工法專案").click()
            assert json.loads(Path(saved_job.value.path()).read_text())["zigzag_retract"] is True
            direction.select_option("planned")
            assert not turn.is_visible()
            direction.select_option("zigzag")
            assert turn.input_value() == "retract"
            turn.select_option("stay")
            page.get_by_role("button", name="計算工法刀路").click()
            ready()
        if group == 3:
            operation.select_option("mesh_rough")
            ready()
            page.get_by_label("開粗工件 STL", exact=True).set_input_files(
                str(root / "examples/crown.stl")
            )
            page.wait_for_function(
                "document.querySelector('[aria-label=\"加工工法\"]').value==='mesh_rough' && methodDrafts.get('mesh_rough').parameters.mesh.length>2"
            )
            ready()
            operation.select_option("zrough")
            ready()
            page.get_by_role("button", name="計算工序剩料").click()
            page.get_by_text("取樣移除量 ", exact=False).wait_for()
            page.get_by_role("button", name="用較小刀清除剩料").click()
            ready()
            assert operation.input_value() == "rest_rough"
            with page.expect_download() as rest:
                page.get_by_role("button", name="儲存工法專案").click()
            p = json.loads(Path(rest.value.path()).read_text())["parameters"]
            assert p["dia"] == 2 and min(map(min, p["stock_grid"])) < 0
        if group == 6:
            assert page.get_by_role("button", name="回讀並匯出工法 NC").is_disabled()
    page.locator("#file").set_input_files(
        {"name": "test.method.json", "mimeType": "application/json", "buffer": saved}
    )
    page.wait_for_function(
        "document.querySelector('[aria-label=\"加工工法\"]').value==='poly_pocket'"
    )
    ready()
    assert number.input_value() == "7"
    if os.environ.get("METHOD_SCREENSHOT"):
        page.screenshot(path=os.environ["METHOD_SCREENSHOT"], full_page=True)
    page.set_viewport_size({"width": 390, "height": 844})
    assert page.evaluate("document.documentElement.scrollWidth<=innerWidth")
    assert not errors, errors
    browser.close()
print("六類工法均已離線執行，完成剩料交接、NC 下載、編輯與重開測試。")
