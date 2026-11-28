"""Guest photos: validate, store and serve them.

A photo arrives base64-encoded in JSON. It is accepted only when the decoded bytes start with the signature of the
declared type (JPEG, PNG or WebP) and are at most MAX_BYTES; the declared type alone is never trusted. Photos are
stored under STATE_DIR/photos/<id>.<ext> (never in git, never in the event log); the id is the start of the SHA-256
of the bytes, so the same photo sent twice is stored once. Events carry only the id, type, size and hash.
"""

import base64
import binascii
import hashlib
import re
from pathlib import Path

from .config import SETTINGS

MAX_BYTES = 5 * 1024 * 1024
EXT = {"image/jpeg": "jpg", "image/png": "png", "image/webp": "webp"}
PHOTO_ID = re.compile(r"^[0-9a-f]{16}$")


def _signature_ok(data: bytes, mime: str) -> bool:
    if mime == "image/jpeg":
        return data[:3] == b"\xff\xd8\xff"
    if mime == "image/png":
        return data[:8] == b"\x89PNG\r\n\x1a\n"
    if mime == "image/webp":
        return data[:4] == b"RIFF" and data[8:12] == b"WEBP"
    return False


def decode(mime: str, data_b64: str) -> bytes:
    """The photo's bytes, or ValueError with a reason the API can return."""
    if mime not in EXT:
        raise ValueError(f"unsupported image type {mime}; use JPEG, PNG or WebP")
    payload = data_b64.split(",", 1)[1] if data_b64.startswith("data:") else data_b64
    try:
        data = base64.b64decode(payload, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("the image is not valid base64") from exc
    if len(data) > MAX_BYTES:
        raise ValueError(f"the image is larger than {MAX_BYTES // (1024 * 1024)} MB")
    if not _signature_ok(data, mime):
        raise ValueError(f"the bytes are not a {mime} image")
    return data


def folder() -> Path:
    return SETTINGS.state_dir / "photos"


def save(data: bytes, mime: str) -> dict:
    digest = hashlib.sha256(data).hexdigest()
    pid = digest[:16]
    path = folder() / f"{pid}.{EXT[mime]}"
    path.parent.mkdir(parents=True, exist_ok=True)
    if not path.exists():
        path.write_bytes(data)
    return {"photo_id": pid, "mime": mime, "bytes": len(data), "sha256": digest[:32]}


def find(photo_id: str) -> tuple[Path, str] | None:
    """The stored file and its type, for a well-formed id only (no paths from the request reach the disk)."""
    if not PHOTO_ID.match(photo_id or ""):
        return None
    for mime, ext in EXT.items():
        p = folder() / f"{photo_id}.{ext}"
        if p.exists():
            return p, mime
    return None
