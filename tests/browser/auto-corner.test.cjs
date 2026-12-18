// Batch corner scheduling must agree in preview, the saved project and NC.
'use strict';
const h=require('./harness.cjs');
const {featureModel}=require('./models.cjs');
const {expect}=h;

h.run(async ({cleanup})=>{
  const browser=await h.launch();
  cleanup(()=>browser.close());
  const page=await h.newPage(browser,{viewport:{width:1366,height:768}});
  const html=h.fs.readFileSync(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html'),'utf8');
  await page.context().setOffline(true);
  await page.setContent(html);
  const btn=(name,host=page)=>host.getByRole('button',{name,exact:true});
  const d=page.locator('.auto-machining'), rows=d.locator('.auto-rows button');
  const apply=d.locator('.actions .primary'), summary=d.locator('.auto-corner-summary');
  const stage=d.locator('.auto-stage-info .corner-report');
  const corners=host=>host.locator('[data-param="corner_slowdown"]');
  const field=(key,host=d)=>host.locator('[data-param="corner_slowdown.'+key+'"]');
  const setting={angle_deg:45,min_feed_percent:55,distance_mm:0.75};
  const wait={timeout:90000};
  async function ready() {
    await rows.first().or(d.locator('.auto-outcome .error')).waitFor(wait);
    h.assert(!(await d.locator('.auto-outcome .error').count()),await d.innerText());
    await expect(rows).toHaveCount(3);
  }
  async function configure() {
    await corners(d).check();
    for(const [k,v] of Object.entries(setting))await field(k).fill(String(v));
    await ready();
  }
  await btn('新增工件專案').click();
  await page.getByLabel('工件專案名稱').fill('AUTO-corner');
  await page.getByLabel('專案機台').selectOption('virtual-xyz');
  await btn('建立並切換工件').click();
  await btn('開啟斜面板範例').click();
  await btn('自動加工').click();
  await ready();
  await expect(corners(d)).not.toBeChecked();
  await expect(summary).toHaveCount(0);
  await corners(d).check();
  await field('distance_mm').fill('0');
  await expect(apply).toBeDisabled();
  await expect(rows).toHaveCount(0);
  await expect(d.locator('.auto-outcome .error')).toContainText('0.01');
  await btn('重設建議',d).click();
  await ready();
  await expect(corners(d)).not.toBeChecked();
  await corners(d).check();
  await field('angle_deg').fill('180');
  await ready();
  await expect(stage).toContainText('沒有符合門檻的轉角');
  await configure();
  await expect(apply).toBeEnabled();
  const overview=await summary.innerText();
  const reported=[];
  for(const row of await rows.all()) {
    await row.click();
    reported.push(await stage.innerText());
  }
  await rows.first().click();
  await d.locator('.auto-corner').evaluate(e=>e.scrollIntoView({block:'center'}));
  if(process.env.AUTO_CORNER_EVIDENCE)await d.screenshot({path:h.path.join(process.env.AUTO_CORNER_EVIDENCE,'batch.png')});
  await page.setViewportSize({width:390,height:820});
  expect(await d.evaluate(e=>e.scrollWidth-e.clientWidth)).toBeLessThanOrEqual(1);
  await page.setViewportSize({width:1366,height:768});
  expect(await page.evaluate(()=>partDraft.operations.length)).toBe(0);
  await apply.click();
  await expect(d).toHaveCount(0);
  const part=JSON.parse(await h.download(page,()=>btn('儲存工件專案').click()));
  expect(part.operations.map(o=>o.corner_slowdown)).toEqual([setting,setting,setting]);
  const inspection=h.engine(['inspect-summary'],{project:part,include_report:true});
  expect(inspection.inspection_summary.events.count).toBe(0);
  const plans=inspection.plan.operations.map(r=>r.plan);
  let total=0,slowed=0;
  for(const [i,plan] of plans.entries()) {
    const r=plan.corner_slowdown;
    const moves=plan.moves.filter(m=>m.segment_role==='corner');
    expect(moves.length).toBeGreaterThan(0);
    expect(moves.length).toBe(r.slowed_segments);
    expect(moves.every(m=>m.kind==='cut' && m.feed_mm_min<r.nominal_feed_mm_min)).toBe(true);
    expect(Math.min(...moves.map(m=>m.feed_mm_min))).toBe(r.min_feed_mm_min);
    expect(reported[i]).toContain(r.corners+' 處轉角 · '+r.slowed_segments+' 段減速');
    total+=r.corners;
    slowed+=r.slowed_segments;
  }
  expect(overview).toContain(total+' 處轉角 · '+slowed+' 段減速');
  expect(plans[0].corner_slowdown.min_feed_mm_min).toBeCloseTo(plans[0].corner_slowdown.nominal_feed_mm_min*0.55,6);

  // Disabled and changed settings cannot silently reuse the old paths.
  // Identical settings should match even after serializing the project.
  await btn('自動加工').click();
  await ready();
  const review=d.locator('.auto-repeat input');
  await expect(review).toBeVisible();
  await expect(apply).toBeDisabled();
  await configure();
  await expect(d.locator('.auto-rows [data-reused=true]')).toHaveCount(3);
  await expect(apply).toBeDisabled();
  await field('min_feed_percent').fill('60');
  await ready();
  await expect(d.locator('.auto-rows [data-reused=true]')).toHaveCount(0);
  await expect(review).toBeVisible();
  await expect(apply).toBeDisabled();
  await review.check();
  await expect(apply).toBeEnabled();
  await field('angle_deg').fill('35');
  await expect(apply).toBeDisabled();
  await btn('取消',d).click();
  await expect(d).toHaveCount(0);
  expect(await page.evaluate(()=>partDraft)).toEqual(part);
  await h.stage(page,'輸出');
  await expect(btn('回讀並匯出整件 NC')).toBeEnabled(wait);
  const nc=String(await h.download(page,()=>btn('回讀並匯出整件 NC').click()));
  expect(nc).toEqual(h.engine(['post'],part).nc);
  expect(nc).toContain(' F'+plans[0].corner_slowdown.min_feed_mm_min.toFixed(7));
  expect(h.engine(['verify'],{project:part,nc}).lines).toBeGreaterThan(0);
  expect(page.errors).toEqual([]);

  // A separate, unmanaged CAD workflow offers the option only for pockets.
  await page.goto('about:blank');
  await page.setContent(html);
  await page.evaluate(cad=>{
    const transfer=new DataTransfer();
    transfer.items.add(new File([JSON.stringify(cad)],'features.cad.json'));
    document.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:transfer}));
  },featureModel());
  await page.getByText('自動辨識孔與口袋',{exact:true}).click();
  await btn('辨識孔與口袋').click();
  const panel=page.locator('.cad-features'), create=btn('建立勾選的工序');
  const features=panel.locator('.feature-proposal input');
  await corners(panel).check();
  await field('min_feed_percent',panel).fill('100');
  await expect(create).toBeDisabled();
  for(let i=0;i<4;i++)await features.nth(i).uncheck();
  await expect(corners(panel)).toBeHidden();
  await expect(create).toBeEnabled();
  await features.nth(3).check();
  await expect(create).toBeDisabled();
  await field('min_feed_percent',panel).fill('55');
  await create.click();
  await expect(page.locator('#status')).toContainText('本批 1 道平滑負載',wait);
  const mixed=JSON.parse(await h.download(page,()=>btn('儲存零件專案').click()));
  expect(mixed.operations[0].job.method).toBe('poly_pocket');
  expect(mixed.operations[0].corner_slowdown.min_feed_percent).toBe(55);
  expect(mixed.operations.slice(1).every(o=>!o.corner_slowdown)).toBe(true);
  // Re-recognizing the same pocket with different feeds should send the
  // operator to the original operation, not duplicate the entire cut.
  const repeat=await page.evaluate(async part=>{
    const setup=part.setups[0];
    const proposals=featureProposals(recognizeCadFeatures(part.cad,setup));
    const pocket=proposals.filter(p=>p.pockets?.[0].face==='PocketFloor');
    const before=part.operations.length;
    try {
      await featureOperations(part.cad,part,setup,pocket,false,false);
    } catch(e) { return [e.message,part.operations.length-before]; }
    return null;
  },mixed);
  expect(repeat).toEqual(['此口袋已有相同路徑，請在原工序調整轉角減速。',0]);
  expect(page.errors).toEqual([]);
  return 'Automatic corner feeds matched '+total+' corners, '+slowed+' slowed cuts, the exported NC and its readback. Mixed CAD holes stayed unchanged.';
});
