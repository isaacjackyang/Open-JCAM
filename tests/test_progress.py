"""Both cores report planning stages without changing the planned result."""

import json
import os
from pathlib import Path
import subprocess
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from axiscam import parts

RUST = ROOT / "rust/target/release" / ("open-jcam.exe" if sys.platform == "win32" else "open-jcam")
PART = ROOT / "examples/sloped-plate.part.json"


def stages(stderr):
    return [json.loads(line)["progress"] for line in stderr.splitlines() if line.startswith('{"progress"')]


class PlanningProgress(unittest.TestCase):
    def test_python_callback_counts_operations_then_trace(self):
        seen = []
        project = json.loads(PART.read_text(encoding="utf-8"))
        with_progress = parts.plan(project, progress=lambda *a: seen.append(a))
        n = len(project["operations"])
        self.assertEqual(seen[: n + 1], [("operation", i, n) for i in range(n + 1)])
        self.assertEqual(seen[n + 1], ("trace", 0, 1))
        self.assertEqual(with_progress, parts.plan(json.loads(PART.read_text(encoding="utf-8"))))

    def test_python_cli_writes_json_lines(self):
        out = subprocess.run([sys.executable, "-m", "axiscam", "plan", str(PART), "--progress"],
                             cwd=ROOT, capture_output=True, text=True, check=True)
        self.assertEqual(stages(out.stderr)[-1], {"stage": "trace", "done": 1, "total": 1})
        json.loads(out.stdout)

    @unittest.skipUnless(RUST.exists(), "build rust/target/release/open-jcam for the parity check")
    def test_rust_cli_reports_the_same_stages(self):
        env = {**os.environ, "AXISCAM_PROGRESS": "1"}
        rust = subprocess.run([str(RUST), "plan", str(PART)], capture_output=True, text=True, check=True, env=env)
        py = subprocess.run([sys.executable, "-m", "axiscam", "plan", str(PART)], cwd=ROOT,
                            capture_output=True, text=True, check=True, env=env)
        self.assertEqual(stages(rust.stderr), stages(py.stderr))

    @unittest.skipUnless(RUST.exists(), "build rust/target/release/open-jcam for the parity check")
    def test_machining_commands_report_their_real_stages(self):
        project = ROOT / "examples/indexed-side.part.json"
        commands = {
            "simulate": "audit", "estimate-time": "postprocess",
            "post": "postprocess", "replay-nc": "milling-stock",
        }
        for command, last_stage in commands.items():
            with self.subTest(command=command):
                subprocesses = ([sys.executable, "-m", "axiscam"], [str(RUST)])
                logs = []
                for runner in subprocesses:
                    out = subprocess.run(
                        [*runner, command, str(project), "--progress"],
                        cwd=ROOT, capture_output=True, text=True, check=True,
                    )
                    logs.append(stages(out.stderr))
                self.assertEqual(logs[0], logs[1])
                self.assertEqual(logs[0][-1], {"stage": last_stage, "done": 1, "total": 1})
                if command == "replay-nc":
                    self.assertEqual(logs[0][-3], {"stage": "readback", "done": 1, "total": 1})


if __name__ == "__main__":
    unittest.main()
