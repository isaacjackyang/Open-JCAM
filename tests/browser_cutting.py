"""Operate materials, boundaries, leads and reversible removal in the offline workbench."""

import json, os
from pathlib import Path
from playwright.sync_api import expect, sync_playwright
from axiscam import methods
from test_engine import fixture, ROOT

with sync_playwright() as pw:
    browser = pw.chromium.launch(
        executable_path=os.getenv("CHROMIUM"), args=["--no-sandbox"]
    )
    page = browser.new_page()
    page.set_default_timeout(18000)
    page.context.set_offline(True)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.set_content((ROOT / "dist/Open-JCAM-Setup.html").read_text())
    btn = lambda name: page.get_by_role("button", name=name, exact=True)
    get = page.get_by_label

    def load(p):
        page.locator("#file").set_input_files(
            {
                "name": "inspection.part.json",
                "mimeType": "application/json",
                "buffer": json.dumps(p).encode(),
            }
        )
        expect(get("零件名稱")).to_have_value(p["name"])

    def save():
        with page.expect_download() as d:
            btn("儲存零件專案").click()
        return json.loads(Path(d.value.path()).read_text())

    btn("加工工序").click()
    p = fixture("arc.part.json")
    p["operations"][0]["job"] = methods.example("face")
    p["operations"][0]["job"]["parameters"].update(width=8, length=20, depth=1)
    p["name"] = "條件測試"
    load(p)
    page.get_by_text("工件材料與切削條件 · 工序自訂", exact=True).click()
    get("工件材料類別").select_option("al")
    get("材料牌號與供料狀態").select_option("7075-T6")
    expect(page.locator("details[open] output").first).to_contain_text("6000 rpm")
    get("整件加工速度檔位", exact=True).select_option("low")
    expect(page.locator("details[open] output").first).to_contain_text("4500 rpm")
    expect(get("主軸上限 rpm", exact=True)).to_have_value("6000")
    get("整件加工速度檔位", exact=True).select_option("high")
    btn("套用材料與切削條件").click()
    expect(page.get_by_text("工件材料與切削條件 · 7075-T6", exact=True)).to_be_visible()
    page.get_by_text("零件機台與後處理", exact=True).click()
    page.get_by_text("此零件的機台上限", exact=True).click()
    get("機台配置", exact=True).select_option("high_speed")
    expect(get("主軸上限 rpm", exact=True)).to_have_value("12000")
    get("主軸上限 rpm", exact=True).fill("8000")
    btn("套用零件機台上限").click()
    expect(btn("套用零件機台上限")).to_be_hidden()
    page.get_by_text("工件材料與切削條件 · 7075-T6", exact=True).click()
    expect(page.locator("details[open] output").first).to_contain_text("8000 rpm")
    page.get_by_text("零件機台與後處理", exact=True).click()
    page.get_by_text("此零件的機台上限", exact=True).click()
    get("機台配置", exact=True).select_option("compact")
    expect(get("切削進給上限 mm/min", exact=True)).to_have_value("800")
    btn("套用零件機台上限").click()
    expect(btn("套用零件機台上限")).to_be_hidden()
    page.get_by_text("工件材料與切削條件 · 7075-T6", exact=True).click()
    expect(page.locator("details[open] output").first).to_contain_text("3000 rpm")
    get("工件材料類別").select_option("carbon")
    get("材料牌號與供料狀態").select_option("JIS S45C 退火")
    btn("套用材料與切削條件").click()
    expect(
        page.get_by_text("工件材料與切削條件 · JIS S45C 退火", exact=True)
    ).to_be_visible()
    page.get_by_text("工序切削參數與機台動作", exact=True).click()
    expect(get("主軸轉速 (rpm)", exact=True)).to_have_value("3000")
    expect(get("主軸轉速 (rpm)", exact=True)).to_be_disabled()
    page.get_by_text("限制加工範圍", exact=True).click()
    get("保留加工側").select_option("left")
    for x, y in [(15, 0), (15, 10)]:
        get("邊界點 X mm").fill(str(x))
        get("邊界點 Y mm").fill(str(y))
        btn("加入座標點").click()
    btn("預覽限制刀路").click()
    expect(page.locator("#machining-region")).to_contain_text("綠線為限制後")
    btn("套用加工範圍").click()
    expect(page.get_by_text("限制加工範圍 · 已套用", exact=True)).to_be_visible()
    record = save()
    assert record["speed_level"] == "high"
    assert (
        record["machine"]["max_spindle_rpm"] == 3000
        and record["machine"]["max_cutting_feed_mm_min"] == 800
    )
    op = record["operations"][0]
    assert op["machining_region"]["points_mm"] == [[15, 0], [15, 10]]
    record["name"] = "重開條件"
    load(record)
    page.get_by_text("限制加工範圍 · 已套用", exact=True).click()
    btn("移除加工限制").click()
    page.get_by_text("下刀、進刀與退刀", exact=True).click()
    get("進刀方式", exact=True).select_option("arc")
    get("退刀方式", exact=True).select_option("line")
    get("下刀方式", exact=True).select_option("helix")
    btn("套用進退刀與下刀").click()
    expect(page.get_by_text("下刀、進刀與退刀 · 已自訂", exact=True)).to_be_visible()
    assert save()["operations"][0]["links"]["plunge"]["mode"] == "helix"
    plate = fixture("sloped-plate.part.json")
    plate["inspection_stock"] = {
        "min_mm": [0, 0, -6],
        "max_mm": [32, 24, 0],
        "pitch_mm": 0.6,
    }
    load(plate)
    btn("逐刀去料與清角檢查").click()
    select_path = get("查看刀路結果")
    expect(select_path).to_be_visible()
    canvas = get("逐刀切削剩料圖")
    snapshot = lambda: canvas.evaluate("c=>c.toDataURL()")
    blank = snapshot()
    get("刀路播放方式").select_option("fast")
    middle = str((select_path.locator("option").count() - 1) // 2)
    select_path.select_option(middle)
    mid = snapshot()
    btn("完工").click()
    end = snapshot()
    assert len({blank, mid, end}) == 3
    colors = canvas.evaluate(
        "c=>new Set(new Uint32Array(c.getContext('2d').getImageData(0,0,c.width,c.height).data.buffer)).size"
    )
    assert colors > 5
    select_path.select_option(middle)
    assert snapshot() == mid
    btn("回到毛坯").click()
    assert snapshot() == blank
    get("材料著色").select_option("deviation")
    btn("定位最大殘料").click()
    expect(page.locator("#material-inspection")).to_contain_text("差值")
    # The same geometry pickers can define a restriction on the active machining strategy.
    page.get_by_text("限制加工範圍", exact=True).click()
    region = page.locator("#machining-region")
    get("限制邊界來源").select_option("faces")
    region.get_by_label("STEP 原生面").select_option("Face3")
    btn("預覽限制刀路").click()
    expect(region).to_contain_text("綠線為限制後")
    get("限制邊界來源").select_option("edges")
    ids = next(f["edges"] for f in plate["cad"]["faces"] if f["id"] == "Face3")
    region.get_by_label("STEP 原生邊").select_option(ids)
    btn("預覽限制刀路").click()
    expect(region).to_contain_text("綠線為限制後")
    page.locator(".ws-more summary").click()
    btn("工法庫").click()
    page.get_by_text("依材料帶入工法起始值", exact=True).click()
    get("試算加工速度檔位", exact=True).select_option("low")
    page.get_by_text("這份工法檔的試算機台", exact=True).click()
    get("試算機台配置", exact=True).select_option("compact")
    get("試算材料牌號").select_option("CFRP 編織碳纖維／環氧層壓板")
    btn("將試算值帶入工法").click()
    expect(page.locator("details[open] output").last).to_contain_text("2250 rpm")
    with page.expect_download() as d:
        btn("儲存工法專案").click()
    saved = Path(d.value.path()).read_bytes()
    old_form = get("試算加工速度檔位", exact=True).element_handle()
    assert json.loads(saved)["cutting_setup"]["speed_level"] == "low"
    page.locator("#file").set_input_files(
        {"name": "gear.method.json", "mimeType": "application/json", "buffer": saved}
    )
    page.wait_for_function("old => !old.isConnected", arg=old_form)
    page.get_by_text("依材料帶入工法起始值", exact=True).click()
    expect(get("試算加工速度檔位", exact=True)).to_have_value("low")
    expect(get("試算主軸上限 rpm", exact=True)).to_have_value("3000")
    get("試算加工速度檔位", exact=True).select_option("normal")
    page.get_by_text("這份工法檔的試算機台", exact=True).click()
    get("試算機台配置", exact=True).select_option("high_speed")
    get("試算材料牌號").select_option("FR-4 玻纖／環氧層壓板（無銅箔）")
    btn("將試算值帶入工法").click()
    expect(page.locator("details[open] output").last).to_contain_text("FR-4")
    get("試算材料牌號").select_option("JIS S45C 退火")
    get("試算刀具直徑 mm").fill("8")
    btn("將試算值帶入工法").click()
    expect(page.locator("details[open] output").last).to_contain_text("4177 rpm")
    page.get_by_text("編輯加工參數與幾何", exact=True).click()
    expect(get("主軸轉速 (rpm)", exact=True)).to_have_value("4177")
    assert not errors, errors
    browser.close()
print(
    "Offline material selection, feed readout, region editing, leads and reversible pass colours passed."
)
