"""Exercise locale changes on the actual workbench without replacing its live forms."""
import json
import os
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from tempfile import TemporaryDirectory
import subprocess
import sys
from contextlib import contextmanager

from playwright.sync_api import expect, sync_playwright

root = Path(__file__).resolve().parents[1]
@contextmanager
def native_workbench(directory):
    proc = subprocess.Popen(
        [sys.executable, root / "scripts/open_workbench.py", "--no-browser"],
        env={**os.environ, "OPEN_JCAM_DATA_DIR": directory},
        stdout=subprocess.PIPE, text=True)
    try:
        yield proc.stdout.readline().strip()
    finally:
        proc.terminate()
        proc.wait(timeout=10)


server = ThreadingHTTPServer(("127.0.0.1", 0), partial(SimpleHTTPRequestHandler, directory=root / "dist"))
Thread(target=server.serve_forever, daemon=True).start()
try:
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM"), args=["--no-sandbox"])
        page = browser.new_page(locale="en-US")
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(f"http://127.0.0.1:{server.server_port}/Open-JCAM-Setup.html")
        selector = page.locator("#ui-language")
        button = lambda text: page.get_by_role("button", name=text, exact=True).first
        expect(page.get_by_role("heading", name="CAD 加工工作區")).to_be_visible()
        expect(selector).to_have_value("zh-TW")
        part = json.loads((root / "examples/sloped-plate.part.json").read_text())
        part.update(name="移動物件", tool_library_name="測試刀庫", operations=[])
        page.get_by_label("工件專案檔").set_input_files(dict(
            name="bilingual.part.json", mimeType="application/json", buffer=json.dumps(part).encode()))
        expect(page.get_by_role("heading", name=part["name"], exact=True)).to_be_visible()
        def save(label):
            with page.expect_download() as result:
                button(label).click()
            return json.loads(Path(result.value.path()).read_bytes())
        before = save("儲存工件專案")
        button("移動工件").click()
        page.get_by_label("位移 X mm").fill("12.5")
        selector.select_option("en")
        expect(page.locator("html")).to_have_attribute("lang", "en")
        expect(page.get_by_label("Displacement X mm")).to_have_value("12.5")
        expect(page.get_by_role("heading", name=part["name"], exact=True)).to_be_visible()
        expect(button("Return to machining geometry")).to_be_visible()
        button("Preview placement").click()
        selector.select_option("zh-TW")
        expect(page.get_by_label("位移 X mm")).to_have_value("12.5")
        button("取消定位").click()
        selector.select_option("en")
        assert save("Save workpiece project") == before
        button("Machine profiles").click()
        expect(page.get_by_label("Machine library", exact=True)).to_be_visible()
        button("Machining options").click()
        page.get_by_placeholder("Search options or setting keys").fill("allowance")
        expect(page.locator(".orca-row").first).to_be_visible()
        page.reload()
        expect(selector).to_have_value("en")
        expect(page.get_by_role("heading", name="CAD machining workspace")).to_be_visible()
        expect(page.get_by_role("img", name="Coordinate axes: X, Y, Z")).to_be_visible()
        # Verify the entire navigation tree and newly rendered pages in English.
        workspace = page.locator("#workspace")
        tabs = workspace.locator("button").all_text_contents()
        advanced = workspace.locator(".ws-menu button").all_text_contents()
        assert len(tabs) == 14
        for title in tabs:
            if title in advanced:
                workspace.locator(".ws-more summary").click()
            workspace.get_by_role("button", name=title, exact=True).click()
            expect(page.locator("#content h1")).to_be_visible()
            assert page.locator("#content h1").evaluate(r"n => !/\p{Script=Han}/u.test(n.textContent)")
        with TemporaryDirectory() as directory:
            with native_workbench(directory) as first:
                page.goto(first)
                expect(selector).to_have_value("zh-TW")
                selector.select_option("en")
                with native_workbench(directory) as second:
                    assert first != second
                    page.goto(second)
                    expect(selector).to_have_value("en")
                    expect(page.get_by_role("heading", name="CAD machining workspace")).to_be_visible()
        assert not errors, errors
        browser.close()
finally:
    server.shutdown()
print("Default zh-TW, live EN/ZH switching, persisted locale, translated search and identical project data passed.")
