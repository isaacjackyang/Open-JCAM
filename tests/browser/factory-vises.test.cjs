'use strict';
const h=require('./harness.cjs');
const {expect}=h;
h.run(async({cleanup})=>{
  const dir=h.tempDir();
  cleanup(()=>h.fs.rmSync(dir,{recursive:true,force:true}));
  const server=await h.serve(dir);cleanup(()=>server.close());
  const browser=await h.launch();cleanup(()=>browser.close());
  const page=await h.newPage(browser,{viewport:{width:1520,height:1000}});
  page.setDefaultTimeout(30000);
  const d=page.locator('.factory-dialog'),blank=d.locator('[data-factory=blank]');
  const picker=blank.locator('[data-factory=vise]'),step=blank.locator('[data-factory=vise-step]');
  const equipment=k=>d.locator('[data-equipment="'+k+'"]');
  const field=k=>d.locator('[data-field="'+k+'"]');
  const wait=async()=>{
    await page.waitForFunction(()=>document.querySelector('.fac-body')?.inert===false);
    if(await d.locator('output').evaluate(n=>n.classList.contains('bad')))throw Error(await d.locator('output').textContent());
  };
  const open=async()=>{
    await page.goto(server.url);
    await page.locator('[data-factory=open]').click();await wait();
    await d.locator('.fac-head input[type=file]').setInputFiles(h.path.join(h.ROOT,'docs/demos/factory/two-side.cad.json'));
    await wait();
  };
  await open();
  await expect(picker).toHaveValue('');
  await expect(step).toBeHidden();
  await blank.locator('summary').click();
  await field('pairs').fill('100×5×50,100×5×55');
  const catalog=h.readJson('data/factory-vises.json');
  for(const p of catalog.filter(v=>v.id.startsWith('alq-'))){
    await picker.selectOption(p.id);
    const view=d.locator('.fac-view');
    await expect(view).toHaveAttribute('data-bodies','6');
    if(await view.getAttribute('data-view')==='webgl')await expect(view).toHaveAttribute('data-vise',p.id);
    await expect(blank).toContainText(p.model);
    await expect(blank.locator('.fac-metrics')).toContainText('100 × 5 × '+(p.mm.M-3));
    for(const [k,n] of Object.entries({jawWidth:p.mm.C,jawHeight:p.mm.M,opening:p.mm.O,jaw_depth_mm:p.mm.J,base_thickness_mm:p.mm.H}))
      await expect(field(k)).toHaveValue(String(n));
    const bytes=await h.download(page,()=>step.click());await wait();
    expect(h.sha256(bytes)).toBe(h.sha256(h.fs.readFileSync(h.path.join(h.ROOT,'data/vises',p.file))));
  }
  await picker.selectOption('alq-160g-hv');
  await blank.getByRole('button',{name:'記住這組虎鉗與墊塊'}).click();await wait();
  await open();
  await expect(picker).toHaveValue('alq-160g-hv');
  await expect(field('pairs')).toHaveValue('100×5×50,100×5×55');
  await equipment('manage').click();
  await equipment('guard').click();
  await field('jaw_type').selectOption('soft');
  await expect(picker).toHaveValue('');
  await expect(step).toBeHidden();
  await picker.selectOption('alq-200g-hv');
  await expect(field('jaw_type')).toHaveValue('hard');
  const profile=JSON.parse((await h.download(page,()=>equipment('export').click())).toString());
  await wait();
  expect(profile.vise).toEqual({jawHeight:58,jawWidth:199.5,opening:367.5,assumed:false,pairs:'100×5×50,100×5×55'});
  await equipment('save').click();await wait();
  await open();
  await expect(picker).toHaveValue('alq-200g-hv');
  await equipment('active').selectOption('');await wait();
  await expect(picker).toHaveValue('alq-160g-hv');
  await equipment('active').selectOption({index:1});await wait();
  await expect(picker).toHaveValue('alq-200g-hv');
  await picker.selectOption('');
  await field('opening').fill('65');
  await expect(blank).toContainText('開口不足');
  expect(page.errors).toEqual([]);
});
