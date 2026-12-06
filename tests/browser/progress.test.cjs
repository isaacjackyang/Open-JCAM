// Long engine calls show their progress as a percentage: the floating tray row, the core's
// share-done reports through WebAssembly, and the local host's streamed STL and STEP imports.
'use strict';
const h = require('./harness.cjs');
const { expect } = h;

function occt() {
  try { h.engine(['occt-version']); return true; } catch { return false; }
}

// Records the progress reports of every streamed host request, still showing the tray row.
const recordStreams = () => {
  window.progressLog = [];
  const plain = window.streamFetch;
  window.streamFetch = (url, init, title) => {
    const task = busyTask(title, title, 0);
    return plain(url, init, title, (p) => { window.progressLog.push({url, ...p}); task.report(p); })
      .finally(() => task.done());
  };
};

function rising(reports, what) {
  h.assert(reports.length >= 3, `${what}: progress reports ${JSON.stringify(reports)}`);
  for (let i = 1; i < reports.length; i++) {
    h.assert(reports[i].fraction >= reports[i - 1].fraction, `${what}: share went back at ${i}: ${JSON.stringify(reports)}`);
  }
  h.assert(reports.every((r) => r.fraction >= 0 && r.fraction <= 1), `${what}: share outside 0..1`);
}

h.run(async ({ cleanup }) => {
  const data = h.tempDir();
  cleanup(() => h.fs.rmSync(data, { recursive: true, force: true }));
  const server = await h.serve(data);
  cleanup(() => server.close());
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, { viewport: { width: 1400, height: 1000 } });
  page.setDefaultTimeout(120000);
  const wait = { timeout: 120000 };
  await page.goto(server.url);

  // A tray row shows the stage and the share done as a percentage, and goes when done.
  await page.evaluate(() => {
    window.trayTask = busyTask('計算刀路', 'tray-test', 0);
    window.trayTask.report({ stage: 'operation', done: 1, total: 4, fraction: 0.425 });
  });
  const row = page.locator('.progress-tray .tray-row');
  await expect(row).toContainText('計算刀路 · 計算工序 2/4');
  await expect(row).toContainText('42%');
  await expect(row.locator('[role=progressbar]')).toHaveAttribute('aria-valuenow', '42');
  await page.evaluate(() => window.trayTask.report({ stage: 'trace', done: 0, total: 1, fraction: 0.3 }));
  await expect(row).toContainText('42%');
  await page.evaluate(() => window.trayTask.done());
  await expect(page.locator('.progress-tray')).toHaveCount(0);

  // The WebAssembly core reports the share of a part plan done, rising to the trace.
  const planned = await page.evaluate(async () => {
    const reports = [];
    await nativeCall('plan', CAM_PART, (p) => reports.push(p));
    return reports;
  });
  rising(planned, 'plan');
  h.assert(planned.some((r) => r.stage === 'operation') && planned.at(-1).stage === 'trace', JSON.stringify(planned));
  h.assert(planned.at(-1).fraction >= 0.97, `plan ends at ${planned.at(-1).fraction}`);
  // Without a panel of its own a quick call leaves no tray row behind.
  await page.evaluate(() => nativeCall('plan', CAM_PART));
  await expect(page.locator('.progress-tray')).toHaveCount(0);

  // A large STL streams the native import's progress from the host.
  await page.evaluate(recordStreams);
  await page.getByLabel('STEP 模型檔').setInputFiles(h.path.join(h.ROOT, 'examples/TEST.stl'));
  await expect(page.getByRole('heading', { name: 'TEST.stl' })).toBeVisible(wait);
  const stl = await page.evaluate(() => window.progressLog.filter((r) => r.url === '/stl'));
  rising(stl, 'STL import');
  for (const stage of ['read', 'faces', 'preview']) h.assert(stl.some((r) => r.stage === stage), `STL stage ${stage}`);
  h.assert(stl.at(-1).fraction >= 0.9, `STL import ends at ${stl.at(-1).fraction}`);
  h.assert((await page.evaluate('cadModel')).mesh.triangles === 250366, 'STL imported');
  await expect(page.locator('.progress-tray')).toHaveCount(0);

  // A STEP read reports Open CASCADE's transfer and meshing, then the mesh cache.
  if (occt()) {
    await page.evaluate(() => { window.progressLog = []; });
    await page.getByLabel('STEP 模型檔').setInputFiles(h.path.join(h.ROOT, 'acceptance/inputs/cad/seam.step'));
    await expect(page.getByRole('heading', { name: 'seam.step' })).toBeVisible(wait);
    const step = await page.evaluate(() => window.progressLog.filter((r) => r.url === '/step'));
    rising(step, 'STEP import');
    for (const stage of ['cad-read', 'cad-transfer', 'cad-mesh', 'cad-faces']) {
      h.assert(step.some((r) => r.stage === stage), `STEP stage ${stage}: ${JSON.stringify(step)}`);
    }
  } else {
    console.log('skip STEP progress: this engine was built without Open CASCADE');
  }
});
