"""Serve the offline Open-JCAM workbench: hands over to the native `open-jcam serve` when the
engine is built, otherwise runs the legacy Python host."""

import argparse
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import secrets
import sqlite3
import sys
import webbrowser

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from axiscam.machine_library import library, RevisionConflict
from axiscam.project_store import revision
from axiscam.step_import import MAX_BYTES
from axiscam import asset_store, hypermill, native_engine
from urllib.parse import unquote
import subprocess
import tempfile
import threading

# Large STL uploads stream to a temporary file for the native mesh engine.
STL_LIMIT = 8 * 1024**3
# Engine commands the page may hand to the native binary for parts on a cached large mesh,
# which the in-page WebAssembly core cannot read.
NATIVE_COMMANDS = {
    "plan", "post", "simulate", "verify", "audit", "estimate-time", "replay-nc", "simulate-nc",
    "stock-history", "volume", "cutting-data", "orient", "surface", "solve",
}
NATIVE_LIMIT = 1024**3


def receive_stl(stream, size, name, unit):
    """Copy an upload to disk in pieces and import it with the small or the native engine."""
    with tempfile.TemporaryDirectory(prefix="open-jcam-stl-", ignore_cleanup_errors=True) as folder:
        path = Path(folder) / "upload.stl"
        left = size
        with path.open("wb") as out:
            while left:
                chunk = stream.read(min(left, 1 << 22))
                if not chunk:
                    raise ValueError("incomplete STL upload")
                out.write(chunk)
                left -= len(chunk)
        return native_engine.import_stl(path, name, unit)


def run_native(request, emit):
    """Run one engine command in the native binary, passing its progress lines through."""
    command, project = request.get("command"), request.get("project")
    if command not in NATIVE_COMMANDS:
        raise ValueError("unsupported native engine command")
    with tempfile.TemporaryDirectory(prefix="open-jcam-native-", ignore_cleanup_errors=True) as folder:
        source = Path(folder) / "project.json"
        source.write_text(json.dumps(project, allow_nan=False), encoding="utf-8")
        result = Path(folder) / "result.json"
        with result.open("wb") as out:
            proc = subprocess.Popen(
                [str(native_engine.binary()), command, str(source), "--progress"],
                stdout=out, stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace",
            )
            last = ""
            for line in proc.stderr:
                line = line.strip()
                if line.startswith('{"progress"'):
                    emit(line)
                elif line:
                    last = line
            proc.wait()
        if proc.returncode:
            raise ValueError(last or "native engine failed")
        return result.read_bytes()


def handler(html, python, lib, token):
    class Workbench(BaseHTTPRequestHandler):
        def send_data(self, status, kind, contents):
            self.send_response(status)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(contents)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            self.wfile.write(contents)

        def do_GET(self):
            if self.path == "/machine-library" and self.headers.get("Host") == f"127.0.0.1:{self.server.server_port}" and self.headers.get("X-AxisCAM-Key") == token:
                try:
                    self.send_data(200, "application/json", json.dumps(library()).encode())
                except (OSError, sqlite3.Error) as error:
                    self.send_data(500, "application/json", json.dumps({"error": str(error)}).encode())
                return
            if (
                self.path != "/"
                or self.headers.get("Host") != f"127.0.0.1:{self.server.server_port}"
            ):
                self.send_error(404)
                return
            meta = f'<meta name="axiscam-step" content="{token}">'.encode()
            self.send_data(
                200,
                "text/html; charset=utf-8",
                html.replace(b"</head>", meta + b"</head>", 1),
            )

        def do_POST(self):
            host = f"127.0.0.1:{self.server.server_port}"
            if (
                self.path not in ("/step", "/iges", "/stl", "/native", "/hypermill", "/exact-stock", "/machine-library", "/project-revision", "/prepare-native-face", "/compare-cad")
                or self.headers.get("Host") != host
                or self.headers.get("Origin") != "http://" + host
                or self.headers.get("X-AxisCAM-Key") != token
            ):
                self.send_error(403)
                return
            if self.path == "/native":
                self.native()
                return
            try:
                size = int(self.headers.get("Content-Length", "0"))
                if self.path == "/stl":
                    if not 0 < size <= STL_LIMIT:
                        raise ValueError("STL file exceeds 8 GB or is empty")
                    topology = receive_stl(
                        self.rfile,
                        size,
                        unquote(self.headers.get("X-AxisCAM-Name", "model.stl")),
                        self.headers.get("X-AxisCAM-Unit", "mm"),
                    )
                    self.send_data(200, "application/json", json.dumps(topology, allow_nan=False, separators=(",", ":")).encode())
                    return
                limit = 2 * MAX_BYTES if self.path in ("/exact-stock", "/project-revision", "/prepare-native-face") else MAX_BYTES
                if self.path == "/compare-cad":
                    limit = 8 * ((MAX_BYTES + 2) // 3) + 1024 * 1024
                if not 0 < size <= limit:
                    raise ValueError("STEP file exceeds size limit or is empty")
                data = self.rfile.read(size)
                if len(data) != size:
                    raise ValueError("incomplete STEP upload")
                if self.path in ("/machine-library", "/project-revision"):
                    update = json.loads(data)
                    if not isinstance(update, dict):
                        raise ValueError("Invalid local workbench request")
                    topology = library(update) if self.path == "/machine-library" else revision(update)
                elif self.path == "/hypermill":
                    topology = hypermill.import_bytes(
                        data, unquote(self.headers.get("X-AxisCAM-Name", "drawing.dwg"))
                    )
                elif self.path == "/exact-stock":
                    from axiscam.exact_stock import simulate

                    topology = simulate(json.loads(data), python=python, lib=lib)
                elif self.path == "/compare-cad":
                    topology = native_engine.compare_cad(json.loads(data), python=python, lib=lib)
                elif self.path == "/prepare-native-face":
                    request = json.loads(data)
                    if not isinstance(request, dict):
                        raise ValueError("Expected native face options")
                    inline = request.pop("exchange_base64", None)
                    topology = native_engine.prepare_native_face(request, inline=inline, python=python, lib=lib)
                else:
                    digest = None
                    if self.headers.get("Content-Type") == "application/vnd.open-jcam.asset-sha256":
                        digest = data.decode("utf-8")
                        data = asset_store.read_asset(digest)
                    solid = int(self.headers.get("X-AxisCAM-Solid", "0"))
                    topology = native_engine.import_cad(
                        data,
                        "model.igs" if self.path == "/iges" else "model.step",
                        python=python,
                        lib=lib,
                        solid=solid,
                        include_original=digest is None,
                        deflection_mm=float(
                            self.headers.get("X-AxisCAM-Deflection", "0.05")
                        ),
                    )
                    if digest is not None and not solid:
                        topology["exchange_asset_sha256"] = digest
                self.send_data(
                    200,
                    "application/json",
                    json.dumps(
                        topology, allow_nan=False, separators=(",", ":")
                    ).encode(),
                )
            except RevisionConflict as e:
                self.send_data(409, "application/json", json.dumps({"error": str(e)}).encode())
            except (ValueError, OSError, sqlite3.Error) as e:
                self.send_data(
                    422, "application/json", json.dumps({"error": str(e)}).encode()
                )

        def native(self):
            """Stream progress lines, then the result or the error, as JSON lines."""
            try:
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= NATIVE_LIMIT:
                    raise ValueError("native engine request exceeds size limit or is empty")
                data = self.rfile.read(size)
                if len(data) != size:
                    raise ValueError("incomplete native engine request")
                request = json.loads(data)
                if not isinstance(request, dict):
                    raise ValueError("Invalid native engine request")
            except (ValueError, OSError) as e:
                self.send_data(422, "application/json", json.dumps({"error": str(e)}).encode())
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/x-ndjson")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            self.close_connection = True
            lock = threading.Lock()

            def emit(line):
                with lock:
                    self.wfile.write(line.encode() + b"\n")
                    self.wfile.flush()

            try:
                value = run_native(request, emit)
                with lock:
                    self.wfile.write(b'{"value":' + value.strip() + b"}\n")
            except (BrokenPipeError, ConnectionResetError):
                pass
            except (ValueError, OSError, subprocess.SubprocessError) as e:
                emit(json.dumps({"error": str(e)}))

    return Workbench


def native_host():
    """Hand over to the native host, `open-jcam serve`, once the engine is built. This Python
    host stays only as a fallback until it is removed (SDD gate G4)."""
    if "--check-freecad" in sys.argv or os.environ.get("OPEN_JCAM_PYTHON_HOST") == "1":
        return
    try:
        engine = str(native_engine.binary())
    except ValueError:
        return
    args = [engine, "serve", *sys.argv[1:]]
    if os.name == "posix":
        os.execv(engine, args)
    sys.exit(subprocess.call(args))


def main():
    native_host()
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--python", default=None)
    ap.add_argument("--freecad-lib", default=None)
    ap.add_argument("--check-freecad", action="store_true", help="check the native CAD runtime and exit")
    ap.add_argument("--port", type=int, default=0)
    ap.add_argument("--no-browser", action="store_true")
    args = ap.parse_args()
    if args.check_freecad:
        from axiscam.freecad_runtime import resolve_runtime
        try:
            python, lib = resolve_runtime(args.python, args.freecad_lib)
        except ValueError as error:
            ap.exit(1, f"{error}\n")
        print(f"FreeCAD and Part OK\nPython: {python}\nModules: {lib}")
        return
    page = ROOT / "Open-JCAM-Workbench.html"
    if not page.exists():
        page = ROOT / "dist/Open-JCAM-Setup.html"
    with ThreadingHTTPServer(
        ("127.0.0.1", args.port),
        handler(
            page.read_bytes(), args.python, args.freecad_lib, secrets.token_urlsafe(24)
        ),
    ) as server:
        url = f"http://127.0.0.1:{server.server_port}/"
        print(url, flush=True)
        if not args.no_browser:
            webbrowser.open(url)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
