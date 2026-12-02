"""Local, immutable workpiece revisions shared across the UI and both CLIs."""

import json
import os
from pathlib import Path
import re
from tempfile import NamedTemporaryFile

from . import parts
from .machine_library import RevisionConflict

MAX_REVISION = 2147483647
REVISION_NAME = re.compile(r"r([1-9][0-9]{0,9})\.part\.json")


def revision(request):
    project_id = request.get("project_id")
    if not isinstance(project_id, str) or not re.fullmatch(r"[a-z0-9_-]{1,64}", project_id):
        raise ValueError("project_id must use 1–64 lowercase ASCII letters, digits, hyphens or underscores")
    root = Path(os.getenv("OPEN_JCAM_DATA_DIR") or Path.home() / ".open-jcam")
    folder = root / "projects" / ("project-" + project_id)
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
    folder.mkdir(parents=True, exist_ok=True)
    wanted = expected + 1
    target = folder / f"r{wanted}.part.json"
    temporary = None
    try:
        with NamedTemporaryFile(mode="w", encoding="utf-8", dir=folder, delete=False) as stream:
            temporary = stream.name
            json.dump(project, stream, ensure_ascii=False, allow_nan=False)
            stream.flush()
            os.fsync(stream.fileno())
        try:
            os.link(temporary, target)
        except FileExistsError as exc:
            raise RevisionConflict("REVISION_CONFLICT: project already has a newer revision") from exc
    finally:
        if temporary is not None:
            Path(temporary).unlink()
    return dict(project_id=project_id, revision=wanted, project=project)
