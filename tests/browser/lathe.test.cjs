// The lathe workbench (A111): the stepped shaft example computed in the page, played back move
// by move, edited and recomputed, posted in the FANUC dialect and read back (a hand-edited line
// found by number), saved and downloaded; a revolved STL turned into a lathe job in the page and,
// with Open CASCADE linked in, the STEP example through the native host; the offline page plans
// and refuses STEP with the reason; a .lathe.json opened from the header.
'use strict';
const h = require('./harness.cjs');
const { expect } = h;
const CALC = 120000;

function occt() {
  try { h.engine(['occt-version']); return true; } catch { return false; }
}

/** A binary STL of a profile [z, diameter, bulge] revolved about z in n steps, front toward +z. */
function revolvedStl(points, n = 72) {
  const chain = [];
  points.forEach((p, i) => {
    const b = [p[0], p[1] / 2];
    if (i && p[2]) {
      const a = chain[chain.length - 1], sweep = 4 * Math.atan(p[2]);
      const cz = b[0] - a[0], cx = b[1] - a[1], len = Math.hypot(cz, cx);
      const r = len / (2 * Math.sin(sweep / 2)), d = r * Math.cos(sweep / 2);
      const c = [(a[0] + b[0]) / 2 - d * cx / len, (a[1] + b[1]) / 2 + d * cz / len];
      const start = Math.atan2(a[1] - c[1], a[0] - c[0]), k = Math.ceil(Math.abs(sweep) / (7.5 * Math.PI / 180));
      for (let j = 1; j <= k; j++) chain.push(j === k ? b : [c[0] + Math.abs(r) * Math.cos(start + sweep * j / k), c[1] + Math.abs(r) * Math.sin(start + sweep * j / k)]);
    } else chain.push(b);
  });
  const loop = [[chain[0][0], 0], ...chain, [chain[chain.length - 1][0], 0]];
  const at = (p, k) => { const a = 2 * Math.PI * (k % n) / n; return [p[1] * Math.cos(a), p[1] * Math.sin(a), p[0]]; };
  const tris = [];
  for (let i = 0; i + 1 < loop.length; i++) for (let k = 0; k < n; k++) {
    const [a, b, c, d] = [at(loop[i], k), at(loop[i + 1], k), at(loop[i + 1], k + 1), at(loop[i], k + 1)];
    if (loop[i][1] > 0 || loop[i + 1][1] > 0) tris.push([a, b, c], [a, c, d]);
  }
  const buf = Buffer.alloc(84 + 50 * tris.length);
  buf.writeUInt32LE(tris.length, 80);
  tris.forEach((t, i) => t.flat().forEach((v, j) => buf.writeFloatLE(v, 84 + 50 * i + 12 + 4 * j)));
  return buf;
}

h.run(async ({ cleanup }) => {
  const data = h.tempDir();
  cleanup(() => h.fs.rmSync(data, { recursive: true, force: true }));
  const server = await h.serve(data);
  cleanup(() => server.close());
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, { viewport: { width: 1366, height: 768 } });
  page.setDefaultTimeout(CALC);
  await page.goto(server.url);
  const status = page.locator('#status');
  // The page holds a current result: not computing, nothing edited since.
  const settled = (p = page) => p.waitForFunction(() => !latheBusy && !!latheResult && !latheStale, null, { timeout: CALC });
  const shaft = h.fixture('lathe-shaft.lathe.json');

  // The menu opens the stepped shaft and computes it in the page.
  await h.menu(page, '車床');
  await expect(status).toContainText('車床刀路完成：4 道工序', { timeout: CALC });
  await expect(page.locator('.lathe-stats .tile').filter({ hasText: '碰撞' })).toContainText('0');
  await expect(page.locator('.lathe-stats .tile').filter({ hasText: '圖面體積' })).toContainText('28,127');
  const canvas = page.locator('.lathe-view canvas');
  const box = await canvas.boundingBox();
  h.assert(box.width > 600 && box.height > 300, `section view ${box.width}×${box.height}`);
  // Playback: the bar before the first move, then the last move of the parting cut.
  const track = page.getByLabel('刀路回放位置');
  await track.fill('0');
  await expect(page.locator('.lathe-track output')).toHaveText('毛坯');
  const last = await track.getAttribute('max');
  await track.fill(last);
  await expect(page.locator('.lathe-track output')).toContainText(`part · 切斷 · T3 · 第 ${last}/${last} 步`);
  const moves = await page.evaluate(() => latheResult.operations.map((o) => o.moves.length));
  h.assert(Number(last) === moves.reduce((a, b) => a + b, 0), `${last} moves vs ${moves}`);

  // Editing marks the result stale; recomputing takes the edit.
  await page.locator('.lathe-pick', { hasText: 'finish' }).click();
  const feed = page.locator('.lathe-form input[data-field="feed_mm_rev"]');
  await expect(feed).toHaveValue('0.08');
  await feed.fill('0.1');
  await feed.press('Tab');
  await expect(page.getByText('已修改，請重新計算刀路與模擬。')).toBeVisible();
  await page.getByRole('button', { name: '計算刀路與模擬' }).click();
  await settled();
  await expect(page.getByText('已修改，請重新計算刀路與模擬。')).toHaveCount(0);
  const finishFeed = await page.evaluate(() => latheResult.operations[2].moves.find((m) => m.kind === 'feed').feed_mm_rev);
  h.assert(finishFeed === 0.1, `finish feed ${finishFeed}`);
  // A tool is added and removed; a used tool is not.
  await page.locator('.lathe-tabs').getByRole('button', { name: '刀具', exact: true }).click();
  await page.getByRole('button', { name: '新增刀具' }).click();
  await expect(page.locator('.lathe-pick')).toHaveCount(4);
  await page.locator('.lathe-row').nth(3).getByRole('button', { name: '×' }).click();
  await expect(page.locator('.lathe-pick')).toHaveCount(3);
  await page.locator('.lathe-row').nth(0).getByRole('button', { name: '×' }).click();
  await expect(status).toContainText('刀具 T1 仍被工序 face、rough 使用。');

  // FANUC NC reads back onto the plan; a hand-edited finishing X is found by its line.
  await page.locator('.lathe-tabs').getByRole('button', { name: 'NC 輸出' }).click();
  await page.locator('select[data-field="controller"]').selectOption('fanuc');
  await page.getByRole('button', { name: '產生 NC' }).click();
  await expect(status).toContainText('已產生 FANUC 0i-TF NC', { timeout: CALC });
  const downloadNc = page.getByRole('button', { name: '下載 NC' });
  await expect(downloadNc).toBeEnabled();
  const area = page.getByLabel('NC 程式');
  const nc = await area.inputValue();
  await expect(page.locator('.inspection-card')).toHaveAttribute('data-readback','matched');
  const autoSummary=await page.evaluate(()=>latheCheck.inspection_summary);
  expect(autoSummary.nc_sha256).toBe(h.sha256(nc));
  h.assert(nc.includes('T0101') && nc.includes('G50 S3000'), 'FANUC tool call and speed clamp');
  await page.getByRole('button', { name: '讀回並重跑模擬' }).click();
  await expect(page.locator('.lathe-check.ok')).toContainText('讀回與刀路一致', { timeout: CALC });
  await expect(page.getByRole('button',{name:'下載 NC'})).toBeEnabled({timeout:CALC});
  expect(await page.evaluate(()=>latheCheck.inspection_summary)).toEqual(autoSummary);
  const ncFile = await h.download(page, () => page.getByRole('button', { name: '下載 NC' }).click());
  h.assert(ncFile.toString() === (nc.endsWith('\n') ? nc : nc + '\n'), 'downloaded NC');
  const lines = nc.split('\n');
  const from = lines.findIndex((l) => /\(finish /i.test(l));
  // A feed move not followed by an arc (FANUC arcs give their centre from the start point).
  const k = lines.findIndex((l, i) => i > from && /^G1 X\d+\.?\d* Z-\d/.test(l) && !/^G[23] /.test(lines[i + 1]));
  h.assert(from > 0 && k > from, 'a finishing feed move');
  lines[k] = lines[k].replace(/X(\d+\.?\d*)/, (_, x) => 'X' + (Number(x) - 0.2).toFixed(3));
  await area.fill(lines.join('\n'));
  await expect(downloadNc).toBeDisabled();
  await expect(page.locator('.lathe-check.ok')).toHaveCount(0);
  await page.getByRole('button', { name: '讀回並重跑模擬' }).click();
  await expect(page.locator('.lathe-check.bad')).toContainText('讀回與刀路不同', { timeout: CALC });
  await expect(page.locator('.lathe-check.bad')).toContainText(`第 ${k + 1} 行`);
  await expect(downloadNc).toBeDisabled();
  const overcut = await page.evaluate(() => latheCheck.simulation.compare.overcut_mm);
  h.assert(overcut > 0.05, `the edit overcuts ${overcut} mm`);

  // The saved job carries the edits.
  const saved = JSON.parse((await h.download(page, () => page.getByRole('button', { name: '儲存車床工作' }).click())).toString());
  h.assert(saved.kind === 'lathe' && saved.machine.controller === 'fanuc', 'saved controller');
  h.assert(saved.operations.find((o) => o.id === 'finish').feed_mm_rev === 0.1, 'saved feed');

  // An imported program may have the right endpoints and still cut the wrong arc.
  await page.locator('select[data-field="controller"]').selectOption('linuxcnc');
  const linux = h.engine(['post'], { ...saved, machine: { ...saved.machine, controller: 'linuxcnc' } }).nc;
  const arc = 'G2 X31.2 Z-46. R1.6';
  const arcLine = linux.split('\n').indexOf(arc) + 1;
  h.assert(arcLine, 'quarter circle in LinuxCNC program');
  const verifyNc = page.getByRole('button', { name: '讀回並重跑模擬' });
  const loadNc = page.locator('input[accept^=".ngc"]');
  await loadNc.setInputFiles(h.file('reversed.ngc', linux.replace(arc, arc.replace('G2', 'G3'))));
  await expect(area).toHaveValue(/G3 X31\.2 Z-46\. R1\.6/);
  await expect(downloadNc).toBeDisabled();
  await verifyNc.click();
  await expect(page.locator('.lathe-check.bad')).toContainText(`第 ${arcLine} 行`, { timeout: CALC });
  const summary=page.locator('.inspection-card');
  await expect(summary).toHaveAttribute('data-readback','different');
  await expect(summary).toContainText('圓弧方向不同');
  await summary.getByRole('button',{name:`跳至 NC 第 ${arcLine} 行`}).click();
  await expect(area).toBeFocused();
  h.assert(await area.evaluate(t=>t.value.slice(t.selectionStart,t.selectionEnd))===arc.replace('G2','G3'),'selected wrong NC block');
  await expect(downloadNc).toBeDisabled();
  await area.fill(linux);
  await expect(summary).toHaveCount(0);
  await verifyNc.click();
  await expect(page.locator('.lathe-check.ok')).toBeVisible({ timeout: CALC });
  await expect(downloadNc).toBeEnabled();

  // The same thread program is safe with the chuck farther back. Bringing it forward
  // produces 85 contacts in one operation, of which only 50 have detailed records.
  const thread = { version: 1, kind: 'lathe', name: 'Thread', stock: { od_mm: 20, length_mm: 50, front_mm: 0 },
    chuck: { z_mm: -35 }, profile: { od: [[0, 20], [-34, 20]] },
    tools: [{ id: 'T7', type: 'thread', insert: { angle_deg: 60, tip_radius_mm: 0.1 } }],
    operations: [{ id: 'thread', method: 'thread', tool: 'T7', pitch_mm: 1.5, d_mm: 20,
      z_start_mm: 3.75, z_end_mm: -30, infeed: 'radial', rpm: 600 }] };
  const threadNc = h.engine(['post'], { ...thread, chuck: { z_mm: -45 } }).nc;
  await page.locator('#file').setInputFiles(h.file('thread.lathe.json', thread, 'application/json'));
  await expect(page.locator('.lathe-head h2')).toHaveText('Thread');
  await settled();
  await expect(page.locator('.lathe-stats .tile').filter({ hasText: '碰撞' })).toContainText('85');
  await page.locator('.lathe-tabs').getByRole('button', { name: 'NC 輸出' }).click();
  await expect(summary).toHaveAttribute('data-verdict','collision');
  await expect(summary).toHaveAttribute('data-readback','not_checked');
  await page.getByRole('button', { name: '產生 NC' }).click();
  await expect(status).toContainText('chuck collision', { timeout: CALC });
  await expect(area).toHaveValue('');
  await expect(downloadNc).toBeDisabled();
  await loadNc.setInputFiles(h.file('thread.ngc', threadNc));
  await expect(area).toHaveValue(threadNc);
  await expect(downloadNc).toBeDisabled();
  await verifyNc.click();
  await expect(page.locator('.lathe-check.bad')).toContainText('碰撞 85 處', { timeout: CALC });
  await expect(summary).toHaveAttribute('data-verdict','collision');
  await expect(summary).toContainText('共 85 筆，保留 50 筆明細');
  await expect(page.locator('.lathe-check.bad')).toContainText('第 13 行');
  expect(await page.evaluate(() => latheCheck.readback.matches_plan)).toBe(true);
  await expect(downloadNc).toBeDisabled();

  // A revolved STL becomes a lathe job in the page: profile, operations, no collisions.
  const stl = revolvedStl(shaft.profile.od);
  await page.locator('.lathe-head input[accept^=".stl"]').setInputFiles(h.file('shaft.stl', stl));
  await expect(page.getByText('來源：shaft.stl（stl）· 長 50 mm · 最大直徑 46 mm · 內孔 無')).toBeVisible({ timeout: CALC });
  await settled();
  await expect(status).toContainText('車床刀路完成：4 道工序');
  await expect(page.locator('.lathe-tabs button[aria-pressed="true"]')).toHaveText('毛坯與輪廓');
  const built = await page.evaluate(() => ({ job: latheDraft, sim: latheResult.simulation }));
  h.assert(built.job.operations.map((o) => o.id).join() === 'face,rough,finish,part', 'operations');
  h.assert(built.job.profile.od.length === shaft.profile.od.length, 'profile points');
  built.job.profile.od.forEach((p, i) => p.forEach((v, j) => h.assert(Math.abs(v - shaft.profile.od[i][j]) < 2e-4, `point ${i}: ${p} vs ${shaft.profile.od[i]}`)));
  h.assert(built.sim.collisions.length === 0 && Math.abs(built.sim.compare.drawn_mm3 - 28127.146) < 0.01, 'built job simulates');
  // The page reads the STL the way the engine's command line does.
  const stlFile = h.path.join(data, 'shaft.stl');
  h.fs.writeFileSync(stlFile, stl);
  const cli = h.engine(['import-lathe', stlFile, '--stl-unit', 'mm']);
  h.assert(JSON.stringify(cli.project) === JSON.stringify(built.job), 'page and command line build the same job');

  // With Open CASCADE linked in, the STEP example goes to the native host for its exact profile.
  if (occt()) {
    await page.locator('.lathe-head input[accept^=".stl"]').setInputFiles(h.path.join(h.ROOT, 'examples/lathe-shaft.step'));
    await expect(page.getByText('來源：lathe-shaft.step（step）', { exact: false })).toBeVisible({ timeout: CALC });
    await settled();
    const exact = await page.evaluate(() => latheDraft.profile.od);
    exact.forEach((p, i) => p.forEach((v, j) => h.assert(Math.abs(v - shaft.profile.od[i][j]) < 1e-6, `STEP point ${i}: ${p}`)));
    h.assert(await page.evaluate(() => latheDraft.name) === 'lathe-shaft', 'job named after the file');
  }

  // A lathe job opened from the header goes to the lathe page.
  await page.locator('#file').setInputFiles(h.file('collar.lathe.json', { ...shaft, name: 'Collar' }, 'application/json'));
  await expect(page.locator('.lathe-head h2')).toHaveText('Collar');
  await settled();
  h.assert(page.errors.length === 0, page.errors.join('\n'));

  // The offline page plans in WebAssembly and names what STEP needs.
  const offline = await h.staticServer();
  cleanup(() => offline.close());
  const page2 = await h.newPage(browser, { viewport: { width: 1366, height: 768 } });
  page2.setDefaultTimeout(CALC);
  await page2.goto(offline.url + '/Open-JCAM-Setup.html');
  await h.menu(page2, '車床');
  await expect(page2.locator('#status')).toContainText('車床刀路完成', { timeout: CALC });
  await page2.locator('.lathe-head input[accept^=".stl"]').setInputFiles(h.path.join(h.ROOT, 'examples/lathe-shaft.step'));
  await expect(page2.locator('#status')).toContainText('START_UI.cmd');
  h.assert(page2.errors.length === 0, page2.errors.join('\n'));
  return 'lathe workbench: plan, playback, edit, FANUC read-back, STL and STEP jobs, offline page';
});
