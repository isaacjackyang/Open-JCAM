'use strict';
const h=require('./harness.cjs'),{pathToFileURL}=require('node:url');
const {expect}=h;
h.run(async({cleanup})=>{
  const browser=await h.launch();cleanup(()=>browser.close());
  const page=await h.newPage(browser,{viewport:{width:1400,height:950}});
  page.setDefaultTimeout(25000);
  await page.context().setOffline(true);
  page.on('dialog',d=>d.accept());
  await page.goto(pathToFileURL(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html')).href);
  const button=name=>page.getByRole('button',{name,exact:true});
  await button('新增工件專案').click();
  const dialog=page.locator('dialog[open]');
  await dialog.getByLabel('工件專案名稱').fill('CATALOG');
  await dialog.getByLabel('專案機台').selectOption('virtual-xyz');
  await dialog.getByLabel('專案刀庫').selectOption('millTypes');
  await button('建立並切換工件').click();
  await expect(dialog).toHaveCount(0);
  await h.stage(page,'刀具');
  const mill=h.fixture('milling-starter.tools.json'),turn=h.fixture('mill-turn-starter.tools.json');
  expect(await page.evaluate(()=>partDraft.tools)).toEqual(mill.tools);
  const data=await h.download(page,()=>button('匯出專案刀庫').click());
  expect(JSON.parse(data).tools).toEqual(mill.tools);
  const stats=await page.evaluate(()=>{
    const tools=[...CAM_MILL_LIBRARY.tools,...CAM_TURN_LIBRARY.tools];
    const keys=Object.keys(CAM_METHODS.methods);
    const rows=tools.map(tool=>{
      checkToolLibrary([tool]);
      const {cut,shank,collet,holder}=assemblyProfiles(tool);
      const points=[...cut,...shank,...collet,...holder];
      return {type:tool.cutter_type,compatible:keys.filter(k=>cutterFitsMethod(tool,k)),
        finite:points.every(([z,r])=>Number.isFinite(z+r)&&r>=0&&z>=0),
        setup:projectToolFromSetup(setupToolFromProject(tool))};
    });
    return rows;
  });
  expect(stats.map(r=>r.setup)).toEqual([...mill.tools,...turn.tools]);
  expect(stats).toHaveLength(34);
  expect(stats.every(r=>r.finite)).toBe(true);
  expect(stats.filter(r=>r.compatible.length===0)).toHaveLength(6);
  expect(stats.find(r=>r.type==='tap').compatible).toEqual(['tap']);
  expect(stats.find(r=>r.type==='reamer').compatible).toEqual(['ream']);
  expect(stats.find(r=>r.type==='lollipop').compatible).toEqual(['undercut_ball']);
  const p=h.fixture('sloped-plate.part.json');delete p.cad;
  p.operations=[{id:'A',tool:'T1',setup:'top',job:h.example('rect_profile')}];
  p.machine.bodies=[{id:'gauge',frame:'table',min_mm:[10,-1.6,8],max_mm:[12,-1.4,10]}];
  p.machine.collision_pairs=[['shank','gauge']];
  const result=await page.evaluate(async p=>{
    p.tools[0].shank_diameter_mm=4;
    const clear=await nativeCall('simulate',p);
    p.tools[0].shank_diameter_mm=8;
    const hit=await nativeCall('simulate',p);
    try{await nativeCall('post',p);throw Error('NC emitted');}
    catch(e){return {clear:clear.issues,hit:hit.issues,error:e.message};}
  },p);
  expect(result.clear).toEqual([]);
  expect(result.hit.some(i=>i.pair?.join('/')==='shank/gauge')).toBe(true);
  expect(result.error).toContain('gauge');
  expect(page.errors).toEqual([]);
  return '34 assembly profiles and setup transfers checked. 29 milling tools exported. Wider shank alone triggered a collision and blocked NC.';
});
