'use strict';
// Exercise actual edits in the standalone workbench. The browser context and
// static origin are new for this test, with no native host or seeded ledger.
const h=require('./harness.cjs');
const {expect}=h;
h.run(async({cleanup})=>{
  const server=await h.staticServer();cleanup(server.close);
  const browser=await h.launch();cleanup(()=>browser.close());
  const page=await h.newPage(browser,{timezoneId:'Asia/Taipei',viewport:{width:1280,height:920}});
  page.setDefaultTimeout(15000);
  const monday='2027-01-04T';
  await page.clock.setFixedTime(new Date(monday+'08:00:00+08:00'));
  await page.goto(server.url+'/Open-JCAM-Setup.html');
  const dialog=page.locator('.fs-dialog');
  const stock=dialog.locator('.fs-resources'),side=dialog.locator('.fs-side');
  const action=(id,scope=dialog)=>scope.locator('[data-schedule="'+id+'"]');
  const field=id=>dialog.locator('[data-input="'+id+'"]');
  const input=(scope,id)=>scope.locator('[data-resource="'+id+'"]');
  const row=kind=>dialog.locator('[data-resource-row="'+kind+'"]');
  const read=()=>page.evaluate(()=>factoryScheduleIO());
  const open=()=>page.locator('[data-factory=schedule]').click();
  const close=async()=>{await action('close').click();await expect(dialog).toHaveCount(0);};
  const order=dialog.locator('[data-order="WO-801"]');
  const edit=async()=>{await action('edit',order).click();await action('need-list').click();};
  const saveJob=async()=>{await action('commit').click();await expect(action('new')).toBeVisible();};
  await expect(page.locator('meta[name=axiscam-step]')).toHaveCount(0);
  expect((await read()).revision).toBe(0);
  await open();
  await field('machine').fill('MC-01');
  await field('rate').fill('900');
  await action('save-settings').click();
  await expect.poll(async()=>(await read()).machines).toEqual([{id:'MC-01',rate:900}]);

  // A bad paste must not apply the earlier valid row. A second paste updates
  // on-hand quantity without replacing the separately entered receipt.
  await action('resources').click();
  const paste=async text=>{
    await input(stock,'paste').fill(text);
    await action('resource-import').click();
  };
  await stock.locator('.fr-bulk summary').click();
  await paste('material\t6061-T6\t3\nmaterial\t6061-T6\t4');
  await expect(row('resource')).toHaveCount(0);
  await expect(stock.locator('.fr-bulk [role=status]')).toBeVisible();
  await paste('material\t6061-T6\t3\noperator\tCNC\t1\ninspect\tCMM\t1');
  await expect(row('resource')).toHaveCount(3);
  await action('resource-receipt',row('resource').first()).click();
  await input(row('receipt'),'at').fill(monday+'10:00');
  await input(row('receipt'),'qty').fill('4');
  await stock.locator('.fr-bulk summary').click();
  await paste('material,6061-T6,4');
  await expect(row('resource')).toHaveCount(3);
  await expect(input(row('receipt'),'qty')).toHaveValue('4');
  await input(stock,'pick').selectOption('0');
  await input(stock,'pick').selectOption('1');
  await input(row('default').last(),'minutes').fill('10');
  expect((await read()).resources).toBeUndefined();
  await action('resource-save').click();
  await expect(stock).toBeHidden();
  const defaults=[{kind:'material',id:'6061-T6',qty:0,minutes:0},
    {kind:'operator',id:'CNC',qty:1,minutes:10}];
  const receipt={at:Date.parse(monday+'10:00:00+08:00'),qty:4};
  const saved=await read();
  expect(saved.defaults).toEqual(defaults);
  expect(saved.resources[0]).toEqual({kind:'material',id:'6061-T6',capacity:4,receipts:[receipt]});
  await action('resources').click();
  await action('resource-receipt-delete').click();
  await action('resource-cancel').click();
  expect(await read()).toEqual(saved);

  // The default material requirement scales with batch quantity. The order
  // waits for stock at 10:00, runs for an hour, then needs 15 min of inspection.
  await action('new').click();
  await field('id').fill('WO-801');
  await field('qty').fill('8');
  await field('minutes').fill('60');
  const delivery=dialog.locator('[data-result=delivery]');
  await expect(delivery).toContainText('11:00');
  await expect(dialog.locator('.fr-tile[data-kind=material]')).toHaveAttribute('data-level','wait');
  await action('need-list').click();
  await expect(row('need')).toHaveCount(2);
  await input(side,'pick').selectOption('2');
  await expect(action('commit')).toBeDisabled();
  await input(row('need').last(),'minutes').fill('15');
  await expect(delivery).toContainText('11:15');

  // An unknown tool cannot silently turn into available stock. Fill from the
  // current draft, review capacity and verify the job still awaits confirmation.
  await action('need-add').click();
  await input(row('need').last(),'id').fill('D10');
  await expect(action('commit')).toBeDisabled();
  await expect(dialog.locator('[data-shortage="WO-801"]')).toContainText('D10');
  await action('resources').click();
  await action('resource-fill').click();
  const tool=row('resource').last();
  await expect(input(tool,'id')).toHaveValue('D10');
  await expect(input(tool,'capacity')).toHaveValue('');
  await action('resource-save').click();
  await expect(stock).toBeVisible();
  expect(await read()).toEqual(saved);
  await input(tool,'capacity').fill('1');
  await action('resource-save').click();
  await expect(stock).toBeHidden();
  expect((await read()).jobs).toEqual([]);
  await expect(delivery).toContainText('11:15');
  await saveJob();
  await close();await page.reload();
  const stored=await read();
  expect(stored.resources).toEqual([...saved.resources,{kind:'tool',id:'D10',capacity:1,receipts:[]}]);
  expect(stored.defaults).toEqual(defaults);
  expect(stored.jobs).toHaveLength(1);
  expect(stored.jobs[0]).toMatchObject({id:'WO-801',assigned:'MC-01',qty:8,needs:[...defaults,
    {kind:'inspect',id:'CMM',qty:1,minutes:15},{kind:'tool',id:'D10',qty:1,minutes:0}]});

  // No explicit requirements means inherit defaults. An explicit empty list
  // means opt out. Both states must survive an actual reload of the page.
  await open();
  await expect(order).toContainText('11:15');
  await edit();
  await action('need-reset').click();
  await saveJob();
  await close();await page.reload();
  expect((await read()).jobs[0]).not.toHaveProperty('needs');
  await open();
  await expect(order).toContainText('11:00');
  await edit();
  await expect(row('need')).toHaveCount(2);
  for(let i=0;i<2;i++)await action('need-delete').first().click();
  await saveJob();
  await close();await page.reload();
  const cleared=await read();
  expect(cleared.defaults).toEqual(defaults);
  expect(cleared.jobs[0].needs).toEqual([]);
  await open();
  await expect(order).toContainText('09:00');
  await close();
  expect(page.errors).toEqual([]);
});
