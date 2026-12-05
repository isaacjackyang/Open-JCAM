// Refine a CAD model by reading its registered exchange asset in the workbench.
'use strict';
const h = require('./harness.cjs');
const { expect } = h;

h.run(async ({ cleanup }) => {
  const data = h.tempDir();
  cleanup(() => h.fs.rmSync(data, { recursive: true, force: true }));
  const env = { OPEN_JCAM_DATA_DIR: data };
  const digest = h.engine(['asset-put', h.path.join(h.ROOT, 'examples/sloped-plate.step')], undefined, env).sha256;
  const cad = { ...h.fixture('sloped-plate.part.json').cad, source: 'stored-plate.step', exchange_asset_sha256: digest };
  delete cad.exchange_base64;
  const host = await h.serve(data);
  cleanup(host.close);
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser);
  await page.goto(host.url);
  await page.locator('#file').setInputFiles(h.file('stored-plate.cad.json', cad, 'application/json'));
  await expect(page.getByRole('heading', { name: 'stored-plate.step' })).toBeVisible();
  await page.getByLabel('曲面離散弦差 mm').fill('0.08');
  // The first test of a run starts a cold Chromium; if the button never appears, say what the page
  // shows (the native host's meta tag, the opened model and the visible text) instead of a bare timeout.
  const remesh = page.getByRole('button', { name: '依弦差重新讀取曲面' });
  try {
    await remesh.waitFor({ timeout: 60000 });
  } catch (error) {
    const state = await page.evaluate(() => ({
      meta: !!document.querySelector('meta[name="axiscam-step"]'),
      cad: typeof cadModel === 'object' && cadModel
        ? { kind: cadModel.kind, source: cadModel.source, asset: cadModel.exchange_asset_sha256, inline: 'exchange_base64' in cadModel }
        : null,
      text: document.body.innerText.slice(0, 1500),
    }));
    throw new Error(`${error.message}\n${JSON.stringify(state, null, 1)}`);
  }
  await remesh.click();
  await expect(page.getByText('匯入弦差 0.08 mm', { exact: false })).toBeVisible({ timeout: 30000 });
  const updated = await page.evaluate('cadModel');
  h.assert(updated.exchange_asset_sha256 === digest, 'the refined model keeps the stored exchange file');
  h.assert(!('exchange_base64' in updated), 'no inline exchange bytes');
  h.assert(!page.errors.length, page.errors.join('\n'));
  return 'Stored exchange asset re-read at a finer chord tolerance.';
});
