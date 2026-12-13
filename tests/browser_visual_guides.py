"""Exercise the orientation cube, offline setting diagrams and tool library."""
import json
import os
from pathlib import Path
from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM"), args=["--no-sandbox"])
    page = browser.new_page(viewport={"width": 1440, "height": 960})
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.context.set_offline(True)
    page.set_content((ROOT / "dist/Open-JCAM-Setup.html").read_text())
    button = lambda label: page.get_by_role("button", name=label, exact=True)
    cube = page.get_by_role("group", name="視角方塊")
    face = lambda label: cube.get_by_role("button", name=label, exact=True).first
    board = page.get_by_label("STEP 面與邊預覽")
    axes = page.get_by_role("img", name="座標軸方向：X、Y、Z")
    expect(axes).to_be_visible()
    assert axes.locator("text").all_text_contents() == ["X", "Y", "Z"]
    assert axes.evaluate("e => getComputedStyle(e).pointerEvents") == "none"
    def axis_labels():
        return axes.locator("text").evaluate_all("items => items.map(e => ['x','y'].map(k => Number(e.getAttribute(k))))")
    projection = page.get_by_role("combobox", name="投影", exact=True)
    expect(projection).to_have_value("orthographic")
    expect(page.get_by_label("STEP 視角")).to_have_value("iso")
    page.get_by_label("STEP 原生面").select_option("Face3")
    face("上面視角").click()
    expect(page.get_by_label("STEP 視角")).to_have_value("top")
    top_axes = axis_labels()
    assert top_axes[0][0] > 30 and abs(top_axes[0][1]) < 1e-6
    assert top_axes[1][1] < -30 and abs(top_axes[1][0]) < 1e-6
    top_z = axes.locator("path").nth(2).get_attribute("d")
    page.get_by_label("STEP 視角").select_option("bottom")
    assert axes.locator("path").nth(2).get_attribute("d") != top_z
    assert axis_labels()[1][1] > 30
    page.get_by_label("STEP 視角").select_option("top")
    top_image = board.evaluate("c=>c.toDataURL()")
    projection.select_option("perspective")
    assert axis_labels() == top_axes
    assert board.evaluate("c=>c.toDataURL()") != top_image
    expect(page.get_by_label("STEP 視角")).to_have_value("top")
    face("右上邊視角").click()
    expect(projection).to_have_value("perspective")
    face("上面視角").click()
    projection.select_option("orthographic")
    assert board.evaluate("c=>c.toDataURL()") == top_image
    expect(page.get_by_label("STEP 原生面")).to_have_values(["Face3"])
    face("右上邊視角").click()
    # The two adjacent face centres have equal projected areas at 45 degrees.
    def area(face_name):
        return face(face_name).evaluate("""p=>{
          const v=[...p.points];return Math.abs(v.reduce((sum,a,i)=>{
            const b=v[(i+1)%v.length];return sum+a.x*b.y-a.y*b.x;},0))/2;}""")
    assert abs(area("右面視角")-area("上面視角")) < .001
    edge_image = board.evaluate("c=>c.toDataURL()")
    assert edge_image != top_image
    edge_axes = axis_labels()
    face("視角向右旋轉 90°").click()
    assert axis_labels() != edge_axes
    assert board.evaluate("c=>c.toDataURL()") != edge_image
    face("視角向左旋轉 90°").click()
    assert axis_labels() == edge_axes
    assert board.evaluate("c=>c.toDataURL()") == edge_image
    expect(page.get_by_label("STEP 原生面")).to_have_values(["Face3"])
    face("上面視角").press("Enter")
    assert board.evaluate("c=>c.toDataURL()") == top_image
    if os.environ.get("CUBE_SCREENSHOT"):
        page.get_by_label("STEP 視角").select_option("iso")
        page.screenshot(path=os.environ["CUBE_SCREENSHOT"])
    advanced = page.locator(".ws-menu button").all_text_contents()
    for label in ["裝夾概覽","加工選項","刀庫與刀具","機台 M 碼","後處理與驗證",
                  "加工模擬","多軸運動","車銑交接","曲面精加工","曲面五軸","工法庫",
                  "加工工序","工件與模型","機台設定檔"]:
        if label in advanced:
            page.locator(".ws-more summary").click()
        page.locator("#workspace").get_by_role("button", name=label, exact=True).click()
        guide = page.locator("article .setting-guide").first
        guide.locator("summary").click()
        expect(guide.get_by_role("img")).to_be_visible()
    button("刀庫與刀具").click()
    button("編輯").first.click()
    dialog=page.get_by_role("dialog")
    dialog.get_by_label("刀柄外徑 mm").fill("16")
    dialog.get_by_label("刀柄長度 mm").fill("24")
    dialog.get_by_label("刀柄前端導角軸向長度 mm").fill("2")
    dialog.get_by_label("導角與刀軸夾角 °").fill("45")
    dialog.get_by_label("兩段直徑刀柄").check()
    dialog.get_by_label("前段小徑 mm").fill("8")
    dialog.get_by_label("前段長度（含導角）mm").fill("10")
    if os.getenv("HOLDER_STEP_SCREENSHOT"):
        dialog.locator("summary").click()
        dialog.screenshot(path=os.environ["HOLDER_STEP_SCREENSHOT"])
    button("儲存項目").click()
    expect(dialog).to_be_hidden()
    button("加工工序").click()
    page.get_by_text("整件刀庫", exact=True).click()
    button("帶入裝夾刀庫的刀柄尺寸").click()
    expect(page.locator("article").get_by_label("刀柄前端導角軸向長度 mm")).to_have_value("2")
    expect(page.locator("article").get_by_label("兩段直徑刀柄")).to_be_checked()
    expect(page.locator("article").get_by_label("前段小徑 mm")).to_have_value("8")
    button("儲存整件刀庫").click()
    expect(page.locator("article").get_by_label("刀柄前端導角軸向長度 mm")).to_be_hidden(timeout=30000)
    with page.expect_download(timeout=60000) as download:
        button("儲存零件專案").click()
    tool=json.loads(Path(download.value.path()).read_text())["tools"][0]
    assert tool["holder_chamfer_mm"] == 2 and tool["holder_chamfer_angle_deg"] == 45
    assert tool["holder_front_step"] == {"diameter_mm":8,"length_mm":10}
    page.get_by_text("整件刀庫",exact=True).click()
    page.locator("article").get_by_label("兩段直徑刀柄").uncheck()
    expect(page.locator("article").get_by_label("前段小徑 mm")).to_be_hidden()
    button("儲存整件刀庫").click()
    with page.expect_download(timeout=60000) as download:
        button("儲存零件專案").click()
    assert "holder_front_step" not in json.loads(Path(download.value.path()).read_text())["tools"][0]
    assert not errors, errors
    browser.close()
print("Cube faces, 45-degree edges, roll, geometry selection, 14 illustrated pages and tool transfer passed.")
