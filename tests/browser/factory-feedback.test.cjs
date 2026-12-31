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
  const page=await h.newPage(browser,{viewport:{width:1520,height:1340}});
  page.setDefaultTimeout(24000);
  await page.goto(url);
  const d=page.locator('.factory-dialog'),output=d.locator('output'),compare=d.locator('.fac-compare');
  const btn=name=>d.getByRole('button',{name,exact:true});
  const field=k=>d.locator('[data-field="'+k+'"]');
  const wait=async(error=false)=>{
    await page.waitForFunction(()=>!document.querySelector('.fac-body').inert,null,{timeout:90000});
    if(await output.evaluate(n=>n.classList.contains('bad'))!==error)throw Error(await output.textContent());
  };
  const click=async loc=>{await (typeof loc==='string'?btn(loc):loc).click();await wait();};
  const download=async name=>{
    const bytes=await h.download(page,()=>btn(name).click());await wait();return JSON.parse(bytes);
  };
  await page.locator('[data-factory=open]').click();
  await click('實績範例');
  await expect(compare).toContainText('120.80');
  await expect(d.locator('.fac-learn')).toContainText('可用 3 批');
  const first=await download('儲存工單草稿');
  expect(first.report.cost.quote.offer.unit).toBe(149);
  await click('排除此批');await expect(btn('核准校正')).toBeDisabled();
  await click('覆核此批');await click('核准校正');
  const after=await download('儲存工單草稿'),cost=after.report.cost;
  expect(after.report.release.allowed).toBe(false);
  expect(after.report.snapshot_sha256).toBe(first.report.snapshot_sha256);
  expect(after.programs).toEqual(first.programs);
  expect(cost.calibration.raw).toEqual(first.report.cost);
  expect(cost.calibration.qty).toBe(106);
  expect(cost.quote.offer.qty).toBe(100);
  expect(cost.total_s/60).toBeCloseTo(338,4);
  expect(cost.quote.wear_batch).toBeCloseTo(159,4);
  expect(cost.quote.offer.unit).toBe(169);
  expect(after.order.qty).toBe(100);
  expect(after.order.price).toBeNull();
  if(process.env.OPEN_JCAM_GUARD_CAPTURE){
    await d.locator('.fac-panel').evaluate(el=>el.scrollTop=0);
    await d.screenshot({path:h.path.join(process.env.OPEN_JCAM_GUARD_CAPTURE,'feedback.png')});
  }
  const saved=await download('匯出實績庫');
  // Exercise the actual stored field names against the non-demo schema.
  expect(await page.evaluate(data=>{
    for(const x of [...data.batches,...data.decisions])x.demo=false;
    return factoryCheckHistory(data).batches.length;
  },saved)).toBe(3);
  await click('查看批量估價');
  await expect(d.locator('[data-offer=unit]')).toHaveText('169.00');
  await field('uncalibrated').check();
  await expect(d.locator('[data-offer=unit]')).toHaveText('149.00');
  await field('uncalibrated').uncheck();
  await expect(d.locator('[data-offer=unit]')).toHaveText('169.00');
  await field('qty').fill('110');
  await expect(d.locator('.fac-quote [data-calibrated]')).toContainText('投料 116 件');
  await field('qty').fill('300');
  await expect(d.locator('[data-offer=unit]')).toBeVisible();
  await expect(d.locator('.fac-quote [data-calibrated]')).toHaveCount(0);
  await field('qty').fill('100');
  await expect(d.locator('[data-offer=unit]')).toHaveText('169.00');
  await click(d.locator('[data-stage="5"]'));await click('還原原始估算');
  expect((await download('儲存工單草稿')).report.cost).toEqual(first.report.cost);
  await click('開始計時');await click('暫停計時');
  await field('minutes').fill('297');await click('全數合格');await click('+1 報廢');
  await expect(field('qty')).toHaveValue('101');
  await click('完成本批');
  await expect(compare).toContainText('良品 100／投入 101');
  const batch=(await download('匯出實績庫')).batches.at(-1);
  expect(batch.actual.minutes).toBe(297);
  expect(batch.actual.wear_source).toBe('estimated');
  const upload=async(record,bad=false)=>{
    await d.locator('.fac-batch input[type=file]').setInputFiles(
      {name:'one.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(record))});
    await wait(bad);
  };
  const observation={id:'SHOP-2',job:first.report.snapshot_sha256,finished:true,
    actual:{minutes:290,qty:100,good:98,wear:135}};
  await upload({...observation,job:'0'.repeat(64)},true);await expect(output).toContainText('不符');
  await upload(observation);await expect(compare).toContainText('良品 98／投入 100');
  await upload(observation,true);await expect(output).toContainText('不能重複');
  await d.locator('.fac-batch summary').last().click();
  let calls=0;
  await page.route('https://shop.invalid/actuals',route=>{
    calls++;
    return route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{
      ...observation,id:'SHOP-3',finished:calls===2,actual:{minutes:calls*150,qty:50*calls,good:49*calls}}});
  });
  await field('url').fill('https://shop.invalid/actuals');await click('開始自動讀取');
  await expect(d.locator('.fac-stream')).toContainText('SHOP-3',{timeout:7000});
  await expect(compare.locator('select')).toHaveValue('SHOP-3',{timeout:12000});
  const final=await download('匯出實績庫');
  expect(final.batches.length).toBe(6);
  expect(final.drafts).toEqual([]);
  expect(final.batches.at(-1).actual.minutes).toBe(300);
  expect(JSON.stringify(final)).not.toContain('shop.invalid');
  expect((await page.evaluate(()=>factoryHistoryIO())).batches).toEqual([]);
  // Bind an external batch before changing the rate. Both native and offline
  // pricing must keep the estimate that the shop actually started with.
  await d.locator('.fac-batch summary').last().click();
  const template=await download('開批並下載範本');
  expect(template.job).toBe(first.report.snapshot_sha256);
  await click(d.locator('[data-stage="2"]'));
  await field('rate').fill('1500');
  await click(d.locator('[data-stage="5"]'));
  const tools=first.report.cost.quote.tools.map(t=>({id:t.id,cut_minutes:3}));
  await upload({...observation,id:template.id,actual:{minutes:290,qty:100,good:98,tools}});
  const bound=(await download('匯出實績庫')).batches.at(-1);
  expect(bound.baseline.rate).toBe(1200);
  expect(bound.actual.machine).toBe(5800);
  expect(bound.actual.wear_source).toBe('tools');
  expect(bound.actual.wear).toBe(105);
  await compare.locator('summary').click();
  await expect(compare).toContainText('分刀切削與刀耗換算');
  await expect(compare.locator('table').last().locator('tr')).toHaveCount(8);
  expect(bound.baseline.total).toBeCloseTo(first.report.cost.total,4);
  // Simulate a shop data source that remains open. Leaving the panel must
  // abort the read and must not commit observations to the next job.
  await d.locator('.fac-batch summary').last().click();
  await field('url').fill('https://shop.invalid/actuals');await btn('開始自動讀取').click();
  await expect(output).toContainText('不能重複',{timeout:8000});
  await d.locator('.fac-batch summary').last().click();
  await page.route('https://shop.invalid/same',route=>route.fulfill({
    headers:{'Access-Control-Allow-Origin':'*'},json:{...observation,id:'SHOP-4',finished:false}}));
  await field('url').fill('https://shop.invalid/same');await click('開始自動讀取');
  await expect(d.locator('.fac-stream')).toContainText('SHOP-4',{timeout:7000});
  await click(d.locator('[data-stage="2"]'));
  await click(d.locator('[data-stage="5"]'));
  await expect(d.locator('.fac-stream')).toBeEmpty();
  await expect(field('good')).toHaveValue('98');
  await field('good').fill('97');
  await click('保存進度');
  await expect(d.locator('[data-batch=poll]')).toHaveCount(0);
  await click('完成本批');
  await expect(compare).toContainText('良品 97／投入 100');
  expect((await page.evaluate(()=>factoryHistoryIO())).batches).toEqual([]);
  expect(page.errors).toEqual([]);
});
