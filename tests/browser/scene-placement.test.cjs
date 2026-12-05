// Move by picking real screen points, rotate around a fixed pivot and reopen.
'use strict';
const h = require('./harness.cjs');
const { unitCube } = require('./models.cjs');
const { expect } = h;

const dist = (a, b) => Math.hypot(...a.map((v, i) => v - b[i]));

h.run(async ({ cleanup }) => {
  const part = { ...h.fixture('sloped-plate.part.json'), name: '定位試件', tool_library_name: '銑刀', operations: [] };
  const mesh = unitCube();
  part.scene_objects = [['A', 'fixture', 40], ['B', 'reference', 60]].map(([name, role, x]) => (
    { id: name, name, role, min_mm: [x, 0, 0], max_mm: [x + 8, 4, 6], offset_mm: [0, 0, 0], mesh }));
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, { viewport: { width: 1480, height: 990 } });
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT, 'dist/Open-JCAM-Setup.html'), 'utf8'));
  const button = (s) => page.getByRole('button', { name: s, exact: true });
  const load = (p) => page.getByLabel('工件專案檔').setInputFiles(h.file('placement.part.json', p, 'application/json'));
  const save = async () => JSON.parse(await h.download(page, () => button('儲存工件專案').click()));
  await load(part);
  await expect(page.getByRole('heading', { name: '定位試件' })).toBeVisible();
  await button('場景物件與治具').click();
  await page.getByLabel('場景零件選取').selectOption('A');
  await page.getByLabel('STEP 視角').selectOption('top');
  await button('移動物件').click();
  await page.getByLabel('移動方式').selectOption('points');
  const clickPoint = async (x, y) => {
    const board = page.getByLabel('場景零件預覽');
    const rect = await board.boundingBox();
    const [w, hh] = await board.evaluate((c) => [c.width, c.height]);
    const pts = [...part.cad.faces.flatMap((f) => f.triangles_mm.flat()), [40, 0, 0], [68, 4, 6]];
    const lo = [0, 1, 2].map((i) => Math.min(...pts.map((p) => p[i])));
    const hi = [0, 1, 2].map((i) => Math.max(...pts.map((p) => p[i])));
    const scale = (hh - 32) / dist(lo, hi);
    await board.click({ position: {
      x: rect.width * (0.5 + (x - (lo[0] + hi[0]) / 2) * scale / w),
      y: rect.height * (0.5 - (y - (lo[1] + hi[1]) / 2) * scale / hh),
    } });
  };
  await clickPoint(40, 0);
  await expect(page.getByLabel('基準點 X mm')).toHaveValue('40');
  await clickPoint(60, 0);
  await expect(page.getByLabel('目標點 X mm')).toHaveValue('60');
  await button('預覽定位').click();
  expect((await save()).scene_objects[0].offset_mm).toEqual([0, 0, 0]);
  await button('套用定位').click();
  expect((await save()).scene_objects[0].offset_mm).toEqual([20, 0, 0]);
  await button('旋轉物件').click();
  await button('點選旋轉中心').click();
  await clickPoint(60, 0);
  for (const [ax, n] of [['X', 60], ['Y', 0], ['Z', 6]]) await expect(page.getByLabel(`旋轉中心 ${ax} mm`)).toHaveValue(String(n));
  await button('套用定位').click();
  const positioned = await save();
  const obj = positioned.scene_objects[0];
  h.assert(dist(obj.offset_mm, [60, -40, 0]) < 1e-8, JSON.stringify(obj.offset_mm));
  h.assert(dist(obj.rotation[0], [0, -1, 0]) < 1e-8, JSON.stringify(obj.rotation));
  await load(positioned);
  await expect(button('場景物件與治具')).toBeVisible();
  await button('移動工件').click();
  await page.getByLabel('位移 X mm').fill('7');
  await button('套用定位').click();
  const moved = await save();
  expect(moved.cad.exchange_placement.offset_mm).toEqual([7, 0, 0]);
  expect(moved.scene_objects).toEqual(positioned.scene_objects);
  const old = part.cad.faces[0].triangles_mm[0][0];
  expect(moved.cad.faces[0].triangles_mm[0][0]).toEqual([old[0] + 7, ...old.slice(1)]);
  await button('旋轉物件').click();
  await button('預覽定位').click();
  await button('取消定位').click();
  expect(await save()).toEqual(moved);
  // Repeated rotations must not progressively enlarge automatically inferred stock.
  const bounds = await page.evaluate(() => {
    const model = { ...cadModel, bounds_mm: [[0, 0, 0], [8, 4, 6]], exchange_placement: undefined, exchange_bounds_mm: undefined };
    const tilted = placedCad(model, sceneRotation('Z', 45, [0, 0, 0]));
    return placedCad(tilted, sceneRotation('Z', -45, [0, 0, 0])).bounds_mm;
  });
  h.assert(dist(bounds[0], [0, 0, 0]) < 1e-8 && dist(bounds[1], [8, 4, 6]) < 1e-8, JSON.stringify(bounds));
  h.assert(!page.errors.length, page.errors.join('\n'));
  return 'Point-to-point screen snaps, pivot rotation, preview/cancel, primary geometry and file round trip passed.';
});
