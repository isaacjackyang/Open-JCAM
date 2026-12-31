'use strict';
const h=require('./harness.cjs');
const {expect}=h;
const {pathToFileURL}=require('node:url');

// Use Chromium's own vector PDF writer, independent of the PDF.js reader.
// The second sheet has only paths and must trigger a review warning.
async function drawing(browser){
  const source=await h.newPage(browser,{offline:true});
  try{
    await source.setContent('<style>body{font:14pt/1.8 Arial}svg{page-break-before:always;display:block}</style>'+
      '<div>UNITS mm<br>X = 120<br>Y = 81 ±0.1<br>2X Ø6 THRU<br>Ra 1.6</div>'+
      '<svg width="360" height="200"><rect width="300" height="180" fill="none" stroke="black"/></svg>');
    return await source.pdf();
  }finally{await source.close();}
}
h.run(async({cleanup})=>{
  const browser=await h.launch();cleanup(()=>browser.close());
  const pdf=await drawing(browser);
  const page=await h.newPage(browser,{viewport:{width:1520,height:1080},offline:true});
  page.setDefaultTimeout(60000);
  const external=[];
  page.on('request',r=>{if(/^https?:/i.test(r.url()))external.push(r.url());});
  await page.goto(pathToFileURL(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html')).href);
  const work=page.locator('.factory-dialog'),dialog=page.locator('.feng-dialog'),body=dialog.locator('.feng-body');
  const tab=id=>dialog.locator('[data-engineering="'+id+'"]').click();
  const machine=id=>body.locator('[data-machining="'+id+'"]');
  const twin=id=>body.locator('[data-twin="'+id+'"]');
  const review=id=>body.locator('[data-drawing="'+id+'"]');
  const rows=status=>review('results').locator('tr[data-result="'+status+'"]');
  const capture=async name=>{
    if(process.env.OPEN_JCAM_GUARD_CAPTURE){
      await page.mouse.move(0,0);
      await dialog.screenshot({path:h.path.join(process.env.OPEN_JCAM_GUARD_CAPTURE,name+'.png')});
    }
  };
  const draft=()=>page.evaluate(()=>JSON.stringify(partDraft));
  await page.locator('[data-factory=open]').click();
  const original=await draft();
  await work.locator('[data-factory=engineering-demo]').click();
  await tab('machining');
  await expect(body.locator('[data-machining-metric=material]')).toHaveText('6061-T6');
  await expect(machine('feature')).toHaveCount(7);
  await expect(body.locator('[data-machining-metric=tools]')).toHaveText('4');
  await expect(body.locator('[data-feature-id="A-F12"]')).toHaveAttribute('aria-pressed','true');
  await expect(body.locator('.fmc-preview svg path.feed')).toBeVisible();
  await expect(machine('path').locator('option')).toHaveCount(3);
  await capture('engineering');
  await machine('path').selectOption({index:1});
  await expect(machine('native')).toBeHidden();
  await machine('path').selectOption({index:0});
  await machine('native').click();
  await expect(body.locator('.fmc output')).toContainText('原生單道工法',{timeout:30000});
  await machine('reset').click();
  await expect(body.locator('.fmc output')).toContainText('試排刀路');
  await body.locator('[data-feature-id="A-F18"]').click();
  await expect(body.locator('.fmc-preview svg .slot.active')).toBeVisible();

  await tab('fixture');
  const options=body.locator('[data-fixture=options]'),preview=body.locator('.feng-map svg');
  await expect(options).toBeVisible();
  await expect(options).toContainText('83 /');
  await expect(options).toContainText('123 /');
  await expect(preview).toBeVisible();
  await expect(body).toContainText('XYZ (0, 80, -20)');
  await expect(options.getByRole('button',{name:'套用並重算'})).toHaveCount(0);
  await capture('fixture');
  const rotated=options.locator('tbody tr').filter({hasText:'123 /'}).first();
  const first=await preview.innerHTML();
  await rotated.locator('button').first().click();
  await expect(rotated).toHaveClass(/chosen/);
  expect(await preview.innerHTML()).not.toBe(first);
  await body.getByRole('button',{name:'查看壓板候選位置'}).click();
  await expect(body).toContainText('橙色為壓板可再檢查的位置');

  await tab('twin');
  await expect(twin('trial')).toBeVisible();
  await expect(twin('nc')).toHaveCount(0);
  await twin('demo').click();
  await expect(twin('scene').locator('canvas')).toBeVisible();
  await expect(twin('first')).toBeVisible();
  await twin('first').click();
  await expect(twin('hold')).toBeVisible();
  await expect(twin('hold')).toContainText('C1');
  await expect(twin('position')).toContainText('mm');
  const paused=await twin('seek').inputValue();
  await expect(twin('play')).toBeDisabled();
  await twin('work').click();
  await capture('twin');
  await twin('reset').click();
  await expect(twin('removed')).toHaveText('0.00');
  await twin('next').click();
  await expect(twin('seek')).toHaveValue('1');
  await twin('prev').click();
  await expect(twin('seek')).toHaveValue('0');
  await twin('play').click();
  await expect(twin('play')).toBeDisabled({timeout:20000});
  await expect(twin('seek')).toHaveValue(paused);

  await tab('drawing');
  await review('demo').click();
  await expect(rows('mismatch')).toHaveCount(1);
  await expect(rows('mismatch')).toContainText('80 mm');
  await expect(rows('candidate').filter({hasText:'2X Ø6'})).toContainText('H1 · H2');
  await expect(rows('unknown')).toHaveCount(2);
  await capture('drawing');
  await review('file').setInputFiles(h.file('sheet.pdf',pdf,'application/pdf'));
  await expect(review('results')).toContainText('sheet.pdf');
  await expect(review('results')).toContainText('頁次 2');
  await expect(rows('mismatch')).toHaveCount(1);
  await expect(rows('mismatch')).toContainText('80.9 – 81.1 mm');
  await expect(rows('candidate').filter({hasText:'2X Ø6'})).toContainText('找到 2 孔');
  await expect(review('manual')).toBeVisible();
  await review('manual').fill('UNITS mm\nZ=21\nRa 3.2');
  await review('review').click();
  await expect(rows('mismatch')).toHaveCount(2);
  await tab('machining');await tab('drawing');
  await expect(rows('mismatch')).toHaveCount(2);
  await review('clear').click();
  await expect(review('results')).toBeEmpty();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  const ready=()=>page.waitForFunction(()=>document.querySelector('.factory-dialog .fac-body')?.inert===false);
  await ready();

  // Ensure the real workpiece is compared independently of the tutorial.
  await work.locator('.fac-head input[type=file]').first().setInputFiles(h.path.join(h.ROOT,'docs/demos/factory/two-side.cad.json'));
  await ready();
  await expect(work.locator('output').first()).not.toHaveClass(/bad/);
  await expect(work.locator('[data-group]')).toHaveCount(3);
  await work.locator('[data-factory=engineering]').click();
  await tab('drawing');
  await expect(review('results')).toBeEmpty();
  const dxf=[0,'SECTION',2,'HEADER',9,'$INSUNITS',70,4,0,'ENDSEC',0,'SECTION',2,'ENTITIES',
    0,'DIMENSION',70,0,42,100,1,'X = <>',0,'TEXT',1,'Y = 65',
    0,'TEXT',1,'4X %%c8 THRU',0,'TEXT',1,'2X %%c10 DEPTH 5',0,'ENDSEC',0,'EOF'].join('\n');
  await review('file').setInputFiles(h.file('jc-008.dxf',dxf));
  await expect(rows('candidate')).toHaveCount(3);
  await expect(rows('mismatch')).toContainText('64 mm');
  await expect(rows('candidate').filter({hasText:'Ø8'})).toContainText('找到 4 孔');
  await expect(rows('candidate').filter({hasText:'Ø10'})).toContainText('找到 2 孔');
  expect(await draft()).toEqual(original);
  expect(external).toEqual([]);
  expect(page.errors).toEqual([]);
});
