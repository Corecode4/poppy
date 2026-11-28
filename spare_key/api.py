"""HTTP API + UI. Run: uvicorn spare_key.api:app --port 8000"""

import asyncio
import json
import logging
import time
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from typing import Literal

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field, field_validator
from sse_starlette.sse import EventSourceResponse

from . import tracing
from .brain import Brain
from .config import SETTINGS
from .data import pack
from .events import EventStore, current, project
from .graph import graph
from .graph_lite import lite_graph

log = logging.getLogger("spare_key")
STATIC = Path(__file__).with_name("static")
ID_PATTERN = r"^rsv-[0-9a-f]{12}$"


@asynccontextmanager
async def lifespan(app: FastAPI):
    tracing.setup()
    store = EventStore()
    store.bind_loop(asyncio.get_running_loop())
    app.state.store = store
    app.state.brain = Brain(store)
    yield
    await app.state.brain.agents.close()


app = FastAPI(title="Spare Key case brain", lifespan=lifespan)


@app.middleware("http")
async def wide_event(request: Request, call_next):
    """One structured log line per request: route template, status, duration. No bodies, no query strings."""
    t0 = time.perf_counter()
    response = await call_next(request)
    route = request.scope.get("route")
    log.info(
        json.dumps(
            {
                "event": "http.request",
                "route": getattr(route, "path", "unmatched"),
                "method": request.method,
                "status": response.status_code,
                "duration_ms": round((time.perf_counter() - t0) * 1000),
            }
        )
    )
    return response


class Ask(BaseModel):
    text: str = Field(min_length=2, max_length=2000)
    role: Literal["guest", "operator"] = "guest"
    reservation_id: str | None = Field(default=None, pattern=ID_PATTERN)
    at: datetime | None = Field(default=None, description="message time for replays; must carry a timezone")

    @field_validator("at")
    @classmethod
    def _aware(cls, v: datetime | None) -> datetime | None:
        if v is not None and v.tzinfo is None:
            raise ValueError("at needs a timezone offset")
        return v


@app.post("/api/ask")
async def ask(body: Ask, request: Request) -> dict:
    if body.role == "guest" and not body.reservation_id:
        raise HTTPException(422, "a guest message needs a reservation_id")
    result = await request.app.state.brain.handle(body.text, body.reservation_id, body.role, body.at)
    return result.__dict__


@app.post("/api/morning-check")
async def morning_check(request: Request) -> dict:
    """Open cases from the data alone, before any guest writes (runs once until reset)."""
    return await request.app.state.brain.morning_check()


@app.get("/api/stream")
async def stream(request: Request, after: int = 0):
    store: EventStore = request.app.state.store

    async def gen():
        for ev in store.list(after=after):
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
                yield {"event": "brain", "id": str(ev.seq), "data": json.dumps(ev.to_dict(), default=str)}
        finally:
            store.unsubscribe(q)

    return EventSourceResponse(gen())


@app.get("/api/events")
def events(
    request: Request,
    run_id: str | None = Query(None, max_length=40),
    case_id: str | None = Query(None, max_length=40),
) -> list[dict]:
    return [e.to_dict() for e in request.app.state.store.list(run_id=run_id, case_id=case_id)]


@app.get("/api/cases")
def cases(request: Request) -> list[dict]:
    store: EventStore = request.app.state.store
    evs = store.list()
    ids = sorted({e.case_id for e in evs if e.case_id})
    return [current(cid, [e for e in evs if e.case_id == cid]).to_dict() for cid in ids]


@app.get("/api/cases/{case_id}/evolution")
def evolution(case_id: str, request: Request) -> list[dict]:
    return project(case_id, request.app.state.store.list(case_id=case_id[:40]))


@app.get("/api/graph")
def graph_view(
    request: Request,
    run_id: str | None = Query(None, max_length=40),
    case_id: str | None = Query(None, max_length=40),
    scope: Literal["run", "all"] = "run",
) -> dict:
    g = graph()
    if not g.enabled:  # same answers from the in-memory graph when Neo4j is not running
        lite, evs_all = lite_graph(), request.app.state.store.list()
        if scope == "all":
            return lite.overview(evs_all)
        if case_id:
            return lite.case_subgraph(case_id, evs_all)
        evs = [e for e in evs_all if e.run_id == run_id] if run_id else []
        ids = sorted({r for e in evs for r in e.refs} | {e.case_id for e in evs if e.case_id})
        return lite.subgraph(ids, evs)
    if scope == "all":
        return g.subgraph([r["id"] for r in g.run("MATCH (n:Entity) RETURN n.id AS id")])
    if case_id:
        return g.case_subgraph(case_id)
    evs = request.app.state.store.list(run_id=run_id) if run_id else []
    ids = sorted({r for e in evs for r in e.refs} | {e.case_id for e in evs if e.case_id})
    sub = g.subgraph(ids)
    sub["events"] = [e.id for e in evs]
    return sub


@app.get("/api/reservations")
def reservations() -> dict:
    p = pack()
    sit_by_rsv: dict[str, list[dict]] = {}
    for s in p.situations:
        prompt = next(
            (
                e.get("text")
                for e in s.get("whatCanStillHappen", [])
                if e.get("kind") == "guest_message" and e.get("text")
            ),
            None,
        )
        for r in s["refs"].get("reservationResourceIds", []):
            sit_by_rsv.setdefault(r, []).append({"id": s["id"], "title": s["title"], "prompt": prompt})
    rows = []
    for rid, r in p.reservations.items():
        if r.get("lifecycleState") in ("during_stay", "pre_checkin", "confirmed") or rid in sit_by_rsv:
            v = p.reservation_view(rid)
            rows.append({**v, "situations": sit_by_rsv.get(rid, [])})
    rows.sort(key=lambda x: (not x["situations"], x["arrival"]))
    return {"reservations": rows[:60]}


@app.get("/api/status")
def status() -> dict:
    from .classifier import _failed, _model

    jev_on = SETTINGS.classifier_backend == "jev" and bool(SETTINGS.openrouter_api_key)

    return {
        "llm": SETTINGS.use_llm,
        "model": SETTINGS.gemini_model if SETTINGS.use_llm else None,
        "graph": graph().enabled,
        "tavily": bool(SETTINGS.tavily_api_key),
        "classifier": (f"jev ({SETTINGS.jev_model}), local fallback " if jev_on else "")
        + ("embedding" if _model else ("keywords" if _failed or not SETTINGS.classifier_enabled else "not loaded yet")),
        "phoenix": bool(SETTINGS.phoenix_endpoint),
        "snapshot": SETTINGS.snapshot_at,
    }


@app.post("/api/reset")
def reset(request: Request) -> dict:
    request.app.state.store.reset()
    graph().reset_cases()
    return {"ok": True}


@app.get("/")
def index() -> FileResponse:
    return FileResponse(STATIC / "index.html")
