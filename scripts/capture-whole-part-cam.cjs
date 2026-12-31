// Record the live two-sided example using the workbench's own camera.
// Prerequisites: npm run build, Playwright Chromium and ffmpeg on PATH.
// Run from the repository root with node scripts/capture-whole-part-cam.cjs.
'use strict';
const {execFileSync} = require('node:child_process');
const h = require('../tests/browser/harness.cjs');
const {fs, path, expect} = h;
const demo = file => path.join(h.ROOT, 'docs', 'demos', 'whole-part-cam' + file);
const frame = n => 'orbit-' + String(n).padStart(3,'0') + '.png';

h.run(async ({cleanup}) => {
  const temp = h.tempDir('open-jcam-orbit-');
  cleanup(() => fs.rmSync(temp, {recursive:true, force:true}));
  const host = await h.staticServer();
  cleanup(host.close);
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, {viewport:{width:1184,height:1020}, deviceScaleFactor:1});
  page.setDefaultTimeout(180000);
  const desk = page.locator('.fa-desk');
  const action = key => desk.locator('[data-auto="' + key + '"]');
  const canvas = desk.locator('.fa-scene canvas').first();
  const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const frames = [];
  let clip;
  async function open(language) {
    await page.goto(host.url + '/Open-JCAM-Setup.html');
    await page.locator('#ui-language').selectOption(language);
    await page.locator('[data-factory=open]').click();
    await page.locator('[data-factory=auto-demo]').click();
    await expect(desk).toHaveAttribute('data-status', 'blocked', {timeout:180000});
    await expect(action('programs').locator('tbody tr')).toHaveCount(2);
    await expect(action('ops').locator('tbody tr')).toHaveCount(11);
    await expect(desk).toContainText('NC 77');
    await canvas.waitFor();
    await page.mouse.move(0,0);
    await settle();
    const box = await desk.boundingBox(), grid = await desk.locator('.fa-grid').boundingBox();
    const bottom = Math.ceil(grid.y + grid.height) + 8;
    h.assert(bottom < box.y + box.height, 'Whole-part view overflowed the capture area');
    clip = {x:Math.ceil(box.x), y:Math.ceil(box.y), width:Math.floor(box.width)-1, height:bottom-Math.ceil(box.y)};
    await page.screenshot({clip, path:demo(language === 'en' ? '.en.png' : '.png')});
    console.log(language, clip);
  }
  async function snapshot(hold=1) {
    const name = frame(frames.length);
    await page.screenshot({clip, path:path.join(temp,name)});
    frames.push({name,hold});
  }
  async function orbit(direction) {
    const box = await canvas.boundingBox(), x=box.x + box.width*.53, y=box.y + box.height*.46;
    await snapshot(10);
    await page.mouse.move(x,y);
    await page.mouse.down();
    for (let i=1;i<=17;i++) {
      const u = (1-Math.cos(i*Math.PI/17))/2;
      await page.mouse.move(x+box.height*direction*.155*u, y+box.height*.056*Math.sin(u*Math.PI));
      await snapshot(i === 17 ? 8 : 1);
    }
    await page.mouse.up();
    await page.mouse.move(0,0);
  }

  // Capture both localizations by default, or pass --en / --zh for one.
  const languages = process.argv.includes('--en') ? ['en'] :
    process.argv.includes('--zh') ? ['zh-TW'] : ['zh-TW','en'];
  for (const language of languages) {
    frames.length=0;
    const output=demo(language==='en'?'.en.gif':'.gif');
    await open(language);
    await orbit(1);
    await action('face-B').click();
    await canvas.waitFor();
    await page.mouse.move(0,0);
    await settle();
    await orbit(-1);
    h.assert(new Set(frames.map(({name}) => h.sha256(fs.readFileSync(path.join(temp,name))))).size >= 30, 'The WebGL camera did not orbit');
    const list = frames.flatMap(({name,hold}) => Array(hold).fill("file '" + name + "'\nduration 0.12"));
    fs.writeFileSync(path.join(temp,'frames.ffconcat'), list.join('\n')+'\n');
    execFileSync('ffmpeg', ['-hide_banner','-loglevel','error','-y','-f','concat','-i','frames.ffconcat',
      '-filter_complex','fps=25/3,split[a][b];[a]palettegen[pal];[b][pal]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle',
      '-loop','0', output], {cwd:temp});
    console.log('GIF bytes', fs.statSync(output).size);
  }
  h.assert(!page.errors.length, page.errors.join('\n'));
});
