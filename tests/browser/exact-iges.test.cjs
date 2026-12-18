// Select IGES curved faces, refine the surface and seek native B-rep stock.
'use strict';
const h = require('./harness.cjs');
const { expect } = h;

const PARTS = h.readJson(h.path.join(__dirname, 'fixtures/exact-parts.json'));

h.run(async ({ cleanup }) => {
  const data = h.tempDir();
  cleanup(() => h.fs.rmSync(data, { recursive: true, force: true }));
  const server = await h.serve(data);
  cleanup(() => server.close());
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser);
  page.setDefaultTimeout(30000);
  const wait = { timeout: 30000 };
  await page.goto(server.url);
  const button = (name, exact) => page.getByRole('button', { name, exact });
  const inspection = page.locator('#material-inspection');
  const saveProject = async () => h.download(page, () => button('儲存零件專案').click());
  const load = async (key, name, file) => {
    const p = structuredClone(PARTS[key]);
    p.name = name;
    await page.locator('#file').setInputFiles(h.file(file, p, 'application/json'));
    await expect(page.getByLabel('零件名稱')).toHaveValue(name, wait);
    return p;
  };
  const exact = async () => {
    await page.getByLabel('切削模擬模式', { exact: true }).selectOption('exact');
    await button('逐刀去料與清角檢查').click();
  };
  await page.getByLabel('曲面離散弦差 mm').fill('.1');
  await page.locator('#file').setInputFiles(h.path.join(h.ROOT, 'examples/open-cylinder.igs'));
  await expect(page.getByText('條邊 · 匯入弦差 0.1 mm', { exact: false })).toBeVisible(wait);
  await page.getByLabel('曲面離散弦差 mm').fill('.02');
  await button('依弦差重新讀取曲面').click();
  await expect(page.getByText('條邊 · 匯入弦差 0.02 mm', { exact: false })).toBeVisible(wait);
  await page.getByLabel('IGES 加工工法').selectOption('mesh_radial');
  await page.getByLabel('IGES 原生面').selectOption('Face1');
  await button('從選取幾何建立工序').click();
  await expect(page.getByRole('heading', { name: '刀路 OP1' })).toBeVisible(wait);
  await page.getByRole('button', { name: '工序清單', exact: true }).click();
  await expect(page.getByLabel('零件名稱')).toHaveValue('open-cylinder', wait);
  const part = JSON.parse(await saveProject());
  h.assert(part.cad.kind === 'iges_topology' && JSON.stringify(part.operations[0].faces) === '["Face1"]', 'IGES operation');
  // A known flat-ended slot with round ends has cut volume 32 + 4*pi.
  await load('slot', '實體槽測試', 'exact.part.json');
  await exact();
  await expect(inspection).toContainText('切除 0.0000 mm³', wait);
  await button('完工', true).click();
  await expect(inspection).toContainText('切除 44.5664 mm³', wait);
  await expect(page.getByLabel('實體模擬 面與邊預覽')).toBeVisible();
  await button('回到毛坯').click();
  await expect(inspection).toContainText('切除 0.0000 mm³', wait);
  // Start a virtual workpiece from the UI, with no input file.
  await button('新建無模型零件').click();
  await expect(page.getByLabel('零件名稱')).toHaveValue('虛擬毛坯零件');
  await page.getByLabel('毛坯長 X mm').fill('70');
  await page.getByLabel('毛坯最小 X mm').fill('-12');
  await button('套用虛擬毛坯').click();
  await expect(inspection).toContainText('指定方料', wait);
  await page.getByLabel('模擬播放速度').selectOption('0.25');
  await button('下一條刀路').click();
  await expect(inspection).toContainText('切削中', wait);
  await button('暫停切削').click();
  await expect(button('繼續這條刀路')).toBeEnabled();
  await page.getByLabel('模擬播放速度').selectOption('4');
  await button('繼續這條刀路').click();
  await expect(inspection).toContainText('T1 · 已完成', wait);
  await expect(page.getByLabel('查看刀路結果')).toHaveValue('0');
  await page.getByLabel('刀路播放方式').selectOption('fast');
  await button('下一條刀路').click();
  await expect(page.getByLabel('查看刀路結果')).toHaveValue('1');
  await button('上一條刀路').click();
  await expect(page.getByLabel('查看刀路結果')).toHaveValue('0');
  await button('完工', true).click();
  await expect(inspection).not.toContainText('最近去料：尚未切削');
  const document = await saveProject();
  const project = JSON.parse(document);
  h.assert(!('cad' in project), 'virtual part has no CAD');
  expect(project.inspection_stock.min_mm).toEqual([-12, -15, -10]);
  expect(project.inspection_stock.max_mm).toEqual([58, 15, 0]);
  await page.locator('#file').setInputFiles(h.file('virtual.part.json', document, 'application/json'));
  await expect(page.getByText('已開啟 virtual.part.json', { exact: true })).toBeVisible();
  await expect(page.getByLabel('毛坯長 X mm')).toHaveValue('70');
  await exact();
  await expect(inspection).toContainText('剩餘毛坯 21000.0000 mm³', wait);
  await page.getByLabel('實體模擬 視角').selectOption('top');
  await page.getByLabel('模擬播放速度').selectOption('2');
  await button('下一條刀路').click();
  await expect(inspection).toContainText('切削中', wait);
  await expect(inspection).toContainText('T1 · 已完成', wait);
  const firstPass = await inspection.getByText('切除 ', { exact: false }).textContent();
  await expect(page.getByLabel('實體模擬 視角')).toHaveValue('top');
  await page.getByLabel('刀路播放方式').selectOption('fast');
  await button('下一條刀路').click();
  await expect(page.getByLabel('查看刀路結果')).toHaveValue('1');
  await button('上一條刀路').click();
  await expect(inspection).toContainText(firstPass);
  await button('完工', true).click();
  await expect(inspection).toContainText('切除 562.2655 mm³', wait);
  await expect(inspection).toContainText('尚無 CAD 成品實體');
  await expect(button('下一條刀路')).toBeDisabled();

  await load('indexed_drill_90', '分度側鑽實體測試', 'indexed-exact.part.json');
  await exact();
  await expect(inspection).toContainText('切除 0.0000 mm³', wait);
  await page.getByLabel('刀路播放方式').selectOption('fast');
  await button('下一條刀路').click();
  await expect(inspection).toContainText('切除 24.0271 mm³', wait);
  await button('回到毛坯').click();
  await expect(inspection).toContainText('切除 0.0000 mm³');

  await load('rotary_slot', '旋轉同動實體測試', 'rotary-exact.part.json');
  await exact();
  await expect(inspection).toContainText('切除範圍 0.0000–0.0000 mm³', wait);
  await page.getByLabel('同動實體掃掠公差 mm').fill('0.08');
  await page.getByLabel('刀路播放方式').selectOption('fast');
  // The host streams progress lines, then the result; keep the result the page reads.
  await page.evaluate(() => {
    const plain = window.streamFetch;
    window.exactResults = [];
    window.streamFetch = async (url, init, ...rest) => {
      const res = await plain(url, init, ...rest);
      if (url !== '/exact-stock' || !res.ok) return res;
      const value = await res.json();
      window.exactResults.push({step: JSON.parse(init.body).step || 0, value});
      return {ok: true, status: res.status, json: async () => value};
    };
  });
  await button('下一條刀路').click();
  await page.waitForFunction(() => window.exactResults.some((r) => r.step > 0), null, wait);
  const envelope = await page.evaluate(() => window.exactResults.find((r) => r.step > 0).value.rotary_sweep);
  const [low, high] = envelope.removed_mm3_range;
  h.assert(low > 13 && low < high && high < 15 && envelope.error_mm <= 0.08, JSON.stringify(envelope));
  await expect(inspection).toContainText(`切除範圍 ${low.toFixed(4)}–${high.toFixed(4)} mm³`);
  await expect(inspection).toContainText('顯示保守剩料上界');
  await button('回到毛坯').click();
  await expect(inspection).toContainText('切除範圍 0.0000–0.0000 mm³');

  await load('v_cutter', 'V 刀刻字實體測試', 'engrave-exact.part.json');
  await exact();
  await expect(inspection).toContainText('切除 0.0000 mm³', wait);
  await page.getByLabel('刀路播放方式').selectOption('fast');
  await button('下一條刀路').click();
  await expect(inspection).toContainText('切除 2.1309 mm³', wait);
  await expect(page.getByRole('listbox', { name: '實體模擬 原生面' })).toContainText('第 1 刀 · Cone');
  await button('回到毛坯').click();
  await expect(inspection).toContainText('切除 0.0000 mm³');

  const thread = structuredClone(PARTS.thread_mill);
  thread.name = '螺紋銑刀實體測試';
  const sections = thread.tools[1].thread_mill_sections;
  delete thread.tools[1].thread_mill_sections;
  await page.locator('#file').setInputFiles(h.file('thread-exact.part.json', thread, 'application/json'));
  await expect(page.getByLabel('零件名稱')).toHaveValue(thread.name, wait);
  await page.getByText('整件刀庫', { exact: true }).click();
  await page.getByLabel('整件刀庫項目').selectOption({ index: 1 });
  await page.getByText('螺紋銑刀切削剖面', { exact: true }).click();
  await page.getByText('圖解 · 螺紋銑刀切削剖面', { exact: true }).click();
  await expect(page.getByRole('img', { name: '螺紋銑刀切削剖面', exact: false })).toBeVisible();
  const labels = ['起點距刀尖 mm', '終點距刀尖 mm', '起點直徑 mm', '終點直徑 mm'];
  for (const [index, section] of sections.entries()) {
    await button('新增切削剖面段').click();
    for (const [k, value] of Object.values(section).entries()) await page.getByLabel(labels[k]).nth(index).fill(String(value));
  }
  const second = page.getByLabel(labels[0]).nth(1);
  await second.fill('.25');
  await button('儲存整件刀庫').click();
  await expect(page.locator('#status')).toContainText('剖面段須依序排列');
  await second.fill('.35');
  await button('新增切削剖面段').click();
  await button('移除剖面段').last().click();
  await button('儲存整件刀庫').click();
  await expect(page.getByLabel('整件刀庫項目')).toBeHidden();
  expect(JSON.parse(await saveProject()).tools[1].cutting_sections).toEqual(sections);
  await exact();
  await expect(inspection).toContainText('切除 0.0000 mm³', wait);
  await page.getByLabel('刀路播放方式').selectOption('fast');
  await button('下一條刀路').click();
  await expect(inspection).toContainText('切除 40.1980 mm³', wait);
  await button('下一條刀路').click();
  // The second cut performs a native helical Boolean operation. A busy Windows
  // runner may need over a minute. Check the exact volume and faces as before.
  await expect(inspection).toContainText('切除 42.4158 mm³', { timeout: 180000 });
  const exactFaces = page.getByRole('listbox', { name: '實體模擬 原生面' });
  await expect(exactFaces).toContainText('arc / 第 1 刀 · Cylinder');
  await expect(exactFaces).toContainText('Thread / 第 1 刀 · Cone');

  await load('hole_finish', '沉孔刀實體測試', 'counterbore-exact.part.json');
  await page.getByText('整件刀庫', { exact: true }).click();
  await page.getByLabel('整件刀庫項目').selectOption({ index: 1 });
  await page.getByText('孔加工刀具切削剖面', { exact: true }).click();
  await page.getByText('圖解 · 孔加工刀具切削剖面', { exact: true }).click();
  await expect(page.getByRole('img', { name: '孔加工刀具切削剖面', exact: false })).toBeVisible();
  await expect(page.getByLabel('起點直徑 mm').first()).toHaveValue('4.5');
  await exact();
  await expect(inspection).toContainText('切除 0.0000 mm³', wait);
  await button('完工', true).click();
  await expect(inspection).toContainText('切除 119.2823 mm³', wait);
  h.assert(!page.errors.length, page.errors.join('\n'));
  return 'IGES selection, CAD re-tessellation and exact stock playback with measured cutter profiles passed.';
});
