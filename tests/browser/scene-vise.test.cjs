// Each vise has four selectable parts, plus a shared pose for placing the set.
'use strict';
const h = require('./harness.cjs');
const { unitCube } = require('./models.cjs');
const { expect } = h;

h.run(async ({ cleanup }) => {
  const data = h.tempDir();
  cleanup(() => h.fs.rmSync(data, { recursive: true, force: true }));
  const server = await h.serve(data);
  cleanup(() => server.close());
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, { viewport: { width: 1480, height: 990 } });
  page.setDefaultTimeout(60000);
  await page.goto(server.url);
  const button = name => page.getByRole('button', { name, exact: true });
  const load = part => page.getByLabel('工件專案檔').setInputFiles(h.file('vise.part.json', part, 'application/json'));
  const save = async () => JSON.parse(await h.download(page, () => button('儲存工件專案').click()));
  const part = { ...h.fixture('sloped-plate.part.json'), name: '虎鉗試件', tool_library_name: '銑刀', operations: [] };
  await load(part);
  await expect(page.getByRole('heading', { name: part.name })).toBeVisible();
  await button('場景物件與治具').click();
  const panel = page.locator('[data-scene=vise]');
  const model = panel.getByLabel('虎鉗型號'), opening = panel.getByLabel('內鉗口開口 mm');
  const pick = page.getByLabel('場景零件選取');
  const names = ['本體固定端', '固定端鉗口', '活動端', '活動端鉗口'];
  const near = (actual, expected) => expect(Math.abs(actual - expected)).toBeLessThan(0.001);
  const presets = h.readJson('data/factory-vises.json');
  expect(presets.map(p => p.model)).toEqual(['ALQ-160G/HV', 'ALQ-200G/HV']);
  await expect(model.locator('option')).toHaveText(presets.map(p => p.brand + ' ' + p.model));
  for (const [index, preset] of presets.entries()) {
    const { B, C, D, E, H, I, J, O } = preset.mm;
    await model.selectOption(preset.id);
    await expect(opening).toHaveValue(String(preset.opening_mm));
    await expect(opening).toHaveAttribute('max', String(O));
    await expect(panel).toContainText('Z=' + H + ' mm');
    for (const bad of ['', '-1', String(O + 0.1)]) {
      await opening.fill(bad);
      await button('加入虎鉗').click();
      expect(await page.evaluate(() => partDraft.scene_objects?.length ?? 0)).toBe(4 * index);
    }
    const gap = index ? O : 0;
    await opening.fill(String(gap));
    const bytes = await h.download(page, () => button('下載虎鉗 STP').click());
    expect(h.sha256(bytes)).toBe(h.sha256(h.fs.readFileSync(h.path.join(h.ROOT, 'data/vises', preset.file))));
    await button('加入虎鉗').click();
    await expect(page.getByLabel('物件名稱')).toHaveValue(new RegExp(preset.model), { timeout: 60000 });
    await expect(model).toHaveValue(preset.id);
    await expect(opening).toHaveValue(String(gap));
    const scene = await page.evaluate(() => partDraft.scene_objects.map(o => ({
      id: o.id, name: o.name, role: o.role, offset: o.offset_mm, bounds: [...o.min_mm, ...o.max_mm], triangles: o.mesh.length,
    })));
    expect(scene).toHaveLength((index + 1) * 4);
    expect(new Set(scene.map(o => o.id)).size).toBe(scene.length);
    const parts = scene.slice(-4);
    for (const [i, object] of parts.entries()) {
      expect(object.name).toBe(preset.brand + ' ' + preset.model + ' · ' + gap + ' mm · ' + names[i]);
      expect(object.role).toBe('fixture');
      expect(object.offset).toEqual([0, 0, 0]);
      expect(object.triangles).toBeGreaterThan(0);
      expect(object.triangles).toBeLessThanOrEqual(60000);
      await pick.selectOption(object.id);
      await expect(page.getByLabel('物件名稱')).toHaveValue(object.name);
    }
    [-B / 2, -I, 0, B / 2, D - I, E].forEach((v, i) => near(parts[0].bounds[i], v));
    for (const { bounds } of [parts[1], parts[3]]) {
      near(bounds[0], -C / 2); near(bounds[3], C / 2);
      near(bounds[4] - bounds[1], J);
      near(bounds[2], H); near(bounds[5], E);
    }
    near(parts[1].bounds[4], 0);
    near(parts[3].bounds[1], gap);
    near(parts[2].bounds[1], parts[3].bounds[4]);
    if (!index) {
      await button('移動整組虎鉗').click();
      await page.getByLabel('位移 X mm').fill('300');
      await button('套用定位').click();
      await button('旋轉整組虎鉗').click();
      await button('預覽定位').click();
      await button('取消定位').click();
    }
  }
  const saved = await save();
  expect(saved.cad.sha256).toBe(part.cad.sha256);
  saved.scene_objects.forEach((o, i) => expect(o.offset_mm).toEqual([i < 4 ? 300 : 0, 0, 0]));
  await load(saved);
  await button('場景物件與治具').click();
  await expect(pick.locator('option')).toHaveCount(9);
  expect(h.sha256(JSON.stringify((await save()).scene_objects))).toBe(h.sha256(JSON.stringify(saved.scene_objects)));
  await pick.selectOption(saved.scene_objects[5].id);
  await expect(button('移動整組虎鉗')).toBeVisible();
  await page.getByLabel('模型 X 偏移 mm').fill('25');
  await button('套用物件設定').click();
  expect((await save()).scene_objects.map(o => o.offset_mm[0])).toEqual([300, 300, 300, 300, 0, 25, 0, 0]);
  // A failed insertion must never leave a partial vise in the scene.
  await load({ ...part, scene_objects: Array.from({ length: 61 }, (_, i) => ({
    id: 'clamp-' + i, name: 'Clamp ' + i, role: 'fixture', min_mm: [i, 0, 0], max_mm: [i + 1, 1, 1],
    offset_mm: [0, 0, 0], mesh: unitCube(),
  })) });
  await button('場景物件與治具').click();
  await button('加入虎鉗').click();
  await expect(page.locator('#status')).toContainText('每個工件最多 64 個場景物件。');
  expect(await page.evaluate(() => partDraft.scene_objects.length)).toBe(61);
  expect(page.errors).toEqual([]);
  return 'Both four-part vises, STEP downloads, jaw contacts, group and individual placement, reload and capacity checks passed.';
});
