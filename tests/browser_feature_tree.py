"""Offline coverage for the CAD machining feature tree: add, edit, compute and remove toolpaths."""

import json
import math
import os
import sys
from pathlib import Path
import re
from playwright.sync_api import sync_playwright, expect

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root))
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
    method = page.get_by_label("刀路加工工法")
    initial = method.input_value()
    method.select_option("slot")
    page.get_by_role("button",name="手動選刀").click()
    page.locator('[data-param="dia"]').fill("3.2")
    page.locator('[data-param="safe"]').fill("-2")
    method.select_option("pocket")
    method.select_option("slot")
    expect(page.get_by_role("button",name="手動選刀")).to_have_attribute("aria-pressed","true")
    expect(page.locator('[data-param="dia"]')).to_have_value("3.2")
    expect(page.locator('[data-param="safe"]')).to_have_value("-2")
    expect(page.get_by_role("button", name="計算刀路", exact=True)).to_be_disabled()
    method.select_option(initial)
    expect(page.get_by_role("button", name="計算刀路", exact=True)).to_be_enabled()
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
    # Import through the offline Rust engine and review the resulting tools and drafts.
    dwg = r2004(STREAM)
    with page.expect_file_chooser() as chooser:
        page.get_by_role("button", name="匯入 hyperMILL 工單").click()
    chooser.value.set_files(files=[{"name": "jobs.dwg", "mimeType": "application/octet-stream", "buffer": dwg}])
    expect(page.locator("#status")).to_contain_text("已匯入 hyperMILL 工單「測試工單」", timeout=10000)
    manual = tree.get_by_role("treeitem").filter(has_text="需選工法")
    expect(manual).to_have_count(1)
    manual.click()
    expect(page.get_by_label("加工工法")).to_have_value("")
    expect(page.get_by_role("button", name="計算刀路", exact=True)).to_be_disabled()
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
    turn = page.get_by_label("折返方式", exact=True)
    expect(turn).to_be_hidden()
    direction.select_option("zigzag")
    turn.select_option("retract")
    lift = picked.replace(".cut_direction", ".zigzag_retract")
    assert page.evaluate(lift) is True
    turn.select_option("stay")
    assert page.evaluate(lift) is False
    direction.select_option("planned")
    assert page.evaluate(picked) is None
    assert page.evaluate(lift) is None
    # Orca-style option tabs.
    page.get_by_role("button", name="加工選項", exact=True).click()
    tabs = page.get_by_role("tablist", name="選項分類")
    tabs.get_by_role("tab", name="進退刀與連接").click()
    expect(tabs.get_by_role("tab", name="進退刀與連接")).to_have_attribute("aria-selected", "true")
    indexed = json.loads((root / "examples/indexed-side.part.json").read_text())
    indexed["inspection_stock"] = {
        "min_mm": [-1, 0, -10], "max_mm": [33, 27, 0], "pitch_mm": 0.75,
    }
    page.evaluate("p => {cadTwinMode = true; openPart(p, 0, 'cad')}", indexed)
    expect(page.get_by_text("資料來源：已回讀 NC", exact=False)).to_be_visible(timeout=30000)
    expect(page.get_by_text("取樣體素去料", exact=False)).to_be_visible()
    readout = page.locator(".twin-readout")
    seek = page.get_by_label("模擬刀位")
    seek.fill("1")
    expect(readout).to_contain_text("A90.000")
    expect(readout).to_contain_text("NC 8")
    seek.fill("0")
    expect(readout).to_contain_text("A0.000")
    page.get_by_role("tab", name="逐條細節").click()
    expect(page.get_by_role("button", name="直接顯示此條刀路完成結果")).to_be_visible()
    removed = page.evaluate("""async () => {
      const replay = await nativeCall('replay-nc', partDraft);
      return replay.milling_replay.events.length;
    }""")
    assert removed > 0, "the virtual side-wall pass should remove stock"
    seek.fill(seek.get_attribute("max"))
    with page.expect_download() as download:
        page.get_by_role("button", name="匯出目前三維剩料").click()
    snapshot = json.loads(download.value.path().read_bytes())
    assert snapshot == page.evaluate("twinCache.get(partDraft).replay.milling_replay.remaining")
    page.get_by_label("三維剩料檔案").set_input_files({
        "name":"other.stock.json", "mimeType":"application/json",
        "buffer":json.dumps(snapshot | {"cad_sha256":"another-model"}).encode(),
    })
    expect(page.locator("#status")).to_contain_text("三維剩料與目前的 CAD 版本或擺放位置不符。")
    assert page.evaluate("partDraft.milling_stock === undefined")
    page.get_by_label("三維剩料檔案").set_input_files({
        "name":"side.stock.json", "mimeType":"application/json", "buffer":json.dumps(snapshot).encode(),
    })
    expect(page.locator("#status")).to_contain_text("已使用匯入的三維剩料。")
    expect(page.get_by_text("承接三維剩料", exact=False)).to_be_visible(timeout=30000)
    assert page.evaluate("twinCache.get(partDraft).replay.milling_replay.events.length") == 0
    page.get_by_role("button", name="改用原始毛坯").click()
    expect(page.get_by_role("button", name="匯出目前三維剩料")).to_be_visible(timeout=30000)
    nc = page.evaluate("async () => (await nativeCall('post', partDraft)).nc").replace("G93\n", "G94\n", 1)
    page.locator("input[accept='.ngc,.nc,.mpf,.tap,.txt']").set_input_files(
        {"name": "bad.ngc", "mimeType": "text/plain", "buffer": nc.encode()}
    )
    expect(page.locator(".twin-body .error")).to_contain_text("line")
    expect(readout).to_have_count(0)
    page.get_by_role("button", name="回讀目前工件的 NC").click()
    expect(readout).to_be_visible(timeout=30000)
    fourth = json.loads((root / "examples/fourth-axis.part.json").read_text())
    for operation in fourth["operations"]:
        operation["job"]["post"] = "fanuc"
    page.evaluate("p => {cadTwinMode = true; openPart(p, 0, 'cad')}", fourth)
    expect(page.get_by_text("資料來源：已回讀 NC", exact=False)).to_be_visible(timeout=30000)
    page.get_by_label("模擬刀位").fill("1")
    expect(readout).to_contain_text(re.compile(r"\bA-?\d+\.\d{3}\b"))
    expect(readout).not_to_contain_text(re.compile(r"\bC-?\d+\.\d{3}\b"))
    sleeve = json.loads((root / "examples/sleeve.part.json").read_text())
    page.evaluate("p => {cadTwinMode = true; openPart(p, 0, 'cad')}", sleeve)
    expect(page.get_by_text("資料來源：已回讀 NC", exact=False)).to_be_visible(timeout=30000)
    expect(page.get_by_label("車銑剩料 Z 截面")).to_be_visible()
    expect(page.get_by_text("車銑圓柱毛坯", exact=False)).to_be_visible()
    expect(page.get_by_role("heading", name="目前刀位的車銑截面")).to_be_visible()
    turn_trace = page.evaluate("""() => {
      const replay = twinCache.get(partDraft).replay;
      const [step] = replay.chuck_replay.events[0];
      return [step, replay.plan.trace[step].nc_line];
    }""")
    seek = page.get_by_label("模擬刀位")
    section = page.locator(".twin-issues canvas")
    section_pixels = lambda: section.evaluate("c => c.toDataURL()")
    seek.fill("0")
    blank_pixels = section_pixels()
    seek.fill(str(turn_trace[0]))
    expect(readout).to_contain_text(f"NC {turn_trace[1]}")
    expect(page.locator(".twin-details")).to_contain_text("此條去料（目前／全程）")
    assert section_pixels() != blank_pixels, "turning should update the section at the first cut"
    seek.fill("0")
    assert section_pixels() == blank_pixels, "rewinding must restore the complete blank"
    seek.fill(str(turn_trace[0]))
    page.get_by_role("button", name="直接顯示此條刀路完成結果").click()
    assert int(seek.input_value()) >= turn_trace[0]
    step = page.evaluate("""() => {
      return twinCache.get(partDraft).plan.trace.findIndex(move => move.nc_line && Math.abs(move.q[4]) > 1);
    }""")
    assert step > 0
    page.get_by_label("模擬刀位").fill(str(step))
    expect(readout).to_contain_text(re.compile(r"\bC-?\d+\.\d{3}\b"))
    expect(readout).not_to_contain_text(re.compile(r"\bA-?\d+\.\d{3}\b"))
    page.get_by_label("模擬刀位").fill("0")
    expect(page.locator(".twin-details")).to_contain_text("T1 M6")

    reclamp = json.loads((root / "examples/sloped-plate.part.json").read_text())
    reclamp["operations"] = reclamp["operations"][:2]
    c, s = math.cos(math.radians(30)), math.sin(math.radians(30))
    reclamp["setups"].append(reclamp["setups"][0] | {
        "id":"angled", "wcs":55, "model_axes":[[1,0,0],[0,c,s],[0,-s,c]],
        "model_origin_mm":[0,-3*c-s,-3*s+c],
    })
    page.evaluate("p => {cadTwinMode = false; openPart(p, 0, 'cad')}", reclamp)
    tree.get_by_role("treeitem").filter(has_text="rest ·").click()
    expect(page.get_by_label("前刀剩料工序")).to_have_value("rough")
    page.get_by_label("刀路裝夾").select_option("angled")
    page.get_by_label("剩料承接方式").select_option("rebuild")
    page.get_by_label("來源毛坯底部 Z (mm)").fill("-6")
    page.get_by_label("網格邊長 (mm)").fill("3.5")
    page.get_by_role("button", name="重新計算刀路").click()
    expect(page.locator("#status")).to_contain_text("已計算 rest 的刀路", timeout=30000)
    saved = page.evaluate("partDraft.operations[1]")
    assert saved["stock_transfer"]["source_bottom_mm"] == -6
    assert saved["job"]["parameters"]["cell"] == 3.5
    out = page.evaluate("async () => (await nativeCall('plan', partDraft)).operations[1]")
    assert out["stock_bottom_mm"] < -6 and any(m["kind"] == "cut" for m in out["plan"]["moves"])

    arc = json.loads((root / "examples/arc.part.json").read_text())
    page.evaluate("""p => {
      const job = newMethod('rest_rough');
      const {model_axes,model_origin_mm} = p.setups[0];
      p.milling_stock = {kind:'milling_voxel_stock',version:1,model_axes,model_origin_mm,
        bounds_mm:[[10,10,-4],[13,13,0]],shape:[3,3,4],occupied:[0,36]};
      delete p.cad;
      p.operations = [{id:'rest_rough',tool:'T2',setup:'top',job}];
      cadTwinMode = false;
      openPart(p, 0, 'cad');
    }""", arc)
    tree.get_by_role("treeitem").filter(has_text="rest_rough ·").click()
    trim = page.get_by_label("剩料裁切來源")
    expect(trim).to_have_value("")
    trim.select_option("imported")
    page.get_by_role("button", name="重新計算刀路").click()
    expect(page.locator("#status")).to_contain_text("已計算 rest_rough 的刀路", timeout=30000)
    assert page.evaluate("partDraft.operations[0].voxel_rest")
    report = page.evaluate("async () => (await nativeCall('plan', partDraft)).operations[0].plan.voxel_rest")
    assert 0 < report["retained_passes"] < report["candidate_passes"]
    page.get_by_role("tab", name="數位雙生模擬").click()
    expect(page.get_by_text("已完成模擬", exact=False)).to_be_visible(timeout=60000)
    page.get_by_role("button", name="改用原始毛坯").click()
    assert page.evaluate("!partDraft.milling_stock && !partDraft.operations[0].voxel_rest")

    from test_parts import voxel_rest_project
    local = voxel_rest_project()
    local["operations"][0]["voxel_rest"] = True
    local["operations"].append(local["operations"][0] | {"id": "cleanup"})
    page.evaluate("p => { cadTwinMode = false; openPart(p, 0, 'cad'); }", local)
    tree.get_by_role("treeitem").filter(has_text="cleanup ·").click()
    expect(trim).to_have_value("imported")
    trim.select_option("in_process")
    page.get_by_role("button", name="重新計算刀路").click()
    expect(page.locator("#status")).to_contain_text("已計算 cleanup 的刀路", timeout=30000)
    expect(page.get_by_text("依三維剩料保留 0／28 段候選切削")).to_be_visible()
    assert page.evaluate("partDraft.operations[1].voxel_rest_source") == "in_process"
    stats = page.evaluate("async () => (await nativeCall('plan', partDraft)).operations[1].plan.voxel_rest")
    assert stats["source"] == "in_process" and stats["retained_passes"] == 0
    page.once("dialog",lambda dialog: dialog.accept())
    page.evaluate("() => {newStockPart(); openPart(partDraft,0,'cad'); selectTreeItem({kind:'op',index:0});}")
    assert page.evaluate("partDraft.material_id") == "6061-T6"
    rpm = page.locator('[data-param="spindle_rpm"]')
    expect(rpm).to_be_disabled()
    expect(rpm).not_to_have_value("")
    calculated = rpm.input_value()
    page.get_by_label("切削條件來源").select_option("manual")
    expect(rpm).to_have_value(calculated)
    rpm.fill("2400")
    page.get_by_role("button",name="重新計算刀路").click()
    expect(page.locator("#status")).to_contain_text("已計算 OP1 的刀路",timeout=30000)
    assert page.evaluate("partDraft.operations[0].manual_cutting && partDraft.operations[0].job.spindle_rpm===2400")
    assert not errors, errors
    browser.close()
