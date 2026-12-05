"""Refine a CAD model by reading its registered exchange asset in the workbench."""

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
    registered = subprocess.run(
        [sys.executable, "-m", "open_jcam", "asset-put", str(ROOT / "examples/sloped-plate.step")],
        cwd=ROOT, env=env, capture_output=True, text=True, check=True,
    )
    digest = json.loads(registered.stdout)["sha256"]
    cad = json.loads((ROOT / "examples/sloped-plate.part.json").read_text())["cad"]
    cad.pop("exchange_base64", None)
    cad.update(source="stored-plate.step", exchange_asset_sha256=digest)
    server = subprocess.Popen(
        [sys.executable, ROOT / "scripts/open_workbench.py", "--no-browser"],
        env=env, stdout=subprocess.PIPE, text=True,
    )
    try:
        browser = playwright.chromium.launch(executable_path=os.getenv("CHROMIUM"), args=["--no-sandbox"])
        page = browser.new_page()
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto(server.stdout.readline().strip())
        page.locator("#file").set_input_files({
            "name": "stored-plate.cad.json", "mimeType": "application/json",
            "buffer": json.dumps(cad).encode(),
        })
        expect(page.get_by_role("heading", name="stored-plate.step")).to_be_visible()
        page.get_by_label("曲面離散弦差 mm").fill("0.08")
        page.get_by_role("button", name="依弦差重新讀取曲面").click()
        expect(page.get_by_text("匯入弦差 0.08 mm", exact=False)).to_be_visible(timeout=30000)
        updated = page.evaluate("cadModel")
        assert updated["exchange_asset_sha256"] == digest
        assert "exchange_base64" not in updated
        assert not errors, errors
        browser.close()
    finally:
        server.terminate()
        server.wait(10)
