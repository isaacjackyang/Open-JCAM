// Offline end-to-end flow: STL surfaces, A/C projection, save/reopen, AC NC readback and stock,
// DXF, all five posts, the A/C solver, ball stock, XYZC events and a narrow viewport.
'use strict';
const h = require('./harness.cjs');
const { expect } = h;

function binaryStl(tris) {
  const data = Buffer.alloc(84 + tris.length * 50);
  data.write('solid binary mesh');
  data.writeUInt32LE(tris.length, 80);
  tris.forEach((tri, i) => tri.flat().forEach((v, k) => data.writeFloatLE(v, 84 + i * 50 + 12 + k * 4)));
  return data;
}

async function saved(page, click) {
  const [item] = await Promise.all([page.waitForEvent('download'), click()]);
  return { name: item.suggestedFilename(), path: await item.path() };
}

h.run(async ({ cleanup }) => {
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, { viewport: { width: 1350, height: 880 } });
  page.setDefaultTimeout(10000);
  await page.context().setOffline(true);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT, 'dist/Open-JCAM-Setup.html'), 'utf8'));
  const text = (t, exact = true) => page.getByText(t, { exact }).waitFor();
  const button = (name, exact) => page.getByRole('button', { name, exact });
  await page.evaluate('gotoPage(8)');
  await text('已完成曲面刀路與段內球刀包絡檢查。');
  await button('用此曲面產生五軸刀路').click();
  await text('已產生曲面五軸刀路。');
  await button('載入雙曲率試件').click();
  await text('104 個刀位 ·', false);
  const cursor = page.getByLabel('五軸曲面採樣點');
  expect(await cursor.getAttribute('max')).toBe('165');
  await cursor.fill('30');
  h.assert((await page.locator('.track output').innerText()).includes('31 / 166'), 'cursor readout');
  await page.getByText('五軸 NC 與回讀', { exact: true }).click();
  await button('產生 LinuxCNC 草稿').click();
  await text('1020 個 G93 進給段', false);
  const ncText = h.fs.readFileSync((await saved(page, () => button('下載已回讀 NC').click())).path, 'utf8');
  const area = page.getByLabel('LinuxCNC 程式（可編輯）');
  await area.fill(ncText.replaceAll('G93', 'G94'));
  await expect(button('下載已回讀 NC')).toBeDisabled();
  await button('回讀 NC 文字').click();
  await page.locator('#status.error').waitFor();
  await page.locator('input[accept=".ngc,.nc,text/plain"]').setInputFiles(h.file('part.ngc', ncText, 'text/plain'));
  await text('1020 個 G93 進給段', false);
  await button('從 NC 模擬剩料').click();
  await text('移除 338.750 mm³ · 定位接觸 7 個 NC 段');
  await button('定位到 NC 行').click();
  expect(await area.evaluate((e) => e.value.slice(0, e.selectionStart).split('\n').length)).toBe(111);
  await page.getByText('五軸 NC 與回讀', { exact: true }).click();
  const generated = await saved(page, () => button('儲存五軸曲面專案').click());
  await page.getByLabel('相鄰採樣點最大轉角 (°)').fill('0.01');
  await expect(button('檢視轉台與三維剩料')).toBeDisabled();
  await button('產生五軸刀路', true).click();
  await page.locator('#status.error').waitFor();
  await page.locator('#file').setInputFiles(generated.path);
  await text('104 個刀位 ·', false);
  await button('檢視轉台與三維剩料').click();
  await text('已求解 166 個刀位採樣點。');
  await button('計算三維剩料剖面').click();
  await text('定位段接觸毛坯 3 處。', false);
  await page.getByLabel('定位接觸刀位').selectOption('13');
  await button('顯示接觸段終點').click();
  h.assert(Number(await page.getByLabel('軸路徑採樣點').inputValue()) < 165, 'jumps to the contact end');

  await page.evaluate('gotoPage(8)');
  await button('切換至三軸銑削').click();
  await page.locator('input[accept=".stl"]').setInputFiles(h.path.join(h.ROOT, 'examples/crown.stl'));
  await text('crown.stl ·', false);
  await button('計算剩料與過切').click();
  await text('取樣最大過切');
  await page.locator('#post').selectOption('grbl');
  h.assert((await saved(page, () => button('回讀並匯出 NC').click())).name.endsWith('.nc'), 'NC file name');
  const project = await saved(page, () => button('儲存曲面專案').click());
  // Reopening the project re-renders the page; wait for it before choosing the next STL.
  const before = await page.locator('input[accept=".stl"]').elementHandle();
  await page.locator('#file').setInputFiles(project.path);
  await page.waitForFunction((input) => !input.isConnected, before);
  const model = binaryStl([[[0, 0, 0], [1, 0, 0.5], [0, 1, 0.5]]]);
  await page.getByLabel('STL 長度單位').selectOption('inch');
  await page.locator('input[accept=".stl"]').setInputFiles(h.file('units.stl', model));
  await text('units.stl ·', false);
  const inch = h.readJson((await saved(page, () => button('儲存曲面專案').click())).path);
  expect(inch.triangles_mm[0][1]).toEqual([25.4, 0, 12.7]);
  await page.locator('input[accept=".stl"]').setInputFiles(h.file('broken.stl', model.subarray(0, -2)));
  await page.locator('#status.error').waitFor();
  h.assert(await page.getByText('units.stl ·', { exact: false }).isVisible(), 'a broken file keeps the previous model');

  await page.evaluate('gotoPage(5)');
  await text('536.560 mm³');
  await page.getByText('編輯毛坯、刀具及路徑').click();
  await page.locator('input[accept=".dxf"]').setInputFiles(h.path.join(h.ROOT, 'examples/slot.dxf'));
  await text('已載入 1 條 DXF 中心線。');
  await button('計算刀路與剩料').click();
  await text('536.560 mm³');
  await page.getByText('編輯毛坯、刀具及路徑').click();
  await page.getByLabel('刀路播放方式').selectOption('fast');
  await button('下一條刀路').click();
  await expect(page.getByLabel('查看刀路結果')).toHaveValue('0');
  await button('回到毛坯').click();
  await expect(page.getByLabel('查看刀路結果')).toHaveValue('stock');
  for (const dialect of ['siemens', 'fanuc', 'mitsubishi', 'linuxcnc', 'grbl']) {
    await page.locator('#post').selectOption(dialect);
    h.assert((await saved(page, () => button('匯出 NC 草稿').click())).name.includes(dialect), dialect);
  }
  await page.evaluate('gotoPage(6)');
  await button('載入五軸同動範例').click();
  await text('已求解 46 個刀位採樣點。');
  await button('計算三維剩料剖面').click();
  await text('移除 444.125', false);
  await page.evaluate('gotoPage(7)');
  await button('載入 XYZC 車銑範例').click();
  await text('已通過 19 個虛擬事件的交接檢查。');
  expect(await page.locator('.turn-log tr').count()).toBe(20);
  h.assert(!page.errors.length, page.errors.join('\n'));
  await page.setViewportSize({ width: 393, height: 820 });
  h.assert(await page.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'no horizontal scroll');
  return 'STL, A/C projection, save/reopen, AC NC readback, stock audit, DXF, five posts, A/C solve, ball stock, XYZC and narrow viewport passed.';
});
