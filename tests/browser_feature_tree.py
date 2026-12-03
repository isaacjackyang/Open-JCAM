"""Offline coverage for the CAD machining feature tree: add, edit, compute and remove toolpaths."""

import json
import os
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root))
from axiscam import hypermill  # noqa: E402
from test_hypermill import STREAM, r2004  # noqa: E402
with sync_playwright() as pw:
    browser = pw.chromium.launch(
        executable_path=os.environ.get("CHROMIUM"), args=["--no-sandbox"]
    )
    page = browser.new_page(viewport={"width": 1600, "height": 1000})
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.context.set_offline(True)
    page.set_content((root / "dist/Open-JCAM-Setup.html").read_text(encoding="utf-8"))
    tree = page.get_by_role("tree", name="加工特徵樹")
    expect(tree.get_by_role("treeitem")).not_to_have_count(0)
    # A new toolpath is a draft until the planner accepts it.
    page.get_by_role("button", name="＋ 新增刀路").click()
    draft = tree.get_by_role("treeitem").filter(has_text="草稿")
    expect(draft).to_have_count(1)
    page.get_by_label("刀路名稱").fill("finish2")
    page.get_by_label("STEP 原生面").select_option(["Face3"])
    expect(page.locator(".geometry-read")).to_have_text("已選 1 個幾何")
    page.get_by_role("button", name="計算刀路", exact=True).click()
    expect(page.locator("#status")).to_contain_text("已計算 finish2 的刀路", timeout=30000)
    expect(draft).to_have_count(0)
    expect(tree.get_by_role("treeitem").filter(has_text="finish2")).to_have_count(1)
    expect(page.locator(".toolpath-preview")).to_be_visible()
    # Existing operations open in the same editor; parameter-defined holes stay parametric.
    tree.get_by_role("treeitem").filter(has_text="holes").click()
    expect(page.get_by_label("刀路幾何來源")).to_have_value("params")
    page.get_by_label("淨空距離 (mm)").fill("5")
    expect(tree.get_by_role("treeitem").filter(has_text="holes")).to_contain_text("已修改")
    page.get_by_role("button", name="重新計算刀路").click()
    expect(page.locator("#status")).to_contain_text("已計算 holes 的刀路", timeout=30000)
    ops = page.evaluate("partDraft.operations.map(o=>[o.id,o.job.parameters.safe])")
    assert ["holes", 5] in ops and any(o[0] == "finish2" for o in ops), ops
    # Removing a draft does not touch planned operations.
    page.get_by_role("button", name="＋ 新增刀路").click()
    page.get_by_role("button", name="刪除", exact=True).click()
    expect(tree.get_by_role("treeitem").filter(has_text="草稿")).to_have_count(0)
    assert len(page.evaluate("partDraft.operations")) == 5
    # Auto-show overlays the selected toolpath on the CAD view.
    page.get_by_role("button", name="自動顯示刀路").click()
    expect(page.get_by_role("button", name="自動顯示刀路")).to_have_attribute("aria-pressed", "true")
    tree.get_by_role("treeitem").filter(has_text="finish").first.click()
    expect(page.locator(".path-legend")).to_be_visible(timeout=30000)
    assert "垂直下刀" in page.locator(".path-legend").inner_text()
    # Digital twin, pass-by-pass detail mode.
    page.get_by_role("tab", name="數位雙生模擬").click()
    expect(page.get_by_text("已完成模擬", exact=False)).to_be_visible(timeout=60000)
    page.get_by_role("tab", name="逐條細節").click()
    page.get_by_role("button", name="下一條刀路").click()
    page.get_by_role("button", name="下一步", exact=True).click()
    expect(page.locator(".twin-details")).to_contain_text("移動類型")
    page.get_by_role("tab", name="模型與選取").click()
    # A hyperMILL job list from a DWG becomes tools and drafts. The page only moves the
    # bytes; this answer is what the Python and Rust cores return for the same file.
    dwg = r2004(STREAM)
    page.evaluate("d => { hyperMillJoblist = async () => d; }", hypermill.import_bytes(dwg, "jobs.dwg"))
    with page.expect_file_chooser() as chooser:
        page.get_by_role("button", name="匯入 hyperMILL 工單").click()
    chooser.value.set_files(files=[{"name": "jobs.dwg", "mimeType": "application/octet-stream", "buffer": dwg}])
    expect(page.locator("#status")).to_contain_text("已匯入 hyperMILL 工單「測試工單」", timeout=10000)
    expect(tree.get_by_role("treeitem").filter(has_text="需選工法")).to_have_count(1)
    rest = tree.get_by_role("treeitem").filter(has_text="自動殘料多刀清角")
    rest.click()
    expect(page.get_by_label("加工工法")).to_have_value("mesh_rest_corner")
    drafts = page.evaluate("partToolpathDrafts(partDraft).map(d=>[d.job.method,d.tool,d.job.parameters.previous_dia,d.job.parameters.rest_mode,d.safePlane,d.zBottom])")
    assert ["mesh_rest_corner", "T7 球刀 Ø6", 10, "multi", 50, -20] in drafts, drafts
    # Climb / conventional / zigzag is a job setting; "as planned" leaves it out.
    direction = page.get_by_label("切削方向")
    direction.select_option("climb")
    picked = "partToolpathDrafts(partDraft).find(d=>d.job.method==='mesh_rest_corner').job.cut_direction"
    assert page.evaluate(picked) == "climb"
    direction.select_option("planned")
    assert page.evaluate(picked) is None
    # Orca-style option tabs.
    page.get_by_role("button", name="加工選項", exact=True).click()
    tabs = page.get_by_role("tablist", name="選項分類")
    tabs.get_by_role("tab", name="進退刀與連接").click()
    expect(tabs.get_by_role("tab", name="進退刀與連接")).to_have_attribute("aria-selected", "true")
    assert not errors, errors
    browser.close()
