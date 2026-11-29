"""Guest photos on disk: STATE_DIR/photos/<id>.<ext>. Never in git and never in the event log."""

from pathlib import Path

from case_brain.config import SETTINGS
from case_brain.domain.photos import EXT, PHOTO_ID, describe


def folder() -> Path:
    return SETTINGS.state_dir / "photos"


def save(data: bytes, mime: str) -> dict:
    """Store the photo once (the id is its hash) and return its metadata."""
    meta = describe(data, mime)
    path = folder() / f"{meta['photo_id']}.{EXT[mime]}"
    path.parent.mkdir(parents=True, exist_ok=True)
    if not path.exists():
        path.write_bytes(data)
    return meta


def find(photo_id: str) -> tuple[Path, str] | None:
    """The stored file and its type, for a well-formed id only (no path from a request reaches the disk)."""
    if not PHOTO_ID.match(photo_id or ""):
        return None
    for mime, ext in EXT.items():
        p = folder() / f"{photo_id}.{ext}"
        if p.exists():
            return p, mime
    return None
