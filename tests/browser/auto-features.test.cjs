// Integrated feature planning must survive the same inspection and NC
// readback as a manually selected toolpath. Exercise the real WASM worker.
'use strict';
const h=require('./harness.cjs');
const {expect}=h;
const {featureModel}=require('./models.cjs');

h.run(async({cleanup})=>{
  const browser=await h.launch();
  cleanup(()=>browser.close());
  const page=await h.newPage(browser,{viewport:{width:1440,height:950}});
  await page.context().setOffline(true);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html'),'utf8'));
  const dialog=page.locator('.auto-machining'),goal=dialog.getByLabel('加工目標');
  const apply=dialog.locator('.actions .primary'),list=dialog.locator('.auto-features');
  const done=async()=>expect(goal).toBeEnabled({timeout:90000});
  const successful=async()=>{
    await done();
    h.assert(!(await dialog.locator('.error').count()),await dialog.innerText());
    await expect(apply).toBeEnabled();
  };
  async function chooseFeatures() {
    await page.getByRole('button',{name:'自動加工',exact:true}).click();
    await done();
    await goal.selectOption('features');
    await done();
    await expect(apply).toBeDisabled();
  }
  const cancel=()=>dialog.getByRole('button',{name:'取消',exact:true}).click();
  const checkNC=async()=>{
    const part=await page.evaluate(()=>partDraft);
    const nc=h.engine(['post'],part).nc;
    expect(h.engine(['verify'],{project:part,nc}).lines).toBeGreaterThan(0);
    return part;
  };
  const side=h.fixture('indexed-side.part.json');
  side.operations=[];
  side.tool_library_name='Indexed cutters';
  await page.evaluate(part=>openPart(part,0,'cad'),side);
  await chooseFeatures();
  await expect(list.locator('input[data-kind=wall]')).toHaveCount(4);
  await list.getByLabel('側壁候選 · Face2').check();
  await successful();
  await expect(dialog.locator('.auto-rows')).toContainText('A90° · C0°');
  await expect(dialog.locator('.auto-stage-info')).toContainText('Face2');
  await apply.click();
  const indexed=await checkNC();
  expect(indexed.operations).toHaveLength(1);
  expect(indexed.operations[0]).toMatchObject({tool:'T3',faces:['Face2'],job:{method:'surface_equidistant'}});
  await chooseFeatures();
  await list.getByLabel('側壁候選 · Face2').check();
  await done();
  await expect(dialog.getByRole('status')).toContainText('未重複加入');
  await expect(apply).toBeDisabled();
  await cancel();
  // A tilted fixture presents the same side as an undercut. Limit A to
  // +/- 50 degrees to check that it isn't offered as an accessible wall.
  const a=15*Math.PI/180,c=Math.cos(a),s=Math.sin(a);
  side.setups[0].model_axes=[[1,0,0],[0,c,s],[0,-s,c]];
  await page.evaluate(part=>openPart(part,0,'cad'),side);
  await chooseFeatures();
  await list.getByLabel('倒扣候選 · Face2').check();
  await successful();
  await expect(dialog.locator('.auto-rows')).toContainText('A105°');
  await apply.click();
  await checkNC();
  side.machine.limits[3]=[-50,50];
  await page.evaluate(part=>openPart(part,0,'cad'),side);
  await chooseFeatures();
  await expect(list.getByLabel(/倒扣候選 · Face2/)).toBeDisabled();
  await expect(list).toContainText('超出旋轉軸行程');
  await cancel();

  await page.evaluate(cad=>{
    const p=newMillPart('Feature plan');
    p.tool_library_name='Available cutters';
    p.tools=[newProjectTool(p,'flat',4,1),newProjectTool(p,'drill',6,2),
      {...newProjectTool(p,'drill',6,3),flute_mm:20,stickout_mm:30}];
    Object.assign(p.tools[0],{flute_mm:12,stickout_mm:22});
    p.setups[0].model_origin_mm=[0,0,0];
    p.cad=cad;
    openPart(p,0,'cad');
  },featureModel());
  await chooseFeatures();
  await list.getByRole('button',{name:'全選候選特徵'}).click();
  await done();
  await expect(list.locator('input:enabled:not(:checked), input:disabled:checked')).toHaveCount(0);
  await expect(apply).toBeDisabled(); // no matching drill for the blind hole
  await list.getByRole('button',{name:'清除特徵選取'}).click();
  await done();
  await expect(list.locator('input:checked')).toHaveCount(0);
  await list.getByLabel(/封閉口袋 · PocketFloor/).check();
  await successful();
  await list.getByLabel(/孔 × 2 · Ø6/).check();
  await successful();
  await expect(dialog.locator('.auto-rows button')).toHaveCount(2);
  const blind=list.getByLabel(/孔 × 1 · Ø4/);
  await blind.check();
  await done();
  await expect(dialog.getByRole('status')).toContainText('找不到可用');
  await expect(apply).toBeDisabled();
  expect(await page.evaluate(()=>partDraft.operations)).toEqual([]);
  await blind.uncheck();
  await successful();
  await apply.click();
  const features=await checkNC();
  expect(features.operations.map(o=>[o.job.method,o.tool])).toEqual([['poly_pocket','T1'],['drill','T3']]);
  expect(features.operations[0].job.parameters.poly_islands).toHaveLength(1);
  expect(features.operations[1].hole_edges).toEqual(['H1','H2']);
  expect(page.errors).toEqual([]);
  return 'Verified sidewall and undercut indexing, reach constraints, drill grouping, island pockets, duplicate suppression and NC readback.';
});
