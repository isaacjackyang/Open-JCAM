// node --test tests/release.test.cjs
'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { workbench, checkWorkbench, listFiles, localLinks, sha256, verifyManifest } = require('../scripts/release-files.cjs');
const { snapshot, verifyBuild, version, activeSnapshot, stageCache } = require('../scripts/check-occt-cache.cjs');

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-jcam checks '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function manifest(dir) {
  return listFiles(dir).map(name => {
    const file = path.join(dir, name);
    return { path: name, bytes: fs.statSync(file).size, sha256: sha256(file) };
  });
}

function cli(script, args, env = {}) {
  return spawnSync(process.execPath, [path.resolve(__dirname, '../scripts', script), ...args], {
    encoding: 'utf8', windowsHide: true, env: { ...process.env, ...env },
  });
}

test('the CI digest from the build job is mandatory before browser tests', () => {
  const output = cli('release-files.cjs', ['--output']);
  assert.equal(output.status, 0, output.stderr);
  const hash = sha256(workbench);
  assert.equal(output.stdout.trim(), `sha256=${hash}`);
  const run = digest => cli('release-files.cjs', [], { OPEN_JCAM_WORKBENCH_SHA256: digest });
  assert.equal(run(hash).status, 0);
  assert.match(run('').stderr, /Missing or invalid OPEN_JCAM_WORKBENCH_SHA256/);
  assert.match(run('0'.repeat(64)).stderr, /differs from the rebuilt HTML/);
});

test('a checksum for a different archive with a matching suffix fails before extraction', t => {
  const dir = temp(t);
  const archive = path.join(dir, 'test.zip');
  const sums = path.join(dir, 'SHA256SUMS');
  fs.writeFileSync(archive, 'not an archive');
  fs.writeFileSync(sums, `${sha256(archive)}  other-test.zip\n`);
  const result = cli('check-release.cjs', [archive, sums]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /release check failed: test.zip matches SHA256SUMS/);
});

test('a stale workbench fails even with a freshly regenerated release manifest', t => {
  const dir = temp(t);
  const html = path.join(dir, 'Open-JCAM-Workbench.html');
  fs.writeFileSync(html, '<html>rebuilt</html>');
  const expected = sha256(html);
  assert.equal(checkWorkbench(html, expected), expected);
  for (const digest of [undefined, '', 'not-a-digest']) {
    assert.throws(() => checkWorkbench(html, digest), /OPEN_JCAM_WORKBENCH_SHA256/);
  }
  fs.writeFileSync(html, '<html>old</html>');
  verifyManifest(dir, manifest(dir));
  assert.throws(() => checkWorkbench(html, expected), /differs from the rebuilt HTML/);
});

test('the extracted file list, sizes and hashes must match in both directions', t => {
  const dir = temp(t);
  const doc = path.join(dir, 'README.md');
  fs.writeFileSync(doc, 'good');
  const files = manifest(dir);
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ files }));
  verifyManifest(dir, files);
  assert.throws(() => verifyManifest(dir, [...files, ...files]), /duplicate manifest path/);
  assert.throws(() => verifyManifest(dir, [{ ...files[0], bytes: 0 }]), /does not match/);
  assert.throws(() => verifyManifest(dir, [{ ...files[0], path: '../outside' }]), /Missing or duplicate/);
  fs.writeFileSync(doc, 'oops');
  assert.throws(() => verifyManifest(dir, files), /does not match/);
  fs.writeFileSync(doc, 'good');
  fs.writeFileSync(path.join(dir, 'extra.txt'), 'extra');
  assert.throws(() => verifyManifest(dir, files), /absent from manifest/);
});

test('both offline guides must resolve local links, including escaped paths and fragments', t => {
  const dir = temp(t);
  fs.mkdirSync(path.join(dir, 'docs'));
  const demo = 'docs/arc plate.json';
  fs.writeFileSync(path.join(dir, demo), '{}');
  const declared = new Set([demo]);
  for (const doc of ['README.md', 'README.en.md']) {
    const file = path.join(dir, doc);
    fs.writeFileSync(file, '[Demo](./docs/arc%20plate.json#part) [Online](https://example.com/) [Local](#title)');
    assert.deepEqual([...localLinks(dir, doc, declared)], [demo]);
    fs.appendFileSync(file, '\n[Bad link](docs/missing.json)');
    assert.throws(() => localLinks(dir, doc, declared), /points to a missing file/);
  }
});

test('OCCT reuse requires the active Cargo path, stable installation and fresh second executable', t => {
  const root = temp(t);
  const lib = path.join(root, 'lib');
  fs.mkdirSync(lib);
  fs.mkdirSync(path.join(root, 'include'));
  const header = path.join(root, 'include/Standard_Version.hxx');
  fs.writeFileSync(header, '#define OCC_VERSION_COMPLETE "0.0.0"');
  assert.throws(() => snapshot(root), /Expected OCCT/);
  fs.writeFileSync(header, `#define OCC_VERSION_COMPLETE "${version}"`);
  assert.throws(() => snapshot(root), /Missing TKernel/);
  const kernel = path.join(lib, process.platform === 'win32' ? 'TKernel.lib' : 'libTKernel.a');
  fs.writeFileSync(kernel, 'cached');
  const before = snapshot(root);
  const cargo = (dir, fresh) => [
    { reason: 'build-script-executed', out_dir: path.join(root, 'build/open-jcam-test/out'), linked_paths: [`native=${dir}`] },
    { reason: 'compiler-artifact', target: { name: 'open-jcam' }, fresh, executable: 'open-jcam' },
  ];
  assert.equal(verifyBuild(cargo(lib, false), null, before, false).reusedOCCT, false);
  assert.equal(verifyBuild(cargo(lib, true), before, snapshot(root), true).reusedOCCT, true);
  assert.throws(() => verifyBuild(cargo(root, true), before, before, true), /active Cargo search paths/);
  assert.throws(() => verifyBuild(cargo(lib, false), before, before, true), /Second Cargo build/);
  const messages = cargo(lib, true);
  messages[0].out_dir = path.join(root, 'different-layout/hash/out');
  messages[0].package_id = messages[1].package_id = 'path+file:///rust#open-jcam@0.10.0';
  messages.unshift({reason:'build-script-executed',package_id:'unrelated',linked_paths:['native=/stale/lib']});
  const active = activeSnapshot(messages);
  assert.equal(active.lib, before.lib);
  const cache = path.join(temp(t), 'OCCT');
  stageCache(active, cache);
  assert.equal(snapshot(cache).libraries, before.libraries);
  assert.throws(() => stageCache(active, cache), /overwrite/);
  assert.throws(() => activeSnapshot(cargo(root, true)), /one linked OCCT/);
  fs.appendFileSync(kernel, ' rebuilt');
  assert.throws(() => verifyBuild(cargo(lib, true), before, snapshot(root), true), /installation changed/);
});
