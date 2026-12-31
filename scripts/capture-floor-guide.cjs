'use strict';
// Capture real shop-floor rehearsal states from a built workbench.
// From the repository root, run node scripts/capture-floor-guide.cjs.
// Requires Playwright Chromium (or CHROMIUM) and FFmpeg on PATH.
const {execFileSync}=require('node:child_process');
const {pathToFileURL}=require('node:url');
const h=require('../tests/browser/harness.cjs');
const {fs,path}=h;

async function record(browser,cleanup,locale){
  const english=locale==='en';
  const dir=h.tempDir('open-jcam-floor-');
  cleanup(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const dest=path.join(h.ROOT,'docs','demos');
  const page=await h.newPage(browser,{viewport:{width:1460,height:1170},reducedMotion:'no-preference'});
  page.setDefaultTimeout(120000);
  await page.goto(pathToFileURL(path.join(h.ROOT,'dist','Open-JCAM-Setup.html')).href);
  await page.locator('#ui-language').selectOption(locale);
  const d=page.locator('.factory-dialog'),body=d.locator('.fac-body'),view=d.locator('.fac-view');
  const field=k=>d.locator('[data-field="'+k+'"]');
  const action=k=>d.locator('[data-floor-action="'+k+'"]');
  const ready=async()=>{
    await page.waitForFunction(()=>!document.querySelector('.fac-body')?.inert);
    if(await d.locator('output').evaluate(n=>n.classList.contains('bad')))
      throw Error(await d.locator('output').textContent());
  };
  async function click(control){
    await (typeof control==='string'?d.locator(control):control).click();
    await ready();
  }
  const next=()=>click(action('next'));
  const stage=async name=>{
    await d.locator('[data-floor="'+name+'"]').waitFor();
    await view.locator('canvas').first().waitFor();
    h.assert(await view.getAttribute('data-guide')===name,'Missing guide '+name);
  };
  await page.locator('[data-factory=open]').click();
  await ready();
  await click('[data-factory=floor]');
  await stage('fixture');
  const sheet=await h.download(page,()=>action('sheet').click());
  await ready();
  const tokens=sheet.toString().match(/JC1\|[a-f0-9]{12}\|[AB]\|A\|[a-f0-9]{12}/g);
  h.assert(tokens?.length===2,'Expected both demo setup tokens');
  const clip=await body.boundingBox(),frames=[];
  async function capture(kind,duration,still){
    await stage(kind);
    await page.mouse.move(0,0);
    await d.locator('.fac-panel').evaluate(n=>{n.scrollTop=0;});
    const name='frame-'+frames.length+'.png';
    const target=path.join(dir,name);
    await page.screenshot({path:target,clip,caret:'hide'});
    if(duration)frames.push({name,duration});
    if(still)fs.copyFileSync(target,path.join(dest,still));
  }
  await capture('fixture',2.4);
  await click('[data-face=A]');
  await field('scan').fill(tokens[0]);
  await next();
  await capture('zero',1.7);
  await click('[data-wcs="54"]');
  for(const slot of [1,2,3,4,5,6]){
    if([1,3,6].includes(slot))await capture('tool',1.2);
    await click('[data-slot="'+slot+'"]');
  }
  await capture('program',1.8);
  await next();
  await field('actual').fill('8');
  await field('threads').check();
  await capture('measure',1.8);
  await click(action('finish'));
  await stage('flip');
  await h.expect(view).toHaveAttribute('data-guide-flip','done',{timeout:30000});

  // Step the app's own requestAnimationFrame animation at reproducible times.
  // Capture the rotating model and moving shadows, with no image interpolation.
  const epoch=Date.now();
  await page.clock.install({time:new Date(epoch)});
  await page.clock.pauseAt(new Date(epoch+3000));
  await action('replay').evaluate(button=>button.click());
  await h.expect(view).toHaveAttribute('data-guide-flip','turning');
  await capture('flip',.72);
  for(let i=1;i<=20;i++){
    await page.clock.fastForward(80);
    await capture('flip',i===20?1.84:.08,i===20&&english?'floor-guide.en.png':null);
  }
  await h.expect(view).toHaveAttribute('data-guide-flip','done');
  await page.clock.resume();
  await click('[data-face=B]');
  await capture('fixture',1.4);
  await field('scan').fill(tokens[1]);
  await next();
  await click('[data-wcs="55"]');
  for(const slot of [1,7,8]){
    if(slot===8)await capture('tool',1.2);
    await click('[data-slot="'+slot+'"]');
  }
  await next();
  await click(action('expand'));
  await field('actual').fill('10');
  await capture('measure',1.0);
  await click(action('nextPoint'));
  await field('actual').fill('10.01');
  await capture('measure',2.2,english?null:'floor-guide.png');
  await page.close();
  h.assert(!page.errors.length,page.errors.join('\n'));
  const playlist=frames.map(f=>"file '"+f.name+"'\nduration "+f.duration+"\n").join('')+
    "file '"+frames.at(-1).name+"'\n";
  fs.writeFileSync(path.join(dir,'frames.ffconcat'),playlist);
  const gif=path.join(dest,english?'floor-guide.gif':'floor-guide.zh-TW.gif');
  execFileSync('ffmpeg',['-y','-loglevel','error','-f','concat','-i','frames.ffconcat',
    '-filter_complex','scale=1120:-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle',
    '-fps_mode','vfr','-loop','0',gif],{cwd:dir,stdio:'inherit'});
  console.log(locale+' captured '+frames.length+' states, '+fs.statSync(gif).size+' bytes.');
}

h.run(async({cleanup})=>{
  const browser=await h.launch();
  cleanup(()=>browser.close());
  for(const locale of ['zh-TW','en']){
    if(process.argv.length===2||process.argv.slice(2).includes(locale))await record(browser,cleanup,locale);
  }
});
