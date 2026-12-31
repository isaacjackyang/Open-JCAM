'use strict';
const h=require('./harness.cjs'),{expect}=h;
h.run(async({cleanup})=>{
  const dir=h.tempDir('open-jcam-auto-');
  cleanup(()=>h.fs.rmSync(dir,{recursive:true,force:true}));
  const server=await h.serve(dir,{OPEN_JCAM_FLEET_CONFIG:h.path.join(dir,'off.json')});
  cleanup(server.close);
  const browser=await h.launch();cleanup(()=>browser.close());
  const page=await h.newPage(browser,{viewport:{width:1540,height:1050}});
  page.setDefaultTimeout(150000);
  page.on('pageerror',e=>console.error(e.message,e.stack?.slice(0,250)));
  await page.goto(server.url);
  const before=await page.evaluate(()=>JSON.stringify(partDraft));
  await page.locator('[data-factory=open]').click();
  await page.locator('[data-factory=auto-demo]').click();
  const d=page.locator('.fa-desk'),get=k=>d.locator('[data-auto="'+k+'"]');
  const ready=async()=>{
    await expect(d).toHaveAttribute('data-status',/review|blocked|error/,{timeout:150000});
    if(process.env.OPEN_JCAM_GUARD_CAPTURE)console.log((await d.innerText()).slice(0,165));
  };
  await ready();
  await expect(get('programs').locator('tbody tr')).toHaveCount(2);
  await expect(get('ops').locator('tbody tr')).not.toHaveCount(0);
  if(process.env.OPEN_JCAM_GUARD_CAPTURE){
    await page.mouse.move(0,0);
    await d.screenshot({path:h.path.join(process.env.OPEN_JCAM_GUARD_CAPTURE,'auto.png')});
  }
  await get('quality').click();
  await expect(d.locator('[data-quality=panel]')).toBeVisible();
  await get('compare').click();
  await expect(get('strategies')).toBeVisible();
  await get('recipe').click();
  await expect(d.locator('.fp-card').first()).toBeVisible();
  await get('floor').click();
  if(await d.getAttribute('data-status')==='blocked'){
    await expect(get('next')).toHaveCount(0);
    await expect(get('review')).toBeVisible();
  }else{
    await expect(get('next')).toBeVisible();
    await get('next').click();
  }
  await get('edit').click();
  await expect(d.locator('.fa-picker canvas').first()).toBeVisible();
  await get('apply').click();
  await ready();
  const download=page.waitForEvent('download',{timeout:120000});
  await get('pack').click();
  const file=await download;
  const bytes=h.fs.readFileSync(await file.path());
  expect(bytes.readUInt32LE()).toBe(0x04034b50);
  expect(bytes.includes(Buffer.from("manifest.json"))).toBeTruthy();
  expect(bytes.includes(Buffer.from(".nc.txt"))).toBeFalsy();
  await get('batch').click();
  await get('input').setInputFiles([
    {name:"broken.cad.json",mimeType:"application/json",buffer:Buffer.from("{}")},
    {name:"pocket.step",mimeType:"application/step",buffer:h.fs.readFileSync(h.path.resolve('docs/demos/factory/pocket.step'))},
    {name:"pocket.txt",mimeType:"text/plain",buffer:Buffer.from("UNITS mm\n4X Ø6 THRU")},
    {name:"orphan.dxf",mimeType:"application/dxf",buffer:Buffer.from("0\nEOF")}
  ]);
  await expect(get('queue').locator("tbody tr")).toHaveCount(3);
  await expect(get('queue')).toContainText("pocket.txt");
  await expect(d).toContainText("orphan");
  await expect(get('open')).toHaveCount(3,{timeout:300000});
  await get('open').last().click();
  await ready();
  await expect(d).toContainText("pocket.step");
  await expect(get("ops")).toContainText("P9-001");
  await expect(get("ops")).toContainText("poly_profile");
  await expect(get("programs").locator("tbody tr")).toHaveCount(2);
  await get('close').click();
  await expect(d).toHaveCount(0);
  expect(await page.evaluate(()=>JSON.stringify(partDraft))).toBe(before);
});
