"""Automatic hole and pocket recognition on CAD topology, and the operations it creates, in the offline workbench."""

import json
import math
import os
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT), str(ROOT / "tests")]
from feature_fixture import model  # noqa: E402

CAD = model()
FRAME = {"model_origin_mm": [0, 0, 0], "model_axes": [[1, 0, 0], [0, 1, 0], [0, 0, 1]]}

with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM"), args=["--no-sandbox"])
    page = browser.new_page(viewport={"width": 1400, "height": 1000})
    page.set_default_timeout(60000)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.context.set_offline(True)
    page.set_content((ROOT / "dist/Open-JCAM-Setup.html").read_text())

    def btn(label):
        return page.get_by_role("button", name=label, exact=True)

    # Recognition in the setup frame.
    found = page.evaluate("([cad,s])=>recognizeCadFeatures(cad,s)", [CAD, FRAME])
    holes = {h["opening"]: h for h in found["holes"]}
    assert set(holes) == {"H1", "H2", "B1", "C1"}, holes
    assert holes["H1"]["through"] and holes["H1"]["dia"] == 6 and holes["H1"]["bottom"] == -10
    assert not holes["B1"]["through"] and holes["B1"]["dia"] == 4 and holes["B1"]["bottom"] == -6
    c = holes["C1"]
    assert (c["kind"], c["dia"], c["bore"], c["step"], c["through"]) == ("counterbore", 6, 10, -4, True), c
    pockets = {p["face"]: p for p in found["pockets"]}
    # Hole bottoms, the counterbore step, the top face, the bottom face and walls are not pockets.
    assert list(pockets) == ["PinTop", "BossTop", "StepFloor", "PocketFloor"], list(pockets)
    pocket = pockets["PocketFloor"]
    assert pocket["closed"] and pocket["depth"] == 5
    assert sorted(map(tuple, pocket["boundary"])) == [(10, 10), (10, 30), (30, 10), (30, 30)]
    assert len(pocket["islands"]) == 1 and sorted(map(tuple, pocket["islands"][0])) == [(18, 18), (18, 22), (22, 18), (22, 22)]
    step = pockets["StepFloor"]
    assert not step["closed"] and step["depth"] == 3 and len(step["islands"]) == 1
    assert all(math.hypot(x - 54, y - 22) <= 2.6 for x, y in step["islands"][0])
    assert not pockets["BossTop"]["closed"] and pockets["BossTop"]["depth"] == 2
    # A countersink (cone from Ø10 to Ø6, then a Ø6 bore) has no flat shoulder: it is not a counterbore.
    from feature_fixture import circle, grid_face
    sink = {"kind": "step_topology", "source": "sink.step", "sha256": "sink", "deflection_mm": 0.05,
            "faces": [grid_face("Top", 0, 0, 20, 20, 0, lambda x, y: math.hypot(x - 10, y - 10) > 5)],
            "edges": [circle("K1", 10, 10, 5, 0), circle("K2", 10, 10, 3, -2), circle("K3", 10, 10, 3, -10)]}
    countersink = page.evaluate("([cad,s])=>recognizeCadFeatures(cad,s).holes", [sink, FRAME])
    assert [(h["kind"], h["dia"], h["through"]) for h in countersink] == [("stepped", 6, True)], countersink
    proposals = page.evaluate("([cad,s])=>featureProposals(recognizeCadFeatures(cad,s)).map(p=>[p.kind,p.drill??null,p.label])", [CAD, FRAME])
    assert len(proposals) == 7, proposals
    drills = sorted(p[1] for p in proposals if p[0] == "holes")
    # Through holes drill past the exit by the 118° cone length plus 0.5 mm.
    assert drills == [6, round(10 + 3 / math.tan(math.radians(59)) + 0.5, 3), round(10 + 3 / math.tan(math.radians(59)) + 0.5, 3)], drills

    # The workbench panel creates the checked operations and plans them.
    page.evaluate(
        """([name,data])=>{const t=new DataTransfer();t.items.add(new File([data],name));document.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:t}));}""",
        ["features.cad.json", json.dumps(CAD)],
    )
    expect(page.get_by_role("heading", name="features.step")).to_be_visible()
    page.get_by_text("自動辨識孔與口袋", exact=True).click()
    btn("辨識孔與口袋").click()
    expect(page.get_by_text("找到 4 個孔、4 個口袋或台階。")).to_be_visible()
    rows = page.locator(".feature-proposal")
    expect(rows).to_have_count(7)
    expect(rows.nth(3)).to_contain_text("封閉口袋 · PocketFloor · 20 × 20 mm · 深 5 mm")
    expect(rows.nth(6)).to_contain_text("沉頭孔 × 1 · Ø6 / Ø10 mm")
    # Leave the pin top out.
    rows.nth(0).locator("input").uncheck()
    btn("建立勾選的工序").click()
    expect(page.get_by_text("已依辨識結果建立 7 道工序", exact=False)).to_be_visible()
    with page.expect_download() as dl:
        btn("儲存零件專案").click()
    part = json.loads(Path(dl.value.path()).read_bytes())
    ops = part["operations"]
    assert [o["job"]["method"] for o in ops] == ["poly_pocket", "poly_pocket", "poly_pocket", "drill", "drill", "drill", "counterbore"], ops
    tools = {t["id"]: t for t in part["tools"]}
    boss, stepped, closed, through, blind, cdrill, cbore = ops
    assert boss["job"]["parameters"]["depth"] == 2 and boss["job"]["parameters"]["boundary"] == [[18, 18], [22, 18], [22, 22], [18, 22]]
    assert len(stepped["job"]["parameters"]["poly_islands"]) == 1
    p = closed["job"]["parameters"]
    assert p["depth"] == 5 and len(p["poly_islands"]) == 1
    # Each pocket uses the largest flat end mill that fits; the 4 mm boss needs a smaller one than the 20 mm pocket.
    assert tools[boss["tool"]]["diameter_mm"] < tools[closed["tool"]]["diameter_mm"]
    assert p["dia"] == tools[closed["tool"]]["diameter_mm"] and tools[closed["tool"]]["role"] == "flat"
    assert through["hole_edges"] == ["H1", "H2"] and through["source_sha256"] == "features"
    assert tools[through["tool"]]["diameter_mm"] == 6 and through["job"]["parameters"]["depth"] == drills[1]
    assert blind["hole_edges"] == ["B1"] and blind["job"]["parameters"]["depth"] == 6
    # The counterbored hole: a 6 mm drill at the centre, then the 10 mm counterbore on the opening edge.
    assert cdrill["job"]["parameters"]["holes"] == [[38, 34]] and cdrill["job"]["parameters"]["dia"] == 6
    assert cbore["hole_edges"] == ["C1"]
    q = cbore["job"]["parameters"]
    assert (q["hole_dia"], q["pilot"], q["depth"]) == (10, 6, 4), q
    assert tools[cbore["tool"]]["diameter_mm"] == 10
    # The Python core plans the same project (the page planned it with the WASM core).
    from axiscam import parts
    planned = parts.plan(part)
    assert len(planned["operations"]) == 7
    print("pocket cutters", [tools[o["tool"]]["diameter_mm"] for o in (boss, stepped, closed)])
    assert not errors, errors
    browser.close()
print("browser CAD features passed")
