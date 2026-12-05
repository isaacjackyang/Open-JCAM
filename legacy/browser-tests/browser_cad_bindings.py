"""Hole, face, chamfer and concave profile operations created from picked CAD geometry in the offline workbench."""

import json
import os
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT), str(ROOT / "tests")]
from test_cad_bindings import CAD  # noqa: E402

with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM"), args=["--no-sandbox"])
    page = browser.new_page(viewport={"width": 1400, "height": 1000})
    page.set_default_timeout(30000)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.context.set_offline(True)
    page.set_content((ROOT / "dist/Open-JCAM-Setup.html").read_text())

    def btn(label):
        return page.get_by_role("button", name=label, exact=True)

    def save():
        with page.expect_download() as dl:
            btn("儲存零件專案").click()
        return json.loads(Path(dl.value.path()).read_bytes())

    def create(method, records, picks, depth=None):
        page.get_by_label("STEP 加工工法").select_option(method)
        if depth is not None:
            page.get_by_label("自裝夾 Z0 量至刀尖的深度 mm").fill(str(depth))
        page.get_by_label("STEP " + records).select_option(picks)
        btn("從選取幾何建立工序").click()

    page.evaluate(
        """([name,data])=>{const t=new DataTransfer();t.items.add(new File([data],name));document.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:t}));}""",
        ["bindings.cad.json", json.dumps(CAD)],
    )
    expect(page.get_by_role("heading", name="bindings.step")).to_be_visible()
    # Reaming takes the finished diameter from the picked circles and selects a matching reamer.
    page.get_by_label("STEP 加工工法").select_option("ream")
    expect(page.get_by_text("完成孔徑取自所選圓邊", exact=False)).to_be_visible()
    create("ream", "原生邊", ["H1", "H2"], depth=4)
    expect(btn("OP1")).to_be_visible()
    part = save()
    op = part["operations"][0]
    assert op["hole_edges"] == ["H1", "H2"] and op["job"]["parameters"]["hole_dia"] == 6, op
    assert next(t for t in part["tools"] if t["id"] == op["tool"])["diameter_mm"] == 6

    btn("從 STEP 模型加入工序").click()
    page.get_by_label("STEP 加工工法").select_option("face")
    expect(page.get_by_label("自裝夾 Z0 量至刀尖的深度 mm")).to_be_hidden()
    create("face", "原生面", ["Step"])
    expect(btn("OP2")).to_be_visible()
    face = save()["operations"][1]
    assert face["faces"] == ["Step"]
    p = face["job"]["parameters"]
    assert (p["length"], p["width"], p["depth"]) == (40, 30, 2), p

    btn("從 STEP 模型加入工序").click()
    create("chamfer", "原生邊", ["L1", "L2", "L3"])
    expect(btn("OP3")).to_be_visible()
    assert save()["operations"][2]["boundary_edges"] == ["L1", "L2", "L3"]

    btn("從 STEP 模型加入工序").click()
    create("poly_profile", "原生邊", ["L1", "L2", "L3", "L4", "L5", "L6"], depth=1)
    expect(btn("OP4")).to_be_visible()
    assert len(save()["operations"][3]["boundary_edges"]) == 6

    # A sloped face cannot be faced flat; the page explains it.
    btn("從 STEP 模型加入工序").click()
    create("face", "原生面", ["Slope"])
    expect(page.get_by_text("面銑只能選取垂直於裝夾 Z 軸的平面。")).to_be_visible()
    assert not errors, errors
    browser.close()
print("browser CAD bindings passed")
