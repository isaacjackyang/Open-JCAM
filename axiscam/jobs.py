"""Run MCP calculations against an immutable input in a separate local process."""

import atexit
from dataclasses import dataclass, field
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory, TemporaryFile
from threading import Lock
from typing import BinaryIO, Literal

from .project_store import revision


Command = Literal["plan", "simulate", "estimate-time", "post", "replay-nc"]


@dataclass
class Job:
    request_id: str
    command: Command
    payload: bytes
    process: subprocess.Popen
    output: BinaryIO
    errors: Path
    source_revision: dict | None
    state: str = "running"
    result: dict | None = None
    error: str | None = None
    progress: dict | None = None
    log_offset: int = 0
    diagnostics: list[str] = field(default_factory=list)

    def read_updates(self, final):
        # Reopen a separate reader so polling never mutates the child's write offset.
        with self.errors.open("rb") as log:
            log.seek(self.log_offset)
            while raw := log.readline():
                if not final and not raw.endswith(b"\n"):
                    break
                line = raw.decode("utf-8", errors="replace").strip()
                self.log_offset = log.tell()
                if line.startswith('{"progress"'):
                    try:
                        self.progress = json.loads(line)["progress"]
                        continue
                    except (ValueError, KeyError):
                        pass
                if line:
                    self.diagnostics.append(line)

    def finish(self, status):
        try:
            if status == 0:
                self.output.seek(0)
                self.result = json.load(self.output)
                self.state = "completed"
            else:
                self.error = "\n".join(self.diagnostics)
                self.state = "failed"
        except (OSError, ValueError):
            self.state = "failed"
            self.error = "CAM process returned an unreadable result"
        finally:
            self.output.close()
            self.errors.unlink(missing_ok=True)

    def status(self):
        if self.state == "running":
            status = self.process.poll()
            self.read_updates(status is not None)
            if status is not None:
                self.finish(status)
        report = dict(job_id=self.request_id, command=self.command, state=self.state)
        if self.source_revision is not None:
            report["source_revision"] = self.source_revision
        if self.progress is not None:
            report["progress"] = self.progress
        if self.state == "completed":
            report["result"] = self.result
        elif self.state == "failed":
            report["error"] = self.error or "CAM process failed"
        return report

    def cancel(self):
        if self.status()["state"] == "running":
            self.process.kill()
            self.process.wait()
            self.read_updates(True)
            self.output.close()
            self.errors.unlink(missing_ok=True)
            self.state = "cancelled"
        return self.status()


class Jobs:
    def __init__(self):
        self.items = {}
        self.lock = Lock()
        self.directory = None
        atexit.register(self.close)

    def close(self):
        with self.lock:
            for job in self.items.values():
                job.cancel()
            if self.directory is not None:
                self.directory.cleanup()

    def start(self, request_id, command, project=None, source=None):
        if not request_id.strip() or len(request_id) > 80:
            raise ValueError("request_id must contain 1 to 80 characters")
        if (project is None) == (source is None):
            raise ValueError("provide exactly one of project or revision")
        if source is not None:
            saved = revision({
                "project_id": source["project_id"],
                "revision_number": source["revision_number"],
            })
            project = saved["project"]
            source = dict(project_id=saved["project_id"], revision_number=saved["revision"])
        payload = json.dumps(project, sort_keys=True, allow_nan=False).encode("utf-8")
        with self.lock:
            previous = self.items.get(request_id)
            if previous is not None:
                if (previous.command, previous.payload, previous.source_revision) != (command, payload, source):
                    raise ValueError("JOB_REQUEST_CONFLICT: request_id already has another input")
                return previous.status()
            if sum(job.status()["state"] == "running" for job in self.items.values()) >= 2:
                raise ValueError("two CAM jobs are already running")
            if self.directory is None:
                self.directory = TemporaryDirectory(prefix="open-jcam-jobs-")
            errors = Path(self.directory.name) / f"{len(self.items)}.log"
            with TemporaryFile() as snapshot:
                snapshot.write(payload)
                snapshot.seek(0)
                output = TemporaryFile()
                try:
                    with errors.open("wb") as stderr:
                        process = subprocess.Popen(
                            [sys.executable, "-m", "open_jcam", command, "--progress"],
                            stdin=snapshot, stdout=output, stderr=stderr,
                        )
                except BaseException:
                    output.close()
                    errors.unlink(missing_ok=True)
                    raise
            job = self.items[request_id] = Job(request_id, command, payload, process, output, errors, source)
            return job.status()

    def lookup(self, job_id, *, cancel=False):
        with self.lock:
            job = self.items.get(job_id)
            if job is None:
                raise ValueError("unknown job_id in this MCP session")
            return job.cancel() if cancel else job.status()
