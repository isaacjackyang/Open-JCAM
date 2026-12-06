// Hole, face, chamfer and concave profile operations created from picked CAD geometry in the
// offline workbench.
'use strict';
const h = require('./harness.cjs');
const { BINDINGS_CAD } = require('./models.cjs');
const { expect } = h;

h.run(async ({ cleanup }) => {
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, { viewport: { width: 1400, height: 1000 } });
  page.setDefaultTimeout(30000);
  await page.context().setOffline(true);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT, 'dist/Open-JCAM-Setup.html'), 'utf8'));
  const btn = (label) => page.getByRole('button', { name: label, exact: true });
  const save = async () => JSON.parse(await h.download(page, () => btn('儲存零件專案').click()));
  const created = async (id) => {
    await expect(page.getByRole('heading', { name: '刀路 ' + id })).toBeVisible();
    await btn('工序清單').click();
    await expect(btn(id)).toBeVisible();
  };
  const create = async (method, records, picks, depth) => {
    await page.getByLabel('STEP 加工工法').selectOption(method);
    if (depth !== undefined) await page.getByLabel('自裝夾 Z0 量至刀尖的深度 mm').fill(String(depth));
    await page.getByLabel(`STEP ${records}`).selectOption(picks);
    await btn('從選取幾何建立工序').click();
  };
  await page.evaluate(([name, data]) => {
    const t = new DataTransfer();
    t.items.add(new File([data], name));
    document.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: t }));
  }, ['bindings.cad.json', JSON.stringify(BINDINGS_CAD)]);
  await expect(page.getByRole('heading', { name: 'bindings.step' })).toBeVisible();
  // Reaming takes the finished diameter from the picked circles and selects a matching reamer.
  await page.getByLabel('STEP 加工工法').selectOption('ream');
  await expect(page.getByText('完成孔徑取自所選圓邊', { exact: false })).toBeVisible();
  await create('ream', '原生邊', ['H1', 'H2'], 4);
  await created('OP1');
  const part = await save();
  const op = part.operations[0];
  expect(op.hole_edges).toEqual(['H1', 'H2']);
  expect(op.job.parameters.hole_dia).toBe(6);
  expect(part.tools.find((t) => t.id === op.tool).diameter_mm).toBe(6);

  await btn('從 STEP 模型加入工序').click();
  await page.getByLabel('STEP 加工工法').selectOption('face');
  await expect(page.getByLabel('自裝夾 Z0 量至刀尖的深度 mm')).toBeHidden();
  await create('face', '原生面', ['Step']);
  await created('OP2');
  const face = (await save()).operations[1];
  expect(face.faces).toEqual(['Step']);
  const p = face.job.parameters;
  expect([p.length, p.width, p.depth]).toEqual([40, 30, 2]);

  await btn('從 STEP 模型加入工序').click();
  await create('chamfer', '原生邊', ['L1', 'L2', 'L3']);
  await created('OP3');
  expect((await save()).operations[2].boundary_edges).toEqual(['L1', 'L2', 'L3']);

  await btn('從 STEP 模型加入工序').click();
  await create('poly_profile', '原生邊', ['L1', 'L2', 'L3', 'L4', 'L5', 'L6'], 1);
  await created('OP4');
  expect((await save()).operations[3].boundary_edges.length).toBe(6);

  // A sloped face cannot be faced flat; the page explains it.
  await btn('從 STEP 模型加入工序').click();
  await create('face', '原生面', ['Slope']);
  await expect(page.getByText('面銑只能選取垂直於裝夾 Z 軸的平面。')).toBeVisible();
  h.assert(!page.errors.length, page.errors.join('\n'));
  return 'browser CAD bindings passed';
});
