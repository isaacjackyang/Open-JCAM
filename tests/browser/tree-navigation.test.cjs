'use strict';
const h=require('./harness.cjs');
const {expect}=h;

h.run(async ({cleanup})=>{
  const browser=await h.launch();
  cleanup(()=>browser.close());
  const page=await h.newPage(browser,{viewport:{width:1366,height:768}});
  await page.context().setOffline(true);
  await page.setContent(h.fs.readFileSync(process.argv[2] || h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html'),'utf8'));
  const keys=page.keyboard, nav=page.locator('.cad-drawers');
  const tab=name=>nav.locator('[data-drawer="'+name+'"]');
  const filter=page.locator('.tree-filter');
  const fits=async()=>h.assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'page scrolls horizontally');
  const focusVisible=async row=>{
    await expect(row).toBeFocused();
    await expect.poll(()=>row.evaluate(b=>{
      const r=b.getBoundingClientRect(),t=b.closest('.tree').getBoundingClientRect();
      return r.top>=Math.max(t.top,0)-1 && r.bottom<=Math.min(t.bottom,innerHeight)+1;
    })).toBe(true);
  };
  for(const width of [390,480]){
    await page.setViewportSize({width,height:780});
    await expect(tab('view')).toHaveAttribute('aria-pressed','true');
    await expect(page.locator('.cad-stage canvas.axis-canvas').first()).toBeInViewport({ratio:0.5});
    await fits();
    h.assert(await nav.evaluate(n=>new Set([...n.children].map(b=>b.offsetTop)).size===1),'pane buttons should share a row');
    h.assert(await page.locator('.ws-flow').evaluate(n=>new Set([...n.querySelectorAll('button')].map(b=>b.offsetTop)).size===1),'workflow wraps');
  }
  await page.setViewportSize({width:1366,height:768});
  const part=h.fixture('arc.part.json');
  const prefix='Finishing_long_operation_name_';
  part.operations=Array.from({length:50},(_,i)=>({...part.operations[0],id:prefix+i}));
  await page.getByLabel('工件專案檔').setInputFiles(h.file('many.part.json',part,'application/json'));
  const ops=page.locator('.tree-row[data-op]:visible');
  await expect(ops).toHaveCount(50,{timeout:60000});
  await page.locator('#ui-language').selectOption('en');
  const nextY=async()=>(await ops.nth(3).boundingBox()).y;
  const initialY=await nextY();
  await ops.nth(2).hover();
  await expect(ops.nth(2)).toHaveAttribute('title',new RegExp(prefix+'2'));
  h.assert(Math.abs(await nextY()-initialY)<1,'hover moved an adjacent operation');
  await fits();
  await ops.first().focus();
  await keys.press('End');
  await focusVisible(ops.last());
  await keys.press('ArrowUp');
  await keys.press('Enter');
  await focusVisible(ops.nth(48));
  await expect(ops.nth(48)).toHaveAttribute('aria-selected','true');
  h.assert(await ops.nth(48).locator('.tree-label').evaluate(el=>el.scrollWidth<=el.clientWidth+1),'long name clipped');
  await keys.press('ArrowLeft');
  const setup=page.locator('.tree-group:focus');
  await expect(setup).toHaveAttribute('aria-expanded','true');
  await keys.press('ArrowLeft');
  await expect(setup).toHaveAttribute('aria-expanded','false');
  await expect(ops).toHaveCount(0);
  await keys.press('ArrowRight');
  await keys.press('ArrowDown');
  await expect(ops.first()).toBeFocused();
  // A simulated collision associates both sides of the event with the tree.
  await filter.selectOption('issues');
  await expect(ops).toHaveCount(0);
  await expect(page.locator('.tree-tools')).toBeHidden();
  await page.evaluate(()=>recordInspectionIssues(partDraft,[{op:partDraft.operations[2].id,peer_op:partDraft.operations[45].id}]));
  await expect(ops).toHaveCount(2);
  await filter.focus();await keys.press('Tab');
  await focusVisible(ops.first());
  await expect(ops.first()).toHaveAttribute('data-op','2');
  await keys.press('ArrowDown');
  await expect(ops.last()).toBeFocused();
  await expect(ops.last()).toHaveAttribute('data-op','45');
  await filter.selectOption('all');
  await page.locator('#ui-language').selectOption('zh-TW');
  await page.getByLabel('刀路名稱').fill('edited48');
  await ops.last().focus();
  await keys.press('ArrowLeft');await keys.press('ArrowLeft');
  await expect(ops).toHaveCount(0);
  await filter.selectOption('pending');
  await expect(ops).toHaveCount(1);
  await expect(ops).toHaveAttribute('data-op','48');
  await filter.selectOption('issues');
  await expect(ops).toHaveCount(0);
  await expect(page.locator('.tree-filter-info')).toContainText('請先套用修改');
  await filter.selectOption('all');
  await expect(ops).toHaveCount(0);
  await filter.selectOption('pending');
  await page.setViewportSize({width:650,height:768});
  await nav.getByText('模型視圖').click();
  await expect(page.locator('.cad-stage')).toBeVisible();
  await expect(page.locator('.cam-tree')).toBeHidden();
  await nav.getByText('特徵樹').click();
  await expect(ops).toBeVisible();
  await nav.getByText('加工參數').click();
  await expect(page.getByLabel('刀路名稱')).toHaveValue('edited48');
  await page.setViewportSize({width:390,height:780});
  await tab('settings').focus();await keys.press('ArrowLeft');
  await expect(tab('tree')).toBeFocused();
  await page.locator('.tree-autopath').click();
  await expect(tab('tree')).toHaveAttribute('aria-pressed','true');
  await expect(ops.first()).toBeInViewport({ratio:0.85});
  await ops.first().focus();await keys.press('ArrowLeft');await keys.press('ArrowLeft');
  await expect(setup).toHaveAttribute('aria-expanded','false');
  await keys.press('ArrowRight');await keys.press('ArrowRight');
  await focusVisible(ops.first());
  await keys.press('Enter');await focusVisible(ops.first());
  await expect(tab('tree')).toHaveAttribute('aria-pressed','true');
  await filter.selectOption('all');
  await page.locator('.tree-group').last().click();
  await expect(ops).toHaveCount(50);
  await ops.first().focus();await keys.press('End');
  await focusVisible(ops.last());
  h.assert(await page.locator('.tree').evaluate(t=>t.scrollTop>0 && t.scrollHeight>t.clientHeight),'long list must scroll inside tree');
  await fits();
  await ops.last().click();
  await expect(tab('settings')).toHaveAttribute('aria-pressed','true');
  await expect(page.getByLabel('刀路名稱')).toHaveValue(prefix+'49');
  await tab('settings').focus();await keys.press('ArrowRight');
  await expect(tab('view')).toBeFocused();
  await expect(page.locator('.cad-stage')).toBeVisible();
  await fits();
  // On the laptop and a phone, keep the mill-turn checkboxes independent of the
  // adjacent title width. The modal must fit without horizontal panning.
  await page.setViewportSize({width:1366,height:768});
  await page.locator('.machine-modes [data-mode="combined"]').click();
  await page.getByRole('button',{name:'自動車銑',exact:true}).click();
  const dialog=page.locator('dialog.compound-batch');
  await expect(dialog.locator('legend input[type=checkbox]')).toHaveCount(3);
  for(const width of [1366,390]){
    await page.setViewportSize({width,height:768});
    h.assert(await dialog.evaluate(d=>d.clientWidth>=d.scrollWidth && [...d.querySelectorAll('legend input')].every(
      input=>input.offsetWidth===16 && input.offsetHeight===16 && input.nextElementSibling.clientHeight<=24
    )),'mill-turn dialog controls clipped or squeezed');
    await fits();
  }
  expect(page.errors).toEqual([]);
  return '50 operations, stable hover, keyboard focus, folded groups, pending and issue filters, 390/480/650/1366px layouts';
});
