'use strict';
// Exercise the recipes offered by each machine through the editor and offline engine.
const h = require('./harness.cjs');
const { expect } = h;

h.run(async ({ cleanup }) => {
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, { viewport: { width: 1366, height: 768 } });
  await page.context().setOffline(true);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT, 'dist/Open-JCAM-Setup.html'), 'utf8'));
  const btn = name => page.getByRole('button', { name, exact: true });
  const status = page.locator('#status');
  const xz = ['turn_face', 'turn_od', 'turn_id', 'groove_od', 'groove_id', 'groove_face', 'part', 'turn_thread'];
  const xzc = [...xz, 'live_axial', 'live_radial', 'wrap_c', 'polar', 'live_face_slot', 'live_radial_slot'];
  const xyzc = [...xzc, 'live_face_pocket', 'live_radial_flat'];
  for (const [model, expected] of Object.entries({ xz, xzc, xyzc })) {
    const results = await page.evaluate(async model => {
      const blank = () => emptyWorkpiece(model, virtualProfile(model), standardLibrary(model), true);
      const results = {};
      for (const [key] of treeMethodChoices(blank())) {
        const part = blank();
        const item = newToolpathDraft(part, null, null, key, methodDraftSettings(part, key));
        await applyToolpathEdit(part, { kind: 'draft', item });
        const stock = part.machine.turn_blank;
        stock.radial_bins = 24;
        stock.axial_bins = 32;
        // Exercise the exported program rather than asking replay to generate its own.
        const post = await nativeCall('post', part);
        const out = await nativeCall('replay-nc', { project: part, nc: post.nc });
        results[key] = {
          methods: part.operations.map(op => op.job.method),
          tool: part.operations[0].tool,
          postedLines: post.readback.lines,
          lines: out.readback.lines, moves: out.plan.trace.length,
          issues: out.simulation.issues,
          missingAxisMoves: out.plan.trace.filter(({ q }) =>
            q[3] !== 0 || (model !== 'xyzc' && q[1] !== 0) || (model === 'xz' && q[4] !== 0)).length,
          removed: out.chuck_replay.passes.reduce((sum, pass) => sum + pass.removed_cells, 0),
        };
      }
      return results;
    }, model);
    expect(Object.keys(results).sort(), model).toEqual([...expected].sort());
    for (const [method, result] of Object.entries(results)) {
      const label = model + ' ' + method;
      expect(result.methods, label).toEqual([method]);
      expect(result.postedLines, label).toBe(result.lines);
      expect(result.missingAxisMoves, label).toBe(0);
      expect(result.issues, label).toEqual([]);
      for (const key of ['lines', 'moves', 'removed']) expect(result[key], label).toBeGreaterThan(0);
      if (process.argv.includes('--details')) {
        const { tool, moves, lines, removed } = result;
        console.log('METHOD ' + JSON.stringify({ host: 'offline', machine: model, key: method, tool, moves, lines, removed }));
      }
    }
    console.log(model.toUpperCase() + ' verified NC replay and stock removal (' + expected.length + '): ' + expected.join(', '));
  }

  // A standalone sequence is bound to its machine and inventory.
  await page.evaluate(() => gotoPage(7));
  await btn('載入 XZC 車銑範例').click();
  const passed = '已通過 19 個虛擬事件的交接檢查。';
  await expect(status).toContainText(passed);
  const save = btn('儲存交接專案');
  const seq = JSON.parse(await h.download(page, () => save.click()));
  expect(seq.machine).toBe('xzc');
  expect(await page.evaluate(() => problem(config))).toBe('');
  await page.locator('summary').filter({ hasText: '編輯工序事件' }).click();
  await page.getByLabel('車銑工序事件').fill(JSON.stringify(seq.events.filter(e => e.action !== 'retract')));
  await expect(save).toBeDisabled();
  await btn('檢查交接').click();
  await expect(page.locator('#status.error')).toBeVisible();
  await expect(save).toBeDisabled();
  const load = () => page.locator('#file').setInputFiles(h.file('turn.sequence.json', seq));
  await load();
  await expect(save).toBeEnabled();
  await expect(page.locator('.turn-log tr')).toHaveCount(20);
  await btn('載入 XYZC 車銑範例').click();
  await expect(status).toContainText(passed);
  await load();
  await expect(status).toContainText('相同機型');
  expect(await page.evaluate(() => config.machine)).toBe('xyzc');

  const openPeer = name => page.evaluate(part => {
    cadTwinMode = false;
    openPart(part, 1, 'cad', { kind: 'op', index: 1 });
  }, h.fixture(name + '.part.json'));
  await openPeer('dual-turn-mill');
  await expect(page.getByText('車銑同切時工件連續旋轉', { exact: false })).toBeVisible();
  await expect(page.locator('.mt-pattern')).toHaveCount(0);
  await openPeer('dual-twin-mill');
  await expect(page.getByText('CH2 使用對向刀座', { exact: false })).toBeVisible();
  const diagram = page.locator('.mt-pattern canvas');
  await expect(diagram).toBeVisible();
  // On the opposite slide the upper quadrant of the part is reached at C90.
  await diagram.scrollIntoViewIfNeeded();
  const box = await diagram.boundingBox();
  await diagram.click({ position: { x: box.width / 2, y: box.height / 4 } });
  const c = Number(await page.getByLabel('首孔 C 角度 (°)').inputValue());
  expect(Math.abs(c - 90)).toBeLessThan(2);
  expect(page.errors).toEqual([]);
  return 'All 38 machine and method combinations (8 XZ, 14 XZC, 16 XYZC) and sequence checks passed.';
});
