'use strict';
// Offline workspace regressions from the original browser_workspace.py flow.
const h = require('./harness.cjs');
const { expect } = h;

h.run(async ({ cleanup }) => {
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, { viewport: { width: 1440, height: 900 } });
  await page.context().setOffline(true);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT, 'dist/Open-JCAM-Setup.html'), 'utf8'));
  const button = name => page.getByRole('button', { name, exact: true });
  const tree = page.getByRole('tree', { name: '加工特徵樹' });
  const item = text => tree.getByRole('treeitem').filter({ hasText: text });
  const wait = { timeout: 60000 };
  await expect(tree).toBeVisible();

  const resources = page.locator('#workspace .ws-more');
  const toggle = resources.locator('summary');
  const menu = resources.locator('.ws-menu');
  for (const width of [390, 768, 1100, 1366, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth), String(width)).toBeLessThanOrEqual(width);
    for (const focusItem of [false, true]) {
      await toggle.press('Enter');
      await expect(menu).toBeInViewport({ ratio: 1 });
      if (focusItem) {
        await page.keyboard.press('Tab');
        await expect(menu.getByRole('button').first()).toBeFocused();
      } else await expect(toggle).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();
      await expect(toggle).toBeFocused();
    }
  }

  // Hold a real plan until its inputs have changed. Neither the saved operation
  // nor the newer edit may be replaced by this stale result.
  await item('holes').click();
  const safe = page.getByRole('spinbutton', { name: '淨空距離 (mm)', exact: true });
  const original = await page.evaluate(() => JSON.stringify(partDraft));
  await safe.fill('5');
  await expect(button('放棄修改')).toBeVisible();
  await page.evaluate(() => {
    const plan = timedPlan;
    timedPlan = async (...args) => {
      timedPlan = plan;
      const result = await plan(...args);
      await new Promise(resolve => { window.completePlan = resolve; });
      return result;
    };
  });
  await button('重新計算刀路').click();
  await page.waitForFunction(() => !!window.completePlan, null, wait);
  await safe.fill('6');
  await page.evaluate(() => { window.completePlan(); delete window.completePlan; });
  await expect(page.locator('.editor-feedback')).toContainText('專案已變更');
  await expect(safe).toHaveValue('6');
  expect(await page.evaluate(() => JSON.stringify(partDraft))).toBe(original);
  await button('放棄修改').click();
  await expect(safe).toHaveValue('4');

  // Cancel via the generic file picker, then confirm via the project picker.
  // Matching names and CAD hashes must not carry drafts across file loads.
  const project = h.fixture('sloped-plate.part.json');
  const identity = () => page.evaluate(() => [partDraft.name, partDraft.cad.sha256]);
  expect(await identity()).toEqual([project.name, project.cad.sha256]);
  await button('＋ 新增刀路').click();
  await page.getByLabel('刀路名稱').fill('pending');
  const prompts = [];
  page.on('dialog', async dialog => {
    prompts.push(dialog.message());
    if (prompts.length === 1) await dialog.dismiss();
    else await dialog.accept();
  });
  const file = h.file('sloped-plate.part.json', project);
  await page.locator('#file').setInputFiles(file);
  await expect.poll(() => prompts.length, wait).toBe(1);
  await expect(item('草稿')).toBeVisible();
  await expect(page.getByLabel('刀路名稱')).toHaveValue('pending');
  await page.getByLabel('工件專案檔').setInputFiles(file);
  await expect(page.locator('#status')).toContainText('已開啟 sloped-plate.part.json', wait);
  expect(prompts).toHaveLength(2);
  for (const prompt of prompts) expect(prompt).toContain('尚未儲存');
  expect(await identity()).toEqual([project.name, project.cad.sha256]);
  await expect(item('草稿')).toHaveCount(0);
  expect(await page.evaluate(() => hasPendingToolpaths(partDraft))).toBe(false);

  await h.stage(page, '模擬');
  const viewport = page.locator('.twin-viewport');
  await expect(viewport).toBeVisible(wait);
  // The completed panel keeps its label visible and collapses the bar.
  const progress = page.locator('.sim-progress .calc-progress.done');
  await expect(progress.getByText('已完成模擬', { exact: false })).toBeVisible(wait);
  await expect(progress.locator('[role=progressbar]')).toHaveAttribute('aria-valuenow', '100');
  expect(await page.evaluate(() => {
    const { stock } = twinCache.get(partDraft);
    return [stock.nx, stock.ny];
  })).toEqual([384, 288]);
  for (const width of [390, 1100, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const { view, hud } = await viewport.evaluate(root => {
      const rect = selector => {
        const { x, y, width, height } = root.querySelector(selector).getBoundingClientRect();
        return { x, y, width, height };
      };
      return { view: rect('.axis-canvas'), hud: rect('.twin-hud') };
    });
    expect(hud, String(width)).toEqual(view);
    expect(view.width).toBeGreaterThan(0);
    expect(view.height).toBeGreaterThan(0);
    expect(view.height).toBeLessThanOrEqual(900);
  }
  const preset = page.getByLabel('實體模擬 視角');
  await expect(preset).toHaveValue('iso');
  await preset.selectOption('top');
  await expect(preset).toHaveValue('top');
  const seek = page.getByLabel('模擬刀位');
  await button('跳至完工').click();
  await expect(seek).toHaveValue(await seek.getAttribute('max'));
  await button('跳至起點').press('Space');
  await expect(seek).toHaveValue('0');

  await button('毛坯去料與清角檢查').click();
  const stock = page.getByLabel('逐刀切削剩料圖');
  await expect(stock).toHaveAttribute('width', '384', wait);
  await expect(stock).toHaveAttribute('height', '288');
  await page.getByLabel('查看刀路結果').selectOption('0');
  expect(await stock.evaluate(canvas => {
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
    return new Set(new Uint32Array(pixels.data.buffer)).size;
  })).toBe(2);
  const snapshot = () => stock.evaluate(canvas => canvas.toDataURL());
  await button('完工').click();
  const finished = await snapshot();
  await page.getByLabel('材料著色').selectOption('tool');
  expect(await snapshot()).not.toBe(finished);
  await page.getByLabel('材料著色').selectOption('pass');
  await button('回到毛坯').click();
  expect(await snapshot()).not.toBe(finished);
  await button('完工').click();
  expect(await snapshot()).toBe(finished);
  await page.getByLabel('材料視角').selectOption('solid');
  await expect(page.locator('#material-inspection .cam-view canvas')).toBeVisible();
  await button('回到毛坯').click();
  await h.stage(page, '工序');
  await expect(page.getByLabel('STEP 原生面')).toBeVisible();
  expect(page.errors).toEqual([]);
  return 'Workspace menus at five widths, stale plan, replacement guards, twin HUD and reversible stock playback passed.';
});
