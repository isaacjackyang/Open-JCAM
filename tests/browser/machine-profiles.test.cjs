// Move between CAD, machine profiles and part snapshots in the served workbench.
'use strict';
const h = require('./harness.cjs');
const { expect } = h;

h.run(async ({ cleanup }) => {
  const data = h.tempDir();
  cleanup(() => h.fs.rmSync(data, { recursive: true, force: true }));
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, { viewport: { width: 1440, height: 950 } });
  page.setDefaultTimeout(90000);
  page.on('dialog', (dialog) => dialog.accept());
  const btn = (name) => page.getByRole('button', { name, exact: true }).first();
  const status = page.locator('#status');
  const download = async (label) => JSON.parse(await h.download(page, () => btn(label).click()));
  const name = page.getByLabel('機台名稱', { exact: true });

  let server = await h.serve(data);
  await page.goto(server.url);
  await expect(page.getByRole('heading', { name: 'CAD 加工工作區' })).toBeVisible();
  await expect(page.locator('#workspace > .ws-group')).toHaveCount(2);
  await expect(page.locator('#workspace .ws-stage')).toHaveCount(5);
  await page.getByLabel('工序目的地').selectOption('new');
  await page.getByLabel('STEP 原生面').selectOption('Face3');
  await page.getByLabel('STEP 視角').selectOption('top');
  await h.menu(page, '加工選項');
  await page.getByLabel('搜尋加工行為').fill('max_spindle_rpm');
  await expect(page.getByText('找不到符合的設定。')).toBeVisible();
  await btn('管理機台設定檔').click();
  await name.fill('小型銑床');
  await page.getByLabel('機台配置', { exact: true }).selectOption('compact');
  await page.getByLabel('機台後處理風格').selectOption('fanuc');
  await btn('儲存機台設定檔').click();
  await expect(status).toContainText('已儲存「小型銑床」');
  await btn('設為新專案預設機台').click();
  await expect(status).toContainText('新專案將使用「小型銑床」');
  const original = await download('匯出機台設定檔');
  const stale = await page.evaluate(async () => (await fetch('/machine-library', {
    method: 'POST', headers: { 'Content-Type': 'application/json',
      'X-AxisCAM-Key': document.querySelector('meta[name="axiscam-step"]').content },
    body: JSON.stringify({ revision: 0, profiles: [], defaultId: null }),
  })).status);
  expect(stale).toBe(409);
  await h.stage(page, '工序');
  await expect(page.getByLabel('STEP 原生面')).toHaveValues(['Face3']);
  await expect(page.getByLabel('STEP 視角')).toHaveValue('top');
  await btn('從選取幾何建立工序').click();
  await expect(page.getByRole('heading', { name: '刀路 OP1' })).toBeVisible();
  await page.getByRole('button', { name: '工序清單', exact: true }).click();
  await expect(page.getByLabel('零件名稱')).toHaveValue('sloped-plate');
  const part = await download('儲存零件專案');
  expect(part.machine_profile_name).toBe(original.name);
  expect(part.machine_profile_architecture).toBe(original.architecture);
  expect(part.machine.max_spindle_rpm).toBe(3000);
  expect(part.operations[0].job.post).toBe('fanuc');
  expect(part.operations[0].faces).toEqual(['Face3']);
  await h.menu(page, '機台設定檔');
  await name.fill('精修銑床');
  await page.getByLabel('主軸上限 rpm', { exact: true }).fill('2800');
  await btn('儲存機台設定檔').click();
  await expect(status).toContainText('已儲存「精修銑床」');
  await h.stage(page, '工序');
  await btn('工序清單').click();
  expect(await download('儲存零件專案')).toEqual(part);
  await h.menu(page, '機台設定檔');
  await btn('套用已存機台至目前零件').click();
  await expect(status).toContainText('已套用機台');
  const updated = await download('儲存零件專案');
  expect(updated.machine_profile_name).toBe('精修銑床');
  expect(updated.machine.max_spindle_rpm).toBe(2800);
  await server.close();

  // The library survives a restart of the host.
  server = await h.serve(data);
  cleanup(() => server.close());
  await page.goto(server.url);
  // A new part is planned for the default machine, whose name opens its profile.
  await page.getByLabel('工序目的地').selectOption('new');
  await expect(btn('精修銑床')).toBeVisible();
  await btn('精修銑床').click();
  await expect(name).toHaveValue('精修銑床');
  await btn('刪除機台設定檔').click();
  await expect(page.getByLabel('機台庫').locator('option')).toHaveCount(0);
  await page.getByLabel('匯入機台設定檔').setInputFiles(h.file('mill.machine.json', original, 'application/json'));
  await expect(name).toHaveValue('小型銑床');
  await btn('儲存機台設定檔').click();
  await expect(status).toContainText('已儲存「小型銑床」');
  expect(await download('匯出機台設定檔')).toEqual(original);
  const rtcp = h.readJson(h.path.join(__dirname, 'fixtures/rtcp-trim.part.json'));
  delete rtcp.machine.tcp;
  rtcp.tool_library_name = 'RTCP 試驗刀庫';
  await page.evaluate((p) => openPart(p, 0, 'cad'), rtcp);
  const controller = async (machine, post, tcp, readback) => {
    await h.menu(page, '機台設定檔');
    await btn('新增機台').click();
    await page.getByLabel('設定檔機台架構').selectOption('sim_ac');
    if (post) await page.getByLabel('機台後處理風格').selectOption(post);
    await expect(page.getByLabel('五軸刀尖點補償')).toHaveValue(tcp);
    if (!post) await expect(page.getByLabel('五軸刀尖點補償').locator('option[value="cam_axes"]')).toHaveCount(0);
    await name.fill(machine);
    await btn('儲存機台設定檔').click();
    await expect(status).toContainText(`已儲存「${machine}」`);
    expect((await download('匯出機台設定檔')).machine.tcp).toBe(tcp);
    await btn('套用已存機台至目前零件').click();
    await expect(status).toContainText(`已套用機台「${machine}」`);
    expect(await page.evaluate('partDraft.machine.tcp')).toBe(tcp);
    await h.stage(page, '模擬');
    await expect(page.getByText(`已回讀控制器 RTCP · ${readback}`)).toBeVisible();
  };
  const posted = async () => {
    const r = await page.evaluate("nativeCall('post',partDraft).then(r=>r,e=>({error:e.message}))");
    h.assert(r.nc, JSON.stringify(r).slice(0, 400));
    return r.nc.split('\n');
  };
  await controller('RTCP 試驗機', null, 'linuxcnc_xyzac_trt', 'LinuxCNC XYZAC');
  await controller('三菱 RTCP 試驗機', 'mitsubishi', 'mitsubishi_m800v_type1', '三菱 M800V／M80V Type 1');
  let code = await posted();
  h.assert(code.includes('G43.4 H1 P1'), 'Mitsubishi tool length compensation');
  await btn('工序清單').click();
  await page.getByText('整件刀庫', { exact: true }).click();
  await page.getByLabel('整件刀庫項目').selectOption({ index: 0 });
  const gauge = page.getByLabel('量測刀長（主軸量規面至刀尖）mm');
  await gauge.fill('58.25');
  await btn('儲存整件刀庫').click();
  await expect(gauge).toBeHidden();
  expect(await page.evaluate("partDraft.tools.find(t => t.id === 'T1').gauge_length_mm")).toBe(58.25);
  await controller('FANUC RTCP 試驗機', 'fanuc', 'fanuc_30i_type1', 'FANUC 30i Type 1');
  code = await posted();
  h.assert(code.some((line) => line.startsWith('G43.4 G1 G94 Z') && line.includes(' H1 ')), 'FANUC G43.4');
  await controller('Siemens RTCP 試驗機', 'siemens', 'siemens_840d_traori', 'Siemens 840D sl TRAORI');
  code = await posted();
  h.assert(code.join('\n').includes('\nTRAORI\nG54 G17 D1\nORIWKS\nORIAXESFR\n'), 'Siemens TRAORI');
  h.assert(!page.errors.length, page.errors.join('\n'));
  return 'CAD picks, profile CRUD, post inheritance, part snapshots, file round trip and server restart passed.';
});
