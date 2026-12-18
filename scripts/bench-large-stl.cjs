#!/usr/bin/env node
// Time the native engine on a large STL: import, part planning, stock simulation and NC.
//
//   node scripts/bench-large-stl.cjs --make bench.stl [--grid 3163]   write the test terrain
//   node scripts/bench-large-stl.cjs bench.stl [--step 1]              run the benchmark
//
// The terrain is a 200 x 150 mm block whose top undulates on an N x N grid with a round pocket,
// about 2 N^2 facets (N = 3163 gives 20 million facets, about 1 GB). The part roughs the two
// largest faces clear of the model's bottom with a 10 mm flat end mill and finishes them radially
// with a 6 mm ball, the other faces kept as check surfaces. Each stage prints its wall time and,
// on Linux, the peak resident memory of the engine process.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const ENGINE = process.env.OPEN_JCAM_ENGINE
  || path.join(ROOT, 'rust', 'target', 'release', process.platform === 'win32' ? 'open-jcam.exe' : 'open-jcam');

function option(args, name, fallback) {
  const i = args.indexOf(name);
  if (i < 0) return fallback;
  const [value] = args.splice(i, 2).slice(1);
  if (value === undefined) throw new Error(`${name} needs a value`);
  return value;
}

const terrain = (x, y) => 20 + 3 * Math.sin(x / 9) * Math.cos(y / 13) + 1.5 * Math.sin((x + y) / 4)
  + (Math.hypot(x - 100, y - 75) < 30 ? -6 : 0);

function make(out, n) {
  const [w, h] = [200, 150];
  const xs = Array.from({ length: n + 1 }, (_, i) => w * i / n);
  const ys = Array.from({ length: n + 1 }, (_, j) => h * j / n);
  const fd = fs.openSync(out, 'w');
  const header = Buffer.alloc(84);
  header.write('Open-JCAM benchmark terrain');
  header.writeUInt32LE(2 * n * n + 8 * n + 2, 80);
  fs.writeSync(fd, header);
  const write = (tris) => {
    const buf = Buffer.alloc(50 * tris.length);
    tris.forEach((tri, t) => tri.forEach((p, k) => p.forEach((v, c) => buf.writeFloatLE(v, 50 * t + 12 + 12 * k + 4 * c))));
    fs.writeSync(fd, buf);
  };
  for (let j = 0; j < n; j++) {
    const [y0, y1] = [ys[j], ys[j + 1]];
    const row = [];
    for (let i = 0; i < n; i++) {
      const p00 = [xs[i], y0, terrain(xs[i], y0)], p10 = [xs[i + 1], y0, terrain(xs[i + 1], y0)];
      const p01 = [xs[i], y1, terrain(xs[i], y1)], p11 = [xs[i + 1], y1, terrain(xs[i + 1], y1)];
      row.push([p00, p10, p11], [p00, p11, p01]);
    }
    write(row);
  }
  // Walls: each side is a strip from the terrain edge down to Z0, then the base.
  const sides = [
    xs.map((x) => [x, 0]), ys.map((y) => [w, y]), [...xs].reverse().map((x) => [x, h]), [...ys].reverse().map((y) => [0, y]),
  ];
  const walls = [];
  for (const side of sides) {
    const top = side.map(([x, y]) => [x, y, terrain(x, y)]);
    const low = side.map(([x, y]) => [x, y, 0]);
    for (let i = 0; i < n; i++) walls.push([low[i], low[i + 1], top[i + 1]], [low[i], top[i + 1], top[i]]);
  }
  walls.push([[0, 0, 0], [w, h, 0], [w, 0, 0]], [[0, 0, 0], [0, h, 0], [w, h, 0]]);
  write(walls);
  fs.closeSync(fd);
}

function peakMb(pid) {
  try {
    const kb = /VmHWM:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
    return kb ? Number(kb[1]) / 1024 : 0;
  } catch { return 0; }
}

function stage(label, args, out, env, inspect = false) {
  return new Promise((resolve, reject) => {
    const start = process.hrtime.bigint();
    const sink = fs.openSync(out, 'w');
    const proc = spawn(ENGINE, args, { stdio: ['ignore', sink, 'pipe'], env });
    let err = '';
    let peak = 0;
    const events = [];
    if (inspect) {
      const lines = require('node:readline').createInterface({ input: proc.stderr });
      lines.on('line', line => {
        if (!line.includes('"progress"')) { err += line + '\n'; return; }
        if (!line.includes('"audit"') && !line.includes('"stock"')) return;
        const ms = Number(process.hrtime.bigint() - start) / 1e6;
        let rss = null;
        try {
          const kb = /VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${proc.pid}/status`, 'utf8'));
          if (kb) rss = Number(kb[1]) / 1024;
        } catch { /* Non-Linux or the process has already exited. */ }
        events.push([ms, rss, line]);
      });
    } else proc.stderr.on('data', (d) => { err += d; });
    const timer = setInterval(() => { peak = Math.max(peak, peakMb(proc.pid)); }, 100);
    proc.on('error', reject);
    proc.on('close', (code) => {
      clearInterval(timer);
      fs.closeSync(sink);
      if (code) return reject(new Error(`${label} failed: ${err.trim().split('\n').pop()}`));
      const seconds = Number(process.hrtime.bigint() - start) / 1e9;
      console.log(`${label.padEnd(10)} ${seconds.toFixed(1).padStart(8)} s   ${peak ? `${peak.toFixed(0)} MB peak` : 'n/a'}`);
      try {
        const begin = performance.now();
        const json = fs.readFileSync(out, 'utf8');
        const read = performance.now();
        const result = JSON.parse(json);
        stage.last = { seconds, peak_mb: peak || null, events, output_read_ms: read - begin, output_parse_ms: performance.now() - read };
        resolve(result);
      } catch (error) { reject(error); }
    });
  });
}

async function bench(stl, step) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'open-jcam-bench-'));
  const env = { ...process.env, OPEN_JCAM_DATA_DIR: process.env.OPEN_JCAM_DATA_DIR || path.join(work, 'data') };
  try {
    const cad = await stage('import', ['import-stl', stl], path.join(work, 'cad.json'), env);
    const { mesh } = cad;
    console.log(`           ${mesh.triangles} facets, ${mesh.faces} faces, bounds ${JSON.stringify(mesh.bounds_mm)}`);
    const [lo, hi] = mesh.bounds_mm;
    // The two largest faces clear of the model's bottom: the top surfaces, not walls or base.
    let upper = cad.faces.filter((f) => f.bounds_mm[0][2] > lo[2] + 1e-3);
    if (!upper.length) upper = cad.faces;
    const faces = [...upper].sort((a, b) => b.area_mm2 - a.area_mm2).slice(0, 2).map((f) => f.id);
    const tool = { flute_mm: 30, stickout_mm: 40, holder_diameter_mm: 32, holder_length_mm: 40 };
    const job = { version: 1, post: 'linuxcnc', feed_mm_min: 3000, entry_feed_mm_min: 600, spindle_rpm: 12000 };
    const placeholder = [[[0, 0, -1], [1, 0, -1], [0, 1, -1]]];
    const cell = Math.max(0.5, (hi[0] - lo[0]) / 1000, (hi[1] - lo[1]) / 1000);
    const binding = { source_sha256: cad.sha256, source_deflection_mm: cad.deflection_mm };
    const part = {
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
      machine: { model: 'xyz', park: [0, 0, hi[2] - lo[2] + 40, 0, 0], pivot_mm: [0, 0, 0],
        limits: [[-5000, 5000], [-5000, 5000], [-5000, 5000], [-720, 720], [-720, 720]], linear_rate: 5000, rotary_rate: 600,
        bodies: [], collision_pairs: [], macros: [], layout: 'c_frame_table_xy' },
      cad,
    };
    const source = path.join(work, 'part.json');
    fs.writeFileSync(source, JSON.stringify(part));
    const plan = await stage('plan', ['plan', source], path.join(work, 'plan.json'), env);
    console.log(`           moves ${plan.operations.map((o) => `${o.id} ${o.plan.moves.length}`).join(', ')}`);
    const stock = (await stage('simulate', ['simulate', source], path.join(work, 'sim.json'), env)).mesh_stock;
    console.log(`           gouges ${stock.gouge_cells} (max ${stock.gouge_max_mm.toFixed(3)} mm), leftover mean `
      + `${stock.mean_remaining_mm.toFixed(3)} mm, grid ${JSON.stringify(stock.grid)} at ${stock.pitch_mm.toFixed(3)} mm`);
    const nc = await stage('post', ['post', source], path.join(work, 'nc.json'), env);
    console.log(`           ${nc.readback.lines} NC lines`);
    if (!(plan.operations.every((o) => o.plan.moves.length > 0) && nc.readback.lines > 0)) throw new Error('empty plan or NC');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const out = option(args, '--make');
  if (out) return make(out, Number(option(args, '--grid', '3163')));
  const step = Number(option(args, '--step', '1'));
  if (args.length !== 1) throw new Error('usage: bench-large-stl.cjs [--make out.stl --grid N] | <file.stl> [--step mm]');
  return bench(args[0], step);
}

module.exports = { make, stage, peakMb, ENGINE };
if (require.main === module) main().catch((e) => { console.error(e.message); process.exitCode = 1; });
