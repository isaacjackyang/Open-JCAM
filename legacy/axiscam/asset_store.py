"""Content-addressed exchange bytes shared by the local CLI and MCP engines."""

import base64
from hashlib import sha256
import json
from pathlib import Path
import re

from .project_store import data_directory, publish_bytes

MAX_BYTES = 32 * 1024 * 1024
CHUNK_BYTES = 256 * 1024


def asset_path(digest):
    if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise ValueError("asset sha256 must be 64 lowercase hexadecimal digits")
    return data_directory() / "assets" / f"{digest}.bin"


def bounded_read(file):
    data = file.read(MAX_BYTES + 1)
    if not 0 < len(data) <= MAX_BYTES:
        raise ValueError("asset must contain 1 byte to 32 MiB")
    return data


def read_asset(digest):
    try:
        with asset_path(digest).open("rb") as file:
            data = bounded_read(file)
    except FileNotFoundError as exc:
        raise ValueError("asset not found") from exc
    if sha256(data).hexdigest() != digest:
        raise ValueError("asset SHA-256 does not match its content")
    return data


def store_asset(data):
    if not 0 < len(data) <= MAX_BYTES:
        raise ValueError("asset must contain 1 byte to 32 MiB")
    digest = sha256(data).hexdigest()
    try:
        publish_bytes(asset_path(digest), data)
    except FileExistsError:
        read_asset(digest)
    return dict(sha256=digest, size_bytes=len(data))


def store_report(report):
    raw = json.dumps(report, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")
    assets = [store_asset(raw[offset:offset + MAX_BYTES]) for offset in range(0, len(raw), MAX_BYTES)]
    return dict(encoding="utf-8", media_type="application/json", size_bytes=len(raw), assets=assets)


def store_file(path):
    with Path(path).open("rb") as file:
        return store_asset(bounded_read(file))


def store_encoded(data_base64):
    if len(data_base64) > 4 * ((MAX_BYTES + 2) // 3):
        raise ValueError("asset must contain 1 byte to 32 MiB")
    return store_asset(base64.b64decode(data_base64, validate=True))


def get_asset(digest, offset=0, max_bytes=CHUNK_BYTES):
    if type(offset) is not int or type(max_bytes) is not int or offset < 0 or not 1 <= max_bytes <= CHUNK_BYTES:
        raise ValueError("asset range requires a nonnegative offset and 1–262144 bytes")
    try:
        with asset_path(digest).open("rb") as file:
            size = file.seek(0, 2)
            if not 0 < size <= MAX_BYTES or offset > size:
                raise ValueError("asset range exceeds its size")
            file.seek(offset)
            length = min(max_bytes, size - offset)
            chunk = file.read(length)
            if len(chunk) != length:
                raise ValueError("asset changed during read")
    except FileNotFoundError as exc:
        raise ValueError("asset not found") from exc
    end = offset + len(chunk)
    return dict(sha256=digest, size_bytes=size, offset=offset,
                next_offset=end if end < size else None,
                data_base64=base64.b64encode(chunk).decode("ascii"))


def nc_text(nc, nc_asset_sha256):
    if (nc is None) == (nc_asset_sha256 is None):
        raise ValueError("provide exactly one of nc or nc_asset_sha256")
    return nc if nc is not None else read_asset(nc_asset_sha256).decode("utf-8")


def exchange_asset(cad):
    digest = cad.get("exchange_asset_sha256")
    if digest is not None:
        if "exchange_base64" in cad or cad.get("sha256") != digest:
            raise ValueError("CAD asset reference disagrees with the stored topology")
        return base64.b64encode(read_asset(digest)).decode("ascii")
    return None
