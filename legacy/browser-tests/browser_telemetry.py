"""Check MTConnect alignment, file exchange, and read-only polling in Chromium."""

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
with sync_playwright() as playwright:
    browser = playwright.chromium.launch(
        executable_path=os.getenv("CHROMIUM"), args=["--no-sandbox"],
    )
    page = browser.new_page()
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.set_content((ROOT / "dist/Open-JCAM-Setup.html").read_text(encoding="utf-8"))
    part = json.loads((ROOT / "examples/arc.part.json").read_text(encoding="utf-8"))
    page.evaluate("part => {cadTwinMode = true; openPart(part, 0, 'cad')}", part)
    page.get_by_text("MTConnect 遙測", exact=True).click(timeout=30000)
    panel = page.locator(".telemetry-panel")
    upload = panel.get_by_label("載入 MTConnect XML 或遙測記錄")
    start = panel.get_by_label("實際開始時間（含時區）")
    age = panel.get_by_label("有效取樣間隔上限（秒）")
    fixture = ROOT / "examples/arc.mtconnect.xml"
    upload.set_input_files(fixture)
    expect(panel.get_by_text("已載入 4 筆位置觀測。")).to_be_visible()
    expect(panel.get_by_label("遙測機台")).to_have_value("virtual-mill")
    page.get_by_label("模擬刀位").fill("0")
    for axis, factor, offset in (("X", "-1", "0"), ("Y", "1", "-4"), ("Z", "25.4", "0")):
        panel.get_by_label(f"{axis} 位置資料 ID").fill(f"{axis.lower()}-act")
        panel.get_by_label(f"{axis} 倍率").fill(factor)
        panel.get_by_label(f"{axis} 偏置").fill(offset)
    start.fill("2026-12-02T08:00:00Z")
    expect(panel.locator("tbody tr").first.locator("td").nth(2)).to_have_text("2.000")
    expect(panel.get_by_text("推算刀尖（裝夾 mm） 2.000, 0.000, 38.100")).to_be_visible()
    start.fill("2026-12-02T08:00:00.600Z")
    expect(panel.get_by_text("訊號不可用", exact=True)).to_have_count(1)
    expect(panel.get_by_text("推算刀尖", exact=False)).to_have_count(0)
    age.fill("0.2")
    expect(panel.get_by_text("資料過期", exact=True)).to_have_count(2)
    start.fill("2026-12-02T07:59:59Z")
    expect(panel.get_by_text("資料缺口", exact=True)).to_have_count(3)
    start.fill("2026-12-02T08:00:00Z")
    with page.expect_download() as download:
        panel.get_by_role("button", name="儲存遙測記錄").click()
    tape = download.value.path().read_bytes()
    assert json.loads(tape)["alignment"]["axes"]["Z"]["factor"] == 25.4
    panel.get_by_label("Z 倍率").fill("1")
    upload.set_input_files({"name": "recording.json", "mimeType": "application/json", "buffer": tape})
    expect(panel.get_by_label("Z 倍率")).to_have_value("25.4")
    expect(panel.get_by_text("推算刀尖（裝夾 mm） 2.000, 0.000, 38.100")).to_be_visible()
    upload.set_input_files({"name": "invalid.xml", "mimeType": "application/xml", "buffer": b"<!DOCTYPE example><example/>"})
    expect(panel.get_by_text("MTConnect XML 不接受文件型別宣告。")).to_be_visible()
    expect(panel.get_by_text("推算刀尖（裝夾 mm） 2.000, 0.000, 38.100")).to_be_visible()
    late = json.loads(tape)
    late["samples"][0]["acquired"] = late["samples"][0]["time"] + 1000
    upload.set_input_files({"name": "late.json", "mimeType": "application/json", "buffer": json.dumps(late).encode()})
    expect(panel.get_by_text("採集延遲", exact=True)).to_have_count(1)

    calls = []

    def fake_agent(route):
        calls.append(route.request.method)
        if len(calls) < 3:
            now = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
            body = re.sub(r'timestamp="[^"]+"', f'timestamp="{now}"', fixture.read_text(encoding="utf-8"))
            route.fulfill(status=200, headers={"Access-Control-Allow-Origin": "*"}, content_type="application/xml", body=body)
        else:
            route.abort()

    endpoint = "https://mtconnect.test/current"
    page.route(endpoint, fake_agent)
    panel.get_by_label("MTConnect 唯讀網址").fill(endpoint)
    panel.get_by_role("button", name="開始唯讀連線").click()
    expect(panel.get_by_text("MTConnect 已連線", exact=False)).to_be_visible()
    expect(panel.get_by_text("MTConnect 連線失敗", exact=False)).to_be_visible(timeout=10000)
    panel.get_by_role("button", name="停止連線").click()
    expect(panel.get_by_text("已停止遙測連線。")).to_be_visible()
    assert calls == ["GET", "GET", "GET"], calls
    with page.expect_download() as download:
        panel.get_by_role("button", name="儲存遙測記錄").click()
    recorded = json.loads(download.value.path().read_bytes())
    assert len(recorded["samples"]) == 4 and all(row["acquired"] for row in recorded["samples"])
    page.unroute(endpoint, fake_agent)
    page.route(endpoint, lambda route: route.fulfill(
        status=200, headers={"Access-Control-Allow-Origin": "*"}, content_type="application/xml",
        body=fixture.read_text(encoding="utf-8").replace('instanceId="24"', 'instanceId="25"'),
    ))
    panel.get_by_role("button", name="開始唯讀連線").click()
    expect(panel.get_by_text("MTConnect 代理已重啟", exact=False)).to_be_visible()
    with page.expect_download() as download:
        panel.get_by_role("button", name="儲存遙測記錄").click()
    assert json.loads(download.value.path().read_bytes()) == recorded

    millturn = json.loads((ROOT / "examples/reclamp-thread.part.json").read_text())
    page.evaluate("part => {cadTwinMode = true; openPart(part, 0, 'cad')}", millturn)
    expect(page.get_by_text("資料來源：已回讀 NC", exact=False)).to_be_visible(timeout=30000)
    page.get_by_text("MTConnect 遙測", exact=True).click()
    sync = page.evaluate("""() => {
      const trace = twinCache.get(partDraft).plan.trace;
      const step = trace.findIndex(move => move.spindle_sync);
      const m = trace[step];
      return [step, m.elapsed_motion_s, m.motion_s, m.spindle_sync.signed_revolutions * 360];
    }""")
    step, end, seconds, command = sync
    epoch = datetime(2026, 12, 2, 8, tzinfo=timezone.utc).timestamp()
    samples = []
    for i, t in enumerate((end - seconds - .06, end - seconds + .06, end - .06, end + .06)):
        sample_ms = round((epoch + t) * 1000)
        stamp = datetime.fromtimestamp(sample_ms / 1000, timezone.utc).isoformat(timespec="milliseconds")
        angle = 7200 + command * ((sample_ms - epoch * 1000) / 1000 - (end - seconds)) / seconds
        value = (angle + (5 if i >= 2 else 0)) / 360
        samples.append(f'<Angle subType="ACTUAL" dataItemId="encoder" sequence="{i + 10}" timestamp="{stamp}">{value}</Angle>')

    def angle_trace(observations):
        xml = ('<MTConnectStreams xmlns="urn:mtconnect.org:MTConnectStreams:2.0"><Header instanceId="30"/>'
               '<Streams><DeviceStream name="virtual-lathe"><ComponentStream><Samples>'
               + ''.join(observations) + '</Samples></ComponentStream></DeviceStream></Streams></MTConnectStreams>')
        upload.set_input_files({"name": "encoder.xml", "mimeType": "application/xml", "buffer": xml.encode()})
        expect(panel.get_by_text(f"已載入 {len(observations)} 筆位置觀測。")).to_be_visible()
        start.fill("2026-12-02T08:00:00Z")
        age.fill("0.2")
        panel.get_by_label("主軸連續角度資料 ID").fill("encoder")
        panel.get_by_label("主軸角度倍率").fill("360")
        page.get_by_label("模擬刀位").fill(str(step))

    angle_trace(samples)
    phase = panel.locator("tbody tr").filter(has_text="主軸角位移 °")
    expect(phase.locator("td").nth(3)).to_have_text("5.000")
    with page.expect_download() as download:
        panel.get_by_role("button", name="儲存遙測記錄").click()
    assert json.loads(download.value.path().read_bytes())["alignment"]["spindle"] == {"id":"encoder", "factor":360}
    angle_trace(samples[:-1])
    expect(phase.get_by_text("資料缺口")).to_be_visible()
    expect(phase.locator("td").nth(3)).to_have_text("—")
    assert not errors, errors
    browser.close()
