'use strict';
const h=require('./harness.cjs');
const {expect}=h;

h.run(async({cleanup})=>{
  const browser=await h.launch();
  cleanup(()=>browser.close());
  const page=await h.newPage(browser,{viewport:{width:1366,height:768}});
  await page.context().setOffline(true);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html'),'utf8'));
  const bar=page.locator('.precision-bar'), mode=bar.getByLabel('模擬精度');
  const input=bar.getByLabel('自訂格距 mm');
  const apply=bar.getByRole('button',{name:'套用精度'});
  const actual=bar.locator('span').first();
  const open=async p=>{
    await page.evaluate(p=>{treeSelection=null;cadTwinMode=true;openPart(p,0,'cad');},p);
    await expect(mode).toHaveValue('auto',{timeout:30000});
    await expect(mode.locator('option')).toHaveText(['自動','快速','標準','高精度','極高精度','自訂']);
    await expect(bar.locator('output')).toHaveText(/預估記憶體 [\d.]+ MB · 運算負荷/);
  };
  const commit=async()=>{
    const prior=await mode.elementHandle();
    const target=(await bar.locator('output').innerText()).match(/預計格距 (.+? mm)/)[1];
    await apply.click();
    await page.waitForFunction(el=>!el.isConnected,prior,{timeout:45000});
    await expect(actual).toHaveText('實際格距 '+target);
    await expect(apply).toBeDisabled();
  };
  for(const name of ['arc','xz-sleeve','xyzc-dual-turn-mill']){
    const part=h.fixture(name+'.part.json');
    if(name==='arc')part.inspection_stock={min_mm:[-15,-15,-6],max_mm:[15,15,0]};
    await open(part);
    const saved=await page.evaluate(()=>JSON.stringify(partDraft));
    const seek=page.getByLabel('模擬刀位');
    await seek.fill('5');
    const initial=await actual.innerText();
    await mode.selectOption('fast');
    await expect(actual).toHaveText(initial);
    await commit();
    await expect(actual).not.toHaveText(initial);
    await expect(seek).toHaveValue('5');
    const cheap=await bar.locator('output').innerText();
    await mode.selectOption('custom');
    await expect(input).toHaveValue('0.01');
    await expect(bar).toContainText('已依網格上限調整');
    await input.fill('0');
    await expect(apply).toBeDisabled();
    await input.fill('0.5');
    await expect(bar).not.toContainText('已依網格上限調整');
    await commit();
    await expect(actual).toHaveText('實際格距 0.5 × 0.5 × 0.5 mm');
    await expect(bar.locator('output')).not.toHaveText(cheap);
    await mode.selectOption('auto');
    await commit();
    await expect(actual).toHaveText(initial);
    expect(await page.evaluate(()=>JSON.stringify(partDraft))).toBe(saved);
  }
  const small=h.fixture('arc.part.json');
  small.inspection_stock={min_mm:[-.5,-.5,-.5],max_mm:[.5,.5,0]};
  await open(small);
  await mode.selectOption('custom');
  await commit();
  await expect(actual).toHaveText('實際格距 0.01 × 0.01 × 0.01 mm');
  expect(await page.evaluate(()=>twinCache.get(partDraft).voxels.size)).toEqual([100,100,50]);
  await open(h.fixture('sloped-plate.part.json'));
  let previous=Infinity;
  for(const level of ['standard','high','ultra']){
    await mode.selectOption(level);
    await commit();
    const pitch=await page.evaluate(()=>twinCache.get(partDraft).stock.cell_mm[0]);
    expect(pitch).toBeLessThan(previous);
    previous=pitch;
  }
  await page.evaluate(()=>openLathe(CAM_LATHE));
  await expect(mode).toHaveValue('auto',{timeout:30000});
  const seek=page.getByLabel('刀路回放位置');
  await seek.fill('4');
  await mode.selectOption('custom');
  await commit();
  await expect(seek).toHaveValue('4');
  expect(await page.evaluate(()=>latheResult.simulation.playback.pitch_mm)).toBe(.01);
  expect(await page.evaluate(()=>JSON.stringify(latheDraft)===JSON.stringify(CAM_LATHE))).toBeTruthy();
  expect(page.errors).toEqual([]);
  return 'Precision selection, estimates, grid limits and retained playback verified across milling, turning and mill-turn.';
});
