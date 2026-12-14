import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from axiscam import freecad_runtime as runtime


class FreeCADRuntime(unittest.TestCase):
    def test_windows_installs_and_partial_overrides(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            installs = [base / "FreeCAD 1.1", base / "Programs/FreeCAD 1.0"]
            for root in installs:
                (root / "bin").mkdir(parents=True)
                (root / "bin/python.exe").touch()
                (root / "lib").mkdir()
                (root / "lib/FreeCAD.pyd").touch()
            env = {"ProgramFiles": tmp, "LOCALAPPDATA": tmp}
            with patch.dict(os.environ, env, clear=True), patch.object(runtime.shutil, "which", return_value=None):
                pairs = list(runtime.windows_candidates(None, None))
                for root in installs:
                    exe, lib = str(root / "bin/python.exe"), str(root / "lib")
                    self.assertIn((exe, lib), pairs)
                    self.assertIn((exe, lib), list(runtime.windows_candidates(None, lib)))
                    self.assertIn((exe, lib), list(runtime.windows_candidates(exe, None)))
                self.assertEqual(list(runtime.windows_candidates("explicit.exe", "custom")), [("explicit.exe", "custom")])

    def test_unusable_interpreter_has_actionable_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            missing = str(Path(tmp) / "missing-python")
            with self.assertRaises(ValueError) as error:
                runtime.resolve_runtime(missing, tmp)
            self.assertIn(missing, str(error.exception))
            self.assertIn("--check-freecad", str(error.exception))

    def test_large_kernel_script_preserves_stdin_and_arguments(self):
        with tempfile.TemporaryDirectory(prefix="Open-JCAM CAD ") as tmp:
            source = "#" + "x" * 40000 + "\nimport sys\nprint(sys.argv[1], sys.stdin.read())\n"
            command = runtime.kernel_command(sys.executable, tmp, source, "tool position", script=Path(tmp) / "曲面.py")
            self.assertLess(len(subprocess.list2cmdline(command)), 1000)
            result = subprocess.run(command, input="42.5", text=True, capture_output=True, check=True)
            self.assertEqual(result.stdout.strip(), "tool position 42.5")
