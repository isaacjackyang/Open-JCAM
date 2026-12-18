// The offline batch inspector must preserve the current project and every
// unchecked draft until an explicit, successful, single-history-step commit.
'use strict';
const h=require('./harness.cjs');
const {expect}=h;
const {pathToFileURL}=require('node:url');
const wait={timeout:60000};
h.run(async({cleanup})=>{
  const browser=await h.launch();
  cleanup(()=>browser.close());
  const page=await h.newPage(browser,{viewport:{width:1366,height:768}});
  await page.context().setOffline(true);
  await page.goto(pathToFileURL(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html')).href);
  const btn=(name,scope=page)=>scope.getByRole('button',{name,exact:true});
  const project=()=>page.evaluate(()=>partDraft);
  const pending=()=>page.evaluate(()=>partToolpathDrafts(partDraft).map(d=>[d.id,d.job.method,d.ids,d.setup,d.tool]));
  const initial=await project();
  const expected=[
    ['OP5','mesh_radial',['Face3'],'top','T3'],
    ['OP6','mesh_spiral',['Face3'],'top','T3'],
    ['OP7','mesh_radial',['Face3'],'top','T3'],
    ['OP8','mesh_spiral',[],'top','T3']
  ];
  await page.getByLabel('STEP 原生面').selectOption(['Face3']);
  await btn('選工法新增').click();
  const picker=page.locator('dialog.method-browser');
  for(const [id,method] of expected) {
    await picker.locator('input[type=search]').fill(method);
    const geometry=picker.getByLabel('加工幾何來源');
    await expect(geometry).toHaveValue('reuse');
    if(id==='OP8')await geometry.selectOption('pick');
    await btn('加入清單',picker).click();
  }
  await btn('建立清單內 4 道草稿',picker).click();
  expect(await pending()).toEqual(expected);
  const batch=page.getByRole('dialog',{name:'批次試算草稿'});
  const open=()=>btn('批次試算草稿').click();
  const cancel=()=>btn('取消',batch).click();
  const box=id=>batch.getByRole('checkbox',{name:id,exact:true});
  const row=id=>batch.locator('section > div').filter({has:page.getByRole('checkbox',{name:id,exact:true})});
  const preview=btn('試算刀路',batch), apply=btn('套用已試算草稿',batch);
  const report=batch.locator('.edit-check');

  // Existing edits must be resolved independently of the queued additions.
  await page.locator('.tree-row[data-op]').filter({hasText:'holes'}).first().click();
  const safe=page.locator('.toolpath-editor [data-param="safe"]');
  await safe.fill('8');
  await open();
  await expect(batch).toContainText('請先重算或放棄既有工序的修改');
  await expect(preview).toBeDisabled();
  await expect(apply).toBeDisabled();
  await cancel();
  await expect(safe).toHaveValue('8');
  await btn('放棄修改').click();
  await expect(safe).toHaveValue('4');

  await open();
  await expect(box('OP8')).toBeDisabled();
  await expect(box('OP8')).not.toBeChecked();
  await expect(row('OP8')).toContainText('選取加工幾何');
  await expect(box('OP7')).toBeChecked();
  await box('OP7').uncheck();
  await expect(apply).toBeDisabled();
  // Cancel before the animation frame hands the project to the planner.
  await preview.evaluate(b=>{b.click();b.click();});
  await expect(batch).toContainText('已取消試算');
  await expect(apply).toBeDisabled();
  expect(await project()).toEqual(initial);
  expect(await pending()).toEqual(expected);

  async function calculatePair(){
    await expect(batch).toContainText('已選 2 道草稿');
    await preview.click();
    await expect(batch).toContainText('試算完成，尚未套用。',wait);
    await expect(report).toHaveAttribute('data-verdict',/^(passed|limited)$/);
    await expect(report).toContainText('僅供虛擬驗證');
    for(const id of ['OP5','OP6']) {
      await expect(row(id)).toContainText('Face3');
      await expect(row(id)).toContainText(/T3 · [1-9]\d* 個刀位/);
    }
    await expect(row('OP7')).not.toContainText('個刀位');
    await expect(apply).toBeEnabled();
    expect(await project()).toEqual(initial);
  }
  await cancel();
  await open();
  await box('OP7').uncheck();
  await calculatePair();
  await box('OP6').uncheck();
  await expect(apply).toBeDisabled();
  await expect(report).toBeHidden();
  await expect(row('OP5')).not.toContainText('個刀位');
  await box('OP6').check();
  await expect(apply).toBeDisabled();
  await calculatePair();
  await cancel();
  expect(await project()).toEqual(initial);
  expect(await pending()).toEqual(expected);

  await open();
  await box('OP7').uncheck();
  await calculatePair();
  await apply.click();
  await expect(batch).toHaveCount(0);
  await expect(page.locator('#status')).toContainText('已重算 2 道修改');
  const applied=await project();
  expect(applied.operations.slice(0,4)).toEqual(initial.operations);
  expect(applied.operations.slice(4).map(o=>[o.id,o.job.method,o.faces,o.setup,o.tool])).toEqual(expected.slice(0,2));
  expect(await pending()).toEqual(expected.slice(2));
  await btn('復原').click();
  expect(await project()).toEqual(initial);
  expect(await pending()).toEqual(expected.slice(2));
  await btn('重做').click();
  expect(await project()).toEqual(applied);
  expect(await pending()).toEqual(expected.slice(2));
  await h.stage(page,'輸出');
  await expect(btn('回讀並匯出整件 NC')).toBeDisabled();
  expect(page.errors).toEqual([]);
  return 'Inspected OP5 and OP6, invalidated stale selections, canceled and applied once, restored history and preserved OP7 and OP8.';
});
