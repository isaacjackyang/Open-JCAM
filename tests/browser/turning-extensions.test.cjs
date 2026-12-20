// Independent XZ obstacles and synchronized virtual files, using the offline engine.
'use strict';
const h = require('./harness.cjs');
const {expect}=h;
h.run(async ({cleanup})=>{
  const browser=await h.launch();
  cleanup(()=>browser.close());
  const page=await h.newPage(browser,{viewport:{width:1366,height:768}});
  page.setDefaultTimeout(90000);
  await page.context().setOffline(true);
  await page.setContent(h.fs.readFileSync(process.env.OPEN_JCAM_TEST_PAGE || h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html'),'utf8'));
  const button=name=>page.getByRole('button',{name,exact:true});
  const settle=()=>page.waitForFunction(()=>!latheBusy && !!latheResult && !latheStale);
  await h.menu(page,'車床');
  await settle();
  await button('毛坯與輪廓').click();
  const component=page.getByLabel('對向機件');
  await component.selectOption('sub_spindle');
  await button('計算刀路與模擬').click();
  await settle();
  h.assert(await page.evaluate(()=>latheResult.simulation.collisions.some(h=>h.kind==='sub_spindle')),'expected opposing spindle contact');
  await button('XZ 剖面').click();
  await expect(page.locator('.lathe-view canvas')).toBeVisible();
  await component.selectOption('tailstock');
  await page.getByLabel('前端 Z mm',{exact:true}).fill('80');
  await page.getByLabel('前端 Z mm',{exact:true}).press('Tab');
  await button('計算刀路與模擬').click();
  await settle();
  h.assert(await page.evaluate(()=>latheResult.simulation.collision_count===0),'the retracted tailstock must clear the shaft');
  await button('NC 輸出').click();
  await page.locator('select[data-field="controller"]').selectOption('fanuc');
  const nc=['G18 G21 G40 G99','T0101','G97 S750 M3','G0 X54. Z3.','G71 U2. R0.5',
    'G71 P100 Q130 U0.4 W0.1 F0.2','N100 G0 X36.','N110 G1 Z-10. F0.08',
    'N120 X42. Z-13.','N130 Z-24.','G70 P100 Q130','M30'].join('\n');
  await page.getByLabel('NC 程式').fill(nc);
  await button('讀回並重跑模擬').click();
  await expect(page.locator('.lathe-check')).toContainText('第 5 行 G71 已展開',{timeout:90000});
  await expect(page.locator('.lathe-check')).toContainText('第 11 行 G70 已展開');
  await expect(button('下載 NC')).toBeDisabled();
  const simple=h.fixture('lathe-shaft.lathe.json');
  simple.machine.controller='fanuc';
  simple.profile.od=[[0,28],[-15,28],[-15,36],[-26,36]];
  simple.operations=[{id:'rough',method:'rough',tool:'T1',doc_mm:2,allowance_mm:0.2,feed_mm_rev:0.25}];
  await page.evaluate(job=>{latheTab='operations';openLathe(job);},simple);
  await settle();
  await page.getByRole('checkbox',{name:'FANUC G71'}).check();
  await page.getByRole('checkbox',{name:'G70'}).check();
  await button('計算刀路與模擬').click();
  await settle();
  await button('NC 輸出').click();
  await button('產生 NC').click();
  await expect(button('下載 NC')).toBeEnabled({timeout:30000});
  const generated=await page.getByLabel('NC 程式').inputValue();
  h.assert(generated.includes('G71 P')&&generated.includes('G70 P'),'paired G71/G70 output');
  const thread={version:1,kind:'lathe',machine:{controller:'fanuc'},
    stock:{od_mm:20,length_mm:40,front_mm:0},profile:{od:[[0,20],[-34,20]]},chuck:{z_mm:-35},
    tools:[{id:'T7',type:'thread',insert:{angle_deg:60,tip_radius_mm:0.1}}],
    operations:[{id:'thread',method:'thread',tool:'T7',pitch_mm:1.5,d_mm:20,z_start_mm:3.75,
      z_end_mm:-23.25,depth_mm:0.92,first_depth_mm:0.23,infeed:'radial',rpm:600}]};
  await page.evaluate(job=>{latheTab='operations';openLathe(job);},thread);
  await settle();
  await page.getByRole('checkbox',{name:'FANUC G76'}).check();
  await button('計算刀路與模擬').click();
  await settle();
  await button('NC 輸出').click();
  await button('產生 NC').click();
  await expect(button('下載 NC')).toBeEnabled({timeout:30000});
  await expect(page.getByLabel('NC 程式')).toHaveValue(/G76 P.*\nG76 X/);
  await page.evaluate(p=>{treeSelection=null;cadTwinMode=true;openPart(p,0,'cad');},h.fixture('xyzc-dual-turn-mill.part.json'));
  await expect(page.locator('.twin-readout')).toBeVisible({timeout:30000});
  await h.stage(page,'輸出');
  const post=button('匯出雙通道虛擬程式');
  await expect(post).toBeEnabled({timeout:30000});
  await h.download(page,()=>post.click());
  const laneFiles=[];
  for(const key of ['CH1','CH2']){
    const text=String(await h.download(page,()=>button('下載 '+key).click()));
    h.assert(JSON.parse(text.split('\n')[0]).virtual===true,'only virtual programs are supported');
    laneFiles.push(text);
    await page.locator('.dual-files').getByLabel(key,{exact:true}).setInputFiles(h.file(key+'.jsonl',text));
  }
  await button('回讀兩通道同步檔').click();
  const status=page.locator('.dual-files [role=status]');
  await expect(status).toContainText('兩通道握手',{timeout:30000});
  await page.locator('.dual-files').getByLabel('CH2',{exact:true}).setInputFiles(h.file('bad.jsonl',laneFiles[1].replace('CH1.ready','bad')));
  await button('回讀兩通道同步檔').click();
  await expect(status).toContainText('CH2 handshake',{timeout:30000});
  expect(page.errors).toEqual([]);
  return 'Stationary tailstock, subspindle, virtual canned cycles, channel handshake and tamper detection passed.';
});
