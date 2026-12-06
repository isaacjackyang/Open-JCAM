#!/usr/bin/env node
// Performance budgets (SDD §12 G9): time and peak memory of each engine stage on the reference
// workload, checked against bench/budgets.json.
//
//   node scripts/bench.cjs                 measure and compare with the budgets (exit 1 if over)
//   node scripts/bench.cjs --json out.json also write the measurements
//
// The workload is the benchmark terrain of bench-large-stl.cjs at the grid in the budget file
// (708 x 708, about one million facets): import, planning (mesh roughing and radial finishing),
// whole-part verification (Z-map stock against the full design and the machine twin with a vise,
// tool-assembly collision pairs and near_mm clearance), posting with NC read-back, and the NC
// replay the workbench plays back. Peak memory is the engine's resident high-water mark (Linux).
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { make, stage } = require('./bench-large-stl.cjs');

const ROOT = path.resolve(__dirname, '..');

function option(args, name) {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args[i + 1];
}

function benchPart(cad, step) {
  const { mesh } = cad;
  const [lo, hi] = mesh.bounds_mm;
  let upper = cad.faces.filter((f) => f.bounds_mm[0][2] > lo[2] + 1e-3);
  if (!upper.length) upper = cad.faces;
  const faces = [...upper].sort((a, b) => b.area_mm2 - a.area_mm2).slice(0, 2).map((f) => f.id);
  const tool = { flute_mm: 30, stickout_mm: 40, holder_diameter_mm: 32, holder_length_mm: 40 };
  const job = { version: 1, post: 'linuxcnc', feed_mm_min: 3000, entry_feed_mm_min: 600, spindle_rpm: 12000 };
  const placeholder = [[[0, 0, -1], [1, 0, -1], [0, 1, -1]]];
  const cell = Math.max(0.5, (hi[0] - lo[0]) / 1000, (hi[1] - lo[1]) / 1000);
  const binding = { source_sha256: cad.sha256, source_deflection_mm: cad.deflection_mm };
  const height = hi[2] - lo[2];
  return {
    kind: 'part', version: 1, name: 'bench',
    setups: [{ id: 'top', wcs: 54, origin_mm: [0, 0, 0], model_origin_mm: [lo[0], lo[1], hi[2]],
      model_axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], escape: 'Z' }],
    tools: [{ id: 'T1', slot: 1, role: 'flat', diameter_mm: 10, ...tool }, { id: 'T2', slot: 2, role: 'ball', diameter_mm: 6, ...tool }],
    operations: [
      { id: 'rough', tool: 'T1', setup: 'top', faces, limit_to_faces: true, ...binding, job: { ...job, method: 'mesh_rough', parameters: {
        mesh: placeholder, mesh_origin: [0, 0, 0], cell,
        nx: Math.min(2000, Math.floor((hi[0] - lo[0]) / cell) + 1), ny: Math.min(2000, Math.floor((hi[1] - lo[1]) / cell) + 1),
        base: lo[2] - hi[2] - 1, dia: 10, step: 4, down: 3, side: 0.5, floor: 0.5, safe: 5 } } },
      { id: 'finish', tool: 'T2', setup: 'top', faces, limit_to_faces: true, ...binding, job: { ...job, method: 'mesh_radial', parameters: {
        surface_mesh: placeholder, dia: 6, allow: 0, safe: 5, surface_step: step,
        pattern_center: [(hi[0] - lo[0]) / 2, (hi[1] - lo[1]) / 2] } } },
    ],
    machine: { model: 'xyz', park: [0, 0, height + 40, 0, 0], pivot_mm: [0, 0, 0],
      limits: [[-5000, 5000], [-5000, 5000], [-5000, 5000], [-720, 720], [-720, 720]], linear_rate: 5000, rotary_rate: 600,
      // A vise jaw beside the part in setup coordinates; the tool assembly passes above it.
      bodies: [{ id: 'jaw', frame: 'table', min_mm: [-30, 20, -height], max_mm: [-15, 130, -height + 10] }],
      collision_pairs: [['holder', 'jaw'], ['shank', 'jaw']], near_mm: 2, macros: [], layout: 'c_frame_table_xy' },
    cad,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const budgets = JSON.parse(fs.readFileSync(path.join(ROOT, 'bench', 'budgets.json'), 'utf8'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'open-jcam-budget-'));
  const env = { ...process.env, OPEN_JCAM_DATA_DIR: path.join(work, 'data') };
  const measured = {};
  const run = async (name, cmd, file) => {
    const out = await stage(name, [cmd, file], path.join(work, `${name}.json`), env);
    measured[name] = stage.last;
    return out;
  };
  try {
    const stl = path.join(work, 'terrain.stl');
    make(stl, budgets.workload.grid);
    const cad = await run('import', 'import-stl', stl);
    console.log(`           ${cad.mesh.triangles} facets`);
    if (cad.mesh.triangles !== budgets.workload.facets) throw new Error(`workload has ${cad.mesh.triangles} facets, budget expects ${budgets.workload.facets}`);
    const source = path.join(work, 'part.json');
    fs.writeFileSync(source, JSON.stringify(benchPart(cad, budgets.workload.finish_step_mm)));
    const plan = await run('plan', 'plan', source);
    const moves = plan.operations.reduce((n, o) => n + o.plan.moves.length, 0);
    console.log(`           ${moves} moves`);
    const sim = await run('verify', 'simulate', source);
    const stock = sim.mesh_stock;
    console.log(`           gouges ${stock.gouge_cells}, grid ${JSON.stringify(stock.grid)}; twin pairs checked: ${JSON.stringify(sim.coverage?.clearance ?? sim.simulation?.coverage?.clearance ?? null)}`);
    const nc = await run('post', 'post', source);
    console.log(`           ${nc.readback.lines} NC lines`);
    const replay = await run('replay', 'replay-nc', source);
    console.log(`           ${replay.plan.trace.length} replayed samples`);
    if (stock.gouge_cells !== 0) throw new Error('the reference toolpath gouges the design');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    const json = option(args, '--json');
    if (json) fs.writeFileSync(json, JSON.stringify({ reference: budgets.reference, workload: budgets.workload, measured }, null, 2));
  }
  let over = 0;
  console.log('\nstage       seconds (budget)     peak MB (budget)');
  for (const [name, limit] of Object.entries(budgets.stages)) {
    const m = measured[name];
    const slow = m.seconds > limit.seconds;
    const big = m.peak_mb !== null && m.peak_mb > limit.peak_mb;
    over += slow + big;
    console.log(`${name.padEnd(10)} ${m.seconds.toFixed(1).padStart(8)} (${String(limit.seconds).padStart(5)})${slow ? ' OVER' : '     '}`
      + `  ${m.peak_mb === null ? '     n/a' : m.peak_mb.toFixed(0).padStart(8)} (${String(limit.peak_mb).padStart(5)})${big ? ' OVER' : ''}`);
  }
  if (over) throw new Error(`${over} budget(s) exceeded`);
}

main().catch((e) => { console.error(e.message); process.exitCode = 1; });
