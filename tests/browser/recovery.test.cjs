'use strict';
const h = require('./harness.cjs');
const {expect} = h;

h.run(async ({cleanup}) => {
  const browser=await h.launch();
  cleanup(()=>browser.close());
  const server=await h.staticServer();
  cleanup(()=>server.close());
  const page=await h.newPage(browser);
  const btn=(name,p=page)=>p.getByRole('button',{name,exact:true});
  const modes=['A 銑床 3–5 軸','B 車床','C 車銑複合'];
  const holes=page.getByRole('treeitem').filter({hasText:'holes'});
  const safe=p=>p.getByRole('spinbutton',{name:'淨空距離 (mm)',exact:true});
  const restore=p=>p.locator('.project-recovery').getByRole('button',{name:/復原草稿 ·/});
  async function change(p,value){
    await p.getByRole('treeitem').filter({hasText:'holes'}).click();
    await safe(p).fill(value);
    await safe(p).press('Tab');
  }
  let warned=0;
  page.on('dialog',async dialog=>{
    if(dialog.type()==='beforeunload')warned++;
    await dialog.accept();
  });
  const url=server.url+'/Open-JCAM-Setup.html';
  await page.goto(url);
  await expect(page.locator('.machine-modes button')).toHaveCount(3);
  await expect(page.locator('.machine-modes [data-unsaved]')).toHaveCount(0);
  await change(page,'9');
  await expect(page.locator('.machine-modes [data-unsaved]')).toHaveCount(1);
  await btn(modes[1]).click();
  await btn('＋ 新增刀路').click();
  await page.getByLabel('刀路名稱').fill('pending');
  await btn(modes[2]).click();
  await btn('自動車銑').click();
  await btn('計算並驗證').click();
  await btn('加入並模擬').click({timeout:60000});
  await expect(page.locator('.machine-modes [data-unsaved]')).toHaveCount(3,{timeout:30000});
  await expect.poll(()=>page.evaluate(()=>['mill','lathe','combined'].map(key=>
    JSON.parse(localStorage.getItem('open-jcam.recovery.v1.'+key)??'{}').generation))).toEqual([1,1,1]);
  await page.reload();
  h.assert(warned===1,'beforeunload warning');
  await expect(restore(page)).toHaveCount(3);
  // A clean start does not apply unsaved work without an explicit choice.
  await holes.click();
  await expect(safe(page)).toHaveValue('4');
  await restore(page).first().click();
  await expect(safe(page)).toHaveValue('9');
  await h.stage(page,'輸出');
  await expect(btn('回讀並匯出整件 NC')).toBeDisabled();
  await restore(page).first().click();
  await expect(page.getByLabel('刀路名稱')).toHaveValue('pending');
  await restore(page).first().click();
  await expect(btn(modes[2])).toHaveAttribute('aria-pressed','true');
  const downloaded=JSON.parse(await h.download(page,()=>btn('儲存工件專案').click()));
  expect(downloaded.operations.map(o=>o.job.method)).toEqual(['turn_od','live_axial','live_radial']);
  await btn(modes[0]).click();
  await holes.click();
  await expect(safe(page)).toHaveValue('9');
  expect(page.errors).toEqual([]);

  // New edits made before resolving the prior recovery slot survive a second
  // reload independently. The original remains available until the user acts.
  const retry=await h.newPage(browser);
  retry.on('dialog',dialog=>dialog.accept());
  await retry.goto(url);
  await change(retry,'9');
  await retry.reload();
  await expect(restore(retry)).toHaveCount(1);
  await change(retry,'11');
  await expect(retry.locator('.project-recovery')).toContainText('新修改僅暫存在此分頁');
  await retry.reload();
  await retry.getByRole('button',{name:/復原分頁暫存 ·/}).click();
  await expect(safe(retry)).toHaveValue('11');
  await restore(retry).click();
  await expect(safe(retry)).toHaveValue('9');

  // Reopen on a different native port with the same isolated data folder.
  const dir=h.tempDir();
  cleanup(()=>h.fs.rmSync(dir,{recursive:true,force:true}));
  const host=await h.serve(dir);
  let stopped=false;
  cleanup(()=>stopped?undefined:host.close());
  const first=await h.newPage(browser), other=await h.newPage(browser);
  await Promise.all([first.goto(host.url),other.goto(host.url)]);
  await expect(other.getByRole('treeitem').filter({hasText:'holes'})).toBeVisible();
  const written=first.waitForResponse(r=>r.url().endsWith('/recovery') && r.request().postDataJSON().action==='write');
  await change(first,'11');
  h.assert((await written).ok(),'native write');
  await change(other,'12');
  await expect(other.locator('.project-recovery')).toContainText('另一個視窗已更新');
  await host.close();
  stopped=true;
  const reopened=await h.serve(dir);
  cleanup(()=>reopened.close());
  const last=await h.newPage(browser);
  await last.goto(reopened.url);
  await restore(last).click();
  await expect(safe(last)).toHaveValue('11');
  await btn('放棄修改',last).click();
  await expect(safe(last)).toHaveValue('4');
  // Force an outstanding write to outlive the document.
  await last.route('**/recovery',route=>route.request().postDataJSON().action==='write'
    ? new Promise(resolve=>setTimeout(()=>{route.abort().catch(()=>{});resolve();},2500))
    : route.continue());
  last.on('dialog',dialog=>dialog.accept());
  const inFlight=last.waitForRequest(r=>r.url().endsWith('/recovery')&&r.postDataJSON().action==='write');
  await change(last,'12');
  await inFlight;
  await change(last,'13');
  await last.reload();
  await last.getByRole('button',{name:/復原分頁暫存 ·/}).click();
  await expect(safe(last)).toHaveValue('13');
  expect([...first.errors,...other.errors,...last.errors]).toEqual([]);
  return 'offline A/B/C recovery, unload warning, pending export lock, native restart and concurrent tab conflict';
});
