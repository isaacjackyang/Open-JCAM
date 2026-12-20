// Run against a release engine with node --test tests/bench.test.cjs.
'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { phases } = require('../scripts/bench.cjs');
const { engineBudget, playbackBudget, overruns } = require('../scripts/bench-budgets.cjs');
const windows = require('../bench/windows-1950x.json');
const { workload } = require('../bench/budgets.json');
const system = { ...windows.system, node: 'v24.14.0' };

function bench(...args) {
  const script = path.resolve(__dirname, '../scripts/bench.cjs');
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', windowsHide: true });
}

test('the browser runner requires completed tests even when a child exits with status zero', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-jcam runner '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runner = path.join(dir, 'run.cjs');
  fs.copyFileSync(path.join(__dirname, 'browser/run.cjs'), runner);
  const harness = JSON.stringify(require.resolve('./browser/harness.cjs'));
  const script = (name, body) => fs.writeFileSync(path.join(dir, name + '.test.cjs'), body);
  const run = (...args) => spawnSync(process.execPath, args, { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  script('silent', `require(${harness}).run(async ({ cleanup }) => {
    cleanup(() => new Promise(resolve => setImmediate(() => { console.log('cleaned'); resolve(); })));
  });`);
  script('early', "console.log('complete'); process.exit(0);");
  script('pending', `require(${harness}).run(async () => new Promise(() => {}));`);
  script('broken', `require(${harness}).run(async ({ cleanup }) => {
    cleanup(() => { throw Error('cleanup failed'); });
  });`);

  const pass = run(runner, 'silent');
  assert.equal(pass.status, 0, pass.stderr);
  assert.match(pass.stdout, /cleaned[\s\S]*PASS silent\.test\.cjs/);
  const fail = run(runner, 'early', 'pending', 'broken');
  assert.equal(fail.status, 1, fail.stderr);
  assert.match(fail.stdout, /0\/3 browser tests passed/);
  assert.match(fail.stderr, /early\.test\.cjs exited without reporting completion/);
  assert.match(fail.stderr, /cleanup failed/);
  const direct = run(path.join(dir, 'pending.test.cjs'));
  assert.equal(direct.status, 1, direct.stderr);
  assert.match(direct.stderr, /exited before its body and cleanup completed/);
});

test('bad workloads are rejected before generating a terrain', () => {
  for (const [option, value] of [['--runs', '0'], ['--grid', '64'], ['--step', '10']]) {
    const result = bench(option, value);
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(option));
  }
});

test('Windows cold and warm limits cover both source runs and flag slower or larger results', () => {
  const cold = engineBudget(system, workload, 'cold').limits;
  const warm = engineBudget(system, workload, 'warm').limits;
  assert.notEqual(cold.verify.seconds, warm.verify.seconds);
  for (const baseline of windows.baselines) {
    assert.deepEqual(overruns(baseline.cold, cold, true), []);
    assert.deepEqual(overruns(baseline.warm, warm, true), []);
  }
  const sample = structuredClone(windows.baselines[0].warm);
  sample.verify.seconds = warm.verify.seconds;
  assert.deepEqual(overruns(sample, warm, true), []);
  sample.verify.seconds += 0.01;
  sample.post.peak_mb = warm.post.peak_mb + 1;
  sample.replay.peak_mb = null;
  assert.deepEqual(overruns(sample, warm, true).map(v => [v.stage, v.metric]),
    [['verify', 'seconds'], ['post', 'peak_mb'], ['replay', 'peak_mb']]);
});

test('the Windows profile only applies to comparable hardware, engine, workload and renderer', () => {
  for (const changes of [{ cpu: 'other' }, { memory_gb: 64 }, { occt: null }, { available_cpus: 4 }, { node: 'v22.0.0' }]) {
    assert.equal(engineBudget({ ...system, ...changes }, workload, 'cold'), null);
  }
  assert.equal(engineBudget(system, { ...workload, finish_step_mm: 2 }, 'cold'), null);
  const playback = { ...windows.playback, system, viewport: { width: 1400, height: 1000 } };
  assert.equal(playbackBudget({ ...playback, renderer: 'unrelated GPU' }, 0), null);
  assert.equal(playbackBudget({ ...playback, samples: 1 }, 0), null);
  for (const [index, key] of ['first_playback', 'repeat_playback'].entries()) {
    const limits = playbackBudget(playback, index);
    assert.ok(limits.min_fps > 0 && limits.max_frame_ms > 0);
    for (const baseline of windows.baselines) {
      assert.ok(baseline[key].fps >= limits.min_fps && baseline[key].p95_frame_ms <= limits.max_frame_ms);
    }
  }
});

test('missing progress cannot be reported as a completed stock pass or a real memory peak', () => {
  const row = (ms, stage, done) => [ms, 40 + done, JSON.stringify({ progress: { stage, done, total: 1 } })];
  const result = phases([row(1, 'audit', 0), row(11, 'audit', 1), row(12, 'stock', 0), row(15, 'stock', 1)]);
  assert.equal(result.machine_audit.elapsed_ms, 10);
  assert.equal(result.machine_audit.max_observed_rss_mb, 41);
  assert.equal(result.machine_audit.peak_mb, null);
  assert.equal(result.design_height_bands, null);
  assert.equal(result.stock_removal_bands, null);
});

test('repeat the small terrain through all five stages and record actual process peaks', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-jcam bench '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'measurements.json');
  const result = bench('--runs', '2', '--grid', '128', '--step', '4', '--json', file);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(report.workload.facets, 33794);
  assert.equal(report.budget.comparable_workload, false);
  assert.equal(report.budget.enforced, false);
  assert.deepEqual(report.runs.map(run => run.cache), ['cold', 'warm']);
  assert.deepEqual(report.measured, report.runs[0].measured);
  assert.deepEqual(report.runs[0].counts, report.runs[1].counts);
  for (const run of report.runs) {
    assert.equal(run.counts.gouge_cells, 0);
    assert.ok(run.counts.moves > 0 && run.counts.nc_lines > 0 && run.counts.samples > 0);
    assert.ok(run.serialize_part_ms > 0 && run.write_part_ms > 0);
    assert.deepEqual(Object.keys(run.measured), ['import', 'plan', 'verify', 'post', 'replay']);
    for (const stats of Object.values(run.measured)) {
      assert.ok(stats.seconds > 0 && stats.input_bytes > 0 && stats.output_bytes > 0);
      assert.ok(stats.output_parse_ms >= 0 && stats.output_read_ms >= 0);
      if (process.platform === 'win32') assert.ok(stats.peak_mb > 0);
    }
    for (const name of ['verify', 'replay']) {
      const measured = run.measured[name];
      for (const key of ['machine_audit', 'design_height_bands', 'stock_removal_bands']) {
        const phase = measured.phases[key];
        assert.ok(phase && phase.elapsed_ms >= 0 && phase.elapsed_ms <= measured.seconds * 1000, key);
        assert.equal(phase.peak_mb, null);
        if (process.platform === 'win32') assert.ok(phase.max_observed_rss_mb > 0);
      }
    }
  }
});
