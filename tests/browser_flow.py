"""Offline browser integration test. Set CHROMIUM to a Chromium executable or install Playwright Chromium."""
import os
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

root=Path(__file__).resolve().parents[1]
with sync_playwright() as pw:
    b=pw.chromium.launch(executable_path=os.environ.get("CHROMIUM"),args=["--no-sandbox","--use-angle=swiftshader","--enable-unsafe-swiftshader"])
    page=b.new_page(viewport={"width":1350,"height":880})
    errors=[]
    page.on("pageerror",lambda e:errors.append(str(e)))
    page.set_default_timeout(10000)
    page.context.set_offline(True)
    page.set_content((root/"dist/Open-JCAM-Setup.html").read_text())
    page.get_by_role("button",name="曲面精加工",exact=True).click()
    page.get_by_text("已完成曲面刀路與段內球刀包絡檢查。").wait_for()
    page.get_by_role("button",name="用此曲面產生五軸刀路").click()
    page.get_by_text("已產生曲面五軸刀路。").wait_for()
    page.get_by_role("button",name="載入雙曲率試件").click()
    page.get_by_text("104 個刀位 ·",exact=False).wait_for()
    cursor=page.get_by_label("五軸曲面採樣點")
    assert cursor.get_attribute("max")=="165"
    cursor.fill("30")
    assert "31 / 166" in page.locator(".track output").inner_text()
    if os.environ.get("ORIENTATION_SCREENSHOT"):
        page.evaluate("window.scrollTo(0,0)")
        page.screenshot(path=os.environ["ORIENTATION_SCREENSHOT"],full_page=True)
    page.get_by_text("五軸 NC 與回讀",exact=True).click()
    page.get_by_role("button",name="產生 LinuxCNC 草稿").click()
    page.get_by_text("1020 個 G93 進給段",exact=False).wait_for()
    with page.expect_download() as ac_file:
        page.get_by_role("button",name="下載已回讀 NC").click()
    nc_text=Path(ac_file.value.path()).read_text()
    area=page.get_by_label("LinuxCNC 程式（可編輯）")
    area.fill(nc_text.replace("G93","G94"))
    assert page.get_by_role("button",name="下載已回讀 NC").is_disabled()
    page.get_by_role("button",name="回讀 NC 文字").click()
    page.locator("#status.error").wait_for()
    page.locator('input[accept=".ngc,.nc,text/plain"]').set_input_files({"name":"part.ngc","mimeType":"text/plain","buffer":nc_text.encode()})
    page.get_by_text("1020 個 G93 進給段",exact=False).wait_for()
    page.get_by_role("button",name="從 NC 模擬剩料").click()
    page.get_by_text("移除 338.750 mm³ · 定位接觸 7 個 NC 段").wait_for()
    page.get_by_role("button",name="定位到 NC 行").click()
    assert area.evaluate("(e)=>e.value.slice(0,e.selectionStart).split('\\n').length")==111
    if os.environ.get("AC_NC_SCREENSHOT"):
        page.screenshot(path=os.environ["AC_NC_SCREENSHOT"],full_page=True)
    page.get_by_text("五軸 NC 與回讀",exact=True).click()
    with page.expect_download() as generated:
        page.get_by_role("button",name="儲存五軸曲面專案").click()
    page.get_by_label("相鄰採樣點最大轉角 (°)").fill("0.01")
    assert page.get_by_role("button",name="檢視轉台與三維剩料").is_disabled()
    page.get_by_role("button",name="產生五軸刀路",exact=True).click()
    page.locator("#status.error").wait_for()
    page.locator("#file").set_input_files(generated.value.path())
    page.get_by_text("104 個刀位 ·",exact=False).wait_for()
    page.get_by_role("button",name="檢視轉台與三維剩料").click()
    page.get_by_text("已求解 166 個刀位採樣點。").wait_for()
    page.get_by_role("button",name="計算三維剩料剖面").click()
    page.get_by_text("定位段接觸毛坯 3 處。",exact=False).wait_for()
    page.get_by_label("定位接觸刀位").select_option("13")
    page.get_by_role("button",name="顯示接觸段終點").click()
    assert int(page.get_by_label("軸路徑採樣點").input_value())<165
    page.get_by_role("button",name="曲面精加工",exact=True).click()
    page.get_by_role("button",name="切換至三軸銑削").click()
    page.locator('input[accept=".stl"]').set_input_files(str(root/"examples/crown.stl"))
    page.get_by_text("crown.stl ·",exact=False).wait_for()
    page.get_by_role("button",name="計算剩料與過切").click()
    page.get_by_text("取樣最大過切",exact=True).wait_for()
    if os.environ.get("SURFACE_SCREENSHOT"):
        page.evaluate("window.scrollTo(0,0)")
        page.screenshot(path=os.environ["SURFACE_SCREENSHOT"],full_page=True)
    page.locator("#post").select_option("grbl")
    with page.expect_download() as file:
        page.get_by_role("button",name="回讀並匯出 NC").click()
    assert file.value.suggested_filename.endswith(".nc")
    with page.expect_download() as file:
        page.get_by_role("button",name="儲存曲面專案").click()
    page.locator("#file").set_input_files(file.value.path())
    from test_model_import import binary_stl
    model=binary_stl([[[0,0,0],[1,0,.5],[0,1,.5]]])
    page.get_by_label("STL 長度單位").select_option("inch")
    page.locator('input[accept=".stl"]').set_input_files({"name":"units.stl","mimeType":"application/octet-stream","buffer":model})
    page.get_by_text("units.stl ·",exact=False).wait_for()
    with page.expect_download() as inch:
        page.get_by_role("button",name="儲存曲面專案").click()
    import json
    assert json.loads(Path(inch.value.path()).read_text())["triangles_mm"][0][1]==[25.4,0,12.7]
    page.locator('input[accept=".stl"]').set_input_files({"name":"broken.stl","mimeType":"application/octet-stream","buffer":model[:-2]})
    page.locator('#status.error').wait_for()
    assert page.get_by_text("units.stl ·",exact=False).is_visible()
    page.get_by_role("button",name="加工模擬",exact=True).click()
    page.get_by_text("536.560 mm³").wait_for()
    page.get_by_text("編輯毛坯、刀具及路徑").click()
    page.locator('input[accept=".dxf"]').set_input_files(str(root/"examples/slot.dxf"))
    page.get_by_text("已載入 1 條 DXF 中心線。").wait_for()
    page.get_by_role("button",name="計算刀路與剩料").click()
    page.get_by_text("536.560 mm³").wait_for()
    page.get_by_text("編輯毛坯、刀具及路徑").click()
    page.get_by_label("刀路播放方式").select_option("fast")
    page.get_by_role("button",name="下一條刀路").click()
    expect(page.get_by_label("查看刀路結果")).to_have_value("0")
    page.get_by_role("button",name="回到毛坯").click()
    expect(page.get_by_label("查看刀路結果")).to_have_value("stock")
    if os.environ.get("CAM_SCREENSHOT"):
        page.evaluate("window.scrollTo(0,0)")
        page.screenshot(path=os.environ["CAM_SCREENSHOT"],full_page=True)
    for dialect in ["siemens","fanuc","mitsubishi","linuxcnc","grbl"]:
        page.locator("#post").select_option(dialect)
        with page.expect_download() as dl:
            page.get_by_role("button",name="匯出 NC 草稿").click()
        assert dialect in dl.value.suggested_filename
    page.get_by_role("button",name="多軸運動",exact=True).click()
    page.get_by_role("button",name="載入五軸同動範例").click()
    page.get_by_text("已求解 46 個刀位採樣點。").wait_for()
    page.get_by_role("button",name="計算三維剩料剖面").click()
    page.get_by_text("移除 444.125",exact=False).wait_for()
    page.get_by_role("button",name="車銑交接",exact=True).click()
    page.get_by_role("button",name="載入 XYZC 車銑範例").click()
    page.get_by_text("已通過 19 個虛擬事件的交接檢查。").wait_for()
    assert page.locator(".turn-log tr").count()==20 and not errors
    page.set_viewport_size({"width":393,"height":820})
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    b.close()
print("ASCII/binary STL, mesh-to-A/C projection, save/reopen and contact navigation, surface NC readback, stock audit, DXF, all five posts, A/C solve, ball stock, XYZC event audit, and narrow viewport passed.")
