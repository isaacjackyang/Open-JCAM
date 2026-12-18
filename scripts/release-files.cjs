#!/usr/bin/env node
// File checks shared by staging, the unpacked release, and CI browser jobs.
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const workbench = path.resolve(__dirname, '../dist/Open-JCAM-Setup.html');
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function checkWorkbench(file, expected) {
  if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error('Missing or invalid OPEN_JCAM_WORKBENCH_SHA256');
  const actual = sha256(file);
  if (actual !== expected) throw new Error(`${file} differs from the rebuilt HTML: expected ${expected}, got ${actual}`);
  return actual;
}

function listFiles(base, rel = '') {
  return fs.readdirSync(path.join(base, rel), { withFileTypes: true }).flatMap(entry => {
    const name = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return listFiles(base, name);
    if (!entry.isFile()) throw new Error(`Unexpected non-regular file in release: ${name}`);
    return [name];
  }).sort();
}

function verifyManifest(dir, files) {
  const remaining = new Set(listFiles(dir));
  remaining.delete('manifest.json');
  for (const entry of files) {
    // Only open regular files enumerated inside this archive, once each.
    if (!remaining.delete(entry.path)) throw new Error(`Missing or duplicate manifest path: ${entry.path}`);
    const file = path.join(dir, entry.path);
    if (fs.statSync(file).size !== entry.bytes || sha256(file) !== entry.sha256) {
      throw new Error(`${entry.path} does not match manifest.json`);
    }
  }
  if (remaining.size) throw new Error(`Files absent from manifest.json: ${[...remaining].join(', ')}`);
}

function localLinks(dir, doc, declared) {
  const text = fs.readFileSync(path.join(dir, doc), 'utf8');
  const links = new Set();
  for (const [, url] of text.matchAll(/\]\(([^)]+)\)/g)) {
    if (/^(?:https?:\/\/|#)/i.test(url)) continue;
    const relative = path.posix.normalize(decodeURIComponent(url.split(/[?#]/)[0]));
    if (!declared.has(relative) || !fs.statSync(path.join(dir, relative)).isFile()) {
      throw new Error(`${doc} points to a missing file: ${url}`);
    }
    links.add(relative);
  }
  return links;
}

if (require.main === module) {
  if (process.argv[2] === '--output') console.log(`sha256=${sha256(workbench)}`);
  else console.log(`Workbench SHA-256: ${checkWorkbench(workbench, process.env.OPEN_JCAM_WORKBENCH_SHA256)}`);
}

module.exports = { workbench, sha256, checkWorkbench, listFiles, verifyManifest, localLinks };
