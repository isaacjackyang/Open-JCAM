"""Prepare native cylinder and trimmed spline passes from the CAD feature tree."""

import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory

from playwright.sync_api import expect, sync_playwright
from native_spline_fixture import generate_axis_search_cases, generate_cavity_case, generate_spline_cases
from test_native_rest import cylinder_rest_project
from test_native_side_exit import baffled_exit_fixture, scene_axis_fixture, swivel_exit_fixture

ROOT = Path(__file__).resolve().parents[1]

with TemporaryDirectory() as tmp, sync_playwright() as playwright:
    generate_spline_cases(tmp)
    generate_cavity_case(tmp)
    generate_axis_search_cases(tmp)
    server = subprocess.Popen(
        [sys.executable, ROOT / "scripts/open_workbench.py", "--no-browser"],
        stdout=subprocess.PIPE, text=True,
    )
    try:
        browser = playwright.chromium.launch(executable_path=os.getenv("CHROMIUM"), args=["--no-sandbox"])
        page = browser.new_page(viewport={"width":1600, "height":1000})
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto(server.stdout.readline().strip())
        part = json.loads((ROOT / "examples/indexed-side.part.json").read_text())
        part.pop("cad")
        part.update(tool_library_name="Native test tools", operations=[])
        # Mount the patch with its first normal away from the A/C pole.
        c, s = math.cos(math.radians(12)), math.sin(math.radians(12))
        part["setups"][0]["model_axes"] = [[1, 0, 0], [0, c, -s], [0, s, c]]
        part["setups"][0]["model_origin_mm"] = [0, 0, 12]
        part["machine"]["bodies"][0].update(min_mm=[100, 0, -15], max_mm=[120, 25, 0])
        page.evaluate("p => openPart(p, 0, 'cad')", part)
        page.locator("#file").set_input_files(ROOT / "examples/open-cylinder.igs")
        expect(page.locator("#status")).to_contain_text("已載入 open-cylinder.igs")
        page.get_by_role("button", name="＋ 新增刀路").click()
        page.get_by_label("刀路加工工法").select_option("native_ball_uv")
        page.get_by_label("IGES 原生面").select_option(["Face1"])
        page.get_by_label("跨距 (mm)").fill("1.5")
        page.get_by_label("淨空距離 (mm)").fill("1")
        with page.expect_response(lambda response: response.url.endswith("/prepare-native-face")) as prepared:
            page.get_by_role("button", name="計算刀路", exact=True).click()
        assert prepared.value.ok, prepared.value.text()
        page.wait_for_function("partDraft.operations.length || document.querySelector('.editor-feedback').textContent")
        assert page.evaluate("partDraft.operations.length") == 1, page.locator(".editor-feedback").inner_text()
        expect(page.locator("#status")).to_contain_text("已計算 OP1 的刀路")
        job = page.evaluate("partDraft.operations[0].job")
        assert job["parameters"]["native_source"]["face"] == "Face1"
        assert job["parameters"]["native_step_mm"] == 1.5
        page.get_by_role("tab", name="數位雙生模擬").click()
        expect(page.get_by_text("資料來源：已回讀 NC", exact=False)).to_be_visible(timeout=30000)

        c, s = math.cos(math.radians(30)), math.sin(math.radians(30))
        part["setups"][0].update(model_axes=[[1, 0, 0], [0, c, -s], [0, s, c]], model_origin_mm=[0, 0, 3])
        page.evaluate("p => {cadTwinMode = false; openPart(p, 0, 'cad')}", part)
        page.locator("#file").set_input_files(Path(tmp) / "trim.step")
        expect(page.locator("#status")).to_contain_text("已載入 trim.step")
        page.get_by_role("button", name="＋ 新增刀路").click()
        page.get_by_label("刀路加工工法").select_option("native_ball_uv")
        page.get_by_label("STEP 原生面").select_option(["Face1"])
        page.get_by_label("跨距 (mm)").fill("1.5")
        page.get_by_label("弦差 (mm)").fill("0.02")
        page.get_by_label("淨空距離 (mm)").fill("1")
        with page.expect_response(lambda response: response.url.endswith("/prepare-native-face")) as prepared:
            page.get_by_role("button", name="計算刀路", exact=True).click()
        assert prepared.value.ok, prepared.value.text()
        page.wait_for_function("partDraft.operations.length || document.querySelector('.editor-feedback').textContent")
        assert page.evaluate("partDraft.operations.length") == 1, page.locator(".editor-feedback").inner_text()
        contacts = page.evaluate("partDraft.operations[0].job.parameters.native_contact_rows")
        stations = [round(row[0][0][1], 4) for row in contacts]
        assert len(set(stations)) < len(stations), "the inner trim must divide at least one raster pass"
        page.get_by_role("tab", name="數位雙生模擬").click()
        expect(page.get_by_text("資料來源：已回讀 NC", exact=False)).to_be_visible(timeout=30000)
        c, s = math.cos(math.radians(16)), math.sin(math.radians(16))
        part["setups"][0].update(model_axes=[[1, 0, 0], [0, c, -s], [0, s, c]], model_origin_mm=[0, 0, 0])
        part["tools"][2].update(diameter_mm=2, flute_mm=5, stickout_mm=10, holder_diameter_mm=4, holder_length_mm=5)
        page.evaluate("p => {cadTwinMode = false; openPart(p, 0, 'cad')}", part)
        page.locator("#file").set_input_files(Path(tmp) / "trough.step")
        expect(page.locator("#status")).to_contain_text("已載入 trough.step")
        page.get_by_role("button", name="＋ 新增刀路").click()
        page.get_by_label("刀路加工工法").select_option("native_ball_uv")
        page.get_by_label("STEP 原生面").select_option(["Face1"])
        page.get_by_label("跨距 (mm)").fill("2")
        page.get_by_label("弦差 (mm)").fill("0.025")
        page.get_by_label("淨空距離 (mm)").fill("1")
        with page.expect_response(lambda response: response.url.endswith("/prepare-native-face")) as prepared:
            page.get_by_role("button", name="計算刀路", exact=True).click()
        assert prepared.value.ok, prepared.value.text()
        expect(page.locator("#status")).to_contain_text("已計算 OP1 的刀路", timeout=30000)
        assert page.evaluate("partDraft.operations[0].job.parameters.native_source.cavity_tool.holder_diameter_mm") == 4
        page.get_by_role("tab", name="數位雙生模擬").click()
        expect(page.get_by_text("資料來源：已回讀 NC", exact=False)).to_be_visible(timeout=30000)

        part["setups"][0]["model_axes"] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]]
        part["machine"]["limits"][-2:] = [[-62,60],[-110,5]]
        page.evaluate("p => {cadTwinMode = false; openPart(p, 0, 'cad')}", part)
        page.locator("#file").set_input_files(Path(tmp) / "search-undercut.step")
        expect(page.locator("#status")).to_contain_text("已載入 search-undercut.step")
        page.get_by_role("button", name="＋ 新增刀路").click()
        page.get_by_label("刀路加工工法").select_option("native_ball_uv")
        page.get_by_label("STEP 原生面").select_option(["Face1"])
        page.get_by_label("跨距 (mm)").fill("2")
        page.get_by_label("弦差 (mm)").fill("0.035")
        page.get_by_label("淨空距離 (mm)").fill("1")
        page.get_by_label("首道刀路模型原點").select_option("setup")
        search = page.get_by_role("checkbox", name="搜尋替代刀軸")
        expect(search).not_to_be_checked()
        calculate = page.get_by_role("button", name="計算刀路", exact=True)
        calculate.click()
        expect(page.locator(".editor-feedback")).to_contain_text("無法沿法線朝裝夾 +Z 進退刀")
        search.check()
        calculate.click()
        expect(page.locator("#status")).to_contain_text("已計算 OP1 的刀路", timeout=30000)
        op = page.evaluate("partDraft.operations[0].job.parameters")
        assert op["native_source"]["axis_search"]
        assert op["native_source"]["machine_travel"]["limits"][-2:] == [[-62,60],[-110,5]]
        assert math.dist(op["native_source"]["initial_ac_deg"], [-60,-90]) < 1e-7
        assert op["native_contact_rows"][0][0][1][2] < 0 < op["native_contact_rows"][0][0][2][2]
        refreshed = page.evaluate("""async () => {
          const draft = structuredClone(partDraft);
          draft.machine.limits[4] = [-5,110];
          await refreshNativeMachineTravel(draft);
          const planned = await nativeCall('plan', draft);
          return planned.operations[0].plan.samples[0].xyzac.slice(3);
        }""")
        assert math.dist(refreshed, [60,90]) < 1e-7
        expect(page.get_by_role("checkbox", name="搜尋替代刀軸")).to_be_checked()
        page.get_by_role("tab", name="數位雙生模擬").click()
        expect(page.get_by_text("資料來源：已回讀 NC", exact=False)).to_be_visible(timeout=30000)

        part["tools"][2].update(diameter_mm=1.2, flute_mm=1.8, stickout_mm=3, holder_diameter_mm=1.6, holder_length_mm=1)
        part["machine"]["limits"][-2:] = [[-65,65],[-90,90]]
        page.evaluate("p => {cadTwinMode = false; openPart(p, 0, 'cad')}", part)
        page.locator("#file").set_input_files(Path(tmp) / "search-continuous.step")
        expect(page.locator("#status")).to_contain_text("已載入 search-continuous.step")
        page.get_by_role("button", name="＋ 新增刀路").click()
        page.get_by_label("刀路加工工法").select_option("native_ball_uv")
        face = page.evaluate("cadModel.faces.find(f => f.surface === 'Part::GeomCylinder').id")
        page.get_by_label("STEP 原生面").select_option([face])
        page.get_by_label("首道刀路模型原點").select_option("setup")
        page.get_by_label("跨距 (mm)").fill("1.2")
        page.get_by_label("弦差 (mm)").fill("0.04")
        page.get_by_label("淨空距離 (mm)").fill("1")
        page.get_by_role("checkbox", name="搜尋替代刀軸").check()
        page.get_by_role("button", name="計算刀路", exact=True).click()
        page.wait_for_function("partDraft.operations.length || document.querySelector('.editor-feedback').textContent", timeout=90000)
        assert page.evaluate("partDraft.operations.length") == 1, page.locator(".editor-feedback").inner_text()
        expect(page.locator("#status")).to_contain_text("已計算 OP1 的刀路", timeout=90000)
        plan = page.evaluate("async () => (await nativeCall('plan', partDraft)).operations[0].plan")
        assert plan["motion"]["ball_center_offset_mm"] == .6
        assert any(b["kind"] == "cut" and math.dist(a["axis"], b["axis"]) > .1 for a,b in zip(plan["moves"], plan["moves"][1:]))
        page.get_by_role("tab", name="數位雙生模擬").click()
        expect(page.get_by_text("資料來源：已回讀 NC", exact=False)).to_be_visible(timeout=30000)

        side, _ = baffled_exit_fixture(Path(tmp) / "search-baffled-exit.step")
        side["tool_library_name"] = "Side exit test tools"
        page.evaluate("p => {cadTwinMode = false; openPart(p, 0, 'cad')}",side)
        page.get_by_role("button", name="＋ 新增刀路").click()
        page.get_by_label("刀路加工工法").select_option("native_ball_uv")
        face = page.evaluate("cadModel.faces.find(f => f.surface === 'Part::GeomCylinder').id")
        page.get_by_label("STEP 原生面").select_option([face])
        page.get_by_label("首道刀路模型原點").select_option("setup")
        page.get_by_label("跨距 (mm)").fill("1.2")
        page.get_by_label("弦差 (mm)").fill("0.04")
        page.get_by_label("淨空距離 (mm)").fill("1")
        escape = page.get_by_role("checkbox", name="搜尋側移進退刀")
        expect(escape).to_be_disabled()
        page.get_by_role("checkbox", name="搜尋替代刀軸").check()
        escape.check()
        distance = page.get_by_label("側移上限 (mm)")
        turns = page.get_by_label("側移轉折上限")
        expect(distance).to_have_value("20")
        expect(turns).to_have_value("1")
        distance.fill("30")
        turns.fill("4")
        page.get_by_role("button", name="計算刀路", exact=True).click()
        expect(page.locator("#status")).to_contain_text("已計算 OP1 的刀路",timeout=90000)
        expect(page.get_by_text(re.compile(r"已驗證 [1-9]\d* 段側移進退刀"))).to_be_visible()
        expect(page.get_by_text("單條進退刀最多 4 個轉折")).to_be_visible()
        assert page.evaluate("partDraft.operations[0].job.parameters.native_source.access_links.length") > 0
        page.get_by_role("tab", name="數位雙生模擬").click()
        expect(page.get_by_text("資料來源：已回讀 NC", exact=False)).to_be_visible(timeout=30000)

        swivel, _ = swivel_exit_fixture(Path(tmp) / "search-swivel.step")
        swivel["tool_library_name"] = "Swivel exit test tools"
        page.evaluate("p => {cadTwinMode = false; openPart(p, 0, 'cad')}",swivel)
        page.get_by_role("button", name="＋ 新增刀路").click()
        page.get_by_label("刀路加工工法").select_option("native_ball_uv")
        face = page.evaluate("cadModel.faces.find(f => f.surface === 'Part::GeomCylinder').id")
        page.get_by_label("STEP 原生面").select_option([face])
        page.get_by_label("首道刀路模型原點").select_option("setup")
        page.get_by_label("跨距 (mm)").fill("1.2")
        page.get_by_label("弦差 (mm)").fill("0.04")
        page.get_by_label("淨空距離 (mm)").fill("1")
        change_axis = page.get_by_role("checkbox", name="允許進退刀途中換姿")
        expect(change_axis).to_be_disabled()
        page.get_by_role("checkbox", name="搜尋替代刀軸").check()
        page.get_by_role("checkbox", name="搜尋側移進退刀").check()
        expect(change_axis).not_to_be_checked()
        change_axis.check()
        page.get_by_label("側移上限 (mm)").fill("3")
        page.get_by_role("button", name="計算刀路", exact=True).click()
        expect(page.locator("#status")).to_contain_text("已計算 OP1 的刀路",timeout=90000)
        expect(page.get_by_text("已驗證 4 段進退刀途中換姿")).to_be_visible()
        expect(change_axis).to_be_checked()
        page.get_by_role("tab", name="數位雙生模擬").click()
        expect(page.get_by_text("資料來源：已回讀 NC", exact=False)).to_be_visible(timeout=30000)

        scene, _, _ = scene_axis_fixture(Path(tmp) / "search-undercut.step")
        scene["tool_library_name"] = "Scene fixture test tools"
        page.evaluate("p => {cadTwinMode = false; openPart(p, 0, 'cad')}",scene)
        page.get_by_role("button", name="＋ 新增刀路").click()
        page.get_by_label("刀路加工工法").select_option("native_ball_uv")
        page.get_by_label("STEP 原生面").select_option(["Face1"])
        page.get_by_label("首道刀路模型原點").select_option("setup")
        page.get_by_label("跨距 (mm)").fill("1.2")
        page.get_by_label("弦差 (mm)").fill("0.04")
        page.get_by_label("淨空距離 (mm)").fill("1")
        fixture_axes = page.get_by_role("checkbox", name="搜尋避開治具的切削刀軸")
        expect(fixture_axes).to_be_disabled()
        page.get_by_role("checkbox", name="搜尋替代刀軸").check()
        fixture_axes.check()
        page.get_by_role("button", name="計算刀路", exact=True).click()
        expect(page.locator("#status")).to_contain_text("已計算 OP1 的刀路",timeout=90000)
        expect(page.get_by_text("已納入 1 個場景治具搜尋刀軸")).to_be_visible()
        expect(fixture_axes).to_be_checked()
        stats = page.evaluate("async () => (await nativeCall('plan', partDraft)).operations[0].plan.fixture_routing")
        assert stats["skipped_cut_spans"] == 0
        refreshed = page.evaluate("""async () => {
          const draft = structuredClone(partDraft);
          const source = draft.operations[0].job.parameters.native_source;
          draft.scene_objects[0].offset_mm[1] += 0.05;
          const old = source.fixture_bounds_mm[0][0][1];
          await refreshNativeMachineTravel(draft, true);
          await nativeCall('plan', draft);
          return draft.operations[0].job.parameters.native_source.fixture_bounds_mm[0][0][1] - old;
        }""")
        assert math.isclose(refreshed, .05)
        page.get_by_role("tab", name="數位雙生模擬").click()
        expect(page.get_by_text("資料來源：已回讀 NC", exact=False)).to_be_visible(timeout=30000)

        rest = cylinder_rest_project()
        rest["tool_library_name"] = "Native rest tools"
        page.evaluate("p => {cadTwinMode = false; openPart(p, 0, 'cad')}",rest)
        page.get_by_role("treeitem").filter(has_text="Finish ·").click()
        stock = page.get_by_label("剩料裁切來源")
        expect(stock).to_have_value("")
        stock.select_option("imported")
        page.get_by_role("button", name="重新計算刀路", exact=True).click()
        expect(page.locator("#status")).to_contain_text("已計算 Finish 的刀路",timeout=30000)
        expect(page.get_by_text(re.compile(r"依三維剩料保留 [1-6]／7 道候選刀路"))).to_be_visible()
        expect(page.get_by_text(re.compile(r"已略過 [1-9]\d* 段道內空切"))).to_be_visible()
        assert page.evaluate("partDraft.operations[0].voxel_rest")
        page.get_by_role("tab", name="數位雙生模擬").click()
        expect(page.get_by_text("資料來源：已回讀 NC", exact=False)).to_be_visible(timeout=30000)
        assert not errors, errors
        browser.close()
    finally:
        server.terminate()
        server.wait(10)
