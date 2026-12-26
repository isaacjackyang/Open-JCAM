// A real pointer edits the setup XY sketch in the offline CAD viewport.
'use strict';
const h = require('./harness.cjs');
const { expect } = h;

h.run(async ({ cleanup }) => {
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, { viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1.5 });
  await page.context().setOffline(true);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT, 'dist/Open-JCAM-Setup.html'), 'utf8'));
  const wait = { timeout: 30000 };
  const button = name => page.getByRole('button', { name, exact: true });
  const tree = page.getByRole('tree', { name: '加工特徵樹' });
  const rough = tree.getByRole('treeitem').filter({ hasText: 'rough ·' });
  const canvas = page.locator('.sketch-stage .axis-canvas');
  const snap = page.getByLabel('模型吸附');
  const cursor = page.locator('.sketch-info output');
  const position = xy => canvas.evaluate((c, q) => {
    const box = c.getBoundingClientRect(), [x, y] = stagePicker.sketchProject(q);
    return [box.left + x, box.top + y];
  }, xy);
  async function click(xy, offset = [0, 0]) {
    const [x, y] = await position(xy);
    await page.mouse.click(x + offset[0], y + offset[1]);
  }
  async function drag(from, to) {
    await page.mouse.move(...await position(from));
    await page.mouse.down();
    await page.mouse.move(...await position(to), { steps: 8 });
    await page.mouse.up();
  }
  async function preview() {
    await button('預覽刀路').click();
    await expect(page.locator('.sketch-status')).toContainText('切削', wait);
  }
  async function saveAndReopen(filename) {
    const file = await h.download(page, () => button('儲存工件專案').click());
    await page.getByLabel('工件專案檔').setInputFiles(h.file(filename, file, 'application/json'));
    await expect(page.locator('#status')).toContainText('已開啟 ' + filename, wait);
    expect(await page.evaluate(() => partDraft.operations)).toEqual(JSON.parse(file).operations);
  }
  function near(point, target) {
    // CSS pointer coordinates may be rounded to a pixel.
    expect(Math.hypot(point[0] - target[0], point[1] - target[1])).toBeLessThan(0.25);
  }

  await rough.click();
  await button('繪製加工範圍').click();
  await expect(canvas).toBeVisible();
  await expect(snap).toBeChecked();
  await page.locator('.sketch-tools [data-shape="rectangle"]').click();
  await button('裝夾俯視').click();
  const [ex, ey] = await position([12, 0]);
  await page.mouse.move(ex, ey - 3);
  await expect(cursor).toContainText('邊線');
  await snap.uncheck();
  await page.mouse.move(ex, ey - 3);
  await expect(cursor).toContainText('X ');
  await expect(cursor).not.toContainText('邊線');
  await snap.check();
  // Deliberately miss the visible corner. An unsnapped pick cannot give [0,0].
  await click([0, 0], [4, -3]);
  await click([27, 20]);
  await drag([27, 20], [21, 16]);
  await drag([21, 16], [14, 12]);
  await button('復原繪製').click();
  await preview();
  await button('套用草圖').click();
  await expect(canvas).toHaveCount(0);
  expect(await page.evaluate(() => !!partDraft.operations[0].machining_region)).toBe(false);
  await button('重新計算刀路').click();
  await expect(page.locator('#status')).toContainText('已計算 rough 的刀路', wait);
  const region = await page.evaluate(() => partDraft.operations[0]);
  const rectangle = region.drawing.find(d => d.kind === 'region');
  expect(rectangle.shape).toBe('rectangle');
  expect(rectangle.nodes).toHaveLength(2);
  expect(Math.hypot(...rectangle.nodes[0])).toBeLessThan(1e-7);
  near(rectangle.nodes[1], [21, 16]);
  expect(region.machining_region.points_mm).toHaveLength(4);
  near(region.machining_region.points_mm[2], [21, 16]);
  await saveAndReopen('rectangle.part.json');
  await rough.click();
  await button('繪製加工範圍').click();
  await button('裝夾俯視').click();
  await drag([21, 16], [10, 9]);
  await button('取消繪製').click();
  expect(await page.evaluate(() => hasPendingToolpaths(partDraft))).toBe(false);
  expect(await page.evaluate(() => partDraft.operations[0].drawing)).toEqual(region.drawing);

  // The selected face of rough drives a new, independent projected toolpath.
  await button('繪製加工路徑').click();
  await page.getByLabel('路徑模式').selectOption('mesh_trace');
  await button('選取投影面').click();
  await expect(page.getByLabel('投影加工面')).toHaveValues(['Face3']);
  await button('返回繪製').click();
  await button('裝夾俯視').click();
  const nodes = [[7, 6], [20, 13], [26, 18]];
  for (const p of nodes) await click(p);
  await preview();
  // Starting a full preview immediately must not cancel the display projection.
  const projectedPixels=()=>page.locator('.cad-sketch-overlay').evaluate(c=>{
    const data=c.getContext('2d').getImageData(0,0,c.width,c.height).data;
    let n=0;
    for(let i=0;i<data.length;i+=4)
      if(data[i+2]>246 && data[i+1]>196 && data[i+1]<216 && data[i]<115 && data[i+3]>100)n++;
    return n;
  });
  await expect.poll(projectedPixels).toBeGreaterThan(0);
  await page.getByLabel('曲面投影線',{exact:true}).uncheck();
  await expect.poll(projectedPixels).toBe(0);
  await page.getByLabel('曲面投影線',{exact:true}).check();
  await button('套用草圖').click();
  await button('計算刀路').click();
  await expect.poll(() => page.evaluate(() => partDraft.operations.at(-1).job.method), wait).toBe('mesh_trace');
  await saveAndReopen('projection.part.json');
  const report = await page.evaluate(async () => {
    const op = partDraft.operations.at(-1);
    const plan = await nativeCall('plan', partDraft);
    const cuts = id => plan.operations.find(o => o.id === id).plan.moves
      .filter(m => m.kind === 'cut').map(m => m.xyz);
    const { nc } = await nativeCall('post', partDraft);
    const { source_map } = await nativeCall('verify', { project: partDraft, nc });
    return { op, clipped: cuts('rough'), projected: cuts(op.id), mapped: source_map.some(m => m.op === op.id) };
  });
  expect(report.op.faces).toEqual(['Face3']);
  const path = report.op.drawing.find(d => d.kind === 'path');
  expect(path.shape).toBe('polyline');
  expect(path.nodes).toHaveLength(nodes.length);
  path.nodes.forEach((p, i) => near(p, nodes[i]));
  expect(report.op.job.parameters.path).toEqual(path.nodes);
  expect(report.clipped.length).toBeGreaterThan(0);
  expect(report.clipped.every(([x, y]) => x <= 21.25 && y <= 16.25)).toBe(true);
  expect(report.projected.length).toBeGreaterThan(1);
  const z = report.projected.map(p => p[2]);
  expect(Math.max(...z) - Math.min(...z)).toBeGreaterThan(0.3);
  expect(report.mapped).toBe(true);

  // The planar path also accepts arc control points from an oblique view.
  await rough.click();
  await button('繪製加工路徑').click();
  await expect(page.getByLabel('路徑模式')).toHaveValue('centerline');
  await page.locator('.sketch-tools [data-shape="arc"]').click();
  await page.getByLabel('STEP 視角').selectOption('iso');
  await page.getByRole('combobox', { name: '投影', exact: true }).selectOption('perspective');
  for (const p of [[8, 8], [16, 14], [24, 8]]) await click(p);
  await preview();
  await button('套用草圖').click();
  await page.locator('.toolpath-editor [data-param="safe"]').fill('12');
  await button('計算刀路').click();
  await expect.poll(() => page.evaluate(() => partDraft.operations.at(-1).job.method), wait).toBe('centerline');
  const arc = await page.evaluate(() => partDraft.operations.at(-1));
  expect(arc.drawing[0].shape).toBe('arc');
  near(arc.drawing[0].nodes[1], [16, 14]);
  expect(arc.job.parameters.path.length).toBeGreaterThan(3);
  // Convert that same edited path to a surface trace without losing its arc.
  await button('繪製加工路徑').click();
  await page.getByLabel('路徑模式').selectOption('mesh_trace');
  await page.getByLabel('投影加工面').selectOption(['Face3']);
  await button('返回繪製').click();
  await preview();
  await button('套用草圖').click();
  await button('重新計算刀路').click();
  await expect.poll(()=>page.evaluate(()=>partDraft.operations.at(-1).job.method),wait).toBe('mesh_trace');
  const converted=await page.evaluate(()=>partDraft.operations.at(-1));
  expect(converted.id).toBe(arc.id);
  expect(converted.job.parameters.safe).toBe(12);
  expect(converted.drawing).toEqual(arc.drawing);
  expect(converted.faces).toEqual(['Face3']);
  expect(converted.job.parameters.path).toEqual(arc.job.parameters.path);
  expect(page.errors).toEqual([]);
  return '3D sketch snapping, dragging, undo, cancel, clipping, face projection, reload and verified NC passed.';
});
