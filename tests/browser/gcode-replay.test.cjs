// Outside G-code (A103): the digital twin loads a hand-edited program, replays it on the virtual
// machine with the stock re-run, and lists what it found by NC line, before any toolpath is
// planned; NC that fails the strict read-back of the part's own program can be replayed the same way.
'use strict';
const h = require('./harness.cjs');
const { expect } = h;
// Replaying a program re-runs the voxel stock on the host, which a busy runner takes longer than
// the default five-second expectation to finish.
const REPLAY = 2 * 60 * 1000;

const HAND = `%
O1234 (HAND EDITED)
N10 G21 G90 G17 G40 G49 G80
N20 T1 M6
N30 G54 G43 H1 S2000 M3
N40 G0 X-15. Y0. Z5.
N50 G1 Z-1. F200.
N60 G2 X15. Y0. R15. F400.
N70 G3 X-15. Y0. I-15. J0.
N80 G0 Z5.
N90 G91 G1 X5. F300.
N100 G90 G0 Z20.
N110 T4 M6
N120 G43 H4
N130 G99 G81 X5. Y5. Z-4. R2. F100.
N140 X-5.
N150 G98 G83 X-5. Y-5. Z-6. R2. Q2. F80.
N160 G80
N170 M5
N180 G1 X0 Y0 Z-2. F100.
N190 G0 Z20.
N200 M77
N210 G17 G0 X0 Y0 Z-3.
N220 G28 G91 Z0.
N230 M30
%
`;

h.run(async ({ cleanup }) => {
  const data = h.tempDir();
  cleanup(() => h.fs.rmSync(data, { recursive: true, force: true }));
  const server = await h.serve(data);
  cleanup(() => server.close());
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, { viewport: { width: 1366, height: 768 } });
  page.setDefaultTimeout(120000);
  await page.goto(server.url);
  const base = JSON.parse(h.fs.readFileSync(h.path.join(h.ROOT, 'examples/arc.part.json'), 'utf8'));
  base.inspection_stock = { min_mm: [-20, -20, -10], max_mm: [20, 20, 0], pitch_mm: 1 };
  const file = { name: 'hand.nc', mimeType: 'text/plain', buffer: Buffer.from(HAND) };

  // No planned toolpath yet: the twin offers the outside program only.
  await page.evaluate((p) => { cadTwinMode = false; openPart({ ...p, operations: [] }, 0, 'cad'); }, base);
  await page.getByRole('tab', { name: '數位雙生模擬' }).click();
  await expect(page.getByText('可載入外部 G-code 回放並模擬切削', { exact: false })).toBeVisible();
  await page.getByLabel('外部 G-code 檔案').setInputFiles(file);
  await expect(page.getByText('已完成模擬', { exact: false })).toBeVisible({ timeout: REPLAY });
  await expect(page.getByText('資料來源：外部 G-code', { exact: false })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'G-code 檢查' })).toBeVisible();
  const spindle = page.getByRole('button', { name: '主軸停止時切削 · NC 20' });
  await expect(spindle).toBeVisible();
  await expect(page.getByRole('button', { name: '快速移動切入材料 · NC 23' })).toBeVisible();
  await expect(page.getByText('未解譯或略過的指令（1）')).toBeVisible();
  // A finding goes to its sample: the readout names the NC line.
  await spindle.click();
  await expect(page.locator('.twin-readout')).toContainText('NC 20');
  await page.getByRole('button',{name:'主軸頭形狀',exact:true}).click();
  await page.getByRole('dialog').getByLabel('啟用外形與干涉檢查').check();
  await page.getByRole('button',{name:'套用主軸頭'}).click();
  await expect(page.locator('.twin-readout')).toContainText('NC 20',{timeout:REPLAY});
  const replay = await page.evaluate(() => {
    const twin = twinCache.get(partDraft);
    return { foreign: twin.foreign, voxels: !!twin.voxels, ops: twin.plan.operations.map((o) => o.tool) };
  });
  h.assert(replay.foreign && replay.voxels, JSON.stringify(replay));
  h.assert(replay.ops.join() === 'T1,T4', JSON.stringify(replay));

  // Replay a compensated corner inside an in-file subprogram. Check the
  // actual sample used for inspection, not only the success message.
  const corner = 'T1 M6\nG0 X0 Y0 Z4\n#1=5\nM98 P12\nM30\nO12\nG41 G1 D1 X[#1*2] F100\nY10\nG40 G1 X15 Y10\nM99';
  await page.getByLabel('外部 G-code 檔案').setInputFiles(h.file('corner.nc', corner, 'text/plain'));
  await expect.poll(() => page.evaluate(() => {
    const twin = twinCache.get(partDraft);
    return twin?.plan.trace.find(r => r.nc_line === 7 && r.kind !== 'begin')?.q.slice(0,3);
  }), {timeout: REPLAY}).toEqual([8,2,4]);

  // The part's own program is read back strictly; a program that differs falls back on request.
  await page.evaluate((p) => { cadTwinMode = false; openPart(p, 0, 'cad'); }, base);
  await page.getByRole('tab', { name: '數位雙生模擬' }).click();
  await expect(page.getByText('已完成模擬', { exact: false })).toBeVisible({ timeout: REPLAY });
  await page.locator('input[type=file][accept=".ngc,.nc,.mpf,.tap,.txt"]').setInputFiles(file);
  const again = page.getByRole('button', { name: '改以外部 G-code 回放' });
  await expect(again).toBeVisible();
  await again.click();
  await expect(page.getByRole('heading', { name: 'G-code 檢查' })).toBeVisible({ timeout: REPLAY });
  await expect(page.getByRole('button', { name: '主軸停止時切削 · NC 20' })).toBeVisible();
  h.assert(!page.errors.length, page.errors.join('\n'));
  return 'Outside G-code replayed with findings by NC line, before planning and as a read-back fallback.';
});
