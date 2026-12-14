// The complete offline part workflow on the Rust/WASM worker.
'use strict';
const h = require('./harness.cjs');
const { expect } = h;

h.run(async ({ cleanup }) => {
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, { viewport: { width: 1400, height: 1000 } });
  // Loading another example asks before discarding the edited project.
  page.on('dialog', dialog => dialog.accept());
  await page.context().setOffline(true);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT, 'dist/Open-JCAM-Setup.html'), 'utf8'));
  page.setDefaultTimeout(25000);
  const button = (name, exact) => page.getByRole('button', { name, exact });
  await button('工序清單', true).click();
  const run = button('驗證整件');
  const exportNc = button('回讀並匯出整件 NC');
  const program = async () => {
    await run.click();
    await expect(exportNc).toBeEnabled({ timeout: 30000 });
    return String(await h.download(page, () => exportNc.click()));
  };
  const text = await program();
  expect(text.split('M6').length - 1).toBe(4);
  const mapping = JSON.parse(await h.download(page, () => button('下載 NC 行號對照').click()));
  expect(mapping.at(-1).last_line).toBe(text.split('\n').filter((l, i, a) => i < a.length - 1 || l).length);
  await page.getByLabel('整件模擬視圖').selectOption('machine');
  await page.getByLabel('整件軌跡位置').fill('15');
  await button('播放軌跡').click();
  await button('暫停播放').click();
  await button('載入 XYZC 軸套').click();
  h.assert((await program()).includes('M66'), 'M66 in the mill-turn program');
  // A new machine action is assigned to an operation without editing JSON.
  await page.getByText('零件機台與後處理', { exact: true }).click();
  await page.getByText('整件機台 M 碼', { exact: true }).click();
  await page.getByLabel('整件機台 M 碼項目').selectOption('new');
  await page.getByLabel('機台動作識別碼').fill('conveyor');
  await page.getByLabel('M 碼號碼', { exact: true }).fill('129');
  await button('儲存整件機台 M 碼').click();
  await expect(page.getByLabel('整件機台 M 碼項目').locator('option', { hasText: 'conveyor' })).toHaveCount(1);
  await page.getByText('工序切削參數與機台動作', { exact: true }).click();
  await page.getByLabel('工序前可用動作').selectOption('conveyor');
  await button('加入工序前動作').click();
  await button('套用工序設定').click();
  h.assert((await program()).includes('M129'), 'M129 before the operation');
  await button('載入 XYZC 干涉試件').click();
  await run.click();
  await expect(page.getByText('wrap · holder / jaw3 · 刀位 3', { exact: false })).toBeVisible({ timeout: 30000 });
  await expect(exportNc).toBeDisabled();
  await button('載入 XYZC 軸套').click();
  const blob = await h.download(page, () => button('儲存零件專案').click());
  await button('載入斜面定位板').click();
  await page.locator('#file').setInputFiles(h.file('test.part.json', blob, 'application/json'));
  await expect(page.getByLabel('零件名稱')).toHaveValue('虛擬 XYZC 軸套');
  await button('載入 3+2 側壁').click();
  await run.click();
  await expect(exportNc).toBeEnabled();
  await expect(page.getByText('side-finish · 選用 A 90° / C 0°')).toBeVisible();
  await page.getByText('零件機台與後處理', { exact: true }).click();
  await page.getByText('用量測點校正 A/C 旋轉中心').click();
  await page.getByLabel('A、C 旋轉量測點 JSON').setInputFiles(h.path.join(h.ROOT, 'examples/virtual-pivot.calibration.json'));
  await expect(button('採用量測中心')).toBeEnabled();
  h.assert(!page.errors.length, page.errors.join('\n'));
  return 'Offline part tree, complete milling and XYZC programs, NC source map, save and reopen passed.';
});
