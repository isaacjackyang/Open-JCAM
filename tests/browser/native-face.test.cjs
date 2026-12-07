// Prepare native cylinder and trimmed spline passes from the CAD feature tree.
'use strict';
// Native face preparation and the A/C axis search are CPU-bound; the Windows runner with the
// MSVC-built kernel needs well over a minute for the larger searches.
const SEARCH = 5 * 60 * 1000;
const h = require('./harness.cjs');
const { expect } = h;

const CAD = h.path.join(h.ROOT, 'acceptance/inputs/cad');
const fixture = (name) => h.readJson(h.path.join(__dirname, 'fixtures', name));
const dist = (a, b) => Math.hypot(...a.map((v, i) => v - b[i]));
const tilt = (deg) => {
  const [c, s] = [Math.cos(deg * Math.PI / 180), Math.sin(deg * Math.PI / 180)];
  return [[1, 0, 0], [0, c, -s], [0, s, c]];
};

h.run(async ({ cleanup }) => {
  const data = h.tempDir();
  cleanup(() => h.fs.rmSync(data, { recursive: true, force: true }));
  const server = await h.serve(data);
  cleanup(() => server.close());
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, { viewport: { width: 1600, height: 1000 } });
  page.setDefaultTimeout(30000);
  await page.goto(server.url);
  const status = page.locator('#status');
  const feedback = page.locator('.editor-feedback');
  const calculate = page.getByRole('button', { name: '計算刀路', exact: true });
  const twin = async () => {
    await page.getByRole('tab', { name: '數位雙生模擬' }).click();
    await expect(page.getByText('資料來源：已回讀 NC', { exact: false })).toBeVisible({ timeout: 30000 });
  };
  const open = (p) => page.evaluate((part) => { cadTwinMode = false; openPart(part, 0, 'cad'); }, p);
  const loadModel = async (file) => {
    await page.locator('#file').setInputFiles(file);
    await expect(status).toContainText(`已載入 ${h.path.basename(file)}`);
  };
  const newPass = async (picker, face, settings, first) => {
    await page.getByRole('button', { name: '＋ 新增刀路' }).click();
    await page.getByLabel('刀路加工工法').selectOption('native_ball_uv');
    await page.getByLabel(picker).selectOption([face ?? await page.evaluate("cadModel.faces.find(f => f.surface === 'Part::GeomCylinder').id")]);
    if (first) await page.getByLabel('首道刀路模型原點').selectOption(first);
    for (const [label, value] of Object.entries(settings)) await page.getByLabel(label).fill(value);
  };
  const prepared = async () => {
    const [reply] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith('/prepare-native-face'), { timeout: SEARCH }),
      calculate.click(),
    ]);
    // The host streams its progress, so the body is only read when the request failed.
    if (!reply.ok()) throw new Error(await reply.text().catch(() => `HTTP ${reply.status()}`));
    await page.waitForFunction("partDraft.operations.length || document.querySelector('.editor-feedback').textContent", null, { timeout: SEARCH });
    h.assert(await page.evaluate('partDraft.operations.length') === 1, await feedback.innerText().catch(() => ''));
  };

  const part = h.fixture('indexed-side.part.json');
  delete part.cad;
  Object.assign(part, { tool_library_name: 'Native test tools', operations: [] });
  // Mount the patch with its first normal away from the A/C pole.
  Object.assign(part.setups[0], { model_axes: tilt(12), model_origin_mm: [0, 0, 12] });
  Object.assign(part.machine.bodies[0], { min_mm: [100, 0, -15], max_mm: [120, 25, 0] });
  await page.evaluate((p) => openPart(p, 0, 'cad'), part);
  await loadModel(h.path.join(h.ROOT, 'examples/open-cylinder.igs'));
  await newPass('IGES 原生面', 'Face1', { '跨距 (mm)': '1.5', '淨空距離 (mm)': '1' });
  await prepared();
  await expect(status).toContainText('已計算 OP1 的刀路');
  const job = await page.evaluate('partDraft.operations[0].job');
  expect(job.parameters.native_source.face).toBe('Face1');
  expect(job.parameters.native_step_mm).toBe(1.5);
  await twin();

  Object.assign(part.setups[0], { model_axes: tilt(30), model_origin_mm: [0, 0, 3] });
  await open(part);
  await loadModel(h.path.join(CAD, 'trim.step'));
  await newPass('STEP 原生面', 'Face1', { '跨距 (mm)': '1.5', '弦差 (mm)': '0.02', '淨空距離 (mm)': '1' });
  await prepared();
  const contacts = await page.evaluate('partDraft.operations[0].job.parameters.native_contact_rows');
  const stations = contacts.map((row) => row[0][0][1].toFixed(4));
  h.assert(new Set(stations).size < stations.length, 'the inner trim must divide at least one raster pass');
  await twin();

  Object.assign(part.setups[0], { model_axes: tilt(16), model_origin_mm: [0, 0, 0] });
  Object.assign(part.tools[2], { diameter_mm: 2, flute_mm: 5, stickout_mm: 10, holder_diameter_mm: 4, holder_length_mm: 5 });
  await open(part);
  await loadModel(h.path.join(CAD, 'trough.step'));
  await newPass('STEP 原生面', 'Face1', { '跨距 (mm)': '2', '弦差 (mm)': '0.025', '淨空距離 (mm)': '1' });
  await prepared();
  await expect(status).toContainText('已計算 OP1 的刀路');
  expect(await page.evaluate('partDraft.operations[0].job.parameters.native_source.cavity_tool.holder_diameter_mm')).toBe(4);
  await twin();

  part.setups[0].model_axes = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  part.machine.limits.splice(-2, 2, [-62, 60], [-110, 5]);
  await open(part);
  await loadModel(h.path.join(CAD, 'search-undercut.step'));
  await newPass('STEP 原生面', 'Face1', { '跨距 (mm)': '2', '弦差 (mm)': '0.035', '淨空距離 (mm)': '1' }, 'setup');
  const search = page.getByRole('checkbox', { name: '搜尋替代刀軸' });
  await expect(search).not.toBeChecked();
  await calculate.click();
  await expect(feedback).toContainText('無法沿法線朝裝夾 +Z 進退刀', { timeout: SEARCH });
  await search.check();
  await calculate.click();
  await expect(status).toContainText('已計算 OP1 的刀路', { timeout: SEARCH });
  const op = await page.evaluate('partDraft.operations[0].job.parameters');
  h.assert(op.native_source.axis_search, 'axis search on');
  expect(op.native_source.machine_travel.limits.slice(-2)).toEqual([[-62, 60], [-110, 5]]);
  h.assert(dist(op.native_source.initial_ac_deg, [-60, -90]) < 1e-7, JSON.stringify(op.native_source.initial_ac_deg));
  h.assert(op.native_contact_rows[0][0][1][2] < 0 && op.native_contact_rows[0][0][2][2] > 0, 'undercut normal');
  const branch = await page.evaluate(async () => {
    const draft = structuredClone(partDraft);
    draft.machine.limits[4] = [-5, 110];
    await refreshNativeMachineTravel(draft);
    const planned = await nativeCall('plan', draft);
    return planned.operations[0].plan.samples[0].xyzac.slice(3);
  });
  h.assert(dist(branch, [60, 90]) < 1e-7, JSON.stringify(branch));
  await expect(search).toBeChecked();
  await twin();

  Object.assign(part.tools[2], { diameter_mm: 1.2, flute_mm: 1.8, stickout_mm: 3, holder_diameter_mm: 1.6, holder_length_mm: 1 });
  part.machine.limits.splice(-2, 2, [-65, 65], [-90, 90]);
  await open(part);
  await loadModel(h.path.join(CAD, 'search-continuous.step'));
  await newPass('STEP 原生面', null, { '跨距 (mm)': '1.2', '弦差 (mm)': '0.04', '淨空距離 (mm)': '1' }, 'setup');
  await search.check();
  await calculate.click();
  await page.waitForFunction("partDraft.operations.length || document.querySelector('.editor-feedback').textContent", null, { timeout: SEARCH });
  h.assert(await page.evaluate('partDraft.operations.length') === 1, await feedback.innerText().catch(() => ''));
  await expect(status).toContainText('已計算 OP1 的刀路', { timeout: SEARCH });
  const plan = await page.evaluate(async () => (await nativeCall('plan', partDraft)).operations[0].plan);
  expect(plan.motion.ball_center_offset_mm).toBe(0.6);
  h.assert(plan.moves.slice(1).some((b, i) => b.kind === 'cut' && dist(plan.moves[i].axis, b.axis) > 0.1), 'the axis turns mid-pass');
  await twin();

  const side = fixture('side-exit.part.json');
  side.tool_library_name = 'Side exit test tools';
  await open(side);
  await newPass('STEP 原生面', null, { '跨距 (mm)': '1.2', '弦差 (mm)': '0.04', '淨空距離 (mm)': '1' }, 'setup');
  const escape = page.getByRole('checkbox', { name: '搜尋側移進退刀' });
  await expect(escape).toBeDisabled();
  await search.check();
  await escape.check();
  const distance = page.getByLabel('側移上限 (mm)');
  const turns = page.getByLabel('側移轉折上限');
  await expect(distance).toHaveValue('20');
  await expect(turns).toHaveValue('1');
  await distance.fill('30');
  await turns.fill('4');
  await calculate.click();
  await expect(status).toContainText('已計算 OP1 的刀路', { timeout: SEARCH });
  await expect(page.getByText(/已驗證 [1-9]\d* 段側移進退刀/)).toBeVisible();
  await expect(page.getByText('單條進退刀最多 4 個轉折')).toBeVisible();
  h.assert(await page.evaluate('partDraft.operations[0].job.parameters.native_source.access_links.length') > 0, 'access links');
  await twin();

  const swivel = fixture('swivel-exit.part.json');
  swivel.tool_library_name = 'Swivel exit test tools';
  await open(swivel);
  await newPass('STEP 原生面', null, { '跨距 (mm)': '1.2', '弦差 (mm)': '0.04', '淨空距離 (mm)': '1' }, 'setup');
  const changeAxis = page.getByRole('checkbox', { name: '允許進退刀途中換姿' });
  await expect(changeAxis).toBeDisabled();
  await search.check();
  await escape.check();
  await expect(changeAxis).not.toBeChecked();
  await changeAxis.check();
  await distance.fill('3');
  await calculate.click();
  await expect(status).toContainText('已計算 OP1 的刀路', { timeout: SEARCH });
  await expect(page.getByText('已驗證 4 段進退刀途中換姿')).toBeVisible();
  await expect(changeAxis).toBeChecked();
  await twin();

  const scene = fixture('scene-axis.part.json');
  scene.tool_library_name = 'Scene fixture test tools';
  await open(scene);
  await newPass('STEP 原生面', 'Face1', { '跨距 (mm)': '1.2', '弦差 (mm)': '0.04', '淨空距離 (mm)': '1' }, 'setup');
  const fixtureAxes = page.getByRole('checkbox', { name: '搜尋避開治具的切削刀軸' });
  await expect(fixtureAxes).toBeDisabled();
  await search.check();
  await fixtureAxes.check();
  await calculate.click();
  await expect(status).toContainText('已計算 OP1 的刀路', { timeout: SEARCH });
  await expect(page.getByText('已納入 1 個場景治具搜尋刀軸')).toBeVisible();
  await expect(fixtureAxes).toBeChecked();
  const stats = await page.evaluate(async () => (await nativeCall('plan', partDraft)).operations[0].plan.fixture_routing);
  expect(stats.skipped_cut_spans).toBe(0);
  const moved = await page.evaluate(async () => {
    const draft = structuredClone(partDraft);
    const source = draft.operations[0].job.parameters.native_source;
    draft.scene_objects[0].offset_mm[1] += 0.05;
    const old = source.fixture_bounds_mm[0][0][1];
    await refreshNativeMachineTravel(draft, true);
    await nativeCall('plan', draft);
    return draft.operations[0].job.parameters.native_source.fixture_bounds_mm[0][0][1] - old;
  });
  h.assert(Math.abs(moved - 0.05) < 1e-9, String(moved));
  await twin();

  const rest = fixture('cylinder-rest.part.json');
  rest.tool_library_name = 'Native rest tools';
  await open(rest);
  await page.getByRole('treeitem').filter({ hasText: 'Finish ·' }).click();
  const stock = page.getByLabel('剩料裁切來源');
  await expect(stock).toHaveValue('');
  await stock.selectOption('imported');
  await page.getByRole('button', { name: '重新計算刀路', exact: true }).click();
  await expect(status).toContainText('已計算 Finish 的刀路');
  await expect(page.getByText(/依三維剩料保留 [1-6]／7 道候選刀路/)).toBeVisible();
  await expect(page.getByText(/已略過 [1-9]\d* 段道內空切/)).toBeVisible();
  h.assert(await page.evaluate('partDraft.operations[0].voxel_rest'), 'voxel rest on');
  await twin();
  h.assert(!page.errors.length, page.errors.join('\n'));
  return 'Native cylinder, trimmed spline, cavity, axis search, side exits, swivel, scene fixtures and rest trimming passed.';
});
