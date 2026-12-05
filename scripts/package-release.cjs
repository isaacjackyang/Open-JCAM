#!/usr/bin/env node
// Packs a release of the native engine for one platform (SDD §12 G3):
//   node scripts/package-release.cjs [--engine path] [--target name] [--out dir]
// The archive holds the executable with Open CASCADE linked in, the offline workbench page, the
// start script, the licenses and third-party notices, the examples and schemas, and a
// manifest.json with each file's SHA-256. Nothing in it needs Python, FreeCAD or a network.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const windows = process.platform === 'win32';
const exe = windows ? 'open-jcam.exe' : 'open-jcam';
// Windows' own bsdtar writes zip; a GNU tar earlier on PATH (Git Bash) cannot.
const tar = windows ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';

function option(name, fallback) {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const engine = path.resolve(option('--engine', path.join(root, 'rust', 'target', 'release', exe)));
const os = { win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform] || process.platform;
const target = option('--target', `${os}-${process.arch}`);
const out = path.resolve(option('--out', path.join(root, 'dist', 'release')));
const version = fs.readFileSync(path.join(root, 'rust', 'Cargo.toml'), 'utf8').match(/^version = "([^"]+)"/m)[1];
const name = `open-jcam-${version}-${target}`;
const dir = path.join(out, name);

function copy(from, to) {
  fs.mkdirSync(path.dirname(path.join(dir, to)), { recursive: true });
  fs.copyFileSync(path.join(root, from), path.join(dir, to));
}

function copyTree(from, to = from) {
  for (const entry of fs.readdirSync(path.join(root, from), { withFileTypes: true })) {
    if (entry.isDirectory()) copyTree(path.join(from, entry.name), path.join(to, entry.name));
    else copy(path.join(from, entry.name), path.join(to, entry.name));
  }
}

/** The Visual C++ runtime folder of the newest installed toolset, for app-local deployment. */
function vcRuntime() {
  const vswhere = path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  const install = execFileSync(vswhere, ['-latest', '-products', '*', '-property', 'installationPath'], { encoding: 'utf8' }).trim();
  const redist = path.join(install, 'VC', 'Redist', 'MSVC');
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  for (const ver of fs.readdirSync(redist).filter(v => /^\d/.test(v)).sort().reverse()) {
    const base = path.join(redist, ver, arch);
    if (!fs.existsSync(base)) continue;
    const crt = fs.readdirSync(base).find(d => /^Microsoft\.VC\d+\.CRT$/.test(d));
    if (crt) return path.join(base, crt);
  }
  throw new Error(`no Visual C++ runtime under ${redist}`);
}

/** Copies the Visual C++ runtime DLLs that the executable imports next to it, so a Windows
 * machine without the Visual C++ Redistributable runs it (Microsoft permits app-local copies). */
function bundleVcRuntime() {
  const image = fs.readFileSync(engine).toString('latin1').toLowerCase();
  const crt = vcRuntime();
  const dlls = fs.readdirSync(crt).filter(f => f.toLowerCase().endsWith('.dll') && image.includes(f.toLowerCase()));
  for (const dll of dlls) fs.copyFileSync(path.join(crt, dll), path.join(dir, dll));
  fs.writeFileSync(path.join(dir, 'THIRD-PARTY', 'Microsoft-Visual-C++-runtime.txt'),
    `${dlls.join(', ')}\nMicrosoft Visual C++ runtime, from ${path.basename(path.dirname(path.dirname(crt)))} (${path.basename(crt)}).\n` +
    'Redistributed app-locally under the Microsoft Visual Studio redistributable code terms: https://visualstudio.microsoft.com/license-terms/\n');
  return dlls;
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function listFiles(base, rel = '') {
  return fs.readdirSync(path.join(base, rel), { withFileTypes: true }).flatMap(e => {
    const p = rel ? `${rel}/${e.name}` : e.name;
    return e.isDirectory() ? listFiles(base, p) : [p];
  }).sort();
}

function commit() {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(); } catch { return null; }
}

if (!fs.existsSync(engine)) throw new Error(`no engine at ${engine}; cargo build --release --features occt first`);
const occt = JSON.parse(execFileSync(engine, ['occt-version'], { encoding: 'utf8' })).occt;
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });

fs.copyFileSync(engine, path.join(dir, exe));
fs.chmodSync(path.join(dir, exe), 0o755);
copy('dist/Open-JCAM-Setup.html', 'Open-JCAM-Workbench.html');
for (const f of ['LICENSE', 'README.md', 'README.en.md']) copy(f, f);
copyTree('THIRD-PARTY');
copyTree('examples');
copyTree('schemas');
let runtime = [];
if (windows) {
  copy('START_UI.cmd', 'START_UI.cmd');
  runtime = bundleVcRuntime();
} else {
  const start = path.join(dir, 'start-ui.sh');
  fs.writeFileSync(start, '#!/bin/sh\n# Opens the Open-JCAM workbench; keep this terminal open while using it.\ncd "$(dirname "$0")" && exec ./open-jcam serve "$@"\n');
  fs.chmodSync(start, 0o755);
}

const files = listFiles(dir).map(p => ({ path: p, bytes: fs.statSync(path.join(dir, p)).size, sha256: sha256(path.join(dir, p)) }));
const manifest = { name, version, target, commit: commit(), occt, vc_runtime: runtime, files };
fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 1) + '\n');

const archive = path.join(out, windows ? `${name}.zip` : `${name}.tar.gz`);
fs.rmSync(archive, { force: true });
// A zip on Windows (bsdtar picks the format from -a and the suffix), a tarball elsewhere.
execFileSync(tar, windows ? ['-a', '-c', '-f', archive, '-C', out, name] : ['-c', '-z', '-f', archive, '-C', out, name], { stdio: 'inherit' });
console.log(JSON.stringify({ archive, directory: dir, files: files.length + 1, bytes: fs.statSync(archive).size, sha256: sha256(archive) }));
