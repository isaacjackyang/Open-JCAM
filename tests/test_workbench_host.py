"""Exercise the native HTTP host without a usable Python/FreeCAD bridge."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import build_opener, ProxyHandler, Request

from axiscam import hypermill, stl_import
from test_hypermill import STREAM, r2000
from workbench_host import NATIVE, ROOT


@unittest.skipUnless(NATIVE.is_file(), "build the release binary first")
class WorkbenchHost(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        env = patch.dict(os.environ, OPEN_JCAM_DATA_DIR=tmp.name,
                         OPEN_JCAM_BRIDGE_PYTHON=os.path.join(tmp.name, "missing"))
        env.start()
        self.addCleanup(env.stop)
        server = subprocess.Popen([str(NATIVE), "workbench", "--no-browser"],
                                  cwd=ROOT, stdout=subprocess.PIPE, text=True)
        self.addCleanup(server.stdout.close)
        self.addCleanup(server.wait)
        self.addCleanup(server.terminate)
        self.origin = server.stdout.readline().strip().rstrip("/")
        self.assertTrue(self.origin.startswith("http://127.0.0.1:"))
        page = self.request("/")[1]
        self.key = re.search(rb'<meta name="axiscam-step" content="([^"]+)">', page)[1].decode()

    def request(self, path, body=None, **headers):
        if hasattr(self, "key"):
            headers.setdefault("X-AxisCAM-Key", self.key)
        if body is not None:
            headers.setdefault("Origin", self.origin)
            if isinstance(body, dict):
                body = json.dumps(body).encode()
        req = Request(self.origin + path, body, headers)
        try:
            response = build_opener(ProxyHandler({})).open(req, timeout=10)
        except HTTPError as exc:
            response = exc
        with response:
            return response.code, response.read()

    def test_local_boundary(self):
        self.assertIn(b"<svg", self.request("/favicon.ico")[1])
        self.assertEqual(self.request("/", Host="example.org")[0], 404)
        self.assertEqual(self.request("/machine-library", **{"X-AxisCAM-Key": "invalid"})[0], 404)
        self.assertEqual(self.request("/stl", b"x", Origin="https://example.org")[0], 403)
        self.assertEqual(self.request("/stl", b"x", **{"X-AxisCAM-Key": "invalid"})[0], 403)
        self.assertEqual(self.request("/stl", b"")[0], 422)
        code, body = self.request("/prepare-native-face", {"asset_sha256": "0"*64,
                                                          "exchange_base64": "YQ=="})
        self.assertEqual(code, 422)
        self.assertIn(b"revision mismatch", body)

    def test_shared_machine_database_and_concurrent_revision(self):
        route = "/machine-library"
        profile = dict(id="x", name="示範", architecture="xyz", post="linuxcnc",
                       kind="machine_profile", version=1, machine={}, options={}, m_codes=[])
        # Seed a legacy database independently of the current workbench.
        database = Path(os.environ["OPEN_JCAM_DATA_DIR"]) / "machines.sqlite3"
        db = sqlite3.connect(database)
        self.addCleanup(db.close)
        record = dict(profiles=[profile], defaultId="x")
        with db:
            db.execute("CREATE TABLE library (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL)")
            db.execute("INSERT INTO library VALUES (1, 1, ?)", (json.dumps(record),))
        update = dict(record, revision=1)
        self.assertEqual(json.loads(self.request(route)[1]), update)
        self.assertEqual(self.request(route, dict(update, profiles=[profile, profile]))[0], 422)
        profile["name"] = "編輯"
        with ThreadPoolExecutor(2) as pool:
            responses = list(pool.map(lambda _: self.request(route, update), range(2)))
        self.assertEqual(sorted(code for code, _ in responses), [200, 409])
        saved = dict(update, revision=2)
        self.assertEqual(json.loads(dict(responses)[200]), saved)
        revision, data = db.execute("SELECT revision, data FROM library WHERE id=1").fetchone()
        self.assertEqual(dict(json.loads(data), revision=revision), saved)

    def test_native_imports(self):
        stl = (ROOT / "examples/crown.stl").read_bytes()
        dwg = r2000(STREAM)
        for route, name, data, importer in [
            ("/stl", "模型.stl", stl, stl_import),
            ("/hypermill", "加工.dwg", dwg, hypermill),
        ]:
            with self.subTest(route=route):
                code, result = self.request(route, data, **{"X-AxisCAM-Name": quote(name)})
                self.assertEqual(code, 200)
                self.assertEqual(json.loads(result), importer.import_bytes(data, name))
