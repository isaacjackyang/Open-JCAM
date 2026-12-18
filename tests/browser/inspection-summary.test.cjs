'use strict';
const h=require('./harness.cjs');
const {expect}=h;
const {pathToFileURL}=require('node:url');
const cases=require('../fixtures/inspection.json');

h.run(async ({cleanup})=>{
  const browser=await h.launch();
  cleanup(()=>browser.close());
  const page=await h.newPage(browser,{viewport:{width:1366,height:768}});
  await page.context().setOffline(true);
  await page.goto(pathToFileURL(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html')).href);
  const part=h.fixture('arc.part.json');
  const dual=h.fixture('xyzc-dual-turn-mill.part.json');
  const job=h.fixture('lathe-shaft.lathe.json');
  const changed=h.engine(['post'],job).nc.replace('G2 X31.2 Z-46. R1.6','G3 X31.2 Z-46. R1.6');
  const complete=structuredClone(job);
  complete.machine.headstock=dual.machine.headstock;
  for(const [input,expected] of [[part,'limited'],[dual,'limited'],[complete,'passed'],[cases.thread,'collision'],
                                 [{project:job,nc:changed},'readback_failed'],[{project:part,nc:'M30\n'},'readback_failed']]){
    const actual=await page.evaluate(input=>nativeCall('inspect-summary',input),input);
    expect(actual.verdict).toBe(expected);
    expect(actual).toEqual(h.engine(['inspect-summary'],input));
    if(input===dual)expect(actual.scope.not_checked).toContain('workpiece_envelopes');
  }
  const short=structuredClone(cases.thread);
  short.operations[0].z_end_mm=-8;
  const ncShort=h.engine(['post'],short).nc;
  const split=await page.evaluate(async input=>{
    const report=await nativeCall('inspect-summary',input);
    return {report,text:inspectionCard(report).textContent};
  },{project:cases.thread,nc:ncShort});
  expect(split.report.plan_collisions).toBe(85);
  expect(split.report.events.count).toBe(0);
  expect(split.report.verdict).toBe('collision');
  expect(split.text).toContain('NC 重播未發現碰撞');
  expect(split.text).toContain('原始刀路有 85 處碰撞');
  expect(split.text).not.toContain('未發現事件');
  await page.getByLabel('工件專案檔').setInputFiles(h.file('arc.part.json',part,'application/json'));
  await expect(page.getByRole('heading',{name:part.name,exact:true})).toBeVisible({timeout:30000});
  await page.evaluate(()=>{
    window.inspections=[];
    const call=nativeCall;
    nativeCall=async function(command,...args) {
      const start=performance.now();
      try{return await call(command,...args);}
      finally{window.inspections.push({command,ms:Math.round(performance.now()-start)});}
    };
  });
  await h.stage(page,'模擬');
  await page.waitForFunction(()=>window.inspections.some(x=>['replay-nc','inspect-summary'].includes(x.command)),null,{timeout:60000});
  await h.stage(page,'輸出');
  const card=page.locator('.inspection-card');
  await expect(card).toHaveAttribute('data-verdict','limited',{timeout:30000});
  await expect(card).toHaveAttribute('data-readback','not_checked');
  await expect(card).toContainText('主軸頭');
  const calls=async()=>page.evaluate(()=>window.inspections.filter(r=>r.command==='inspect-summary').length);
  expect(await calls()).toBe(1);
  await h.stage(page,'工序');
  await h.stage(page,'輸出');
  await expect(card).toBeVisible();
  expect(await calls()).toBe(1);
  await page.getByRole('button',{name:'驗證整件',exact:true}).click();
  await expect(card).toBeVisible({timeout:30000});
  expect(await calls()).toBe(2);
  const nc=await h.download(page,()=>page.getByRole('button',{name:'回讀並匯出整件 NC'}).click());
  await expect(card).toHaveAttribute('data-readback','matched');
  await card.locator('summary').click();
  const file=await h.download(page,()=>card.getByRole('button',{name:'下載檢查摘要'}).click());
  const data=JSON.parse(file.toString());
  expect(data.nc_sha256).toBe(h.sha256(nc));
  const project=await page.evaluate(()=>partDraft);
  expect(data).toEqual(h.engine(['inspect-summary'],{project,nc:nc.toString()}));
  expect(page.errors).toEqual([]);
  return 'CLI/WASM/actual download agree. Simulation, output, return, explicit verification and post: '+JSON.stringify(await page.evaluate(()=>window.inspections));
});
