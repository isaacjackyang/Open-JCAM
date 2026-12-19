'use strict';
const h = require('./harness.cjs');
const { expect } = h;

h.run(async ({ cleanup }) => {
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, { viewport: { width: 1280, height: 800 } });
  await page.context().setOffline(true);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT, 'dist/Open-JCAM-Setup.html'), 'utf8'));
  const button = name => page.getByRole('button', { name, exact: true });
  const dialog = page.locator('.dual-editor');
  const mixed = dialog.getByRole('checkbox', { name: '車銑同切' });
  const twin = dialog.getByRole('checkbox', { name: '雙銑同切' });
  const preview = button('試算排程');
  const apply = button('套用並模擬');
  const delay = dialog.getByLabel('CH2 延遲（秒）').first();
  const summary = dialog.locator('.dual-summary');
  const open = async part => {
    await page.evaluate(p => {
      treeSelection = null;
      cadTwinMode = false;
      openPart(p, 0, 'cad');
    }, part);
    await page.locator('.compound-tools').getByRole('button', { name: '雙通道加工' }).click();
    await expect(dialog).toBeVisible();
  };

  // The scheduler checks the entire part, including unpaired operations.
  for (const [change, message] of [
    [p => { p.machine.park[4] = 12; }, 'C 軸停靠角'],
    [p => { p.operations[2].after = [{ kind: 'stop' }]; }, '自訂機台動作'],
    [p => {
      p.setups.push({ ...p.setups[0], id:'back', wcs:55 });
      p.operations[2].setup = 'back';
    }, '須使用同一裝夾'],
  ]) {
    const part = h.fixture('xzc-sleeve.part.json');
    change(part);
    await open(part);
    await expect(dialog).toContainText(message);
    await expect(mixed).toBeDisabled();
    await expect(preview).toBeDisabled();
    await expect(apply).toBeDisabled();
    await button('取消').click();
  }

  const thread = h.fixture('xyzc-dual-turn-mill.part.json');
  thread.operations[0].job = h.example('turn_thread');
  await open(thread);
  await expect(mixed).toBeDisabled();
  await expect(dialog).toContainText('螺紋同步');
  await expect(dialog).toContainText('原配對已失效');
  await expect(button('全部分開加工')).toBeEnabled();
  await button('取消').click();

  const pending = h.fixture('xzc-sleeve.part.json');
  await open(pending);
  await button('取消').click();
  await page.evaluate(() => toolpathDirty.add(partDraft.operations[0]));
  await button('雙通道加工').click();
  await expect(dialog).toContainText('未完成的刀路修改');
  await expect(mixed).toBeDisabled();
  await button('取消').click();
  await page.evaluate(() => toolpathDirty.delete(partDraft.operations[0]));

  // A wrap at a fixed C is an axial cut. A changing C conflicts with turning.
  const wrap = h.fixture('xzc-sleeve.part.json');
  wrap.operations.splice(1, 1);
  await open(wrap);
  await expect(mixed).toBeDisabled();
  await button('取消').click();
  wrap.operations[1].job.parameters.wrap = [[0, 0], [10, 0]];
  await open(wrap);
  await mixed.check();
  await preview.click();
  await expect(summary).toContainText('OD + wrap');
  await button('取消').click();
  expect(await page.evaluate(() => partDraft.dual_channels)).toBeUndefined();

  const part = h.fixture('xzc-sleeve.part.json');
  await open(part);
  await expect(apply).toBeDisabled();
  await expect(button('全部分開加工')).toBeDisabled();
  await mixed.check();
  await twin.check();
  await expect(mixed).not.toBeChecked();
  await mixed.check();
  await expect(twin).not.toBeChecked();
  await delay.fill('86400');
  await preview.click();
  await expect(dialog.getByRole('status')).toContainText('縮短延遲');
  await delay.fill('0.2');
  await preview.click();
  await expect(summary).toContainText('同時進給');
  await expect(summary.locator('b')).toHaveText(['OD + bolt', 'wrap']);
  expect(await page.evaluate(() => partDraft.dual_channels)).toBeUndefined();

  // A late plan response must not apply settings that have since changed.
  await page.evaluate(() => {
    const original = nativeCall;
    nativeCall = (command, ...args) => {
      if (command !== 'plan') return original(command, ...args);
      nativeCall = original;
      return new Promise(resolve => { window.finishOldPlan = () => resolve({}); });
    };
  });
  await apply.click();
  await expect(apply).toBeDisabled();
  await delay.fill('0.3');
  await expect(summary).toHaveCount(0);
  await page.evaluate(() => { window.finishOldPlan(); delete window.finishOldPlan; });
  await expect(dialog).toBeVisible();
  await expect(apply).toBeEnabled();
  expect(await page.evaluate(() => partDraft.dual_channels)).toBeUndefined();
  await apply.click();
  await expect(page.locator('.twin-readout')).toBeVisible({ timeout: 30000 });
  expect(await page.evaluate(() => partDraft.dual_channels[0])).toMatchObject({
    first: 'OD', second: 'bolt', mode: 'turn_mill', delay_s: 0.3,
  });
  await h.stage(page, '輸出');
  const post = button('匯出雙通道虛擬程式');
  await expect(post).toBeEnabled({ timeout: 30000 });
  const nc = String(await h.download(page, () => post.click()));
  const [header, ...moves] = nc.trim().split(/\r?\n/).map(line => JSON.parse(line));
  expect(header).toMatchObject({ format: 'open-jcam-dual-v1', virtual: true });
  expect(header.pairs[0].delay_s).toBe(0.3);
  const map = JSON.parse(String(await h.download(page, () => button('下載 NC 行號對照').click())));
  expect(map).toHaveLength(moves.length);
  expect(map.some(m => m.op === 'OD' && m.peer_op === 'bolt')).toBe(true);
  expect(map.some(m => m.op === 'wrap' && m.peer_op === null)).toBe(true);
  await button('檢視車銑程式').click();
  const viewer = page.locator('.mt-program');
  const ops = viewer.locator('.mt-op-list button');
  const editor = viewer.getByLabel('車銑程式文字');
  await expect(ops).toHaveCount(3);
  await expect(ops.nth(0)).toContainText('CH1 · OD');
  await expect(ops.nth(1)).toContainText('CH2 · bolt');
  await ops.nth(1).click();
  const selected = await editor.evaluate(box => box.value.slice(box.selectionStart, box.selectionEnd));
  const peerRows = map.filter(m => m.peer_op === 'bolt');
  expect(selected.trim().split('\n')).toEqual(nc.trim().split('\n').slice(
    peerRows[0].first_line - 1, peerRows.at(-1).last_line));
  await editor.fill(nc.replace('open-jcam-dual-v1', 'changed'));
  await expect(ops).toHaveCount(0);
  await button('回讀車銑程式').click();
  await expect(viewer.locator('.error')).toBeVisible();
  await expect(button('下載已回讀程式')).toBeDisabled();
  await button('還原產生的程式').click();
  await expect(button('下載已回讀程式')).toBeEnabled();
  await viewer.getByRole('button', { name: '關閉' }).click();
  await h.stage(page, '模擬');
  const file = page.locator('input[type=file][accept=".jsonl"]');
  await file.setInputFiles(h.file('changed.dual.jsonl', nc.replace('open-jcam-dual-v1', 'changed')));
  await expect(page.getByText('雙通道程式與專案不符', { exact: false })).toBeVisible({ timeout: 30000 });
  await file.setInputFiles(h.file('original.dual.jsonl', nc));
  await expect(page.locator('.twin-readout')).toBeVisible({ timeout: 30000 });
  await h.stage(page, '輸出');
  await button('雙通道加工').click();
  await expect(delay).toHaveValue('0.3');
  await button('全部分開加工').click();
  await expect(page.locator('.twin-readout')).toBeVisible({ timeout: 30000 });
  await h.stage(page, '輸出');
  await button('雙通道加工').click();
  await expect(mixed).not.toBeChecked();
  await button('取消').click();
  expect(page.errors).toEqual([]);
  return 'Mill-turn dual eligibility, schedule preview, edit cancellation and NC settings passed.';
});
