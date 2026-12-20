// Runs the workbench browser tests one after another: node tests/browser/run.cjs [name ...]
'use strict';
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const wanted = process.argv.slice(2);
const tests = fs.readdirSync(__dirname).filter((f) => f.endsWith('.test.cjs'))
  .filter((f) => !wanted.length || wanted.some((w) => f.includes(w))).sort();
const failed = [];
for (const test of tests) {
  const start = Date.now();
  // This suite runs several independent, CPU-bound OCCT axis searches in sequence.
  const minutes = process.platform === 'win32' && test === 'native-face.test.cjs' ? 45 : 15;
  // Keep test logs live and reserve fd 3 for the harness completion signal.
  const out = spawnSync(process.execPath, [path.join(__dirname, test)], {
    stdio: ['inherit', 'inherit', 'inherit', 'pipe'], encoding: 'utf8', timeout: minutes * 60 * 1000,
    env: { ...process.env, OPEN_JCAM_TEST_COMPLETION: '1' },
  });
  if (out.error) console.error(out.error.message);
  const complete = out.output?.[3] === 'complete';
  if (out.status === 0 && !complete) console.error(`${test} exited without reporting completion`);
  const ok = !out.error && out.status === 0 && complete;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${test} (${((Date.now() - start) / 1000).toFixed(0)} s)`);
  if (!ok) failed.push(test);
}
console.log(`${tests.length - failed.length}/${tests.length} browser tests passed`);
if (failed.length) {
  console.log(`failed: ${failed.join(', ')}`);
  process.exitCode = 1;
}
