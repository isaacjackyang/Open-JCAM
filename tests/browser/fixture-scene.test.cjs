// Classify a solid of a real STEP assembly, plan around its clamp and export NC; then table,
// recovered and chuck fixture avoidance in the twin.
'use strict';
const h = require('./harness.cjs');
const { expect } = h;

const fixture = (name) => h.readJson(h.path.join(__dirname, 'fixtures', name));

h.run(async ({ cleanup }) => {
  const data = h.tempDir();
  cleanup(() => h.fs.rmSync(data, { recursive: true, force: true }));
  const server = await h.serve(data);
  cleanup(() => server.close());
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, { viewport: { width: 1480, height: 990 } });
  page.setDefaultTimeout(60000);
  // All host requests here should finish. An already rendered result alone
  // does not guarantee a clean network completion in Chromium.
  const pending = new Map(), failures = [], finished = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path === '/step' || path === '/native') {
      pending.set(request, path === '/step' ? 'step' : request.postDataJSON().command);
    }
  });
  page.on('requestfinished', request => {
    if (pending.has(request)) finished.push(pending.get(request));
    pending.delete(request);
  });
  page.on('requestfailed', request => {
    if (pending.has(request)) failures.push([pending.get(request), request.failure().errorText]);
    pending.delete(request);
  });
  await page.goto(server.url);
  const btn = (s) => page.getByRole('button', { name: s, exact: true });
  const save = async () => JSON.parse(await h.download(page, () => btn('儲存工件專案').click()));
  const open = (p) => page.evaluate((part) => { cadTwinMode = false; openPart(part, 0, 'cad'); }, p);
  const twin = async (...texts) => {
    await btn('返回加工幾何').click();
    await page.getByRole('tab', { name: '數位雙生模擬' }).click();
    await expect(page.getByText('資料來源：已回讀 NC', { exact: false })).toBeVisible();
    for (const t of texts) await expect(page.getByText(t, { exact: false })).toBeVisible();
  };
  const model = h.path.join(h.ROOT, 'acceptance/inputs/cad/plate-and-clamp.step');
  await btn('新增工件專案').click();
  await page.getByLabel('工件專案名稱').fill('底板與壓板');
  await btn('建立並切換工件').click();
  await page.getByLabel('STEP 模型檔').setInputFiles(model);
  await expect(page.getByRole('heading', { name: 'plate-and-clamp.step' })).toBeVisible();
  await btn('場景物件與治具').click();
  await page.getByLabel('STEP 視角').selectOption('top');
  const board = page.getByLabel('場景零件預覽');
  const box = await board.boundingBox();
  const picked = page.getByLabel('場景零件選取');
  await board.click({ position: { x: box.width / 2, y: box.height / 2 } });
  await expect(picked).toHaveValue('primary-Solid2');
  await board.click({ position: { x: box.width * 0.36, y: box.height / 2 } });
  await expect(picked).toHaveValue('primary-Solid1');
  await btn('設為加工工件，其餘實體轉為治具').click();
  await expect(page.getByLabel('零件用途')).toHaveValue('fixture');
  const split = await save();
  h.assert(split.scene_objects.length === 1 && split.cad.components.length === 1, 'one fixture, one component');
  h.assert(split.cad.sha256 !== h.sha256(h.fs.readFileSync(model)), 'the split workpiece is a new model');
  // Two references imported together, without replacing the workpiece or clamp.
  const crown = h.fs.readFileSync(h.path.join(h.ROOT, 'examples/crown.stl'));
  const files = [1, 2].map((n) => h.file(`gauge-${n}.stl`, crown));
  await page.getByLabel('場景物件檔').setInputFiles(files);
  await expect(picked.locator('option')).toHaveCount(4);
  for (const f of files) {
    await picked.selectOption(await picked.locator('option', { hasText: f.name }).getAttribute('value'));
    await page.getByLabel('零件用途').selectOption('reference');
    await page.getByLabel('模型 X 偏移 mm').fill('50');
    await btn('套用物件設定').click();
  }
  // Restore the same file with work already saved, including explicit stock.
  const job = h.example('slot');
  job.parameters.channel = 4;
  const part = await save();
  expect(part.scene_objects.map((o) => o.role)).toEqual(['fixture', 'reference', 'reference']);
  part.operations = [{ id: 'OP1', setup: 'top', tool: 'T1', job }];
  part.inspection_stock = { min_mm: [-5, -7, -5], max_mm: [40, 7, 0], pitch_mm: 1 };
  await page.getByLabel('工件專案檔').setInputFiles(h.file('clamped.part.json', part, 'application/json'));
  await expect(page.locator('#status')).toContainText('clamped.part.json');
  await btn('場景物件與治具').click();
  await page.getByLabel('遇到治具時').selectOption('detour');
  await btn('套用避讓設定').click();
  await btn('預覽治具避讓刀路').click();
  await expect(page.getByText('黃色為避讓段。', { exact: false })).toContainText(/側繞 [1-9][0-9]* 段/);
  await h.stage(page, '模擬');
  await btn('毛坯去料與清角檢查').click();
  // Stock history runs asynchronously. The page's 60 s timeout does not
  // apply to Playwright assertions, whose default is only 5 s.
  const material = page.locator('#material-inspection');
  const started = Date.now();
  await expect(material.locator('canvas').first()).toBeVisible({ timeout: 60000 });
  console.log('Fixture stock canvas ready after ' + (Date.now() - started) + ' ms.');
  await h.stage(page, '輸出');
  // Wait for the asynchronous enclosure check, including a terminal error.
  // The button must still be enabled and the downloaded program must detour.
  await expect(page.locator('.inspection-card, .part-status.error').first()).toBeVisible({timeout:60000});
  h.assert(!await page.locator('.part-status.error').count(), await page.locator('.part-status').innerText());
  await expect(btn('回讀並匯出整件 NC')).toBeEnabled();
  const nc = String(await h.download(page, () => btn('回讀並匯出整件 NC').click()));
  h.assert(nc.includes('G1') && nc.includes('Y-11.'), 'the detour leaves the clamp');

  const rotary = h.fixture('fourth-axis.part.json');
  rotary.operations = rotary.operations.slice(-1);
  Object.assign(rotary, {
    tool_library_name: '旋轉避讓驗收刀庫',
    inspection_stock: { min_mm: [-2, -7, -1], max_mm: [20, 1, 1], pitch_mm: 1 },
    fixture_avoidance: { strategy: 'lift', safe_z_mm: 5, clearance_mm: 0.25 },
    scene_objects: [{ id: 'jaw', name: '壓板', role: 'fixture', min_mm: [-0.4, -3, -0.4], max_mm: [0.4, -2, 0.4],
      offset_mm: [0, 0, 0], mesh: [[[0, 0, 0], [1, 1, 1], [1, 0, 1]]] }],
  });
  await open(rotary);
  await btn('場景物件與治具').click();
  await btn('預覽治具避讓刀路').click();
  await expect(page.getByText('黃色為旋轉治具避讓。', { exact: false })).toContainText('保留材料 1 個進給段');
  await twin('因旋轉治具避讓保留了 1 個進給段的材料。');

  const recovered = fixture('recovery-contour.part.json');
  recovered.tool_library_name = '刀路重接驗收刀庫';
  await open(recovered);
  await btn('場景物件與治具').click();
  const recover = page.getByLabel('保留可安全重接的切削段');
  await expect(recover).not.toBeChecked();
  await recover.check();
  await btn('套用避讓設定').click();
  await btn('預覽治具避讓刀路').click();
  await expect(page.getByText('黃色為旋轉治具避讓。', { exact: false })).toContainText('已重接並保留 9 個進給段。');
  await twin('Contour 已重接並保留 9 個進給段。');

  const chuck = fixture('chuck-bolt.part.json');
  chuck.tool_library_name = '車銑避讓驗收刀庫';
  chuck.machine.fixture_clearance_bodies = ['turret'];
  await open(chuck);
  await btn('場景物件與治具').click();
  await btn('預覽治具避讓刀路').click();
  await expect(page.getByText('黃色為卡盤治具避讓。', { exact: false })).toContainText('X 退刀 1 段，Z 退刀 0 段，保留材料 1 個進給段');
  await twin('因旋轉治具避讓保留了 1 個進給段的材料。', '已對場景治具檢查的機件：turret');
  await expect.poll(() => pending.size, {timeout: 60000}).toBe(0);
  expect(failures).toEqual([]);
  expect(finished.filter(command => command === 'step')).toHaveLength(2);
  expect(finished).toEqual(expect.arrayContaining(['plan', 'stock-history', 'replay-nc', 'inspect-summary', 'post']));
  console.log('Completed host requests: ' + finished.join(', '));
  h.assert(!page.errors.length, page.errors.join('\n'));
  return 'STEP assembly split, fixture roles, fixed-axis export and table and chuck fixture replay passed.';
});
