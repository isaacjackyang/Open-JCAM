// Apply a native CAD revision, then repair an operation and its boundary separately.
'use strict';
const h = require('./harness.cjs');
const { expect } = h;

const CAD = h.path.join(h.ROOT, 'acceptance/inputs/cad');
const topFace = (cad) => cad.faces.find((f) => f.triangles_mm.every((t) => t.every((p) => p[2] === 0))
  && Math.min(...f.triangles_mm.flatMap((t) => t.map((p) => p[0]))) === 0);

function boundPart(cad) {
  const p = h.fixture('indexed-side.part.json');
  p.name = 'CAD 換版驗收';
  Object.assign(p.machine, { bodies: [], collision_pairs: [] });
  p.cad = cad;
  const f = topFace(cad);
  const binding = { source_sha256: cad.sha256, source_deflection_mm: cad.deflection_mm };
  const surface = h.example('mesh_radial');
  Object.assign(surface.parameters, { dia: 4, pattern_center: [6, 4] });
  p.operations = [
    { id: 'Finish', setup: 'top', tool: 'T3', job: surface, faces: [f.id], ...binding,
      machining_region: { source: 'faces', side: 'inside', tool_reference: 'center', ids: [f.id], ...binding } },
    { id: 'Profile', setup: 'top', tool: 'T1', job: h.example('poly_profile'), boundary_edges: f.edges, ...binding },
  ];
  return p;
}

h.run(async ({ cleanup }) => {
  const data = h.tempDir();
  cleanup(() => h.fs.rmSync(data, { recursive: true, force: true }));
  const read = (name) => h.engine(['import-step', h.path.join(CAD, name)], undefined, { OPEN_JCAM_DATA_DIR: data });
  const [old, moved, bored] = ['base.step', 'renumbered.step', 'bored.step'].map(read);
  const server = await h.serve(data);
  cleanup(() => server.close());
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, { viewport: { width: 1600, height: 1000 } });
  await page.goto(server.url);
  const button = (name) => page.getByRole('button', { name, exact: true });
  const status = page.locator('#status');
  const p = boundPart(old);
  p.tool_library_name = 'CAD rebind tools';
  await page.evaluate((part) => openPart(part, 0, 'cad'), p);
  await page.getByLabel('曲面離散弦差 mm').fill('0.1');
  await button('依弦差重新讀取曲面').click();
  await expect(status).toContainText('已載入 base.step', { timeout: 30000 });
  await button('以此版本更新目前零件模型').click();
  await expect(status).toContainText('沿用 3 組幾何，0 組待重選', { timeout: 30000 });
  expect(await page.evaluate('partDraft.operations[0].machining_region.source_deflection_mm')).toBe(0.1);
  const replace = async (file, counts) => {
    await page.locator('#file').setInputFiles(file);
    await expect(status).toContainText(`已載入 ${h.path.basename(file)}`, { timeout: 30000 });
    await button('以此版本更新目前零件模型').click();
    await expect(status).toContainText(counts, { timeout: 30000 });
  };
  await replace(h.path.join(CAD, 'renumbered.step'), '沿用 3 組幾何，0 組待重選');
  const current = await page.evaluate('partDraft.operations');
  const newTop = topFace(moved);
  expect(current[0].faces).toEqual([newTop.id]);
  expect(current[0].machining_region.ids).toEqual([newTop.id]);
  expect(new Set(current[1].boundary_edges)).toEqual(new Set(newTop.edges));
  await button('驗證整件').click();
  await expect(button('回讀並匯出整件 NC')).toBeEnabled({ timeout: 30000 });

  await replace(h.path.join(CAD, 'bored.step'), '沿用 1 組幾何，2 組待重選');
  await button('驗證整件').click();
  await expect(page.getByText('CAD reference belongs to another revision', { exact: false }).first()).toBeVisible();
  await expect(button('回讀並匯出整件 NC')).toBeDisabled();
  const projectBytes = await h.download(page, () => button('儲存零件專案').click());
  const saved = JSON.parse(projectBytes);
  h.assert(saved.operations[0].geometry_rebind_required && saved.operations[0].machining_region.geometry_rebind_required, 'pending rebind saved');
  await page.locator('#file').setInputFiles(h.file('pending.part.json', projectBytes, 'application/json'));
  await expect(status).toContainText('已開啟 pending.part.json');
  await page.evaluate("openPart(partDraft,0,'cad'); selectTreeItem({kind:'op',index:0});");
  const newFace = topFace(bored).id;
  await page.getByLabel('STEP 原生面', { exact: true }).selectOption([newFace]);
  await button('重新計算刀路').click();
  await expect(status).toContainText('已套用選取，整件仍有待修正的 CAD 參照');
  h.assert(await page.evaluate('!partDraft.operations[0].geometry_rebind_required && partDraft.operations[0].machining_region.geometry_rebind_required'), 'operation fixed, region pending');
  await button('詳細設定').click();
  const region = page.locator('#machining-region');
  await region.locator(':scope > summary').click();
  await region.getByLabel('STEP 原生面', { exact: true }).selectOption([newFace]);
  await button('套用加工範圍').click();
  await expect(status).toContainText('已套用加工範圍');
  h.assert(await page.evaluate('!cadRebindPending(partDraft)'), 'nothing pending');
  await button('驗證整件').click();
  await expect(button('回讀並匯出整件 NC')).toBeEnabled({ timeout: 30000 });

  // Reissuing the IGES header changes the asset hash. Preparing a new native job must still
  // happen even when the physical face is unchanged.
  const native = h.readJson(h.path.join(__dirname, 'fixtures/cylinder-rest.part.json'));
  delete native.milling_stock;
  native.tool_library_name = 'Native rebind tools';
  const raw = h.fs.readFileSync(h.path.join(h.ROOT, 'examples/open-cylinder.igs'));
  const reissued = h.path.join(data, 'reissued.igs');
  h.fs.writeFileSync(reissued, Buffer.concat([Buffer.from('REISSUED  '), raw.subarray(10)]));
  await page.evaluate((part) => openPart(part, 0, 'cad'), native);
  const [prepared] = await Promise.all([
    page.waitForResponse((reply) => reply.url().endsWith('/prepare-native-face'), { timeout: 60000 }),
    replace(reissued, '沿用 1 組幾何，0 組待重選'),
  ]);
  // The host streams its progress, so the body is only read when the request failed.
  if (!prepared.ok()) throw new Error(await prepared.text().catch(() => `HTTP ${prepared.status()}`));
  h.assert(await page.evaluate('partDraft.operations[0].job.parameters.native_source.sha256 === partDraft.cad.sha256'), 'native source follows the revision');
  // The prepared job lands just after the response; poll until the part plans.
  await expect.poll(() => page.evaluate("nativeCall('plan',partDraft).then(r=>r.trace.length,e=>e.message)"),
    { timeout: 30000 }).toBeGreaterThan(0);

  h.assert(await page.evaluate(async () => {
    const faces = [{ id: 'Face1', surface: 'STL', triangles_mm: [[[0, 0, 0], [1, 0, 0], [0, 1, 0]]] }];
    const before = { kind: 'step_topology', sha256: 'same', deflection_mm: 0.01, faces, edges: [] };
    const reordered = { ...before, sha256: 'new', faces: [{ ...faces[0], id: 'Face2', triangles_mm: [[[0, 1, 0], [0, 0, 0], [1, 0, 0]]] }] };
    const scaled = { ...before, faces: [{ ...faces[0], triangles_mm: [[[0, 0, 0], [25.4, 0, 0], [0, 25.4, 0]]] }] };
    const match = await compareCadPicks(before, reordered, ['Face1'], []);
    const changed = await compareCadPicks(before, scaled, ['Face1'], []);
    return match.faces.Face1.id === 'Face2' && !sameCadModel(before, scaled) && !changed.faces.Face1;
  }), 'in-page comparison');

  const stockPart = h.readJson(h.path.join(__dirname, 'fixtures/voxel-rest.part.json'));
  const first = stockPart.operations[0];
  first.voxel_rest = true;
  stockPart.operations.push({ ...first, id: 'Cleanup', voxel_rest_source: 'in_process',
    machining_region: { source: 'sketch', side: 'left', points_mm: [[0, 0], [12, 0]] } });
  await page.evaluate((part) => openPart(part, 1), stockPart);
  await region.locator(':scope > summary').click();
  await button('套用加工範圍').click();
  await expect(status).toContainText('已套用加工範圍');
  h.assert(!page.errors.length, page.errors.join('\n'));
  return 'CAD revision remap, separate operation/region repair and reissued IGES native preparation passed.';
});
