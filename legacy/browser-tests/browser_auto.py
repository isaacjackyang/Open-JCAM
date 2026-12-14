"""Automatic rough, semi-finish and finish from a placed CAD model."""
import json
import os
from pathlib import Path
from playwright.sync_api import expect, sync_playwright

root = Path(__file__).resolve().parents[1]
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM"), args=["--no-sandbox"])
    page = browser.new_page(viewport={"width": 1460, "height": 960})
    page.set_default_timeout(90000)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.context.set_offline(True)
    page.set_content((root/"dist/Open-JCAM-Setup.html").read_text(encoding="utf-8"))

    def button(name):
        return page.get_by_role("button", name=name, exact=True)

    def preview():
        button("自動加工").click()
        wait_preview()

    def wait_preview():
        page.wait_for_function("""() => {
          const d=document.querySelector('.auto-machining');
          return d && (d.querySelector('.error') || !d.querySelector('.actions .primary').disabled);
        }""", timeout=150000)
        assert not page.locator(".auto-machining .error").count(), page.locator(".auto-machining").inner_text()

    button("新增工件專案").click()
    page.get_by_label("工件專案名稱").fill("AUTO-test")
    page.get_by_label("專案機台").select_option("virtual-xyz")
    button("建立並切換工件").click()
    button("開啟斜面板範例").click()
    button("移動工件").click()
    page.get_by_label("位移 X mm").fill("-12")
    page.get_by_label("位移 Y mm").fill("7")
    page.get_by_label("位移 Z mm").fill("3")
    button("套用定位").click()
    original = page.evaluate("structuredClone(partDraft)")
    preview()
    dialog = page.locator(".auto-machining")
    expect(dialog.locator(".auto-rows button")).to_have_count(3)
    dialog.locator(".auto-rows button").last.click()
    expect(dialog.locator(".path-legend")).to_be_visible()
    if os.getenv("AUTO_SCREENSHOT"):
        page.screenshot(path=os.environ["AUTO_SCREENSHOT"])
    assert not dialog.get_by_label("小刀等高降層").is_checked()
    dialog.get_by_label("投影", exact=True).uncheck()
    wait_preview()
    dialog.get_by_label("小刀等高降層").check()
    wait_preview()
    dialog.get_by_label("精加工", exact=True).select_option("geodesic")
    wait_preview()
    assert dialog.locator(".auto-rows strong").all_text_contents() == ["等高降層", "小刀等高降層", "小刀沿面等距"]
    dialog.get_by_label("中刀清角").check()
    wait_preview()
    expect(dialog.get_by_role("status").last).to_contain_text("中刀清角沒有可切削的殘料")
    dialog.get_by_label("刀具模式", exact=True).select_option("single")
    wait_preview()
    expect(dialog.get_by_label("粗後清角")).not_to_be_checked()
    expect(dialog.get_by_label("中後清角")).not_to_be_checked()
    expect(dialog.get_by_label("中刀清角")).to_be_hidden()
    assert dialog.locator(".auto-rows strong").all_text_contents() == ["粗加工", "中加工", "精加工"]
    assert all(t.startswith("T3 ") for t in dialog.locator(".auto-rows span").all_text_contents())
    if os.getenv("AUTO_SCREENSHOT"):
        page.screenshot(path=os.environ["AUTO_SCREENSHOT"])
    dialog.get_by_label("粗後清角").check()
    wait_preview()
    expect(dialog.get_by_role("status").last).to_contain_text("粗後清角沒有可切削的殘料")
    dialog.get_by_label("中後清角").check()
    wait_preview()
    expect(dialog.get_by_role("status").last).to_contain_text("中後清角沒有可切削的殘料")
    expect(dialog.locator(".auto-rows button")).to_have_count(3)
    dialog.get_by_label("全程刀具").select_option("T1")
    wait_preview()
    expect(dialog.get_by_label("精加工", exact=True)).to_be_hidden()
    expect(dialog.locator(".auto-rows button")).to_have_count(3)
    assert all(t.startswith("T1 ") for t in dialog.locator(".auto-rows span").all_text_contents())
    dialog.get_by_label("刀具模式", exact=True).select_option("multi")
    wait_preview()
    assert dialog.get_by_label("精加工", exact=True).input_value() == "geodesic"
    assert not dialog.get_by_label("投影", exact=True).is_checked()
    dialog.get_by_role("button", name="取消").click()
    assert page.evaluate("partDraft") == original
    button("返回加工幾何").click()
    preview()
    button("套用 3 道工序").click()
    expect(page.locator("#status")).to_contain_text("已加入 3 道工序")
    part = page.evaluate("partDraft")
    assert part["tools"] == original["tools"] and part["setups"] == original["setups"]
    assert part["cad"] == original["cad"]
    rough, middle, finish = part["operations"]
    assert rough["job"]["parameters"]["grid_origin_mm"] == [-12,7,3]
    assert [o["tool"] for o in part["operations"]] == ["T1","T3","T3"]
    assert all(o["source_sha256"] == part["cad"]["sha256"] for o in part["operations"])
    mid, fine = [o["job"]["parameters"] for o in (middle, finish)]
    assert rough["job"]["parameters"]["floor"] > mid["allow"] > fine["allow"] == 0
    assert mid["surface_step"] > fine["surface_step"]
    assert page.evaluate("toolpathPlans.get(partDraft).result.operations.every(r=>r.plan.moves.some(m=>m.kind==='cut'))")
    with page.expect_download() as f:
        button("儲存工件專案").click()
    assert json.loads(Path(f.value.path()).read_bytes())["operations"] == part["operations"]
    # Independent plans must keep the original setup frame and any existing jobs.
    rotated = page.evaluate("""async () => {
      const p=structuredClone(partDraft);
      p.cad=placedCad(p.cad,sceneRotation('Z',90,[0,0,0]));
      p.inspection_stock={min_mm:[-32,-13,-7],max_mm:[-6,21,4],pitch_mm:0.5};
      p.operations=[];
      p.tools.push({...p.tools.find(t=>t.role==='ball'),id:'Fine',slot:8,diameter_mm:2});
      const batch=await automaticToolpaths(p,p.setups[0],true);
      const result=await nativeCall('plan',p);
      const retained=JSON.stringify(p.operations);
      const next=await automaticToolpaths(p,p.setups[0],false);
      return [batch.inferred,batch.ops[0].job.parameters.grid_origin_mm,batch.ops[2].tool,
        result.operations.every(o=>o.plan.moves.some(m=>m.kind==='cut')&&o.job.zigzag_retract),
        JSON.stringify(p.operations.slice(0,3))===retained,next.ops[0].id];
    }""")
    assert rotated == [False,[-32,-13,4],"Fine",True,True,"AUTO2-R"], rotated
    deep = page.evaluate("""async () => {
      const p=structuredClone(CAM_PART);
      p.operations=[];
      p.machine.bodies=[];p.machine.collision_pairs=[];
      const box=(x,y,X,Y,z)=>[[[x,y,z],[X,y,z],[X,Y,z]],[[x,y,z],[X,Y,z],[x,Y,z]]];
p.cad.faces=[{...p.cad.faces[0],triangles_mm:[...box(0,0,24,24,-5),...box(0,0,24,3,0),...box(0,21,24,24,0),...box(0,3,3,21,0),...box(21,3,24,21,0)]}];
      const batch=await automaticToolpaths(p,p.setups[0],false);
      const {reports}=await autoPlanBatch(p,batch,()=>nativeCall('plan',p));
      p.tools.push({...p.tools.find(t=>t.id==="T1"),id:"Bull",role:"bull",corner_radius_mm:.5,slot:7});
      for(const toolId of ["T1","T3","Bull"]) {
        for(const [afterRough,afterMiddle] of [[true,false],[false,true],[true,true]]) {
          p.operations=[];
          const s=await automaticToolpaths(p,p.setups[0],false,{mode:"single",toolId,afterRough,afterMiddle});
          const names=["粗加工",...(afterRough?["粗後清角"]:[]),"中加工",...(afterMiddle?["中後清角"]:[]),"精加工"];
          if(s.ops.map(o=>autoStageName(o.id)).join()!==names.join())throw Error("unexpected cleanup order");
          if(!s.ops.every(o=>o.tool===toolId))throw Error("unexpected tool change");
          if(afterRough && afterMiddle) {
            const {reports}=await autoPlanBatch(p,s,()=>nativeCall('plan',p));
            if(toolId==="Bull" && !reports.every(r=>r.job.parameters.corner_radius_mm===.5))
              throw Error("lost bull nose radius between stages");
            const leave=reports.map(r=>r.job.parameters.allow??r.job.parameters.floor);
            if(reports.length!==5 || !leave.every((n,i)=>!i || n<leave[i-1]))throw Error("bad corner allowances");
            if(toolId==="T1" && !s.ops.every((o,i)=>!i || o.stock_from===s.ops[i-1].id))
              throw Error("incorrect flat cutter stock chain");
          }
        }
      }
      p.operations=[];
      const ball=p.tools.find(t=>t.role==="ball");
      p.tools.push({...ball,id:"T5",slot:5,diameter_mm:2,flute_mm:4},
        {...ball,id:"T6",slot:6,diameter_mm:2,flute_mm:7});
      const second=await automaticToolpaths(p,p.setups[0],false);
      return [batch.deep,batch.depth,batch.ops.map(o=>o.id),batch.ops[3].stock_from,
        second.ops[2].job.method,second.ops[2].tool,second.ops.at(-1).tool,
        reports.every(r=>r.plan.moves.some(m=>m.kind==="cut")),
        reports[2].plan.moves.filter(m=>m.kind==="cut").every(m=>Math.abs(m.xyz[0]-12)>4&&Math.abs(m.xyz[1]-12)>4)];
    }""")
    assert deep == [True,6,["AUTO1-R","AUTO1-M","AUTO1-C","AUTO1-S","AUTO1-F"],"AUTO1-C",
                    "mesh_rest_corner","T6","T6",True,True], deep
    missing = page.evaluate("""async () => {
      const p=structuredClone(partDraft);
      p.tools=p.tools.filter(t=>t.role!=='ball');
      try { await automaticToolpaths(p,p.setups[0],false); }
      catch(e) { return e.message; }
    }""")
    assert "球刀" in missing
    for tool_id in ("T1","T3"):
        result = page.evaluate("""async id => {
          const p=structuredClone(partDraft);
          p.operations=[];
          p.tools=p.tools.filter(t=>t.id===id);
          const batch=await automaticToolpaths(p,p.setups[0],true,{mode:"single",toolId:id});
          const {nc}=await nativeCall("post",p);
          await nativeCall("verify",{project:p,nc});
          const params=batch.ops.map(o=>o.job.parameters);
          return [batch.ops.map(o=>o.tool),params.map(q=>q.allow??q.floor),
            params.map(q=>q.step??q.surface_step),nc.split("M6").length-1];
        }""",tool_id)
        tools, leave, step, changes = result
        assert tools == [tool_id]*3 and changes == 1, result
        assert leave[0] > leave[1] > leave[2] == 0 and step[0] > step[1] > step[2], result
    assert page.evaluate("partDraft") == part
    # An independently loaded STL starts a new workpiece without inheriting
    # the demonstration operations, and does not need any face selections.
    page = browser.new_page(viewport={"width": 1360, "height": 900})
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.context.set_offline(True)
    page.set_content((root/"dist/Open-JCAM-Setup.html").read_text(encoding="utf-8"))
    page.locator("#file").set_input_files(str(root/"examples/crown.stl"))
    expect(page.get_by_role("heading",name="crown.stl")).to_be_visible()
    preview()
    button("套用 3 道工序").click()
    expect(page.locator("#status")).to_contain_text("已加入 3 道工序")
    assert page.evaluate("partDraft.cad.source") == "crown.stl"
    assert page.evaluate("partDraft.operations.map(o=>o.id)") == ["AUTO1-R","AUTO1-M","AUTO1-F"]
    assert not errors, errors
    browser.close()
print("Automatic machining, placement, cancellation, preview, tooling and project save passed.")
