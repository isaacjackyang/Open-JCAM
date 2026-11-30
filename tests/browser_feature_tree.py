"""Offline coverage for the CAD machining feature tree: add, edit, compute and remove toolpaths."""

import json
import os
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

root = Path(__file__).resolve().parents[1]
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
    # Orca-style option tabs.
    page.get_by_role("button", name="加工選項", exact=True).click()
    tabs = page.get_by_role("tablist", name="選項分類")
    tabs.get_by_role("tab", name="進退刀與連接").click()
    expect(tabs.get_by_role("tab", name="進退刀與連接")).to_have_attribute("aria-selected", "true")
    assert not errors, errors
    browser.close()
