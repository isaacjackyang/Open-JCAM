#!/usr/bin/env node
// With --build, inspect the active Cargo invocation (not any stale build
// logs) and require a second, incremental build to reuse the installation.
'use strict';
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const repo = path.resolve(__dirname, '..');
const target = path.join(repo, 'rust/target');
const root = path.resolve(process.env.OPEN_JCAM_OCCT_DIR || path.join(target, 'OCCT'));
const version = fs.readFileSync(path.join(repo, 'rust/Cargo.lock'), 'utf8')
  .match(/name = "occt-sys"\s+version = "([^"]+)"/)[1];

function snapshot(dir) {
  const include = path.join(dir, 'include');
  const lib = path.join(dir, 'lib');
  const header = path.join(include, 'Standard_Version.hxx');
  const text = fs.readFileSync(header, 'utf8');
  if (text.match(/^#define\s+OCC_VERSION_COMPLETE\s+"([^"]+)"/m)?.[1] !== version) {
    throw new Error(`Expected OCCT ${version} in ${header}`);
  }
  const windows = process.platform === 'win32';
  const libs = fs.readdirSync(lib).filter(f => f.endsWith(windows ? '.lib' : '.a')).sort();
  if (!libs.includes(windows ? 'TKernel.lib' : 'libTKernel.a')) throw new Error(`Missing TKernel in ${lib}`);
  // The installed libraries can approach a gigabyte. Track replacements with
  // their sizes and nanosecond mtimes without rereading every archive twice.
  const hash = createHash('sha256').update(text);
  for (const file of [header, ...libs.map(name => path.join(lib, name))]) {
    const stat = fs.statSync(file, { bigint: true });
    if (!stat.isFile() || !stat.size) throw new Error(`Empty or invalid OCCT file: ${file}`);
    hash.update(JSON.stringify([path.basename(file), String(stat.size), String(stat.mtimeNs)]));
  }
  return { version, include: fs.realpathSync(include), lib: fs.realpathSync(lib),
    libraries: libs.length, fingerprint: hash.digest('hex') };
}

function linkedDirs(messages) {
  const binary = messages.find(m => m.reason === 'compiler-artifact' && m.target.name === 'open-jcam' && m.executable);
  return messages.filter(m => m.reason === 'build-script-executed' &&
    (binary?.package_id ? m.package_id === binary.package_id : path.basename(path.dirname(m.out_dir)).startsWith('open-jcam-')))
    .flatMap(m => m.linked_paths).map(p => path.resolve(p.replace(/^native=/, '')));
}

// occt-sys derives its prefix from Cargo's OUT_DIR. Only accept the prefix
// actually linked by this build, even when an old installation exists.
function activeSnapshot(messages) {
  const dirs = linkedDirs(messages);
  const roots = new Set(dirs.filter(d => path.basename(d) === 'lib' &&
    fs.existsSync(path.join(d, '../include/Standard_Version.hxx'))).map(d => fs.realpathSync(path.dirname(d))));
  if (roots.size !== 1) throw new Error('Expected one linked OCCT installation in ' + dirs.join(', '));
  return snapshot([...roots][0]);
}

function stageCache(active, destination) {
  if (fs.existsSync(destination) && fs.realpathSync(destination) === path.dirname(active.lib)) return;
  // Only stage the installed SDK on a cache miss, never CMake's build tree.
  for (const key of ['include', 'lib']) {
    const dst = path.join(destination, key);
    if (fs.existsSync(dst)) throw new Error('Refusing to overwrite an existing OCCT directory: ' + dst);
  }
  for (const key of ['include', 'lib']) fs.cpSync(active[key], path.join(destination, key), { recursive: true, dereference: true });
  snapshot(destination);
}

function verifyBuild(messages, before, after, repeat) {
  const dirs = linkedDirs(messages);
  if (!dirs.some(dir => fs.existsSync(dir) && fs.realpathSync(dir) === after.lib)) {
    throw new Error(`Expected ${after.lib} in active Cargo search paths: ${dirs.join(', ')}`);
  }
  const binary = messages.find(m => m.reason === 'compiler-artifact' && m.target.name === 'open-jcam' && m.executable);
  if (!binary) throw new Error('Cargo did not report the open-jcam executable');
  if (before && (before.lib !== after.lib || before.fingerprint !== after.fingerprint)) throw new Error('OCCT installation changed during the build');
  if (repeat && !binary.fresh) throw new Error('Second Cargo build did not reuse the executable');
  return { ...after, executable: binary.executable, fresh: binary.fresh, reusedOCCT: !!before };
}

function build(before, repeat) {
  const args = ['build', '--release', '--locked', '--features', 'occt', '--manifest-path', 'rust/Cargo.toml',
    '--message-format=json-render-diagnostics'];
  if (process.argv.includes('--offline')) args.push('--offline');
  const start = Date.now();
  const result = spawnSync('cargo', args, { cwd: repo, encoding: 'utf8', windowsHide: true,
    stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 32 << 20 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Cargo build exited ${result.status}`);
  const messages = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  return { ...verifyBuild(messages, before, activeSnapshot(messages), repeat), elapsed_ms: Date.now() - start };
}

if (require.main === module) {
  const hit = process.env.OCCT_CACHE_HIT === 'true';
  const before = hit || fs.existsSync(path.join(root, 'include/Standard_Version.hxx')) ? snapshot(root) : null;
  const report = { restore: hit ? 'actions-hit' : before ? 'local' : 'miss', before };
  if (process.argv.includes('--build')) {
    report.first = build(before, false);
    report.second = build(report.first, true);
    if (!hit && process.argv.includes('--stage-cache')) stageCache(report.second, root);
  } else if (!before) {
    throw new Error(`Missing OCCT installation under ${root}`);
  }
  console.log(JSON.stringify(report, null, 2));
}

module.exports = { snapshot, verifyBuild, version, activeSnapshot, stageCache };
