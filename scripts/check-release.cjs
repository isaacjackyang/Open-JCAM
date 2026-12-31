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
const { isDeepStrictEqual } = require('node:util');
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
const monitorFiles = ['docs/factory-connections.zh-TW.md', 'docs/demos/factory/monitor.png',
  'docs/demos/factory/cnc-current.xml', 'docs/demos/factory/mes-orders.json'];
const fleetFiles = ['docs/factory-fleet.zh-TW.md', 'docs/demos/factory/fleet.png', 'examples/factory-fleet.json'];
const scheduleFiles = ['docs/factory-schedule.zh-TW.md', 'docs/demos/factory/schedule.png'];
const resourceFiles = ['docs/factory-resources.zh-TW.md', 'docs/demos/factory/resources.png'];
const engineeringGuides = ['engineering','drawing','machining','twin','alternatives','business']
  .map(name => 'docs/factory-' + name + '.zh-TW.md');
const engineeringFiles = [...engineeringGuides, 'examples/factory-erp.json', 'THIRD-PARTY/pdfjs-dist.txt'];
const preflightGuides = ['prove','prove-floor','prove-collision','prove-fixture','prove-native','prove-paths']
  .map(name => 'docs/factory-' + name + '.zh-TW.md');
const preflightFiles = [...preflightGuides, 'examples/factory-station.json'];
const preflightScreens = ['prove','prove-floor','prove-fixture','prove-verify'].map(name => 'docs/demos/factory/' + name + '.png');
const watchGuides = ['watch','rapid','recognition','improve'].map(name => 'docs/factory-' + name + '.zh-TW.md');
const watchFiles = [...watchGuides, 'examples/factory-watch.json'];
const watchScreens = ['watch','recognition','improve'].map(name => 'docs/demos/factory/' + name + '.png');
const autoGuides = ['auto','complex','quality','reuse'].map(name => 'docs/factory-' + name + '.zh-TW.md');
const autoFiles = [...autoGuides, 'docs/demos/factory/auto.png', 'docs/demos/factory/pocket.step'];
if (process.platform === 'win32') fleetFiles.push('START_FLEET.cmd', 'STOP_FLEET.cmd', 'scripts/factory-fleet-login.ps1');
for (const required of ['LICENSE', 'PROGRESS.md', 'THIRD-PARTY/Open-CASCADE.txt', 'THIRD-PARTY/Rust-crates.txt', 'THIRD-PARTY/Rust-crates-native.txt',
  'Open-JCAM-Workbench.html', 'README.md', 'README.en.md', 'docs/demos/arc-plate.part.json', 'scripts/install-hermes-mcp.sh',
  'docs/factory-workbench.zh-TW.md', 'docs/factory-planning.zh-TW.md', 'docs/demos/factory/collision.png', 'docs/demos/factory/strategy.png',
  'docs/factory-materials.zh-TW.md', 'data/factory-densities.json', 'data/materials.json',
  'docs/demos/factory/quote.png', 'docs/demos/factory/quote-draft.html', 'docs/demos/factory/guide-sheets.html',
  'docs/demos/factory/guide.png', 'docs/demos/factory/flip.png',
  'docs/demos/factory/tooling.png', 'docs/demos/factory/measure.png',
  'docs/factory-observations.zh-TW.md', 'docs/demos/factory/feedback.png', ...monitorFiles, ...fleetFiles, ...scheduleFiles, ...resourceFiles,
  'docs/demos/factory/two-side.step', 'docs/demos/factory/two-side.cad.json', ...engineeringFiles, ...preflightFiles, ...preflightScreens,
  ...watchFiles, ...watchScreens, ...autoFiles,
  'THIRD-PARTY/three.txt', 'THIRD-PARTY/ajv.txt', ...platformFiles]) {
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
  ok(links.has('docs/factory-observations.zh-TW.md') && links.has('docs/demos/factory/feedback.png'),
    `${doc}: links to the batch import guide and estimate comparison`);
  ok(monitorFiles.every(file => links.has(file)), `${doc}: links to the read-only CNC and MES guide and examples`);
  ok(fleetFiles.every(file => links.has(file)), `${doc}: links to the background collector and dashboard examples`);
  ok(scheduleFiles.every(file => links.has(file)), `${doc}: links to the production schedule guide and preview`);
  ok(resourceFiles.every(file => links.has(file)), `${doc}: links to the shop resources guide and preview`);
  ok(engineeringFiles.every(file => links.has(file)), `${doc}: links to the engineering guides, ERP sample and PDF.js notice`);
  ok(preflightFiles.every(file => links.has(file)), `${doc}: links to the machine preflight guides and station snapshot`);
  ok(watchFiles.every(file => links.has(file)), `${doc}: links to P8 review guides and the version 2 station example`);
  ok(autoFiles.every(file => links.has(file)), `${doc}: links to P9 whole-part CAM, review guides and preview`);
}
const pdfNotice = fs.readFileSync(path.join(dir, 'THIRD-PARTY/pdfjs-dist.txt'), 'utf8').trim();
ok(/^PDF\.js \(pdfjs-dist \d+\.\d+\.\d+\)/.test(pdfNotice) && pdfNotice.includes('Mozilla Foundation') &&
  pdfNotice.endsWith('END OF TERMS AND CONDITIONS') &&
  fs.readFileSync(path.join(dir, 'Open-JCAM-Workbench.html')).includes(pdfNotice),
  'the standalone workbench embeds the complete packaged PDF.js attribution and Apache license');
const erpExample = JSON.parse(fs.readFileSync(path.join(dir, 'examples/factory-erp.json'), 'utf8'));
ok(erpExample && typeof erpExample === 'object' && Object.keys(erpExample).length>0, 'ERP sample contains structured records');
const stationExample = JSON.parse(fs.readFileSync(path.join(dir, 'examples/factory-station.json'), 'utf8'));
const station = stationExample.actual;
ok(stationExample.version === 1 && typeof stationExample.lot === 'string' && stationExample.lot.trim() &&
  Number.isSafeInteger(stationExample.qty) && stationExample.qty > 0 &&
  typeof station?.machine === 'string' && station.machine.trim() && Number.isSafeInteger(station.captured_at) &&
  Array.isArray(station.tools) && station.tools.length && Array.isArray(station.programs) && station.programs.length,
  'station example includes lot, quantity, machine ID, capture time, tools and per-setup programs');
const watch = JSON.parse(fs.readFileSync(path.join(dir, 'examples/factory-watch.json'), 'utf8'));
ok(watch.version === 2 && typeof watch.lot === 'string' && watch.lot.trim() &&
  Number.isSafeInteger(watch.qty) && watch.qty > 0 &&
  [watch.actual, watch.observation].every(value => value && typeof value === 'object' &&
    !Array.isArray(value) && Object.keys(value).length > 0),
  'version 2 station example includes a batch, a snapshot and an independent observation');
ok(localLinks(dir, 'PROGRESS.md', declared).has('LICENSE'), 'PROGRESS.md links to the software license');
const docsFiles = new Set([...declared].map(name => path.posix.relative('docs', name)));
for (const guide of [...engineeringGuides, ...preflightGuides, ...watchGuides, ...autoGuides]) {
  localLinks(path.join(dir, 'docs'), path.posix.basename(guide), docsFiles);
}
localLinks(path.join(dir, 'docs'), 'factory-observations.zh-TW.md', docsFiles);
const connectionLinks = localLinks(path.join(dir, 'docs'), 'factory-connections.zh-TW.md', docsFiles);
const fleetLinks = localLinks(path.join(dir, 'docs'), 'factory-fleet.zh-TW.md', docsFiles);
ok(fleetLinks.has('../examples/factory-fleet.json') && fleetLinks.has('demos/factory/fleet.png'),
  'the fleet guide links to the starter settings and dashboard preview');
const scheduleLinks = localLinks(path.join(dir, 'docs'), 'factory-schedule.zh-TW.md', docsFiles);
ok(scheduleLinks.has('demos/factory/schedule.png'), 'the production schedule guide links to the schedule preview');
const resourceLinks = localLinks(path.join(dir, 'docs'), 'factory-resources.zh-TW.md', docsFiles);
ok(resourceLinks.has('demos/factory/resources.png'), 'the shop resources guide links to the resource demo preview');
const starter = JSON.parse(fs.readFileSync(path.join(dir, 'examples', 'factory-fleet.json'), 'utf8'));
const feeds = [starter.mes, ...starter.machines.flatMap(m => [m.current, m.sample].filter(Boolean))];
ok(!declared.has('factory-fleet.json') && starter.notify === false && starter.machines.length >= 2 &&
  feeds.every(value => /^https:\/\/[a-z0-9.-]+\.invalid\/[a-z0-9/-]+$/.test(value)),
  'fleet settings are inactive by default and use only reserved example hosts');
ok(connectionLinks.has('demos/factory/cnc-current.xml') && connectionLinks.has('demos/factory/mes-orders.json'),
  'the connection guide links to both sides of the dispatch example');
const materialsLinks = localLinks(path.join(dir, 'docs'), 'factory-materials.zh-TW.md', docsFiles);
ok(materialsLinks.has('../data/factory-densities.json') && materialsLinks.has('../data/materials.json'),
  'the materials guide links to both the density and material tables');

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
for (const key of Object.keys(env)) {
  if (['OPEN_JCAM_FLEET_CONFIG', 'OPEN_JCAM_MES_TOKEN', 'OPEN_JCAM_CNC_URL', 'OPEN_JCAM_MES_URL'].includes(key.toUpperCase())) delete env[key];
}
const engine = path.join(dir, process.platform === 'win32' ? 'open-jcam.exe' : 'open-jcam');
const example = name => path.join(dir, 'examples', name);

function run(args) {
  const out = spawnSync(engine, args, { cwd: work, env, encoding: 'utf8', maxBuffer: 1 << 30 });
  if (out.status !== 0) throw new Error(`open-jcam ${args.join(' ')} exited ${out.status}: ${out.stderr}`);
  return JSON.parse(out.stdout);
}

// Inspect the fresh fleet database without starting any collector or network requests.
const fleetStatus = run(['fleet', 'status']);
ok(fleetStatus.running === false && fleetStatus.configured === false &&
  Array.isArray(fleetStatus.machines) && !fleetStatus.machines.length &&
  Array.isArray(fleetStatus.alerts) && !fleetStatus.alerts.length,
  'fleet status: fresh data directory has no live settings, background worker, machines or alerts');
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
const fixtureInput = path.join(work, 'fixture-preview.json');
fs.writeFileSync(fixtureInput, JSON.stringify({side:'A', guard:{
  clamps:[{id:'C1', side:'A', min_mm:[0,0,0], max_mm:[1,1,1]}]
}}));
const preview = run(['factory-fixture', fixtureInput]);
ok(preview.bodies.length===1 && preview.bodies[0].id==='C1','factory-fixture: active setup clamp');
const comparisonInput=path.join(work,'factory-estimate.json');
const strategy=(motion_s,setups,minimum_mm)=>({motion_s,setups,minimum_mm,warning_mm:1,
  verified:true,issues:[],timing:{changes:1,change_s:5,auxiliary_s:1,missing:{}}});
fs.writeFileSync(comparisonInput,JSON.stringify({complete_intent:true,active:1,
  order:{qty:5,good_qty:5,setup_min:5,rate:1200,measure_s:5,load_s:6,flip_s:40,price:100,material:10,wear:2,extra:0},
  strategies:[strategy(40,2,2),strategy(50,1,2),strategy(10,1,1)]}));
const estimate=run(['factory-order',comparisonInput]);
ok(estimate.strategies.basis==='margin' && estimate.strategies.best===1 &&
  !estimate.strategies.rows[2].eligible && !estimate.release.allowed,
  'factory-order: excludes near contact, prices flips and retains the production lock');
// P3-4: ten blanks, nine saleable parts. Apply the target margin to the
// cost per good part, then round up to a whole currency unit.
const quoteInput = path.join(work, 'factory-quote.json');
const quoteCase = {
  material_id:'6061-T6', complete_intent:true, active:0,
  order:{qty:10, good_qty:9, setup_min:1, flip_s:20, rate:3600, load_s:4, measure_s:1, extra:50, price:200,
    quote:{kg_rate:100, tool_price:600, life_min:100, fixture_cost:300, fixture_batches:3,
      fixture_per_setup:20, target_pct:30, step:1}},
  strategies:[{...strategy(40,2,2), timing:{changes:1, change_s:5, auxiliary_s:0, missing:{}},
    blank_mm3:100000, tools:[{id:'D', cutter:'drill', diameter:4, minutes:0.5}]}]
};
fs.writeFileSync(quoteInput, JSON.stringify(quoteCase));
const priced = run(['factory-order', quoteInput]);
const quote = priced.cost.quote;
ok(quote.eligible && quote.material_batch === 270 && quote.machine_batch === 760 && quote.wear_batch === 30 &&
  quote.fixture_batch === 140 && quote.extra_batch === 50 && priced.cost.total === 1250 &&
  quote.offer.qty === 9 && quote.offer.unit === 199 && quote.offer.total === 1791 &&
  quote.offer.gross === 541 && !priced.release.allowed,
  'factory-order: computes material, machining, tooling and fixture costs and quotes a 30% gross margin');
// P3-6: 80% yield takes 13 blanks for ten good parts. Adjust only the
// variable 70 seconds per blank and tool wear. Setup stays at one minute.
quoteCase.order.good_qty = 10;
quoteCase.calibrations = [{approved:true, reviewer:'QA', samples:['B1','B2','B3'], time:1.25, wear:1.5, yield:0.8}];
fs.writeFileSync(quoteInput, JSON.stringify(quoteCase));
const corrected = run(['factory-order', quoteInput]);
const adjusted = corrected.cost;
ok(adjusted.calibration?.raw.total === 1250 && adjusted.calibration.qty === 13 &&
  adjusted.quote.machine_batch === 1197.5 && adjusted.quote.wear_batch === 58.5 &&
  adjusted.total === 1797 && adjusted.quote.offer.qty === 10 && adjusted.quote.offer.unit === 257 &&
  corrected.release.allowed === false, 'factory-order: reviewed batches adjust time, wear and yield while preserving the baseline');
quoteCase.strategies[0].minimum_mm = 1;
fs.writeFileSync(quoteInput, JSON.stringify(quoteCase));
const blockedQuote = run(['factory-order', quoteInput]);
ok(blockedQuote.cost.quote.eligible === false && blockedQuote.cost.quote.offer == null &&
  blockedQuote.cost.calibration == null && !blockedQuote.release.allowed,
  'factory-order: suppresses the quoted price at the clearance warning threshold');
// P3-5: use the plate's A/B frames with synthetic readback records. These
// exercise the guide's consistency checks, never physical machine dispatch.
const floorInput = path.join(work, 'factory-floor.json');
const hashText = text => require('node:crypto').createHash('sha256').update(text).digest('hex');
const setups = plate.setups.map(({id,model_origin_mm,model_axes},i) => ({
  id, model_origin_mm, model_axes, origin_mm:[0,0,0], wcs:54+i, nc:'virtual '+id
}));
const programs = setups.map(({id,origin_mm,wcs,nc},i) => ({
  id, origin_mm, wcs, nc, nc_sha256:hashText(nc), verified:true, machine_near:false, scope:{not_checked:[]},
  revision:hashText('rev'+(i+1)), depends_on:hashText('rev'+i),
  stock:{before_sha256:hashText('stock'+i), after_sha256:hashText('stock'+(i+1))},
  ops:[{id:'drill-'+id,tool:'T1',slot:1,diameter:8,method:'drill'}],
  guard:{side:id,status:'clear',segments:12,warning_mm:1,closest:{clearance_mm:2},shank_assumed:false,bodies:preview.bodies}
}));
const floorCase = {
  complete_intent:true, programs,
  snapshot:{drawing:'P3-5',revision:'B2',material:'6061-T6',setups,guard:{warning_mm:1},
    tools:[{id:'T1',slot:1,diameter_mm:8,stickout_mm:17,holder_length_mm:40,holder_diameter_mm:30}]},
  measurements:setups.map(({id})=>({id:'width-'+id,side:id,min:9.95,max:10.05,nominal:10,actual:10})),
  floor:{index:1,entries:Object.fromEntries(programs.map(({id,wcs,nc_sha256},i) => [id,{
    side:id, rev:'B2', code:nc_sha256.slice(0,12), fixture:true, zero:true, wcs, tools:true, tool_ids:['T1'], flip:i>0
  }]))}
};
function checkFloor() {
  fs.writeFileSync(floorInput, JSON.stringify(floorCase));
  const result = run(['factory-order', floorInput]);
  if (result.release.allowed !== false || result.floor.virtual_only !== true) throw new Error('factory-order: production lock missing');
  return result.floor;
}
const guided = checkFloor();
ok(guided.can_advance && guided.rows.length === 2 && guided.rows.every(row => row.complete),
  'factory-order: matches two virtual setups, tools, programs and readings with production locked');
floorCase.floor.entries.A.side = 'B';
const wrongFace = checkFloor();
ok(!wrongFace.can_advance && !wrongFace.rows[1].complete && wrongFace.rows[0].issues.includes('orientation'),
  'factory-order: a wrong initial face prevents completion of the next setup');
floorCase.floor.entries.A.side = 'A';
floorCase.floor.index = 0;
programs[1].guard.closest.clearance_mm = 1;
const unsafeChain = checkFloor();
ok(!unsafeChain.can_advance && unsafeChain.training_only && unsafeChain.rows[1].safety.includes('near'),
  'factory-order: a later clearance warning holds the entire guided sequence');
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
ok(['plan_toolpath', 'postprocess', 'import_step', 'exact_stock', 'start_job','factory_scan','factory_fixture','factory_program','factory_order'].every(t => tools.includes(t)), `mcp: ${tools.length} tools listed`);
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
    const scheduleUrl = `${origin}/factory-schedule`;
    const denied = await request(scheduleUrl, { method: 'GET' });
    ok([403, 404].includes(denied.status), 'serve: a missing session key cannot read the schedule');
    const readSchedule = () => request(scheduleUrl, { method: 'GET', headers: { 'X-AxisCAM-Key': token } });
    const schedule = await readSchedule();
    const queue = JSON.parse(schedule.body.toString('utf8'));
    ok(schedule.status === 200 && queue.revision === 0 && queue.jobs.length === 0 && queue.machines.length === 0,
      'serve: a fresh schedule is available offline in the native workbench');
    // Only the isolated release-check database is touched. Simulate two editors saving the same revision.
    const edit = { ...queue, machines: [{ id: 'DEMO-01', rate: 1200 }] };
    const saveSchedule = value => {
      const body = Buffer.from(JSON.stringify(value));
      return request(scheduleUrl, {
        method: 'POST',
        headers: { Origin: origin, 'X-AxisCAM-Key': token, 'Content-Type': 'application/json', 'Content-Length': body.length },
      }, body);
    };
    const saved = await saveSchedule(edit);
    ok(saved.status === 200 && JSON.parse(saved.body.toString('utf8')).revision === 1 &&
      (await saveSchedule(edit)).status === 409, 'serve: the schedule advances its revision and rejects stale writes');
    const resourcePlan = {
      ...edit, revision: 1,
      resources: [
        { kind: 'material', id: '6061', capacity: 0, receipts: [{ at: Date.UTC(2030, 0, 2), qty: 8 }] },
        { kind: 'tool', id: 'T1', capacity: 1, receipts: [] },
      ],
      defaults: [{ kind: 'operator', id: '白班', qty: 1, minutes: 0 }],
      jobs: [{
        id: 'LOT-1', label: '法蘭', eligible: ['DEMO-01'], assigned: 'DEMO-01', minutes: 60, qty: 8, setup: 5,
        cost: null, revenue: 3000, due: null, ready: 0, penalty: 0, source: 'quote', job: 'a'.repeat(64), rush: false,
        hints: [{ kind: 'tool', id: 'T1', qty: 1, minutes: 0 }],
        needs: [{ kind: 'material', id: '6061', qty: 0, minutes: 0 }, { kind: 'inspect', id: 'QC', qty: 1, minutes: 10 }],
      }],
    };
    const expected = { ...resourcePlan, revision: 2 };
    const write = await saveSchedule(resourcePlan);
    const matchesPlan = res => res.status === 200 && isDeepStrictEqual(JSON.parse(res.body.toString('utf8')), expected);
    ok(matchesPlan(write) && matchesPlan(await readSchedule()),
      'serve: native scheduling preserves stock, receipts, defaults, quote hints and job requirements');
    const [job] = expected.jobs;
    const [material] = expected.resources;
    for (const [name, patch] of [
      ['duplicate resource', { resources: [material, material] }],
      ['invalid receipt', { resources: [{ ...material, receipts: [{ at: 0, qty: 1 }] }] }],
      ['zero inspection duration', { jobs: [{ ...job, needs: [{ ...job.needs[1], minutes: 0 }] }] }],
      ['unexpected quote hint field', { jobs: [{ ...job, hints: [{ ...job.hints[0], nc: 'blocked' }] }] }],
    ]) {
      const rejected = await saveSchedule({ ...expected, ...patch });
      ok(rejected.status === 422, `serve: schedule rejects ${name}`);
    }
    ok(matchesPlan(await readSchedule()), 'serve: invalid resource edits preserve the saved schedule and revision');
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
