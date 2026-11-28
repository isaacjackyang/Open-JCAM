"""Move by picking real screen points, rotate around a fixed pivot and reopen."""
import json
import math
import os
from pathlib import Path
from playwright.sync_api import expect, sync_playwright

root=Path(__file__).resolve().parents[1]
part=json.loads((root/"examples/sloped-plate.part.json").read_text())
part.update(name="定位試件",tool_library_name="銑刀",operations=[])
vertices=[[i&1,(i>>1)&1,(i>>2)&1] for i in range(8)]
mesh=[[vertices[n] for n in tri] for tri in [(0,2,1),(1,2,3),(4,5,6),(5,7,6),(0,1,4),(1,5,4),
                                              (2,6,3),(3,6,7),(0,4,2),(4,6,2),(1,3,5),(3,7,5)]]
part["scene_objects"]=[dict(id=name,name=name,role=role,min_mm=[x,0,0],max_mm=[x+8,4,6],
                            offset_mm=[0,0,0],mesh=mesh) for name,role,x in [("A","fixture",40),("B","reference",60)]]
with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path=os.getenv("CHROMIUM"),args=["--no-sandbox"])
    page=browser.new_page(viewport={"width":1480,"height":990})
    page.set_content((root/"dist/Open-JCAM-Setup.html").read_text())
    errors=[]
    page.on("pageerror",lambda e:errors.append(str(e)))
    button=lambda s:page.get_by_role("button",name=s,exact=True)
    load=lambda p:page.get_by_label("工件專案檔").set_input_files(dict(name="placement.part.json",mimeType="application/json",buffer=json.dumps(p).encode()))
    def save():
        with page.expect_download() as f:
            button("儲存工件專案").click()
        return json.loads(Path(f.value.path()).read_bytes())
    load(part)
    expect(page.get_by_role("heading",name="定位試件")).to_be_visible()
    button("場景物件與治具").click()
    page.get_by_label("場景零件選取").select_option("A")
    page.get_by_label("STEP 視角").select_option("top")
    button("移動物件").click()
    page.get_by_label("移動方式").select_option("points")
    def click_point(x,y):
        board=page.get_by_label("場景零件預覽")
        rect=board.bounding_box()
        w,h=board.evaluate("c=>[c.width,c.height]")
        pts=[p for f in part["cad"]["faces"] for tri in f["triangles_mm"] for p in tri]+[[40,0,0],[68,4,6]]
        lo=[min(p[i] for p in pts) for i in range(3)]
        hi=[max(p[i] for p in pts) for i in range(3)]
        scale=(h-32)/math.dist(lo,hi)
        board.click(position={"x":rect["width"]*(.5+(x-(lo[0]+hi[0])/2)*scale/w),
                              "y":rect["height"]*(.5-(y-(lo[1]+hi[1])/2)*scale/h)})
    click_point(40,0)
    expect(page.get_by_label("基準點 X mm")).to_have_value("40")
    click_point(60,0)
    expect(page.get_by_label("目標點 X mm")).to_have_value("60")
    button("預覽定位").click()
    assert save()["scene_objects"][0]["offset_mm"]==[0,0,0]
    button("套用定位").click()
    assert save()["scene_objects"][0]["offset_mm"]==[20,0,0]
    button("旋轉物件").click()
    button("點選旋轉中心").click()
    click_point(60,0)
    for ax,n in zip("XYZ",(60,0,6)):
        expect(page.get_by_label("旋轉中心 "+ax+" mm")).to_have_value(str(n))
    button("套用定位").click()
    positioned=save()
    obj=positioned["scene_objects"][0]
    assert math.dist(obj["offset_mm"],[60,-40,0])<1e-8
    assert math.dist(obj["rotation"][0],[0,-1,0])<1e-8
    load(positioned)
    expect(button("場景物件與治具")).to_be_visible()
    button("移動工件").click()
    page.get_by_label("位移 X mm").fill("7")
    button("套用定位").click()
    moved=save()
    assert moved["cad"]["exchange_placement"]["offset_mm"]==[7,0,0]
    assert moved["scene_objects"]==positioned["scene_objects"]
    old=part["cad"]["faces"][0]["triangles_mm"][0][0]
    assert moved["cad"]["faces"][0]["triangles_mm"][0][0]==[old[0]+7,*old[1:]]
    button("旋轉物件").click()
    button("預覽定位").click()
    button("取消定位").click()
    assert save()==moved
    # Repeated rotations must not progressively enlarge automatically inferred stock.
    bounds=page.evaluate("""() => {
      const model={...cadModel,bounds_mm:[[0,0,0],[8,4,6]],exchange_placement:undefined,exchange_bounds_mm:undefined};
      const tilted=placedCad(model,sceneRotation("Z",45,[0,0,0]));
      return placedCad(tilted,sceneRotation("Z",-45,[0,0,0])).bounds_mm;
    }""")
    assert math.dist(bounds[0],[0,0,0])<1e-8 and math.dist(bounds[1],[8,4,6])<1e-8
    assert not errors,errors
    browser.close()
print("Point-to-point screen snaps, pivot rotation, preview/cancel, primary geometry and file round trip passed.")
