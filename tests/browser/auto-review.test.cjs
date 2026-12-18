// Exercise the real worker. The proposal, its dependencies and the exported
// project must all describe the same operations.
'use strict';
const h = require('./harness.cjs');
const {featureModel} = require('./models.cjs');
const {expect} = h;

h.run(async ({cleanup})=>{
  const browser=await h.launch();
  cleanup(()=>browser.close());
  const page=await h.newPage(browser,{viewport:{width:1366,height:768}});
  await page.context().setOffline(true);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html'),'utf8'));
  const button=name=>page.getByRole('button',{name,exact:true});
  await button('新增工件專案').click();
  await page.getByLabel('工件專案名稱').fill('AUTO-review');
  await page.getByLabel('專案機台').selectOption('virtual-xyz');
  await button('建立並切換工件').click();
  await button('開啟斜面板範例').click();
  const d=page.locator('.auto-machining'), goal=d.getByLabel('加工目標'), leave=d.getByLabel('粗加工留量 mm');
  const rows=d.locator('.auto-rows button'), apply=d.locator('.actions .primary');
  const ready=async (n)=>{
    await expect(goal).toBeEnabled({timeout:90000});
    if(n!==null){
      h.assert(!(await d.locator('.error').count()),await d.innerText());
      await expect(rows).toHaveCount(n);
    }
  };
  async function open(n){await button('自動加工').click();await ready(n);}
  const cancel=async()=>{
    await d.getByRole('button',{name:'取消',exact:true}).click();
    await expect(d).toHaveCount(0);
  };
  const save=async()=>JSON.parse(await h.download(page,()=>button('儲存工件專案').click()));
  const n=async()=>page.evaluate(()=>partDraft.operations.length);

  // Start and cancel within the same task so the real worker cannot finish
  // on a fast host before the button is clicked.
  expect(await button('自動加工').evaluate(async open=>{
    const next=callId+1;
    open.click();
    await Promise.resolve();
    const running=pending.get(next);
    document.querySelector('.auto-machining .actions button:not(.auto-peek):not(.primary)').click();
    return running?.signal.aborted && !pending.has(next);
  })).toBe(true);
  await expect(d).toHaveCount(0);
  expect(await n()).toBe(0);

  await open(3);
  await expect(rows.nth(2)).toContainText('道距 0.4 mm');
  await goal.selectOption('fine');
  await ready(3);
  await rows.nth(2).click();
  await expect(rows.nth(2)).toContainText('道距 0.26 mm');
  await expect(d.locator('.auto-stage-info')).toContainText('加密曲面刀路');
  await page.setViewportSize({width:390,height:844});
  await d.getByRole('button',{name:'查看刀路'}).click();
  await expect(d.locator('.cad-viewport')).toBeInViewport();
  expect(await d.evaluate(d=>d.scrollWidth-d.clientWidth)).toBeLessThanOrEqual(1);
  await d.getByRole('button',{name:'返回設定'}).click();
  await page.setViewportSize({width:1366,height:768});
  await leave.fill('10');
  await expect(apply).toBeDisabled();
  await leave.press('Enter');
  await expect(d.locator('.error')).toContainText('小於估計切深');
  await expect(rows).toHaveCount(0);
  expect(await n()).toBe(0);
  await leave.fill('0.15');
  await leave.press('Enter');
  await ready(3);
  await expect(rows.first()).toContainText('留量 0.15 mm');
  await cancel();
  expect(await n()).toBe(0);

  // A library with two flats and no ball tool should still get a complete
  // proposal. Reserve an AUTO-like ID in a real pending draft.
  await page.evaluate(()=>{
    partDraft.tools=partDraft.tools.filter(t=>t.role==='flat');
    newToolpathDraft(partDraft,cadModel,null,'mesh_rough').id='AUTO1-UR';
    partTicket++;render();
  });
  await open(3);
  await expect(d.getByRole('status')).toContainText('單刀流程');
  await goal.selectOption('rough');
  await ready(1);
  await expect(rows.first()).toHaveAttribute('data-op','AUTO2-UR');
  await apply.click();
  await expect(d).toHaveCount(0);
  expect(await n()).toBe(1);
  await open(3);
  await expect(rows.first()).toHaveAttribute('data-reused','true');
  await expect(d.locator('.auto-stage-info')).toContainText('剩料來源 AUTO2-UR');
  await expect(apply).toHaveText('套用 2 道工序');
  await apply.click();
  await expect(d).toHaveCount(0);
  expect(await page.evaluate(()=>partToolpathDrafts(partDraft).map(item=>item.id))).toEqual(['AUTO1-UR']);
  const part=await save();
  expect(part.operations.map(op=>op.id)).toEqual(['AUTO2-UR','AUTO3-UM','AUTO3-UF']);
  expect(part.operations.slice(1).map(op=>op.stock_from)).toEqual(['AUTO2-UR','AUTO3-UM']);
  const full=h.engine(['inspect-summary'],{project:part,include_report:true});
  expect(full.inspection_summary.events.count).toBe(0);
  for(const r of full.plan.operations)expect(r.plan.moves.some(m=>m.kind==='cut')).toBe(true);
  await open(3);
  await expect(d.getByRole('status')).toContainText('未重複加入');
  await expect(apply).toBeDisabled();
  await leave.fill('0.22');
  await leave.press('Enter');
  await ready(3);
  await expect(apply).toBeDisabled();
  await d.locator('.auto-repeat input').check();
  await expect(apply).toBeEnabled();
  await cancel();
  expect(await n()).toBe(3);

  // No partial commit on an engineering failure, and no false collision label.
  await page.evaluate(()=>{partDraft.machine.near_mm=0.1;partDraft.machine.limits[0][1]=1;partTicket++;});
  await open(null);
  await expect(d.locator('.error')).toContainText('軸超程');
  await expect(apply).toBeDisabled();
  await cancel();
  expect(await n()).toBe(3);
  // The same through hole needs enough drill and holder reach. Virtual
  // tools can be sized for it, installed tools must stay as supplied.
  const tools=await page.evaluate(async cad=>{
    const part=newMillPart('holes'),s=part.setups[0];
    part.cad=cad;
    s.model_origin_mm=[0,0,0];
    const holes=featureProposals(recognizeCadFeatures(cad,s)).filter(p=>
      p.holes?.[0].kind==='hole' && p.holes[0].through);
    await featureOperations(cad,part,s,holes,false,true);
    const inspect=async()=> (await nativeCall('inspect-summary',{project:part,include_report:true})).inspection_summary.events;
    const initial=await inspect();
    const duplicate=await featureOperations(cad,part,s,holes,false,false);
    part.operations=[];
    part.tool_library_name='test library';
    part.tools=[newProjectTool(part,'drill',6,1)];
    await featureOperations(cad,part,s,holes,true,false);
    const short=await inspect();
    part.tools.push({...newProjectTool(part,'drill',6,2),flute_mm:18,stickout_mm:24});
    part.operations=[];
    await featureOperations(cad,part,s,holes,true,false);
    return [initial.count,duplicate.length,short.first?.pair,part.tools[0].flute_mm,
      part.operations[0].tool,(await inspect()).count];
  },featureModel());
  expect(tools).toEqual([0,0,['shank','workpiece'],8,'T2',0]);
  expect(page.errors).toEqual([]);
  return 'Auto cancellation, goals, manual stock, narrow preview, flat-only library, prefix reuse, drafts, duplicates, travel limits and drill reach passed.';
});
