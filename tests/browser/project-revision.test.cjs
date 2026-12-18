// Read and write the same local revision through the desktop workbench and the CLI.
'use strict';
const h = require('./harness.cjs');
const { expect } = h;

h.run(async ({ cleanup }) => {
  const data = h.tempDir();
  cleanup(() => h.fs.rmSync(data, { recursive: true, force: true }));
  const host = await h.serve(data);
  cleanup(host.close);
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser);
  await page.goto(host.url);
  const button = page.getByRole('button', { name: '本機工件修訂' });
  await button.click();
  const dialog = page.getByRole('dialog', { name: '本機工件修訂' });
  await dialog.getByLabel('工件 ID').fill('revision-test');
  await dialog.getByRole('button', { name: '儲存為新修訂' }).click();
  await expect(dialog.getByRole('status')).toHaveText('已儲存工件修訂 1');
  const invoke = (request) => h.engine(['project-revision'], { project_id: 'revision-test', ...request }, { OPEN_JCAM_DATA_DIR: data });
  const original = invoke({});
  const updated = { ...original.project, name: '來自 CLI 的第二版' };
  h.assert(invoke({ expected_revision: 1, project: updated }).revision === 2, 'CLI saves revision 2');
  await dialog.getByRole('button', { name: '儲存為新修訂' }).click();
  await expect(dialog.getByRole('status')).toContainText('基準修訂已過期');
  await dialog.getByRole('button', { name: '開啟最新修訂' }).click();
  await expect(page.getByRole('heading', { name: updated.name })).toBeVisible();
  await button.click();
  await dialog.getByLabel('修訂號碼').fill('1');
  await dialog.getByRole('button', { name: '開啟指定修訂' }).click();
  await expect(page.getByRole('heading', { name: original.project.name, exact: true })).toBeVisible();
  await h.stage(page,'輸出');
  const card=page.locator('.inspection-card');
  await expect(card).toContainText('revision-test #1',{timeout:30000});
  await card.locator('summary').click();
  const summary=JSON.parse((await h.download(page,()=>card.getByRole('button',{name:'下載檢查摘要'}).click())).toString());
  expect(summary.revision).toEqual({id:'revision-test',number:1});
  expect(summary.project_sha256).toBe(h.engine(['inspect-summary'],original.project).project_sha256);
  // Exporting an edited project file must not attach the old stored revision.
  await h.download(page,()=>page.evaluate(()=>{
    partDraft.name+=' v3';
    partTicket++;
    saveWorkpieceFile(partDraft);
    render();
  }));
  await expect(card).toContainText(' v3',{timeout:30000});
  await expect(card).not.toContainText('revision-test #1');
  await card.locator('summary').click();
  const changed=JSON.parse((await h.download(page,()=>card.getByRole('button',{name:'下載檢查摘要'}).click())).toString());
  expect(changed.project_sha256).not.toBe(summary.project_sha256);
  expect(changed.revision).toBeUndefined();
  h.assert(!page.errors.length, page.errors.join('\n'));
  return 'Workbench and CLI share local revisions; a stale base is refused.';
});
