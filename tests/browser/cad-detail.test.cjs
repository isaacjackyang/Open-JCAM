'use strict';
const h=require('./harness.cjs');
const {expect}=h;

h.run(async({cleanup})=>{
  const data=h.tempDir();
  cleanup(()=>h.fs.rmSync(data,{recursive:true,force:true}));
  const host=await h.serve(data);
  cleanup(host.close);
  const browser=await h.launch();
  cleanup(()=>browser.close());
  const page=await h.newPage(browser,{viewport:{width:1440,height:900}});
  page.setDefaultTimeout(45000);
  await page.goto(host.url);
  const bar=page.locator('.cad-stage .cad-detail'), level=bar.locator('select');
  const apply=bar.getByRole('button',{name:'套用顯示精細度'});
  const output=bar.locator('output');
  const view=page.locator('.cad-stage .cad-viewport .axis-canvas');
  const open=async name=>{
    await page.evaluate(([name,bytes])=>importWorkbenchFile(new File([bytes],name)),
      [name,h.fs.readFileSync(h.path.join(h.ROOT,'examples',name),'utf8')]);
    await expect(level).toHaveValue('auto',{timeout:45000});
  };
  const change=async value=>{
    await level.selectOption(value);
    await apply.click();
    await expect(level).toBeEnabled({timeout:45000});
    await expect(apply).toBeDisabled();
    await expect(bar.locator('.precision-note')).toBeEmpty();
  };
  await open('drill-plate.step');
  await expect(level.locator('option')).toHaveText(['自動','快速','標準','高精度','極高精度','自訂']);
  await page.getByLabel('STEP 加工工法').selectOption('drill');
  await page.getByLabel('STEP 視角').selectOption('top');
  const edges=page.getByLabel('STEP 原生邊');
  await edges.selectOption(['Edge10']);
  const old=await page.evaluate(()=>[JSON.stringify(cadModel),partTicket,cadRevision]);
  let loads=0;
  page.on('request',r=>{if(r.headers()['x-axiscam-display']==='1')loads++;});
  await change('high');
  await expect(output).toContainText('0.01 mm');
  await expect(edges).toHaveValues(['Edge10']);
  const box=await view.boundingBox();
  const scale=(box.height-32)/Math.hypot(24,16,5);
  await view.click({position:{x:box.width/2+8*scale,y:box.height/2}});
  await expect(edges).toHaveValues(['Edge10','Edge11']);
  await page.getByLabel('量測',{exact:true}).first().check();
  await page.getByLabel('量測對象 A').selectOption('edge:Edge10');
  const result=page.getByLabel('量測結果');
  const original=await result.innerText();
  await change('auto');
  await change('custom');
  expect(loads).toBe(1);
  await expect(page.getByLabel('顯示弦差 mm',{exact:true})).toHaveValue('0.01');
  await expect(edges).toHaveValues(['Edge10','Edge11']);
  expect(await result.innerText()).toBe(original);
  expect(await page.evaluate(()=>[JSON.stringify(cadModel),partTicket,cadRevision])).toEqual(old);

  await open('lathe-shaft.step');
  await page.getByLabel('STEP 原生面').selectOption('Face2');
  await change('ultra');
  await expect(page.getByLabel('STEP 原生面')).toHaveValues(['Face2']);
  expect(await page.evaluate(()=>cadTriangleCount(cadDisplayStates.get(cadModel).model)>cadTriangleCount(cadModel))).toBe(true);
  const widths=await view.evaluate(async c=>{
    const full=c.width;
    c.dispatchEvent(new WheelEvent('wheel',{deltaY:-1}));
    await new Promise(r=>requestAnimationFrame(r));
    return [full,c.width];
  });
  expect(widths[1]).toBeLessThan(widths[0]);
  await expect.poll(()=>view.evaluate(c=>c.width)).toBe(widths[0]);
  await open('open-cylinder.igs');
  await change('high');
  await expect(output).toContainText('0.01 mm');

  // Without a reader, custom input controls sample density only.
  await page.evaluate(()=>{document.querySelector('meta[name="axiscam-step"]').remove();render();});
  await level.selectOption('custom');
  const factor=page.getByLabel('顯示取樣倍率');
  await factor.fill('0');
  await expect(apply).toBeDisabled();
  await factor.fill('1.75');
  await apply.click();
  await expect(output).toContainText('固定網格');
  await expect(output).toContainText('1.75×');
  expect(page.errors).toEqual([]);
  return 'CAD display refinement preserves native selections and measurements, caches meshes and restores full quality after motion.';
});
