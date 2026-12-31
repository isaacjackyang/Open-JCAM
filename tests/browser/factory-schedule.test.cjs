'use strict';
// Use a real host with an isolated queue and no configured production agents.
const h=require('./harness.cjs');
const {expect}=h;
h.run(async({cleanup})=>{
  const dir=h.tempDir();
  cleanup(()=>h.fs.rmSync(dir,{recursive:true,force:true}));
  const server=await h.serve(dir,{OPEN_JCAM_FLEET_CONFIG:h.path.join(dir,'unused-fleet.json')});
  cleanup(server.close);
  const offline=await h.staticServer();cleanup(offline.close);
  const browser=await h.launch();cleanup(()=>browser.close());
  const page=await h.newPage(browser,{viewport:{width:1480,height:1050}});
  page.setDefaultTimeout(20000);
  // A minute boundary between preview and confirmation triggers a real re-quote.
  await page.clock.setFixedTime(new Date(2027,0,4,8));
  await page.goto(server.url);
  const d=page.locator('.fs-dialog');
  const action=id=>d.locator('[data-schedule="'+id+'"]');
  const field=id=>d.locator('[data-input="'+id+'"]');
  const open=()=>page.locator('[data-factory=schedule]').click();
  const close=async()=>{await action('close').click();await expect(d).toHaveCount(0);};
  const read=()=>page.evaluate(()=>factoryScheduleIO());
  const original=await read();
  expect(original.jobs).toEqual([]);expect(original.machines).toEqual([]);
  await open();
  await action('demo').click();
  const impact=d.locator('[data-impact="WO-323"]');
  await expect(d.locator('[data-result=machine]')).toContainText('VMC-02');
  await expect(d.locator('[data-result=delta]')).toContainText('3,400');
  await expect(d.locator('[data-result=compare]')).toContainText('+700');
  await expect(impact.locator('td').nth(3)).toHaveText('120');
  await expect(impact.locator('td').nth(4)).toHaveText('30 分');
  await expect(impact.locator('td').nth(5)).toHaveText('800');
  if(process.env.OPEN_JCAM_GUARD_CAPTURE)
    await d.screenshot({path:h.path.join(process.env.OPEN_JCAM_GUARD_CAPTURE,'schedule.png')});
  await action('rush').uncheck();
  await expect(d.locator('[data-impact]')).toHaveCount(0);
  await action('rush').check();
  await expect(impact.locator('td').nth(4)).toHaveText('30 分');
  await action('commit').click();
  await expect(d.locator('[data-order="WO-328"] [data-schedule=edit]')).toBeVisible();
  expect(await read()).toEqual(original);
  await action('live').click();
  await expect(action('demo')).toBeVisible();
  expect(await read()).toEqual(original);

  if(!await field('machine').isVisible())await action('settings').click();
  await field('machine').fill('MC-01');
  await field('rate').fill('1000');
  await action('save-settings').click();
  await expect.poll(async()=>(await read()).machines).toEqual([{id:'MC-01',rate:1000}]);
  await action('new').click();
  await field('id').fill('WO-LIVE');
  await field('minutes').fill('60');
  await field('cost').fill('500');
  await field('revenue').fill('3000');
  const due=await page.evaluate(()=>{
    const day=new Date();
    day.setDate(day.getDate()+7);day.setHours(17,0,0,0);
    return {epoch:+day,input:new Date(+day-day.getTimezoneOffset()*60000).toISOString().slice(0,16)};
  });
  await field('due').fill(due.input);
  await field('due').blur();
  await expect(d.locator('[data-result=machine]')).toContainText('MC-01');
  expect((await read()).jobs).toEqual([]);
  await action('commit').click();
  const order=d.locator('[data-order="WO-LIVE"]');
  await expect.poll(async()=>(await read()).jobs.map(j=>j.id)).toEqual(['WO-LIVE']);
  await expect(order).toBeVisible();
  const saved=await read();
  expect(saved.jobs).toHaveLength(1);
  expect(saved.jobs[0]).toMatchObject({id:'WO-LIVE',eligible:['MC-01'],assigned:'MC-01',
    minutes:60,cost:500,revenue:3000,due:due.epoch});
  await close();await open();
  await expect(order).toBeVisible();
  expect(await read()).toEqual(saved);

  // A second workbench has the old revision open while the first edits the due date.
  const peer=await h.newPage(browser);
  await peer.goto(server.url);
  const previous=await peer.evaluate(()=>factoryScheduleIO());
  expect(previous).toEqual(saved);
  const edit=()=>order.locator('[data-schedule=edit]').click();
  await edit();
  await expect(field('due')).toHaveValue(due.input);
  const earlier=due.input.slice(0,11)+'16:00';
  await field('due').fill(earlier);
  await action('commit').click();
  await expect(action('new')).toBeVisible();
  const edited=await read();
  expect(edited.revision).toBe(saved.revision+1);
  expect(edited.jobs).toEqual([{...saved.jobs[0],due:due.epoch-3600000}]);
  const staleWrite=(tab,snapshot)=>tab.evaluate(data=>
    factoryScheduleIO(data).then(()=>'accepted',e=>e.message),snapshot);
  expect(await staleWrite(peer,previous)).toContain('排程已變更');
  expect(await read()).toEqual(edited);

  // Reject an outdated editor in the UI too. Keep its draft until explicit reload.
  await edit();await field('due').fill(due.input);
  const newer=await peer.evaluate(async()=>{
    const data=await factoryScheduleIO();data.settings.buffer=15;
    return factoryScheduleIO(data);
  });
  await action('commit').click();
  await expect(d.locator('.fs-notice')).toContainText('排程已變更');
  await expect(field('due')).toHaveValue(due.input);
  expect(await read()).toEqual(newer);
  await action('refresh').click();
  await expect(action('new')).toBeVisible();
  await edit();await expect(field('due')).toHaveValue(earlier);

  // Editing after the first click cancels confirmation. Two fresh clicks are needed.
  await action('remove').click();
  await expect(action('remove')).toHaveAttribute('data-confirm','yes');
  expect(await read()).toEqual(newer);
  await field('due').fill(due.input);
  await expect(action('remove')).not.toHaveAttribute('data-confirm','yes');
  await action('remove').click();
  expect(await read()).toEqual(newer);
  await action('remove').click();
  await expect(order).toHaveCount(0);
  const removed=await read();
  expect(removed).toEqual({...newer,revision:newer.revision+1,jobs:[]});
  await close();

  // The standalone page uses its own origin-local ledger and revision checks.
  await page.goto(offline.url+'/Open-JCAM-Setup.html');
  expect(await read()).toEqual(original);
  const local=await page.evaluate(data=>factoryScheduleIO(data),{...edited,revision:0});
  await page.reload();
  expect(await read()).toEqual(local);
  expect(await staleWrite(page,original)).toContain('排程已變更');
  await open();await expect(order).toBeVisible();await close();
  const review=await page.evaluate(async()=>{
    const data=await factoryScheduleIO(),job=data.jobs[0];
    Object.assign(data.settings,{week:7,start:0,end:1440,buffer:0});
    data.jobs=[{...job,id:'WO-X',minutes:120,due:Date.now()+6*3600000},
      {...job,id:'WO-Y',minutes:30,penalty:500,due:Date.now()+3600000}];
    return factoryScheduleIO(data);
  });
  await open();
  await expect(d.locator('[data-change="WO-Y"]')).toContainText('-500');
  expect(await read()).toEqual(review);
  const toolbar=page.locator('[data-factory=schedule]');
  await close();
  await expect(toolbar).toHaveAttribute('data-alert-count','1');
  await open();
  await action('reorder').click();
  await expect.poll(async()=>(await read()).jobs).toEqual([...review.jobs].reverse());
  await expect(action('reorder')).toHaveCount(0);
  await close();
  // WO-Y now has 30 minutes to spare and is still inside the warning window.
  await expect(toolbar).toHaveAttribute('data-alert-count','1');
  expect(await peer.evaluate(()=>factoryScheduleIO())).toEqual(removed);
  expect(peer.errors).toEqual([]);
  expect(page.errors).toEqual([]);
});
