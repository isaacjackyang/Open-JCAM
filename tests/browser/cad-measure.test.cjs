// CAD measurement of picked faces and edges, and undo/redo of workpiece edits, in the offline workbench.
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
  await page.evaluate(([name, data]) => {
    const t = new DataTransfer();
    t.items.add(new File([data], name));
    document.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: t }));
  }, ['bindings.cad.json', JSON.stringify(BINDINGS_CAD)]);
  await expect(page.getByRole('heading', { name: 'bindings.step' })).toBeVisible();

  const toggle = page.getByLabel('量測', { exact: true }).first();
  const result = page.getByLabel('量測結果').first();
  const a = page.getByLabel('量測對象 A').first();
  const b = page.getByLabel('量測對象 B').first();
  await expect(a).toBeHidden();
  await toggle.check();
  await expect(result).toContainText('點選模型上的面或邊');
  const rows = async () => {
    const terms = await result.locator('dt').allInnerTexts();
    const values = await result.locator('dd').allInnerTexts();
    return Object.fromEntries(terms.map((t, i) => [t, values[i]]));
  };
  // One circle reports its size and centre; two report the centre distance.
  await a.selectOption('edge:H1');
  await expect(result).toContainText('直徑 mm');
  let r = await rows();
  expect([r['直徑 mm'], r['半徑 mm']]).toEqual(['6.000', '3.000']);
  await b.selectOption('edge:H2');
  await expect(result).toContainText('圓心距 mm');
  r = await rows();
  expect([r['A · 直徑 mm'], r['圓心距 mm']]).toEqual(['6.000', '20.000']);
  expect(r['ΔX ΔY ΔZ'].split(/\s+/)).toEqual(['20.000', '0.000', '0.000']);
  expect([r['夾角 °'], r['最短距離 mm']]).toEqual(['0.000', '14.000']);
  // Two perpendicular lines and two parallel planes.
  await a.selectOption('edge:L1');
  await b.selectOption('edge:L2');
  await expect(result).toContainText('A · 邊長 mm');
  r = await rows();
  expect([r['A · 邊長 mm'], r['B · 邊長 mm'], r['夾角 °'], r['最短距離 mm']]).toEqual(['40.000', '15.000', '90.000', '0.000']);
  await a.selectOption('face:Step');
  await b.selectOption('face:Top');
  await expect(result).toContainText('平行面距離 mm');
  r = await rows();
  expect([r['A · 面積 mm²'], r['平行面距離 mm'], r['夾角 °']]).toEqual(['1200.000', '2.000', '0.000']);
  // A circle against a plane: its centre's distance to that plane.
  await b.selectOption('edge:Deep');
  await expect(result).toContainText('至 A 平面距離 mm');
  expect((await rows())['至 A 平面距離 mm']).toBe('3.000');

  // Clicking the model in measure mode picks a face point.
  await btn('清除量測').click();
  await expect(result).toContainText('點選模型上的面或邊');
  const canvas = page.locator('canvas.axis-canvas').first();
  const box = await canvas.boundingBox();
  await canvas.click({ position: { x: box.width / 2, y: box.height / 2 } });
  await expect(result).toContainText('點選位置');
  h.assert(/^(face|edge):/.test(await a.inputValue()), 'a face or edge is picked');
  await toggle.uncheck();
  await expect(a).toBeHidden();

  // Undo/redo of workpiece edits: create an operation, undo it, redo it.
  const [undo, redo] = [btn('復原'), btn('重做')];
  await page.getByLabel('STEP 加工工法').selectOption('ream');
  await page.getByLabel('自裝夾 Z0 量至刀尖的深度 mm').fill('4');
  await page.getByLabel('STEP 原生邊').selectOption(['H1', 'H2']);
  await btn('從選取幾何建立工序').click();
  await expect(page.getByRole('heading', { name: '刀路 OP1' })).toBeVisible();
  await btn('工序清單').click();
  await expect(btn('OP1')).toBeVisible();
  await expect(undo).toBeEnabled();
  await expect(redo).toBeDisabled();
  await undo.click();
  await expect(btn('OP1')).toHaveCount(0);
  await expect(page.getByText('已復原上一個工件修改。')).toBeVisible();
  await expect(redo).toBeEnabled();
  await redo.click();
  await expect(btn('OP1')).toBeVisible();
  // Keyboard shortcuts work outside text fields.
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('Control+z');
  await expect(btn('OP1')).toHaveCount(0);
  await page.keyboard.press('Control+y');
  await expect(btn('OP1')).toBeVisible();
  await undo.click();
  await expect(btn('OP1')).toHaveCount(0);
  // A new edit after undo clears the redo stack.
  await expect(redo).toBeEnabled();
  await expect(btn('rough')).toBeVisible();
  // A rejected deletion must leave both the stock source and redo history intact.
  await btn('移除選取工序').click();
  await expect(page.locator('#status')).toContainText('rough 的剩料仍供 rest');
  await expect(btn('rough')).toBeVisible();
  await expect(redo).toBeEnabled();
  await btn('holes').click();
  page.once('dialog', dialog => dialog.accept());
  await btn('移除選取工序').click();
  await expect(btn('holes')).toHaveCount(0);
  await expect(redo).toBeDisabled();
  // Inside a text field Ctrl+Z stays with the browser.
  await page.getByLabel('零件名稱').press('Control+z');
  await expect(btn('holes')).toHaveCount(0);
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('Control+z');
  await expect(btn('holes')).toBeVisible();
  await expect(btn('rough')).toBeVisible();
  // A rename that does not re-render is still its own history step.
  const name = page.getByLabel('零件名稱');
  const before = await name.inputValue();
  await name.fill('改名後的零件');
  await name.blur();
  await expect(undo).toBeEnabled();
  await undo.click();
  await expect(page.getByLabel('零件名稱')).toHaveValue(before);
  await expect(btn('rough')).toBeVisible();
  await redo.click();
  await expect(page.getByLabel('零件名稱')).toHaveValue('改名後的零件');
  await expect(btn('rough')).toBeVisible();

  // Shortest distances reach interior points of edges and triangles, and crossings read 0.
  const gaps = await page.evaluate(() => {
    const tri = (id, t) => ({ id, surface: 'Part::GeomPlane', edges: [], triangles_mm: [t] });
    const cad = { deflection_mm: 0.05, faces: [tri('T', [[-1, -1, 0], [1, -1, 0], [0, 1, 0]]), tri('V', [[0, 0, -1], [0.2, 0, 1], [-0.2, 0, 1]]),
      tri('U', [[-3, 0, 1], [3, 0, 1], [0, 0.5, 3]])],
    edges: [{ id: 'E', curve: 'Part::GeomLine', points_mm: [[-2, 0, 1], [2, 0, 1]] }] };
    const row = (x, y) => Object.fromEntries(measureRows(cad, [x, y]))['最短距離 mm'];
    return [row({ kind: 'edge', id: 'E' }, { kind: 'face', id: 'T' }), row({ kind: 'face', id: 'T' }, { kind: 'face', id: 'V' }),
      row({ kind: 'face', id: 'T' }, { kind: 'face', id: 'U' })];
  });
  // Triangle U is lowest along an edge at Z1 whose end vertices lie outside T; only the edge interior is 1 mm away.
  expect(gaps).toEqual(['1.000', '0.000', '1.000']);
  h.assert(!page.errors.length, page.errors.join('\n'));
  return 'browser CAD measure passed';
});
