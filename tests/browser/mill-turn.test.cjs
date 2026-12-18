// Exercise the same embedded Rust planner and replay used by the offline workbench.
'use strict';
const h = require('./harness.cjs');
const { expect } = h;

h.run(async ({ cleanup }) => {
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, { viewport: { width: 1440, height: 900 } });
  await page.context().setOffline(true);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT, 'dist/Open-JCAM-Setup.html'), 'utf8'));
  const button = name => page.getByRole('button', { name, exact: true });
  const mode = async name => {
    await button(name).click();
    await expect(button(name)).toHaveAttribute('aria-pressed', 'true');
  };
  const current = () => page.evaluate(() => partDraft);
  const mill = 'A 銑床 3–5 軸', lathe = 'B 車床', combined = 'C 車銑複合';
  await expect(button(mill)).toHaveAttribute('aria-pressed', 'true');
  const original = await current();
  await button('＋ 新增刀路').click();
  await page.getByLabel('刀路名稱').fill('pending');
  await mode(lathe);
  expect((await current()).machine.model).toBe('xz');
  await button('＋ 新增刀路').click();
  await expect(page.getByLabel('加工工法').locator('option[value^="live_"]')).toHaveCount(0);
  await mode(combined);
  await expect(page.locator('button[data-method]')).toHaveCount(16);
  await button('圓棒與裝夾').click();
  await page.getByLabel('軸向格數').fill('64');
  await button('套用圓棒毛坯').click();
  await expect.poll(async () => (await current()).machine.turn_blank.axial_bins).toBe(64);
  await h.stage(page, '工序');
  await button('自動車銑').click();
  const dialog = page.getByRole('dialog');
  await page.setViewportSize({ width: 1366, height: 768 });
  const layout = await dialog.locator('legend label').evaluateAll(labels => labels.map(label => ({
    box: label.querySelector('input').offsetWidth,
    lines: label.querySelector('span').offsetHeight,
  })));
  expect(layout).toHaveLength(3);
  for (const { box, lines } of layout) {
    expect(box).toBe(16);
    expect(lines).toBeLessThan(30);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  const diam = dialog.getByLabel('成品外徑 Ø');
  const before = await diam.inputValue();
  await diam.fill('200');
  await button('計算並驗證').click();
  await expect(dialog.getByRole('status')).toContainText('請檢查尺寸');
  await expect(button('加入並模擬')).toBeDisabled();
  expect((await current()).operations).toHaveLength(0);
  await diam.fill(before);
  await button('計算並驗證').click();
  await expect(button('加入並模擬')).toBeEnabled({ timeout: 45000 });
  const scope = dialog.locator('.compound-scope');
  await expect(scope).toContainText('已檢查配對');
  await expect(scope).toContainText('刀具側主軸頭 · 未設定，未檢查');
  await expect(scope).toContainText('夾頭側主軸箱 · 未設定，未檢查');
  await scope.getByRole('button', { name: '主軸頭形狀' }).click();
  const spindle = page.getByRole('dialog', { name: '主軸頭形狀' });
  await spindle.getByLabel('啟用外形與干涉檢查').check();
  await spindle.getByLabel('啟用外形與干涉檢查').uncheck();
  await spindle.getByRole('button', { name: '套用主軸頭' }).click();
  await expect(spindle).toHaveCount(0);
  await expect(scope).toContainText('刀具側主軸頭 · 已停用，未檢查');
  await expect(button('加入並模擬')).toBeDisabled();
  expect((await current()).machine.spindle_head).toBeUndefined();
  await button('計算並驗證').click();
  await expect(button('加入並模擬')).toBeEnabled({ timeout: 45000 });
  await expect(scope).toContainText('刀具側主軸頭 · 已停用，未檢查');
  await button('加入並模擬').click();
  await expect(page.getByText('逐刀去料量', { exact: true })).toBeVisible({ timeout: 45000 });
  const part = await current();
  expect(part.operations.map(o => [o.job.method, o.tool])).toEqual([
    ['turn_od', 'T1'], ['live_axial', 'T2'], ['live_radial', 'T3'],
  ]);
  const stock = await page.evaluate(() => {
    const { passes, events, event_passes, shape } = twinCache.get(partDraft).replay.chuck_replay;
    const counts = passes.map(() => 0);
    events.forEach(([, ranges], i) => {
      for (let j = 0; j < ranges.length; j += 2) counts[event_passes[i]] += ranges[j + 1] - ranges[j];
    });
    return { passes, counts, shape };
  });
  expect(stock.shape[2]).toBe(64);
  // A single long feed must publish changed stock before reaching its endpoint.
  const live = await page.evaluate(async () => {
    const {plan,replay} = twinCache.get(partDraft);
    const {events,event_fractions} = replay.chuck_replay;
    const slider = document.querySelector('[aria-label="模擬刀位"]');
    const play = document.querySelector('.twin-controls button.primary');
    const speed = document.querySelector('[aria-label="播放速度"]');
    const index = events.findIndex(([step],i)=>event_fractions[i]<.2 && plan.trace[step].motion_s>.5 &&
      events[i+2]?.[0]===step && plan.trace[step].tool==='T1');
    if(index<0)throw new Error('No continuous turn in fixture');
    const step = events[index][0];
    slider.value = step-1;
    slider.dispatchEvent(new Event('input'));
    const original = liveView.setState;
    const oldSpeed = speed.value;
    speed.value='1';
    let updates=0;
    liveView.setState = state => {
      if(state.stockFaces && Number(slider.value)===step-1)updates++;
      original.call(liveView,state);
    };
    try {
      play.click();
      const start = performance.now();
      while(updates<2 && Number(slider.value)<step && performance.now()-start<8000)
        await new Promise(resolve=>requestAnimationFrame(resolve));
      play.click();
      return updates;
    } finally {
      liveView.setState=original;
      speed.value=oldSpeed;
    }
  });
  expect(live).toBeGreaterThanOrEqual(2);
  expect(stock.passes.map(p => p.removed_cells)).toEqual(stock.counts);
  expect([...new Set(stock.passes.map(p => p.tool))]).toEqual(['T1', 'T2', 'T3']);
  await page.locator('.chuck-passes summary').click();
  const cuts = page.locator('.chuck-passes button');
  await expect(cuts).toHaveCount(stock.passes.length);
  const shades = await cuts.locator('i').evaluateAll(nodes => nodes.map(n => n.style.background));
  expect(new Set(shades).size).toBe(3);
  for (const method of ['turn_od', 'live_axial', 'live_radial']) {
    const group = shades.filter((_, i) => stock.passes[i].method === method);
    expect(new Set(group).size).toBe(1);
  }
  for (const i of [stock.passes.length - 1, 0]) {
    await cuts.nth(i).click();
    await expect(page.getByLabel('模擬刀位')).toHaveValue(String(stock.passes[i].last_step));
  }
  await button('毛坯去料與清角檢查').click();
  await expect(page.getByLabel('車銑剩料 Z 截面')).toBeVisible({ timeout: 45000 });
  await h.stage(page, '輸出');
  const post = button('回讀並匯出整件 NC');
  await expect(post).toBeEnabled({ timeout: 45000 });
  const nc = String(await h.download(page, () => post.click()));
  h.assert(nc.includes('M66') && nc.includes('M6') && nc.includes('M2'), 'NC has the turret and C-axis handoffs');
  await expect(button('下載 NC 行號對照')).toBeEnabled();
  await mode(mill);
  expect(await current()).toEqual(original);
  await expect(page.getByLabel('刀路名稱')).toHaveValue('pending');
  await mode(combined);
  expect(await current()).toEqual(part);
  await button('復原').click();
  expect((await current()).operations).toHaveLength(0);
  await button('重做').click();
  expect(await current()).toEqual(part);
  await page.evaluate(p => { treeSelection = null; openPart(p, 0, 'cad'); }, h.fixture('xzc-sleeve.part.json'));
  await expect(button(combined)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('button[data-method]')).toHaveCount(14);
  await expect(page.locator('[data-method=live_face_pocket],[data-method=live_radial_flat]')).toHaveCount(0);
  expect(page.errors).toEqual([]);
  return 'Independent workbench modes, mixed turret planning, stock replay and checked NC passed.';
});
