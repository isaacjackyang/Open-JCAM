"""Local, immutable workpiece revisions shared across the UI and both CLIs."""

import json
import os
from pathlib import Path
import re
from tempfile import NamedTemporaryFile

from . import parts

MAX_REVISION = 2147483647
REVISION_NAME = re.compile(r"r([1-9][0-9]{0,9})\.part\.json")


class RevisionConflict(ValueError):
    """The requested base revision no longer matches the project."""


def data_directory():
    return Path(os.getenv("OPEN_JCAM_DATA_DIR") or Path.home() / ".open-jcam")


def _publish_file(target, write, *, mode, encoding=None):
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with NamedTemporaryFile(mode=mode, encoding=encoding, dir=target.parent, delete=False) as stream:
            temporary = Path(stream.name)
            write(stream)
            stream.flush()
            os.fsync(stream.fileno())
        os.link(temporary, target)
    finally:
        if temporary is not None:
            temporary.unlink()


def publish_json(target, value):
    """Publish an immutable JSON file without replacing an existing record."""
    _publish_file(target, lambda stream: json.dump(value, stream, ensure_ascii=False, allow_nan=False),
                  mode="w", encoding="utf-8")


def publish_bytes(target, data):
    """Publish an immutable binary file without replacing an existing record."""
    _publish_file(target, lambda stream: stream.write(data), mode="wb")


def revision(request):
    project_id = request.get("project_id")
    if not isinstance(project_id, str) or not re.fullmatch(r"[a-z0-9_-]{1,64}", project_id):
        raise ValueError("project_id must use 1–64 lowercase ASCII letters, digits, hyphens or underscores")
    folder = data_directory() / "projects" / ("project-" + project_id)
    if "project" not in request:
        if "expected_revision" in request:
            raise ValueError("expected_revision is only used when saving")
        wanted = request.get("revision_number")
        if wanted is None:
            if not folder.is_dir():
                raise ValueError("project revision not found")
            revisions = (int(match[1]) for path in folder.iterdir()
                         if (match := REVISION_NAME.fullmatch(path.name)))
            wanted = max((number for number in revisions if number <= MAX_REVISION), default=0)
        if type(wanted) is not int or not 1 <= wanted <= MAX_REVISION:
            raise ValueError("project revision not found")
        try:
            project = json.loads((folder / f"r{wanted}.part.json").read_text("utf-8"))
        except FileNotFoundError as exc:
            raise ValueError("project revision not found") from exc
        return dict(project_id=project_id, revision=wanted, project=project)

    expected = request.get("expected_revision")
    if type(expected) is not int or not 0 <= expected < MAX_REVISION or "revision_number" in request:
        raise ValueError("save requires a valid expected_revision (0 for a new project)")
    project = request["project"]
    parts.validate(parts.SCHEMA, project)
    if expected > 0 and not (folder / f"r{expected}.part.json").is_file():
        raise RevisionConflict("REVISION_CONFLICT: base revision does not exist")
    wanted = expected + 1
    target = folder / f"r{wanted}.part.json"
    try:
        publish_json(target, project)
    except FileExistsError as exc:
        raise RevisionConflict("REVISION_CONFLICT: project already has a newer revision") from exc
    return dict(project_id=project_id, revision=wanted, project=project)
