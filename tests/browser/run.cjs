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
  const out = spawnSync(process.execPath, [path.join(__dirname, test)], { stdio: 'inherit', timeout: minutes * 60 * 1000 });
  if (out.error) console.error(out.error.message);
  const ok = out.status === 0;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${test} (${((Date.now() - start) / 1000).toFixed(0)} s)`);
  if (!ok) failed.push(test);
}
console.log(`${tests.length - failed.length}/${tests.length} browser tests passed`);
if (failed.length) {
  console.log(`failed: ${failed.join(', ')}`);
  process.exitCode = 1;
}
