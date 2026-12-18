// Playback budget (SDD §12 G9): the digital twin replays the NC program of a finishing pass on
// TEST.stl (250 366 facets) at 64x; the page must keep the frame rate and p95 frame duration in
// bench/budgets.json while the tool moves (enforced with OPEN_JCAM_BUDGETS=enforce on the reference
// runner, reported elsewhere). Use --runs 2 --json playback.json for first and repeat playback.
'use strict';
const h = require('./harness.cjs');
const { expect } = h;
const { parseArgs } = require('node:util');
const { systemInfo, playbackBudget } = require('../../scripts/bench-budgets.cjs');

h.run(async ({ cleanup }) => {
  const budget = JSON.parse(h.fs.readFileSync(h.path.join(h.ROOT, 'bench/budgets.json'), 'utf8')).playback;
  const { values } = parseArgs({ options: { runs: { type: 'string' }, json: { type: 'string' },
    'report-only': { type: 'boolean' } } });
  const count = Number(values.runs ?? 1);
  h.assert(Number.isSafeInteger(count) && count > 0, '--runs needs a positive integer');
  const data = h.tempDir();
  cleanup(() => h.fs.rmSync(data, { recursive: true, force: true }));
  const server = await h.serve(data);
  cleanup(() => server.close());
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, { viewport: { width: 1400, height: 1000 } });
  page.setDefaultTimeout(180000);
  await page.goto(server.url);
  const renderer = await page.evaluate(() => {
    const gl = document.createElement('canvas').getContext('webgl');
    const info = gl?.getExtension('WEBGL_debug_renderer_info');
    const name = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : null;
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    return name;
  });
  // Boundary snapshots avoid polling and perturbing the frame cadence. The V8
  // heap excludes GPU resources and most native memory. It is not a process peak.
  const cdp = await page.context().newCDPSession(page);
  const heap = async () => (await cdp.send('Runtime.getHeapUsage')).usedSize / 2 ** 20;
  const initialHeap = await heap();
  const start = performance.now();
  await page.getByLabel('STEP 模型檔').setInputFiles(h.path.join(h.ROOT, 'examples/TEST.stl'));
  await expect(page.getByRole('heading', { name: 'TEST.stl' })).toBeVisible({ timeout: 180000 });
  const imported = performance.now();
  const importedHeap = await heap();
  const replayStart = performance.now();
  await page.evaluate(() => {
    const cad = cadModel;
    const tool = { flute_mm: 8, stickout_mm: 18, holder_diameter_mm: 16, holder_length_mm: 25 };
    const part = {
      kind: 'part', version: 1, name: 'playback',
      setups: [{ id: 'top', wcs: 54, origin_mm: [0, 0, 0], model_origin_mm: [-25, -25, 36],
        model_axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], escape: 'Z' }],
      tools: [{ id: 'T3', slot: 3, role: 'ball', diameter_mm: 4, ...tool }],
      operations: [{
        id: 'finish', tool: 'T3', setup: 'top', faces: [cad.faces.find((f) => f.bounds_mm[1][2] === 36).id],
        source_sha256: cad.sha256, source_deflection_mm: cad.deflection_mm,
        job: { version: 1, post: 'linuxcnc', feed_mm_min: 1200, entry_feed_mm_min: 300, spindle_rpm: 12000, method: 'mesh_radial',
          parameters: { surface_mesh: [[[0, 0, -1], [1, 0, -1], [0, 1, -1]]], dia: 4, allow: 0, safe: 4, surface_step: 2, pattern_center: [25, 25] } },
      }],
      machine: { model: 'xyz', park: [0, 0, 40, 0, 0], pivot_mm: [0, 0, 0],
        limits: [[-200, 200], [-200, 200], [-200, 200], [-720, 720], [-720, 720]], linear_rate: 2400, rotary_rate: 600,
        bodies: [], collision_pairs: [], macros: [], layout: 'c_frame_table_xy' },
      cad,
    };
    resetProjectHistory();
    openPart(part, 0, 'cad');
  });
  await page.getByRole('tab', { name: '數位雙生模擬' }).click();
  await expect(page.getByText('已完成模擬', { exact: false })).toBeVisible({ timeout: 180000 });
  const replayed = performance.now();
  const samples = await page.evaluate(() => twinCache.get(partDraft)?.replay?.plan?.trace?.length ?? 0);
  h.assert(samples > 1000, `replayed samples ${samples}`);
  await page.getByLabel('播放速度').selectOption('64');
  const slider = page.getByLabel('模擬刀位');
  const runs = [];
  const report = { system: systemInfo(h.ENGINE), browser: browser.version(), renderer, viewport: page.viewportSize(),
    samples, speed: 64, window_ms: budget.window_ms,
    import_ms: imported - start, prepare_replay_ms: replayed - replayStart,
    js_heap_mb: { initial: initialHeap, after_import: importedHeap, before_playback: await heap() },
    browser_peak_mb: null, gpu_peak_mb: null, runs };
  report.matched_profile = !!playbackBudget(report, 0);
  report.enforced = report.matched_profile && !values['report-only'] && process.env.OPEN_JCAM_BUDGETS === 'enforce';
  if (!report.matched_profile) console.log('No matched playback profile. Reporting measurements only.');
  console.log(`TEST.stl: import ${report.import_ms.toFixed(0)} ms, prepare replay ${report.prepare_replay_ms.toFixed(0)} ms, ${samples} samples`);
  for (let i = 0; i < count; i++) {
    await slider.fill('0');
    const play = await page.getByRole('button', { name: '播放', exact: true }).elementHandle();
    // Use a common animation clock for both ends of every interval. Stop when the
    // tool reaches the last sample, so idle frames cannot inflate the measured FPS.
    const { frames, before, after } = await slider.evaluate((input, { ms, play }) => new Promise((resolve) => {
      requestAnimationFrame((first) => {
        const frames = [], before = input.valueAsNumber;
        play.click();
        let last = first;
        const frame = (t) => {
          frames.push(t - last);
          last = t;
          if (t - first < ms && input.valueAsNumber < Number(input.max)) requestAnimationFrame(frame);
          else resolve({ frames, before, after: input.valueAsNumber });
        };
        requestAnimationFrame(frame);
      });
    }), { ms: budget.window_ms, play });
    await play.dispose();
    h.assert(before === 0 && after > before, `unexpected playback interval (${before} -> ${after})`);
    const elapsed = frames.reduce((sum, t) => sum + t, 0);
    const sorted = frames.sort((a, b) => a - b);
    const fps = frames.length * 1000 / elapsed;
    const p95 = sorted[Math.ceil(0.95 * sorted.length) - 1];
    const longest = sorted.at(-1);
    const limits = playbackBudget(report, i);
    runs.push({ run: i + 1, playback: i ? 'repeat' : 'first', frames: frames.length, elapsed_ms: elapsed,
      first_sample: before, last_sample: after, fps, p95_frame_ms: p95, longest_frame_ms: longest,
      js_heap_after_mb: await heap(), limits, passed: limits ? fps >= limits.min_fps && p95 <= limits.max_frame_ms : null });
    console.log(`Playback ${i + 1}/${count}: ${fps.toFixed(1)} fps, p95 frame ${p95.toFixed(0)} ms, longest ${longest.toFixed(0)} ms`
      + (limits ? ` (limits >= ${limits.min_fps} fps, p95 <= ${limits.max_frame_ms} ms)` : ''));
  }
  await cdp.detach();
  if (values.json) h.fs.writeFileSync(values.json, JSON.stringify(report, null, 2));
  // The budget holds on the reference runner (OPEN_JCAM_BUDGETS=enforce in CI); elsewhere it is reported.
  if (report.enforced) for (const { fps, p95_frame_ms: p95, limits } of runs) {
    h.assert(fps >= limits.min_fps, `playback ${fps.toFixed(1)} fps is below the ${limits.min_fps} fps budget`);
    h.assert(p95 <= limits.max_frame_ms, `95th percentile frame ${p95.toFixed(0)} ms exceeds ${limits.max_frame_ms} ms`);
  }
  h.assert(!page.errors.length, page.errors.join('\n'));
});
