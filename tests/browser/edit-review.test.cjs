// Exercise the same offline Rust planner that the editor invokes. Do not
// replace the planner, posting, or the browser download in this test.
'use strict';
const h = require('./harness.cjs');
const {expect}=h;

h.run(async ({cleanup})=>{
  const browser=await h.launch();
  cleanup(()=>browser.close());
  const page=await h.newPage(browser,{viewport:{width:1366,height:768}});
  await page.context().setOffline(true);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html'),'utf8'));
  const btn=(name,host=page)=>host.getByRole('button',{name,exact:true});
  const op=id=>page.locator('.tree-row[data-op]').filter({hasText:id}).first();
  const param=k=>page.locator('.toolpath-editor [data-param="'+k+'"]');
  const safe=param('safe'), depth=param('depth');
  const dialog=page.locator('dialog.edit-review'), open=page.locator('.edit-review-open');
  const id=page.getByLabel('刀路名稱',{exact:true}), wait={timeout:60000};
  const status=page.locator('#status');
  async function review() {await open.click();await expect(dialog).toBeVisible();}
  const save=async()=>JSON.parse((await h.download(page,()=>btn('儲存工件專案').click())).toString());
  await op('holes').click();
  await safe.fill('9');
  await page.getByLabel('刀路加工工法',{exact:true}).selectOption('slot');
  await review();
  await btn('還原 加工工法',dialog).click();
  await expect(safe).toHaveValue('9');
  await review();
  const search=dialog.getByLabel('搜尋工法參數');
  await search.fill('depth');
  await search.press('Enter');
  await expect(depth).toBeFocused();
  await depth.fill('5');
  await review();
  await expect(dialog.locator('.edit-comparison')).toContainText('淨空距離');
  await expect(dialog.locator('.edit-comparison')).toContainText('4');
  await expect(dialog.locator('.edit-comparison')).toContainText('9');
  await btn('還原 '+await depth.getAttribute('aria-label'),dialog).click();
  await expect(depth).toHaveValue('6');
  await expect(safe).toHaveValue('9');
  await id.fill('rough');
  await depth.fill('');
  await review();
  await expect(dialog.locator('.edit-issue')).toHaveCount(2);
  await expect(btn('試算刀路',dialog)).toBeDisabled();
  await expect(btn('套用並重算',dialog)).toBeDisabled();
  await dialog.locator('.edit-issue').first().click();
  await expect(id).toBeFocused();
  await id.fill('holes');
  await op('rest').click();
  await page.locator('.pending-toolpaths button').filter({hasText:'holes'}).click();
  await expect(depth).toHaveValue('');
  await expect(btn('重新計算刀路')).toBeDisabled();
  await review();
  await dialog.locator('.edit-issue').click();
  await expect(depth).toBeFocused();
  await depth.fill('6');
  await review();
  // Cancel during the initial frame. The next request must still work.
  await btn('試算刀路',dialog).evaluate(b=>{b.click();b.click();});
  await expect(dialog).toContainText('已取消試算');
  await btn('試算刀路',dialog).click();
  await expect(dialog).toContainText('試算完成',wait);
  await expect(dialog.locator('.edit-check')).toContainText('僅供虛擬驗證');
  await expect(dialog.locator('.edit-trials canvas')).toHaveCount(2);
  await expect(dialog.locator('.edit-trials > div').first()).toContainText('至 4 mm');
  await expect(dialog.locator('.edit-trials > div').last()).toContainText('至 9 mm');
  const projections = ()=>dialog.locator('canvas').evaluateAll(list=>list.map(c=>c.toDataURL()));
  const heights=await projections();
  expect(heights[0]).not.toBe(heights[1]);
  await dialog.getByLabel('比對視圖').selectOption('xy');
  const top=await projections();
  expect(top[0]).toBe(top[1]);
  await dialog.getByLabel('比對視圖').selectOption('xz');
  const front=await projections();
  expect(front[0]).not.toBe(front[1]);
  await dialog.getByLabel('比對視圖').selectOption('z');
  if(process.env.EDIT_EVIDENCE)await dialog.screenshot({path:h.path.join(process.env.EDIT_EVIDENCE,'edit-review.png')});
  await page.setViewportSize({width:390,height:780});
  expect(await dialog.evaluate(d=>d.scrollWidth-d.clientWidth)).toBeLessThanOrEqual(1);
  expect(await dialog.locator('.edit-review-body').evaluate(d=>d.scrollWidth-d.clientWidth)).toBeLessThanOrEqual(1);
  if(process.env.EDIT_EVIDENCE)await dialog.screenshot({path:h.path.join(process.env.EDIT_EVIDENCE,'edit-review-390.png')});
  await page.setViewportSize({width:1366,height:768});
  await btn('關閉',dialog).click();
  expect((await save()).operations[3].job.parameters.safe).toBe(4);
  await review();
  await btn('套用並重算',dialog).click();
  await expect(status).toContainText('已計算 holes 的刀路',wait);
  const edited=await save();
  expect(edited.operations[3].job.parameters.safe).toBe(9);
  const nc=h.engine(['post'],edited).nc;
  expect(nc.split('\n')[893]).toMatch(/Z9\.0+/);
  // Replanning a renamed parent alone must retain the pending child's edits.
  await op('rest').click();await safe.fill('8');
  await op('rough').click();await id.fill('Stock1');
  await review();
  await expect(dialog.locator('.edit-dependents')).toContainText('rest');
  await btn('套用並重算',dialog).click();
  await expect(status).toContainText('已計算 Stock1 的刀路',wait);
  await op('rest').click();
  await expect(safe).toHaveValue('8');
  await expect(page.getByLabel('前刀剩料工序',{exact:true})).toHaveValue('Stock1');
  await op('Stock1').click();
  await id.fill('Stock2');
  await h.stage(page,'輸出');
  await expect(btn('回讀並匯出整件 NC')).toBeDisabled();
  await btn('重算受影響工序').click();
  await expect(status).toContainText('已重算 2 道修改',wait);
  const batch=await save();
  expect(batch.operations[0].id).toBe('Stock2');
  expect(batch.operations[1].stock_from).toBe('Stock2');
  expect(batch.operations[1].job.parameters.safe).toBe(8);
  expect(h.engine(['plan'],batch).trace.length).toBeGreaterThan(0);
  // Several pending toolpaths form one transaction. A later failure or an
  // intervening edit must leave the workpiece and both drafts untouched.
  const transaction=await page.evaluate(async()=>{
    const base=partDraft, source=operationWorkingCopy(base,3);
    const edits=[12,17].map(x=>{
      const item=newToolpathDraft(base,base.cad,source);
      item.job.parameters.holes=[[x,9]];
      return {kind:"draft",item};
    });
    const [first,last]=edits, drafts=partToolpathDrafts(base);
    treeSelection={kind:"draft",uid:last.item.uid};render();
    const apply=()=>computeToolpath(last,partTicket,null,()=>true,edits);
    const rejected=async promise=>{
      try{await promise;return false;}catch{
        return partDraft===base && partDraft.operations.length===4 && drafts.length===2;
      }
    };
    const pending=apply();
    const safe=document.querySelector('.toolpath-editor [data-param="safe"]');
    safe.value=7;safe.dispatchEvent(new Event("input",{bubbles:true}));
    const changed=await rejected(pending);
    last.item.job.parameters.depth=-1;
    const invalid=await rejected(apply());
    last.item.job.parameters.depth=6;
    const report=await planToolpathEdits(first,partTicket,null,()=>true,edits,undefined,true);
    const preview=partDraft===base && drafts.length===2 && report.summary.operations.length===6;
    await apply();
    return {changed,invalid,preview,applied:partDraft.operations.length,remaining:partToolpathDrafts(partDraft).length,
      safe:partDraft.operations[5].job.parameters.safe,selected:treeSelection.index};
  });
  expect(transaction).toEqual({changed:true,invalid:true,preview:true,applied:6,remaining:0,safe:7,selected:5});
  // Renaming a channel member must preserve its pairing.
  const paired=await h.newPage(browser);
  await paired.context().setOffline(true);
  await paired.setContent(h.fs.readFileSync(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html'),'utf8'));
  const dual=h.fixture('xyzc-dual-turn-mill.part.json');
  await paired.getByLabel('工件專案檔').setInputFiles(h.file('pair.part.json',dual,'application/json'));
  await paired.locator('.tree-row[data-op]').filter({hasText:'OD'}).first().click();
  await paired.getByLabel('刀路名稱',{exact:true}).fill('OD2');
  await paired.locator('.edit-review-open').click();
  await expect(paired.locator('.edit-dependents')).toContainText('face');
  await btn('套用並重算',paired).click();
  await expect(paired.locator('#status')).toContainText('已計算 OD2 的刀路',wait);
  const renamed=await paired.evaluate(()=>partDraft);
  expect(renamed.dual_channels[0].first).toBe('OD2');
  expect(h.engine(['inspect-summary'],renamed).events.count).toBe(0);
  // The second channel samples are stored in trace.peer.
  await paired.locator('.tree-row[data-op]').filter({hasText:'face'}).first().click();
  await paired.getByLabel('刀路名稱',{exact:true}).fill('face2');
  await paired.locator('.edit-review-open').click();
  const second=paired.locator('dialog.edit-review');
  await btn('試算刀路',second).click();
  await expect(second).toContainText('試算完成',wait);
  await expect(second.locator('.edit-trials canvas')).toHaveCount(2);
  const points=h.engine(['plan'],renamed).trace.filter(m=>m.peer?.op==='face').length;
  expect(points).toBeGreaterThan(0);
  await expect(second.locator('.edit-trials small').last()).toContainText(points+' 個機台位置');
  await btn('套用並重算',second).click();
  await expect(paired.locator('#status')).toContainText('已計算 face2 的刀路 · '+points+' 個機台位置',wait);
  expect(await paired.evaluate(()=>partDraft.dual_channels[0].second)).toBe('face2');
  expect(paired.errors).toEqual([]);
  expect(page.errors).toEqual([]);
  return 'Compared committed and draft paths, reverted one field, navigated two errors, canceled a preview, checked NC and preserved downstream stock edits across single and batch renames.';
});
