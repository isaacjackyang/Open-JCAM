// A large STL in the desktop workbench: native import, then native planning and posting of a part
// on the cached mesh from the served page; the offline page explains its limit. A STEP read at a
// fine chord lands in the same cache with its B-rep faces and edges.
'use strict';
const h = require('./harness.cjs');
const { expect } = h;

function testPart(cad, origin = [-25, -25, 36], center = [25, 25], face) {
  const tool = { flute_mm: 8, stickout_mm: 18, holder_diameter_mm: 16, holder_length_mm: 25 };
  const job = { version: 1, post: 'linuxcnc', feed_mm_min: 1200, entry_feed_mm_min: 300, spindle_rpm: 12000 };
  return {
    kind: 'part', version: 1, name: 'TEST',
    setups: [{ id: 'top', wcs: 54, origin_mm: [0, 0, 0], model_origin_mm: origin,
      model_axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], escape: 'Z' }],
    tools: [{ id: 'T3', slot: 3, role: 'ball', diameter_mm: 4, ...tool }],
    operations: [{
      id: 'finish', tool: 'T3', setup: 'top', faces: [face || cad.faces.find((f) => f.bounds_mm[1][2] === 36).id],
      source_sha256: cad.sha256, source_deflection_mm: cad.deflection_mm,
      job: { ...job, method: 'mesh_radial', parameters: {
        surface_mesh: [[[0, 0, -1], [1, 0, -1], [0, 1, -1]]], dia: 4, allow: 0, safe: 4, surface_step: 2, pattern_center: center } },
    }],
    machine: { model: 'xyz', park: [0, 0, 40, 0, 0], pivot_mm: [0, 0, 0],
      limits: [[-200, 200], [-200, 200], [-200, 200], [-720, 720], [-720, 720]], linear_rate: 2400, rotary_rate: 600,
      bodies: [], collision_pairs: [], macros: [], layout: 'c_frame_table_xy' },
    cad,
  };
}

h.run(async ({ cleanup }) => {
  const data = h.tempDir();
  cleanup(() => h.fs.rmSync(data, { recursive: true, force: true }));
  const server = await h.serve(data);
  cleanup(() => server.close());
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, { viewport: { width: 1400, height: 1000 } });
  page.setDefaultTimeout(120000);
  const wait = { timeout: 120000 };
  await page.goto(server.url);
  // Even a small inline mesh needs the desktop engine for adaptive roughing.
  const adaptive = h.example('mesh_adaptive');
  const grid = await page.evaluate(async job => (await nativeCall('simulate', job)).stock_grid, adaptive);
  h.assert(Array.isArray(grid) && grid.length > 0, 'native adaptive stock grid');
  const cached = (model) => h.fs.existsSync(h.path.join(data, 'meshes', `${model.mesh.cache}.ojm`));
  // TEST.stl holds 250366 facets: the local workbench hands it to the native mesh engine.
  const stl = h.path.join(h.ROOT, 'examples/TEST.stl');
  await page.getByLabel('STEP 模型檔').setInputFiles(stl);
  await expect(page.getByRole('heading', { name: 'TEST.stl' })).toBeVisible(wait);
  const cad = await page.evaluate('cadModel');
  h.assert(cad.mesh.triangles === 250366 && cad.faces.length === 8, JSON.stringify(cad.mesh));
  h.assert(cached(cad), 'mesh cache file');
  // Above 20 MB the upload streams to disk: two TEST parts side by side, 25 MB.
  const raw = h.fs.readFileSync(stl);
  const count = raw.readUInt32LE(80);
  const records = Buffer.from(raw.subarray(84));
  for (let i = 0; i < count; i++) {
    for (let k = 0; k < 3; k++) {
      const at = 50 * i + 12 + 12 * k;
      records.writeFloatLE(records.readFloatLE(at) + 100, at);
    }
  }
  const header = Buffer.from(raw.subarray(0, 84));
  header.writeUInt32LE(2 * count, 80);
  const pairFile = h.path.join(data, 'TEST-pair.stl');
  h.fs.writeFileSync(pairFile, Buffer.concat([header, raw.subarray(84), records]));
  h.assert(h.fs.statSync(pairFile).size > 20e6, 'over 20 MB');
  await page.getByLabel('STEP 模型檔').setInputFiles(pairFile);
  await expect(page.getByRole('heading', { name: 'TEST-pair.stl' })).toBeVisible(wait);
  const pair = await page.evaluate('cadModel');
  h.assert(pair.mesh.triangles === 2 * count && pair.faces.length === 16, JSON.stringify(pair.mesh));
  expect(pair.mesh.bounds_mm).toEqual([[-25, -25, 0], [125, 25, 36]]);
  // The in-page WebAssembly core cannot read the cache; the page routes the part to /native.
  const result = await page.evaluate(async (part) => {
    const stages = new Set();
    const plan = await nativeCall('plan', part, (p) => stages.add(p.stage));
    const nc = await nativeCall('post', part);
    return { stages: [...stages], moves: plan.operations[0].plan.moves.length,
      native: plan.operations[0].plan.native_mesh, nc: nc.nc.slice(0, 400), lines: nc.readback.lines };
  }, testPart(cad));
  h.assert(result.stages.includes('operation') && result.stages.includes('trace'), JSON.stringify(result.stages));
  h.assert(result.native.triangles > 100000 && result.moves > 1000, JSON.stringify(result.native));
  h.assert(result.nc.includes('T3 M6') && result.lines > result.moves / 2, result.nc);
  const bad = testPart(cad);
  bad.cad.mesh.cache = `${'0'.repeat(64)}-mm`;
  h.assert(await page.evaluate((part) => nativeCall('plan', part).then(() => '', (e) => e.message), bad), 'a missing mesh cache must fail');

  // A STEP at the finest chord, 0.001 mm: the native reader caches its facets and keeps the B-rep
  // edges and surface types; the part plans through /native.
  await page.getByLabel('曲面離散弦差 mm').fill('0.001');
  await page.getByLabel('STEP 模型檔').setInputFiles(h.path.join(h.ROOT, 'acceptance/inputs/cad/seam.step'));
  await expect(page.getByRole('heading', { name: 'seam.step' })).toBeVisible(wait);
  const step = await page.evaluate('cadModel');
  h.assert(step.kind === 'step_topology' && step.mesh.triangles > 10000, JSON.stringify(step.mesh));
  expect(step.faces[0].surface).toBe('Part::GeomSphere');
  h.assert(step.edges.some((e) => e.circle), 'circular edges stay');
  h.assert(cached(step), 'STEP mesh cache file');
  const offered = await page.evaluate("[...document.querySelectorAll('select option')].map(o=>o.value)");
  for (const m of ['mesh_radial', 'drill', 'surface_equidistant', 'mesh_scallop', 'mesh_rest_corner']) h.assert(offered.includes(m), m);
  const part = testPart(step, [0, 0, 10.1], [0, 0], 'Face1');
  part.operations[0].limit_to_faces = true;
  const moves = await page.evaluate((p) => nativeCall('plan', p).then((r) => r.operations[0].plan.moves.length), part);
  h.assert(moves > 100, `radial moves ${moves}`);
  const operation = part.operations[0];
  operation.job = { ...operation.job, method: 'surface_equidistant', parameters: {
    surface_mesh: operation.job.parameters.surface_mesh, seed_edges: [[0, 0]], surface_step: 2, subdivisions: 1, dia: 4, allow: 0, safe: 4 } };
  const plan = await page.evaluate((p) => nativeCall('plan', p).then((r) => r.operations[0].plan), part);
  h.assert(plan.native_mesh.drive === step.mesh.triangles && plan.moves.length > 50, JSON.stringify(plan.native_mesh));
  h.assert(!page.errors.length, page.errors.join('\n'));

  // The offline page keeps its 20 MB in-page importer and points to the desktop workbench.
  const offline = await browser.newPage();
  await offline.goto(require('node:url').pathToFileURL(h.path.join(h.ROOT, 'dist/Open-JCAM-Setup.html')).href);
  let message = await offline.evaluate("stlCad(new File([new Uint8Array(21e6)],'big.stl'),'mm').then(()=>'',e=>e.message)");
  h.assert(message.includes('20 MB') && message.includes('open-jcam serve'), message);
  message = await offline.evaluate("nativeCall('plan',{cad:{mesh:{cache:'x'}}}).then(()=>'',e=>e.message)");
  h.assert(message.includes('open-jcam serve'), message);
  return 'Large STL workbench passed.';
});
