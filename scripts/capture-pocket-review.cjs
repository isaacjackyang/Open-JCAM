// Run after building the desktop engine and offline page. No live shop data.
'use strict';
const h = require('../tests/browser/harness.cjs');
const out = h.path.resolve(__dirname, '../docs/demos');
h.run(async ({ cleanup }) => {
  const dir = h.tempDir('open-jcam-pocket-readme-');
  cleanup(() => h.fs.rmSync(dir, { recursive: true, force: true }));
  const server = await h.serve(dir, { OPEN_JCAM_FLEET_CONFIG: h.path.join(dir, 'off.json') });
  cleanup(server.close);
  const browser = await h.launch();
  cleanup(() => browser.close());
  for (const locale of ['zh-TW', 'en']) {
    const page = await h.newPage(browser, {viewport: {width: 1312, height: 1000}});
    page.setDefaultTimeout(240000);
    await page.goto(server.url);
    await page.selectOption('#ui-language', locale);
    await page.locator('[data-factory=open]').click();
    await page.locator('[data-factory=auto]').click();
    const desk = page.locator('.fa-desk');
    const action = id => desk.locator('[data-auto="' + id + '"]');
    await action('input').setInputFiles(h.path.join(out, 'factory', 'pocket.step'));
    await action('programs').waitFor({timeout: 360000});
    await h.expect(action('ops')).toContainText('poly_profile');
    await h.expect(action('programs').locator('tbody tr')).toHaveCount(2);
    const shot = async (name, last) => {
      await page.mouse.move(0, 0);
      await page.evaluate(() => document.fonts.ready);
      const box = await desk.boundingBox(), tail = await last.boundingBox();
      const clip = {x: box.x, y: box.y, width: box.width,
        height: Math.min(tail.y + tail.height - box.y + 12, box.height)};
      const path = h.path.join(out, 'pocket-' + name + (locale === 'en' ? '.en' : '') + '.png');
      await page.screenshot({path, clip, animations: 'disabled'});
      console.log(path);
    };
    await shot('setup', desk.locator('.fa-grid'));
    await action('compare').click();
    await action('strategies').waitFor();
    console.log(await action('strategies').innerText());
    await shot('routes', desk.locator('.fp-card').first());
    h.assert(!page.errors.length, page.errors.join('\n'));
    await page.close();
  }
});
