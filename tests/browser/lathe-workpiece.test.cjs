// The B workpiece editor uses kind=part. The dedicated kind=lathe page is
// covered by lathe.test.cjs. Exercise the project controls and real downloads.
'use strict';
const h = require('./harness.cjs');
const { expect } = h;

h.run(async ({ cleanup }) => {
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, { viewport: { width: 1440, height: 900 } });
  const wait = { timeout: 60000 };
  page.setDefaultTimeout(30000);
  page.on('dialog', dialog => dialog.accept());
  await page.context().setOffline(true);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT, 'dist/Open-JCAM-Setup.html'), 'utf8'));
  const button = name => page.getByRole('button', { name, exact: true });
  const field = name => page.getByLabel(name, { exact: true });
  const current = () => page.evaluate(() => partDraft);
  await button('B 車床').click();
  await button('新增工件專案').click();
  const dialog = page.getByRole('dialog', { name: '建立工件專案' });
  await expect(dialog.getByLabel('專案機台')).toHaveValue('virtual-xz');
  await expect(dialog.getByLabel('專案刀庫')).toHaveValue('xz');
  await dialog.getByLabel('工件專案名稱').fill('XZ workpiece');
  await button('建立並切換工件').click();
  await expect(page.locator('.project-head h2')).toHaveText('XZ workpiece');
  await expect(page.locator('.lathe')).toBeVisible();
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth), 'XZ at ' + width)
      .toBeLessThanOrEqual(width);
  }
  const grip = field('夾持長度');
  await grip.fill('25');
  await button('加入輪廓工序').click();
  await expect(page.locator('.lathe [role=alert]')).toContainText('深度');
  expect((await current()).operations).toHaveLength(0);
  await grip.fill('8');
  await button('加入輪廓工序').click();
  await expect(button('更新輪廓工序')).toBeVisible(wait);
  const part = await current();
  expect(part).toMatchObject({ kind: 'part', machine: { model: 'xz', turn_blank: { grip_mm: 8 } } });
  expect(part.operations.map(op => op.id)).toEqual(['OP1']);
  expect(part.machine.bodies.find(b => b.id === 'jcamJaw3').max_mm[2]).toBe(-32);
  console.log('XZ editor at 390 and 1440 px: blocked a 25 mm grip, accepted 8 mm, jaw at Z-32.');

  await h.stage(page, '模擬');
  const slider = field('模擬刀位');
  await expect(slider).toBeVisible(wait);
  await expect(page.locator('.twin-viewport')).toBeVisible();
  await expect(field('實體模擬 視角')).toHaveValue('lathe');
  for (const text of ['已回讀 NC', 'jcamJaw3', '取樣體素去料']) {
    await expect(page.getByText(text, { exact: false }).first()).toBeAttached();
  }
  const slow = field('主軸慢轉示意（非實際相位）');
  await slow.check();
  await expect(slow).toBeChecked();
  await slider.fill('8');
  await expect(slider).toHaveValue('8');
  await button('跳至完工').click();
  await expect(slider).toHaveValue(await slider.getAttribute('max'));
  const stats = await page.evaluate(() => {
    const { replay } = twinCache.get(partDraft);
    return {
      positions: replay.plan.trace.length,
      issues: replay.simulation.issues.length,
      removed: replay.chuck_replay.passes.reduce((n, p) => n + p.removed_cells, 0),
    };
  });
  expect(stats.issues).toBe(0);
  expect(stats.removed).toBeGreaterThan(0);
  console.log('XZ NC replay with slow spindle: ' + JSON.stringify(stats));

  await h.stage(page, '工序');
  await field('輪廓來源').selectOption('OP1');
  await page.locator('.lathe-point').last().getByLabel('直徑 Ø', { exact: true }).fill('20');
  await button('更新輪廓工序').click();
  await expect.poll(async () => (await current()).operations[0].job.parameters.profile.at(-1)[1], wait)
    .toBe(10);
  expect((await current()).operations.map(op => op.id)).toEqual(['OP1']);
  // The first generator is reversed in CAD and shares its end with the next.
  const profile = await page.evaluate(() => {
    const cad = { edges: [
      { id: 'a', points_mm: [[9, 0, -5], [9, 0, 0]] },
      { id: 'b', points_mm: [[9, 0, -5], [11, 0, -8]] },
    ] };
    return latheProfile(cad, partDraft.setups[0], ['a', 'b']);
  });
  expect(profile).toEqual([[0, 9], [5, 9], [8, 11]]);
  console.log('OP1 updated in place: diameter 20 stored as radius 10. CAD profile ' + JSON.stringify(profile));

  for (const [model, file] of [['xzc', 'xzc-sleeve.part.json'], ['xyzc', 'sleeve.part.json']]) {
    await field('工件專案檔').setInputFiles(h.file(file, h.fixture(file)));
    await expect(page.locator('#status')).toContainText('已開啟 ' + file, wait);
    expect((await current()).machine.model).toBe(model);
    await h.stage(page, '輸出');
    for (const dialect of ['siemens', 'fanuc', 'mitsubishi', 'linuxcnc']) {
      const label = model + ' / ' + dialect;
      await field('虛擬後處理').selectOption(dialect);
      const post = button('回讀並匯出整件 NC');
      await expect(post, label).toBeEnabled(wait);
      const project = await current();
      expect(project.operations.every(op => op.job.post === dialect), label).toBe(true);
      const nc = String(await h.download(page, () => post.click()));
      expect(nc.includes('JCAM_WAIT'), label).toBe(dialect !== 'linuxcnc');
      expect(nc.includes(' Y'), label).toBe(model === 'xyzc');
      expect(nc, label).toContain(' C');
      const checked = h.engine(['verify'], { project, nc });
      expect(checked.lines, label).toBe(nc.trimEnd().split(/\r?\n/).length);
      await expect(button('下載 NC 行號對照')).toBeEnabled();
      console.log(label + ': downloaded and verified ' + checked.lines + ' lines.');
    }
    await h.stage(page, '工序');
  }
  expect(page.errors).toEqual([]);
  return 'XZ workpiece, stock, profile, playback and eight XZC / XYZC controller downloads passed.';
});
