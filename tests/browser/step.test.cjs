// Native STEP upload, depth-tested CAD picking and checked NC through `open-jcam serve`.
'use strict';
const h = require('./harness.cjs');
const { expect } = h;

h.run(async ({ cleanup }) => {
  const data = h.tempDir();
  cleanup(() => h.fs.rmSync(data, { recursive: true, force: true }));
  const server = await h.serve(data);
  cleanup(() => server.close());
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, { viewport: { width: 1400, height: 1000 } });
  page.setDefaultTimeout(60000);
  const wait = { timeout: 60000 };
  // Force a file drop before the initial machine library request completes.
  // Creating OP1 must not prompt to discard changes to the untouched example.
  let releaseLibrary;
  const dropped = new Promise(resolve => { releaseLibrary = resolve; });
  await page.route('**/machine-library', async route => {
    await dropped;
    await route.continue();
  }, { times: 1 });
  await page.goto(server.url);
  const btn = (label) => page.getByRole('button', { name: label, exact: true });
  const top = () => page.getByLabel('STEP 視角').selectOption('top');
  const pickTop = async (x, y, center, span) => {
    const canvas = page.getByLabel('STEP 面與邊預覽');
    const bounds = await canvas.boundingBox();
    const [width, height] = await canvas.evaluate((c) => [c.width, c.height]);
    const scale = (height - 32) / span;
    await canvas.click({ position: {
      x: bounds.width * (width / 2 + (x - center[0]) * scale) / width,
      y: bounds.height * (height / 2 - (y - center[1]) * scale) / height,
    } });
  };
  const save = async () => JSON.parse(await h.download(page, () => btn('儲存零件專案').click()));
  const selected = (label) => page.getByLabel(label).evaluate((s) => [...s.selectedOptions].map((x) => x.value));

  const file = h.path.join(h.ROOT, 'examples/drill-plate.step');
  // A real DataTransfer/File follows the same drop path as the desktop.
  await page.evaluate(([name, text]) => {
    const t = new DataTransfer();
    t.items.add(new File([text], name));
    document.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: t }));
  }, ['drill-plate.step', h.fs.readFileSync(file, 'utf8')]);
  releaseLibrary();
  await expect(page.getByRole('heading', { name: 'drill-plate.step' })).toBeVisible(wait);
  await page.getByLabel('STEP 加工工法').selectOption('drill');
  await page.getByLabel('自裝夾 Z0 量至刀尖的深度 mm').fill('2.5');
  await top();
  const projection = page.getByRole('combobox', { name: '投影', exact: true });
  await projection.selectOption('perspective');
  let span = Math.sqrt(24 ** 2 + 16 ** 2 + 5 ** 2);
  const distance = span / (2 * Math.tan(20 * Math.PI / 180));
  // The hole rims are 2.5 mm nearer than the plate centre.
  for (const x of [18, 30]) await pickTop(22 + (x - 22) * distance / (distance - 2.5), 28, [22, 28], span);
  await projection.selectOption('orthographic');
  expect(await selected('STEP 原生邊')).toEqual(['Edge10', 'Edge11']);
  await btn('從選取幾何建立工序').click();
  await expect(page.getByRole('heading', { name: '刀路 OP1' })).toBeVisible(wait);
  await page.getByRole('button', { name: '工序清單', exact: true }).click();
  await expect(page.getByLabel('零件名稱')).toHaveValue('drill-plate', wait);
  await btn('驗證整件').click();
  const exportNc = btn('回讀並匯出整件 NC');
  await expect(exportNc).toBeEnabled(wait);
  const code = String(await h.download(page, () => exportNc.click()));
  h.assert(code.includes('X6.0000000 Y8.0000000') && code.includes('X18.0000000 Y8.0000000'), 'drill centres');
  await btn('估算加工時間').click();
  await expect(page.locator('#part-time')).toContainText('已知時間小計', wait);
  await page.getByText('零件機台與後處理', { exact: true }).click();
  await page.getByText('機台動作時間（秒）', { exact: true }).click();
  for (const [key, val] of [['每次換刀', '8'], ['主軸啟動', '2'], ['主軸停止', '1']]) await page.getByLabel(key, { exact: true }).fill(val);
  await btn('套用時間設定並估算').click();
  await expect(page.locator('#part-time')).toContainText('預估整件週期', wait);
  const part = await save();
  h.assert(part.operations.length === 1, 'one operation');
  expect(part.operations[0].hole_edges).toEqual(['Edge10', 'Edge11']);
  expect(part.cad.sha256).toBe(h.sha256(h.fs.readFileSync(file)));
  // Reject malformed files without replacing the saved project.
  await page.locator('#file').setInputFiles(h.file('invalid.stp', 'broken', 'text/plain'));
  await expect(page.locator('#status')).toContainText('匯入失敗', wait);
  expect(await save()).toEqual(part);
  // Add a pocket to the same part from four clicked edges and one circular island.
  await btn('從 STEP 模型加入工序').click();
  await page.getByLabel('STEP 加工工法').selectOption('poly_pocket');
  await page.getByLabel('自裝夾 Z0 量至刀尖的深度 mm').fill('1');
  await top();
  for (const [x, y] of [[10, 28], [22, 20], [34, 28], [22, 36]]) await pickTop(x, y, [22, 28], span);
  await btn('新增島邊界').click();
  await top();
  await pickTop(18, 28, [22, 28], span);
  await btn('從選取幾何建立工序').click();
  await expect(page.getByRole('heading', { name: '刀路 OP2' })).toBeVisible({ timeout: 30000 });
  await btn('工序清單').click();
  await expect(btn('OP2')).toBeVisible({ timeout: 30000 });
  const pocket = (await save()).operations[1];
  expect(new Set(pocket.boundary_edges)).toEqual(new Set(['Edge4', 'Edge6', 'Edge8', 'Edge9']));
  expect(pocket.island_edges).toEqual([['Edge10']]);
  await page.locator('#file').setInputFiles(h.path.join(h.ROOT, 'examples/sloped-plate.step'));
  await expect(page.getByRole('heading', { name: 'sloped-plate.step' })).toBeVisible(wait);
  await top();
  await projection.selectOption('perspective');
  await pickTop(16, 12, [16, 12], Math.sqrt(32 ** 2 + 24 ** 2 + 8 ** 2));
  expect(await page.getByLabel('STEP 原生面').inputValue()).toBe('Face3');
  // Reach the underside after turning the camera; no click-through to rear faces.
  await page.getByLabel('STEP 視角').selectOption('bottom');
  await pickTop(16, 12, [16, 12], 41);
  expect(await selected('STEP 原生面')).toEqual(['Face1', 'Face3']);
  await pickTop(16, 12, [16, 12], 41);
  await top();
  await btn('從選取幾何建立工序').click();
  await expect(page.getByRole('heading', { name: '刀路 OP1' })).toBeVisible(wait);
  await page.getByRole('button', { name: '工序清單', exact: true }).click();
  await expect(page.getByLabel('零件名稱')).toHaveValue('sloped-plate', wait);
  const milled = await save();
  await btn('驗證整件').click();
  await expect(exportNc).toBeEnabled(wait);
  expect(milled.operations[0].faces).toEqual(['Face3']);
  await page.locator('#file').setInputFiles(file);
  await expect(page.getByRole('heading', { name: 'drill-plate.step' })).toBeVisible(wait);
  await btn('以此版本更新目前零件模型').click();
  await expect(page.getByText('須重新選面／邊', { exact: false }).first()).toBeVisible(wait);
  await btn('驗證整件').click();
  await expect(page.getByText('CAD reference belongs to another revision', { exact: false }).first()).toBeVisible(wait);
  await expect(exportNc).toBeDisabled();
  h.assert(!page.errors.length, page.errors.join('\n'));
  return 'Verified native STEP drop, face/edge clicks, drill centres, NC export, failed import and stale revisions.';
});
