// A 32 x 20 rectangle has three 90° turns per layer, with custom entry and
// exit feeds. Verify the actual offline NC against the independent native core.
'use strict';
const h=require('./harness.cjs');
const {expect}=h;
const {pathToFileURL}=require('node:url');
const wait={timeout:60000};
function fixture(){
  const part=h.fixture('sloped-plate.part.json'), cat=h.readJson('data/methods.json');
  const job={...part.operations[0].job,method:'rect_profile',
    parameters:Object.fromEntries(cat.methods.rect_profile.fields.map(k=>[k,cat.fields[k].default]))};
  const links={plunge:{mode:'vertical',feed_mm_min:83},
    lead_in:{mode:'line',distance_mm:0.4,feed_mm_min:71},
    lead_out:{mode:'line',distance_mm:0.4,feed_mm_min:77}};
  delete part.cad;
  part.operations=[{id:'box',setup:'top',tool:'T1',job,links}];
  return part;
}
h.run(async({cleanup})=>{
  const browser=await h.launch();
  cleanup(()=>browser.close());
  const p=await h.newPage(browser,{viewport:{width:1366,height:768}});
  await p.context().setOffline(true);
  p.on('dialog',dialog=>dialog.accept());
  await p.goto(pathToFileURL(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html')).href);
  const btn=(name,scope=p)=>scope.getByRole('button',{name,exact:true});
  const op=id=>p.locator('.tree-row[data-op]').filter({hasText:id}).first();
  const corner=p.locator('.toolpath-editor .corner-feed');
  const field=name=>corner.getByLabel(name,{exact:true});
  const enabled=field('轉角自動減速'), angle=field('轉向門檻 (°)');
  const percent=field('最低進給比例 (%)'), distance=field('單側緩衝距離 (mm)');
  const review=p.locator('dialog.edit-review'), launch=()=>p.locator('.edit-review-open').click();
  const trial=btn('試算刀路',review), status=p.locator('#status');
  const current=()=>p.evaluate(()=>partDraft);
  await op('holes').click();
  await expect(corner).toHaveCount(0);
  const part=fixture();
  await p.getByLabel('工件專案檔').setInputFiles(h.file('box.part.json',part,'application/json'));
  await op('box').click();
  await expect(enabled).not.toBeChecked();
  const original=await current();
  await enabled.check();
  await expect(angle).toHaveValue('30');
  await expect(percent).toHaveValue('50');
  await expect(distance).toHaveValue('1');
  await expect(corner).toContainText('240 → 120 mm/min');
  await angle.fill('181');await percent.fill('100');await distance.fill('0.005');
  await expect(btn('重新計算刀路')).toBeDisabled();
  await expect.poll(()=>p.evaluate(()=>{
    const saved=JSON.parse(localStorage.getItem('open-jcam.recovery.v1.mill')??'{}');
    return saved.content && JSON.parse(saved.content).edits[0]?.[1].raw.length;
  }),wait).toBe(3);
  await p.reload();
  await p.locator('.project-recovery button').filter({hasText:'復原草稿'}).first().click();
  await expect(angle).toHaveValue('181');
  await expect(percent).toHaveValue('100');
  await expect(distance).toHaveValue('0.005');
  await launch();
  await expect(review.locator('.edit-issue')).toHaveCount(3);
  await expect(trial).toBeDisabled();
  await review.locator('.edit-issue').first().click();
  await expect(angle).toBeFocused();

  await angle.fill('100');await percent.fill('40');await distance.fill('2');
  await launch();
  await trial.click();
  await expect(review.locator('.corner-report')).toContainText('沒有符合門檻的轉角',wait);
  await btn('關閉',review).click();
  await angle.fill('30');
  await enabled.uncheck();
  await expect(percent).toBeHidden();
  await enabled.check();
  await expect(percent).toHaveValue('40');
  await expect(distance).toHaveValue('2');
  await expect(corner).toContainText('30° 保留 80%');
  await expect(corner).toContainText('240 → 96 mm/min');
  const feed=p.locator('.toolpath-editor [data-param="feed_mm_min"]');
  await feed.fill('300');
  await expect(corner).toContainText('300 → 120 mm/min');
  await feed.fill('240');
  if(process.env.EDIT_EVIDENCE) {
    await corner.evaluate(el=>el.scrollIntoView({block:'center'}));
    await corner.screenshot({path:h.path.join(process.env.EDIT_EVIDENCE,'corner-settings.png')});
  }
  await launch();
  await expect(review.locator('.edit-comparison')).toContainText('單側緩衝距離');
  await trial.click();
  await expect(review).toContainText('試算完成',wait);
  await expect(review.locator('.corner-report')).toContainText('6 處轉角');
  await expect(review.locator('.corner-report')).toContainText('240 → 最低 96 mm/min');
  const view=review.getByLabel('比對視圖');
  await expect(view).toHaveValue('feed');
  const charts=await review.locator('canvas').evaluateAll(xs=>xs.map(x=>x.toDataURL()));
  expect(charts).toHaveLength(2);
  expect(charts[0]).not.toBe(charts[1]);
  if(process.env.EDIT_EVIDENCE)await review.locator('.edit-trials').screenshot({path:h.path.join(process.env.EDIT_EVIDENCE,'corner-trial.png')});
  await view.selectOption('xy');
  await view.selectOption('feed');
  expect(await current()).toEqual(original);
  await btn('套用並重算',review).click();
  await expect(status).toContainText('已計算 box 的刀路',wait);
  const applied=await current();
  expect(applied.operations[0].corner_slowdown).toEqual({angle_deg:30,min_feed_percent:40,distance_mm:2});
  expect(applied.operations[0].links).toEqual(part.operations[0].links);
  await expect(p.locator('.toolpath-editor .corner-report')).toContainText('6 處轉角');
  await h.stage(p,'輸出');
  await expect(btn('回讀並匯出整件 NC')).toBeEnabled(wait);
  const nc=(await h.download(p,()=>btn('回讀並匯出整件 NC').click())).toString();
  const feeds=nc.split('\n').flatMap(line=>line.match(/\bF[0-9.]+/g)??[]).map(f=>Number(f.slice(1)));
  for(const f of [83,71,77,240,217.5,168,118.5,96])expect(feeds).toContain(f);
  expect(h.engine(['verify'],{project:applied,nc}).lines).toBeGreaterThan(0);

  await h.stage(p,'工序');
  await op('box').click();
  await percent.fill('65');
  await launch();await btn('還原 最低進給比例 (%)',review).click();
  await expect(percent).toHaveValue('40');
  await btn('複製').click();
  await expect(percent).toHaveValue('40');
  await expect(distance).toHaveValue('2');
  await percent.fill('60');
  await btn('計算刀路').click();
  await expect(status).toContainText('已計算 OP2 的刀路',wait);
  expect((await current()).operations.map(o=>o.corner_slowdown.min_feed_percent)).toEqual([40,60]);
  await btn('復原').click();
  expect(await current()).toEqual(applied);
  await op('box').click();
  const method=p.getByLabel('刀路加工工法',{exact:true});
  await method.selectOption('peck');
  await expect(corner).toHaveCount(0);
  await expect(p.locator('.link-warning').filter({hasText:'轉角減速'})).toBeVisible();
  await launch();await btn('還原 轉角自動減速',review).click();
  await expect(method).toHaveValue('rect_profile');
  await expect(percent).toHaveValue('40');
  await enabled.uncheck();
  await btn('重新計算刀路').click();
  await expect(p.locator('.toolpath-editor .corner-report')).toHaveCount(0);
  await expect.poll(async()=>Object.hasOwn((await current()).operations[0],'corner_slowdown'),wait).toBe(false);
  expect(h.engine(['post'],await current()).nc).toEqual(h.engine(['post'],original).nc);
  // A freshly created operation starts disabled, independent of earlier drafts.
  await btn('選工法新增').click();
  const picker=p.locator('dialog.method-browser');
  await picker.locator('input[type=search]').fill('rect_profile');
  await btn('建立草稿',picker).click();
  await expect(enabled).not.toBeChecked();
  await enabled.check();
  await expect(percent).toHaveValue('50');
  await percent.fill('65');
  await btn('計算刀路').click();
  await expect.poll(async()=>(await current()).operations[1]?.corner_slowdown,wait)
    .toEqual({angle_deg:30,min_feed_percent:65,distance_mm:1});
  expect((await current()).operations[0].corner_slowdown).toBeUndefined();
  await expect(p.locator('.toolpath-editor .corner-report')).toContainText('6 處轉角');
  expect(p.errors).toEqual([]);
  return 'Recovered invalid inputs, compared six 90° turns, verified a four-step 240 to 96 mm/min cut and independent lead feeds, copied and disabled slowdown.';
});
