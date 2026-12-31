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
copy('data/factory-vises.json', 'data/factory-vises.json');
for (const {file} of JSON.parse(fs.readFileSync(path.join(root,'data/factory-vises.json'),'utf8')))
  copy('data/vises/'+file, 'data/vises/'+file);
copy('docs/factory-observations.zh-TW.md', 'docs/factory-observations.zh-TW.md');
copy('docs/factory-connections.zh-TW.md', 'docs/factory-connections.zh-TW.md');
copy('docs/factory-fleet.zh-TW.md', 'docs/factory-fleet.zh-TW.md');
copy('docs/factory-schedule.zh-TW.md', 'docs/factory-schedule.zh-TW.md');
copy('docs/factory-resources.zh-TW.md', 'docs/factory-resources.zh-TW.md');
for (const name of ['engineering','drawing','machining','twin','alternatives','business',
  'prove','prove-floor','prove-collision','prove-fixture','prove-native','prove-paths',
  'watch','rapid','recognition','improve','auto','complex','quality','reuse']) {
  const guide = 'docs/factory-' + name + '.zh-TW.md';
  copy(guide, guide);
}
// The materials guide links to both tables by grade, relative to docs/.
for (const file of ['docs/factory-materials.zh-TW.md', 'data/factory-densities.json', 'data/materials.json']) {
  copy(file, file);
}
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
  for (const launcher of ['START_FLEET.cmd', 'STOP_FLEET.cmd']) {
    const batch = fs.readFileSync(path.join(root, launcher), 'utf8');
    fs.writeFileSync(path.join(dir, launcher), batch.replace(/\r?\n/g, '\r\n'));
  }
  copy('scripts/factory-fleet-login.ps1', 'scripts/factory-fleet-login.ps1');
  runtime = bundleVcRuntime();
} else {
  const start = path.join(dir, 'start-ui.sh');
  fs.writeFileSync(start, '#!/bin/sh\n# Opens the Open-JCAM workbench; keep this terminal open while using it.\ncd "$(dirname "$0")" && exec ./open-jcam serve "$@"\n');
  fs.chmodSync(start, 0o755);
}

// Keep the offline instructions specific to the unpacked platform. The full
// development manuals and animated demos are available online when requested.
const online = `https://github.com/isaacjackyang/Open-JCAM/blob/${revision || 'main'}`;
// The planning guide and its shop-floor examples work offline. References
// to developer manuals outside the kit point to the matching source tree.
const planningGuide = 'docs/factory-planning.zh-TW.md';
const planning = fs.readFileSync(path.join(root, planningGuide), 'utf8')
  .replace(/\]\(([\w.-]+\.zh-TW\.md)\)/g, (link, name) =>
    fs.existsSync(path.join(dir, 'docs', name)) ? link : `](${online}/docs/${name})`);
fs.writeFileSync(path.join(dir, planningGuide), planning);
const start = windows ? 'START_UI.cmd' : './start-ui.sh';
const install = windows ? 'INSTALL_HERMES_MCP.cmd' : './scripts/install-hermes-mcp.sh';
const cli = windows ? '.\\open-jcam.exe' : './open-jcam';
fs.writeFileSync(path.join(dir, 'README.md'), `# Open-JCAM ${version} 離線入門

[English](README.en.md)

1. 解壓縮整個資料夾。在此目錄執行 [${start}](${start})，保留終端機視窗，直到工作台使用完畢。也可直接開啟[離線工作台](Open-JCAM-Workbench.html)，STEP 與 IGES 匯入則需啟動原生引擎。
2. 在工作台開啟[圓弧銑削範例](docs/demos/arc-plate.part.json)或[雙通道車銑範例](examples/xyzc-dual-turn-mill.part.json)，執行模擬並檢視干涉。虛擬輸出仍需按實際機台配置驗證。
3. 在此目錄執行 \`${cli} simulate examples/slot.project.json\` 可檢查[直槽範例](examples/slot.project.json)的去料體積。

在「整件加工規劃」載入[雙面板](docs/demos/factory/two-side.step)，檢視毛坯、墊塊、分面程式與批量試算。可儲存常用機台與刀庫，並在 3D 定位刀具干涉。請參閱[工廠操作指南](docs/factory-workbench.zh-TW.md)及[規劃與虛擬驗收](docs/factory-planning.zh-TW.md)。僅供虛擬演練，禁止上機。

按「獲利比較範例」直接查看[工時與毛利比較](docs/demos/factory/strategy.png)，包含每件換刀、翻面和整批費用。

在「批量估價」核對採購單價、機台費率、刀耗與治具費，再輸入目標毛利率。查看[成本明細與建議未稅單價](docs/demos/factory/quote.png)，或開啟[可列印的報價草稿](docs/demos/factory/quote-draft.html)。按重量計價時，請核對[素材密度與適用範圍](docs/factory-materials.zh-TW.md)。範例數值僅供試算。

在「整件加工規劃」按「3D 現場範例」。跟著畫面核對[夾持與靠邊](docs/demos/factory/guide.png)、原點、[刀具](docs/demos/factory/tooling.png)和本面程式，依[量測位置](docs/demos/factory/measure.png)輸入實測值。換面時先看[翻面方向](docs/demos/factory/flip.png)，再重新核對裝夾。遇到朝向、版次、刀具或量測不符，停下並通知負責人。完成虛擬演練不會解除量產鎖定。

完工後可[匯入本批實績](docs/factory-observations.zh-TW.md)，核對批號並[比較工時、刀耗、良率與成本](docs/demos/factory/feedback.png)。累積至少三批符合條件的同類實績並完成覆核後，可用來校正後續估價。校正不會改動刀路或解除防撞限制。

直接開啟「機台監看」→「監看範例」，離線查看[工單與程式配對、停機原因、換刀、產量及稼動率](docs/demos/factory/monitor.png)。現場連線前，先對照[機台快照 XML](docs/demos/factory/cnc-current.xml)及[MES 派工 JSON](docs/demos/factory/mes-orders.json)。[CNC 與 MES 串接指南](docs/factory-connections.zh-TW.md)說明唯讀連線、資料欄位和缺口處理。監看不會控制機台。

選「全廠看板」→「看板範例」可查看[多機模擬畫面](docs/demos/factory/fleet.png)。首次設定可整欄貼上機台網址，下載設定檔到執行檔旁。多通道與共用 Agent 請參閱[進階範本](examples/factory-fleet.json)與[背景採集指南](docs/factory-fleet.zh-TW.md)。啟動採集器後，關閉工作台仍會記錄。${windows ? 'Windows 可按 [START_FLEET.cmd](START_FLEET.cmd) 啟動、[STOP_FLEET.cmd](STOP_FLEET.cmd) 停止。需要登入自動啟動時，再依指南使用[選用設定工具](scripts/factory-fleet-login.ps1)。' : '執行 `./open-jcam fleet start` 啟動，以 `./open-jcam fleet stop` 停止。'}

選「生產排程」→「排程範例」，在[排程畫面](docs/demos/factory/schedule.png)比較可交貨日、插單對原工單的影響、逾期損失與淨增利潤。[生產排程指南](docs/factory-schedule.zh-TW.md)說明工單來源及確認方式。確認只會保存本機排程，不會改派 MES 或啟動機台。

選「生產排程」→「資源範例」，查看[缺料與共用資源如何影響交期](docs/demos/factory/resources.png)。在「全廠資源」設定刀具、治具、材料、人力、熱處理及檢驗產能，並登錄預計到料時間。詳見[全廠資源指南](docs/factory-resources.zh-TW.md)。

開啟[工程工作台](docs/factory-engineering.zh-TW.md)，先[核對圖面](docs/factory-drawing.zh-TW.md)，再檢視[特徵、刀具與試排刀路](docs/factory-machining.zh-TW.md)。用[機台雙生](docs/factory-twin.zh-TW.md)覆核干涉與剩料，並[比較替代方案](docs/factory-alternatives.zh-TW.md)。試排不能直接上機。離線讀取 PDF 使用 [PDF.js](THIRD-PARTY/pdfjs-dist.txt)。

依[工廠營運指南](docs/factory-business.zh-TW.md)核對[ERP 範例資料](examples/factory-erp.json)，實際接單前請先確認料號、數量及金額。

**P7 上機核對**　從「整件加工規劃」→「上機核對範例」找出刀補差異。依[核對指南](docs/factory-prove.zh-TW.md)比對[機台快照範例](examples/factory-station.json)，檢視[刀路](docs/factory-prove-paths.zh-TW.md)、[裝夾](docs/factory-prove-fixture.zh-TW.md)與[防撞範圍](docs/factory-prove-collision.zh-TW.md)。[現場掃碼與首件量測](docs/factory-prove-floor.zh-TW.md)和[實機核對紀錄](docs/factory-prove-native.zh-TW.md)只供覆核，無法啟動機台或核准加工。

**P8 辨識與防護**　先看[現場核對指南](docs/factory-watch.zh-TW.md)和[第二版機台快照範例](examples/factory-watch.json)。對照[特徵辨識](docs/factory-recognition.zh-TW.md)、[剩料邊界與控制器快移](docs/factory-rapid.zh-TW.md)及[改善建議](docs/factory-improve.zh-TW.md)，追查需要複核的工序與風險位置。僅供分析，不會控制機台。

**P9 整件自動編程**　開「整件加工規劃」→「整件編程範例」查看[整件自動編程畫面](docs/demos/factory/auto.png)。也可匯入[帶島口袋與側孔範例](docs/demos/factory/pocket.step)。依[操作指南](docs/factory-auto.zh-TW.md)核對[複合工序](docs/factory-complex.zh-TW.md)、[品質檢查](docs/factory-quality.zh-TW.md)與[工法庫及改版差異](docs/factory-reuse.zh-TW.md)。套用工法後須重算並回讀，不能直接放行加工。

已安裝 Hermes 的使用者可選擇執行 [${install}](${install}) 註冊 MCP。

Open-JCAM 免費開源。歡迎公司與員工另行簽署[進步 License 分潤協議](PROGRESS.md)，讓員工分享獲利。使用軟體無須簽署。

[線上完整說明與動畫](${online}/README.md) · [授權條款](LICENSE) · [檔案清單與 SHA-256](manifest.json)
`);
fs.writeFileSync(path.join(dir, 'README.en.md'), `# Open-JCAM ${version} offline quick start

[繁體中文](README.md)

1. Extract the entire folder. Run [${start}](${start}) here and keep the terminal open while using the workbench. You can also open the [offline page](Open-JCAM-Workbench.html) directly. STEP and IGES import require the native engine.
2. Open the [arc milling project](docs/demos/arc-plate.part.json) or the [dual-channel project](examples/xyzc-dual-turn-mill.part.json). Simulate the toolpath and inspect contacts. Validate any virtual output against the actual machine configuration.
3. Run \`${cli} simulate examples/slot.project.json\` in this folder to check the material removed from the [slot example](examples/slot.project.json).

Open **Part planning** and load the [two-sided plate](docs/demos/factory/two-side.step) to preview the stock, parallels, per-setup NC and batch estimates. Save equipment presets and locate interference in 3D. The [factory guide](docs/factory-workbench.zh-TW.md) and [planning document](docs/factory-planning.zh-TW.md) are in Traditional Chinese. Virtual review only.

Select **Profit comparison demo** to compare [two setup strategies](docs/demos/factory/strategy.png), including tool changes, flips and batch margin.

In **Batch quote**, review material prices, machine rates, tooling and fixture costs, then enter a target gross margin. See the [cost breakdown and suggested pre-tax price](docs/demos/factory/quote.png) and the [printable draft quotation](docs/demos/factory/quote-draft.html). For stock priced by weight, check the [density guide](docs/factory-materials.zh-TW.md). The sample figures are illustrative.

In **Part planning**, choose **3D shop floor demo**. Check the [clamping and locating surfaces](docs/demos/factory/guide.png), work offset, [tools](docs/demos/factory/tooling.png) and program for this setup. Enter the readings at the [indicated locations](docs/demos/factory/measure.png). Review the [flip direction](docs/demos/factory/flip.png) before checking the next setup. Stop and notify the supervisor if the orientation, revision, tools or measurements disagree. Completing this virtual exercise keeps production locked.

After completion, [import batch records](docs/factory-observations.zh-TW.md) and check the batch ID. [Compare machine time, tooling, yield and costs](docs/demos/factory/feedback.png) with the estimate. At least three comparable, reviewed batches can inform future quotes. Calibration leaves toolpaths and collision checks unchanged.

Open **Machine monitor** → **Monitor demo** offline to [review job and program matching, downtime reasons, tool changes, output and utilization](docs/demos/factory/monitor.png). Compare the [CNC snapshot XML](docs/demos/factory/cnc-current.xml) with the [MES dispatch JSON](docs/demos/factory/mes-orders.json). The [CNC and MES setup guide](docs/factory-connections.zh-TW.md) covers read-only connections, fields and data gaps in Traditional Chinese. Monitoring cannot control the machine.

Open **Shop dashboard → Dashboard demo** to see the [simulated factory](docs/demos/factory/fleet.png). Paste one URL per machine in **First-time setup** and save the downloaded configuration beside the executable. For shared agents and multiple paths see the [configuration template](examples/factory-fleet.json) and [deployment guide](docs/factory-fleet.zh-TW.md). Once started, collection continues after the workbench closes. ${windows ? 'Use [START_FLEET.cmd](START_FLEET.cmd) and [STOP_FLEET.cmd](STOP_FLEET.cmd) to start and stop the collector. The [sign-in shortcut tool](scripts/factory-fleet-login.ps1) is optional.' : 'Run `./open-jcam fleet start` to start and `./open-jcam fleet stop` to stop.'}

Open **Production schedule → Schedule demo** to [compare delivery dates](docs/demos/factory/schedule.png), delays to existing orders, late penalties and incremental profit for a rush order. The [scheduling guide](docs/factory-schedule.zh-TW.md) covers order sources and confirmation in Traditional Chinese. Confirmation saves a local plan. It cannot reassign MES jobs or start a machine.

Open **Production schedule → Resource demo** to see [how shortages and shared resources affect delivery](docs/demos/factory/resources.png). In **Shop resources**, enter available tools, fixtures, material, staffing, heat treatment and inspection capacity, plus expected deliveries. See the [shop resources guide](docs/factory-resources.zh-TW.md) in Traditional Chinese.

In the [engineering workbench](docs/factory-engineering.zh-TW.md), [review drawings](docs/factory-drawing.zh-TW.md), inspect [features, tools and trial paths](docs/factory-machining.zh-TW.md), check interference and remaining stock in the [machine twin](docs/factory-twin.zh-TW.md), and [compare alternatives](docs/factory-alternatives.zh-TW.md). Trial paths are for virtual review only. Offline PDF reading uses [PDF.js](THIRD-PARTY/pdfjs-dist.txt).

Review the [ERP sample](examples/factory-erp.json) with the [shop operations guide](docs/factory-business.zh-TW.md). Confirm part numbers, quantities and amounts before accepting an order.

**P7 machine preflight** · Open **Part planning → Preflight demo** to find a tool offset mismatch. Follow the [preflight guide](docs/factory-prove.zh-TW.md) to compare a [station snapshot](examples/factory-station.json), [toolpaths](docs/factory-prove-paths.zh-TW.md), [fixtures](docs/factory-prove-fixture.zh-TW.md) and [collision coverage](docs/factory-prove-collision.zh-TW.md). [Step scans and first-piece measurements](docs/factory-prove-floor.zh-TW.md) and [station records](docs/factory-prove-native.zh-TW.md) support review only. They cannot start or authorize machining.

**P8 recognition and safeguards** · Start with the [shop-floor review guide](docs/factory-watch.zh-TW.md) and [version 2 station example](examples/factory-watch.json). Check [feature recognition](docs/factory-recognition.zh-TW.md), [stock boundaries and rapid motion](docs/factory-rapid.zh-TW.md) and [improvement suggestions](docs/factory-improve.zh-TW.md) to identify operations that need review. These checks cannot control a machine.

**P9 Whole-part CAM** · Open **Part planning → Whole-part CAM demo** for a [preview](docs/demos/factory/auto.png) or import the [pocket with an island and side bore](docs/demos/factory/pocket.step). Follow the [workflow guide](docs/factory-auto.zh-TW.md) to review [complex operations](docs/factory-complex.zh-TW.md), [quality checks](docs/factory-quality.zh-TW.md) and [saved methods and revision changes](docs/factory-reuse.zh-TW.md). Recalculate and verify after applying a method. This workflow cannot authorize machining.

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
