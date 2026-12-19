// Offline integrity check for the historical evidence. Run from any directory.
'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const root = __dirname;
const entries = require('./manifest.json');
const files = new Set();
const reports = [];
const evidence = new Set();
const linked = new Set();
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function visit(dir) {
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, item.name);
    if (item.isDirectory()) visit(absolute);
    if (!item.isFile()) continue;
    const file = path.relative(root, absolute).split(path.sep).join('/');
    files.add(file);
    if (file.endsWith('.md')) reports.push(file);
  }
}
visit(root);

for (const file of reports) {
  const body = fs.readFileSync(path.join(root, file), 'utf8');
  for (const [, href] of body.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^(?:https?:|#)/.test(href)) continue;
    const dest = path.posix.join(path.posix.dirname(file), href.split('#')[0]);
    assert(files.has(dest), file + ' links to a missing file: ' + href);
    linked.add(dest);
  }
}
for (const entry of entries) {
  const { source, archive, sourceSha256, bytes } = entry;
  assert.match(sourceSha256, /^[a-f0-9]{64}$/);
  if (archive === null) {
    assert.equal(bytes, 0, source);
    assert.equal(sourceSha256, sha256(''), source);
    continue;
  }
  assert(bytes > 0 && files.has(archive), 'Missing evidence: ' + archive);
  assert(!evidence.has(archive), 'Duplicate archive entry: ' + archive);
  assert(linked.has(archive), 'Evidence has no report link: ' + archive);
  const data = fs.readFileSync(path.join(root, archive));
  assert.equal(sha256(data), entry.sha256, archive);
  if (archive.endsWith('.png')) assert.equal(entry.sha256, sourceSha256, source);
  evidence.add(archive);
}
for (const file of files) {
  if (/\/(logs|reference|screenshots)\//.test(file)) {
    assert(evidence.has(file), 'Unlisted evidence: ' + file);
  }
}
console.log('已核對 ' + evidence.size + ' 份副本、' + (entries.length - evidence.size) +
  ' 個空檔紀錄與 ' + reports.length + ' 份報告中的相對連結。');
