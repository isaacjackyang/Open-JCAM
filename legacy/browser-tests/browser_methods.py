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
    with page.expect_download() as file:
        page.get_by_role("button", name="儲存工法專案").click()
    saved = Path(file.value.path()).read_bytes()
    assert json.loads(saved)["method"] == "poly_pocket"
    page.get_by_text("編輯加工參數與幾何").click()
    boundary = page.locator("#content textarea").first
    original = boundary.input_value()
    boundary.fill("[")
    assert page.get_by_role("button", name="計算工法刀路").is_disabled()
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
    if os.environ.get("METHOD_SCREENSHOT"):
        page.screenshot(path=os.environ["METHOD_SCREENSHOT"], full_page=True)
    page.set_viewport_size({"width": 390, "height": 844})
    assert page.evaluate("document.documentElement.scrollWidth<=innerWidth")
    assert not errors, errors
    browser.close()
print("六類工法均已離線執行，完成剩料交接、NC 下載、編輯與重開測試。")
