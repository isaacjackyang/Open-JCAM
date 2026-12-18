'use strict';
const h=require('./harness.cjs');
const {expect}=h;
const {pathToFileURL}=require('node:url');

h.run(async({cleanup})=>{
  const browser=await h.launch();
  cleanup(()=>browser.close());
  const page=await h.newPage(browser,{viewport:{width:1366,height:860}});
  await page.context().setOffline(true);
  await page.goto(pathToFileURL(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html')).href);
  const button=(name,host=page)=>host.getByRole('button',{name,exact:true});
  const field=(name,host=page)=>host.getByLabel(name,{exact:true});
  const current=()=>page.evaluate(()=>partDraft);
  const wait={timeout:60000};
  async function install() {
    await page.evaluate(()=>{
      const part=structuredClone(partDraft);
      part.material_id='6061-T6';
      part.machine.max_spindle_rpm=6000;
      part.machine.max_cutting_feed_mm_min=500;
      for(const tool of part.tools) {
        if(tool.role==='turn')tool.presets=[{material_id:part.material_id,speed_mode:'vc',speed:105.56,
          feed_mode:'rev',feed:0.15,entry_feed_mm_min:60,down_mm:1.25}];
        if(tool.role==='live_axial')tool.presets=[{material_id:part.material_id,speed_mode:'rpm',speed:1500,
          feed_mode:'rev',feed:0.08}];
      }
      openPart(part,0,'cad');
    });
  }
  async function download() {
    await h.stage(page,'輸出');
    const post=button('回讀並匯出整件 NC');
    await expect(post).toBeEnabled(wait);
    const nc=String(await h.download(page,()=>post.click()));
    const project=await current();
    expect(h.engine(['verify'],{project,nc}).lines).toBeGreaterThan(0);
    return nc;
  }
  await button('B 車床').click();
  await install();
  await field('退刀距離').fill('3.25');
  await expect(page.locator('.preset-preview')).toContainText('1200 rpm',wait);
  await button('帶入材料配方').click();
  await expect(field('切削條件來源')).toHaveValue('manual');
  await expect(field('主軸 rpm')).toHaveValue('1200');
  await expect(field('進給 mm/min')).toHaveValue('180');
  await expect(field('入刀進給 mm/min')).toHaveValue('60');
  await expect(field('每刀切深')).toHaveValue('1.25');
  await expect(field('退刀距離')).toHaveValue('3.25');
  await button('加入輪廓工序').click();
  await expect(button('更新輪廓工序')).toBeVisible(wait);
  const nc=await download();
  for(const word of ['S1200 M3','Z3.2500000','F60.0000000','F180.0000000'])expect(nc).toContain(word);

  await button('C 車銑複合').click();
  await install();
  await button('自動車銑').click();
  const dialog=page.locator('.compound-batch');
  const [turn,axial,radial]=[0,1,2].map(i=>dialog.locator('fieldset').nth(i));
  await field('淨空距離 mm',axial).fill('6');
  await field('軸向孔深 mm',axial).fill('4');
  await button('帶入材料配方',turn).click();
  await button('帶入材料配方',axial).click();
  await expect(button('帶入材料配方',radial)).toHaveCount(0);
  await expect(field('每刀切深',turn)).toHaveValue('1.25');
  await expect(field('動力刀轉速 rpm',axial)).toHaveValue('1500');
  await expect(field('鑽孔進給 mm/min',axial)).toHaveValue('120');
  await expect(field('淨空距離 mm',axial)).toHaveValue('6');
  await button('計算並驗證').click();
  await expect(button('加入並模擬')).toBeEnabled(wait);
  await field('加入後編輯工序').selectOption('OP2');
  await button('加入全部並編輯').click();
  await expect(field('刀路名稱')).toHaveValue('OP2');
  expect((await current()).operations.map(op=>!!op.manual_cutting)).toEqual([true,true,false]);
  const live=await download();
  expect(live).toContain('M105 P1500');
  expect(live).toMatch(/Z-4\.0000000 C0\.0000000 F12\.0000000/);
  expect(page.errors).toEqual([]);
  return 'Matched turning Vc and fn with stock diameter, preserved clearance and verified the live axial feed through G93.';
});
