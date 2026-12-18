#!/usr/bin/env node
// Performance budgets (SDD §12 G9): time and peak memory of each engine stage on the reference
// workload, checked against bench/budgets.json.
//
//   node scripts/bench.cjs                 measure and compare with the budgets (exit 1 if over)
//   node scripts/bench.cjs --json out.json also write the measurements
//   node scripts/bench.cjs --runs 3 --json out.json   fresh data directory, then two warm runs
//   node scripts/bench.cjs --grid 128 --step 4 --runs 2   smaller diagnostic workload
//   node scripts/bench.cjs --report-only   report timing and memory overruns without failing
//
// The workload is the benchmark terrain of bench-large-stl.cjs at the grid in the budget file
// (708 x 708, about one million facets): import, planning (mesh roughing and radial finishing),
// whole-part verification (Z-map stock against the full design and the machine twin with a vise,
// tool-assembly collision pairs and near_mm clearance), posting with NC read-back, and the NC
// replay the workbench plays back. Each stage starts a new engine process. Repeated runs use
// the same files and data directory. No attempt is made to flush the operating system's cache.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const { make, stage, ENGINE } = require('./bench-large-stl.cjs');
const { systemInfo, engineBudget, overruns } = require('./bench-budgets.cjs');

const ROOT = path.resolve(__dirname, '..');

// The terrain fixture always emits one twin audit, then two stock passes:
// design height bands and material removal bands (rust/src/zmap.rs).
function phases(events = []) {
  const result = { machine_audit: null, design_height_bands: null, stock_removal_bands: null };
  const groups = [];
  for (const [ms, rss, line] of events) {
    const { stage, done, total } = JSON.parse(line).progress;
    if (!['stock', 'audit'].includes(stage)) continue;
    let group = groups.at(-1);
    if (!group || group.stage !== stage || done < group.done || total !== group.total) {
      group = { stage, start: ms, first: done, total, samples: 0, maxRss: 0 };
      groups.push(group);
    }
    group.samples++;
    group.end = ms;
    group.done = done;
    group.maxRss = Math.max(group.maxRss, rss || 0);
  }
  const span = group => !group || group.samples < 2 || group.done !== group.total ? null : {
    elapsed_ms: group.end - group.start, samples: group.samples,
    first_done: group.first, total: group.total, max_observed_rss_mb: group.maxRss || null, peak_mb: null,
  };
  result.machine_audit = span(groups.find(g => g.stage === 'audit'));
  const stock = groups.filter(g => g.stage === 'stock');
  if (stock.length === 2) {
    result.design_height_bands = span(stock[0]);
    result.stock_removal_bands = span(stock[1]);
  }
  return result;
}

// Holding the process handle until after exit keeps the kernel's peak working set available
// even for very short imports. Measure just the engine, excluding PowerShell and Add-Type.
const windowsProbe = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
public class BenchmarkMemory {
  [DllImport("psapi.dll", SetLastError=true)]
  public static extern bool GetProcessMemoryInfo(IntPtr handle, [Out] byte[] counters, uint length);

  // Drain stderr in parallel with the stdout copy. Read current WorkingSetSize,
  // not PeakWorkingSetSize, for each progress notification.
  public static List<object[]> Observe(Process process, Stopwatch clock) {
    var events = new List<object[]>();
    byte[] counters = new byte[8 + 8 * IntPtr.Size];
    string line;
    while ((line = process.StandardError.ReadLine()) != null) {
      if (!line.Contains("\"progress\"")) { Console.Error.WriteLine(line); continue; }
      if (!line.Contains("\"audit\"") && !line.Contains("\"stock\"")) continue;
      double ms = clock.Elapsed.TotalMilliseconds;
      ulong bytes = 0;
      if (GetProcessMemoryInfo(process.Handle, counters, (uint)counters.Length))
        bytes = IntPtr.Size == 8 ? BitConverter.ToUInt64(counters, 16) : BitConverter.ToUInt32(counters, 12);
      events.Add(new object[] { ms, bytes / 1048576.0, line });
    }
    return events;
  }
}
'@
$p = [Diagnostics.Process]::new()
$p.StartInfo.FileName = $env:BENCH_ENGINE
$p.StartInfo.Arguments = $env:BENCH_COMMAND + ' "' + $env:BENCH_INPUT + '"'
$p.StartInfo.UseShellExecute = $false
$p.StartInfo.CreateNoWindow = $true
$p.StartInfo.RedirectStandardOutput = $true
$p.StartInfo.RedirectStandardError = $true
$sink = [IO.File]::Create($env:BENCH_OUTPUT)
try {
  $clock = [Diagnostics.Stopwatch]::StartNew()
  [void]$p.Start()
  $handle = $p.Handle
  $copy = $p.StandardOutput.BaseStream.CopyToAsync($sink)
  $events = [BenchmarkMemory]::Observe($p, $clock)
  $p.WaitForExit()
  $clock.Stop()
  [void]$copy.GetAwaiter().GetResult()
  if ($p.ExitCode -ne 0) { throw "Engine exited with code $($p.ExitCode)" }
  # PROCESS_MEMORY_COUNTERS starts with two DWORDs then PeakWorkingSetSize (SIZE_T).
  $data = New-Object byte[] (8 + 8 * [IntPtr]::Size)
  if (![BenchmarkMemory]::GetProcessMemoryInfo($handle, $data, $data.Length)) {
    throw [ComponentModel.Win32Exception]::new([Runtime.InteropServices.Marshal]::GetLastWin32Error())
  }
  $bytes = if ([IntPtr]::Size -eq 8) { [BitConverter]::ToUInt64($data, 8) } else { [BitConverter]::ToUInt32($data, 8) }
  if (!$bytes) { throw 'Empty peak working set' }
  @{seconds=$clock.Elapsed.TotalSeconds; peak_mb=$bytes / 1MB; events=$events} | ConvertTo-Json -Compress -Depth 4
} finally {
  $sink.Dispose()
  $p.Dispose()
}
`;

async function measure(name, cmd, file, output, env) {
  let result, stats;
  const inspect = name === 'verify' || name === 'replay';
  if (inspect) env = { ...env, AXISCAM_PROGRESS: '1' };
  if (process.platform === 'win32') {
    const probe = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowsProbe], {
      env: { ...env, BENCH_ENGINE: ENGINE, BENCH_COMMAND: cmd, BENCH_INPUT: file, BENCH_OUTPUT: output },
      windowsHide: true, encoding: 'utf8',
    });
    if (probe.error) throw probe.error;
    if (probe.status !== 0) throw new Error(`${name} failed: ${probe.stderr.trim()}`);
    stats = JSON.parse(probe.stdout);
    console.log(`${name.padEnd(10)} ${stats.seconds.toFixed(2).padStart(8)} s   ${stats.peak_mb.toFixed(1)} MB peak`);
    const start = performance.now();
    const json = fs.readFileSync(output, 'utf8');
    const read = performance.now();
    result = JSON.parse(json);
    stats.output_read_ms = read - start;
    stats.output_parse_ms = performance.now() - read;
  } else {
    result = await stage(name, [cmd, file], output, env, inspect);
    stats = stage.last;
  }
  const events = stats.events;
  delete stats.events;
  if (inspect) stats.phases = phases(events);
  return { result, stats: { ...stats, input_bytes: fs.statSync(file).size, output_bytes: fs.statSync(output).size } };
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

async function benchmark(work, stl, workload, record) {
  const env = { ...process.env, OPEN_JCAM_DATA_DIR: path.join(work, 'data') };
  const run = async (name, cmd, file) => {
    const { result, stats } = await measure(name, cmd, file, path.join(work, `${name}.json`), env);
    record.measured[name] = stats;
    return result;
  };
  const cad = await run('import', 'import-stl', stl);
  console.log(`           ${cad.mesh.triangles} facets`);
  if (cad.mesh.triangles !== workload.facets) throw new Error(`workload has ${cad.mesh.triangles} facets, expected ${workload.facets}`);
  const source = path.join(work, 'part.json');
  const part = benchPart(cad, workload.finish_step_mm);
  const start = performance.now();
  const json = JSON.stringify(part);
  record.serialize_part_ms = performance.now() - start;
  const writeStart = performance.now();
  fs.writeFileSync(source, json);
  record.write_part_ms = performance.now() - writeStart;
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
  record.counts = { moves, gouge_cells: stock.gouge_cells, nc_lines: nc.readback.lines, samples: replay.plan.trace.length };
  if (stock.gouge_cells !== 0) throw new Error('the reference toolpath gouges the design');
}

function compare(measured, limits) {
  console.log('\nstage       seconds (budget)     peak MB (budget)');
  for (const [name, limit] of Object.entries(limits)) {
    const m = measured[name];
    const slow = m.seconds > limit.seconds;
    const big = m.peak_mb !== null && m.peak_mb > limit.peak_mb;
    console.log(`${name.padEnd(10)} ${m.seconds.toFixed(1).padStart(8)} (${String(limit.seconds).padStart(5)})${slow ? ' OVER' : '     '}`
      + `  ${m.peak_mb === null ? '     n/a' : m.peak_mb.toFixed(0).padStart(8)} (${String(limit.peak_mb).padStart(5)})${big ? ' OVER' : ''}`);
  }
}

async function main() {
  const { values } = parseArgs({ options: { json: { type: 'string' }, runs: { type: 'string' },
    grid: { type: 'string' }, step: { type: 'string' }, 'report-only': { type: 'boolean' } } });
  const budgets = JSON.parse(fs.readFileSync(path.join(ROOT, 'bench', 'budgets.json'), 'utf8'));
  const count = Number(values.runs ?? (process.platform === 'win32' ? 2 : 1));
  const grid = Number(values.grid ?? budgets.workload.grid);
  const step = Number(values.step ?? budgets.workload.finish_step_mm);
  if (!Number.isSafeInteger(count) || count < 1) throw new Error('--runs needs a positive integer');
  const facets = 2 * grid * grid + 8 * grid + 2;
  if (!Number.isSafeInteger(grid) || grid < 1 || facets <= 20_000 || facets > 100_000_000)
    throw new Error('--grid must give 20,001 to 100,000,000 facets for the large mesh importer');
  if (!Number.isFinite(step) || step <= 0 || step > 6) throw new Error('--step needs a positive distance up to the 6 mm cutter diameter');
  const reference = grid === budgets.workload.grid && step === budgets.workload.finish_step_mm;
  const workload = reference ? budgets.workload : { grid, facets, finish_step_mm: step };
  const system = systemInfo(ENGINE);
  const target = engineBudget(system, workload, 'cold');
  const enforced = !!target && !values['report-only'];
  console.log(target ? `Profile: ${target.name} (${enforced ? 'enforced' : 'report only'})`
    : 'No reference profile for this system and workload. Reporting measurements only.');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'open-jcam-budget-'));
  const runs = [];
  let over = 0;
  try {
    const stl = path.join(work, 'terrain.stl');
    make(stl, grid);
    for (let i = 0; i < count; i++) {
      const record = { run: i + 1, cache: i ? 'warm' : 'cold', started: new Date().toISOString(), measured: {} };
      runs.push(record);
      console.log(`Run ${record.run}/${count} · ${record.cache} data directory`);
      await benchmark(work, stl, workload, record);
      if (i && JSON.stringify(record.counts) !== JSON.stringify(runs[0].counts)) throw new Error('workload counts changed between runs');
      if (target) {
        record.limits = engineBudget(system, workload, record.cache).limits;
        record.overruns = overruns(record.measured, record.limits, system.platform === 'win32');
        over += record.overruns.length;
        compare(record.measured, record.limits);
      }
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    if (values.json) fs.writeFileSync(values.json, JSON.stringify({
      reference: target?.name ?? null, system, workload, measured: runs[0]?.measured, runs,
      budget: { comparable_workload: reference, matched_profile: !!target, enforced, exceeded: over },
    }, null, 2));
  }
  if (enforced && over) throw new Error(`${over} budget(s) exceeded`);
}

module.exports = { phases };
if (require.main === module) main().catch((e) => { console.error(e.message); process.exitCode = 1; });
