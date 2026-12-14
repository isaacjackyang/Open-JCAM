"""One empty workpiece keeps its machine and magazine through NC export."""
import json
import os
from pathlib import Path
from playwright.sync_api import expect, sync_playwright

root=Path(__file__).resolve().parents[1]
with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path=os.getenv("CHROMIUM"),args=["--no-sandbox"])
    page=browser.new_page(viewport={"width":1480,"height":980})
    page.set_default_timeout(60000)
    expect.set_options(timeout=60000)
    errors=[]
    page.on("pageerror",lambda e:errors.append(str(e)))
    page.context.set_offline(True)
    page.set_content((root/"dist/Open-JCAM-Setup.html").read_text())
    btn=lambda name:page.get_by_role("button",name=name,exact=True)
    def save(label):
        with page.expect_download() as f:
            btn(label).click()
        return Path(f.value.path()).read_bytes()
    btn("新增工件專案").click()
    page.get_by_label("工件專案名稱").fill("P-101 底板")
    page.get_by_label("專案機台").select_option("virtual-xyz")
    magazine={"kind":"tool_library","version":1,"name":"一號銑床刀庫",
              "tools":json.loads((root/"examples/sloped-plate.part.json").read_text())["tools"]}
    magazine["tools"][0]["id"]="EM4"
    page.get_by_label("匯入刀庫設定檔").set_input_files(
        {"name":"mill.tools.json","mimeType":"application/json","buffer":json.dumps(magazine).encode()})
    expect(page.locator("dialog[open]").get_by_label("專案刀庫")).to_have_value("imported")
    btn("建立並切換工件").click()
    expect(page.get_by_role("heading",name="P-101 底板")).to_be_visible()
    expect(btn("切削模擬")).to_be_disabled()
    draft=save("儲存工件專案")
    assert json.loads(draft)["operations"]==[]
    page.get_by_label("工件專案檔").set_input_files({"name":"P101.part.json","mimeType":"application/json","buffer":draft})
    expect(page.locator("#status")).to_contain_text("已開啟")
    btn("加工工序").click()
    btn("從工法庫加入工序").click()
    expect(page.get_by_label("刀路刀具")).to_have_value("EM4")
    expect(page.get_by_label("刀號",exact=True)).to_have_value("1")
    btn("加入零件工序").click()
    expect(btn("OP1")).to_be_visible()
    btn("加入工序").click()
    page.get_by_label("加入工序時的切削條件").select_option("manual")
    page.locator('[data-param="spindle_rpm"]').fill("2450")
    btn("加入零件工序").click()
    expect(btn("OP2")).to_be_visible()
    populated=save("儲存零件專案")
    part=json.loads(populated)
    assert not part["operations"][0].get("manual_cutting")
    assert part["operations"][1]["manual_cutting"]
    assert part["operations"][1]["job"]["spindle_rpm"] == 2450
    assert part["name"]=="P-101 底板" and part["tool_library_name"]=="一號銑床刀庫"
    assert part["tools"]==magazine["tools"] and [o["tool"] for o in part["operations"]]==["EM4","EM4"]
    btn("手動選刀").click()
    page.get_by_label("刀號",exact=True).fill("7")
    assert page.evaluate("partDraft.tools.length") == len(magazine["tools"])
    btn("套用刀具").click()
    expect(btn("套用刀具")).to_be_hidden()
    changed=json.loads(save("儲存零件專案"))
    assert changed["tools"][:-1]==magazine["tools"] and changed["tools"][-1]["slot"]==7
    assert changed["operations"][1]["manual_tool"] and changed["operations"][1]["tool"]=="T7"
    btn("切削模擬").click()
    expect(page.get_by_role("heading",name="工件切削模擬")).to_be_visible()
    expect(page.locator("#material-inspection canvas").first).to_be_visible(timeout=60000)
    btn("輸出 G code").click()
    expect(btn("回讀並匯出整件 NC")).to_be_enabled(timeout=60000)
    nc=save("回讀並匯出整件 NC").decode()
    assert "M2" in nc and "G1" in nc and "T7" in nc
    btn("工件與模型").click()
    page.once("dialog",lambda dialog:dialog.accept())
    page.get_by_label("工件專案檔").set_input_files({"name":"P101.part.json","mimeType":"application/json","buffer":populated})
    expect(page.locator("#status")).to_contain_text("已開啟 P101.part.json")
    assert page.evaluate("partDraft.operations[1].tool")=="EM4"
    expect(page.get_by_label("工件流程").get_by_role("button",name="工件與模型")).to_have_attribute("aria-current","step")
    btn("開啟斜面板範例").click()
    direction = page.get_by_label("切削方向", exact=True)
    direction.select_option("zigzag")
    page.get_by_label("折返方式", exact=True).select_option("retract")
    page.get_by_label("STEP 原生面").select_option("Face3")
    page.get_by_label("專案刀庫刀具").select_option("T3")
    btn("從選取幾何建立工序").click()
    expect(btn("OP3")).to_be_visible()
    bound=json.loads(save("儲存零件專案"))
    assert bound["operations"][2]["job"]["cut_direction"] == "zigzag"
    assert bound["operations"][2]["job"]["zigzag_retract"] is True
    assert bound["operations"][2]["faces"]==["Face3"] and bound["operations"][2]["tool"]=="T3"
    assert bound["operations"][2]["source_sha256"]==bound["cad"]["sha256"] and bound["tools"]==magazine["tools"]
    btn("工件與模型").click()
    page.get_by_label("STEP 原生面").select_option("Face3")
    if os.getenv("PROJECT_SCREENSHOT"):
        page.screenshot(path=os.getenv("PROJECT_SCREENSHOT"))
    assert not errors,errors
    browser.close()
print("Empty project, chosen tool set, multiple operations, simulation and checked NC passed.")
