"""Graph versions: list them with their stats, start a new one."""

from fastapi import APIRouter, HTTPException, Request

from case_brain.application import evals
from case_brain.application.versions import new_version, version_stats
from case_brain.infrastructure.event_store import EventStore
from case_brain.infrastructure.graph.neo4j_graph import graph
from case_brain.interfaces.http.schemas import (
    NewVersion,
)

router = APIRouter()


@router.get("/api/versions")
def versions(request: Request) -> dict:
    store: EventStore = request.app.state.store
    by: dict[str, list[dict]] = {}
    for h in evals.history():
        by.setdefault(h.get("graph_version") or "v1", []).append(h)
    out = [version_stats(store, v, by) for v in store.versions()]
    if graph().enabled:
        learned = graph().stats().get("by_version", {})
        for v in out:
            v["graph_nodes"] = learned.get(v["id"], {})
    return {"active": graph().gv, "versions": out}


@router.post("/api/versions")
def version_new(body: NewVersion, request: Request) -> dict:
    task = request.app.state.eval_task
    if task and not task.done():
        raise HTTPException(409, "an eval is running; start a new version after it ends")
    return new_version(request.app.state.store, body.label, body.note)
