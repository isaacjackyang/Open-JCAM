"""Run MCP calculations against an immutable input in a separate local process."""

import atexit
from dataclasses import dataclass
import json
import subprocess
import sys
from tempfile import TemporaryFile
from threading import Lock
from typing import BinaryIO, Literal


Command = Literal["plan", "simulate", "estimate-time", "post", "replay-nc"]


@dataclass
class Job:
    request_id: str
    command: Command
    payload: bytes
    process: subprocess.Popen
    output: BinaryIO
    errors: BinaryIO
    state: str = "running"
    result: dict | None = None
    error: str | None = None

    def finish(self, status):
        try:
            if status == 0:
                self.output.seek(0)
                self.result = json.load(self.output)
                self.state = "completed"
            else:
                self.errors.seek(0)
                self.error = self.errors.read().decode(errors="replace").strip()
                self.state = "failed"
        except (OSError, ValueError):
            self.state = "failed"
            self.error = "CAM process returned an unreadable result"
        finally:
            self.output.close()
            self.errors.close()

    def status(self):
        if self.state == "running" and (status := self.process.poll()) is not None:
            self.finish(status)
        report = dict(job_id=self.request_id, command=self.command, state=self.state)
        if self.state == "completed":
            report["result"] = self.result
        elif self.state == "failed":
            report["error"] = self.error or "CAM process failed"
        return report

    def cancel(self):
        if self.status()["state"] == "running":
            self.process.kill()
            self.process.wait()
            self.output.close()
            self.errors.close()
            self.state = "cancelled"
        return self.status()


class Jobs:
    def __init__(self):
        self.items = {}
        self.lock = Lock()
        atexit.register(self.close)

    def close(self):
        with self.lock:
            for job in self.items.values():
                job.cancel()

    def start(self, request_id, command, project):
        if not request_id.strip() or len(request_id) > 80:
            raise ValueError("request_id must contain 1 to 80 characters")
        payload = json.dumps(project, sort_keys=True, allow_nan=False).encode("utf-8")
        with self.lock:
            previous = self.items.get(request_id)
            if previous is not None:
                if (previous.command, previous.payload) != (command, payload):
                    raise ValueError("JOB_REQUEST_CONFLICT: request_id already has another input")
                return previous.status()
            if sum(job.status()["state"] == "running" for job in self.items.values()) >= 2:
                raise ValueError("two CAM jobs are already running")
            with TemporaryFile() as snapshot:
                snapshot.write(payload)
                snapshot.seek(0)
                output = TemporaryFile()
                errors = TemporaryFile()
                try:
                    process = subprocess.Popen(
                        [sys.executable, "-m", "open_jcam", command],
                        stdin=snapshot, stdout=output, stderr=errors,
                    )
                except BaseException:
                    output.close()
                    errors.close()
                    raise
            job = self.items[request_id] = Job(request_id, command, payload, process, output, errors)
            return job.status()

    def lookup(self, job_id, *, cancel=False):
        with self.lock:
            job = self.items.get(job_id)
            if job is None:
                raise ValueError("unknown job_id in this MCP session")
            return job.cancel() if cancel else job.status()
