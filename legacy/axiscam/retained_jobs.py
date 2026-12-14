"""Durable retained CAM jobs, independent of the MCP service's stdio session."""

from contextlib import contextmanager
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import NamedTemporaryFile, TemporaryFile
from time import time_ns
from typing import Literal, get_args

from .project_store import data_directory, publish_json, revision

Command = Literal["plan", "simulate", "estimate-time", "post", "replay-nc", "exact-stock"]
SAVED_JOB = re.compile(r"saved-job-[0-9]{1,20}-[0-9]{1,39}-[0-9]{1,20}")
REQUEST_KIND = "open-jcam-job-request"
RESULT_KIND = "open-jcam-job-result"
TERMINAL = ("completed", "failed", "cancelled")


def job_paths(job_id):
    if not SAVED_JOB.fullmatch(job_id):
        raise ValueError("invalid retained job ID")
    jobs = data_directory() / "jobs"
    return jobs / "pending" / job_id, jobs / f"{job_id}.json"


def retained_document(path, kind):
    try:
        record = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    if not isinstance(record, dict) or record.get("kind") != kind or record.get("version") != 1:
        raise ValueError("invalid retained job record")
    return record


def terminal_report(job_id, target):
    record = retained_document(target, RESULT_KIND)
    if record is None:
        return None
    report = record.get("report")
    if not isinstance(report, dict) or report.get("job_id") != job_id or report.get("state") not in TERMINAL:
        raise ValueError("invalid retained job result")
    return report


def publish_report(target, report):
    try:
        publish_json(target, {"kind": RESULT_KIND, "version": 1, "report": report})
    except FileExistsError:
        return terminal_report(report["job_id"], target)
    return report


def read_request(workspace, job_id):
    request = retained_document(workspace / "request.json", REQUEST_KIND)
    if request is None:
        raise ValueError("retained job result is not available")
    source = request.get("source_revision")
    if (request.get("job_id") != job_id or request.get("command") not in get_args(Command)
            or request.get("engine") not in ("python", "rust") or not isinstance(source, dict)
            or not isinstance(source.get("project_id"), str)
            or type(source.get("revision_number")) is not int):
        raise ValueError("invalid retained job request")
    return request


@contextmanager
def job_lock(workspace):
    with (workspace / "worker.lock").open("a+b") as lock:
        busy = False
        if os.name == "nt":
            import errno
            import msvcrt
            lock.seek(0)
            try:
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError as exc:
                if exc.errno != errno.EACCES:
                    raise
                busy = True
        else:
            import fcntl
            try:
                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                busy = True
        yield not busy


def attempt_state(workspace, engine=None, name=None):
    path = workspace / "attempt.json"
    if engine is None:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return None
        if (not isinstance(data, dict) or data.get("engine") not in ("python", "rust")
                or not isinstance(data.get("log"), str) or not re.fullmatch(r"attempt-[0-9]+-[0-9]+\.log", data["log"])):
            raise ValueError("invalid retained job attempt")
        return data
    temporary = None
    try:
        with NamedTemporaryFile(mode="w", encoding="utf-8", dir=workspace, delete=False) as output:
            temporary = Path(output.name)
            json.dump(dict(engine=engine, log=name), output)
        temporary.replace(path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def job_updates(path):
    progress, diagnostics = None, []
    with path.open("rb") as source:
        for raw in source:
            if not raw.endswith(b"\n"):
                break
            line = raw.decode("utf-8", errors="replace").strip()
            if line.startswith('{"progress"'):
                try:
                    progress = json.loads(line)["progress"]
                    continue
                except (ValueError, KeyError):
                    pass
            if line:
                diagnostics.append(line)
    return progress, diagnostics


def report_for(request, engine, state="running", progress=None):
    report = dict(job_id=request["job_id"], command=request["command"], state=state,
                  retain=True, engine=engine, source_revision=request["source_revision"])
    if progress is not None:
        report["progress"] = progress
    return report


class RetainedJobs:
    def __init__(self):
        self.launches = {}

    def submit(self, request_id, command, source):
        key = (source["project_id"] + "\0" + request_id).encode("utf-8")
        job_id = f"saved-job-0-{int.from_bytes(sha256(key).digest()[:16], 'big')}-0"
        work, _ = job_paths(job_id)
        request = dict(kind=REQUEST_KIND, version=1, job_id=job_id, request_id=request_id,
                       command=command, source_revision=source, engine="python")
        try:
            publish_json(work / "request.json", request)
        except FileExistsError:
            old = read_request(work, job_id)
            if any(old.get(k) != request[k] for k in ("request_id", "command", "source_revision")):
                raise ValueError("JOB_REQUEST_CONFLICT: request_id already has another retained input") from None
        return job_id

    def lookup(self, job_id, *, cancel=False):
        for launched in tuple(self.launches):
            if self.launches[launched].poll() is not None:
                del self.launches[launched]
        work, target = job_paths(job_id)
        terminal = terminal_report(job_id, target)
        if terminal is not None:
            return terminal
        request = read_request(work, job_id)
        with job_lock(work) as available:
            attempt = None if available else attempt_state(work)
        progress = None
        if attempt is not None:
            try:
                progress, _ = job_updates(work / attempt["log"])
            except FileNotFoundError:
                pass
        engine = attempt["engine"] if attempt else request["engine"]
        if cancel:
            return publish_report(target, report_for(request, engine, "cancelled", progress))
        if available and job_id not in self.launches and not target.exists():
            detached = (
                {"creationflags": subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP}
                if os.name == "nt" else {"start_new_session": True}
            )
            self.launches[job_id] = subprocess.Popen(
                [sys.executable, "-m", "axiscam.retained_jobs", job_id],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                **detached,
            )
            engine = "python"
        return terminal_report(job_id, target) or report_for(request, engine, progress=progress)


def run_worker(job_id):
    work, target = job_paths(job_id)
    request = read_request(work, job_id)
    with job_lock(work) as acquired:
        if not acquired or target.exists():
            return
        for abandoned in work.glob("attempt-*"):
            if re.fullmatch(r"attempt-[0-9]+-[0-9]+\.(?:log|input|output|json)", abandoned.name):
                try:
                    abandoned.unlink(missing_ok=True)
                except OSError:
                    # Another process may still be closing an old spool on Windows.
                    continue
        name = f"attempt-{os.getpid()}-{time_ns()}.log"
        report = report_for(request, "python", "failed")
        try:
            snapshot = revision(request["source_revision"])["project"]
            with TemporaryFile() as source, TemporaryFile() as output, (work / name).open("xb") as errors:
                source.write(json.dumps(snapshot, allow_nan=False).encode("utf-8"))
                source.seek(0)
                attempt_state(work, "python", name)
                with subprocess.Popen([sys.executable, "-m", "open_jcam", request["command"], "--progress"],
                                      stdin=source, stdout=output, stderr=errors) as child:
                    while True:
                        try:
                            status = child.wait(timeout=.1)
                            break
                        except subprocess.TimeoutExpired:
                            if target.exists():
                                child.kill()
                                child.wait()
                                return
                progress, diagnostics = job_updates(work / name)
                if progress is not None:
                    report["progress"] = progress
                if status == 0:
                    output.seek(0)
                    report["result"] = json.load(output)
                    report["state"] = "completed"
                else:
                    report["error"] = "\n".join(diagnostics) or f"CAM process exited with status {status}"
        except (OSError, ValueError) as error:
            report["error"] = str(error)
        finally:
            if not target.exists():
                publish_report(target, report)
            (work / name).unlink(missing_ok=True)


if __name__ == "__main__":
    run_worker(sys.argv[1])
