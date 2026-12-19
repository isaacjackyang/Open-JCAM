// Locale changes on the actual workbench without replacing its live forms; the locale persists
// across native hosts that share a data folder.
'use strict';
const h = require('./harness.cjs');
const { expect } = h;

h.run(async ({ cleanup }) => {
  const server = await h.staticServer();
  cleanup(server.close);
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, { locale: 'en-US' });
  await page.goto(`${server.url}/Open-JCAM-Setup.html`);
  const selector = page.locator('#ui-language');
  const button = (text) => page.getByRole('button', { name: text, exact: true }).first();
  await expect(page.getByRole('heading', { name: 'CAD 加工工作區' })).toBeVisible();
  await expect(selector).toHaveValue('zh-TW');
  const part = { ...h.fixture('sloped-plate.part.json'), name: '移動物件', tool_library_name: '測試刀庫', operations: [] };
  await page.getByLabel('工件專案檔').setInputFiles(h.file('bilingual.part.json', part, 'application/json'));
  await expect(page.getByRole('heading', { name: part.name, exact: true })).toBeVisible();
  const save = async (label) => JSON.parse(await h.download(page, () => button(label).click()));
  const before = await save('儲存工件專案');
  await button('移動工件').click();
  await page.getByLabel('位移 X mm').fill('12.5');
  await selector.selectOption('en');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.getByLabel('Displacement X mm')).toHaveValue('12.5');
  await expect(page.getByRole('heading', { name: part.name, exact: true })).toBeVisible();
  await expect(button('Return to machining geometry')).toBeVisible();
  await button('Preview placement').click();
  await selector.selectOption('zh-TW');
  await expect(page.getByLabel('位移 X mm')).toHaveValue('12.5');
  await button('取消定位').click();
  await selector.selectOption('en');
  expect(await save('Save workpiece project')).toEqual(before);
  await h.menu(page, 'Machine profiles');
  await expect(page.getByLabel('Machine library', { exact: true })).toBeVisible();
  await h.menu(page, 'Machining options');
  await page.getByPlaceholder('Search options or setting keys').fill('allowance');
  await expect(page.locator('.orca-row').first()).toBeVisible();
  await page.reload();
  await expect(selector).toHaveValue('en');
  await expect(page.getByRole('heading', { name: 'CAD machining workspace' })).toBeVisible();
  await expect(page.getByRole('img', { name: 'Coordinate axes: X, Y, Z' })).toBeVisible();
  // Dismissing a diagram and turning off all diagrams are distinct actions.
  await page.locator('.tree-row[data-op]').filter({hasText:'holes'}).first().click();
  const modes = page.getByRole('radiogroup', { name: 'Parameter diagrams' });
  const off = modes.getByRole('radio', { name: 'Off', exact: true });
  await modes.getByRole('radio', { name: 'Per field' }).click();
  await page.locator('.guide-thumb:visible').first().click();
  const diagram = page.locator('.guide-dialog');
  await diagram.getByRole('button', { name: 'Close', exact: true }).click({timeout: 5000});
  await expect(diagram).toHaveCount(0);
  await expect(modes.getByRole('radio', { name: 'Per field' })).toBeChecked();
  await off.click();
  await selector.selectOption('zh-TW');
  await expect(page.getByRole('radio', { name: '關閉圖解', exact: true })).toBeChecked();
  await selector.selectOption('en');
  await expect(off).toBeChecked();
  // The entire navigation tree and newly rendered pages in English.
  // Five workflow stages and eleven menu entries, each page with an English heading.
  const workspace = page.locator('#workspace');
  const stages = await workspace.locator('.ws-stage').evaluateAll((bs) => bs.map((b) => b.querySelector(':scope>span:not([aria-hidden])').textContent));
  const entries = await workspace.locator('.ws-menu button').allTextContents();
  h.assert(stages.length === 5 && entries.length === 11, `${stages.length} stages and ${entries.length} menu entries`);
  for (const [open, titles] of [[h.stage, stages], [h.menu, entries]]) {
    for (const title of titles) {
      await open(page, title);
      await expect(page.locator('#content h1')).toBeVisible();
      h.assert(await page.locator('#content h1').evaluate((n) => !/\p{Script=Han}/u.test(n.textContent)), title);
    }
  }
  // Two native hosts on one data folder share the persisted locale.
  const data = h.tempDir();
  cleanup(() => h.fs.rmSync(data, { recursive: true, force: true }));
  const first = await h.serve(data);
  await page.goto(first.url);
  await expect(selector).toHaveValue('zh-TW');
  await selector.selectOption('en');
  const second = await h.serve(data);
  h.assert(first.url !== second.url, 'each host has its own address and key');
  await page.goto(second.url);
  await expect(selector).toHaveValue('en');
  await expect(page.getByRole('heading', { name: 'CAD machining workspace' })).toBeVisible();
  await second.close();
  await first.close();
  h.assert(!page.errors.length, page.errors.join('\n'));
  return 'Default zh-TW, live EN/ZH switching, persisted locale, translated search and identical project data passed.';
});
