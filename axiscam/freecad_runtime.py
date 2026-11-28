"""Locate a matching interpreter, FreeCAD extension and native dependencies."""

from functools import lru_cache
import os
from pathlib import Path
import shutil
import subprocess
import sys


def windows_candidates(python, lib):
    """Yield installation-local pairs, including per-user and portable installs."""
    if python and lib:
        yield python, lib
        return
    roots = []
    if python:
        location = Path(shutil.which(python) or python).parent
        roots.extend([location, location.parent])
    if lib:
        roots.extend([Path(lib).parent, Path(lib)])
    for name in ("FreeCADCmd.exe", "FreeCAD.exe"):
        exe = shutil.which(name)
        if exe:
            roots.append(Path(exe).parent.parent)
    for variable in ("ProgramW6432", "ProgramFiles", "LOCALAPPDATA"):
        base = os.environ.get(variable)
        if base:
            directory = Path(base) / "Programs" if variable == "LOCALAPPDATA" else Path(base)
            roots.extend(sorted(directory.glob("FreeCAD*"), reverse=True))

    for root in dict.fromkeys(roots):
        interpreters = [Path(python)] if python else [root / "bin/python.exe", root / "python.exe"]
        modules = [Path(lib)] if lib else [root / "bin", root / "lib", root]
        for exe in interpreters:
            if python or exe.is_file():
                for folder in modules:
                    if lib or any(folder.glob("FreeCAD*.pyd")):
                        yield str(exe), str(folder)
    # Conda or manually configured Python may already import FreeCAD on sys.path.
    yield python or sys.executable, lib or str(Path(python or sys.executable).parent)


def kernel_command(python, lib, source, *args):
    # CPython 3.8+ on Windows uses explicit DLL search directories for .pyd files.
    # Keep directory handles alive until the worker has finished loading plug-ins.
    bootstrap = ""
    if os.name == "nt":
        bootstrap = (
            "import os, sys\nfrom pathlib import Path\n"
            f"_fc_lib = Path({str(lib)!r}).resolve()\n"
            "_fc_dirs = (_fc_lib, _fc_lib.parent / 'bin', Path(sys.executable).parent, "
            "Path(sys.prefix) / 'Library' / 'bin')\n"
            "_fc_handles = [os.add_dll_directory(str(d)) for d in dict.fromkeys(_fc_dirs) if d.is_dir()]\n"
        )
    return [python, "-c", bootstrap + source, *args]


def resolve_runtime(python=None, lib=None):
    return _resolve_runtime(python or os.getenv("AXISCAM_FREECAD_PYTHON"),
                            lib or os.getenv("AXISCAM_FREECAD_LIB"))


@lru_cache(maxsize=8)
def _resolve_runtime(python, lib):
    if os.name == "nt":
        candidates = windows_candidates(python, lib)
    else:
        system_lib = Path("/usr/lib/freecad/lib")
        candidates = [(python or ("/usr/bin/python3" if system_lib.is_dir() else sys.executable),
                       lib or str(system_lib))]
    failures = []
    probe = "import sys\nsys.path.insert(0, sys.argv[1])\nimport FreeCAD, Part"
    for exe, folder in dict.fromkeys(candidates):
        try:
            result = subprocess.run(kernel_command(exe, folder, probe, folder),
                                    capture_output=True, timeout=20)
        except (OSError, subprocess.TimeoutExpired) as error:
            detail = str(error)
        else:
            if result.returncode == 0:
                return exe, folder
            lines = result.stderr.decode(errors="replace").strip().splitlines()
            detail = lines[-1] if lines else f"exit code {result.returncode}"
        failures.append(f"{exe} | {folder} | {detail}")
    raise ValueError(
        "FreeCAD/Part could not be loaded. Install FreeCAD or set "
        "AXISCAM_FREECAD_PYTHON to its Python executable and AXISCAM_FREECAD_LIB "
        "to its module directory. Check with START_UI.cmd --check-freecad. Tried:\n"
        + "\n".join(failures)
    )
