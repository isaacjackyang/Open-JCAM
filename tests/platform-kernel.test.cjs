// Run with node --test --test-concurrency=1 tests/platform-kernel.test.cjs.
// OPEN_JCAM_ENGINE selects the OCCT desktop executable, including packaged builds.
'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const engine = path.resolve(process.env.OPEN_JCAM_ENGINE ||
  path.join(root, 'rust', 'target', 'release', process.platform === 'win32' ? 'open-jcam.exe' : 'open-jcam'));
const fixture = name => path.join(root, 'examples', name);
const origin = [-25, -25, 36];
const axes = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
const job = { version: 1, post: 'linuxcnc', feed_mm_min: 1200, entry_feed_mm_min: 300, spindle_rpm: 12000 };

function checkBounds(bounds) {
  const expected = [-25, -25, 0, 25, 25, 36];
  const actual = bounds.flat();
  assert.equal(actual.length, expected.length);
  for (const [i, value] of actual.entries()) {
    assert.ok(Math.abs(value - expected[i]) <= 1e-3, 'TEST.step bounds in mm: ' + actual);
  }
}

// The stored facet planner chooses the first open boundary edge of the face.
function boundarySeed(triangles) {
  const edges = new Map();
  for (const [i, tri] of triangles.entries()) {
    for (let j = 0; j < 3; j++) {
      const key = [tri[j].join(','), tri[(j + 1) % 3].join(',')].sort().join('|');
      edges.set(key, edges.has(key) ? null : [i, j]);
    }
  }
  const seed = [...edges.values()].find(Boolean);
  assert.ok(seed, 'expected a boundary on the spherical cap');
  return seed;
}

// A contour through a vertex can split differently on single-precision
// cached facets. Compare each cached cut to the closest inline cut segment.
function pathGap(inline, cached) {
  const segments = [];
  for (let i = 1; i < inline.length; i++) {
    if (inline[i].kind !== 'cut') continue;
    const a = inline[i - 1].xyz, b = inline[i].xyz;
    const d = b.map((v, k) => v - a[k]);
    segments.push({ a, d, dd: d.reduce((sum, x) => sum + x * x, 0),
      lo: a.map((x, k) => Math.min(x, b[k]) - 0.5), hi: a.map((x, k) => Math.max(x, b[k]) + 0.5) });
  }
  let worst = 0;
  for (const { kind, xyz: p } of cached) {
    if (kind !== 'cut') continue;
    let best = Infinity;
    for (const { a, d, dd, lo, hi } of segments) {
      if (p[0] < lo[0] || p[0] > hi[0] || p[1] < lo[1] || p[1] > hi[1] || p[2] < lo[2] || p[2] > hi[2]) continue;
      const v = p.map((x, k) => x - a[k]);
      const dot = v.reduce((sum, x, k) => sum + x * d[k], 0);
      const t = dd === 0 ? 0 : Math.max(0, Math.min(1, dot / dd));
      best = Math.min(best, Math.hypot(...v.map((x, k) => x - t * d[k])));
    }
    worst = Math.max(worst, best);
  }
  return worst;
}

function radialPart(cad) {
  const cap = cad.faces.find(f => f.surface === 'Part::GeomSphere');
  assert.ok(cap, 'expected a spherical face');
  return {
    kind: 'part', version: 1, name: 'TEST',
    setups: [{ id: 'top', wcs: 54, origin_mm: [0, 0, 0], model_origin_mm: origin, model_axes: axes, escape: 'Z' }],
    tools: [{ id: 'T3', slot: 3, role: 'ball', diameter_mm: 4, flute_mm: 8, stickout_mm: 18,
      holder_diameter_mm: 16, holder_length_mm: 25 }],
    operations: [{ id: 'finish', tool: 'T3', setup: 'top', faces: [cap.id], limit_to_faces: true,
      source_sha256: cad.sha256, source_deflection_mm: cad.deflection_mm,
      job: { ...job, method: 'mesh_radial', parameters: {
        surface_mesh: [[[0, 0, -1], [1, 0, -1], [0, 1, -1]]], dia: 4, allow: 0, safe: 4,
        surface_step: 2, pattern_center: [25, 25],
      } } }],
    machine: { model: 'xyz', park: [0, 0, 40, 0, 0], pivot_mm: [0, 0, 0],
      limits: [[-200, 200], [-200, 200], [-200, 200], [-720, 720], [-720, 720]],
      linear_rate: 2400, rotary_rate: 600, bodies: [], collision_pairs: [], macros: [], layout: 'c_frame_table_xy' },
    cad,
  };
}

test('Desktop Open CASCADE kernel', async t => {
  const parent = path.resolve(os.tmpdir());
  const folder = fs.mkdtempSync(path.join(parent, 'Open-JCAM 刀位 '));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(folder)), parent);
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  });
  const data = path.join(folder, 'data');
  const env = { ...process.env, OPEN_JCAM_DATA_DIR: data };
  function run(command, args = [], request) {
    const result = spawnSync(engine, [command, ...args], { cwd: folder, env, windowsHide: true,
      encoding: 'utf8', timeout: 180000, maxBuffer: 128 * 1024 * 1024,
      input: request === undefined ? undefined : JSON.stringify(request) });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, command + ' failed: ' + result.stderr.trim());
    return JSON.parse(result.stdout);
  }
  t.diagnostic('Open CASCADE ' + run('occt-version').occt);

  for (const [command, file, kind] of [['import-step', 'sloped-plate.step', 'step_topology'],
    ['import-iges', 'open-cylinder.igs', 'iges_topology']]) {
    await t.test(file + ' imports from a Unicode directory', () => {
      const raw = fs.readFileSync(fixture(file));
      const source = path.join(folder, file);
      fs.writeFileSync(source, raw);
      const cad = run(command, [source]);
      assert.equal(cad.kind, kind);
      assert.equal(cad.sha256, createHash('sha256').update(raw).digest('hex'));
      assert.ok(cad.faces.length > 0 && cad.edges.length > 0);
    });
  }

  await t.test('A projected sketch retracts at both holes of a cached STEP face', () => {
    const cad = run('import-step', [fixture('drill-plate.step')]);
    assert.ok(cad.mesh.exact_faces);
    const face = cad.faces.find(f => f.triangles_mm.length &&
      f.triangles_mm.flat().every(p => Math.abs(p[2]) < 1e-6));
    const part = JSON.parse(fs.readFileSync(fixture('sloped-plate.part.json'), 'utf8'));
    const trace = JSON.parse(fs.readFileSync(path.join(root, 'acceptance/inputs/methods/mesh_trace.job.json'), 'utf8'));
    trace.parameters.path = [[1, 8], [23, 8]];
    part.cad = cad;
    part.setups[0].model_origin_mm = [10, 20, 0];
    part.operations = [{ id: 'finish', tool: 'T3', setup: 'top', job: trace, faces: [face.id],
      source_sha256: cad.sha256, source_deflection_mm: cad.deflection_mm, limit_to_faces: true }];
    const { moves } = run('plan', [], part).operations[0].plan;
    const ends = moves.filter(m => m.kind === 'retract');
    assert.equal(ends.length, 3);
    for (const [i, x] of [4, 16, 23].entries()) {
      assert.ok(Math.abs(ends[i].xyz[0] - x) < 0.05 && ends[i].xyz[2] > 0);
    }
    const { nc } = run('post', [], part);
    run('verify', [], { project: part, nc });
  });

  await t.test('Exact B-rep slot volume', context => {
    const part = JSON.parse(fs.readFileSync(fixture('arc.part.json'), 'utf8'));
    const slot = JSON.parse(fs.readFileSync(path.join(root, 'acceptance/inputs/methods/slot.job.json'), 'utf8'));
    Object.assign(slot.parameters, { length: 8, depth: 1, down: 1, channel: 4 });
    part.operations[0].job = slot;
    part.inspection_stock = { min_mm: [-4, -4, -2], max_mm: [14, 6, 0], pitch_mm: 0.25 };
    const stock = run('exact-stock', [], part);
    assert.equal(stock.kernel, 'Open CASCADE B-rep');
    assert.ok(Math.abs(stock.removed_mm3 - (32 + 4 * Math.PI)) <= 1e-6, 'removed mm³: ' + stock.removed_mm3);
    context.diagnostic('Removed ' + stock.removed_mm3 + ' mm³');
  });

  const step = fixture('TEST.step');
  const cad = run('import-step', [step]);
  await t.test('Default STEP tessellation preserves the cap and recessed dome', context => {
    assert.equal(cad.mesh.exact_faces, true);
    assert.deepEqual(cad.faces.map(f => f.surface).sort(), ['Part::GeomBSplineSurface',
      ...Array(6).fill('Part::GeomPlane'), 'Part::GeomSphere']);
    const sphere = cad.faces.find(f => f.surface === 'Part::GeomSphere');
    assert.equal(sphere.triangles_mm.length, sphere.triangle_count);
    for (const tri of sphere.triangles_mm) {
      assert.equal(new Set(tri.map(p => p.join(','))).size, 3, 'collapsed triangle at the spherical pole');
    }
    assert.equal(cad.faces.reduce((n, face) => n + face.triangles_mm.length, 0), cad.mesh.triangles);
    context.diagnostic(sphere.triangle_count + ' cap triangles, no collapsed edges');
    const lo = Array(3).fill(Infinity), hi = Array(3).fill(-Infinity);
    let dome = -Infinity;
    for (const face of cad.faces) for (const tri of face.triangles_mm) for (const p of tri) {
      for (let k = 0; k < 3; k++) {
        lo[k] = Math.min(lo[k], p[k]);
        hi[k] = Math.max(hi[k], p[k]);
      }
      if (face.surface === 'Part::GeomBSplineSurface') dome = Math.max(dome, p[2]);
    }
    checkBounds([lo, hi]);
    assert.ok(Math.abs(dome - 8) <= 0.06, 'dome height in mm: ' + dome);
  });

  const cap = cad.faces.find(f => f.surface === 'Part::GeomSphere');
  const inline = cap.triangles_mm.map(tri => tri.map(p => p.map((x, k) => x - origin[k])));
  const handle = { mesh_cache: cad.mesh.cache, faces: [cap.id], model_origin_mm: origin, model_axes: axes };
  const common = { seed_edges: [boundarySeed(inline)], subdivisions: 1, dia: 4, allow: 0, safe: 4 };
  await t.test('Equidistant cap finishing matches the inline mesh', context => {
    const plan = mesh => run('plan', [], { ...job, method: 'surface_equidistant',
      parameters: { ...common, surface_step: 2, surface_mesh: mesh } }).moves;
    const a = plan(inline), b = plan(handle);
    assert.ok(a.length > 10 && Math.abs(a.length - b.length) <= 0.02 * a.length, 'moves: ' + [a.length, b.length]);
    const gap = pathGap(a, b);
    assert.ok(gap < 0.01, 'maximum cut distance in mm: ' + gap);
    context.diagnostic('Inline/cached moves ' + a.length + '/' + b.length + ', maximum gap ' + gap + ' mm');
  });
  await t.test('Scallop bound on the cached cap', context => {
    const plan = run('plan', [], { ...job, method: 'mesh_scallop',
      parameters: { ...common, scallop: 0.3, surface_mesh: handle } });
    assert.equal(plan.scallop_bound_mm, 0.3);
    assert.ok(plan.moves.length > 10);
    context.diagnostic('0.3 mm scallop bound, ' + plan.moves.length + ' moves');
  });

  const fineArgs = [step, '--deflection-mm', '0.001'];
  const fine = run('import-step', fineArgs);
  await t.test('STEP at 0.001 mm stores and reloads the large mesh across processes', context => {
    const { mesh } = fine;
    assert.equal(fine.deflection_mm, 0.001);
    assert.ok(mesh.triangles > 60000, 'triangles: ' + mesh.triangles);
    assert.equal(mesh.faces, 8);
    assert.equal(fine.faces.length, 8);
    checkBounds(mesh.bounds_mm);
    assert.ok(fs.statSync(path.join(data, 'meshes', mesh.cache + '.ojm')).isFile());
    assert.deepEqual(run('import-step', fineArgs).mesh, mesh);
    context.diagnostic(mesh.triangles + ' triangles, ' + mesh.faces + ' faces');
  });
  const part = radialPart(fine);
  await t.test('Radial finishing on the finely tessellated cap', context => {
    const file = path.join(folder, 'fine.part.json');
    fs.writeFileSync(file, JSON.stringify(part));
    const plan = run('plan', [file]).operations[0].plan;
    const cuts = plan.moves.filter(m => m.kind === 'cut');
    const top = cuts.reduce((z, m) => Math.max(z, m.xyz[2]), -Infinity);
    context.diagnostic(cuts.length + ' cuts, ' + plan.native_mesh.drive + ' drive triangles, top Z ' + top + ' mm');
    assert.ok(cuts.length > 1000);
    assert.ok(plan.native_mesh.drive > 5000);
    assert.ok(top > 0.0005 && top < 0.02, 'top Z in mm: ' + top);
  });
  await t.test('Exact B-rep removal through step 40 of the cached cap', context => {
    part.inspection_stock = { min_mm: [0, 0, -36], max_mm: [50, 50, 0], pitch_mm: 0.5 };
    const stock = run('exact-stock', [], { project: part, step: 40 });
    assert.equal(stock.kernel, 'Open CASCADE B-rep');
    assert.ok(stock.removed_mm3 > 0, 'removed mm³: ' + stock.removed_mm3);
    context.diagnostic('Removed ' + stock.removed_mm3 + ' mm³');
  });
});
