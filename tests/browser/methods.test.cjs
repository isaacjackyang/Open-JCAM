// Offline coverage for selecting, modifying and exporting each method family.
'use strict';
const h = require('./harness.cjs');
const { expect } = h;

h.run(async ({ cleanup }) => {
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, { viewport: { width: 1440, height: 950 } });
  await page.context().setOffline(true);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT, 'dist/Open-JCAM-Setup.html'), 'utf8'));
  const button = (name, exact) => page.getByRole('button', { name, exact });
  await button('工法庫', true).click();
  const family = page.getByLabel('工法分類');
  const operation = page.getByLabel('加工工法', { exact: true });
  const ready = async () => {
    await page.getByText('已產生 ', { exact: false }).filter({ visible: true }).first().waitFor();
    await expect(button('下載刀位')).toBeEnabled();
  };
  await ready();
  const saved = await h.download(page, () => button('儲存工法專案').click());
  expect(JSON.parse(saved).method).toBe('poly_pocket');
  await page.getByText('編輯加工參數與幾何').click();
  const boundary = page.locator('#content textarea').first();
  const original = await boundary.inputValue();
  await boundary.fill('[');
  await expect(button('計算工法刀路')).toBeDisabled();
  await boundary.fill(original);
  await expect(button('下載刀位')).toBeDisabled();
  await button('計算工法刀路').click();
  await ready();
  h.assert(String(await h.download(page, () => button('回讀並匯出工法 NC').click())).includes('M30'), 'NC ends with M30');
  for (const [group, key] of [[2, 'tap'], [3, 'zrough'], [4, 'scallop'], [5, 'index5_pocket'], [6, 'live_radial_slot']]) {
    await family.selectOption(String(group));
    await operation.selectOption(key);
    await ready();
    if (group === 3) {
      await operation.selectOption('mesh_rough');
      await ready();
      await page.getByLabel('開粗工件 STL', { exact: true }).setInputFiles(h.path.join(h.ROOT, 'examples/crown.stl'));
      await page.waitForFunction("document.querySelector('[aria-label=\"加工工法\"]').value==='mesh_rough' && methodDrafts.get('mesh_rough').parameters.mesh.length>2");
      await ready();
      await operation.selectOption('zrough');
      await ready();
      await button('計算工序剩料').click();
      await page.getByText('取樣移除量 ', { exact: false }).waitFor();
      await button('用較小刀清除剩料').click();
      await ready();
      expect(await operation.inputValue()).toBe('rest_rough');
      const p = JSON.parse(await h.download(page, () => button('儲存工法專案').click())).parameters;
      h.assert(p.dia === 2 && Math.min(...p.stock_grid.map((r) => Math.min(...r))) < 0, 'rest stock handed over');
    }
    if (group === 6) await expect(button('回讀並匯出工法 NC')).toBeDisabled();
  }
  await page.locator('#file').setInputFiles(h.file('test.method.json', saved, 'application/json'));
  await page.waitForFunction("document.querySelector('[aria-label=\"加工工法\"]').value==='poly_pocket'");
  await ready();
  await page.setViewportSize({ width: 390, height: 844 });
  h.assert(await page.evaluate('document.documentElement.scrollWidth<=innerWidth'), 'no horizontal scroll');
  h.assert(!page.errors.length, page.errors.join('\n'));
  return 'All six method families ran offline with rest handover, NC download, editing and reopen.';
});
