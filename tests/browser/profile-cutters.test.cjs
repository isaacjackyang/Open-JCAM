// Exercise the installed, offline workbench through the same header as the other browser tests.
'use strict';
const h = require('./harness.cjs');
const { expect } = h;
h.run(async ({cleanup}) => {
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, {viewport:{width:1440,height:990}});
  page.setDefaultTimeout(12000);
  await page.context().setOffline(true);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html'),'utf8'));
  const button = name => page.getByRole('button',{name,exact:true});
  const field = label => page.getByLabel(label,{exact:true}).filter({visible:true});
  await h.menu(page,'工法庫');
  for (const [method, role, dimensions, params] of [
    ['slot','bull',{'刀尖圓角 R (mm)':'.5'},{corner_radius_mm:0.5}],
    ['t_slot','t_slot',{'刀頸直徑 (mm)':'1.8','刀頭軸向厚度 (mm)':'1.6'},{neck:1.8,head_h:1.6}],
    ['engrave','v',{'刀具夾角 (°)':'60','刀尖 R (mm，0 為尖端)':'0'},{angle:60,tip_radius_mm:0}],
  ]) {
    await field('加工工法').selectOption(method);
    await field('刀型').selectOption(role);
    await field('選擇直徑').selectOption('4');
    await field('刀號').fill('17');
    for (const [label,value] of Object.entries(dimensions)) await field(label).fill(value);
    if (role==='bull') {
      await field('刀尖圓角 R (mm)').fill('2');
      await expect(button('計算工法刀路')).toBeDisabled();
      await field('刀尖圓角 R (mm)').fill('.5');
    }
    for (const radius of role==='v' ? [0,0.25] : [null]) {
      if (radius!==null) {
        await field('刀尖 R (mm，0 為尖端)').fill(String(radius));
        params.tip_radius_mm=radius;
      }
      await expect(page.locator('.tool-selector canvas')).toBeVisible();
      const draft = JSON.parse(await h.download(page,()=>button('儲存工法專案').click()));
      expect(draft.tool_selection.slot).toEqual(17);
      expect(draft.parameters).toMatchObject(params);
    }
  }
  await page.evaluate(() => {
    const base=partDraft.tools[0];
    for(const [slot,role,props] of [[21,'bull',{corner_radius_mm:.6}],
      [22,'t_slot',{neck_diameter_mm:2.1,head_thickness_mm:1.5}],
      [23,'v',{v_angle_deg:60,tip_radius_mm:.15}]]){
      partDraft.tools.push({...base,id:'C'+slot,slot,role,...props});
    }
  });
  for(const [method,slot,label,value] of [['slot',21,'刀尖圓角 R (mm)','0.6'],
      ['t_slot',22,'刀頭軸向厚度 (mm)','1.5'],['engrave',23,'刀尖 R (mm，0 為尖端)','0.15']]){
    await field('加工工法').selectOption(method);
    await button('自動對應').click();
    await field('刀路刀具').selectOption('C'+slot);
    await expect(field('刀號')).toHaveValue(String(slot));
    await expect(field(label)).toHaveValue(value);
    await expect(field(label)).not.toBeEditable();
  }
  await h.stage(page,'刀具');
  const tools = JSON.parse(await h.download(page,()=>button('匯出專案刀庫').click())).tools;
  expect(tools.find(t=>t.slot===23).tip_radius_mm).toBe(.15);
  expect(page.errors).toEqual([]);
});
