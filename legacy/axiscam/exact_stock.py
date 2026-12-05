"""Native B-rep removal, evaluated from the effective part plan in setup coordinates."""

from pathlib import Path
from . import asset_store, parts
from .replay_geometry import exact_geometry
from .exact_runner import run


def simulate(request, *, python=None, lib=None):
    if not isinstance(request, dict):
        raise ValueError("expected a part or an exact-stock request")
    project = request.get("project", request)
    from .native_engine import exact_stock, has_occt

    cached = isinstance(project, dict) and isinstance(project.get("cad"), dict) and "mesh" in project["cad"]
    # The Python core cannot read a cached large mesh; the native core plans from it. A native
    # engine with Open CASCADE linked in also runs every Boolean without a FreeCAD runtime.
    if cached or (python is None and lib is None and has_occt()):
        return exact_stock(request, python, lib)
    report = parts.motion_plan(project)
    d = exact_geometry(parts.Context(), project, report["operations"], report["trace"])
    cad = project.get("cad", {})
    d["cad"] = {k:v for k,v in cad.items() if k in ("kind","exchange_base64","sha256","exchange_placement")}
    exchange = asset_store.exchange_asset(cad)
    if exchange is not None:
        d["cad"]["exchange_base64"] = exchange
    d["step"] = request.get("step", d["last_step"])
    d["display_mm"] = request.get("display_mm", 0.05)
    d["sweep_mm"] = request.get("sweep_mm", 0.05)
    return run(d, Path(__file__).with_name("exact_worker.py").read_text(encoding="utf-8"), python, lib)
