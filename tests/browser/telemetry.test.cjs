// MTConnect alignment, file exchange and read-only polling.
'use strict';
const h = require('./harness.cjs');
const { expect } = h;

h.run(async ({ cleanup }) => {
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT, 'dist/Open-JCAM-Setup.html'), 'utf8'));
  const open = (p) => page.evaluate((part) => { cadTwinMode = true; openPart(part, 0, 'cad'); }, p);
  await open(h.fixture('arc.part.json'));
  await page.getByText('MTConnect 遙測', { exact: true }).click({ timeout: 30000 });
  const panel = page.locator('.telemetry-panel');
  const upload = panel.getByLabel('載入 MTConnect XML 或遙測記錄');
  const start = panel.getByLabel('實際開始時間（含時區）');
  const age = panel.getByLabel('有效取樣間隔上限（秒）');
  const fixturePath = h.path.join(h.ROOT, 'examples/arc.mtconnect.xml');
  const fixtureXml = h.fs.readFileSync(fixturePath, 'utf8');
  const text = (t) => panel.getByText(t, { exact: true });
  const tip = panel.getByText('推算刀尖（裝夾 mm） 2.000, 0.000, 38.100');
  const record = async () => JSON.parse(await h.download(page, () => panel.getByRole('button', { name: '儲存遙測記錄' }).click()));
  await upload.setInputFiles(fixturePath);
  await expect(text('已載入 4 筆位置觀測。')).toBeVisible();
  await expect(panel.getByLabel('遙測機台')).toHaveValue('virtual-mill');
  await page.getByLabel('模擬刀位').fill('0');
  for (const [axis, factor, offset] of [['X', '-1', '0'], ['Y', '1', '-4'], ['Z', '25.4', '0']]) {
    await panel.getByLabel(`${axis} 位置資料 ID`).fill(`${axis.toLowerCase()}-act`);
    await panel.getByLabel(`${axis} 倍率`).fill(factor);
    await panel.getByLabel(`${axis} 偏置`).fill(offset);
  }
  await start.fill('2026-12-02T08:00:00Z');
  await expect(panel.locator('tbody tr').first().locator('td').nth(2)).toHaveText('2.000');
  await expect(tip).toBeVisible();
  await start.fill('2026-12-02T08:00:00.600Z');
  await expect(text('訊號不可用')).toHaveCount(1);
  await expect(panel.getByText('推算刀尖', { exact: false })).toHaveCount(0);
  await age.fill('0.2');
  await expect(text('資料過期')).toHaveCount(2);
  await start.fill('2026-12-02T07:59:59Z');
  await expect(text('資料缺口')).toHaveCount(3);
  await start.fill('2026-12-02T08:00:00Z');
  const tape = await record();
  expect(tape.alignment.axes.Z.factor).toBe(25.4);
  await panel.getByLabel('Z 倍率').fill('1');
  await upload.setInputFiles(h.file('recording.json', tape, 'application/json'));
  await expect(panel.getByLabel('Z 倍率')).toHaveValue('25.4');
  await expect(tip).toBeVisible();
  await upload.setInputFiles(h.file('invalid.xml', '<!DOCTYPE example><example/>', 'application/xml'));
  await expect(text('MTConnect XML 不接受文件型別宣告。')).toBeVisible();
  await expect(tip).toBeVisible();
  const late = structuredClone(tape);
  late.samples[0].acquired = late.samples[0].time + 1000;
  await upload.setInputFiles(h.file('late.json', late, 'application/json'));
  await expect(text('採集延遲')).toHaveCount(1);

  const calls = [];
  const fakeAgent = (route) => {
    calls.push(route.request().method());
    if (calls.length < 3) {
      const now = new Date().toISOString();
      route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'application/xml',
        body: fixtureXml.replace(/timestamp="[^"]+"/g, `timestamp="${now}"`) });
    } else route.abort();
  };
  const endpoint = 'https://mtconnect.test/current';
  await page.route(endpoint, fakeAgent);
  await panel.getByLabel('MTConnect 唯讀網址').fill(endpoint);
  await panel.getByRole('button', { name: '開始唯讀連線' }).click();
  await expect(panel.getByText('MTConnect 已連線', { exact: false })).toBeVisible();
  await expect(panel.getByText('MTConnect 連線失敗', { exact: false })).toBeVisible({ timeout: 10000 });
  await panel.getByRole('button', { name: '停止連線' }).click();
  await expect(text('已停止遙測連線。')).toBeVisible();
  expect(calls).toEqual(['GET', 'GET', 'GET']);
  const recorded = await record();
  h.assert(recorded.samples.length === 4 && recorded.samples.every((row) => row.acquired), 'four acquired samples');
  await page.unroute(endpoint, fakeAgent);
  await page.route(endpoint, (route) => route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*' },
    contentType: 'application/xml', body: fixtureXml.replace('instanceId="24"', 'instanceId="25"') }));
  await panel.getByRole('button', { name: '開始唯讀連線' }).click();
  await expect(panel.getByText('MTConnect 代理已重啟', { exact: false })).toBeVisible();
  expect(await record()).toEqual(recorded);

  await open(h.fixture('reclamp-thread.part.json'));
  await expect(page.getByText('資料來源：已回讀 NC', { exact: false })).toBeVisible({ timeout: 30000 });
  await page.getByText('MTConnect 遙測', { exact: true }).click();
  const [step, end, seconds, command] = await page.evaluate(() => {
    const trace = twinCache.get(partDraft).plan.trace;
    const i = trace.findIndex((move) => move.spindle_sync);
    const m = trace[i];
    return [i, m.elapsed_motion_s, m.motion_s, m.spindle_sync.signed_revolutions * 360];
  });
  const epoch = Date.UTC(2026, 11, 2, 8) / 1000;
  const samples = [end - seconds - 0.06, end - seconds + 0.06, end - 0.06, end + 0.06].map((t, i) => {
    const ms = Math.round((epoch + t) * 1000);
    const angle = 7200 + command * ((ms - epoch * 1000) / 1000 - (end - seconds)) / seconds;
    const value = (angle + (i >= 2 ? 5 : 0)) / 360;
    return `<Angle subType="ACTUAL" dataItemId="encoder" sequence="${i + 10}" timestamp="${new Date(ms).toISOString()}">${value}</Angle>`;
  });
  const angleTrace = async (observations) => {
    const xml = '<MTConnectStreams xmlns="urn:mtconnect.org:MTConnectStreams:2.0"><Header instanceId="30"/>'
      + '<Streams><DeviceStream name="virtual-lathe"><ComponentStream><Samples>'
      + observations.join('') + '</Samples></ComponentStream></DeviceStream></Streams></MTConnectStreams>';
    await upload.setInputFiles(h.file('encoder.xml', xml, 'application/xml'));
    await expect(text(`已載入 ${observations.length} 筆位置觀測。`)).toBeVisible();
    await start.fill('2026-12-02T08:00:00Z');
    await age.fill('0.2');
    await panel.getByLabel('主軸連續角度資料 ID').fill('encoder');
    await panel.getByLabel('主軸角度倍率').fill('360');
    await page.getByLabel('模擬刀位').fill(String(step));
  };
  await angleTrace(samples);
  const phase = panel.locator('tbody tr').filter({ hasText: '主軸角位移 °' });
  await expect(phase.locator('td').nth(3)).toHaveText('5.000');
  expect((await record()).alignment.spindle).toEqual({ id: 'encoder', factor: 360 });
  await angleTrace(samples.slice(0, -1));
  await expect(phase.getByText('資料缺口')).toBeVisible();
  await expect(phase.locator('td').nth(3)).toHaveText('—');
  h.assert(!page.errors.length, page.errors.join('\n'));
  return 'MTConnect alignment, recordings, polling, restarts and spindle phase passed.';
});
