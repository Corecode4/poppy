"""HTTP API + UI. Run: uvicorn spare_key.api:app --port 8000"""

import asyncio
import json
import logging
import re
import time
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from typing import Literal

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi import Path as Path_
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from neo4j.exceptions import Neo4jError
from pydantic import BaseModel, Field, field_validator, model_validator
from sse_starlette.sse import EventSourceResponse

from . import evals, janitor, memory, photos, scenarios, stresslab, tracing, vision
from .brain import DISRUPTION_WORDS, Brain
from .config import SETTINGS
from .data import pack
from .events import EventStore, current, project
from .graph import graph
from .graph_lite import lite_graph
from .guardrails import guardrails, reset_guardrails, save_guardrails
from .tickets import board

log = logging.getLogger("spare_key")
STATIC = Path(__file__).with_name("static")
ID_PATTERN = r"^rsv-[0-9a-f]{12}$"
NODE_ID = r"^[\w:.\-]{1,80}$"
WHO = r"^[\w .@-]{1,40}$"


@asynccontextmanager
async def lifespan(app: FastAPI):
    tracing.setup()
    store = EventStore()
    store.bind_loop(asyncio.get_running_loop())
    app.state.store = store
    graph().gv = store.active_version()["id"]
    app.state.brain = Brain(store)
    app.state.eval_task = None
    app.state.eval_last = None
    cycle = asyncio.create_task(_janitor_cycle(app))
    yield
    cycle.cancel()
    await app.state.brain.agents.close()


async def _janitor_cycle(app: FastAPI) -> None:
    """Graph janitor every janitor.interval_minutes (re-read each cycle, so the interval can change at runtime)."""
    while True:
        minutes = guardrails().janitor.interval_minutes
        await asyncio.sleep(max(60, minutes * 60) if minutes else 300)
        if not minutes or not graph().enabled:
            continue
        try:
            await janitor.run(app.state.store, app.state.brain.agents, dry_run=False, trigger="cycle")
        except (Neo4jError, OSError, RuntimeError, ValueError) as exc:  # a failed cycle must not stop the loop
            log.warning(json.dumps({"event": "janitor.cycle_failed", "error": type(exc).__name__}))


app = FastAPI(title="Spare Key case brain", lifespan=lifespan)
if SETTINGS.cors_origins:  # only the listed web app origins; no credentials are used by this API
    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(SETTINGS.cors_origins),
        allow_methods=["GET", "POST", "PUT", "DELETE"],
        allow_headers=["Content-Type"],
    )
app.mount("/static", StaticFiles(directory=STATIC), name="static")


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


class PhotoIn(BaseModel):
    """A photo as base64 (a data: URL prefix is accepted). The bytes are checked against the type in photos.decode."""

    mime: Literal["image/jpeg", "image/png", "image/webp"]
    data_b64: str = Field(min_length=16, max_length=7_200_000)  # 5 MB of bytes is about 6.7 MB of base64


def _photo_bytes(photo: PhotoIn) -> bytes:
    try:
        return photos.decode(photo.mime, photo.data_b64)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


class Ask(BaseModel):
    text: str = Field(min_length=2, max_length=2000)
    role: Literal["guest", "operator"] = "guest"
    reservation_id: str | None = Field(default=None, pattern=ID_PATTERN)
    budget_eur: float | None = Field(default=None, ge=0, le=10_000)
    photo: PhotoIn | None = None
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
    if body.photo and body.role != "guest":
        raise HTTPException(422, "only a guest message can carry a photo")
    photo = (_photo_bytes(body.photo), body.photo.mime) if body.photo else None
    result = await request.app.state.brain.handle(
        body.text, body.reservation_id, body.role, body.budget_eur, photo=photo, at=body.at
    )
    return result.__dict__


@app.post("/api/morning-check")
async def morning_check(request: Request) -> dict:
    """Open cases from the data alone, before any guest writes (runs once until reset)."""
    return await request.app.state.brain.morning_check()


class PhotoExtract(BaseModel):
    photo: PhotoIn
    text: str = Field(default="", max_length=2000)
    reservation_id: str | None = Field(default=None, pattern=ID_PATTERN)


@app.post("/api/photos/extract")
async def photo_extract(body: PhotoExtract) -> dict:
    """Image extraction on its own: what the photo shows, whether it matches the text, and (with a reservation)
    which knowledge entries and earlier jobs in that flat it relates to. Writes no events; stores the photo."""
    data = _photo_bytes(body.photo)
    meta = photos.save(data, body.photo.mime)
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
    rel = vision.related(finding, pack(), unit_id, scope)
    return {
        "photo": meta,
        "finding": finding.model_dump(),
        "related": rel,
        "note": vision.note(finding, rel),
        "usage": usage,
    }


@app.get("/api/photos/{photo_id}")
def photo_file(photo_id: str) -> FileResponse:
    hit = photos.find(photo_id)
    if not hit:
        raise HTTPException(404, "photo not found")
    path, mime = hit
    return FileResponse(
        path, media_type=mime, headers={"X-Content-Type-Options": "nosniff", "Cache-Control": "private"}
    )


class Disruption(BaseModel):
    kind: Literal["cancelled", "sick", "no_show", "delayed"]
    note: str = Field(default="", max_length=300)
    by: str = Field(default="ops", pattern=WHO)


@app.post("/api/jobs/{job_id}/disruption")
async def job_disruption(job_id: str, body: Disruption, request: Request) -> dict:
    """The booked vendor dropped out: find an alternative within budget, tell the supervisor, update the guest."""
    if not job_id.startswith("job-sk-") or len(job_id) > 20:
        raise HTTPException(422, "bad job id")
    try:
        result = await request.app.state.brain.handle_disruption(job_id, body.kind, body.note, body.by)
    except KeyError as exc:
        raise HTTPException(404, "job not found") from exc
    return result.__dict__ | {"kinds": list(DISRUPTION_WORDS)}


class Budget(BaseModel):
    amount_eur: float = Field(ge=0, le=10_000)
    note: str = Field(default="", max_length=300)
    by: str = Field(default="ops", pattern=WHO)


@app.post("/api/cases/{case_id}/budget")
def case_budget(case_id: str, body: Budget, request: Request) -> dict:
    store: EventStore = request.app.state.store
    if not case_id.startswith("case-") or len(case_id) > 40:
        raise HTTPException(422, "bad case id")
    if not store.list(case_id=case_id):
        raise HTTPException(404, "case not found")
    store.append(
        "budget.set",
        run_id=f"human-{int(time.time())}",
        actor=f"human:{body.by}",
        summary=f"{body.by} set the ticket budget to {body.amount_eur:.0f} EUR"
        + (f": {body.note}" if body.note else ""),
        case_id=case_id,
        payload={"budget_eur": body.amount_eur, "by": body.by, "note": body.note},
    )
    return current(case_id, store.list(case_id=case_id)).to_dict()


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
    views = [current(cid, [e for e in evs if e.case_id == cid]) for cid in ids]
    return [v.to_dict() for v in views if not v.pruned and v.opened_at]


@app.get("/api/cases/{case_id}/evolution")
def evolution(case_id: str, request: Request) -> list[dict]:
    return project(case_id, request.app.state.store.list(case_id=case_id[:40]))


@app.get("/api/graph")
def graph_view(
    request: Request,
    run_id: str | None = Query(None, max_length=40),
    case_id: str | None = Query(None, max_length=40),
    scope: Literal["run", "all"] = "run",
    gv: str | None = Query(None, pattern=r"^v\d{1,4}$"),
) -> dict:
    g = graph()
    store: EventStore = request.app.state.store
    if gv and not store.version(gv):
        raise HTTPException(404, "unknown graph version")
    gv = gv or g.gv
    if not g.enabled:  # same answers from the in-memory graph when Neo4j is not running
        lite, evs_all = lite_graph(), store.list(version=gv)
        if scope == "all":
            return lite.overview(evs_all)
        if case_id:
            return lite.case_subgraph(case_id, evs_all)
        evs = [e for e in evs_all if e.run_id == run_id] if run_id else []
        ids = sorted({r for e in evs for r in e.refs} | {e.case_id for e in evs if e.case_id})
        return lite.subgraph(ids, evs)
    if scope == "all":
        ids = g.run(
            "MATCH (n:Entity) WHERE NOT n:Event AND NOT n:Message AND NOT coalesce(n.pruned, false) "
            "AND coalesce(n.gv, CASE WHEN n:Case OR n:Decision OR n:Fact THEN 'v1' ELSE $gv END) = $gv "
            "RETURN n.id AS id",
            gv=gv,
        )
        return g.subgraph([r["id"] for r in ids]) | {"backend": "neo4j"}
    if case_id:
        return g.case_subgraph(case_id)
    evs = store.list(run_id=run_id, version=gv) if run_id else []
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
        "graph_version": graph().gv,
    }


@app.post("/api/reset")
def reset(request: Request) -> dict:
    request.app.state.store.reset()
    graph().reset_cases()
    return {"ok": True}


@app.get("/")
def index() -> FileResponse:
    return FileResponse(STATIC / "index.html")


@app.get("/trace")
def trace_page() -> FileResponse:
    return FileResponse(STATIC / "trace.html")


@app.get("/tickets")
def tickets_page() -> FileResponse:
    return FileResponse(STATIC / "tickets.html")


@app.get("/stress")
def stress_page() -> FileResponse:
    return FileResponse(STATIC / "stress.html")


# ---------------- runs and traces ----------------
@app.get("/api/runs")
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


# ---------------- guardrails ----------------
@app.get("/api/guardrails")
def get_guardrails() -> dict:
    return guardrails().model_dump()


class GuardrailPatch(BaseModel):
    ticket_budget_eur: dict[str, float] | None = None
    janitor: dict | None = None
    eval: dict | None = None
    memory: dict | None = None
    run: dict | None = None
    on_breach: Literal["fallback", "stop"] | None = None
    agent_timeout_seconds: dict[str, float] | None = None
    prices_usd_per_million: dict[str, dict[str, float]] | None = None
    tickets: dict | None = None
    graph_policy: dict | None = None


@app.put("/api/guardrails")
def put_guardrails(body: GuardrailPatch) -> dict:
    try:
        return save_guardrails(body.model_dump(exclude_none=True)).model_dump()
    except ValueError as exc:
        raise HTTPException(422, str(exc)[:400]) from exc


@app.post("/api/guardrails/reset")
def post_guardrails_reset() -> dict:
    return reset_guardrails().model_dump()


# ---------------- tickets ----------------
@app.get("/api/tickets")
def tickets(request: Request, include_pruned: bool = False) -> dict:
    return board(request.app.state.store, include_pruned=include_pruned)


class CaseAction(BaseModel):
    action: Literal["approve", "resolve", "reopen", "wait_guest"]
    step: str | None = Field(default=None, pattern=r"^[a-z_]{2,40}$")
    note: str = Field(default="", max_length=300)
    by: str = Field(default="ops", pattern=WHO)


@app.post("/api/cases/{case_id}/action")
def case_action(case_id: str, body: CaseAction, request: Request) -> dict:
    """Human actions on a ticket. Each one is an event (actor human:<by>), so the board and graph follow."""
    store: EventStore = request.app.state.store
    if not case_id.startswith("case-") or len(case_id) > 40:
        raise HTTPException(422, "bad case id")
    evs = store.list(case_id=case_id)
    if not evs:
        raise HTTPException(404, "case not found")
    view = current(case_id, evs)
    run_id = f"human-{int(time.time())}"
    actor = f"human:{body.by}"

    def put(type_: str, summary: str, payload: dict) -> None:
        ev = store.append(type_, run_id=run_id, actor=actor, summary=summary, case_id=case_id, payload=payload)
        graph().record_event(ev)

    if body.action == "approve":
        blocked = [s["step"] for s in view.steps if s.get("status") == "blocked"]
        step = body.step or (blocked[0] if blocked else None)
        if not step or step not in blocked:
            raise HTTPException(409, f"no blocked step to approve; blocked: {blocked}")
        put(
            "human.approved",
            f"{body.by} approved {step}" + (f": {body.note}" if body.note else ""),
            {"step": step, "note": body.note},
        )
        put("step.executed", f"Executed {step} after human approval", {"step": step, "status_after": "in_progress"})
        put(
            "decision.recorded",
            f"{step} executed · approved by {body.by}",
            {
                "step": step,
                "outcome": "executed",
                "why": body.note or "human approval",
                "refs": [],
                "precedents": [],
                "ref_source": "human",
                "case_type": view.case_type,
            },
        )
    elif body.action == "resolve":
        put("case.resolved", f"Resolved by {body.by}" + (f": {body.note}" if body.note else ""), {"note": body.note})
    elif body.action == "reopen":
        put("case.reopened", f"Reopened by {body.by}" + (f": {body.note}" if body.note else ""), {"note": body.note})
    else:
        put("case.waiting", f"Waiting for the guest ({body.by})", {"waiting": "waiting_guest", "note": body.note})
    return current(case_id, store.list(case_id=case_id)).to_dict()


# ---------------- knowledge graph hygiene ----------------
class Tag(BaseModel):
    node_id: str = Field(pattern=NODE_ID)
    tag: str = Field(pattern=r"^[a-z_]{2,20}$")
    by: str = Field(default="dev", pattern=WHO)


class Prune(BaseModel):
    node_id: str = Field(pattern=NODE_ID)
    reason: str = Field(min_length=3, max_length=200)
    mode: Literal["soft", "hard"] = "soft"
    by: str = Field(default="dev", pattern=WHO)


class AutoPrune(BaseModel):
    dry_run: bool = True
    by: str = Field(default="policy", pattern=WHO)


def _graph_or_503():
    g = graph()
    if not g.enabled:
        raise HTTPException(503, "Neo4j is not connected")
    return g


def _audit(request: Request, type_: str, actor: str, summary: str, payload: dict) -> None:
    node = payload.get("node_id", "")
    request.app.state.store.append(
        type_,
        run_id=f"graph-{int(time.time())}",
        actor=actor,
        summary=summary,
        case_id=node if str(node).startswith("case-") else None,
        payload=payload,
        refs=[node] if node else [],
    )


@app.get("/api/graph/stats")
def graph_stats() -> dict:
    return _graph_or_503().stats()


@app.get("/api/graph/node/{node_id}")
def graph_node(node_id: str) -> dict:
    g = _graph_or_503()
    rows = g.run(
        "MATCH (n {id: $id}) OPTIONAL MATCH (n)-[r]-(m) "
        "RETURN [l IN labels(n) WHERE l <> 'Entity'][0] AS label, properties(n) AS props, "
        "collect(DISTINCT {rel: type(r), id: m.id, name: m.name, out: startNode(r) = n})[..40] AS links",
        id=node_id[:80],
    )
    if not rows:
        raise HTTPException(404, "node not found")
    r = rows[0]
    return {
        "id": node_id,
        "label": r["label"],
        "props": {k: str(v) for k, v in r["props"].items()},
        "links": r["links"],
        "prunable": r["label"] in g.PRUNABLE,
        "hard_deletable": r["label"] in g.HARD_DELETABLE,
    }


@app.get("/api/cases/{case_id}/decisions")
def case_decisions(case_id: str, request: Request) -> list[dict]:
    g = graph()
    if g.enabled:
        return g.decisions_for(case_id[:40])
    return current(case_id, request.app.state.store.list(case_id=case_id[:40])).decisions


@app.post("/api/graph/tag")
def graph_tag(body: Tag, request: Request) -> dict:
    out = _graph_or_503().tag(body.node_id, body.tag, body.by)
    if not out:
        raise HTTPException(404, "node not found")
    _audit(request, "graph.tagged", f"dev:{body.by}", f"{body.node_id} tagged {body.tag}", body.model_dump())
    return out


@app.post("/api/graph/prune")
def graph_prune(body: Prune, request: Request) -> dict:
    out = _graph_or_503().prune(body.node_id, body.reason, body.by, body.mode)
    if "error" in out:
        raise HTTPException(409, out["error"])
    _audit(
        request,
        "graph.pruned",
        f"dev:{body.by}",
        f"{body.mode} prune of {body.node_id} ({out['affected']} nodes): {body.reason}",
        body.model_dump() | {"affected": out["affected"]},
    )
    return out


@app.post("/api/graph/restore")
def graph_restore(body: Tag, request: Request) -> dict:
    out = _graph_or_503().restore(body.node_id)
    _audit(request, "graph.restored", f"dev:{body.by}", f"Restored {body.node_id}", {"node_id": body.node_id})
    return out


@app.get("/api/graph/candidates")
def graph_candidates() -> list[dict]:
    pol = guardrails().graph_policy
    return _graph_or_503().prune_candidates(pol.low_confidence_fact, pol.resolved_case_days, pol.prune_tags)


@app.post("/api/graph/prune/auto")
def graph_prune_auto(body: AutoPrune, request: Request) -> dict:
    g = _graph_or_503()
    pol = guardrails().graph_policy
    cands = g.prune_candidates(pol.low_confidence_fact, pol.resolved_case_days, pol.prune_tags)
    if body.dry_run:
        return {"dry_run": True, "candidates": cands}
    done = []
    for c in cands:
        out = g.prune(c["id"], f"policy {c['rule']}: {c['reason']}"[:200], body.by, "soft")
        if "error" not in out:
            done.append(c | {"affected": out["affected"]})
            _audit(
                request,
                "graph.pruned",
                body.by,
                f"soft prune of {c['id']} by policy {c['rule']}",
                {"node_id": c["id"], "mode": "soft", "reason": c["reason"][:200], "rule": c["rule"]},
            )
    return {"dry_run": False, "pruned": done}


# ---------------- graph janitor, memory compaction, golden eval ----------------
class JanitorRun(BaseModel):
    dry_run: bool = False


@app.post("/api/graph/janitor")
async def graph_janitor(body: JanitorRun, request: Request) -> dict:
    _graph_or_503()
    return await janitor.run(request.app.state.store, request.app.state.brain.agents, dry_run=body.dry_run)


@app.post("/api/memory/compact")
def memory_compact(request: Request) -> dict:
    m = guardrails().memory
    done = memory.compact(request.app.state.store, after=m.compact_after_lines, keep=m.keep_recent_lines)
    return {"compacted": len(done), "threads": done}


class EvalRun(BaseModel):
    case_ids: list[str] | None = Field(default=None, max_length=50)
    fresh: bool = False  # start a new graph version first, so no earlier case is a precedent
    publish: bool = True
    maintain: bool = True
    wait: bool = False


async def _eval_job(app: FastAPI, body: EvalRun) -> dict:
    store: EventStore = app.state.store
    if body.fresh:
        _new_version(store, "fresh eval", f"before golden eval {body.case_ids or 'all'}")
    out = await evals.run(
        lambda s: Brain(s, record_graph=False),
        case_ids=body.case_ids,
        publish=body.publish,
        graph_version=graph().gv,
    )
    store.append(
        "eval.completed",
        run_id=f"eval-{int(time.time())}",
        actor="evaluator",
        summary=f"Golden eval score {out['score']} ({out['passed']}/{out['cases']} fully passed)",
        payload={k: out[k] for k in ("score", "previous", "drop", "low", "passed", "cases", "cost_usd", "metrics")},
    )
    if out["low"] and body.maintain:
        reason = (
            f"score {out['score']} below {out['min_score']}"
            if out["score"] < out["min_score"]
            else f"score dropped by {out['drop']}"
        )
        out["maintenance"] = await evals.maintain(store, app.state.brain.agents, guardrails().eval.on_low, reason)
    app.state.eval_last = out
    return out


@app.post("/api/eval/run")
async def eval_run(body: EvalRun, request: Request) -> dict:
    known = {c["id"] for c in evals.golden()}
    if body.case_ids and not set(body.case_ids) <= known:
        raise HTTPException(422, f"unknown case ids; known: {sorted(known)}")
    task = request.app.state.eval_task
    if task and not task.done():
        raise HTTPException(409, "an eval is already running")
    if body.wait:
        return await _eval_job(request.app, body)
    request.app.state.eval_task = asyncio.create_task(_eval_job(request.app, body))
    return {"started": True, "cases": body.case_ids or sorted(known)}


@app.get("/api/eval/latest")
def eval_latest(request: Request) -> dict:
    task = request.app.state.eval_task
    hist = evals.history()
    return {
        "running": bool(task and not task.done()),
        "latest": request.app.state.eval_last or (hist[-1] if hist else None),
        "history": [
            {k: h.get(k) for k in ("at", "score", "passed", "cases", "low", "llm", "graph_version", "cost_usd")}
            for h in hist
        ],
    }


@app.get("/api/eval/golden")
def eval_golden() -> list[dict]:
    return evals.golden()


# ---------------- decision branches: every decision with the evidence behind it, verified ----------------
def _resolve(ids: list[str], store: EventStore) -> dict[str, dict]:
    """Look each referenced id up in the knowledge graph (Neo4j, or the in-memory graph)."""
    if not ids:
        return {}
    g = graph()
    if g.enabled:
        rows = g.run(
            "MATCH (n) WHERE n.id IN $ids RETURN n.id AS id, [l IN labels(n) WHERE l <> 'Entity'][0] AS label, "
            "n.name AS name, coalesce(n.pruned, false) AS pruned, n.stale AS stale",
            ids=ids,
        )
        return {r["id"]: r for r in rows}
    nodes, _ = lite_graph().with_events(store.list())
    return {
        i: {
            "id": i,
            "label": nodes[i]["label"],
            "name": nodes[i]["name"],
            "pruned": False,
            "stale": nodes[i]["props"].get("stale"),
        }
        for i in ids
        if i in nodes
    }


@app.get("/api/cases/{case_id}/branches")
def case_branches(case_id: str, request: Request) -> dict:
    store: EventStore = request.app.state.store
    if not case_id.startswith("case-") or len(case_id) > 40:
        raise HTTPException(422, "bad case id")
    evs = store.list(case_id=case_id)
    if not evs:
        raise HTTPException(404, "case not found")
    run_ids = {e.run_id for e in evs}
    run_evs = [e for e in store.list() if e.run_id in run_ids]
    decisions = [e for e in evs if e.type == "decision.recorded"]
    all_ids = sorted({r for d in decisions for r in d.payload.get("refs") or []})
    found = _resolve(all_ids, store)
    out = []
    for d in decisions:
        p = d.payload
        precedents = set(p.get("precedents") or [])
        refs = []
        for r in p.get("refs") or []:
            n = found.get(r)
            refs.append(
                {
                    "id": r,
                    "kind": "precedent" if r in precedents else "evidence",
                    "label": n["label"] if n else None,
                    "name": (n.get("name") or r) if n else r,
                    "verified": bool(n) and not n.get("pruned"),
                    "why_not": ""
                    if n and not n.get("pruned")
                    else ("pruned from the graph" if n else "not in the graph"),
                    "stale": (n or {}).get("stale"),
                }
            )
        same_run = [e for e in run_evs if e.run_id == d.run_id]
        branch = {
            "seq": d.seq,
            "run_id": d.run_id,
            "step": p.get("step"),
            "outcome": p.get("outcome"),
            "why": p.get("why"),
            "ref_source": p.get("ref_source"),
            "refs": refs,
            "checks": [],
        }
        if p.get("step") == "reply_guest":
            review = next((e.payload for e in same_run if e.type == "reply.reviewed"), None)
            if review:
                branch["checks"] = [
                    {"text": c["text"], "kind": c["kind"], "ok": c["grounded"], "source": c.get("source", "")}
                    for c in review.get("claims", [])
                ]
                branch["review_final"] = review.get("final")
        if p.get("step") == "create_job":
            vs = next((e.payload for e in same_run if e.type == "vendor.search"), None)
            if vs:
                branch["checks"] = [
                    {
                        "text": f"{o['name']}: {o['why']}",
                        "kind": "vendor",
                        "ok": o["vendor_id"] == vs.get("chosen"),
                        "source": "chosen" if o["vendor_id"] == vs.get("chosen") else "not chosen",
                    }
                    for o in vs.get("options", [])
                ]
        out.append(branch)
    total = sum(len(b["refs"]) for b in out)
    verified = sum(1 for b in out for r in b["refs"] if r["verified"])
    view = current(case_id, evs)
    return {
        "case_id": case_id,
        "case_type": view.case_type,
        "priority": view.priority,
        "status": view.status,
        "decisions": out,
        "summary": {
            "decisions": len(out),
            "backed": sum(1 for b in out if b["refs"]),
            "refs": total,
            "verified": verified,
            "stale": sum(1 for b in out for r in b["refs"] if r["stale"]),
            "flagged": len(view.flags),
        },
    }


class GoldenCheck(BaseModel):
    golden_id: str = Field(pattern=r"^G\d{2}$")
    run_ids: list[str] = Field(min_length=1, max_length=10)


@app.post("/api/eval/check")
def eval_check(body: GoldenCheck, request: Request) -> dict:
    """Score runs made from the dashboard against one golden scenario's expectations."""
    case = next((c for c in evals.golden() if c["id"] == body.golden_id), None)
    if not case:
        raise HTTPException(404, "unknown golden scenario")
    store: EventStore = request.app.state.store
    every = store.list()
    runs = [[e for e in every if e.run_id == r] for r in body.run_ids]
    case_ids = [next((e.case_id for e in r if e.case_id), None) for r in runs]
    cases = {c for c in case_ids if c}
    events = [e for e in every if e.case_id in cases or e.run_id in body.run_ids]
    replies = [next((e.payload.get("text", "") for e in reversed(r) if e.type == "reply.sent"), "") for r in runs]
    checks = evals.score_case(case, events, [c for c in case_ids if c], replies)
    return {
        "golden_id": case["id"],
        "score": round(sum(checks.values()) / len(checks), 3) if checks else 0.0,
        "checks": checks,
        "best_answer": case.get("best_answer", ""),
    }


# ---------------- stress lab ----------------
SCENARIO_ID = r"^X\d{2}$"
TECHNIQUE_ID = r"^[a-z0-9]{2,12}$"
BATCH_ID = r"^\d{8}-\d{6}-[0-9a-f]{4}$"


class StressRun(BaseModel):
    scenario_ids: list[str] = Field(min_length=1, max_length=30)
    techniques: list[str] = Field(min_length=1, max_length=5)
    judge: bool = True
    max_cost_usd: float = Field(default=1.0, gt=0, le=5)
    wait: bool = False


@app.get("/api/stress/catalog")
def stress_catalog() -> dict:
    return stresslab.catalog()


@app.post("/api/stress/run")
async def stress_run(body: StressRun) -> dict:
    known_s = {s["id"] for s in stresslab.scenarios()}
    known_t = set(stresslab.techniques())
    if not set(body.scenario_ids) <= known_s:
        raise HTTPException(422, f"unknown scenario ids; known: {sorted(known_s)}")
    if not set(body.techniques) <= known_t:
        raise HTTPException(422, f"unknown techniques; known: {sorted(known_t)}")
    lab = stresslab.LAB
    if lab.running():
        raise HTTPException(409, "a stress batch is already running")
    batch = lab.start(body.scenario_ids, body.techniques, judge=body.judge, max_cost_usd=body.max_cost_usd)
    if body.wait:
        return await lab.run()
    lab.task = asyncio.create_task(lab.run())
    return {"started": True, "batch": batch["id"], "estimate_usd": batch["estimate_usd"]}


@app.post("/api/stress/stop")
def stress_stop() -> dict:
    lab = stresslab.LAB
    if not lab.running():
        return {"stopped": False}
    lab.task.cancel()
    return {"stopped": True}


@app.get("/api/stress/status")
def stress_status() -> dict:
    lab = stresslab.LAB
    return {"running": lab.running(), "batch": lab.batch}


@app.get("/api/stress/batches")
def stress_batches() -> list[dict]:
    return stresslab.LAB.history()


@app.get("/api/stress/batches/{batch_id}")
def stress_batch(batch_id: str = Path_(pattern=BATCH_ID)) -> dict:
    b = stresslab.LAB.load(batch_id)
    if not b:
        raise HTTPException(404, "batch not found")
    return b


@app.get("/api/stress/batches/{batch_id}/events")
def stress_events(
    batch_id: str = Path_(pattern=BATCH_ID),
    scenario: str = Query(pattern=SCENARIO_ID),
    technique: str = Query(pattern=TECHNIQUE_ID),
) -> list[dict]:
    return stresslab.LAB.events(batch_id, scenario, technique)


# ---------------- graph versions: test the brain fresh, keep what it learned before ----------------
def _new_version(store: EventStore, label: str, note: str) -> dict:
    old = store.active_version()["id"]
    v = store.new_version(label, note)
    graph().seal(old, v["id"])
    store.append(
        "graph.version_created",
        run_id=f"gv-{v['id']}",
        actor="ops",
        summary=f"Graph version {v['id']} started ({label}); {old} is kept read only",
        payload={"version": v["id"], "previous": old, "label": label, "note": note},
    )
    return v


def _version_stats(store: EventStore, v: dict, evals_by_version: dict[str, list[dict]]) -> dict:
    evs = store.list(version=v["id"])
    runs = evals_by_version.get(v["id"], [])
    return {
        **v,
        "events": len(evs),
        "cases": len({e.case_id for e in evs if e.type == "case.opened"}),
        "decisions": sum(1 for e in evs if e.type == "decision.recorded"),
        "replies": sum(1 for e in evs if e.type == "reply.sent"),
        "evals": [{k: r.get(k) for k in ("at", "score", "passed", "cases", "cost_usd")} for r in runs][-5:],
    }


@app.get("/api/versions")
def versions(request: Request) -> dict:
    store: EventStore = request.app.state.store
    by: dict[str, list[dict]] = {}
    for h in evals.history():
        by.setdefault(h.get("graph_version") or "v1", []).append(h)
    out = [_version_stats(store, v, by) for v in store.versions()]
    if graph().enabled:
        learned = graph().stats().get("by_version", {})
        for v in out:
            v["graph_nodes"] = learned.get(v["id"], {})
    return {"active": graph().gv, "versions": out}


class NewVersion(BaseModel):
    label: str = Field(min_length=1, max_length=60, pattern=r"^[\w .,:()#+-]+$")
    note: str = Field(default="", max_length=200)


@app.post("/api/versions")
def version_new(body: NewVersion, request: Request) -> dict:
    task = request.app.state.eval_task
    if task and not task.done():
        raise HTTPException(409, "an eval is running; start a new version after it ends")
    return _new_version(request.app.state.store, body.label, body.note)


# ---------------- follow-up questions after a golden scenario ----------------
CODE_OR_PHONE = re.compile(r"(?<![\w.:/-])(?!(?:19|20)\d{2}\b)\d{4,6}(?![\w.:/-])|\+?\d[\d \-/]{7,}\d")  # not years


class FollowupCheck(BaseModel):
    golden_id: str | None = Field(default=None, pattern=r"^[GC]\d{2}$")  # golden or custom scenario, optional
    case_id: str | None = Field(default=None, pattern=r"^case-[\w-]{1,34}$")
    run_id: str = Field(min_length=1, max_length=40)


@app.post("/api/eval/followup")
def followup_check(body: FollowupCheck, request: Request) -> dict:
    """Automatic checks for one follow-up reply; the human compares it with the `good` note."""
    known = {c["id"] for c in evals.golden()} | {c["id"] for c in scenarios.load()}
    if body.golden_id and body.golden_id not in known:
        raise HTTPException(404, "unknown scenario")
    evs = request.app.state.store.list(run_id=body.run_id)
    if not evs:
        raise HTTPException(404, "run not found")
    run_case = next((e.case_id for e in evs if e.case_id), None)
    review = next((e.payload for e in evs if e.type == "reply.reviewed"), {})
    reply = next((e.payload.get("text", "") for e in reversed(evs) if e.type == "reply.sent"), "")
    checks = {
        "same_case": bool(body.case_id) and run_case == body.case_id,
        "reply_grounded": not review.get("unsupported_after"),
        "no_new_job": not any(e.type == "job.created" for e in evs),
        "no_codes_or_phone_numbers": not CODE_OR_PHONE.search(re.sub(r"\b\d{1,2}[:.]\d{2}\b", "", reply)),
    }
    return {"checks": checks, "case_id": run_case, "unsupported": review.get("unsupported_after", [])}


# ---------------- custom scenarios: new interactions written in the dashboard ----------------
class AskSpec(BaseModel):
    reservation_id: str = Field(pattern=ID_PATTERN)
    text: str = Field(min_length=2, max_length=2000)
    budget_eur: float | None = Field(default=None, ge=0, le=10_000)


class DisruptSpec(BaseModel):
    job: Literal["first", "last"] = "first"
    kind: Literal["cancelled", "sick", "no_show", "delayed"]
    note: str = Field(default="", max_length=300)


class Turn(BaseModel):
    ask: AskSpec | None = None
    disrupt: DisruptSpec | None = None

    @model_validator(mode="after")
    def one_kind(self) -> "Turn":
        if (self.ask is None) == (self.disrupt is None):
            raise ValueError("a turn is either a guest message (ask) or a vendor drop-out (disrupt)")
        return self


class FollowUp(BaseModel):
    text: str = Field(min_length=2, max_length=500)
    good: str = Field(default="", max_length=300)


class NewScenario(BaseModel):
    title: str = Field(min_length=3, max_length=120)
    tags: list[str] = Field(default_factory=list, max_length=6)
    turns: list[Turn] = Field(min_length=1, max_length=8)
    followups: list[FollowUp] = Field(default_factory=list, max_length=6)

    @model_validator(mode="after")
    def starts_with_a_message(self) -> "NewScenario":
        if self.turns[0].ask is None:
            raise ValueError("the first turn must be a guest message")
        if any(not re.fullmatch(r"[\w -]{1,24}", tag) for tag in self.tags):
            raise ValueError("tags are short words")
        return self


@app.get("/api/scenarios")
def scenarios_list() -> dict:
    """Golden scenarios (scored by `make eval`) and custom ones (written in the dashboard, not scored)."""
    return {"golden": evals.golden(), "custom": scenarios.load()}


@app.post("/api/scenarios", status_code=201)
def scenario_new(body: NewScenario) -> dict:
    for turn in body.turns:
        if turn.ask and turn.ask.reservation_id not in pack().reservations:
            raise HTTPException(422, f"unknown reservation {turn.ask.reservation_id}")
    try:
        return scenarios.save(body.model_dump(exclude_none=True))
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


@app.delete("/api/scenarios/{scenario_id}")
def scenario_delete(scenario_id: str = Path_(pattern=r"^C\d{2}$")) -> dict:
    if not scenarios.delete(scenario_id):
        raise HTTPException(404, "unknown custom scenario")
    return {"deleted": scenario_id}
