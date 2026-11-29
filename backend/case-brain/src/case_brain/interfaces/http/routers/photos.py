"""Guest photos: stand-alone image extraction, the stored file, and a flat's photo evidence."""

from fastapi import APIRouter, HTTPException, Path, Request
from fastapi.responses import FileResponse

from case_brain.agents import vision
from case_brain.application import photo_evidence
from case_brain.domain import photos
from case_brain.infrastructure import photo_store
from case_brain.infrastructure.data_pack import pack
from case_brain.infrastructure.graph.neo4j_graph import graph
from case_brain.interfaces.http.schemas import UNIT_ID, PhotoExtract, PhotoIn

router = APIRouter()


def photo_bytes(photo: PhotoIn) -> bytes:
    """The validated bytes of an uploaded photo, or 422 with the reason."""
    try:
        return photos.decode(photo.mime, photo.data_b64)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.post("/api/photos/extract")
async def photo_extract(body: PhotoExtract) -> dict:
    """Image extraction on its own: what the photo shows, whether it matches the text, and (with a reservation)
    which knowledge entries and earlier jobs in that flat it relates to. Stores the photo, writes no events."""
    data = photo_bytes(body.photo)
    meta = photo_store.save(data, body.photo.mime)
    if not vision.available():
        raise HTTPException(503, "no vision model: set GEMINI_API_KEY and USE_LLM=1")
    unit_id, scope, context = None, [], ""
    if body.reservation_id:
        res = pack().reservation_view(body.reservation_id)
        if not res:
            raise HTTPException(404, "reservation not found")
        unit_id = res["unitId"]
        scope = [n["resourceId"] for n in pack().chain(unit_id)]
        context = f"Flat: {res['unitName']}"
    finding, usage = await vision.extract(data, body.photo.mime, body.text, context=context)
    if finding is None:
        raise HTTPException(502, f"the vision model gave no usable answer ({usage.get('error', 'unknown')})")
    rel = photo_evidence.related(finding, pack(), unit_id, scope)
    return {
        "photo": meta,
        "finding": finding.model_dump(),
        "related": rel,
        "note": photo_evidence.note(finding, rel),
        "usage": usage,
    }


@router.get("/api/photos/{photo_id}")
def photo_file(photo_id: str) -> FileResponse:
    hit = photo_store.find(photo_id)
    if not hit:
        raise HTTPException(404, "photo not found")
    path, mime = hit
    return FileResponse(
        path, media_type=mime, headers={"X-Content-Type-Options": "nosniff", "Cache-Control": "private"}
    )


@router.get("/api/units/{unit_id}/photos")
def unit_photos(request: Request, unit_id: str = Path(pattern=UNIT_ID)) -> dict:
    """A flat's photo evidence, newest first: from the knowledge graph, or from the event log when Neo4j is off."""
    g = graph()
    if g.enabled:
        return {"unit_id": unit_id, "source": "graph", "photos": g.photos(unit_id)}
    events = request.app.state.store.list()
    return {"unit_id": unit_id, "source": "events", "photos": photo_evidence.photos_from_events(events, unit_id)}
