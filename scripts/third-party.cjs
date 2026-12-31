#!/usr/bin/env node
// Third-party notices for the engine and the embedded browser runtime.
//
// THIRD-PARTY/Rust-crates.txt covers the WebAssembly build that the offline page embeds;
// THIRD-PARTY/Rust-crates-native.txt adds the crates only the native executable links (SQLite
// through rusqlite and their dependencies). Usage:
//   node scripts/third-party.cjs --check   fail when a crate cargo links is missing or stale
//   node scripts/third-party.cjs --write   regenerate Rust-crates-native.txt from the cargo registry
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const wasmList = path.join(root, 'THIRD-PARTY', 'Rust-crates.txt');
const nativeList = path.join(root, 'THIRD-PARTY', 'Rust-crates-native.txt');
const HEADER = /^([A-Za-z0-9_-]+)-(\d+\.\d+\.\d+\S*)$/;

/** Crates (name-version) that the native engine with Open CASCADE links, from cargo tree. */
function linked() {
  const out = execFileSync('cargo', ['tree', '-e', 'normal', '--features', 'occt', '--prefix', 'none', '--locked'], {
    cwd: path.join(root, 'rust'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
  });
  const crates = new Map();
  for (const line of out.split('\n')) {
    const m = line.match(/^(\S+) v(\S+)/);
    if (m && m[1] !== 'open-jcam') crates.set(`${m[1]}-${m[2]}`, { name: m[1], version: m[2] });
  }
  return crates;
}

/** The name-version headings of a notice file. */
function listed(file) {
  if (!fs.existsSync(file)) return new Set();
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  return new Set(lines.filter((l, i) => HEADER.test(l) && (i === 0 || lines[i - 1] === '')));
}

/** The crate's own license text: MIT where it offers a choice, plus any data license it adds. */
function licenseText(dir) {
  const files = fs.readdirSync(dir);
  const pick = (...names) => names.map(n => files.find(f => f.toUpperCase() === n)).find(Boolean);
  const main = pick('LICENSE-MIT', 'LICENSE-MIT.MD', 'LICENSE', 'LICENSE.MD', 'LICENSE.TXT', 'COPYING', 'LICENSE-ZLIB', 'LICENSE-APACHE');
  if (!main) throw new Error(`no license file in ${dir}`);
  const extra = files.filter(f => /^LICENSE-(UNICODE|ZLIB)/i.test(f) && f !== main);
  return [main, ...extra].map(f => fs.readFileSync(path.join(dir, f), 'utf8').trim()).join('\n\n');
}

function registryDir(name, version) {
  const base = path.join(process.env.CARGO_HOME || path.join(require('os').homedir(), '.cargo'), 'registry', 'src');
  for (const index of fs.readdirSync(base)) {
    const dir = path.join(base, index, `${name}-${version}`);
    if (fs.existsSync(dir)) return dir;
  }
  throw new Error(`${name}-${version} is not in the cargo registry; run cargo fetch first`);
}

/** The SQLite version in libsqlite3-sys's bundled amalgamation. */
function sqliteVersion(dir) {
  const head = fs.readFileSync(path.join(dir, 'sqlite3', 'sqlite3.h'), 'utf8');
  return head.match(/#define SQLITE_VERSION\s+"([^"]+)"/)[1];
}

function write(crates, wasm) {
  const entries = [];
  let sqlite = null;
  for (const [key, { name, version }] of [...crates].sort(([a], [b]) => a.localeCompare(b))) {
    if (wasm.has(key)) continue;
    const dir = registryDir(name, version);
    entries.push(`${key}\n${licenseText(dir)}\n`);
    if (name === 'libsqlite3-sys') sqlite = sqliteVersion(dir);
  }
  if (sqlite) {
    entries.push(`SQLite ${sqlite} (compiled in by libsqlite3-sys, feature "bundled")
SQLite is in the public domain: https://sqlite.org/copyright.html

The author disclaims copyright to this source code. In place of a legal notice, here is a blessing:

    May you do good and not evil.
    May you find forgiveness for yourself and forgive others.
    May you share freely, never taking more than you give.
`);
  }
  fs.writeFileSync(nativeList, entries.join('\n'));
  console.log(`wrote ${path.relative(root, nativeList)}: ${entries.length} entries`);
}

// The release job runs before npm ci. Use tracked files there, and also
// compare the actual upstream license whenever npm has installed it.
function checkBrowserNotices() {
  const pkg = require('../package.json'), lock = require('../package-lock.json');
  const id = 'pdfjs-dist', version = pkg.dependencies[id];
  const pinned = lock.packages['node_modules/' + id];
  const notice = fs.readFileSync(path.join(root, 'THIRD-PARTY', id + '.txt'), 'utf8').replace(/\r\n/g, '\n').trim();
  if (version !== pinned?.version || pinned.license !== 'Apache-2.0' ||
      !notice.startsWith('PDF.js (pdfjs-dist ' + version + ')\n') || !notice.includes('Mozilla Foundation') ||
      !notice.includes('Apache License') || !notice.endsWith('END OF TERMS AND CONDITIONS'))
    throw new Error('Check the PDF.js dependency, version and THIRD-PARTY/pdfjs-dist.txt notice');
  const upstream = path.join(root, 'node_modules', id, 'LICENSE');
  if (fs.existsSync(upstream) && !notice.endsWith(fs.readFileSync(upstream, 'utf8').replace(/\r\n/g, '\n').trim()))
    throw new Error('The PDF.js notice omits the installed license text');
  console.log('PDF.js ' + version + ' notice matches the browser dependency');
}

function check(crates, wasm, native) {
  checkBrowserNotices();
  const missing = [...crates.keys()].filter(k => !wasm.has(k) && !native.has(k));
  const stale = [...native].filter(k => !crates.has(k) || wasm.has(k));
  if (missing.length || stale.length) {
    if (missing.length) console.error(`crates without a notice: ${missing.join(', ')}`);
    if (stale.length) console.error(`notices for crates no longer linked: ${stale.join(', ')}`);
    console.error('run: node scripts/third-party.cjs --write');
    process.exit(1);
  }
  console.log(`third-party notices cover all ${crates.size} linked crates`);
}

const mode = process.argv[2];
const crates = linked();
const wasm = listed(wasmList);
if (mode === '--write') write(crates, wasm);
else if (mode === '--check') check(crates, wasm, listed(nativeList));
else {
  console.error('usage: node scripts/third-party.cjs --check|--write');
  process.exit(2);
}
