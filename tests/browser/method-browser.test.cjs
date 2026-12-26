// Pick and edit methods through the actual workbench. No default draft on cancellation.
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
  const dialog=page.locator('dialog.method-browser');
  const open=()=>btn('選工法新增').click();
  const cancel=()=>btn('取消',dialog).click();
  const status=page.locator('#status');
  const list=dialog.locator('.method-list');
  const search=dialog.locator('input[type=search]');
  const active=list.locator('[aria-selected=true]');
  const filter=dialog.getByLabel('工法條件');
  const rows=page.locator('.cam-tree .tree-row[data-op]');
  const drafts=page.locator('.cam-tree .tree-row[data-draft]');
  const initial=await page.evaluate(()=>partDraft);
  const keys=Object.keys(h.readJson('data/methods.json').methods);
  await open();
  await expect(list.getByRole('option')).toHaveCount(52);
  for (const key of ['centerline','mesh_trace'])
    await expect(list.locator('[data-method="'+key+'"]')).toHaveCount(1);
  await filter.selectOption('all');
  expect((await list.getByRole('option').evaluateAll(ns=>ns.map(n=>n.dataset.method))).sort()).toEqual(keys.sort());
  await search.fill('live face pocket');
  await expect(active).toHaveAttribute('data-method','live_face_pocket');
  await expect(btn('建立草稿',dialog)).toBeDisabled();
  await expect(dialog).toContainText('目前機型不支援');
  await search.fill('mesh_adaptive');
  await expect(btn('建立草稿',dialog)).toBeDisabled();
  await search.fill('不存在的工法');
  await expect(list.getByRole('option')).toHaveCount(0);
  await expect(btn('加入清單',dialog)).toBeDisabled();
  await btn('清除篩選',dialog).click();
  await search.fill('drill');
  await expect(active).toHaveAttribute('data-method','drill');
  await search.press('ArrowDown');
  await expect(active).not.toHaveAttribute('data-method','drill');
  await search.press('ArrowUp');
  await btn('設為常用',dialog).click();
  await filter.selectOption('star');
  await expect(list.getByRole('option')).toHaveCount(1);
  await btn('加入清單',dialog).click();
  await btn('移除清單第 1 道工法',dialog).click();
  await expect(btn('建立草稿',dialog)).toBeEnabled();
  await cancel();
  await expect(drafts).toHaveCount(0);
  expect(await page.evaluate(()=>partDraft)).toEqual(initial);

  // Reuse one selected face for two different surface paths.
  await page.getByLabel('STEP 原生面').selectOption(['Face3']);
  await open();
  await filter.selectOption('picked');
  await search.fill('mesh radial');
  await expect(dialog.getByLabel('加工幾何來源')).toHaveValue('reuse');
  await expect(dialog.getByLabel('刀具選擇')).toHaveValue('T3');
  await btn('加入清單',dialog).click();
  await search.fill('mesh_spiral');
  await btn('加入清單',dialog).click();
  await btn('建立清單內 2 道草稿',dialog).click();
  await expect(drafts).toHaveCount(2);
  expect(await page.evaluate(()=>partToolpathDrafts(partDraft).map(x=>[x.job.method,x.ids,x.setup,x.tool]))).toEqual([
    ['mesh_radial',['Face3'],'top','T3'],['mesh_spiral',['Face3'],'top','T3']
  ]);
  expect(await page.evaluate(()=>partDraft)).toEqual(initial);
  await expect(page.locator('.geometry-read')).toHaveText('已選 1 個幾何');
  await h.stage(page,'輸出');
  await expect(btn('回讀並匯出整件 NC')).toBeDisabled();
  await page.locator('.pending-toolpaths button').filter({hasText:'OP5'}).click();
  await btn('計算刀路').click();
  await expect(status).toContainText('已計算 OP5',wait);
  await drafts.first().click();
  await btn('計算刀路').click();
  await expect(status).toContainText('已計算 OP6',wait);
  await expect(drafts).toHaveCount(0);
  const finished=await page.evaluate(()=>partDraft);
  expect(finished.operations.slice(4).map(o=>[o.job.method,o.faces,o.tool])).toEqual([
    ['mesh_radial',['Face3'],'T3'],['mesh_spiral',['Face3'],'T3']
  ]);
  await h.stage(page,'輸出');
  await expect(btn('回讀並匯出整件 NC')).toBeEnabled(wait);
  const nc=await h.download(page,()=>btn('回讀並匯出整件 NC').click());
  expect(nc.toString()).toEqual(h.engine(['post'],finished).nc);
  expect(h.engine(['verify'],{project:finished,nc:nc.toString()}).lines).toBeGreaterThan(0);

  await h.stage(page,'工序');
  await rows.first().click();
  await btn('下移').click();
  await expect(status).toContainText('必須排在 rest 之前');
  await btn('刪除').click();
  await expect(status).toContainText('剩料仍供 rest');
  expect(await page.evaluate(()=>partDraft)).toEqual(finished);
  await rows.last().click();
  await btn('搜尋並切換工法').click();
  await search.fill('自由曲面放射');
  await btn('切換工法',dialog).click();
  await expect(page.getByLabel('刀路加工工法')).toHaveValue('mesh_radial');
  expect(await page.evaluate(()=>partDraft)).toEqual(finished);
  await btn('放棄修改').click();
  await expect(page.getByLabel('刀路加工工法')).toHaveValue('mesh_spiral');

  // Check compact layout and bilingual search under the English locale.
  await page.locator('#ui-language').selectOption('en');
  await page.setViewportSize({width:390,height:780});
  await page.locator('.cad-drawers [data-drawer=view]').click();
  await btn('Add by method').click();
  await dialog.getByLabel('Method filter').selectOption('star');
  await expect(active).toHaveAttribute('data-method','drill');
  await search.fill('直鑽');
  await expect(active).toHaveAttribute('data-method','drill');
  expect(await dialog.evaluate(d=>d.scrollWidth-d.clientWidth)).toBeLessThanOrEqual(1);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await page.setViewportSize({width:1366,height:768});
  await page.locator('#ui-language').selectOption('zh-TW');
  for (const [mode,n] of [['B 車床',8],['C 車銑複合',16]]){
    await btn(mode).click();
    await open();
    await expect(list.getByRole('option')).toHaveCount(n);
    await cancel();
  }
  expect(page.errors).toEqual([]);
  return 'All '+keys.length+' methods indexed, machine restrictions, keyboard and bilingual filters, two CAD drafts, dependency protection, edit/discard and complete NC verified.';
});
