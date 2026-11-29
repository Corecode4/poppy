"""Guest messages, operator questions and vendor drop-outs."""

from fastapi import APIRouter, HTTPException, Request

from case_brain.application.pipeline import DISRUPTION_WORDS
from case_brain.application.pipeline.photo import Photo
from case_brain.interfaces.http.routers.photos import photo_bytes
from case_brain.interfaces.http.schemas import (
    Ask,
    Disruption,
)

router = APIRouter()


@router.post("/api/ask")
async def ask(body: Ask, request: Request) -> dict:
    if body.role == "guest" and not body.reservation_id:
        raise HTTPException(422, "a guest message needs a reservation_id")
    if body.photo and body.role != "guest":
        raise HTTPException(422, "only a guest message can carry a photo")
    photo = Photo(photo_bytes(body.photo), body.photo.mime) if body.photo else None
    result = await request.app.state.brain.handle(
        body.text, body.reservation_id, body.role, body.budget_eur, photo=photo
    )
    return result.__dict__


@router.post("/api/jobs/{job_id}/disruption")
async def job_disruption(job_id: str, body: Disruption, request: Request) -> dict:
    """The booked vendor dropped out: find an alternative within budget, tell the supervisor, update the guest."""
    if not job_id.startswith("job-sk-") or len(job_id) > 20:
        raise HTTPException(422, "bad job id")
    try:
        result = await request.app.state.brain.handle_disruption(job_id, body.kind, body.note, body.by)
    except KeyError as exc:
        raise HTTPException(404, "job not found") from exc
    return result.__dict__ | {"kinds": list(DISRUPTION_WORDS)}
