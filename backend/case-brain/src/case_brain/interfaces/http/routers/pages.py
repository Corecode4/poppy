"""HTML pages served by the brain."""

from fastapi import APIRouter
from fastapi.responses import FileResponse

from case_brain.config import SETTINGS

STATIC = SETTINGS.dashboard_dir
router = APIRouter()


@router.get("/")
def index() -> FileResponse:
    return FileResponse(STATIC / "index.html")


@router.get("/trace")
def trace_page() -> FileResponse:
    return FileResponse(STATIC / "trace.html")


@router.get("/tickets")
def tickets_page() -> FileResponse:
    return FileResponse(STATIC / "tickets.html")


@router.get("/guest")
def guest_page() -> FileResponse:
    """Guest mode: type or talk to the brain; speech-to-text before it, text-to-speech after it, every step timed."""
    return FileResponse(STATIC / "guest.html")


@router.get("/voice")
def voice_page() -> FileResponse:
    """Softphone: a live call to the guest line over the open media protocol."""
    return FileResponse(STATIC / "voice.html")
