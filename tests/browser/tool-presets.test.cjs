'use strict';
const h=require('./harness.cjs');
const {expect}=h;
const {pathToFileURL}=require('node:url');
const wait={timeout:60000};

h.run(async({cleanup})=>{
  const browser=await h.launch();
  cleanup(()=>browser.close());
  const page=await h.newPage(browser,{viewport:{width:1440,height:960}});
  await page.context().setOffline(true);
  page.on('dialog',d=>d.accept());
  await page.goto(pathToFileURL(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html')).href);
  const part=h.fixture('sloped-plate.part.json');
  delete part.cad;
  part.material_id='6061-T6';
  part.tools[0].flutes=4;
  part.operations=[{id:'BOX',setup:'top',tool:'T1',job:h.example('rect_profile'),
    links:{plunge:{mode:'vertical'},lead_in:{mode:'line',distance_mm:0.4},
      lead_out:{mode:'line',distance_mm:0.4}}}];
  const button=(name,scope=page)=>scope.getByRole('button',{name,exact:true});
  const current=()=>page.evaluate(()=>partDraft);
  const editor=page.locator('.toolpath-editor');
  const preview=editor.locator('.preset-preview');
  const apply=button('帶入材料配方',preview);
  const first=page.locator('.preset-card').first();
  const param=(k,card=first)=>card.locator('[data-preset="'+k+'"]');
  const card=page.locator('.preset-card').nth(1);
  const field=k=>editor.locator('[data-param="'+k+'"]');
  await page.getByLabel('工件專案檔').setInputFiles(h.file('recipe.part.json',part,'application/json'));
  await expect(page.locator('.tree-row[data-op]').filter({hasText:'BOX'})).toBeVisible();
  await h.stage(page,'刀具');
  await button('新增材料配方').click();
  await expect(param('material_id')).toHaveValue('6061-T6');
  await param('speed').fill('2400');
  await param('speed_mode').selectOption('vc');
  await expect(param('speed')).toHaveValue('');
  await param('speed').fill('25.14');
  await param('feed_mode').selectOption('tooth');
  await param('feed').fill('0.025');
  for(const [k,n] of Object.entries({entry_feed_mm_min:80,plunge_feed_mm_min:74,lead_in_feed_mm_min:69,
    lead_out_feed_mm_min:88,down_mm:1,step_mm:0.8}))await param(k).fill(String(n));
  await first.getByLabel('轉角自動減速',{exact:true}).check();
  await first.getByLabel('最低進給比例 (%)',{exact:true}).fill('40');
  expect(await first.locator('.preset-grid label span').evaluateAll(labels=>labels.every(l=>l.clientHeight<=38))).toBe(true);
  await button('新增材料配方').click();
  await param('material_id',card).selectOption('7075-T6');
  await param('speed',card).fill('1700');
  await param('feed',card).fill('140');
  if(process.env.TOOL_PRESET_EVIDENCE)await first.screenshot({path:h.path.join(process.env.TOOL_PRESET_EVIDENCE,'presets.png')});
  await button('儲存整件刀庫').click();
  await expect.poll(async()=>(await current()).tools[0].presets?.length,wait).toEqual(2);
  const saved=await current();
  expect(saved.operations[0].manual_cutting).toBeUndefined();
  expect(saved.tools[0].presets[0]).toMatchObject({material_id:'6061-T6',speed_mode:'vc',speed:25.14,
    feed_mode:'tooth',feed:.025,corner_slowdown:{angle_deg:30,min_feed_percent:40,distance_mm:1}});
  const exported=JSON.parse((await h.download(page,()=>button('匯出專案刀庫').click())).toString());
  expect(exported.tools[0].presets).toEqual(saved.tools[0].presets);
  await h.stage(page,'工序');
  await page.locator('.tree-row[data-op]').filter({hasText:'BOX'}).first().click();
  await expect(apply).toBeEnabled(wait);
  await expect(preview).toContainText('2000 rpm');
  await expect(preview).toContainText('切削 200 mm/min');
  await expect(preview).toContainText('下刀 74 mm/min');
  await expect(preview).toContainText('進刀 69 mm/min');
  await expect(preview).toContainText('退刀 88 mm/min');
  if(process.env.TOOL_PRESET_EVIDENCE)await preview.screenshot({path:h.path.join(process.env.TOOL_PRESET_EVIDENCE,'preset-preview.png')});
  await apply.click();
  await expect(field('spindle_rpm')).toHaveValue('2000');
  await expect(field('feed_mm_min')).toHaveValue('200');
  await expect(field('down')).toHaveValue('1');
  await expect(editor.getByLabel('切削條件來源')).toHaveValue('manual');
  expect(await current()).toEqual(saved);
  await button('重新計算刀路').click();
  await expect(page.locator('#status')).toContainText('已計算 BOX 的刀路',wait);
  const updated=await current();
  const op=updated.operations[0];
  expect(op.manual_cutting).toBe(true);
  expect(op.corner_slowdown.min_feed_percent).toEqual(40);
  expect(op.job.parameters.step).toBeUndefined();
  expect(op.links.lead_in).toEqual({...part.operations[0].links.lead_in,feed_mm_min:69});
  const plan=h.engine(['plan'],updated).operations[0].plan;
  expect(plan.corner_slowdown).toMatchObject({corners:12,min_feed_mm_min:80});
  await h.stage(page,'輸出');
  const post=button('回讀並匯出整件 NC');
  await expect(post).toBeEnabled(wait);
  const nc=(await h.download(page,()=>post.click())).toString();
  for(const f of [74,69,88,200,80])expect(nc).toContain('F'+f+'.0000000');
  expect(nc).toContain('S2000');
  expect(h.engine(['verify'],{project:updated,nc}).lines).toBeGreaterThan(0);
  await h.stage(page,'工序');
  await button('選工法新增').click();
  const picker=page.locator('dialog.method-browser');
  await picker.locator('input[type=search]').fill('rect_profile');
  await button('建立草稿',picker).click();
  await expect(apply).toBeEnabled(wait);
  await apply.click();
  await expect(field('feed_mm_min')).toHaveValue('200');
  await button('計算刀路').click();
  await expect.poll(async()=>(await current()).operations[1]?.manual_cutting,wait).toBe(true);
  const attempts=await page.evaluate(()=>{
    function check(material,mutate) {
      const p=structuredClone(partDraft);p.material_id=material;
      const op=p.operations[0],tool=p.tools[0];
      mutate?.(p,op,tool);
      const was=JSON.stringify(op);
      const applied=applyToolPreset(p,op,tool);
      return [applied,was===JSON.stringify(op),op.job.feed_mm_min,op.job.spindle_rpm,op.job.parameters.step];
    }
    return [
      check('7075-T6'),check('1050-O'),
      check('6061-T6',p=>p.machine.max_spindle_rpm=1500),
      check('6061-T6',p=>p.machine.max_cutting_feed_mm_min=150),
      check('6061-T6',(p,op,tool)=>delete tool.flutes),
      check('6061-T6',(p,op,tool)=>tool.presets.push({...tool.presets[0]})),
      check('6061-T6',(p,op,tool)=>{op.job.method='tap';tool.role='drill';}),
      check('6061-T6',(p,op)=>{op.job.method='pocket';op.job.parameters.step=1.2;}),
    ];
  });
  expect(attempts[0].slice(0,4)).toEqual([true,false,140,1700]);
  for(const attempt of attempts.slice(1,-1))expect(attempt.slice(0,2)).toEqual([false,true]);
  expect(attempts.at(-1)[4]).toBe(.8);
  expect(page.errors).toEqual([]);
  return 'Saved two material presets, exported the library, edited and created toolpaths, replayed S2000 / F200 and corner F80, preserved lead feeds and rejected unmatched or invalid recipes.';
});
