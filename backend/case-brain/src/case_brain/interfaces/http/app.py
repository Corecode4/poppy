"""The HTTP application: wiring, lifespan, middleware and routers.

Run: `uvicorn case_brain.interfaces.http.app:app --port 8000`. Routes live in `routers/`, request bodies in
`schemas.py`; this module only assembles them.
"""

import asyncio
import json
import logging
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from neo4j.exceptions import Neo4jError

from case_brain.agents import classifier
from case_brain.application import janitor
from case_brain.application.pipeline import Brain
from case_brain.config import SETTINGS
from case_brain.infrastructure.event_store import EventStore
from case_brain.infrastructure.graph.neo4j_graph import graph
from case_brain.infrastructure.guardrail_store import guardrails
from case_brain.infrastructure.observability import tracing
from case_brain.interfaces.http.routers import (
    cases,
    evals,
    events,
    messages,
    metrics,
    pages,
    photos,
    scenarios,
    system,
    versions,
    voice,
)
from case_brain.interfaces.http.routers import graph as graph_routes

log = logging.getLogger("case_brain")


@asynccontextmanager
async def lifespan(app: FastAPI):
    tracing.setup()
    store = EventStore()
    store.bind_loop(asyncio.get_running_loop())
    app.state.store = store
    graph().gv = store.active_version()["id"]
    app.state.brain = Brain(store)
    asyncio.get_running_loop().run_in_executor(None, classifier.warm_up)  # Jev connection ready before message one
    voice.setup(app)
    app.state.eval_task = None
    app.state.eval_last = None
    cycle = asyncio.create_task(_janitor_cycle(app))
    callbacks = asyncio.create_task(app.state.callbacks.run())  # places booked call-backs when they are due
    yield
    cycle.cancel()
    callbacks.cancel()
    await app.state.brain.agents.close()


async def _janitor_cycle(app: FastAPI) -> None:
    """Graph janitor every `janitor.interval_minutes` (re-read each cycle, so the interval can change at runtime)."""
    while True:
        minutes = guardrails().janitor.interval_minutes
        await asyncio.sleep(max(60, minutes * 60) if minutes else 300)
        if not minutes or not graph().enabled:
            continue
        try:
            await janitor.run(app.state.store, app.state.brain.agents, dry_run=False, trigger="cycle")
        except (Neo4jError, OSError, RuntimeError, ValueError) as exc:  # a failed cycle must not stop the loop
            log.warning(json.dumps({"event": "janitor.cycle_failed", "error": type(exc).__name__}))


def create_app() -> FastAPI:
    app = FastAPI(title="Poppy case brain", lifespan=lifespan)
    if SETTINGS.cors_origins:  # only the listed web app origins; the API uses no credentials
        app.add_middleware(
            CORSMiddleware,
            allow_origins=list(SETTINGS.cors_origins),
            allow_methods=["GET", "POST", "PUT", "DELETE"],
            allow_headers=["Content-Type", "Authorization"],
            # the guest page reads the speech step timings from these response headers
            expose_headers=["x-tts-ms", "x-tts-first-audio-ms", "x-audio-ms"],
        )
    app.mount("/static", StaticFiles(directory=pages.STATIC), name="static")
    app.middleware("http")(wide_event)
    for module in (
        messages,
        photos,
        metrics,
        cases,
        events,
        graph_routes,
        scenarios,
        evals,
        versions,
        system,
        voice,
        pages,
    ):
        app.include_router(module.router)
    return app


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


app = create_app()
