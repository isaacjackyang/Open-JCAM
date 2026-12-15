"""Guard project changes, asynchronous toolpath edits and the twin viewport."""

import os
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

root = Path(__file__).resolve().parents[1]
with sync_playwright() as pw:
    browser = pw.chromium.launch(
        executable_path=os.getenv("CHROMIUM"),
        args=["--no-sandbox", "--enable-unsafe-swiftshader", "--use-angle=swiftshader"],
    )
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.context.set_offline(True)
    page.set_content((root / "dist/Open-JCAM-Setup.html").read_text(encoding="utf-8"))
    button = lambda name: page.get_by_role("button", name=name, exact=True)
    tree = page.get_by_role("tree", name="加工特徵樹")
    expect(tree).to_be_visible()

    for width in (390, 768, 1100, 1366, 1440):
        page.set_viewport_size({"width": width, "height": 900})
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), width
        menu = page.locator(".ws-more").first
        menu.locator("summary").click()
        expect(menu.locator(".ws-menu")).to_be_in_viewport(ratio=1)
        page.keyboard.press("Escape")
        expect(menu.locator(".ws-menu")).to_be_hidden()

    # Finish a slow calculation after the user changes its inputs.
    tree.get_by_role("treeitem").filter(has_text="holes").click()
    safe = page.get_by_label("淨空距離 (mm)")
    original = page.evaluate("JSON.stringify(partDraft)")
    safe.fill("5")
    expect(button("放棄修改")).to_be_visible()
    page.evaluate("""() => {
        const plan = timedPlan;
        timedPlan = () => new Promise(resolve => {
            window.completePlan = () => { timedPlan = plan; resolve({trace: []}); };
        });
    }""")
    button("重新計算刀路").click()
    page.wait_for_function("!!window.completePlan")
    safe.fill("6")
    page.evaluate("completePlan()")
    expect(page.locator(".editor-feedback")).to_contain_text("專案已變更")
    expect(safe).to_have_value("6")
    assert page.evaluate("JSON.stringify(partDraft)") == original
    button("放棄修改").click()

    # A cancelled replacement preserves the draft. A confirmed one, even with
    # the same name and CAD hash, must not pick up the previous draft.
    button("＋ 新增刀路").click()
    project = root / "examples/sloped-plate.part.json"
    prompts = []
    def answer(dialog):
        prompts.append(dialog.message)
        if len(prompts) == 1:
            dialog.dismiss()
        else:
            dialog.accept()

    page.on("dialog", answer)
    with page.expect_event("dialog"):
        page.locator("#file").set_input_files(project)
    expect(tree.get_by_text("草稿")).to_be_visible()
    page.get_by_label("工件專案檔").set_input_files(project)
    expect(page.locator("#status")).to_contain_text("已開啟", timeout=30000)
    assert len(prompts) == 2 and all("尚未儲存" in message for message in prompts)
    expect(tree.get_by_text("草稿")).to_have_count(0)

    page.get_by_role("tab", name="數位雙生模擬").click()
    viewport = page.locator(".twin-viewport")
    expect(viewport).to_be_visible(timeout=60000)
    assert page.evaluate("""() => {
        const {stock} = twinCache.get(partDraft);
        return [stock.nx, stock.ny];
    }""") == [384, 288]
    expect(page.get_by_role("progressbar")).to_have_attribute("aria-valuenow", "100")
    for width in (390, 1100, 1440):
        page.set_viewport_size({"width": width, "height": 900})
        assert viewport.evaluate("""v => {
            const a = v.querySelector(".axis-canvas").getBoundingClientRect();
            const b = v.querySelector(".twin-hud").getBoundingClientRect();
            return a.x === b.x && a.y === b.y && a.width === b.width &&
                a.height === b.height && a.height <= innerHeight;
        }""")
    preset = page.get_by_label("實體模擬 視角")
    expect(preset).to_have_value("iso")
    preset.select_option("top")
    expect(preset).to_have_value("top")
    button("跳至完工").click()
    slider = page.get_by_label("模擬刀位")
    expect(slider).to_have_value(slider.get_attribute("max"))
    button("跳至起點").press("Space")
    expect(slider).to_have_value("0")
    button("切削模擬").click()
    expect(page.get_by_label("逐刀切削剩料圖")).to_have_attribute("width", "384", timeout=60000)
    # The first complete pass has one machined colour plus the untouched blank.
    page.get_by_label("查看刀路結果").select_option("0")
    assert page.get_by_label("逐刀切削剩料圖").evaluate("""c => {
        const pixels = c.getContext("2d").getImageData(0, 0, c.width, c.height);
        return new Set(new Uint32Array(pixels.data.buffer)).size <= 2;
    }""")
    button("完工").click()
    stock_map = page.get_by_label("逐刀切削剩料圖")
    final = stock_map.evaluate("c => c.toDataURL()")
    page.get_by_label("材料著色").select_option("tool")
    assert stock_map.evaluate("c => c.toDataURL()") != final
    page.get_by_label("材料著色").select_option("pass")
    button("回到毛坯").click()
    button("完工").click()
    assert stock_map.evaluate("c => c.toDataURL()") == final
    page.get_by_label("材料視角").select_option("solid")
    expect(page.locator("#material-inspection .cam-view canvas")).to_be_visible()
    button("回到毛坯").click()
    button("工件與模型").click()
    expect(page.get_by_label("STEP 原生面")).to_be_visible()
    assert not errors, errors
    browser.close()
