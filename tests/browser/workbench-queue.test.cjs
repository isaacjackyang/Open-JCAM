// Exercise queue admission, cancellation and child cleanup on the real loopback host.
'use strict';
const h = require('./harness.cjs');
const http = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');

h.run(async ({ cleanup }) => {
  const data = h.tempDir();
  cleanup(() => h.fs.rmSync(data, {recursive: true, force: true}));
  const host = await h.serve(data, {TEMP: data, TMP: data, TMPDIR: data});
  cleanup(host.close);
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser);
  await page.goto(host.url);
  const token = await page.locator('meta[name="axiscam-step"]').getAttribute('content');
  const headers = id => ({Origin: new URL(host.url).origin, 'X-AxisCAM-Key': token, 'X-AxisCAM-Job': id});
  const post = (path, id, body, extra) => fetch(new URL(path, host.url), {
    method: 'POST', headers: {...headers(id), ...extra}, body, signal: AbortSignal.timeout(10000)
  });
  const cancel = async id => (await (await post('/cancel', id)).json()).cancelled;
  // Occupy both running slots with partial uploads instead of timing CPU-bound jobs.
  for (const id of ['one', 'two']) {
    const req = http.request(new URL('/native', host.url), {
      method: 'POST', headers: {...headers(id), 'Content-Length': 100}
    });
    cleanup(() => req.destroy());
    req.on('error', () => {});
    await new Promise(resolve => req.write('{', resolve));
  }
  await delay(100);
  await page.evaluate(() => {
    window.queued = nativeCall('plan', {cad: {mesh: {cache: true}}}).then(() => 'unexpected', e => e.name);
  });
  const cancelled = page.waitForResponse(r => r.url().endsWith('/cancel'));
  await page.locator('.progress-tray .tray-row button').click({timeout: 5000});
  h.assert(await page.evaluate(() => window.queued) === 'AbortError', 'user cancelled nativeCall');
  h.assert((await cancelled).ok(), 'host acknowledged cancellation');
  await h.expect(page.locator('.progress-tray')).toHaveCount(0);
  const task = JSON.stringify({command: 'plan', project: h.fixture('arc.part.json')});
  const waiting = Array.from({length: 6}, (_, i) => post('/native', 'q' + i, task).catch(() => null));
  await delay(150);
  h.assert((await post('/native', 'extra', task)).status === 503, 'bounded waiting queue');
  const save = await post('/project-revision', '', JSON.stringify({
    project_id: 'while-busy', expected_revision: 0, project: h.fixture('arc.part.json')
  }));
  h.assert(save.ok && (await save.json()).revision === 1, 'lightweight revision save bypasses the queue');
  h.assert((await post('/cancel', 'one', null, {'X-AxisCAM-Key': 'wrong'})).status === 403, 'cancel requires session key');
  h.assert(await cancel('one') && await cancel('two'), 'active uploads cancelled');
  for (const response of await Promise.all(waiting)) {
    h.assert(response?.ok, 'queued jobs resume');
    h.assert(response.headers.get('transfer-encoding') === 'chunked', 'native result has an explicit end');
    const rows = (await response.text()).trimEnd().split('\n').map(line => JSON.parse(line));
    h.assert(rows.at(-1).value && rows.filter(row => 'value' in row).length === 1, 'one complete final result');
  }
  // First progress is sent only once the native engine child is running.
  const model = h.fs.readFileSync(h.path.join(h.ROOT, 'examples/TEST.stl'));
  const stl = await post('/stl', 'import', model, {'X-AxisCAM-Progress': '1'});
  h.assert(stl.headers.get('transfer-encoding') === 'chunked', 'import also uses framed progress');
  const reader = stl.body.getReader();
  const first = await reader.read();
  h.assert(!first.done && new TextDecoder().decode(first.value).includes('progress'), 'live child progress');
  h.assert(await cancel('import'), 'running import cancelled');
  await reader.cancel().catch(() => {});
  const scratch = () => h.fs.readdirSync(data).filter(name => /^open-jcam-(run|stl)-/.test(name));
  for (let i = 0; i < 100 && scratch().length; i++) await delay(30);
  h.assert(!scratch().length, 'child process released scratch directories');
  h.assert(!(await cancel('import')), 'finished job no longer registered');
  h.assert(!page.errors.length, page.errors.join('\n'));
  return 'Heavy jobs bounded, revision saves responsive, queued and running cancellation verified.';
});
