"""Exercise the complete offline part workflow, using the Rust/WASM worker."""

import json, os
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

root = Path(__file__).resolve().parents[1]
with sync_playwright() as pw:
    browser = pw.chromium.launch(
        executable_path=os.getenv("CHROMIUM"), args=["--no-sandbox"]
    )
    page = browser.new_page(viewport={"width": 1400, "height": 1000})
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.context.set_offline(True)
    page.set_content((root / "dist/Open-JCAM-Setup.html").read_text())
    page.set_default_timeout(25000)
    page.get_by_role("button", name="加工工序", exact=True).click()
    run = page.get_by_role("button", name="驗證整件")
    export = page.get_by_role("button", name="回讀並匯出整件 NC")
    run.click()
    expect(export).to_be_enabled(timeout=25000)
    with page.expect_download() as nc:
        export.click()
    text = Path(nc.value.path()).read_text()
    assert text.count("M6") == 4
    with page.expect_download() as mapping:
        page.get_by_role("button", name="下載 NC 行號對照").click()
    assert json.loads(Path(mapping.value.path()).read_text())[-1]["last_line"] == len(
        text.splitlines()
    )
    page.get_by_label("整件模擬視圖").select_option("machine")
    slider = page.get_by_label("整件軌跡位置")
    slider.fill("15")
    page.get_by_role("button", name="播放軌跡").click()
    page.get_by_role("button", name="暫停播放").click()
    if os.environ.get("PART_SCREENSHOT"):
        page.screenshot(path=os.environ["PART_SCREENSHOT"], full_page=True)
    page.get_by_role("button", name="載入 XYZC 軸套").click()
    run.click()
    expect(export).to_be_enabled(timeout=25000)
    with page.expect_download() as file:
        export.click()
    assert "M66" in Path(file.value.path()).read_text()
    # A new machine action is assigned to an operation without editing JSON.
    page.get_by_text("零件機台與後處理", exact=True).click()
    page.get_by_text("整件機台 M 碼",exact=True).click()
    page.get_by_label("整件機台 M 碼項目").select_option("new")
    page.get_by_label("機台動作識別碼").fill("conveyor")
    page.get_by_label("M 碼號碼",exact=True).fill("129")
    page.get_by_role("button",name="儲存整件機台 M 碼").click()
    expect(page.get_by_label("整件機台 M 碼項目").locator("option", has_text="conveyor")).to_have_count(1)
    page.get_by_text("工序切削參數與機台動作",exact=True).click()
    feed = page.locator('.operation-method [data-param="feed_mm_min"]')
    previous = feed.input_value()
    feed.fill("0")
    expect(page.get_by_role("button", name="套用工序設定")).to_be_disabled()
    page.get_by_role("radio",name="等角總覽").click()
    expect(feed).to_have_value("0")
    feed.fill(previous)
    page.get_by_role("radio",name="逐項小圖").click()
    page.get_by_label("工序前可用動作").select_option("conveyor")
    page.get_by_role("button",name="加入工序前動作").click()
    page.get_by_role("button",name="套用工序設定").click()
    run.click()
    expect(export).to_be_enabled(timeout=30000)
    with page.expect_download() as result:
        export.click()
    assert "M129" in Path(result.value.path()).read_text()
    page.once("dialog", lambda dialog: dialog.accept())
    page.get_by_role("button",name="載入 XYZC 干涉試件").click()
    run.click()
    expect(page.get_by_text("wrap · holder / jaw3 · 刀位 3",exact=False)).to_be_visible(timeout=30000)
    expect(export).to_be_disabled()
    page.get_by_role("button",name="載入 XYZC 軸套").click()
    with page.expect_download() as file:
        page.get_by_role("button", name="儲存零件專案").click()
    blob = Path(file.value.path()).read_bytes()
    page.get_by_role("button", name="載入斜面定位板").click()
    page.locator("#file").set_input_files(
        {"name": "test.part.json", "mimeType": "application/json", "buffer": blob}
    )
    expect(page.get_by_label("零件名稱")).to_have_value("虛擬 XYZC 軸套")
    page.get_by_role("button", name="載入 3+2 側壁").click()
    run.click()
    expect(export).to_be_enabled()
    expect(page.get_by_text("side-finish · 選用 A 90° / C 0°")).to_be_visible()
    page.get_by_text("零件機台與後處理", exact=True).click()
    page.get_by_text("用量測點校正 A/C 旋轉中心").click()
    page.get_by_label("A、C 旋轉量測點 JSON").set_input_files(
        str(root / "examples/virtual-pivot.calibration.json")
    )
    expect(page.get_by_role("button", name="採用量測中心")).to_be_enabled()
    assert not errors, errors
    browser.close()
print(
    "Offline part tree, complete milling and XYZC programs, NC source map, save and reopen passed."
)
