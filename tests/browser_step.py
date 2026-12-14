"""Native STEP upload, depth-tested CAD picking and checked NC through the shipped UI."""

import hashlib
import json
import math
import os
import subprocess
from workbench_host import host_command
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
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
        page = browser.new_page(viewport={"width": 1400, "height": 1000})
        page.set_default_timeout(60000)
        expect.set_options(timeout=60000)
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(url)

        def btn(label):
            return page.get_by_role("button", name=label, exact=True)

        def top():
            page.get_by_label("STEP 視角").select_option("top")

        def pick_top(x, y, center, span):
            canvas = page.get_by_label("STEP 面與邊預覽")
            bounds = canvas.bounding_box()
            width, height = canvas.evaluate("c=>[c.width,c.height]")
            scale = (height - 32) / span
            canvas.click(
                position={
                    "x": bounds["width"] * (width/2 + (x - center[0]) * scale) / width,
                    "y": bounds["height"] * (height/2 - (y - center[1]) * scale) / height,
                }
            )

        def save():
            with page.expect_download() as dl:
                btn("儲存零件專案").click()
            return json.loads(Path(dl.value.path()).read_bytes())

        path = ROOT / "examples/drill-plate.step"
        # A real DataTransfer/File follows the same drop path as the desktop.
        page.evaluate(
            """([name,data])=>{const t=new DataTransfer();t.items.add(new File([new Uint8Array(data)],name));document.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:t}));}""",
            [path.name, list(path.read_bytes())],
        )
        expect(page.get_by_role("heading", name=path.name)).to_be_visible()
        page.get_by_label("STEP 加工工法").select_option("drill")
        expect(page.get_by_label("切削方向", exact=True)).to_have_count(0)
        page.get_by_label("自裝夾 Z0 量至刀尖的深度 mm").fill("2.5")
        top()
        projection = page.get_by_role("combobox", name="投影", exact=True)
        projection.select_option("perspective")
        span = math.sqrt(24**2 + 16**2 + 5**2)
        distance = span / (2 * math.tan(math.radians(20)))
        for x in (18, 30):
            # The hole rims are 2.5 mm nearer than the plate centre.
            projected_x = 22 + (x - 22) * distance / (distance - 2.5)
            pick_top(projected_x, 28, (22, 28), span)
        projection.select_option("orthographic")
        edges = page.get_by_label("STEP 原生邊")
        assert edges.evaluate("s=>[...s.selectedOptions].map(x=>x.value)") == [
            "Edge10",
            "Edge11",
        ]
        btn("從選取幾何建立工序").click()
        expect(page.get_by_label("零件名稱")).to_have_value("drill-plate")
        btn("驗證整件").click()
        export = btn("回讀並匯出整件 NC")
        expect(export).to_be_enabled()
        with page.expect_download() as dl:
            export.click()
        code = Path(dl.value.path()).read_text()
        assert "X6.0000000 Y8.0000000" in code and "X18.0000000 Y8.0000000" in code
        btn("估算加工時間").click()
        expect(page.locator("#part-time")).to_contain_text("已知時間小計")
        page.get_by_text("零件機台與後處理", exact=True).click()
        page.get_by_text("機台動作時間（秒）", exact=True).click()
        for key, val in [("每次換刀", "8"), ("主軸啟動", "2"), ("主軸停止", "1")]:
            page.get_by_label(key, exact=True).fill(val)
        btn("套用時間設定並估算").click()
        expect(page.locator("#part-time")).to_contain_text("預估整件週期")
        part = save()
        assert len(part["operations"]) == 1 and part["operations"][0]["hole_edges"] == [
            "Edge10",
            "Edge11",
        ]
        assert part["cad"]["sha256"] == hashlib.sha256(path.read_bytes()).hexdigest()
        # Reject malformed files without replacing the saved project.
        page.locator("#file").set_input_files(
            {"name": "invalid.stp", "mimeType": "text/plain", "buffer": b"broken"}
        )
        expect(page.locator("#status")).to_contain_text("匯入失敗")
        assert save() == part
        # Add a pocket to the same part from four clicked edges and one circular island.
        btn("從 STEP 模型加入工序").click()
        page.get_by_label("STEP 加工工法").select_option("poly_pocket")
        page.get_by_label("切削方向", exact=True).select_option("zigzag")
        page.get_by_label("自裝夾 Z0 量至刀尖的深度 mm").fill("1")
        top()
        span = math.sqrt(24**2 + 16**2 + 5**2)
        for x, y in [(10, 28), (22, 20), (34, 28), (22, 36)]:
            pick_top(x, y, (22, 28), span)
        btn("新增島邊界").click()
        top()
        pick_top(18, 28, (22, 28), span)
        btn("從選取幾何建立工序").click()
        expect(btn("OP2")).to_be_visible(timeout=30000)
        pocket = save()["operations"][1]
        assert pocket["job"]["cut_direction"] == "zigzag"
        assert set(pocket["boundary_edges"]) == {"Edge4", "Edge6", "Edge8", "Edge9"}
        assert pocket["island_edges"] == [["Edge10"]]
        model = ROOT / "examples/sloped-plate.step"
        page.locator("#file").set_input_files(str(model))
        expect(page.get_by_role("heading", name=model.name)).to_be_visible()
        top()
        projection.select_option("perspective")
        pick_top(16, 12, (16, 12), math.sqrt(32**2 + 24**2 + 8**2))
        assert page.get_by_label("STEP 原生面").input_value() == "Face3"
        # Access the underside after changing camera direction; no rear-face click-through.
        page.get_by_label("STEP 視角").select_option("bottom")
        pick_top(16, 12, (16, 12), 41)
        assert page.get_by_label("STEP 原生面").evaluate(
            "s=>[...s.selectedOptions].map(x=>x.value)"
        ) == ["Face1", "Face3"]
        pick_top(16, 12, (16, 12), 41)
        top()
        btn("從選取幾何建立工序").click()
        expect(page.get_by_label("零件名稱")).to_have_value("sloped-plate")
        milled = save()
        tool = milled["tools"][0]
        assert tool["role"] == "ball" and tool["slot"] == 1
        assert milled["operations"][0]["tool"] == tool["id"]
        btn("驗證整件").click()
        try:
            # Full surface sweeps in the offline WASM worker can exceed a minute.
            expect(export).to_be_enabled(timeout=180000)
        except AssertionError:
            print(
                page.locator("[role=status]").all_text_contents(),
                page.locator("#content section button").all_text_contents(),
            )
            raise
        assert milled["operations"][0]["faces"] == ["Face3"]
        if os.getenv("STEP_SCREENSHOT"):
            page.get_by_label("STEP 面與邊預覽").scroll_into_view_if_needed()
            page.screenshot(path=os.getenv("STEP_SCREENSHOT"))
        page.locator("#file").set_input_files(str(path))
        expect(page.get_by_role("heading", name=path.name)).to_be_visible()
        btn("以此版本更新目前零件模型").click()
        expect(page.get_by_text("須重新選面／邊", exact=False).first).to_be_visible()
        btn("驗證整件").click()
        expect(
            page.get_by_text(
                "CAD reference belongs to another revision", exact=False
            ).first
        ).to_be_visible()
        expect(export).to_be_disabled()
        assert not errors, errors
        browser.close()
finally:
    server.terminate()
    server.wait(timeout=10)
print(
    "Verified native STEP drop, face/edge clicks, drill centres, NC export, failed import and stale revisions."
)
