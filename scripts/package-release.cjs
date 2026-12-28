#!/usr/bin/env node
// Packs a release of the native engine for one platform (SDD §12 G3):
//   node scripts/package-release.cjs [--engine path] [--target name] [--out dir]
// The archive holds the executable with Open CASCADE linked in, the offline workbench page, the
// start script, the licenses and third-party notices, the examples and schemas, and a
// manifest.json with each file's SHA-256. Nothing in it needs Python, FreeCAD or a network.
'use strict';
const fs = require('fs');
const path = require('path');
const { workbench, sha256, checkWorkbench, listFiles } = require('./release-files.cjs');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const windows = process.platform === 'win32';
const exe = windows ? 'open-jcam.exe' : 'open-jcam';
// Windows' own bsdtar writes zip; a GNU tar earlier on PATH (Git Bash) cannot.
const tar = windows ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';

function option(name, fallback) {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const engine = path.resolve(option('--engine', path.join(root, 'rust', 'target', 'release', exe)));
const os = { win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform] || process.platform;
const target = option('--target', `${os}-${process.arch}`);
const out = path.resolve(option('--out', path.join(root, 'dist', 'release')));
const version = fs.readFileSync(path.join(root, 'rust', 'Cargo.toml'), 'utf8').match(/^version = "([^"]+)"/m)[1];
const name = `open-jcam-${version}-${target}`;
const dir = path.join(out, name);
const revision = commit();

function copy(from, to) {
  fs.mkdirSync(path.dirname(path.join(dir, to)), { recursive: true });
  fs.copyFileSync(path.join(root, from), path.join(dir, to));
}

function copyTree(from, to = from) {
  for (const entry of fs.readdirSync(path.join(root, from), { withFileTypes: true })) {
    if (entry.isDirectory()) copyTree(path.join(from, entry.name), path.join(to, entry.name));
    else copy(path.join(from, entry.name), path.join(to, entry.name));
  }
}

/** The Visual C++ runtime folder of the newest installed toolset, for app-local deployment. */
function vcRuntime() {
  const vswhere = path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  const install = execFileSync(vswhere, ['-latest', '-products', '*', '-property', 'installationPath'], { encoding: 'utf8' }).trim();
  const redist = path.join(install, 'VC', 'Redist', 'MSVC');
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  for (const ver of fs.readdirSync(redist).filter(v => /^\d/.test(v)).sort().reverse()) {
    const base = path.join(redist, ver, arch);
    if (!fs.existsSync(base)) continue;
    const crt = fs.readdirSync(base).find(d => /^Microsoft\.VC\d+\.CRT$/.test(d));
    if (crt) return path.join(base, crt);
  }
  throw new Error(`no Visual C++ runtime under ${redist}`);
}

/** Copies the Visual C++ runtime DLLs that the executable imports next to it, so a Windows
 * machine without the Visual C++ Redistributable runs it (Microsoft permits app-local copies). */
function bundleVcRuntime() {
  const image = fs.readFileSync(engine).toString('latin1').toLowerCase();
  const crt = vcRuntime();
  const dlls = fs.readdirSync(crt).filter(f => f.toLowerCase().endsWith('.dll') && image.includes(f.toLowerCase()));
  for (const dll of dlls) fs.copyFileSync(path.join(crt, dll), path.join(dir, dll));
  fs.writeFileSync(path.join(dir, 'THIRD-PARTY', 'Microsoft-Visual-C++-runtime.txt'),
    `${dlls.join(', ')}\nMicrosoft Visual C++ runtime, from ${path.basename(path.dirname(path.dirname(crt)))} (${path.basename(crt)}).\n` +
    'Redistributed app-locally under the Microsoft Visual Studio redistributable code terms: https://visualstudio.microsoft.com/license-terms/\n');
  return dlls;
}

function commit() {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(); } catch { return null; }
}

if (!fs.existsSync(engine)) throw new Error(`no engine at ${engine}; cargo build --release --features occt first`);
const occt = JSON.parse(execFileSync(engine, ['occt-version'], { encoding: 'utf8' })).occt;
// A stale artifact must fail before replacing any previously staged release.
const expected = process.env.OPEN_JCAM_WORKBENCH_SHA256;
const pageHash = expected === undefined ? sha256(workbench) : checkWorkbench(workbench, expected);
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });

fs.copyFileSync(engine, path.join(dir, exe));
fs.chmodSync(path.join(dir, exe), 0o755);
const page = path.join(dir, 'Open-JCAM-Workbench.html');
fs.copyFileSync(workbench, page);
checkWorkbench(page, pageHash);
copy('LICENSE', 'LICENSE');
copy('PROGRESS.md', 'PROGRESS.md');
copy('docs/demos/arc-plate.part.json', 'docs/demos/arc-plate.part.json');
copy('docs/factory-workbench.zh-TW.md', 'docs/factory-workbench.zh-TW.md');
copyTree('docs/demos/factory');
// The Windows installer also uses the shell script for Hermes running under WSL.
const hermes = 'scripts/install-hermes-mcp.sh';
copy(hermes, hermes);
fs.chmodSync(path.join(dir, hermes), 0o755);
copyTree('THIRD-PARTY');
copyTree('examples');
copyTree('schemas');
let runtime = [];
if (windows) {
  copy('START_UI.cmd', 'START_UI.cmd');
  copy('INSTALL_HERMES_MCP.cmd', 'INSTALL_HERMES_MCP.cmd');
  runtime = bundleVcRuntime();
} else {
  const start = path.join(dir, 'start-ui.sh');
  fs.writeFileSync(start, '#!/bin/sh\n# Opens the Open-JCAM workbench; keep this terminal open while using it.\ncd "$(dirname "$0")" && exec ./open-jcam serve "$@"\n');
  fs.chmodSync(start, 0o755);
}

// Keep the offline instructions specific to the unpacked platform. The full
// development manuals and animated demos are available online when requested.
const online = `https://github.com/isaacjackyang/Open-JCAM/blob/${revision || 'main'}`;
const start = windows ? 'START_UI.cmd' : './start-ui.sh';
const install = windows ? 'INSTALL_HERMES_MCP.cmd' : './scripts/install-hermes-mcp.sh';
const cli = windows ? '.\\open-jcam.exe' : './open-jcam';
fs.writeFileSync(path.join(dir, 'README.md'), `# Open-JCAM ${version} 離線入門

[English](README.en.md)

1. 解壓縮整個資料夾。在此目錄執行 [${start}](${start})，保留終端機視窗，直到工作台使用完畢。也可直接開啟[離線工作台](Open-JCAM-Workbench.html)，STEP 與 IGES 匯入則需啟動原生引擎。
2. 在工作台開啟[圓弧銑削範例](docs/demos/arc-plate.part.json)或[雙通道車銑範例](examples/xyzc-dual-turn-mill.part.json)，執行模擬並檢視干涉。虛擬輸出仍需按實際機台配置驗證。
3. 在此目錄執行 \`${cli} simulate examples/slot.project.json\` 可檢查[直槽範例](examples/slot.project.json)的去料體積。

在「整件加工規劃」載入[雙面板](docs/demos/factory/two-side.step)，檢視毛坯、墊塊、分面程式與批量試算。[工廠操作指南](docs/factory-workbench.zh-TW.md)說明演練方式與限制。

已安裝 Hermes 的使用者可選擇執行 [${install}](${install}) 註冊 MCP。

Open-JCAM 免費開源。歡迎公司與員工另行簽署[進步 License 分潤協議](PROGRESS.md)，讓員工分享獲利。使用軟體無須簽署。

[線上完整說明與動畫](${online}/README.md) · [授權條款](LICENSE) · [檔案清單與 SHA-256](manifest.json)
`);
fs.writeFileSync(path.join(dir, 'README.en.md'), `# Open-JCAM ${version} offline quick start

[繁體中文](README.md)

1. Extract the entire folder. Run [${start}](${start}) here and keep the terminal open while using the workbench. You can also open the [offline page](Open-JCAM-Workbench.html) directly. STEP and IGES import require the native engine.
2. Open the [arc milling project](docs/demos/arc-plate.part.json) or the [dual-channel project](examples/xyzc-dual-turn-mill.part.json). Simulate the toolpath and inspect contacts. Validate any virtual output against the actual machine configuration.
3. Run \`${cli} simulate examples/slot.project.json\` in this folder to check the material removed from the [slot example](examples/slot.project.json).

Open **Part planning** and load the [two-sided plate](docs/demos/factory/two-side.step) to preview the stock, parallels, per-setup NC and batch estimates. The [factory guide](docs/factory-workbench.zh-TW.md) is in Traditional Chinese. Virtual review only.

If you use Hermes, run [${install}](${install}) to register the MCP server.

Open-JCAM is free and open source. We invite employers and employees to sign the separate [Progress License profit-sharing agreement](PROGRESS.md#progress-license). Using the software does not require signing.

[Full documentation and animations online](${online}/README.en.md) · [License](LICENSE) · [Files and SHA-256 digests](manifest.json)
`);

const files = listFiles(dir).map(p => ({ path: p, bytes: fs.statSync(path.join(dir, p)).size, sha256: sha256(path.join(dir, p)) }));
const manifest = { name, version, target, commit: revision, occt, vc_runtime: runtime, files };
fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 1) + '\n');

const archive = path.join(out, windows ? `${name}.zip` : `${name}.tar.gz`);
fs.rmSync(archive, { force: true });
// A zip on Windows (bsdtar picks the format from -a and the suffix), a tarball elsewhere.
execFileSync(tar, windows ? ['-a', '-c', '-f', archive, '-C', out, name] : ['-c', '-z', '-f', archive, '-C', out, name], { stdio: 'inherit' });
console.log(JSON.stringify({ archive, directory: dir, files: files.length + 1, bytes: fs.statSync(archive).size, sha256: sha256(archive) }));
