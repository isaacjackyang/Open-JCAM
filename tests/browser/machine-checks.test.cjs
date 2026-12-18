'use strict';
const h = require('./harness.cjs');
const { expect } = h;
const cases = require('../fixtures/inspection.json');

// Exercise the embedded WASM worker without a host, then compare its decisions
// with the native executable on the same part. No NC is written to disk.
h.run(async ({ cleanup }) => {
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser);
  await page.context().setOffline(true);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT, 'dist/Open-JCAM-Setup.html'), 'utf8'));

  async function check(part, pair) {
    const full = h.engine(['inspect-summary'], {project:part,include_report:true});
    const issues = full.simulation.issues;
    const result = await page.evaluate(async project => {
      const { simulation, inspection_summary: summary } = await nativeCall('inspect-summary', {project,include_report:true});
      try {
        const post = await nativeCall('post', project);
        return { summary, issues: simulation.issues, extension: post.extension };
      } catch (error) {
        return { summary, issues: simulation.issues, error: error.message };
      }
    }, part);
    expect(result.issues).toEqual(issues);
    expect(result.summary).toEqual(full.inspection_summary);
    expect(result.summary.verdict === 'collision').toBe(!!pair);
    if (pair) {
      expect(issues.length).toBeGreaterThan(0);
      for (const hit of issues) expect(hit.pair).toEqual(pair);
      expect(result.error).toContain('stop');
      expect(() => h.engine(['post'], part)).toThrow(/stop/);
    } else {
      expect(issues).toEqual([]);
      expect(result.extension).toBe(part.dual_channels ? 'dual.jsonl' : 'ngc');
      expect(h.engine(['post'], part).extension).toBe(result.extension);
    }
    return issues;
  }

  const turn = h.fixture('xyzc-dual-turn-mill.part.json');
  delete turn.dual_channels;
  turn.operations = turn.operations.filter(op => op.id === 'OD');
  turn.machine.collision_pairs.push(['holder', 'stop']);
  const fixed = { id: 'stop', frame: 'fixed' };
  turn.machine.bodies.push(fixed);
  for (const {contact, ...bounds} of cases.holder) {
    Object.assign(fixed, bounds);
    await check(turn, contact ? ['holder', 'stop'] : undefined);
  }

  const dual = h.fixture('xyzc-dual-turn-mill.part.json');
  dual.machine.live_axial_head = cases.live_axial_head;
  const jaw = { id: 'stop', frame: 'chuck_c' };
  dual.machine.bodies.push(jaw);
  const contacts = [];
  for (const [i, [x, y]] of cases.jaws.entries()) {
    jaw.min_mm = [x - 1, y - 1, -2];
    jaw.max_mm = [x + 1, y + 1, 0];
    const hits = await check(dual, i===2 ? undefined : ['live_axial_head', 'stop']);
    expect(hits.every(hit => hit.channel === 2)).toBe(true);
    contacts.push(hits.map(hit => hit.sample));
  }
  expect(contacts[0]).toEqual(contacts[1]);
  expect(contacts[2]).toEqual([]);

  const project = h.fixture('arc.part.json');
  project.machine.max_cutting_feed_mm_min = 1000;
  for (const [motion, rate] of [['G93 G1 X10. F500.', 5000], ['G94 G1 X10. F5000.', 5000], ['G93 G1 X10. F100.', 1000]]) {
    const nc = ['T1 M6', 'S1200 M3', 'G0 G43 H1 X0. Y0. Z5.', motion, 'M30'].join('\n');
    const native = h.engine(['replay-gcode'], { project, nc });
    const wasm = await page.evaluate(async input => {
      const replay = await nativeCall('replay-gcode', input);
      return { move: replay.plan.trace.find(row => row.nc_line === 4), findings: replay.gcode.findings };
    }, { project, nc });
    expect(wasm.move).toEqual(native.plan.trace.find(row => row.nc_line === 4));
    expect(wasm.move.feed_mm_min).toBe(rate);
    expect(wasm.move.motion_s).toBeCloseTo(600 / rate, 8);
    expect(wasm.findings).toEqual(native.gcode.findings);
    expect(wasm.findings).toEqual(rate > 1000
      ? [{ kind: 'feed_over_limit', line: 4, feed_mm_min: rate, limit_mm_min: 1000 }] : []);
  }
  expect(page.errors).toEqual([]);
  return 'Offline WASM and native checks agree on turning geometry, CH2 contacts, export and G93/G94 limits.';
});
