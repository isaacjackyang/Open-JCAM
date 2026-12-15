'use strict';
const h = require('./harness.cjs');
const { expect } = h;

h.run(async ({cleanup}) => {
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, {viewport:{width:1440,height:950}});
  await page.context().setOffline(true);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html'),'utf8'));
  const button = name => page.getByRole('button',{name,exact:true}).first();
  const orient = async () => {
    await page.locator('select[name=mount_side]').selectOption('front');
    await page.locator('select[name=handedness]').selectOption('left');
  };
  const direction = {mount_side:'front',handedness:'left'};
  await button('B 車床').click();
  await button('＋ 新增刀路').click();
  await orient();
  await button('計算刀路').click();
  await expect.poll(() => page.evaluate(() => partDraft.tools[0])).toMatchObject(direction);
  await button('C 車銑複合').click();
  await h.stage(page,'刀具');
  await page.getByLabel('整件刀庫項目').selectOption('1');
  await orient();
  await button('儲存整件刀庫').click();
  await expect.poll(() => page.evaluate(() => partDraft.tools[1])).toMatchObject({...direction,role:'live_axial'});
  expect(await page.evaluate(() => partDraft.tools[0].mount_side)).toBeUndefined();
  await h.menu(page,'車床');
  const canvas = page.locator('.lathe-view .lathe-solid');
  await expect(canvas).toBeVisible({timeout:30000});
  const seek = page.getByLabel('刀路回放位置');
  const [first, end] = await page.evaluate(() => [
    latheResult.simulation.playback.frames[0][0],latheResult.operations[0].moves.length
  ]);
  expect(first).toBeLessThan(end);
  const frame = () => page.evaluate(() => latheSections.get(latheResult.simulation.playback).frame);
  await seek.fill('0');
  expect(await frame()).toBe(0);
  await seek.fill(String(first));
  expect(await frame()).toBe(1);
  await button('XZ 剖面').click();
  await expect(seek).toHaveValue(String(first));
  await seek.fill('0');
  expect(await frame()).toBe(0);
  await button('實體切削').click();
  await expect(canvas).toBeVisible();
  await page.locator('.lathe-tabs').getByText('刀具',{exact:true}).click();
  await orient();
  expect(await page.evaluate(() => latheDraft.tools[0])).toMatchObject(direction);
  expect(page.errors).toEqual([]);
  return 'Per-tool mounting and live solid/section seeking verified offline.';
});
