"""Read/write the same local revision through the desktop workbench and CLI."""

import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
with TemporaryDirectory() as directory, sync_playwright() as playwright:
    env = {**os.environ, "OPEN_JCAM_DATA_DIR": directory}
    server = subprocess.Popen(
        [sys.executable, ROOT / "scripts/open_workbench.py", "--no-browser"],
        env=env, stdout=subprocess.PIPE, text=True,
    )
    try:
        browser = playwright.chromium.launch(
            executable_path=os.getenv("CHROMIUM"), args=["--no-sandbox"],
        )
        page = browser.new_page()
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto(server.stdout.readline().strip())
        button = page.get_by_role("button", name="本機工件修訂")
        button.click()
        dialog = page.get_by_role("dialog", name="本機工件修訂")
        dialog.get_by_label("工件 ID").fill("revision-test")
        dialog.get_by_role("button", name="儲存為新修訂").click()
        expect(dialog.get_by_role("status")).to_have_text("已儲存工件修訂 1")

        command = [sys.executable, "-m", "open_jcam", "project-revision"]

        def invoke(request):
            result = subprocess.run(
                command, cwd=ROOT, env=env, input=json.dumps({"project_id": "revision-test"} | request),
                text=True, capture_output=True, check=True,
            )
            return json.loads(result.stdout)

        original = invoke({})
        updated = original["project"] | {"name": "來自 CLI 的第二版"}
        assert invoke({"expected_revision": 1, "project": updated})["revision"] == 2
        dialog.get_by_role("button", name="儲存為新修訂").click()
        expect(dialog.get_by_role("status")).to_contain_text("基準修訂已過期")
        dialog.get_by_role("button", name="開啟最新修訂").click()
        expect(page.get_by_role("heading", name=updated["name"])).to_be_visible()
        button.click()
        dialog.get_by_label("修訂號碼").fill("1")
        dialog.get_by_role("button", name="開啟指定修訂").click()
        expect(page.get_by_role("heading", name=original["project"]["name"], exact=True)).to_be_visible()
        assert not errors, errors
        browser.close()
    finally:
        server.terminate()
        server.wait(10)
