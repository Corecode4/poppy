"""The event log: filtered reads, the live SSE stream, and recent runs."""

import asyncio
import json

from fastapi import APIRouter, Query, Request
from sse_starlette.sse import EventSourceResponse

from case_brain.infrastructure.event_store import EventStore

router = APIRouter()


@router.get("/api/stream")
async def stream(request: Request, after: int = 0, run_id: str | None = Query(None, pattern=r"^[\w-]{1,40}$")):
    """Every new event as SSE; with `run_id`, only that run's events (the guest page follows its own run live)."""
    store: EventStore = request.app.state.store

    async def gen():
        for ev in store.list(after=after, run_id=run_id):
            yield {"event": "brain", "id": str(ev.seq), "data": json.dumps(ev.to_dict(), default=str)}
        q = store.subscribe()
        try:
            while True:
                if await request.is_disconnected():
                    break
                try:
                    ev = await asyncio.wait_for(q.get(), timeout=15)
                except TimeoutError:
                    yield {"event": "ping", "data": "{}"}
                    continue
                if run_id and ev.run_id != run_id:
                    continue
                yield {"event": "brain", "id": str(ev.seq), "data": json.dumps(ev.to_dict(), default=str)}
        finally:
            store.unsubscribe(q)

    return EventSourceResponse(gen())


@router.get("/api/events")
def events(
    request: Request,
    run_id: str | None = Query(None, max_length=40),
    case_id: str | None = Query(None, max_length=40),
) -> list[dict]:
    return [e.to_dict() for e in request.app.state.store.list(run_id=run_id, case_id=case_id)]


@router.get("/api/runs")
def runs(request: Request, limit: int = Query(30, ge=1, le=200)) -> list[dict]:
    """Recent runs with their first message, case, meter and duration (newest first)."""
    out: dict[str, dict] = {}
    for e in request.app.state.store.list():
        r = out.setdefault(e.run_id, {"run_id": e.run_id, "at": e.at, "events": 0, "case_id": None})
        r["events"] += 1
        r["case_id"] = r["case_id"] or e.case_id
        if e.type == "message.received":
            r["actor"], r["text"] = e.actor, str(e.payload.get("text", ""))[:140]
        elif e.type == "budget.status":
            r["meter"] = {k: e.payload.get(k) for k in ("tokens", "cost_usd", "seconds", "tripped")}
        elif e.type == "run.completed":
            r["mode"] = e.payload.get("mode")
    return list(out.values())[::-1][:limit]
