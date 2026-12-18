'use strict';
const h=require('./harness.cjs');
const {expect}=h;
const {pathToFileURL}=require('node:url');

h.run(async({cleanup})=>{
  const browser=await h.launch();
  cleanup(()=>browser.close());
  const page=await h.newPage(browser,{viewport:{width:1366,height:768}});
  await page.context().setOffline(true);
  await page.goto(pathToFileURL(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html')).href);
  const part=h.fixture('sloped-plate.part.json');
  delete part.cad;
  part.name='矩形輪廓轉角減速示範';
  const op={id:'EDGE',setup:part.setups[0].id,tool:'T1',job:h.example('rect_profile')};
  part.operations=[op];
  part.machine.max_cutting_feed_mm_min=120;
  Object.assign(op.job,{feed_mm_min:240,entry_feed_mm_min:80});
  const open=async()=>{
    await page.evaluate(p=>{cadTwinMode=true;openPart(p,0,'cad');},part);
    await expect.poll(()=>page.evaluate(()=>!!twinCache.get(partDraft)?.replay),{timeout:60000}).toBe(true);
  };
  const seek=page.getByLabel('模擬刀位'),details=page.locator('.twin-details');
  const readout=page.locator('.twin-readout');
  const next=page.getByRole('button',{name:'下一段轉角減速'});
  const jump=step=>seek.fill(String(step));
  const tab=name=>page.getByRole('tab',{name,exact:true});

  await open();
  await expect(next).toHaveCount(0);
  const baseline=await page.evaluate(()=>{
    const {plan,elapsed_motion_s}=twinCache.get(partDraft).replay;
    return {cut:plan.trace.findIndex(m=>m.kind==='cut'),seconds:elapsed_motion_s};
  });
  await tab('逐條細節').click();
  await jump(baseline.cut);
  await expect(details).toContainText('240 → 120 mm/min');
  await expect(details).toContainText('120 mm/min · 14.000 s');
  await expect(details).not.toContainText('轉角減速');
  await tab('連續播放').click();

  op.corner_slowdown={angle_deg:30,min_feed_percent:50,distance_mm:1};
  await open();
  const info=await page.evaluate(async()=>{
    const {plan,elapsed_motion_s,readback}=twinCache.get(partDraft).replay;
    const {moves,corner_slowdown:summary}=plan.operations[0].plan;
    const slowed=plan.trace.flatMap((m,i)=>moves[m.source]?.segment_role==='corner'?[i]:[]);
    const low=slowed.find(i=>plan.trace[i].feed_mm_min===summary.min_feed_mm_min);
    const m=plan.trace[low];
    const {nc}=await nativeCall('post',partDraft);
    const cycle=await nativeCall('estimate-time',partDraft);
    return {summary,slowed,low,marked:toolpathCategories(moves).filter(k=>k==='corner').length,
      seconds:elapsed_motion_s,estimate:cycle.programmed_motion_s,
      entry:plan.trace.findIndex(m=>m.kind==='entry'),
      cut:plan.trace.findIndex(m=>m.kind==='cut'&&!m.feed_mm_min),
      line:m.nc_line,word:nc.split('\n')[m.nc_line-1],motion:m.motion_s,
      mapped:readback.source_map.some(s=>s.op===m.op && s.source===m.source &&
        s.first_line<=m.nc_line && m.nc_line<=s.last_line)};
  });
  expect(info.summary).toMatchObject({nominal_feed_mm_min:120,min_feed_mm_min:60});
  expect(info.summary.corners).toBeGreaterThan(0);
  expect(info.slowed).toHaveLength(info.summary.slowed_segments);
  expect(info.marked).toBe(info.summary.slowed_segments);
  expect(info.seconds).toBeGreaterThan(baseline.seconds);
  expect(info.estimate).toBeCloseTo(info.seconds,5);
  expect(info.mapped).toBe(true);
  expect(info.word).toContain('F60.0000000');
  await jump(0);
  await next.click();
  await expect(seek).toHaveValue(String(info.slowed[0]));
  await expect(tab('逐條細節')).toHaveAttribute('aria-selected','true');
  await expect(readout).toContainText('轉角減速 · F110.625 mm/min');
  await next.click();
  await expect(seek).toHaveValue(String(info.slowed[1]));
  await jump(info.low);
  await expect(details).toContainText('60 mm/min · '+info.motion.toFixed(3)+' s');
  await expect(details).toContainText('240 → 120 mm/min');
  await expect(details).toContainText('120 → 60 mm/min · 降幅 50%');
  await expect(readout).toContainText('轉角減速 · F60 mm/min');
  await expect(readout).toContainText('NC '+info.line+' ·');
  if(process.env.EDIT_EVIDENCE)await page.screenshot({path:h.path.join(process.env.EDIT_EVIDENCE,'corner-replay.png')});
  await jump(info.entry);
  await expect(details).toContainText('80 mm/min');
  await expect(details).not.toContainText('機台進給上限');
  await jump(info.cut);
  await expect(details).toContainText('120 mm/min');
  await expect(readout).not.toContainText('轉角減速');
  await jump(info.slowed.at(-1));
  await next.click();
  await expect(seek).toHaveValue(String(info.slowed[0]));
  expect(page.errors).toEqual([]);
  return 'Corner replay checked against capped feed, NC line map, estimates, entry and slowdown navigation.';
});
