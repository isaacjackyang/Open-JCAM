"""Create a lathe project and verify stock, controller changes and exports in WASM."""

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
    page.set_default_timeout(25000)
    button("B 車床").click()
    button("新增工件專案").click()
    expect(page.locator("dialog[open] select").first).to_have_value("virtual-xz")
    page.get_by_label("工件專案名稱").fill("Lathe")
    button("建立並切換工件").click()
    expect(page.locator(".lathe")).to_be_visible()
    # Test all supported method defaults, including XZC slots with a single centre pass.
    problems = page.evaluate("""async () => {
      const problems=[]; let count=0;
      for (const arch of ['xz','xzc','xyzc']){
        const part=structuredClone(partDraft);
        const profile=checkProfile(newProfile(arch));
        assignMachine(part,profile);
        if(arch!=='xz')part.tools=structuredClone(CAM_SLEEVE.tools);
        virtualLatheBodies(part,true);
        for (const [key] of treeMethodChoices(part)){
          const job=newMethod(key),op={id:'TEST',tool:treeTools(part,key)[0].id,setup:'top',job};
          part.operations=[op];
          latheDefaults(part,op);count++;
          try {await nativeCall('post',part);}
          catch(e){problems.push([arch,key,e.message.slice(0,90)]);}
        }
      }
      return [count,problems];
    }""")
    assert problems == [38, []], problems
    for width in [390, 1440]:
        page.set_viewport_size({"width":width,"height":900})
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), width
    page.get_by_label("夾持長度", exact=True).fill("25")
    button("加入輪廓工序").click()
    expect(page.locator(".lathe .error")).to_contain_text("深度")
    page.get_by_label("夾持長度", exact=True).fill("8")
    button("加入輪廓工序").click()
    page.wait_for_function("partDraft.operations.length===1")
    assert page.evaluate("partDraft.machine.turn_blank.grip_mm===8")
    page.get_by_role("tab", name="數位雙生模擬").click()
    expect(page.locator(".twin-viewport")).to_be_visible(timeout=30000)
    expect(page.get_by_label("實體模擬 視角")).to_have_value("lathe")
    for text in ("已回讀 NC", "jcamJaw3", "取樣體素去料"):
        expect(page.locator(".cad-inspector")).to_contain_text(text)
    page.get_by_label("主軸慢轉示意（非實際相位）").check()
    page.get_by_label("模擬刀位").fill("8")
    button("跳至完工").click()
    slider = page.get_by_label("模擬刀位")
    expect(slider).to_have_value(slider.get_attribute("max"))
    button("工件與模型").click()
    page.get_by_label("輪廓來源").select_option("OP1")
    page.locator(".lathe-point").last.locator("input").last.fill("20")
    button("更新輪廓工序").click()
    page.wait_for_function("partDraft.operations[0].job.parameters.profile.at(-1)[1]===10")
    assert page.evaluate("partDraft.operations.length===1")
    assert page.evaluate("""() => {
        const setup=partDraft.setups[0];
        const cad={edges:[{id:"a",points_mm:[[9,0,-5],[9,0,0]]},
                          {id:"b",points_mm:[[9,0,-5],[11,0,-8]]}]};
        return JSON.stringify(latheProfile(cad,setup,["a","b"])) === "[[0,9],[5,9],[8,11]]";
    }""")
    page.on("dialog", lambda d: d.accept())
    for model, filename in [("xzc","xzc-sleeve.part.json"), ("xyzc","sleeve.part.json")]:
        page.get_by_label("工件專案檔").set_input_files(root / "examples" / filename)
        page.wait_for_function("model=>partDraft.machine.model===model", arg=model)
        button("輸出 G code").click()
        for dialect in ("siemens", "fanuc", "mitsubishi", "linuxcnc"):
            page.get_by_label("虛擬後處理").select_option(dialect)
            export = button("回讀並匯出整件 NC")
            expect(export).to_be_enabled(timeout=25000)
            with page.expect_download() as data:
                export.click()
            code = Path(data.value.path()).read_text()
            assert ("JCAM_WAIT" in code) == (dialect != "linuxcnc")
            assert (" Y" in code) == (model == "xyzc")
            assert " C" in code
        button("工件與模型").click()
    assert not errors, errors
    browser.close()
