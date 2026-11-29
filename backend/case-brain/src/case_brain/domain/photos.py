"""Rules for a guest photo: which bytes are accepted and how a photo is identified.

A photo arrives base64-encoded. It is accepted only when the decoded bytes start with the signature of the declared
type (JPEG, PNG or WebP) and are at most MAX_BYTES; the declared type alone is never trusted. The id is the start of
the SHA-256 of the bytes, so the same photo sent twice is one photo. Events carry only id, type, size and hash.
"""

import base64
import binascii
import hashlib
import re

MAX_BYTES = 5 * 1024 * 1024
EXT = {"image/jpeg": "jpg", "image/png": "png", "image/webp": "webp"}
PHOTO_ID = re.compile(r"^[0-9a-f]{16}$")


def signature_ok(data: bytes, mime: str) -> bool:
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
    if not signature_ok(data, mime):
        raise ValueError(f"the bytes are not a {mime} image")
    return data


def describe(data: bytes, mime: str) -> dict:
    """Id, type, size and hash: everything about a photo that may go into an event."""
    digest = hashlib.sha256(data).hexdigest()
    return {"photo_id": digest[:16], "mime": mime, "bytes": len(data), "sha256": digest[:32]}


def graph_id(photo_id: str) -> str:
    """The photo's node id in the knowledge graph."""
    return f"photo:{photo_id}"
