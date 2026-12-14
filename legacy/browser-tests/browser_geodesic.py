"""Offline WASM, boundary selection, STL units, project round-trip and checked NC."""

import json
import os
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
from axiscam import methods, nc

root = Path(__file__).resolve().parents[1]
with sync_playwright() as pw:
    browser = pw.chromium.launch(
        executable_path=os.environ.get("CHROMIUM"), args=["--no-sandbox"]
    )
    page = browser.new_page(viewport={"width": 1420, "height": 1020})
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.context.set_offline(True)
    page.set_content((root / "dist/Open-JCAM-Setup.html").read_text())
    page.get_by_role("button", name="工法庫", exact=True).click()
    page.get_by_label("工法分類").select_option("4")
    page.get_by_label("加工工法", exact=True).select_option("surface_equidistant")
    cl = page.get_by_role("button", name="下載刀位")
    run = page.get_by_role("button", name="計算工法刀路")
    expect(cl).to_be_enabled()
    if os.environ.get("GEODESIC_SCREENSHOT"):
        page.screenshot(path=os.environ["GEODESIC_SCREENSHOT"], full_page=True)
    picker = page.get_by_label("加工起始邊", exact=True)
    picker.select_option("1/2")
    expect(cl).to_be_disabled()
    run.click()
    expect(cl).to_be_enabled()
    canvas = page.get_by_label("點選曲面邊界的 XY 俯視圖")
    # Click bottom edge of the 10 x 12 sample. It joins the left-hand seed.
    box = canvas.bounding_box()
    canvas.click(position={"x": box["width"] / 2, "y": box["height"] * 275 / 300})
    run.click()
    expect(cl).to_be_enabled()
    with page.expect_download() as saved:
        page.get_by_role("button", name="儲存工法專案").click()
    job = json.loads(Path(saved.value.path()).read_text())
    assert len(job["parameters"]["seed_edges"]) == 2
    step = page.get_by_label("沿面道距 (mm)", exact=True)
    step.fill("1.25")
    expect(cl).to_be_disabled()
    run.click()
    expect(cl).to_be_enabled()
    with page.expect_download() as toolpath:
        cl.click()
    data = json.loads(Path(toolpath.value.path()).read_text())
    assert (
        len(data["surface_passes"]) > 2
        and data["surface_passes"][1]["offset_mm"] == 1.25
    )
    page.get_by_label("沿面加工 STL", exact=True).set_input_files(
        str(root / "examples/crown.stl")
    )
    page.wait_for_function(
        "methodDrafts.get('surface_equidistant').parameters.surface_mesh.length>6"
    )
    expect(cl).to_be_enabled()
    with page.expect_download() as saved:
        page.get_by_role("button", name="儲存工法專案").click()
    blob = Path(saved.value.path()).read_bytes()
    imported = json.loads(blob)
    assert len(imported["parameters"]["surface_mesh"]) > 6
    page.get_by_label("加工工法", exact=True).select_option("flow")
    page.locator("#file").set_input_files(
        {"name": "again.method.json", "mimeType": "application/json", "buffer": blob}
    )
    expect(page.get_by_label("加工工法", exact=True)).to_have_value(
        "surface_equidistant"
    )
    expect(cl).to_be_enabled()
    with page.expect_download() as program:
        page.get_by_role("button", name="回讀並匯出工法 NC").click()
    nc.verify(imported, Path(program.value.path()).read_text())
    assert not errors, errors
    browser.close()
print("離線沿面等距、點選起始邊、修改道距、STL、儲存重開與跨引擎 NC 回讀通過。")
