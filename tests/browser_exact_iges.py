"""Select IGES curved faces, refine the surface and seek native B-rep stock."""

import json, os, subprocess
from workbench_host import host_command
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
from test_exact_stock import hole_finish_part, indexed_drill_part, rotary_slot_part, slot_part, thread_mill_part, v_cutter_part, ROOT

server = subprocess.Popen(
    host_command(),
    stdout=subprocess.PIPE,
    text=True,
)
try:
    url = server.stdout.readline().strip()
    with sync_playwright() as pw:
        browser = pw.chromium.launch(
            executable_path=os.getenv("CHROMIUM"), args=["--no-sandbox"]
        )
        page = browser.new_page()
        page.set_default_timeout(30000)
        expect.set_options(timeout=30000)
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(url)
        page.get_by_label("曲面離散弦差 mm").fill(".1")
        page.locator("#file").set_input_files(str(ROOT / "examples/open-cylinder.igs"))
        expect(page.get_by_text("條邊 · 匯入弦差 0.1 mm", exact=False)).to_be_visible()
        page.get_by_label("曲面離散弦差 mm").fill(".02")
        page.get_by_role("button", name="依弦差重新讀取曲面").click()
        expect(page.get_by_text("條邊 · 匯入弦差 0.02 mm", exact=False)).to_be_visible()
        page.get_by_label("IGES 加工工法").select_option("mesh_radial")
        page.get_by_label("IGES 原生面").select_option("Face1")
        page.get_by_role("button", name="從選取幾何建立工序").click()
        expect(page.get_by_label("零件名稱")).to_have_value("open-cylinder")
        with page.expect_download() as out:
            page.get_by_role("button", name="儲存零件專案").click()
        part = json.loads(Path(out.value.path()).read_bytes())
        assert part["cad"]["kind"] == "iges_topology" and part["operations"][0][
            "faces"
        ] == ["Face1"]
        # A known flat-ended slot with round ends has cut volume 32 + 4*pi.
        p = slot_part()
        p["name"] = "實體槽測試"
        page.locator("#file").set_input_files(
            {
                "name": "exact.part.json",
                "mimeType": "application/json",
                "buffer": json.dumps(p).encode(),
            }
        )
        expect(page.get_by_label("零件名稱")).to_have_value(p["name"])
        page.get_by_label("切削模擬模式", exact=True).select_option("exact")
        page.get_by_role("button", name="逐刀去料與清角檢查").click()
        expect(page.locator("#material-inspection")).to_contain_text("切除 0.0000 mm³")
        with page.expect_response(lambda r: r.url.endswith("/exact-stock")) as finished:
            page.get_by_role("button", name="完工", exact=True).click()
        expect(page.locator("#material-inspection")).to_contain_text("切除 44.5664 mm³")
        # The plunge and the horizontal sweep share a programmed path.
        faces = finished.value.json()["faces"]
        colors = {f["cut_index"]: f["rgb"] for f in faces}
        assert set(colors) == {-1, 0, 1} and colors[0] != colors[1]
        assert {f["pass_index"] for f in faces if f["cut_index"] >= 0} == {0}
        expect(page.get_by_label("實體顯示弦差 mm")).to_have_value("0.01")
        canvas = page.get_by_label("實體模擬 面與邊預覽")
        expect(canvas).to_be_visible()
        expect(canvas).to_have_attribute("width", "1600")
        page.get_by_role("button", name="回到毛坯").click()
        expect(page.locator("#material-inspection")).to_contain_text("切除 0.0000 mm³")
        # Start a virtual workpiece from the UI, with no input file.
        page.get_by_role("button", name="新建無模型零件").click()
        expect(page.get_by_label("零件名稱")).to_have_value("虛擬毛坯零件")
        page.get_by_label("毛坯長 X mm").fill("70")
        page.get_by_label("毛坯最小 X mm").fill("-12")
        page.get_by_role("button", name="套用虛擬毛坯").click()
        inspection = page.locator("#material-inspection")
        expect(inspection).to_contain_text("指定方料")
        page.get_by_label("模擬播放速度").select_option("0.25")
        page.get_by_role("button", name="下一條刀路").click()
        expect(inspection).to_contain_text("切削中")
        page.get_by_role("button", name="暫停切削").click()
        expect(page.get_by_role("button", name="繼續這條刀路")).to_be_enabled()
        page.get_by_label("模擬播放速度").select_option("4")
        page.get_by_role("button", name="繼續這條刀路").click()
        expect(inspection).to_contain_text("T1 · 已完成")
        expect(page.get_by_label("查看刀路結果")).to_have_value("0")
        page.get_by_label("刀路播放方式").select_option("fast")
        page.get_by_role("button", name="下一條刀路").click()
        expect(page.get_by_label("查看刀路結果")).to_have_value("1")
        page.get_by_role("button", name="上一條刀路").click()
        expect(page.get_by_label("查看刀路結果")).to_have_value("0")
        page.get_by_role("button", name="完工", exact=True).click()
        expect(inspection).not_to_contain_text("最近去料：尚未切削")
        with page.expect_download() as saved:
            page.get_by_role("button", name="儲存零件專案").click()
        document = Path(saved.value.path()).read_bytes()
        project = json.loads(document)
        assert "cad" not in project
        assert project["inspection_stock"]["min_mm"] == [-12, -15, -10]
        assert project["inspection_stock"]["max_mm"] == [58, 15, 0]
        page.locator("#file").set_input_files({
            "name": "virtual.part.json", "mimeType": "application/json", "buffer": document,
        })
        expect(page.get_by_text("已開啟 virtual.part.json", exact=True)).to_be_visible()
        expect(page.get_by_label("毛坯長 X mm")).to_have_value("70")
        page.get_by_label("切削模擬模式", exact=True).select_option("exact")
        page.get_by_role("button", name="逐刀去料與清角檢查").click()
        expect(inspection).to_contain_text("剩餘毛坯 21000.0000 mm³")
        page.get_by_label("實體模擬 視角").select_option("top")
        page.get_by_label("模擬播放速度").select_option("2")
        page.get_by_role("button", name="下一條刀路").click()
        expect(inspection).to_contain_text("切削中")
        expect(inspection).to_contain_text("T1 · 已完成")
        first_pass = inspection.get_by_text("切除 ", exact=False).text_content()
        expect(page.get_by_label("實體模擬 視角")).to_have_value("top")
        page.get_by_label("刀路播放方式").select_option("fast")
        page.get_by_role("button", name="下一條刀路").click()
        expect(page.get_by_label("查看刀路結果")).to_have_value("1")
        page.get_by_role("button", name="上一條刀路").click()
        expect(inspection).to_contain_text(first_pass)
        page.get_by_role("button", name="完工", exact=True).click()
        expect(inspection).to_contain_text("切除 562.2655 mm³")
        expect(inspection).to_contain_text("尚無 CAD 成品實體")
        expect(page.get_by_role("button", name="下一條刀路")).to_be_disabled()
        p = indexed_drill_part(90)
        p["name"] = "分度側鑽實體測試"
        page.locator("#file").set_input_files({
            "name": "indexed-exact.part.json", "mimeType": "application/json",
            "buffer": json.dumps(p).encode(),
        })
        expect(page.get_by_label("零件名稱")).to_have_value(p["name"])
        page.get_by_label("切削模擬模式", exact=True).select_option("exact")
        page.get_by_role("button", name="逐刀去料與清角檢查").click()
        expect(inspection).to_contain_text("切除 0.0000 mm³")
        page.get_by_label("刀路播放方式").select_option("fast")
        page.get_by_role("button", name="下一條刀路").click()
        expect(inspection).to_contain_text("切除 24.0271 mm³")
        page.get_by_role("button", name="回到毛坯").click()
        expect(inspection).to_contain_text("切除 0.0000 mm³")
        p = rotary_slot_part()
        p["name"] = "旋轉同動實體測試"
        page.locator("#file").set_input_files({
            "name": "rotary-exact.part.json", "mimeType": "application/json",
            "buffer": json.dumps(p).encode(),
        })
        expect(page.get_by_label("零件名稱")).to_have_value(p["name"])
        page.get_by_label("切削模擬模式", exact=True).select_option("exact")
        page.get_by_role("button", name="逐刀去料與清角檢查").click()
        expect(inspection).to_contain_text("切除範圍 0.0000–0.0000 mm³")
        page.get_by_label("同動實體掃掠公差 mm").fill("0.08")
        page.get_by_label("刀路播放方式").select_option("fast")
        with page.expect_response(lambda response: response.url.endswith("/exact-stock")
                                  and response.request.post_data_json.get("step", 0) > 0) as finished:
            page.get_by_role("button", name="下一條刀路").click()
        envelope = finished.value.json()["rotary_sweep"]
        low, high = envelope["removed_mm3_range"]
        assert 13 < low < high < 15 and envelope["error_mm"] <= .08
        expect(inspection).to_contain_text(f"切除範圍 {low:.4f}–{high:.4f} mm³")
        expect(inspection).to_contain_text("顯示保守剩料上界")
        page.get_by_role("button", name="回到毛坯").click()
        expect(inspection).to_contain_text("切除範圍 0.0000–0.0000 mm³")
        p = v_cutter_part()
        p["name"] = "V 刀刻字實體測試"
        page.locator("#file").set_input_files({
            "name": "engrave-exact.part.json", "mimeType": "application/json",
            "buffer": json.dumps(p).encode(),
        })
        expect(page.get_by_label("零件名稱")).to_have_value(p["name"])
        page.get_by_label("切削模擬模式", exact=True).select_option("exact")
        page.get_by_role("button", name="逐刀去料與清角檢查").click()
        expect(inspection).to_contain_text("切除 0.0000 mm³")
        page.get_by_label("刀路播放方式").select_option("fast")
        page.get_by_role("button", name="下一條刀路").click()
        expect(inspection).to_contain_text("切除 2.1309 mm³")
        expect(page.get_by_role("listbox", name="實體模擬 原生面")).to_contain_text("第 1 刀 · Cone")
        page.get_by_role("button", name="回到毛坯").click()
        expect(inspection).to_contain_text("切除 0.0000 mm³")
        p = thread_mill_part()
        p["name"] = "螺紋銑刀實體測試"
        sections = p["tools"][1].pop("thread_mill_sections")
        page.locator("#file").set_input_files({
            "name": "thread-exact.part.json", "mimeType": "application/json",
            "buffer": json.dumps(p).encode(),
        })
        expect(page.get_by_label("零件名稱")).to_have_value(p["name"])
        page.get_by_text("整件刀庫", exact=True).click()
        page.get_by_label("整件刀庫項目").select_option(index=1)
        page.get_by_text("螺紋銑刀切削剖面", exact=True).click()
        page.get_by_text("圖解 · 螺紋銑刀切削剖面", exact=True).click()
        expect(page.get_by_role("img", name="螺紋銑刀切削剖面", exact=False)).to_be_visible()
        labels = ("起點距刀尖 mm", "終點距刀尖 mm", "起點直徑 mm", "終點直徑 mm")
        for index, section in enumerate(sections):
            page.get_by_role("button", name="新增切削剖面段").click()
            for label, value in zip(labels, section.values()):
                page.get_by_label(label).nth(index).fill(str(value))
        second = page.get_by_label(labels[0]).nth(1)
        second.fill(".25")
        page.get_by_role("button", name="儲存整件刀庫").click()
        expect(page.locator("#status")).to_contain_text("剖面段須依序排列")
        second.fill(".35")
        page.get_by_role("button", name="新增切削剖面段").click()
        page.get_by_role("button", name="移除剖面段").last.click()
        page.get_by_role("button", name="儲存整件刀庫").click()
        expect(page.get_by_label("整件刀庫項目")).to_be_hidden()
        with page.expect_download() as saved:
            page.get_by_role("button", name="儲存零件專案").click()
        assert json.loads(Path(saved.value.path()).read_bytes())["tools"][1]["cutting_sections"] == sections
        page.get_by_label("切削模擬模式", exact=True).select_option("exact")
        page.get_by_role("button", name="逐刀去料與清角檢查").click()
        expect(inspection).to_contain_text("切除 0.0000 mm³")
        page.get_by_label("刀路播放方式").select_option("fast")
        page.get_by_role("button", name="下一條刀路").click()
        expect(inspection).to_contain_text("切除 40.1980 mm³")
        page.get_by_role("button", name="下一條刀路").click()
        expect(inspection).to_contain_text("切除 42.4158 mm³", timeout=60000)
        exact_faces = page.get_by_role("listbox", name="實體模擬 原生面")
        expect(exact_faces).to_contain_text("arc / 第 1 刀 · Cylinder")
        expect(exact_faces).to_contain_text("Thread / 第 1 刀 · Cone")
        p = hole_finish_part()
        p["name"] = "沉孔刀實體測試"
        page.locator("#file").set_input_files({
            "name": "counterbore-exact.part.json", "mimeType": "application/json",
            "buffer": json.dumps(p).encode(),
        })
        expect(page.get_by_label("零件名稱")).to_have_value(p["name"])
        page.get_by_text("整件刀庫", exact=True).click()
        page.get_by_label("整件刀庫項目").select_option(index=1)
        page.get_by_text("孔加工刀具切削剖面", exact=True).click()
        page.get_by_text("圖解 · 孔加工刀具切削剖面", exact=True).click()
        expect(page.get_by_role("img", name="孔加工刀具切削剖面", exact=False)).to_be_visible()
        expect(page.get_by_label("起點直徑 mm").first).to_have_value("4.5")
        page.get_by_label("切削模擬模式", exact=True).select_option("exact")
        page.get_by_role("button", name="逐刀去料與清角檢查").click()
        expect(inspection).to_contain_text("切除 0.0000 mm³")
        page.get_by_role("button", name="完工", exact=True).click()
        expect(inspection).to_contain_text("切除 119.2823 mm³")
        assert not errors, errors
        browser.close()
finally:
    server.terminate()
    server.wait(timeout=10)
print("IGES selection, CAD re-tessellation and exact stock playback with measured cutter profiles passed.")
