"""Profile dimensions must survive manual selection, library matching and export."""
import json
import os
from pathlib import Path
from playwright.sync_api import expect, sync_playwright

root = Path(__file__).resolve().parents[1]
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM"), args=["--no-sandbox"])
    page = browser.new_page(viewport={"width":1440,"height":990})
    page.set_default_timeout(12000)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.context.set_offline(True)
    page.set_content((root/"dist/Open-JCAM-Setup.html").read_text(encoding="utf-8"))

    def button(name):
        return page.get_by_role("button", name=name, exact=True)

    def field(name):
        return page.get_by_label(name, exact=True).filter(visible=True)

    button("工法庫").click()
    for key, role, dims, params in [
        ("slot","bull",{"刀尖圓角 R (mm)":".5"},{"corner_radius_mm":.5}),
        ("t_slot","t_slot",{"刀頸直徑 (mm)":"1.8","刀頭軸向厚度 (mm)":"1.6"},{"neck":1.8,"head_h":1.6}),
        ("engrave","v",{"刀具夾角 (°)":"60","刀尖 R (mm，0 為尖端)":"0"},{"angle":60,"tip_radius_mm":0}),
    ]:
        field("加工工法").select_option(key)
        field("刀型").select_option(role)
        field("選擇直徑").select_option("4")
        field("刀號").fill("17")
        for name, value in dims.items():
            field(name).fill(value)
        if role=="bull":
            field("刀尖圓角 R (mm)").fill("2")
            expect(button("計算工法刀路")).to_be_disabled()
            field("刀尖圓角 R (mm)").fill(".5")
        for _ in range(2 if role=="v" else 1):
            expect(page.locator(".tool-selector canvas")).to_be_visible()
            button("計算工法刀路").click()
            expect(button("下載刀位")).to_be_enabled()
            with page.expect_download() as output:
                button("儲存工法專案").click()
            job=json.loads(Path(output.value.path()).read_bytes())
            assert job["tool_selection"]["slot"]==17 and job["method"]==key
            assert all(job["parameters"][k]==v for k,v in params.items()), job
            if role=="v":
                field("刀尖 R (mm，0 為尖端)").fill(".25")
                params["tip_radius_mm"]=.25
    page.evaluate("""() => {
      const base=partDraft.tools[0];
      for(const [slot,role,props] of [[21,"bull",{corner_radius_mm:.6}],
        [22,"t_slot",{neck_diameter_mm:2.1,head_thickness_mm:1.5}],
        [23,"v",{v_angle_deg:60,tip_radius_mm:.15}]]){
        partDraft.tools.push({...base,id:'C'+slot,slot,role,...props});
      }
      checkToolLibrary(partDraft.tools);
    }""")
    for key,slot,name,value in [("slot",21,"刀尖圓角 R (mm)","0.6"),
                                ("t_slot",22,"刀頭軸向厚度 (mm)","1.5"),
                                ("engrave",23,"刀尖 R (mm，0 為尖端)","0.15")]:
        field("加工工法").select_option(key)
        button("自動對應").click()
        field("刀路刀具").select_option("C"+str(slot))
        expect(field("刀號")).to_have_value(str(slot))
        expect(field(name)).to_have_value(value)
        expect(field(name)).not_to_be_editable()
    page.evaluate("() => openPart(structuredClone(partDraft),0,'operations')")
    for slot,name,new_value in [(21,"刀尖圓角 R (mm)","0.55"),(22,"刀頸直徑 (mm)","1.9"),
                                (23,"刀尖 R (mm，0 為尖端)","0")]:
        page.get_by_text("整件刀庫",exact=True).click()
        field("整件刀庫項目").select_option(label="C"+str(slot))
        field(name).fill(new_value)
        button("儲存整件刀庫").click()
        expect(page.get_by_label("整件刀庫項目")).to_be_hidden(timeout=12000)
    page.get_by_text("整件刀庫",exact=True).click()
    with page.expect_download() as saved:
        button("匯出專案刀庫").click()
    library=Path(saved.value.path()).read_bytes()
    records={t["slot"]:t for t in json.loads(library)["tools"]}
    assert records[21]["corner_radius_mm"]==.55 and records[22]["neck_diameter_mm"]==1.9
    assert records[23]["tip_radius_mm"]==0 and records[23]["v_angle_deg"]==60
    button("新增工件專案").click()
    field("工件專案名稱").fill("刀型重開")
    page.locator("dialog[open]").get_by_label("專案機台").select_option("virtual-xyz")
    page.get_by_label("匯入刀庫設定檔").set_input_files(
        {"name":"cutters.tools.json","mimeType":"application/json","buffer":library})
    expect(page.locator("dialog[open]").get_by_label("專案刀庫")).to_have_value("imported")
    page.once("dialog", lambda dialog: dialog.accept())
    button("建立並切換工件").click()
    expect(page.get_by_role("heading",name="刀型重開")).to_be_visible()
    assert page.evaluate("partDraft.tools")==list(records.values())
    assert not errors, errors
    browser.close()
print("Bull nose, T-slot and V cutters passed manual, automatic and export checks.")
