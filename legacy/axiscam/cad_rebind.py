"""Compare selected native entities between two immutable CAD revisions."""

from pathlib import Path

from . import asset_store
from .exact_runner import run


def compare(request, *, python=None, lib=None):
    if not isinstance(request, dict):
        raise ValueError("expected a CAD comparison request")
    descriptor = {key: request.get(key, []) for key in ("faces", "edges")}
    for key in ("previous", "current"):
        cad = request.get(key)
        if not isinstance(cad, dict):
            raise ValueError("provide both CAD revisions")
        revision = {name: cad[name] for name in ("sha256", "kind", "exchange_base64", "exchange_placement") if name in cad}
        exchange = asset_store.exchange_asset(cad)
        if exchange is not None:
            revision["exchange_base64"] = exchange
        descriptor[key] = revision
    worker = Path(__file__).with_name("cad_rebind_worker.py").read_text(encoding="utf-8")
    return run(descriptor, worker, python, lib)
