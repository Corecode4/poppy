"""Golden-set evaluation, scoring a played scenario, and automatic checks for any reply."""

import asyncio
import time

from fastapi import APIRouter, FastAPI, HTTPException, Request

from case_brain.application import evals
from case_brain.application.checks import followup_checks
from case_brain.application.pipeline import Brain
from case_brain.application.versions import new_version
from case_brain.infrastructure import scenario_store as scenarios
from case_brain.infrastructure.event_store import EventStore
from case_brain.infrastructure.graph.neo4j_graph import graph
from case_brain.infrastructure.guardrail_store import guardrails
from case_brain.interfaces.http.schemas import (
    EvalRun,
    FollowupCheck,
    GoldenCheck,
)

router = APIRouter()


async def _eval_job(app: FastAPI, body: EvalRun) -> dict:
    store: EventStore = app.state.store
    if body.fresh:
        new_version(store, "fresh eval", f"before golden eval {body.case_ids or 'all'}")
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


@router.post("/api/eval/run")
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


@router.get("/api/eval/latest")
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


@router.get("/api/eval/golden")
def eval_golden() -> list[dict]:
    return evals.golden()


@router.post("/api/eval/check")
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


@router.post("/api/eval/followup")
def followup_check(body: FollowupCheck, request: Request) -> dict:
    """Automatic checks for one follow-up reply; the human compares it with the `good` note."""
    known = {c["id"] for c in evals.golden()} | {c["id"] for c in scenarios.load()}
    if body.golden_id and body.golden_id not in known:
        raise HTTPException(404, "unknown scenario")
    evs = request.app.state.store.list(run_id=body.run_id)
    if not evs:
        raise HTTPException(404, "run not found")
    return followup_checks(evs, body.case_id)
