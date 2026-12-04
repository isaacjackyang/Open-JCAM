"""CAD measurement of picked faces and edges, and undo/redo of workpiece edits, in the offline workbench."""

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

    page.evaluate(
        """([name,data])=>{const t=new DataTransfer();t.items.add(new File([data],name));document.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:t}));}""",
        ["bindings.cad.json", json.dumps(CAD)],
    )
    expect(page.get_by_role("heading", name="bindings.step")).to_be_visible()

    toggle = page.get_by_label("量測", exact=True).first
    result = page.get_by_label("量測結果").first
    a = page.get_by_label("量測對象 A").first
    b = page.get_by_label("量測對象 B").first
    expect(a).to_be_hidden()
    toggle.check()
    expect(result).to_contain_text("點選模型上的面或邊")

    def rows():
        terms = result.locator("dt").all_inner_texts()
        values = result.locator("dd").all_inner_texts()
        return dict(zip(terms, values))

    # One circle reports its size and centre; two report the centre distance.
    a.select_option("edge:H1")
    expect(result).to_contain_text("直徑 mm")
    r = rows()
    assert r["直徑 mm"] == "6.000" and r["半徑 mm"] == "3.000", r
    b.select_option("edge:H2")
    expect(result).to_contain_text("圓心距 mm")
    r = rows()
    assert r["A · 直徑 mm"] == "6.000" and r["圓心距 mm"] == "20.000", r
    assert r["ΔX ΔY ΔZ"].split() == ["20.000", "0.000", "0.000"], r
    assert r["夾角 °"] == "0.000" and r["最短距離 mm"] == "14.000", r

    # Two perpendicular lines and two parallel planes.
    a.select_option("edge:L1")
    b.select_option("edge:L2")
    expect(result).to_contain_text("A · 邊長 mm")
    r = rows()
    assert r["A · 邊長 mm"] == "40.000" and r["B · 邊長 mm"] == "15.000" and r["夾角 °"] == "90.000", r
    assert r["最短距離 mm"] == "0.000", r
    a.select_option("face:Step")
    b.select_option("face:Top")
    expect(result).to_contain_text("平行面距離 mm")
    r = rows()
    assert r["A · 面積 mm²"] == "1200.000" and r["平行面距離 mm"] == "2.000", r
    assert r["夾角 °"] == "0.000", r
    # A circle against a plane: its centre's distance to that plane.
    b.select_option("edge:Deep")
    expect(result).to_contain_text("至 A 平面距離 mm")
    assert rows()["至 A 平面距離 mm"] == "3.000"

    # Clicking the model in measure mode picks a face point.
    btn("清除量測").click()
    expect(result).to_contain_text("點選模型上的面或邊")
    canvas = page.locator("canvas.axis-canvas").first
    box = canvas.bounding_box()
    canvas.click(position={"x": box["width"] / 2, "y": box["height"] / 2})
    expect(result).to_contain_text("點選位置")
    assert a.input_value().startswith(("face:", "edge:"))
    toggle.uncheck()
    expect(a).to_be_hidden()

    # Undo/redo of workpiece edits: create an operation, undo it, redo it.
    undo, redo = btn("復原"), btn("重做")
    page.get_by_label("STEP 加工工法").select_option("ream")
    page.get_by_label("自裝夾 Z0 量至刀尖的深度 mm").fill("4")
    page.get_by_label("STEP 原生邊").select_option(["H1", "H2"])
    btn("從選取幾何建立工序").click()
    expect(btn("OP1")).to_be_visible()
    expect(undo).to_be_enabled()
    expect(redo).to_be_disabled()
    undo.click()
    expect(btn("OP1")).to_have_count(0)
    expect(page.get_by_text("已復原上一個工件修改。")).to_be_visible()
    expect(redo).to_be_enabled()
    redo.click()
    expect(btn("OP1")).to_be_visible()
    # Keyboard shortcuts work outside text fields.
    page.locator("body").click(position={"x": 5, "y": 5})
    page.keyboard.press("Control+z")
    expect(btn("OP1")).to_have_count(0)
    page.keyboard.press("Control+y")
    expect(btn("OP1")).to_be_visible()
    undo.click()
    expect(btn("OP1")).to_have_count(0)
    # A new edit after undo clears the redo stack.
    expect(redo).to_be_enabled()
    expect(btn("rough")).to_be_visible()
    btn("移除選取工序").click()
    expect(btn("rough")).to_have_count(0)
    expect(redo).to_be_disabled()
    # Inside a text field Ctrl+Z stays with the browser.
    page.get_by_label("零件名稱").press("Control+z")
    expect(btn("rough")).to_have_count(0)
    page.locator("body").click(position={"x": 5, "y": 5})
    page.keyboard.press("Control+z")
    expect(btn("rough")).to_be_visible()
    # A rename that does not re-render is still its own history step.
    name = page.get_by_label("零件名稱")
    before = name.input_value()
    name.fill("改名後的零件")
    name.blur()
    expect(undo).to_be_enabled()
    undo.click()
    expect(page.get_by_label("零件名稱")).to_have_value(before)
    expect(btn("rough")).to_be_visible()
    redo.click()
    expect(page.get_by_label("零件名稱")).to_have_value("改名後的零件")
    expect(btn("rough")).to_be_visible()

    # Shortest distances reach interior points of edges and triangles, and crossings read 0.
    gaps = page.evaluate("""()=>{
      const tri=(id,t)=>({id,surface:"Part::GeomPlane",edges:[],triangles_mm:[t]});
      const cad={deflection_mm:0.05,faces:[tri("T",[[-1,-1,0],[1,-1,0],[0,1,0]]),tri("V",[[0,0,-1],[0.2,0,1],[-0.2,0,1]]),
        tri("U",[[-3,0,1],[3,0,1],[0,0.5,3]])],
        edges:[{id:"E",curve:"Part::GeomLine",points_mm:[[-2,0,1],[2,0,1]]}]};
      const row=(a,b)=>Object.fromEntries(measureRows(cad,[a,b]))["最短距離 mm"];
      return [row({kind:"edge",id:"E"},{kind:"face",id:"T"}),row({kind:"face",id:"T"},{kind:"face",id:"V"}),
        row({kind:"face",id:"T"},{kind:"face",id:"U"})];
    }""")
    # Triangle U is lowest along an edge at Z1 whose end vertices lie outside T; only the edge interior is 1 mm away.
    assert gaps == ["1.000", "0.000", "1.000"], gaps
    assert not errors, errors
    browser.close()
print("browser CAD measure passed")
