// Cancel real synchronous WebAssembly work without a desktop host. The queue must
// keep its input snapshots and continue on a fresh worker after termination.
'use strict';
const h = require('./harness.cjs');
const { expect } = h;

h.run(async ({ cleanup }) => {
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, { viewport: { width: 1366, height: 768 } });
  await page.context().setOffline(true);
  const hostRequests = [];
  page.on('request', req => { if (/\/(cancel|native)$/.test(req.url())) hostRequests.push(req.url()); });
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT, 'dist/Open-JCAM-Setup.html'), 'utf8'));
  const wait = { timeout: 30000 };
  const tray = page.locator('.progress-tray');
  const row = name => tray.locator('.tray-row').filter({ hasText: name });
  const stop = name => row(name).getByRole('button', { name: '取消' });
  const state = () => page.evaluate(() => ({
    pending: pending.size, active: !!activeWasmCall, worker: !!worker, original: worker === window.originalWorker,
    reports: window.simulationReports, cancelled: window.cancelled,
  }));

  // A long series of finishing passes produces real progress from the Rust core.
  const initial = await page.evaluate(async () => {
    const baseline = await nativeCall('plan', CAM_LATHE);
    window.originalWorker = worker;
    window.simulationReports = 0;
    window.cancelled = [];
    window.longSimulation = () => {
      const job = structuredClone(CAM_LATHE);
      job.simulation = { cell_mm: 0.001 };
      job.operations = Array.from({ length: 40 }, (_, i) => ({ ...job.operations[2], id: 'finish-' + i }));
      return nativeCall('simulate', job, p => { if (p.stage === 'simulate') simulationReports++; })
        .then(() => 'finished', e => { cancelled.push('simulate'); return e.name; });
    };
    window.running = longSimulation();
    window.queued = nativeCall('verify', CAM_LATHE).then(() => 'finished', e => {
      cancelled.push('verify'); return e.name;
    });
    const draft = structuredClone(CAM_LATHE);
    window.survivor = nativeCall('plan', draft).then(result => result.operations.map(o => o.id));
    draft.operations[0].method = 'changed-after-submission';
    return { ids: baseline.operations.map(o => o.id), tray: !!document.querySelector('.progress-tray') };
  });
  expect(initial.tray).toBe(false);
  await page.waitForFunction(() => simulationReports > 0, null, wait);
  await expect(stop('回讀驗證 NC · 等待')).toBeVisible(wait);
  await expect(stop('計算刀路 · 等待')).toBeVisible(wait);
  const original = page.workers();
  expect(original).toHaveLength(1);
  expect(await state()).toMatchObject({ pending: 3, active: true, original: true });
  await stop('回讀驗證 NC · 等待').click();
  expect(await page.evaluate(() => queued)).toBe('AbortError');
  expect(await state()).toMatchObject({ pending: 2, active: true, original: true, cancelled: ['verify'] });
  expect(page.workers()[0]).toBe(original[0]);
  await expect(row('回讀驗證 NC')).toHaveCount(0);

  await stop('模擬剩料與干涉').click();
  expect(await page.evaluate(() => running)).toBe('AbortError');
  expect(await page.evaluate(() => survivor)).toEqual(initial.ids);
  await expect.poll(() => page.workers().includes(original[0])).toBe(false);
  expect(page.workers()).toHaveLength(1);
  await expect(tray).toHaveCount(0);
  expect(await state()).toMatchObject({ pending: 0, active: false, worker: true, original: false, cancelled: ['verify', 'simulate'] });

  // With no survivor the worker stays terminated until the next call. A failed
  // request on the next worker must not reject unrelated requests behind it.
  await page.evaluate(() => {
    window.originalWorker = worker;
    window.simulationReports = 0;
    window.running = longSimulation();
  });
  await page.waitForFunction(() => simulationReports > 0, null, wait);
  await stop('模擬剩料與干涉').click();
  expect(await page.evaluate(() => running)).toBe('AbortError');
  expect(await state()).toMatchObject({ pending: 0, active: false, worker: false });
  await expect.poll(() => page.workers().length).toBe(0);
  await expect(tray).toHaveCount(0);
  const resumed = await page.evaluate(async () => {
    const invalid = structuredClone(CAM_LATHE);
    invalid.operations[0].tool = 'missing-tool';
    const [bad, good] = await Promise.allSettled([nativeCall('plan', invalid), nativeCall('plan', CAM_LATHE)]);
    return [bad.status, good.status, good.value?.operations.map(o => o.id)];
  });
  expect(resumed).toEqual(['rejected', 'fulfilled', initial.ids]);
  expect(await state()).toMatchObject({ pending: 0, active: false, worker: true, original: false });
  await expect(tray).toHaveCount(0);
  expect(hostRequests).toEqual([]);
  expect(page.errors).toEqual([]);
  return 'Offline WASM cancellation, queue isolation, input snapshots, cleanup and worker restart passed.';
});
