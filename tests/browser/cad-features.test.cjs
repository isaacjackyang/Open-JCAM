// Automatic hole and pocket recognition on CAD topology, and the operations it creates, in the
// offline workbench; the native engine plans the saved project.
'use strict';
const h = require('./harness.cjs');
const { featureModel, gridFace, rectFace, lineEdge, circle } = require('./models.cjs');
const { expect } = h;

const CAD = featureModel();
const FRAME = { model_origin_mm: [0, 0, 0], model_axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] };
const sorted = (pts) => pts.map((p) => p.join(',')).sort();

h.run(async ({ cleanup }) => {
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, { viewport: { width: 1400, height: 1000 } });
  page.setDefaultTimeout(60000);
  await page.context().setOffline(true);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT, 'dist/Open-JCAM-Setup.html'), 'utf8'));
  const btn = (label) => page.getByRole('button', { name: label, exact: true });

  // Recognition in the setup frame.
  const found = await page.evaluate(([cad, s]) => recognizeCadFeatures(cad, s), [CAD, FRAME]);
  const holes = Object.fromEntries(found.holes.map((x) => [x.opening, x]));
  expect(Object.keys(holes).sort()).toEqual(['B1', 'C1', 'H1', 'H2']);
  h.assert(holes.H1.through && holes.H1.dia === 6 && holes.H1.bottom === -10, JSON.stringify(holes.H1));
  h.assert(!holes.B1.through && holes.B1.dia === 4 && holes.B1.bottom === -6, JSON.stringify(holes.B1));
  const c = holes.C1;
  expect([c.kind, c.dia, c.bore, c.step, c.through]).toEqual(['counterbore', 6, 10, -4, true]);
  const pockets = Object.fromEntries(found.pockets.map((p) => [p.face, p]));
  // Hole bottoms, the counterbore step, the top face, the bottom face and walls are not pockets.
  expect(found.pockets.map((p) => p.face)).toEqual(['PinTop', 'BossTop', 'StepFloor', 'PocketFloor']);
  const pocket = pockets.PocketFloor;
  h.assert(pocket.closed && pocket.depth === 5, JSON.stringify(pocket));
  expect(sorted(pocket.boundary)).toEqual(sorted([[10, 10], [10, 30], [30, 10], [30, 30]]));
  expect(pocket.islands.length).toBe(1);
  expect(sorted(pocket.islands[0])).toEqual(sorted([[18, 18], [18, 22], [22, 18], [22, 22]]));
  const step = pockets.StepFloor;
  h.assert(!step.closed && step.depth === 3 && step.islands.length === 1, JSON.stringify(step));
  h.assert(step.islands[0].every(([x, y]) => Math.hypot(x - 54, y - 22) <= 2.6), 'pin island');
  h.assert(!pockets.BossTop.closed && pockets.BossTop.depth === 2, 'boss top');
  // A countersink (cone from Ø10 to Ø6, then a Ø6 bore) has no flat shoulder: it is not a counterbore.
  const sink = { kind: 'step_topology', source: 'sink.step', sha256: 'sink', deflection_mm: 0.05,
    faces: [gridFace('Top', 0, 0, 20, 20, 0, (x, y) => Math.hypot(x - 10, y - 10) > 5)],
    edges: [circle('K1', 10, 10, 5, 0), circle('K2', 10, 10, 3, -2), circle('K3', 10, 10, 3, -10)] };
  const countersink = await page.evaluate(([cad, s]) => recognizeCadFeatures(cad, s).holes, [sink, FRAME]);
  expect(countersink.map((x) => [x.kind, x.dia, x.through])).toEqual([['stepped', 6, true]]);
  const proposals = await page.evaluate(([cad, s]) => featureProposals(recognizeCadFeatures(cad, s)).map((p) => [p.kind, p.drill ?? null, p.label]), [CAD, FRAME]);
  expect(proposals.length).toBe(7);
  const drills = proposals.filter((p) => p[0] === 'holes').map((p) => p[1]).sort((x, y) => x - y);
  // Through holes drill past the exit by the 118° cone length plus 0.5 mm.
  const past = Math.round((10 + 3 / Math.tan(59 * Math.PI / 180) + 0.5) * 1000) / 1000;
  expect(drills).toEqual([6, past, past]);

  async function recognize(model) {
    await page.evaluate(cad => {
      const t = new DataTransfer();
      t.items.add(new File([JSON.stringify(cad)], cad.source.replace(/\.step$/, '.cad.json')));
      document.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: t }));
    }, model);
    const heading = page.getByRole('heading', { name: model.source });
    const error = page.locator('#status.error');
    await heading.or(error).waitFor({ state: 'visible', timeout: 30000 });
    if (await error.isVisible()) throw new Error(await error.innerText());
    await page.getByText('自動辨識孔與口袋', { exact: true }).click();
    await btn('辨識孔與口袋').click();
  }

  const create = btn('建立勾選的工序');
  const panel = page.locator('.cad-features');
  const status = panel.getByRole('status');
  async function planSelected(count) {
    const started = Date.now();
    const initial = await status.innerText();
    const success = page.locator('#status').filter({ hasText: '已依辨識結果建立' });
    // On failure the panel stays open and the action is re-enabled. During
    // calculation the same status element carries a progress message.
    const failure = panel.filter({ has: page.locator('button.primary:enabled') })
      .getByRole('status').filter({ hasNotText: initial });
    const terminal = success.or(failure);
    let message;
    try {
      await create.click();
      await terminal.waitFor({ state: 'visible', timeout: 60000 });
      message = await terminal.innerText();
    } catch (cause) {
      const states = await page.locator('#status, .cad-features [role=status], .error:visible').allTextContents();
      throw new Error(`CAD planning did not finish after ${Date.now() - started} ms. ${states.join(' / ')}`, { cause });
    }
    const elapsed = Date.now() - started;
    console.log(`CAD planning after ${elapsed} ms. ${message}`);
    if (!message.includes(`已依辨識結果建立 ${count} 道工序`)) {
      throw new Error(`CAD planning failed after ${elapsed} ms. ${message}`);
    }
  }

  // A 0.5 mm wide step cannot admit even the smallest 1 mm candidate.
  // Exercise the real WASM planner, including its unsuccessful tool retries.
  await recognize({
    kind: 'step_topology', source: 'narrow.step', sha256: 'narrow', deflection_mm: 0.05,
    edges: [lineEdge('E1', [0, 0, 0], [5, 0, 0])],
    faces: [rectFace('Top', 0, 0, 5, 5, 0), rectFace('Narrow', 5, 0, 5.5, 5, -0.5)],
  });
  await expect(status).toHaveText('找到 0 個孔、1 個口袋或台階。');
  await expect(planSelected(1)).rejects.toThrow(/CAD planning failed after \d+ ms\. 口袋 Narrow 找不到可放入的平刀。/);
  await expect(create).toBeEnabled();

  // The workbench panel creates the checked operations and plans them.
  await recognize(CAD);
  await expect(page.getByText('找到 4 個孔、4 個口袋或台階。')).toBeVisible();
  const rows = page.locator('.feature-proposal');
  await expect(rows).toHaveCount(7);
  await expect(rows.nth(3)).toContainText('封閉口袋 · PocketFloor · 20 × 20 mm · 深 5 mm');
  await expect(rows.nth(6)).toContainText('沉頭孔 × 1 · Ø6 / Ø10 mm');
  // Leave the pin top out.
  await rows.nth(0).locator('input').uncheck();
  await planSelected(7);
  const part = JSON.parse(await h.download(page, () => btn('儲存零件專案').click()));
  const ops = part.operations;
  expect(ops.map((o) => o.job.method)).toEqual(['poly_pocket', 'poly_pocket', 'poly_pocket', 'drill', 'drill', 'drill', 'counterbore']);
  const tools = Object.fromEntries(part.tools.map((t) => [t.id, t]));
  const [boss, stepped, closed, through, blind, cdrill, cbore] = ops;
  expect(boss.job.parameters.depth).toBe(2);
  expect(boss.job.parameters.boundary).toEqual([[18, 18], [22, 18], [22, 22], [18, 22]]);
  expect(stepped.job.parameters.poly_islands.length).toBe(1);
  const p = closed.job.parameters;
  h.assert(p.depth === 5 && p.poly_islands.length === 1, 'closed pocket');
  // Each pocket uses the largest flat end mill that fits; the 4 mm boss needs a smaller one than the 20 mm pocket.
  h.assert(tools[boss.tool].diameter_mm < tools[closed.tool].diameter_mm, 'boss cutter is smaller');
  h.assert(p.dia === tools[closed.tool].diameter_mm && tools[closed.tool].role === 'flat', 'pocket cutter');
  expect(through.hole_edges).toEqual(['H1', 'H2']);
  expect(through.source_sha256).toBe('features');
  h.assert(tools[through.tool].diameter_mm === 6 && through.job.parameters.depth === drills[1], 'through drill');
  h.assert(blind.hole_edges.join() === 'B1' && blind.job.parameters.depth === 6, 'blind drill');
  // The counterbored hole: a 6 mm drill at the centre, then the 10 mm counterbore on the opening edge.
  expect(cdrill.job.parameters.holes).toEqual([[38, 34]]);
  expect(cdrill.job.parameters.dia).toBe(6);
  expect(cbore.hole_edges).toEqual(['C1']);
  const q = cbore.job.parameters;
  expect([q.hole_dia, q.pilot, q.depth]).toEqual([10, 6, 4]);
  expect(tools[cbore.tool].diameter_mm).toBe(10);
  // The native engine plans the same project (the page planned it with the WASM core).
  expect(h.engine(['plan'], part).operations.length).toBe(7);
  h.assert(!page.errors.length, page.errors.join('\n'));
  return 'browser CAD features passed';
});
