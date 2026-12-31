'use strict';
const h=require('./harness.cjs');
const {expect}=h;
h.run(async({cleanup})=>{
  const browser=await h.launch();cleanup(()=>browser.close());
  let url=require('url').pathToFileURL(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html')).href;
  if(process.env.OPEN_JCAM_GUIDE_NATIVE){
    const dir=h.tempDir();cleanup(()=>h.fs.rmSync(dir,{recursive:true,force:true}));
    const server=await h.serve(dir);cleanup(()=>server.close());url=server.url;
  }
  const page=await h.newPage(browser,{viewport:{width:1520,height:1040}});
  page.setDefaultTimeout(24000);
  await page.goto(url);
  const d=page.locator('.factory-dialog'),view=d.locator('.fac-view');
  const wait=async()=>{
    await page.waitForFunction(()=>!document.querySelector('.fac-body').inert,null,{timeout:90000});
    if(await d.locator('output').evaluate(n=>n.classList.contains('bad')))throw Error(await d.locator('output').textContent());
  };
  const action=k=>d.locator('[data-floor-action="'+k+'"]');
  const field=k=>d.locator('[data-field="'+k+'"]');
  const click=async q=>{await (typeof q==="string"?d.locator(q):q).click();await wait();};
  const next=()=>click(action('next'));
  const stage=async kind=>{
    await expect(d.locator('[data-floor]')).toHaveAttribute('data-floor',kind);
    await expect(view).toHaveAttribute('data-guide',kind==="done"?"measure":kind);
  };
  const fail=async kind=>{
    await expect(d.locator('[data-floor-stop]')).toHaveAttribute('data-floor-stop',kind);
    await expect(d.locator('[data-floor-stop]')).toContainText('停止並通知負責人');
    await stage(kind);
  };
  const save=async()=>{
    const bytes=await h.download(page,()=>d.getByRole('button',{name:'儲存工單草稿'}).click());
    await wait();return JSON.parse(bytes);
  };
  const capture=async name=>{
    if(process.env.OPEN_JCAM_GUARD_CAPTURE)
      await d.screenshot({path:h.path.join(process.env.OPEN_JCAM_GUARD_CAPTURE,name+'.png')});
  };
  await page.locator('[data-factory=open]').click();await wait();
  await click('[data-factory=floor]');
  await stage('fixture');
  await expect(view).toHaveAttribute('data-bodies','5');
  await expect(d.locator('.fac-guide-action')).toContainText('100 × 5 × 37');
  await capture('guide');
  const bytes=await h.download(page,()=>action('sheet').click());await wait();
  const tokens=bytes.toString().match(/JC1\|[a-f0-9]{12}\|[AB]\|A\|[a-f0-9]{12}/g);
  expect(tokens.length).toBe(2);
  if(process.env.OPEN_JCAM_GUARD_CAPTURE)
    h.fs.writeFileSync(h.path.join(process.env.OPEN_JCAM_GUARD_CAPTURE,'guide-sheets.html'),bytes);
  const initial=await save();
  expect(initial.report.release.allowed).toBe(false);
  expect(initial.report.floor.can_advance).toBe(false);
  expect(initial.measurements.map(m=>m.side)).toEqual(['A','B']);
  await click('[data-face=B]');await fail('fixture');
  await click(action('pause'));
  await expect(d.locator('[data-floor=blocked]')).toBeVisible();
  await expect(action('next')).toHaveCount(0);
  const paused=await save();
  expect(paused.report.floor.rows[0].safety).toContain('paused');
  expect(paused.report.floor.can_advance).toBe(false);
  await click(action('resume'));await stage('fixture');
  await click('[data-face=A]');await field('rev').fill('old');await next();await fail('fixture');
  await field('scan').fill(tokens[1]);await next();await fail('fixture');
  await field('scan').fill('');await field('rev').fill('A');await next();
  await stage('zero');await click('[data-wcs="55"]');await fail('zero');
  await click('[data-wcs="54"]');await stage('tool');
  await click('[data-slot="2"]');await fail('tool');
  await click('[data-slot="1"]');await capture('tooling');
  for(const n of [2,3,4,5,6]){
    await expect(view).toHaveAttribute('data-guide-tool','T'+n);
    await click('[data-slot="'+n+'"]');
  }
  await stage('program');
  await field('code').fill('bad');await next();await fail('program');
  const file=d.locator('.fac-guide-action input[type=file]');
  await file.setInputFiles(h.file('other.nc',initial.programs[1].nc));await wait();await fail('program');
  await file.setInputFiles({name:'preview.txt',mimeType:'text/plain',buffer:Buffer.from('(VIRTUAL PREVIEW ONLY - DO NOT RUN)\n'+initial.programs[0].nc)});
  await wait();
  await stage('measure');
  await expect(field('nominal')).toHaveValue('8');
  await expect(view).toHaveAttribute('data-guide-count','1');
  await field('actual').fill('8.05');await click(action('finish'));await fail('measure');
  await expect(field('max')).toHaveJSProperty('readOnly',true);
  await field('actual').fill('8');await click(action('finish'));await fail('measure');
  await field('threads').check();await click(action('finish'));await stage('flip');
  await expect(view).toHaveAttribute('data-side','B');
  await expect(view).toHaveAttribute('data-guide-from','A');
  await expect(view).toHaveAttribute('data-guide-flip','done');
  await capture('flip');
  await click(action('replay'));await expect(view).toHaveAttribute('data-guide-flip','done');
  await click('[data-face=A]');await fail('flip');
  await click('[data-face=B]');await stage('fixture');
  const mid=await save();
  expect(mid.report.floor.rows[0].complete).toBe(true);
  expect(mid.report.floor.rows[1].complete).toBe(false);
  expect(mid.measurements[1].actual).toBeNull();
  await field('scan').fill(tokens[1]);await next();await stage('zero');
  await click('[data-wcs="55"]');
  for(const n of [1,7,8])await click('[data-slot="'+n+'"]');
  await stage('program');await expect(field('code')).toHaveCount(0);
  await next();await stage('measure');
  await expect(field('nominal')).toHaveValue('10');
  await expect(field('actual')).toHaveValue('');
  await click(action('expand'));
  await expect(view).toHaveAttribute('data-guide-count','2');
  await field('actual').fill('10');await click(action('nextPoint'));
  await expect(view).toHaveAttribute('data-guide-index','1');
  await field('actual').fill('10.01');await capture('measure');
  await click(action('finish'));await stage('done');
  const done=await save();
  expect(done.events.length).toBe(11);
  expect(done.report.floor.can_advance).toBe(true);
  expect(done.report.inspection.status).toBe('pass');
  expect(done.report.release.allowed).toBe(false);
  expect(done.report.snapshot_sha256).toBe(initial.report.snapshot_sha256);
  await click(action('back'));await stage('fixture');
  const reset=await save();
  expect(reset.report.floor.can_advance).toBe(false);
  expect(reset.measurements.every(m=>m.actual==null)).toBe(true);
  expect(reset.floor.entries.B).toBeUndefined();
  await click('[data-stage="0"]');
  await field('revision').fill('B');await click('[data-stage="3"]');
  await expect(d.locator('[data-floor]')).toHaveCount(0);
  // Keep locations on revalidation, never carry a reading or a tolerance
  // from a different drawing revision into an actual part.
  const result=await page.evaluate(()=>{
    const setup={id:"B",groups:[{no:"H1",rule:{kind:"drill"},holes:[{id:"b",x:8,y:5,top:0,dia:6}]}]};
    const s={plans:[{setups:[setup]}],choice:0,measurements:[],meta:{revision:"1"},cad:{sha256:"abc"}};
    factoryFloorPrepare(s);
    const first=s.measurements[0];
    if(first.min!=null||first.max!=null)throw Error("Limits must be blank on new work");
    Object.assign(first,{min:5.9,max:6.1,actual:6});
    s.measurements.push({id:"B · M2",side:"B",manual:true,location:"P2",nominal:8,min:7,max:9,actual:8});
    s.floor=null;factoryFloorPrepare(s);
    const current=structuredClone(s.measurements);
    s.floor=null;s.meta.revision="2";factoryFloorPrepare(s);
    return {current,changed:s.measurements};
  });
  expect(result.current[0]).toMatchObject({min:5.9,max:6.1,actual:null});
  expect(result.current[1]).toMatchObject({location:'P2',nominal:8,min:7,max:9,actual:null});
  expect(result.changed.every(m=>m.min==null&&m.max==null&&m.actual==null)).toBe(true);
  expect(page.errors).toEqual([]);
});
