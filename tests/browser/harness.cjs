// Shared pieces of the workbench browser tests: the native host, a static server for the
// offline page, fixtures and a Chromium launcher. Node and Playwright only; no Python.
'use strict';
const { chromium, expect } = require('playwright/test');
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const ENGINE = process.env.OPEN_JCAM_ENGINE
  || path.join(ROOT, 'rust', 'target', 'release', process.platform === 'win32' ? 'open-jcam.exe' : 'open-jcam');

const readJson = (file) => JSON.parse(fs.readFileSync(path.resolve(ROOT, file), 'utf8'));
const fixture = (name) => readJson(path.join('examples', name));
/** The catalog example job of a machining method. */
const example = (method) => readJson(path.join('acceptance', 'inputs', 'methods', `${method}.job.json`));
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

function tempDir(prefix = 'open-jcam-browser-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Runs `open-jcam <args>` with JSON on stdin; resolves the parsed stdout or rejects with stderr. */
function engine(args, input, env = {}) {
  const out = childProcess.spawnSync(ENGINE, args, {
    cwd: ROOT, input: input === undefined ? undefined : JSON.stringify(input),
    env: { ...process.env, ...env }, maxBuffer: 1 << 30, encoding: 'utf8',
  });
  if (out.status !== 0) throw new Error(out.stderr.trim() || `open-jcam ${args.join(' ')} failed`);
  return JSON.parse(out.stdout);
}

/** `open-jcam serve --no-browser` in a data folder; resolves { url, process, close }. */
function serve(dataDir, env = {}) {
  return new Promise((resolve, reject) => {
    const proc = childProcess.spawn(ENGINE, ['serve', '--no-browser'], {
      cwd: ROOT, env: { ...process.env, OPEN_JCAM_DATA_DIR: dataDir, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let buffer = '';
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d; });
    proc.stdout.on('data', (d) => {
      buffer += d;
      const line = buffer.split('\n')[0];
      if (buffer.includes('\n') && line.startsWith('http')) {
        resolve({
          url: line.trim(), process: proc,
          close: () => new Promise((done) => {
            if (proc.exitCode !== null) return done();
            proc.once('exit', () => done());
            proc.kill();
          }),
        });
      }
    });
    proc.once('exit', (code) => reject(new Error(`open-jcam serve exited (${code}): ${stderr}`)));
  });
}

/** A static server for a folder (default dist/, the offline page); resolves { url, close }. */
function staticServer(dir = path.join(ROOT, 'dist')) {
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json',
    '.css': 'text/css', '.wasm': 'application/wasm', '.svg': 'image/svg+xml' };
  const server = http.createServer((req, res) => {
    const file = path.join(dir, decodeURIComponent(new URL(req.url, 'http://x').pathname));
    if (!file.startsWith(dir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((done) => server.close(() => done())),
  })));
}

async function launch() {
  return chromium.launch({ executablePath: process.env.CHROMIUM || undefined, args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
}

/** A page that collects uncaught page errors in page.errors. */
async function newPage(browser, options = {}) {
  const page = await browser.newPage(options);
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(String(e)));
  return page;
}

/** Clicks a header workflow stage: 設定, 刀具, 工序, 模擬 or 輸出 (or their translations). */
function stage(page, name) {
  return page.locator("#workspace .ws-flow").getByRole("button", { name, exact: true }).click();
}

/** Opens a page from the header menu of machine resources and advanced tools. */
async function menu(page, name) {
  const more = page.locator("#workspace .ws-more");
  if (!(await more.evaluate((d) => d.open))) await more.locator("summary").click();
  await more.getByRole("button", { name, exact: true }).click();
}

/** Clicks the control that starts a download; resolves the downloaded bytes. */
async function download(page, click) {
  const [item] = await Promise.all([page.waitForEvent('download'), click()]);
  return fs.readFileSync(await item.path());
}

/** A file payload for setInputFiles. */
function file(name, data, mimeType = 'application/octet-stream') {
  return { name, mimeType, buffer: Buffer.isBuffer(data) ? data : Buffer.from(typeof data === 'string' ? data : JSON.stringify(data)) };
}

function assert(condition, message) {
  if (!condition) throw new Error(message || 'assertion failed');
}

/** Report completion only after the body and all registered cleanups have returned. */
async function run(main) {
  const cleanups = [];
  const context = { cleanup: (f) => cleanups.push(f) };
  // A pending Promise alone cannot keep Node alive if the browser disappears.
  // This guard also covers tests launched directly without run.cjs.
  const incomplete = () => {
    console.error('Browser test exited before its body and cleanup completed');
    process.exitCode = 1;
  };
  process.once('exit', incomplete);
  let message;
  try {
    message = await main(context);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
  for (const f of cleanups.reverse()) {
    try { await f(); } catch (error) { console.error(error); process.exitCode = 1; }
  }
  process.removeListener('exit', incomplete);
  if (process.exitCode) return;
  if (message) console.log(message);
  if (process.env.OPEN_JCAM_TEST_COMPLETION === '1') fs.writeSync(3, 'complete');
}

module.exports = {
  ROOT, ENGINE, expect, fixture, example, readJson, sha256, tempDir, engine, serve, staticServer, launch, newPage,
  download, file, assert, run, fs, path, stage, menu,
};
