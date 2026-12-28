#!/usr/bin/env node
// Checks a release archive the way a user receives it (SDD §12 G3):
//   node scripts/check-release.cjs <open-jcam-VERSION-TARGET.tar.gz or .zip> [SHA256SUMS]
// Unpacks it into an empty folder, checks the archive against SHA256SUMS when given and every
// file against manifest.json, then runs the M1 machining chain with nothing but the unpacked
// files: open the stock, cut the straight slot, plan the 3-axis path, remove material and read
// the report (A02), through the CLI, the MCP server (A07) and the workbench host, plus an offline
// STEP import. Python is shadowed on PATH and must never be called. CI runs it without a network.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { sha256, checkWorkbench, verifyManifest, localLinks } = require('./release-files.cjs');
const { spawn, spawnSync, execFileSync } = require('child_process');

const archive = path.resolve(process.argv[2] || '');
if (!process.argv[2] || !fs.existsSync(archive)) {
  console.error('usage: node scripts/check-release.cjs <archive> [SHA256SUMS]');
  process.exit(2);
}
const checks = [];
function ok(cond, what) {
  if (!cond) throw new Error(`release check failed: ${what}`);
  checks.push(what);
  console.log(`ok - ${what}`);
}

const sums = process.argv[3];
if (sums) {
  const matches = fs.readFileSync(sums, 'utf8').split(/\r?\n/)
    .map(line => line.match(/^([a-f0-9]{64})\s+\*?(.+)$/)).filter(m => m?.[2] === path.basename(archive));
  ok(matches.length === 1 && matches[0][1] === sha256(archive), `${path.basename(archive)} matches SHA256SUMS`);
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'open-jcam-release-'));
process.on('exit', () => {
  try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* Windows may still hold a file briefly */ }
});
// Windows' own bsdtar reads zip; a GNU tar earlier on PATH (Git Bash) cannot.
const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
execFileSync(tar, ['-x', '-f', archive, '-C', work], { stdio: 'inherit' });
const roots = fs.readdirSync(work, { withFileTypes: true });
if (roots.length !== 1 || !roots[0].isDirectory()) throw new Error('Expected one top-level release directory');
const dir = path.join(work, roots[0].name);
const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
verifyManifest(dir, manifest.files);
ok(manifest.files.length > 0, `all ${manifest.files.length} files match manifest.json`);
const platformFiles = process.platform === 'win32' ? ['open-jcam.exe', 'START_UI.cmd', 'INSTALL_HERMES_MCP.cmd'] : ['open-jcam', 'start-ui.sh'];
const declared = new Set(['manifest.json', ...manifest.files.map(f => f.path)]);
for (const required of ['LICENSE', 'PROGRESS.md', 'THIRD-PARTY/Open-CASCADE.txt', 'THIRD-PARTY/Rust-crates.txt', 'THIRD-PARTY/Rust-crates-native.txt',
  'Open-JCAM-Workbench.html', 'README.md', 'README.en.md', 'docs/demos/arc-plate.part.json', 'scripts/install-hermes-mcp.sh',
  'docs/factory-workbench.zh-TW.md', 'docs/demos/factory/two-side.step', 'docs/demos/factory/two-side.cad.json', ...platformFiles]) {
  ok(declared.has(required) && fs.statSync(path.join(dir, required)).isFile(), `ships ${required}`);
}
if (process.env.OPEN_JCAM_WORKBENCH_SHA256 !== undefined) {
  ok(checkWorkbench(path.join(dir, 'Open-JCAM-Workbench.html'), process.env.OPEN_JCAM_WORKBENCH_SHA256),
    'the unpacked workbench matches the HTML built from source');
}
for (const doc of ['README.md', 'README.en.md']) {
  const links = localLinks(dir, doc, declared);
  ok(links.has('Open-JCAM-Workbench.html') && links.has('docs/demos/arc-plate.part.json'),
    `${doc}: all ${links.size} local links resolve in the unpacked archive`);
  ok(links.has('LICENSE') && links.has('PROGRESS.md'), `${doc}: links to the software license and employee agreement`);
}
ok(localLinks(dir, 'PROGRESS.md', declared).has('LICENSE'), 'PROGRESS.md links to the software license');

// A shadow Python that records any call: the release must not need one.
const shadow = path.join(work, 'no-python');
const marker = path.join(work, 'python-was-called');
fs.mkdirSync(shadow);
if (process.platform !== 'win32') {
  for (const name of ['python', 'python3', 'py']) {
    fs.writeFileSync(path.join(shadow, name), `#!/bin/sh\necho "$0 $*" >> '${marker}'\nexit 97\n`, { mode: 0o755 });
  }
}
const data = path.join(work, 'data');
const env = {
  ...process.env,
  PATH: shadow + path.delimiter + process.env.PATH,
  OPEN_JCAM_DATA_DIR: data,
};
const engine = path.join(dir, process.platform === 'win32' ? 'open-jcam.exe' : 'open-jcam');
const example = name => path.join(dir, 'examples', name);

function run(args) {
  const out = spawnSync(engine, args, { cwd: work, env, encoding: 'utf8', maxBuffer: 1 << 30 });
  if (out.status !== 0) throw new Error(`open-jcam ${args.join(' ')} exited ${out.status}: ${out.stderr}`);
  return JSON.parse(out.stdout);
}

// CLI: the M1 chain on the straight slot (A02).
ok(run(['occt-version']).occt === manifest.occt, `Open CASCADE ${manifest.occt} is linked in`);
const arc = run(['inspect-part', path.join(dir, 'docs/demos/arc-plate.part.json')]);
ok(arc.plan.trace.length > 0 && arc.simulation.issues.length === 0, 'the offline arc milling demo plans without contacts');
const slot = example('slot.project.json');
const plan = run(['plan', slot]);
const cuts = plan.moves.filter(m => m.kind === 'cut').map(m => m.xyz);
ok(cuts.some(p => p[0] === 10 && p[1] === 15 && p[2] === -2) && cuts.some(p => p[0] === 50 && p[1] === 15 && p[2] === -2),
  'plan: the slot is cut from X10 to X50 at Y15, Z-2');
const sim = run(['simulate', slot]);
const analytic = (2 * 3 * 40 + Math.PI * 9) * 2;
ok(Math.abs(sim.removed_mm3 - analytic) / analytic <= 0.02,
  `simulate: removed ${sim.removed_mm3.toFixed(2)} mm³, analytic ${analytic.toFixed(2)} mm³ (A02, within 2%)`);
const post = run(['post', slot]);
ok(/G1 X50\.000 Y15\.000 Z-2\.000/.test(post.nc) && /M30/.test(post.nc), 'post: GRBL program reaches the slot end and M30');
const ncFile = path.join(work, 'slot.nc');
fs.writeFileSync(ncFile, post.nc);
const readback = run(['verify', slot, '--nc', ncFile]);
ok(readback.verification === 'linear_nc_readback' && readback.moves_checked === plan.moves.length,
  `verify: all ${readback.moves_checked} moves of the posted program read back`);
const step = run(['import-step', example('drill-plate.step')]);
const plate = run(['factory-scan',path.join(dir,'docs/demos/factory/two-side.cad.json')]);
ok(plate.shared===6 && plate.setups[1].holes.length===2,'factory-scan: six through holes and two rear blind holes');
ok(step.kind === 'step_topology' && step.faces?.length > 0, `import-step: ${step.faces.length} faces read offline`);
const migrated = run(['migrate', example('sloped-plate.part.json')]);
ok(migrated.migrated === false && migrated.to_version === 1, 'migrate: shipped examples are the current format');

// MCP: handshake, tool list and the same chain through tools/call (A07).
function mcp(requests) {
  const out = spawnSync(engine, ['mcp'], {
    cwd: work, env, encoding: 'utf8', maxBuffer: 1 << 30,
    input: requests.map(r => JSON.stringify({ jsonrpc: '2.0', ...r }) + '\n').join(''),
  });
  return out.stdout.split('\n').filter(Boolean).map(l => JSON.parse(l));
}
const project = JSON.parse(fs.readFileSync(slot, 'utf8'));
const replies = mcp([
  { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'release-check', version: '1' } } },
  { method: 'notifications/initialized' },
  { id: 2, method: 'tools/list' },
  { id: 3, method: 'tools/call', params: { name: 'plan_toolpath', arguments: { project } } },
  { id: 4, method: 'tools/call', params: { name: 'postprocess', arguments: { project } } },
]);
const byId = id => replies.find(r => r.id === id);
ok(byId(1)?.result?.serverInfo?.name === 'Open-JCAM', 'mcp: initialize');
const tools = byId(2)?.result?.tools?.map(t => t.name) || [];
ok(['plan_toolpath', 'postprocess', 'import_step', 'exact_stock', 'start_job','factory_scan','factory_program','factory_order'].every(t => tools.includes(t)), `mcp: ${tools.length} tools listed`);
const toolText = id => JSON.parse(byId(id).result.content[0].text);
ok(!byId(3).result.isError && toolText(3).moves.length === plan.moves.length, 'mcp: plan_toolpath matches the CLI');
ok(!byId(4).result.isError && toolText(4).nc === post.nc, 'mcp: postprocess matches the CLI');

// Workbench host: the page and a STEP upload through `open-jcam serve`.
function request(url, options, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, options, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

(async () => {
  const host = spawn(engine, ['serve', '--no-browser'], { cwd: work, env, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const url = await new Promise((resolve, reject) => {
      let text = '';
      host.stdout.on('data', c => { text += c; const m = text.match(/http:\/\/127\.0\.0\.1:\d+\//); if (m) resolve(m[0]); });
      host.on('exit', code => reject(new Error(`serve exited ${code}`)));
      setTimeout(() => reject(new Error('serve printed no address')), 30000);
    });
    const page = await request(url, { method: 'GET' });
    const html = page.body.toString('utf8');
    const token = (html.match(/<meta name="axiscam-step" content="([^"]+)">/) || [])[1];
    ok(page.status === 200 && token, 'serve: the workbench page is served with its session key');
    const origin = url.replace(/\/$/, '');
    const bytes = fs.readFileSync(example('drill-plate.step'));
    const upload = await request(`${origin}/step`, {
      method: 'POST',
      headers: { Origin: origin, 'X-AxisCAM-Key': token, 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length },
    }, bytes);
    const topology = JSON.parse(upload.body.toString('utf8'));
    ok(upload.status === 200 && topology.faces?.length === step.faces.length, 'serve: STEP upload returns the same topology');
  } finally {
    const exited = new Promise(resolve => host.exitCode !== null ? resolve() : host.once('exit', resolve));
    host.kill();
    await exited;
  }
  ok(!fs.existsSync(marker), 'no Python was called');
  console.log(JSON.stringify({ archive: path.basename(archive), target: manifest.target, version: manifest.version, checks: checks.length }));
})().catch(e => { console.error(e.message); process.exit(1); });
