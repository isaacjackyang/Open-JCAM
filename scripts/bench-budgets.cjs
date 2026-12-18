'use strict';
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const windows = require('../bench/windows-1950x.json');
const linux = require('../bench/budgets.json');

function systemInfo(engine) {
  const cpu = os.cpus();
  const probe = spawnSync(engine, ['occt-version'], { windowsHide: true, encoding: 'utf8' });
  const occt = probe.status === 0 ? JSON.parse(probe.stdout).occt : null;
  return { platform: process.platform, arch: process.arch, release: os.release(), cpu: cpu[0]?.model.trim(),
    logical_cpus: cpu.length, available_cpus: os.availableParallelism(), memory_gb: os.totalmem() / 2 ** 30,
    node: process.version, occt,
    peak_source: { win32: 'PeakWorkingSetSize', linux: 'VmHWM sampled at 100 ms' }[process.platform] ?? null };
}

function matchesSystem(system) {
  const identity = { ...system, cpu: system.cpu?.trim(), memory_gb: Math.round(system.memory_gb),
    node_major: Number(system.node?.slice(1).split('.')[0]) };
  return Object.entries(windows.system).every(([key, value]) => identity[key] === value);
}

function linuxReference(system) {
  return system.platform === 'linux' && !system.occt &&
    ((process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT !== 'self-hosted') ||
      process.env.OPEN_JCAM_BUDGETS === 'enforce');
}

function engineBudget(system, workload, cache) {
  const sameWorkload = Object.entries(linux.workload).every(([key, value]) => workload[key] === value);
  if (!sameWorkload) return null;
  if (linuxReference(system)) return { name: linux.reference.runner, limits: linux.stages };
  if (!matchesSystem(system)) return null;
  // Follow the existing project convention of twice baseline. Use the slower
  // observation separately for each stage and cache state, never the current run.
  const limits = {};
  for (const key of Object.keys(linux.stages)) {
    const values = windows.baselines.map(b => b[cache][key]);
    limits[key] = { seconds: Math.ceil(2 * Math.max(...values.map(v => v.seconds))),
      peak_mb: Math.ceil(2 * Math.max(...values.map(v => v.peak_mb))) };
  }
  return { name: windows.name, limits };
}

function playbackBudget(report, index) {
  const p = windows.playback;
  if (linuxReference(report.system)) return linux.playback;
  if (!matchesSystem(report.system) || report.browser !== p.browser || !report.renderer?.includes(p.renderer) ||
      report.speed !== p.speed || report.samples !== p.samples || report.viewport.width !== p.width ||
      report.viewport.height !== p.height || report.window_ms !== p.window_ms) return null;
  const values = windows.baselines.map(b => b[index === 0 ? 'first_playback' : 'repeat_playback']);
  return { min_fps: Math.floor(Math.min(...values.map(v => v.fps)) / 2),
    max_frame_ms: Math.ceil(2 * Math.max(...values.map(v => v.p95_frame_ms))) };
}

function overruns(measured, limits, requirePeak) {
  const failures = [];
  for (const [stage, limit] of Object.entries(limits)) {
    for (const metric of ['seconds', 'peak_mb']) {
      const actual = measured[stage]?.[metric];
      if (metric === 'peak_mb' && !requirePeak && actual === null) continue;
      if (!Number.isFinite(actual) || actual <= 0 || actual > limit[metric])
        failures.push({ stage, metric, actual, limit: limit[metric] });
    }
  }
  return failures;
}

module.exports = { systemInfo, engineBudget, playbackBudget, overruns };
